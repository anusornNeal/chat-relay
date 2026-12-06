import fs from "node:fs/promises";
import {constants} from "node:fs";
import path from "node:path";
import {execFile} from "node:child_process";
import {promisify} from "node:util";
import {FullContractError} from "../packages/full-contracts/index.mjs";

const exec=promisify(execFile);
const MAX_FILES=100,MAX_GIT_BYTES=256*1024,MAX_FILE_BYTES=256*1024,MAX_DIFF_CHARS=12000,MAX_VIEW_BYTES=48000;
const ignoredDirectories=new Set([".git",".workspace",".relay-workspace-owner.json","node_modules",".gradle",".cache",".next","target","coverage"]);
const sensitive=/^(?:\.env(?:\.|$)|\.npmrc|\.pypirc|\.netrc|\.ssh|id_(?:rsa|ed25519|ecdsa)(?:\.|$)|(?:credentials?|secrets?|passwords?)(?:[._=-]|$))|\.(?:pem|key|p12|pfx|jks|keystore)$/i;
const require=(ok,code)=>{if(!ok)throw new FullContractError(code);};
const cancelled=signal=>require(!signal?.aborted,"full_cancelled_before_start");
const samePath=(a,b)=>process.platform==="win32"?a.toLowerCase()===b.toLowerCase():a===b;
const stamp=stat=>[stat.dev,stat.ino,stat.mode,stat.size,stat.mtimeNs,stat.ctimeNs].map(String).join(":");
const missing=error=>["ENOENT","ENOTDIR"].includes(error?.code);

/** A display policy, not an execution or general file-read API. */
export function presentationChangePath(relative){
  if(typeof relative!=="string"||relative.length===0||relative.length>1024||relative.includes("\\")||/[\u0000-\u001f\u007f:]/.test(relative)||relative.startsWith("/"))return false;
  return relative.split("/").every(part=>part&&part!=="."&&part!==".."&&!ignoredDirectories.has(part.toLowerCase())&&!sensitive.test(part)&&
    !(process.platform==="win32"&&(/[. ]$/.test(part)||/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))));
}
function parseStatus(raw){
  const parts=raw.split("\0"),files=[];
  let omitted=0;
  for(let index=0;index<parts.length;index++){
    const record=parts[index];if(!record)continue;
    const xy=record.slice(0,2),name=record.slice(3);
    const rename=/[RC]/.test(xy),previousPath=rename?parts[++index]:undefined;
    if(record[2]!==" "||!presentationChangePath(name)||rename&&!presentationChangePath(previousPath)){omitted++;continue;}
    const conflicted=xy.includes("U")||xy==="AA"||xy==="DD";
    const status=conflicted?"conflicted":xy==="??"?"untracked":rename?"renamed":xy.includes("D")?"deleted":xy.includes("A")?"added":xy.includes("T")?"type-changed":"modified";
    files.push({path:name,status,...(previousPath?{previousPath}:{}),additions:null,deletions:null,binary:null});
  }
  return {files,omitted};
}
function parseNumstat(raw){
  const records=raw.split("\0"),counts=new Map();
  for(let index=0;index<records.length;index++){
    const record=records[index];if(!record)continue;
    const match=/^(\d+|-)\t(\d+|-)\t(.*)$/s.exec(record);if(!match)continue;
    let name=match[3];
    if(name===""){index++;name=records[++index];}
    if(!presentationChangePath(name))continue;
    const binary=match[1]==="-"||match[2]==="-";
    counts.set(name,{additions:binary?null:Number(match[1]),deletions:binary?null:Number(match[2]),binary});
  }
  return counts;
}
function bounded(value){
  while(Buffer.byteLength(JSON.stringify(value))>MAX_VIEW_BYTES&&value.files?.length){value.files.pop();value.truncated=true;}
  require(Buffer.byteLength(JSON.stringify(value))<=MAX_VIEW_BYTES,"full_response_too_large");
  return value;
}

/**
 * Called only inside the existing Core workspace read admission, after current
 * principal/ownership/allowed-root checks. No path or Git revision comes from
 * the renderer except one validated relative path. Git cannot run filters,
 * external diffs, hooks, fsmonitor, a pager, or an inherited Git environment.
 */
const UTF8_FATAL_DECODER=new TextDecoder("utf-8",{fatal:true});

