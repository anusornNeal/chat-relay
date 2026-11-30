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
const batchError=(kind,code)=>({kind,ok:false,error:{code}});
function queryResult(service,kind,options){
  if(kind==="search")return boundedResult(observed(service.search({...options,limit:options.limit??8})));
  if(kind==="symbols")return boundedResult(observed(service.lookup({...options,limit:options.limit??8})));
  if(kind==="dependencies")return boundedResult(observed(service.dependencies({...options,maxNodes:32,maxEdges:48})),["edges","nodes"]);
  throw new FullContractError("full_capability_unavailable");
}
async function batchQueries(service,input,result){
  // Reserve the exact encoded space Core needs for explicit per-file errors.
  // Successful source reads may replace those placeholders within the same cap.
  const reserve=input.readPaths?size({reads:input.readPaths.map(relativePath=>({relativePath,ok:false,error:{code:"full_response_too_large"}}))})+256:0;
  const limit=MAX_RESPONSE-reserve;
  // A focused-only call already carries provenance in its pack. Do not
  // send duplicate index/graph statistics and verbose component metadata.
  const focusedOnly=input.taskContext&&!input.queries&&!input.readPaths;
  const response=focusedOnly?{
    published:result.published,baselineRevision:result.baselineRevision,batchComplete:result.published===true,
    ...(!result.published?{refreshFailure:{files:{state:result.files?.state,error:result.files?.error},graph:{state:result.graph?.state,error:result.graph?.error}}}:{})
  }:{...result,batchComplete:result.published===true};
  if(input.taskContext){
    let context;
    try{
      assert(result.published===true,"full_index_refresh_required");
      const {budgetBytes=input.taskContext.detail==="expanded"?16000:12000,...options}=input.taskContext;
      context={ok:true,pack:await service.compose({...options,budgetBytes,focused:true})};
    }catch(error){context={ok:false,error:{code:cleanError(error).code}};}
    response.taskContext=context;
    if(size(response)>limit){
      response.taskContext={ok:false,error:{code:"full_response_too_large"}};
      response.truncated=true;response.coverage="partial";
    }
    if(!response.taskContext.ok||response.taskContext.pack.requiredContextUnavailable||!["current","partial"].includes(response.taskContext.pack.taskFocus?.state))response.batchComplete=false;
  }
  if(input.queries){
    response.queries=input.queries.map(({kind})=>batchError(kind,"full_response_too_large"));
    assert(size(response)<=limit,"full_response_too_large");
    for(let i=0;i<input.queries.length;i++){
      const {kind,...options}=input.queries[i];
      let item;
      try{
        // A failed refresh must not return old cache results as fresh queries.
        assert(result.published===true,"full_index_refresh_required");
        item={kind,ok:true,result:queryResult(service,kind,options)};
      }catch(error){item=batchError(kind,cleanError(error).code);}
      response.queries[i]=item;
      if(size(response)>limit){
        response.queries[i]=batchError(kind,"full_response_too_large");
        response.truncated=true;response.coverage="partial";
      }
      if(!response.queries[i].ok)response.batchComplete=false;
    }
  }
  assert(size(response)<=limit,"full_response_too_large");
  return response;
}
const projectScope=(session,binding)=>typeof session.projectKey==="string"&&/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(session.projectKey)?session.projectKey:binding.workspaceId;
function baselineOf(view){
  // Do not retain a second copy of indexed source text in an impact baseline.
  return {files:{...view.files,files:view.files.files.map(({path,fingerprint})=>({path,fingerprint}))},graph:view.graph};
}

/** Local host owns disposable source/index/graph caches and durable revision
 * publication. The parent Core must already hold the authenticated workspace
 * read reservation for each call. No independent scheduler or caller-supplied
 * filesystem root is accepted on the public wire. */
