import {createHash} from "node:crypto";
import {setImmediate as yieldTurn} from "node:timers/promises";
import {validateRevision} from "../../../../full-contracts/index.mjs";
import {eligiblePath} from "./git-source.mjs";

const ID=/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const assert=(condition,code)=>{if(!condition)throw new Error(code);};
const same=(a,b)=>["accountId","agentId","projectId","workspaceId"].every(k=>a?.[k]===b[k]);
const within=(relative,hint)=>relative===hint||relative.startsWith(hint+"/");
const digest=value=>"sha256:"+createHash("sha256").update(value).digest("hex");
const bounded=(value,fallback,max)=>Number.isSafeInteger(value)&&value>0&&value<=max?value:fallback;
const sortedFiles=map=>[...map.values()].sort((a,b)=>a.path<b.path?-1:a.path>b.path?1:0);
// Bounded batches always settle before an admission lease can be released,
// including when one read fails authorization or detects an external edit.
async function settledMap(rows,work){
  const results=await Promise.allSettled(rows.map(async row=>work(row)));
  const failed=results.find(r=>r.status==="rejected");
  if(failed)throw failed.reason;
  return results.map(r=>r.value);
}
function fingerprint(files,head,coverage){
  const hash=createHash("sha256");hash.update(JSON.stringify([head,coverage]));
  for(const file of files)hash.update(JSON.stringify([file.path,file.fingerprint]));
  return "sha256:"+hash.digest("hex");
}
function queryTerms(query){
  assert(typeof query==="string"&&query.trim().length>0&&query.length<=256,"full_invalid_index_query");
  const phrase=query.trim().toLowerCase(),terms=[...new Set(phrase.split(/\s+/u).filter(Boolean))];
  assert(terms.length<=8,"full_invalid_index_query");return {phrase,terms};
}
function lexical(files,query,maxMatches=1000){
  const {phrase,terms}=queryTerms(query),hits=[];
  let truncated=false;
  for(const file of files){
    const pathname=file.path.toLowerCase(),folded=file.text.toLowerCase();
    if(!terms.every(term=>folded.includes(term)||pathname.includes(term)))continue;
    const lines=file.text.split(/\r?\n/u);
    for(let index=0;index<lines.length;index++){
      const line=lines[index],lower=line.toLowerCase();
      if(!terms.every(term=>lower.includes(term)||pathname.includes(term)))continue;
      // Path-only hits appear once, not on every line of a matching file.
      const matches=terms.filter(term=>lower.includes(term)).length;
      if(matches===0&&index!==0)continue;
      if(hits.length>=maxMatches){truncated=true;break;}
      const first=Math.max(0,lower.indexOf(terms.find(term=>lower.includes(term))??phrase));
      const start=Math.max(0,first-60);
      hits.push({path:file.path,line:index+1,column:first+1,preview:line.slice(start,start+240),
        fingerprint:file.fingerprint,score:matches*3+(lower.includes(phrase)?5:0)+(pathname.includes(phrase)?2:0),matchKind:matches?"lexical-text":"lexical-path"});
    }
    if(truncated)break;
  }
  hits.sort((a,b)=>b.score-a.score||(a.path<b.path?-1:a.path>b.path?1:a.line-b.line));
  return {hits,truncated};
}
/**
 * Disposable per-workspace index. One atomic immutable generation is visible.
 * Durable revision ownership stays with the injected REL-48 authority.
 * Refresh/fallback run in a trusted REL-47 admitted background job; this class
 * only yields/cancels bounded chunks and never introduces a second scheduler.
 */