export async function readPresentationChanges({root,taskSessionId,workspaceId,relativePath,checkTarget,signal,redact=value=>value}){
  const observedAt=new Date().toISOString();
  const base={taskSessionId,workspaceId,source:"git-working-tree",observedAt,readOnly:true};
  const unavailable=(reason,truncated=false)=>({...base,...(relativePath!==undefined?{relativePath,text:"",additions:null,deletions:null,binary:false}:{files:[]}),state:"unavailable",reason,truncated});
  cancelled(signal);
  require(typeof root==="string"&&path.isAbsolute(root)&&typeof checkTarget==="function","full_unauthorized");
  require(relativePath===undefined||presentationChangePath(relativePath),"full_invalid_presentation_input");
  const canonical=await fs.realpath(root);
  require(samePath(canonical,root)&&await checkTarget(canonical),"full_unauthorized");
  const environment=Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^GIT_/i.test(key)));
  const git=async(args,{allowMissingHead=false}={})=>{
    cancelled(signal);
    try{
      const result=await exec("git",["--no-pager","--no-optional-locks","--literal-pathspecs","-C",root,
        "-c","core.fsmonitor=false","-c","core.untrackedCache=false","-c","gc.auto=0","-c","core.hooksPath="+(process.platform==="win32"?"NUL":"/dev/null"),...args],
        {encoding:"utf8",windowsHide:true,timeout:3000,maxBuffer:MAX_GIT_BYTES,signal,
          env:{...environment,GIT_TERMINAL_PROMPT:"0",GIT_CONFIG_NOSYSTEM:"1"}});
      cancelled(signal);return result.stdout;
    }catch(error){cancelled(signal);if(allowMissingHead&&error.code===1)return null;throw error;}
  };
  const head=()=>git(["rev-parse","--verify","--quiet","HEAD"],{allowMissingHead:true});
  const verifiedDirs=new Set();
  async function locate(relative){
    let current=root;
    const parts=relative.split("/");
    for(let index=0;index<parts.length;index++){
      current=path.join(current,parts[index]);
      if(index<parts.length-1&&verifiedDirs.has(current))continue;
      let stat;
      try{stat=await fs.lstat(current,{bigint:true});}
      catch(error){if(missing(error))return {state:"missing"};throw error;}
      if(stat.isSymbolicLink()||!samePath(await fs.realpath(current),current)||!await checkTarget(current))throw new FullContractError("full_unauthorized");
      if(index<parts.length-1){if(!stat.isDirectory())return {state:"unsupported"};verifiedDirs.add(current);}
      else return stat.isFile()?{state:"file",target:current,stat,stamp:stamp(stat)}:{state:"unsupported"};
    }
    return {state:"unsupported"};
  }
  async function newFile(found,relative){
    if(found.state!=="file")return null;
    if(found.stat.size>BigInt(MAX_FILE_BYTES))return {tooLarge:true};
    const handle=await fs.open(found.target,constants.O_RDONLY|(constants.O_NOFOLLOW??0));
    try{
      const before=await handle.stat({bigint:true});
      if(stamp(before)!==found.stamp||!before.isFile())return {changed:true};
      const buffer=Buffer.alloc(Number(before.size)+1);
      let used=0;
      while(used<buffer.length){
        cancelled(signal);
        const {bytesRead}=await handle.read(buffer,used,buffer.length-used,used);
        if(!bytesRead)break;used+=bytesRead;
      }
      if(stamp(await handle.stat({bigint:true}))!==found.stamp||BigInt(used)!==before.size)return {changed:true};
      const bytes=buffer.subarray(0,used);
      if(bytes.includes(0))return {binary:true};
      let content;
      try{content=UTF8_FATAL_DECODER.decode(bytes);}catch{return {binary:true};}
      const lines=content?content.split("\n"):[];
      const newline=content.endsWith("\n");if(newline)lines.pop();
      const additions=lines.length;
      return {additions,deletions:0,binary:false,text:"--- /dev/null\n+++ b/"+relative+"\n"+(additions?"@@ -0,0 +1,"+additions+" @@\n"+lines.map(line=>"+"+line).join("\n")+"\n"+(!newline?"\\ No newline at end of file\n":""):"")};
    }finally{await handle.close();}
  }
  try{
    const initial=await Promise.allSettled([
      git(["rev-parse","--show-toplevel"]),
      git(["config","--null","--get-regexp","^filter\\..*\\.(clean|process)$"],{allowMissingHead:true}),
      head(),
    ]);
    const topResult=initial[0];if(topResult.status==="rejected")throw topResult.reason;
    const top=topResult.value.trim();
    require(samePath(await fs.realpath(top),root),"full_unauthorized");
    // status/diff may otherwise invoke clean/process drivers even when
    // --no-ext-diff and --no-textconv are present. Custom filters are an
    // explicit unsupported display case; monitoring must never execute them.
    const filterResult=initial[1];if(filterResult.status==="rejected")throw filterResult.reason;
    const filters=filterResult.value;
    if(filters&&filters.split("\0").some(record=>record.slice(record.indexOf("\n")+1).trim()))return unavailable("Diff preview is unavailable for repositories with custom Git filters.");
    if(initial[2].status==="rejected")throw initial[2].reason;
    const baseline=initial[2].value;
    const statusArgs=relativePath===undefined
      ?["status","--porcelain=v1","-z","--untracked-files=all","--ignore-submodules=all"]
      :["status","--porcelain=v1","-z","--untracked-files=all","--ignore-submodules=all","--",relativePath];
    const {files,omitted}=parseStatus(await git(statusArgs));
    if(relativePath===undefined){
      let counts=new Map(),countsUnavailable=false;
      if(baseline){
        try{counts=parseNumstat(await git(["diff","--numstat","-z","--find-renames","--no-ext-diff","--no-textconv","--ignore-submodules=all",baseline.trim(),"--"]));}
        catch(error){cancelled(signal);countsUnavailable=true;}
      }
      cancelled(signal);
      require(samePath(await fs.realpath(root),root)&&await checkTarget(root),"full_unauthorized");
      const candidates=files.slice(0,MAX_FILES),safe=[],locations=await Promise.allSettled(candidates.map(file=>locate(file.path)));
      let inaccessible=0;
      for(let index=0;index<candidates.length;index++){
        if(locations[index].status==="rejected"){inaccessible++;continue;}
        const file=candidates[index];safe.push({...file,...(file.status!=="conflicted"?counts.get(file.path):{})});
      }
      cancelled(signal);
      return bounded({...base,state:"ready",files:safe,
        truncated:files.length>MAX_FILES||omitted>0||inaccessible>0,omitted:omitted+inaccessible,countsUnavailable});
    }
    const selected=files.find(file=>file.path===relativePath);
    if(!selected)return unavailable("File is no longer in the changed files list.");
    if(selected.status==="conflicted")return unavailable("Resolve the merge conflict to view a single diff.");
    const found=await locate(relativePath);
    if(found.state==="unsupported")return unavailable("This file type has no text diff.");
    if(selected.previousPath)await locate(selected.previousPath);
    let result;
    if(selected.status==="untracked"||!baseline)result=await newFile(found,relativePath);
    else{
      // Bounded numstat counts use the same HEAD/worktree comparison as the
      // patch. The literal pathspec prevents option/glob interpretation.
      const paths=[...(selected.previousPath?[selected.previousPath]:[]),relativePath];
      const args=["--find-renames","--no-ext-diff","--no-textconv","--ignore-submodules=all",baseline.trim(),"--",...paths];
      const compared=await Promise.allSettled([git(["diff","--numstat","-z",...args]),git(["diff","--no-color","--unified=3",...args])]);
      const failed=compared.find(value=>value.status==="rejected");if(failed)throw failed.reason;
      const counts=parseNumstat(compared[0].value).get(relativePath);
      result={text:compared[1].value,additions:counts?.additions??null,deletions:counts?.deletions??null,binary:counts?.binary===true};
    }
    cancelled(signal);
    const after=await locate(relativePath);
    if(found.state!==after.state||found.stamp!==after.stamp||await head()!==baseline||result?.changed)return unavailable("Files changed while reading. Refresh to try again.");
    require(samePath(await fs.realpath(root),root)&&await checkTarget(root),"full_unauthorized");
    if(!result)return unavailable("File is no longer available.");
    if(result.tooLarge)return unavailable("File exceeds the diff display limit.",true);
    if(result.binary)return {...unavailable("Binary file. No text diff."),binary:true};
    if(!result.text)return unavailable("No text difference from HEAD.");
    // Redact before display truncation so credentials crossing the cut are
    // treated as one source string; never persist raw source in presentation.
    const safe=redact(result.text,result.text.length);
    const text=safe.slice(0,MAX_DIFF_CHARS).toWellFormed();
    return bounded({...base,relativePath,state:"ready",text,additions:result.additions,deletions:result.deletions,binary:false,truncated:safe.length>text.length});
  }catch(error){
    cancelled(signal);
    if(error?.code==="full_unauthorized"||error?.code==="full_invalid_presentation_input")throw error;
    const limited=error?.code==="ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
    return unavailable(limited?"Changes exceed the display limit.":"Changes are unavailable. Refresh to try again.",limited);
  }
}
