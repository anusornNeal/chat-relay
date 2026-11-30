import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import {FullContractError} from "../../../full-contracts/index.mjs";
import {createLocalIntelligence} from "../integration/local-intelligence.mjs";
import {createContextService} from "../context/index.mjs";

const assert=(ok,code)=>{if(!ok)throw new FullContractError(code);};
const inside=(root,target)=>{
  if(typeof target!=="string"||!path.isAbsolute(target))return false;
  const rel=path.relative(root,target);
  return rel===""||(!path.isAbsolute(rel)&&rel!==".."&&!rel.startsWith(".."+path.sep));
};
const size=value=>Buffer.byteLength(JSON.stringify(value),"utf8");
const MAX_ENGINES=3,MAX_RESPONSE=40000;
const OBSERVATION="Published source observation only; refresh after external edits. Not an atomic filesystem snapshot.";
const cleanError=error=>{
  if(typeof error?.code==="string"&&/^full_[a-z0-9_]+$/.test(error.code))return error;
  return new FullContractError(typeof error?.message==="string"&&/^full_[a-z0-9_]+$/.test(error.message)?error.message:"full_intelligence_failed");
};
function boundedResult(value,fields=[]){
  // Never silently drop required checks, cursor fields or source revisions.
  // Large advisory arrays are explicitly truncated; otherwise fail bounded.
  while(size(value)>MAX_RESPONSE){
    const field=fields.find(key=>Array.isArray(value[key])&&value[key].length);
    assert(field,"full_response_too_large");
    value[field]=value[field].slice(0,Math.floor(value[field].length/2));
    value.truncated=true;value.coverage="partial";
  }
  return value;
}
const observed=value=>({...value,freshness:"observed-revision",observationLimit:OBSERVATION});
const projectScope=(session,binding)=>typeof session.projectKey==="string"&&/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(session.projectKey)?session.projectKey:binding.workspaceId;
function baselineOf(view){
  // Do not retain a second copy of indexed source text in an impact baseline.
  return {files:{...view.files,files:view.files.files.map(({path,fingerprint})=>({path,fingerprint}))},graph:view.graph};
}

/** Local host owns disposable source/index/graph caches and durable revision
 * publication. The parent Core must already hold the authenticated workspace
 * read reservation for each call. No independent scheduler or caller-supplied
 * filesystem root is accepted on the public wire. */