export function createRemoteIntelligenceProvider({store,taskRuntime,batchEnabled=false,taskContextEnabled=false,taskContextExpandEnabled=false}){
  const engines=new Map(),activeScopes=new Map(),forgetting=new Set();
  const scopeKeyOf=(principal,taskSessionId)=>JSON.stringify([principal.accountId,principal.agentId,taskSessionId]);
  let closing=false;
  async function closeEntry(key,entry){
    // Keep the retiring entry discoverable until its real close settles, even
    // when another task's LRU eviction initiated it.
    if(!entry.closePromise){
      entry.retiring=true;
      entry.closePromise=Promise.resolve().then(()=>entry.service?.close());
    }
    await entry.closePromise;
    if(engines.get(key)===entry)engines.delete(key);
  }
  async function evict(){
    if(engines.size<MAX_ENGINES)return;
    const victim=[...engines].find(([,entry])=>!entry.busy&&!entry.retiring&&!forgetting.has(entry.scopeKey));
    assert(victim,"full_intelligence_capacity");
    await closeEntry(victim[0],victim[1]);
  }
  async function run(call,options){
    const scopeKey=scopeKeyOf(call.principal,call.input.taskSessionId);
    assert(!closing&&!options.signal?.aborted,"full_cancelled_before_start");
    assert(!forgetting.has(scopeKey),"full_session_busy");
    activeScopes.set(scopeKey,(activeScopes.get(scopeKey)??0)+1);
    try{return await runScoped(call,options,scopeKey);}
    finally{const remaining=activeScopes.get(scopeKey)-1;if(remaining)activeScopes.set(scopeKey,remaining);else activeScopes.delete(scopeKey);}
  }
  async function runScoped(call,{workspaceId,verifiedRoot,signal,verificationPaths},scopeKey){
    assert(!closing&&!signal?.aborted,"full_cancelled_before_start");
    const {operation,input,principal}=call;
    const batch=operation==="full.intelligence.refresh"&&(input.queries!==undefined||input.readPaths!==undefined);
    assert(!batch||batchEnabled,"full_capability_unavailable");
    assert(input.taskContext===undefined||taskContextEnabled,"full_capability_unavailable");
    assert(input.taskContext?.detail===undefined||taskContextExpandEnabled,"full_capability_unavailable");
    const taskSessionId=input.taskSessionId;
    const task=taskRuntime.read({principal,taskSessionId}),binding=task.workspace;
    assert(binding?.state==="ready"&&binding.workspaceId===workspaceId,"full_workspace_conflict");
    const code=binding.workspaceKind==="git";
    if(code){
      assert(typeof verifiedRoot==="string"&&inside(verifiedRoot,binding.rootRef)&&inside(binding.rootRef,verifiedRoot),"full_unauthorized");
      assert(path.relative(verifiedRoot,await fs.realpath(binding.rootRef))==="","full_workspace_changed");
    }else assert(verifiedRoot===null&&(binding.mode==="none"&&["research","desktop","read-only"].includes(binding.workspaceKind)||binding.mode==="isolated"&&binding.workspaceKind==="artifact")&&["full.intelligence.context","full.intelligence.acknowledge"].includes(operation),"full_workspace_not_ready");
    assert(!closing&&!signal?.aborted,"full_cancelled_before_start");
    const key=JSON.stringify([principal.accountId,principal.agentId,taskSessionId,workspaceId]);
    const writable=principal.scopes.includes("write");
    let entry=engines.get(key);
    if(entry){
      assert(!entry.busy&&!entry.retiring,"full_intelligence_busy");
      // A context-only engine created under read grant cannot acquire write
      // authority later without a separately ACL-authorized refresh.
      if(operation==="full.intelligence.refresh"&&!entry.writable){
        await closeEntry(key,entry);entry=null;
      }else{engines.delete(key);engines.set(key,entry);}
    }
    if(!entry){
      assert(operation==="full.intelligence.refresh"||operation==="full.intelligence.context","full_index_refresh_required");
      await evict();
      assert(!closing&&!signal?.aborted,"full_cancelled_before_start");
      assert(!engines.has(key)&&engines.size<MAX_ENGINES,"full_intelligence_busy");
      entry={busy:true,service:null,writable,baseline:null,scopeKey,retiring:false,closePromise:null};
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
        const result=await service.refresh({force:true,filesOnly:Boolean(verificationPaths),signal:signal?AbortSignal.any([signal,budget]):budget});
        const view=verificationPaths?{files:service.captureFiles()}:service.capture();
        if(!verificationPaths&&!entry.baseline&&view.files.revision&&result.published&&view.graph.revision?.generation===view.files.revision.generation)entry.baseline=baselineOf(view);
        if(verificationPaths){
          assert(result.published&&view.files.revision?.coverage==="complete"&&view.files.state==="current","full_verification_revision_unavailable");
          const inputs=verificationPaths.map(key=>{
            const file=view.files.files.find(f=>f.path===key);
            assert(file,"full_verification_input_unavailable");return {key,fingerprint:file.fingerprint};
          });
          return {revision:view.files.revision,inputs};
        }
        const response=observed({...result,baselineRevision:entry.baseline?.files.revision??null});
        return batch||input.taskContext!==undefined?await batchQueries(service,input,response):response;
      }
      if(operation==="full.intelligence.context"){
        const pack=await service.compose(options);
        return {pack,freshness:code?"observed-revision":"session-metadata",observationLimit:code?OBSERVATION:"No code workspace is bound."};
      }
      if(operation==="full.intelligence.acknowledge")return await service.acknowledge(options);
      assert(code&&service.captureFiles().revision,"full_index_refresh_required");
      if(["full.intelligence.search","full.intelligence.symbols","full.intelligence.dependencies"].includes(operation))return queryResult(service,operation.slice("full.intelligence.".length),options);
      if(operation==="full.intelligence.impact"){
        assert(entry.baseline&&(!options.baseGeneration||options.baseGeneration===entry.baseline.files.revision.generation),"full_impact_baseline_unavailable");
        const {baseGeneration,...proposed}=options;
        return boundedResult(observed(service.impact(entry.baseline,{...proposed,limits:{maxChanges:32,maxNodes:48,maxEdges:256}})),["contractCandidates","consumers","testCandidates","changes"]);
      }
      throw new FullContractError("full_capability_unavailable");
    }catch(error){throw cleanError(error);}
    finally{entry.busy=false;}
  }
  async function forgetSession({principal,taskSessionId,signal},commit){
    assert(typeof commit==="function","full_commit_required");
    assert(principal.scopes.includes("write"),"full_unauthorized");
    taskRuntime.read({principal,taskSessionId});
    assert(!closing&&!signal?.aborted,"full_cancelled_before_start");
    const scopeKey=scopeKeyOf(principal,taskSessionId);
    // Count the whole run, including root validation and engine creation awaits.
    // Busy work is rejected, never cancelled or silently stolen for deletion.
    assert(!activeScopes.has(scopeKey)&&!forgetting.has(scopeKey),"full_session_busy");
    forgetting.add(scopeKey);
    try{
      const owned=[...engines].filter(([,entry])=>entry.scopeKey===scopeKey);
      assert(owned.every(([,entry])=>!entry.busy),"full_session_busy");
      for(const [key,entry] of owned)await closeEntry(key,entry);
      assert(!closing&&!signal?.aborted,"full_cancelled_before_start");
      // The caller repeats durable ownership/CAS/job/claim guards here. Keep
      // the fence until that commit has settled; a failed commit is not ACK.
      return await commit();
    }finally{forgetting.delete(scopeKey);}
  }
  async function close(){
    closing=true;
    await Promise.allSettled([...engines].map(([key,entry])=>closeEntry(key,entry)));
  }
  return Object.freeze({run,forgetSession,close});
}