export function createFileIndex({scope,source,readRevision,publishRevision,checkPressure=()=>false,limits={},clock=Date.now}={}){
  assert(scope&&["accountId","agentId","projectId","workspaceId"].every(k=>typeof scope[k]==="string"&&ID.test(scope[k])),"full_invalid_index_scope");
  scope=Object.freeze(Object.fromEntries(["accountId","agentId","projectId","workspaceId"].map(k=>[k,scope[k]])));
  assert(source&&typeof source.list==="function"&&typeof source.read==="function"&&typeof source.stamp==="function"&&typeof source.head==="function","full_index_source_required");
  assert(typeof readRevision==="function"&&typeof publishRevision==="function","full_revision_authority_required");
  const maxFiles=bounded(limits.maxFiles,12000,50000),maxBytes=bounded(limits.maxBytes,32*1024*1024,128*1024*1024);
  const chunk=bounded(limits.chunk,32,256),maxFallback=bounded(limits.maxFallbackFiles,128,1024);
  const ttl=bounded(limits.ttlMs,30*60*1000,24*60*60*1000);
  let current=null,inFlight=null,mutation=0,full=true,disposed=false,lastAccess=clock();
  const hints=new Set();
  const check=principal=>{assert(!disposed,"full_index_disposed");assert(same(principal,scope),"full_unauthorized");};
  function evictExpired(){
    if(!inFlight&&current&&clock()-lastAccess>=ttl){current=null;full=true;hints.clear();mutation++;}
  }
  function markDirty({principal,paths=[],overflow=false}){
    check(principal);mutation++;
    if(overflow||!Array.isArray(paths)||paths.length>256){full=true;hints.clear();return;}
    for(const relative of paths){
      if(!eligiblePath(relative)||/(?:^|\/)(?:\.gitignore|\.gitattributes|\.gitmodules)$/.test(relative)){full=true;hints.clear();break;}
      hints.add(relative);
      if(hints.size>256){full=true;hints.clear();break;}
    }
  }
  const stale=()=>full||hints.size>0;
  function state(){
    if(inFlight)return current?"rebuilding":"missing";
    if(!current)return "missing";
    if(stale())return "stale";
    return current.revision.coverage==="complete"?"current":"partial";
  }
  async function checkpoint(signal){
    if(disposed||signal?.aborted)throw new Error("full_index_cancelled");
    if(await checkPressure()===true)throw new Error("full_index_resource_pressure");
    await yieldTurn();
    if(disposed||signal?.aborted)throw new Error("full_index_cancelled");
  }
  async function build({signal,force}){
    const token=mutation;
    let whole=force||full||!current;
    const previous=current;
    const changed=[...hints].sort();
    let listed=await source.list(whole?{}:{paths:changed});
    if(!whole&&listed.head!==previous.head){whole=true;listed=await source.list({});}
    const previousMap=previous?.files??new Map();
    const files=whole?new Map():new Map(previousMap);
    if(!whole)for(const key of files.keys())if(changed.some(hint=>within(key,hint)))files.delete(key);
    let total=[...files.values()].reduce((sum,f)=>sum+f.bytes,0);
    let incomplete=!listed.complete||(!whole&&previous.revision.coverage!=="complete"),omitted=listed.omitted??0,reused=0,read=0;
    const observed=new Map(),states={};
    const concurrency=Math.min(chunk,8);
    for(let i=0;i<listed.paths.length;){
      await checkpoint(signal);
      if(files.size>=maxFiles){incomplete=true;omitted+=listed.paths.length-i;break;}
      const batch=listed.paths.slice(i,i+Math.min(concurrency,maxFiles-files.size));
      const results=await settledMap(batch,relative=>source.read(relative,previousMap.get(relative)));
      i+=batch.length;
      for(let j=0;j<batch.length;j++){
        const relative=batch[j],result=results[j];
        if(result.state==="changed")throw new Error("full_index_inputs_changed");
        if(result.stamp!==undefined)observed.set(relative,result.stamp);
        states[result.state]=(states[result.state]??0)+1;
        if(result.state==="ready"){
          if(result.reused)reused++;else read++;
          if(total+result.entry.bytes>maxBytes){incomplete=true;omitted++;continue;}
          files.set(relative,result.entry);total+=result.entry.bytes;
        }else if(!["excluded","missing"].includes(result.state)){incomplete=true;omitted++;}
      }
    }
    // Verify the covered manifest and observed stat fingerprints before atomic
    // publication. Watcher hints during build also invalidate the generation.
    await checkpoint(signal);
    const again=await source.list(whole?{}:{paths:changed});
    if(again.head!==listed.head||JSON.stringify(again.paths)!==JSON.stringify(listed.paths)||again.complete!==listed.complete)throw new Error("full_index_inputs_changed");
    const observations=[...observed];
    for(let i=0;i<observations.length;i+=concurrency){
      await checkpoint(signal);
      const batch=observations.slice(i,i+concurrency);
      const stamps=await settledMap(batch,([relative])=>source.stamp(relative));
      if(stamps.some((stamp,j)=>stamp!==batch[j][1]))throw new Error("full_index_inputs_changed");
    }
    if(token!==mutation||await source.head()!==listed.head)throw new Error("full_index_inputs_changed");
    const authoritative=await readRevision(scope);
    if(authoritative!==null&&authoritative!==undefined)validateRevision(authoritative);
    if(authoritative&&authoritative.workspaceId!==scope.workspaceId)throw new Error("full_revision_scope_mismatch");
    if(!whole&&(!authoritative||authoritative.generation!==previous.revision.generation||authoritative.fingerprint!==previous.revision.fingerprint))throw new Error("full_revision_conflict");
    const expectedGeneration=authoritative?.generation??0;
    const coverage=incomplete?"partial":"complete",ordered=sortedFiles(files);
    const revision=Object.freeze(validateRevision({workspaceId:scope.workspaceId,generation:expectedGeneration+1,fingerprint:fingerprint(ordered,listed.head,coverage),coverage}));
    if(token!==mutation||disposed||signal?.aborted)throw new Error("full_index_inputs_changed");
    const ack=await publishRevision({scope,expectedGeneration,revision});
    if(ack?.acknowledged!==true||ack.revision?.generation!==revision.generation||ack.revision?.fingerprint!==revision.fingerprint||ack.revision?.workspaceId!==scope.workspaceId||ack.revision?.coverage!==coverage)
      throw new Error("full_revision_publish_failed");
    if(disposed)throw new Error("full_index_cancelled");
    // The immutable generation may already be stale after an asynchronous
    // authority ACK. Never discard intervening watcher hints.
    current={revision,files,ordered:Object.freeze(ordered),head:listed.head,bytes:total,stats:Object.freeze({files:files.size,bytes:total,read,reused,omitted,states:Object.freeze(states),whole})};
    if(token===mutation){full=false;hints.clear();}
    lastAccess=clock();
    return {published:true,revision,state:stale()?"stale":coverage==="complete"?"current":"partial",stats:{...current.stats}};
  }
  function refresh({principal,signal,force=false}){
    check(principal);evictExpired();
    if(inFlight)return inFlight;
    if(current&&!stale()&&!force)return Promise.resolve({published:false,revision:current.revision,state:state(),stats:{...current.stats}});
    inFlight=(async()=>{
      try{return await build({signal,force});}
      catch(error){
        full=true;
        // Failure never publishes half-built contents; preserve prior generation.
        return {published:false,revision:current?.revision??null,state:current?"stale":"missing",error:error.message?.startsWith("full_")?error.message:"full_index_source_failed"};
      }finally{inFlight=null;}
    })();
    return inFlight;
  }
  function capture({principal}){
    check(principal);evictExpired();lastAccess=clock();
    return {scope,revision:current?.revision??null,state:state(),head:current?.head??null,
      files:current?current.ordered.slice():[],stats:current?{...current.stats}:null,
      limitations:["Git ignore and sensitive/generated path policy excludes content","watcher hints plus bounded manifest/stat reconciliation, not an atomic filesystem snapshot"]};
  }
  function query({principal,query,limit=30,cursor}){
    const view=capture({principal}),terms=queryTerms(query),queryKey=digest(terms.phrase);
    limit=bounded(limit,30,100);
    if(!view.revision)return {state:view.state,revision:null,results:[],nextCursor:null,coverage:"unknown",fallbackAvailable:true};
    const key=view.revision.fingerprint+":"+view.revision.generation;
    let offset=0;
    if(cursor){assert(cursor.key===key&&cursor.queryKey===queryKey&&Number.isSafeInteger(cursor.offset)&&cursor.offset>=0&&cursor.offset<=1000,"full_index_cursor_stale");offset=cursor.offset;}
    const {hits,truncated}=lexical(view.files,query);
    return {state:view.state,revision:view.revision,coverage:view.revision.coverage,results:hits.slice(offset,offset+limit),
      truncated,nextCursor:offset+limit<hits.length?{key,queryKey,offset:offset+limit}:null,
      fallbackAvailable:view.state!=="current",algorithm:"deterministic-lexical-substring"};
  }
  async function fallback({principal,query,paths,signal,limit=30}){
    check(principal);queryTerms(query);
    const listed=await source.list(paths?{paths}:{});
    const files=[];let bytes=0,omitted=Math.max(0,listed.paths.length-maxFallback),incomplete=!listed.complete||omitted>0;
    const candidates=listed.paths.slice(0,maxFallback);
    for(let i=0;i<candidates.length;i++){
      if(i%chunk===0)await checkpoint(signal);
      const r=await source.read(candidates[i]);
      if(r.state==="ready"&&bytes+r.entry.bytes<=maxBytes){files.push(r.entry);bytes+=r.entry.bytes;}
      else if(!["missing","excluded"].includes(r.state)){incomplete=true;omitted++;}
    }
    const {hits,truncated}=lexical(files,query);
    return {state:"current-source-fallback",revision:null,coverage:"partial",observedCoverage:incomplete?"partial":"complete",searchScope:paths?"requested-paths":"workspace",results:hits.slice(0,bounded(limit,30,100)),truncated:truncated||omitted>0,
      omitted,algorithm:"deterministic-lexical-substring",limitations:["observed source reads only; no published index revision or atomic filesystem snapshot"]};
  }
  function dispose({principal}){check(principal);disposed=true;current=null;hints.clear();mutation++;}
  return Object.freeze({markDirty,refresh,capture,query,fallback,dispose});
}
