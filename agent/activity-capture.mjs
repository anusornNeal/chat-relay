import {AsyncLocalStorage} from "node:async_hooks";
import fs from "node:fs/promises";
import {constants} from "node:fs";
import path from "node:path";
import {redactPresentationText} from "./presentation-redaction.mjs";
import {observedCommitSubject} from "./toolcall-context.mjs";
import {presentationChangePath} from "./full-presentation-changes.mjs";

const storage=new AsyncLocalStorage();
const MAX_FILES=20,MAX_PAIR_BYTES=32*1024,MAX_CALL_BYTES=64*1024,MAX_LINES=400,MAX_DIFF_CHARS=12000;
// Large-file edits already have before/after in memory. Scan a bounded amount,
// retain only a compact exact diff, and keep the existing retained-byte budget.
const MAX_SCAN_PAIR_BYTES=2*1024*1024,MAX_SCAN_CALL_BYTES=4*1024*1024;
const MAX_SCAN_LINES=20000,MAX_EDIT_DISTANCE=256,MAX_DIFF_STEPS=1000000;
const safeError=value=>typeof value==="string"&&/^[A-Za-z][A-Za-z0-9_:-]{1,95}$/.test(value)?value:"";
const safeInteger=value=>Number.isSafeInteger(value)&&value>=0?value:null;
const decode=value=>{
  if(value===null)return "";
  if(typeof value==="string")return value;
  if(!Buffer.isBuffer(value))return null;
  try{return new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(value);}catch{return null;}
};
export function displayActivityPath(value){
  if(typeof value!=="string"||!value||value.length>4096)return "";
  const normalized=value.replace(/\\/g,"/");
  const absolute=path.isAbsolute(value)||/^[A-Za-z]:\//.test(normalized)||normalized.startsWith("/");
  const parts=normalized.split("/").filter(Boolean);
  // Never reveal credential file names or private path components. Worktree
  // roots themselves may contain .workspace, but display only the leaf of an
  // absolute path (relative request paths retain their project context).
  for(const p of parts){
    if(p===".workspace"&&absolute)continue;
    if(/^[A-Za-z]:$/.test(p)&&absolute)continue;
    if(!presentationChangePath(p))return "";
  }
  const result=absolute?parts.at(-1):normalized;
  return result&&result.length<=512&&presentationChangePath(result)&&redactPresentationText(result,512)===result?result:"";
}
const detailActions=new Set(["fs.editMany","full.workspace.edit","fs.edit","fs.write","fs.delete","fs.read","full.workspace.read","fs.readMany","fs.readMany.relative","fs.batch","fs.batch.compact","fs.search.start","fs.search.results","full.intelligence.search","full.intelligence.symbols","terminal.exec","terminal.exec.compact","terminal.read","terminal.read.compact","full.job.read"]);
// Capture only explicitly supplied search terms or quoted literal rg/Select-String
// patterns. Never retain shell scripts, environment values or command output.
export function describeLocalSearch(payload){
  const action=payload?.action==="full.invoke"?payload.operation:payload?.action;
  const input=payload?.action==="full.invoke"?payload.input??{}:payload??{};
  let query="",scope="";
  if(action==="fs.search.start"){query=typeof input.pattern==="string"&&input.pattern?input.pattern:Array.isArray(input.patterns)?input.patterns.filter(v=>typeof v==="string").slice(0,4).join(" | "):"";scope=displayActivityPath(input.path);}
  else if(["full.intelligence.search","full.intelligence.symbols"].includes(action)){query=input.query;}
  else if(["terminal.exec","terminal.exec.compact","terminal.start"].includes(action)&&typeof input.command==="string"&&input.command.length<=16000){
    const patterns=[];
    // Support common quoted literal search arguments, not shell expansion.
    for(const m of input.command.matchAll(/(?:^|[;|\n]\s*)\s*(?:rg|Select-String)\s+(?:(?:-(?:C|A|B)\s+\d+|--?[A-Za-z0-9-]+)\s+)*(?:'([^'\r\n]{1,180})'|"([^"$\x60\r\n]{1,180})")/gi)){
      patterns.push(m[1]??m[2]);if(patterns.length===3)break;
    }
    query=patterns.join(" · ");
  }
  const safe=value=>typeof value==="string"&&value.length<=512?redactPresentationText(value.replace(/[\r\n\t]/g," "),180):"";
  return {query:safe(query),searchScope:safe(scope)};
}
export function captureActivityFor(payload){
  const action=payload?.action==="full.invoke"?payload.operation:payload?.action;
  return detailActions.has(action)?createActivityCapture():null;
}
export function createActivityCapture(){
  return {files:new Map(),bytes:0,scanBytes:0,closed:false};
}
export function runActivityCapture(capture,work){
  return capture?storage.run(capture,work):work();
}
// Only Full monitoring requests read a bounded before-image.
export async function captureActivityBefore(requestedPath,target,afterBytes=0,append=false){
  const context=storage.getStore();
  if(!context||context.closed||context.files.size>=MAX_FILES||
    !displayActivityPath(requestedPath)||!displayActivityPath(target))return undefined;
  const limit=Math.min(MAX_PAIR_BYTES,MAX_CALL_BYTES-context.bytes)-afterBytes;
  const max=append?Math.floor(limit/2):limit;
  if(max<0)return undefined;
  let handle;
  try{
    const initial=await fs.lstat(target);
    if(!initial.isFile()||initial.isSymbolicLink()||initial.size>max)return undefined;
    handle=await fs.open(target,constants.O_RDONLY|(constants.O_NOFOLLOW??0));
    const before=await handle.stat();
    if(!before.isFile()||before.dev!==initial.dev||before.ino!==initial.ino||before.size>max)return undefined;
    const buffer=Buffer.alloc(before.size+1);
    let total=0;
    while(total<buffer.length){
      const {bytesRead}=await handle.read(buffer,total,buffer.length-total,total);
      if(!bytesRead)break;
      total+=bytesRead;
    }
    const after=await handle.stat();
    if(total!==before.size||after.size!==before.size||after.mtimeMs!==before.mtimeMs||after.ctimeMs!==before.ctimeMs)return undefined;
    return buffer.subarray(0,total);
  }catch{return undefined;}
  finally{await handle?.close().catch(()=>{});}
}
export function recordActivityEdit(index,requestedPath,before,after,kind,canonicalTarget){
  const context=storage.getStore();
  if(!context||context.closed||context.files.size>=MAX_FILES)return;
  // Observation must never turn a successful write into a failed write.
  try{
    const name=displayActivityPath(requestedPath);
    if(!name||!displayActivityPath(canonicalTarget))return;
    const entry={path:name,kind,pair:null,diffReason:"Text not captured"};
    context.files.set(index,entry);
    if(before===undefined||after===undefined)return;
    const size=(before===null?0:Buffer.byteLength(before))+(after===null?0:Buffer.byteLength(after));
    const budget=Math.min(MAX_PAIR_BYTES,MAX_CALL_BYTES-context.bytes);
    entry.diffReason="Change exceeds capture limit";
    const large=size>budget;
    if(budget<=128||size>MAX_SCAN_PAIR_BYTES||large&&(kind!=="modified"||context.scanBytes+size>MAX_SCAN_CALL_BYTES))return;
    // Count attempted large scans, even when decoding or redaction rejects them.
    if(large)context.scanBytes+=size;
    const a=decode(before),b=decode(after);
    if(a===null||b===null||!a.isWellFormed()||!b.isWellFormed()||a.includes("\0")||b.includes("\0")||a.includes("\uFFFD")||b.includes("\uFFFD")){
      entry.diffReason="Not valid text";return;
    }
    if(redactPresentationText(a,a.length)!==a||redactPresentationText(b,b.length)!==b){
      entry.diffReason="Protected content";return;
    }
    if(size<=budget&&a.split("\n").length<=MAX_LINES&&b.split("\n").length<=MAX_LINES){
      entry.pair={before:a,after:b};
      context.bytes+=size;
    }else if(kind==="modified"&&(large||context.scanBytes+size<=MAX_SCAN_CALL_BYTES)){
      if(!large)context.scanBytes+=size;
      const diff=compactHistoricalDiff(a,b,budget-128);
      if(!diff)return;
      entry.pair={diff};
      context.bytes+=Buffer.byteLength(diff.text)+128;
    }else return;
    delete entry.diffReason;
  }catch{/* Optional monitor only. */}
}
// Exact bounded line edit script from the recorded pair. Retain newline
// characters in the comparison so final-newline and CRLF changes are real.
function splitLines(value){return value.match(/[^\n]*\n|[^\n]+$/g)??[];}
function boundedLines(value){
  const lines=[];
  for(const match of value.matchAll(/[^\n]*\n|[^\n]+$/g)){
    if(lines.length>=MAX_SCAN_LINES)return null;
    lines.push(match[0]);
  }
  return lines;
}
// Bounded Myers edit script. Unlike a full-file LCS matrix, sparse edits in
// large files have work proportional to the edit distance, including distant
// changes. Store only the changed coordinates and a few surrounding lines.
function compactHistoricalDiff(before,after,byteBudget){
  const a=boundedLines(before),b=boundedLines(after);
  if(!a||!b)return null;
  let start=0,ae=a.length,be=b.length;
  while(start<ae&&start<be&&a[start]===b[start])start++;
  while(ae>start&&be>start&&a[ae-1]===b[be-1]){ae--;be--;}
  const n=ae-start,m=be-start;
  if(!n&&!m)return {state:"ready",additions:0,deletions:0,text:"No textual changes",truncated:false};
  if(Math.abs(n-m)>MAX_EDIT_DISTANCE)return null;
  const offset=MAX_EDIT_DISTANCE+1,v=new Int32Array(2*offset+1).fill(-1),trace=[];
  v[offset+1]=0;
  let distance=-1,steps=MAX_DIFF_STEPS;
  for(let d=0;d<=MAX_EDIT_DISTANCE&&distance<0;d++){
    trace.push(v.slice());
    for(let k=-d;k<=d;k+=2){
      if(--steps<0)return null;
      let x=k===-d||k!==d&&v[offset+k-1]<v[offset+k+1]?v[offset+k+1]:v[offset+k-1]+1;
      let y=x-k;
      while(x<n&&y<m&&a[start+x]===b[start+y]){
        if(--steps<0)return null;
        x++;y++;
      }
      v[offset+k]=x;
      if(x===n&&y===m){distance=d;break;}
    }
  }
  if(distance<0)return null;
  const edits=[];
  let x=n,y=m,additions=0,deletions=0;
  for(let d=distance;d>0;d--){
    const prev=trace[d],k=x-y;
    const pk=k===-d||k!==d&&prev[offset+k-1]<prev[offset+k+1]?k+1:k-1;
    const px=prev[offset+pk],py=px-pk,op=pk===k+1?"+":"-";
    const i=start+px,j=start+py,line=op==="+"?b[j]:a[i];
    if(line===undefined||line.length>=MAX_DIFF_CHARS)return null;
    edits.push({i,j,op});
    if(op==="+")additions++;else deletions++;
    x=px;y=py;
  }
  edits.reverse();
  const parts=[];
  let chars=0,bytes=0,truncated=false,shownChanges=0;
  const emit=value=>{
    if(truncated)return false;
    const extra=parts.length?1:0,size=Buffer.byteLength(value)+extra;
    if(chars+value.length+extra>MAX_DIFF_CHARS||bytes+size>byteBudget){truncated=true;return false;}
    parts.push(value);chars+=value.length+extra;bytes+=size;return true;
  };
  const line=(op,value)=>emit(op+value.replace(/\r?\n$/,"")+(value.endsWith("\n")?"":"\n\\ No newline at end of file"));
  const endOld=e=>e.i+(e.op==="-"?1:0),endNew=e=>e.j+(e.op==="+"?1:0);
  for(let first=0;first<edits.length&&!truncated;){
    let last=first;
    while(last+1<edits.length&&edits[last+1].i-endOld(edits[last])<=6)last++;
    const f=edits[first],l=edits[last],pre=Math.min(3,f.i,f.j);
    let i=f.i-pre,j=f.j-pre;
    const post=Math.min(3,a.length-endOld(l),b.length-endNew(l));
    const stopI=endOld(l)+post,stopJ=endNew(l)+post,oldCount=stopI-i,newCount=stopJ-j;
    emit("@@ -"+(oldCount?i+1:i)+","+oldCount+" +"+(newCount?j+1:j)+","+newCount+" @@");
    for(let k=first;k<=last&&!truncated;k++){
      const e=edits[k];
      while(i<e.i&&!truncated){line(" ",a[i++]);j++;}
      if(e.op==="+"){if(line("+",b[j++]))shownChanges++;}
      else if(line("-",a[i++]))shownChanges++;
    }
    while(i<stopI&&!truncated){line(" ",a[i++]);j++;}
    first=last+1;
  }
  if(!shownChanges)return null;
  return {state:"ready",additions,deletions,text:parts.join("\n"),truncated};
}
export function historicalDiff(pair,{includeText=true,maxCells=Infinity}={}){
  if(pair?.diff){
    const {state,additions,deletions}=pair.diff;
    return includeText?pair.diff:{state,additions,deletions};
  }
  if(!pair)return {state:"unavailable",reason:"No captured text for this call",additions:null,deletions:null,text:""};
  const a=splitLines(pair.before),b=splitLines(pair.after);
  if(a.length>MAX_LINES||b.length>MAX_LINES)return {state:"unavailable",reason:"Change exceeds capture limit",additions:null,deletions:null,text:""};
  // Strip unchanged prefix/suffix before allocating the bounded LCS table.
  // Typical targeted edits need only a few cells instead of 400 x 400.
  let start=0,ae=a.length,be=b.length;
  while(start<ae&&start<be&&a[start]===b[start])start++;
  while(ae>start&&be>start&&a[ae-1]===b[be-1]){ae--;be--;}
  const width=be-start+1,cells=(ae-start+1)*width;
  if(cells>maxCells)return {state:"unavailable",reason:"Summary budget exceeded",additions:null,deletions:null,text:""};
  const dp=new Uint16Array(cells);
  const cell=(i,j)=>(i-start)*width+j-start;
  for(let i=ae-1;i>=start;i--)for(let j=be-1;j>=start;j--)dp[cell(i,j)]=a[i]===b[j]?1+dp[cell(i+1,j+1)]:Math.max(dp[cell(i+1,j)],dp[cell(i,j+1)]);
  const lines=includeText?a.slice(0,start).map(line=>[" ",line]):[];
  let i=start,j=start,additions=0,deletions=0;
  while(i<ae||j<be){
    if(i<ae&&j<be&&a[i]===b[j]){if(includeText)lines.push([" ",a[i]]);i++;j++;}
    else if(i<ae&&(j===be||dp[cell(i+1,j)]>=dp[cell(i,j+1)])){if(includeText)lines.push(["-",a[i]]);i++;deletions++;}
    else{if(includeText)lines.push(["+",b[j]]);j++;additions++;}
  }
  if(includeText)for(const line of a.slice(ae))lines.push([" ",line]);
  if(!includeText)return {state:"ready",additions,deletions};
  if(!additions&&!deletions)return {state:"ready",additions,deletions,text:"No textual changes",truncated:false};
  // One bounded hunk with genuine context; never substitute current Git diff.
  const first=lines.findIndex(l=>l[0]!==" "),last=lines.findLastIndex(l=>l[0]!==" ");
  const from=Math.max(0,first-3),to=Math.min(lines.length,last+4);
  let oldStart=1,newStart=1;
  for(const [op] of lines.slice(0,from)){if(op!=="+")oldStart++;if(op!=="-")newStart++;}
  const hunk=lines.slice(from,to),oldCount=hunk.filter(l=>l[0]!=="+").length,newCount=hunk.filter(l=>l[0]!=="-").length;
  const format=([op,line])=>op+line.replace(/\r?\n$/,"")+(line.endsWith("\n")?"":"\n\\ No newline at end of file");
  const raw="@@ -"+(oldCount?oldStart:oldStart-1)+","+oldCount+" +"+(newCount?newStart:newStart-1)+","+newCount+" @@\n"+hunk.map(format).join("\n");
  const text=raw.slice(0,MAX_DIFF_CHARS).toWellFormed();
  return {state:"ready",additions,deletions,text,truncated:text.length<raw.length};
}
export function finishActivityCapture(capture,payload,result){
  if(!capture)return null;
  capture.closed=true;
  const action=payload?.action==="full.invoke"?payload.operation:payload?.action;
  const input=payload?.action==="full.invoke"?payload.input??{}:payload??{};
  const output=payload?.action==="full.invoke"?result?.result:result;
  const files=[];let omitted=0;
  const add=(source,index,outcome,kind,error)=>{
    if(files.length>=MAX_FILES){omitted++;return;}
    const captured=capture.files.get(index),name=captured?.path||displayActivityPath(source);
    if(!name){omitted++;return;}
    files.push({fileId:String(index),path:name,kind:captured?.kind??kind,outcome,error:safeError(error),pair:outcome==="completed"?captured?.pair??null:null,
      ...(outcome==="completed"&&captured?.diffReason?{diffReason:captured.diffReason}:{})});
  };
  const edit=action==="fs.editMany"||action==="full.workspace.edit";
  if(edit){
    const operations=Array.isArray(input.operations)?input.operations:[];
    omitted=Math.max(0,operations.length-MAX_FILES);
    for(const [index,op] of operations.slice(0,MAX_FILES).entries()){
      const row=Array.isArray(output?.results)?output.results.find(r=>r.index===index):null;
      add(op?.relativePath??op?.path,index,row?.ok===true?"completed":row?.ok===false||result?.ok===false?"failed":"unknown",op?.op==="create"?"added":"modified",row?.error);
    }
  }else if(action==="fs.edit"||action==="fs.write"||action==="fs.delete"){
    add(input.path,0,result?.ok===false?"failed":"completed",action==="fs.delete"?"deleted":action==="fs.write"?"written":"modified",result?.error);
  }else if(action==="fs.read"||action==="full.workspace.read"||action==="fs.readMany"||action==="fs.readMany.relative"||action==="fs.batch"||action==="fs.batch.compact"){
    const sources=Array.isArray(input.paths)?input.paths:Array.isArray(input.relativePaths)?input.relativePaths:Array.isArray(input.operations)?input.operations:[input.relativePath??input.path];
    omitted=Math.max(0,sources.length-MAX_FILES);
    for(const [index,source] of sources.slice(0,MAX_FILES).entries()){
      if(source?.op&&source.op!=="read")continue;
      const list=output?.files??output?.reads??output?.results;
      const row=Array.isArray(list)?(output?.results?list.find(r=>r.index===index):list[index]):null;
      const single=action==="fs.read"||action==="full.workspace.read"&&!Array.isArray(input.relativePaths);
      add(typeof source==="string"?source:source?.path,index,row?.ok===true||single&&result?.ok!==false?"completed":row?.ok===false||result?.ok===false?"failed":"unknown","read",row?.error??result?.error);
    }
  }
  // Bounded display metadata only. No raw commands, output, Learn values,
  // or arbitrary response objects. Search terms use display redaction.
  const search=describeLocalSearch(payload);
  const commitSubject=["terminal.exec","terminal.exec.compact"].includes(action)&&result?.ok!==false&&output?.exitCode===0?observedCommitSubject(input.command,output.stdout):"";
  const details={files,omitted,...search,...(commitSubject?{commitSubject}:{}),exitCode:Number.isInteger(output?.exitCode)?output.exitCode:null,resultCount:safeInteger(output?.totalResults??output?.total),error:safeError(result?.error)};
  return files.length||omitted||commitSubject||details.query||details.searchScope||(details.exitCode!==null&&details.exitCode!==0)||details.resultCount!==null?details:null;
}
const summaryCache=new WeakMap();
function changeStats(pair,maxCells=Infinity){
  if(!pair)return historicalDiff(null,{includeText:false});
  const cached=summaryCache.get(pair);
  if(cached)return cached;
  const stats=historicalDiff(pair,{includeText:false,maxCells});
  if(stats.state==="ready")summaryCache.set(pair,stats);
  return stats;
}
// Calculate small exact summaries only once; larger rewrites remain lazy.
export function activityChangeTotals(details){
  if(!details?.files?.length||details.omitted)return null;
  let additions=0,deletions=0;
  for(const file of details.files){
    if(!["added","modified","deleted","written"].includes(file.kind)||file.outcome!=="completed")return null;
    const stats=changeStats(file.pair,4096);
    if(stats.state!=="ready")return null;
    additions+=stats.additions;deletions+=stats.deletions;
  }
  return {additions,deletions};
}
export function projectActivityDetails(details){
  if(!details)return {files:[],available:false};
  return {available:true,omitted:details.omitted??0,query:details.query??"",searchScope:details.searchScope??"",exitCode:details.exitCode,resultCount:details.resultCount,error:details.error,
    files:details.files.map(({pair,...file})=>{
      const stats=changeStats(pair);
      return {...file,diffAvailable:stats.state==="ready",additions:stats.additions,deletions:stats.deletions};
    })};
}