export function createRemoteIntelligenceProvider({store,taskRuntime}){
  const engines=new Map();
  let closing=false;
  async function evict(){
    if(engines.size<MAX_ENGINES)return;
    const victim=[...engines].find(([,entry])=>!entry.busy);
    assert(victim,"full_intelligence_capacity");
    engines.delete(victim[0]);await victim[1].service?.close();
  }
  async function run(call,{workspaceId,verifiedRoot,signal,verificationPaths}){
    assert(!closing&&!signal?.aborted,"full_cancelled_before_start");
    const {operation,input,principal}=call;
    const taskSessionId=input.taskSessionId;
    const task=taskRuntime.read({principal,taskSessionId}),binding=task.workspace;
    assert(binding?.state==="ready"&&binding.workspaceId===workspaceId,"full_workspace_conflict");
    const code=binding.workspaceKind==="git";
    if(code){
      assert(typeof verifiedRoot==="string"&&inside(verifiedRoot,binding.rootRef)&&inside(binding.rootRef,verifiedRoot),"full_unauthorized");
      assert(path.relative(verifiedRoot,await fs.realpath(binding.rootRef))==="","full_workspace_changed");
    }else assert(verifiedRoot===null&&(binding.mode==="none"&&["research","desktop","read-only"].includes(binding.workspaceKind)||binding.mode==="isolated"&&binding.workspaceKind==="artifact")&&["full.intelligence.context","full.intelligence.acknowledge"].includes(operation),"full_workspace_not_ready");
    const key=JSON.stringify([principal.accountId,principal.agentId,taskSessionId,workspaceId]);
    const writable=principal.scopes.includes("write");
    let entry=engines.get(key);
    if(entry){
      assert(!entry.busy,"full_intelligence_busy");
      // A context-only engine created under read grant cannot acquire write
      // authority later without a separately ACL-authorized refresh.
      if(operation==="full.intelligence.refresh"&&!entry.writable){
        engines.delete(key);await entry.service?.close();entry=null;
      }else{engines.delete(key);engines.set(key,entry);}
    }
    if(!entry){
      assert(operation==="full.intelligence.refresh"||operation==="full.intelligence.context","full_index_refresh_required");
      await evict();
      assert(!engines.has(key)&&engines.size<MAX_ENGINES,"full_intelligence_busy");
      entry={busy:true,service:null,writable,baseline:null};
      engines.set(key,entry);
      try{
        if(code){
          entry.service=await createLocalIntelligence({store,principal,taskSessionId,
            admit:async(request,work)=>{assert(!request.signal?.aborted,"full_cancelled_before_start");return work();},
            checkTarget:async target=>inside(verifiedRoot,target),
            checkPressure:()=>os.freemem()<512*1024*1024,
            limits:{source:{maxPaths:4000,gitTimeoutMs:3000},index:{maxFiles:4000,maxBytes:16*1024*1024},graph:{files:2000,symbols:12000,edges:6000,timeoutMs:3000}}});
        }else{
          const scope={...principal,projectId:projectScope(task.session,binding),workspaceId};
          const context=createContextService({scope,store,taskRuntime,graph:{capture:()=>({scope,revision:null,state:"missing",coverage:"unknown",symbols:[],edges:[]})}});
          entry.service={compose:input=>context.compose({...input,principal:scope,taskSessionId}),acknowledge:input=>context.acknowledge({...input,principal:scope,taskSessionId}),close:async()=>{}};
        }
      }catch(error){engines.delete(key);throw cleanError(error);}
    }
    entry.busy=true;
    try{
      assert(!signal?.aborted,"full_cancelled_before_start");
      const service=entry.service;
      const {taskSessionId:_id,...options}=input;
      if(operation==="full.intelligence.refresh"){
        assert(code&&writable,"full_unauthorized");
        // Full manifest reconciliation on explicit refresh, with unchanged
        // stat/AST reuse. No polling or fabricated watcher coverage.
        const budget=AbortSignal.timeout(8000);
        const result=await service.refresh({force:true,signal:signal?AbortSignal.any([signal,budget]):budget});
        const view=service.capture();
        if(!entry.baseline&&view.files.revision&&result.files?.published)entry.baseline=baselineOf(view);
        if(verificationPaths){
          assert(result.published&&view.files.revision?.coverage==="complete"&&view.files.state==="current","full_verification_revision_unavailable");
          const inputs=verificationPaths.map(key=>{
            const file=view.files.files.find(f=>f.path===key);
            assert(file,"full_verification_input_unavailable");return {key,fingerprint:file.fingerprint};
          });
          return {revision:view.files.revision,inputs};
        }
        return observed({...result,baselineRevision:entry.baseline?.files.revision??null});
      }
      if(operation==="full.intelligence.context"){
        const pack=await service.compose(options);
        return {pack,freshness:code?"observed-revision":"session-metadata",observationLimit:code?OBSERVATION:"No code workspace is bound."};
      }
      if(operation==="full.intelligence.acknowledge")return await service.acknowledge(options);
      assert(code&&service.capture().files.revision,"full_index_refresh_required");
      if(operation==="full.intelligence.search")return boundedResult(observed(service.search({...options,limit:options.limit??8})));
      if(operation==="full.intelligence.symbols")return boundedResult(observed(service.lookup({...options,limit:options.limit??8})));
      if(operation==="full.intelligence.dependencies")return boundedResult(observed(service.dependencies({...options,maxNodes:32,maxEdges:48})),["edges","nodes"]);
      if(operation==="full.intelligence.impact"){
        assert(entry.baseline&&(!options.baseGeneration||options.baseGeneration===entry.baseline.files.revision.generation),"full_impact_baseline_unavailable");
        const {baseGeneration,...proposed}=options;
        return boundedResult(observed(service.impact(entry.baseline,{...proposed,limits:{maxChanges:32,maxNodes:48,maxEdges:256}})),["contractCandidates","consumers","testCandidates","changes"]);
      }
      throw new FullContractError("full_capability_unavailable");
    }catch(error){throw cleanError(error);}
    finally{entry.busy=false;}
  }
  async function close(){
    closing=true;
    const entries=[...engines.values()];engines.clear();
    await Promise.allSettled(entries.map(entry=>entry.service?.close()));
  }
  return Object.freeze({run,close});
}
