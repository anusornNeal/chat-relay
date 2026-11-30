import {createHash,randomUUID} from "node:crypto";
import {taskFocus,criterionAnchorSummary} from "./task-focus.mjs";
const id=v=>typeof v==="string"&&/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(v);
const assert=(ok,code)=>{if(!ok)throw Error(code);};
const digest=v=>createHash("sha256").update(JSON.stringify(v)).digest("hex");
const size=v=>Buffer.byteLength(JSON.stringify(v),"utf8");
const same=(a,b)=>["accountId","agentId","projectId","workspaceId"].every(k=>a?.[k]===b?.[k]);
const text=(v,max=512)=>typeof v==="string"?v.slice(0,max):"";
const array=(v,max)=>Array.isArray(v)?v.slice(0,max):[];
const PHASES=new Set(["prepare","read","execute","verify","complete","review","implement","test","resume"]);
const sourceStamp=view=>digest([view?.revision??null,view?.state??"missing",view?.coverage??"unknown"]);
const taskStamp=view=>digest([view?.session?.revision,view?.session?.status,view?.cursor?.producerEpoch,view?.cursor?.sequence,view?.taskRuntime?.planRevision,view?.observedJobOutcomes,view?.workspace?.state]);
function item(kind,content,source,essential=false,identity=null){
  const fingerprint=digest([kind,content,source]);
  return {itemId:digest([kind,identity??content]),kind,content,source,essential,fingerprint};
}
// One-shot packs need source provenance, not delivery-cache identities.
function compactFocusedRow(row){
  const {kind,content,source,essential}=row;
  if(kind!=="code-candidate")return {kind,content,source,...(essential?{essential:true}:{})};
  return {kind,content,source:{kind:source.kind,revisionRef:"fileRevision",fingerprint:source.fingerprint,freshness:source.freshness,authority:false}};
}
function essentials(task,requirements,focused=false){
  const s=task.session,f=s.facts,rows=[],explicit=new Set();
  for(const value of requirements){if(focused&&explicit.has(value))continue;explicit.add(value);rows.push(item("user-requirement",value,{kind:"explicit-current-user-requirement",revision:s.revision},true));}
  for(const [field,kind] of [["requirements","recorded-requirement"],["decisions","decision"],["blockers","blocker"],["nextSteps","next-step"]])
    for(const value of array(f[field],32)){if(focused&&field==="requirements"&&explicit.has(value))continue;rows.push(item(kind,value,{kind:"main-agent-checkpoint",revision:s.revision},true));}
  rows.push(item("task-state",{taskSessionId:s.taskSessionId??s.id,status:s.status,phase:task.taskRuntime?.phase??null,revision:s.revision,unresolvedJobs:task.jobSummary?.unresolved??null,qaStatus:task.qaStatus??"not-assessed"},{kind:"session-projection",revision:s.revision},true));
  if(task.workspace)rows.push(item("workspace",{workspaceId:task.workspace.workspaceId,mode:task.workspace.mode,state:task.workspace.state,workspaceKind:task.workspace.workspaceKind,baseCommit:task.workspace.baseCommit??null},{kind:"durable-workspace-binding",revision:s.revision},true));
  else rows.push(item("workspace-unavailable","No workspace binding observed",{kind:"session-projection",revision:s.revision},true));
  if(f.verificationPlan)rows.push(item("verification-plan",f.verificationPlan,{kind:"declared-verification-plan",revision:s.revision,authority:false},true));
  for(const e of array(f.evidence,32))rows.push(item("observed-evidence",e,{kind:"recorded-evidence",revision:e.revision,freshness:"requires-verification"},true,e.evidenceId));
  for(const j of array(task.observedJobOutcomes,32))rows.push(item("job-outcome",j,{kind:"durable-job-projection",revision:s.revision},true,j.jobId));
  return rows;
}
function optional(task,graph,learn,query,phase){
  const s=task.session,f=s.facts,rows=[];
  for(const value of array(f.changedFiles,128))rows.push(item("changed-file",value,{kind:"main-agent-checkpoint",revision:s.revision}));
  if(f.summary)rows.push(item("narrative-summary",text(f.summary,2048),{kind:"main-agent-checkpoint",revision:s.revision}));
  for(const value of array(f.outcomes,32))rows.push(item("reported-outcome",value,{kind:"main-agent-checkpoint",revision:s.revision}));
  for(const step of array(task.taskRuntime?.steps,32))rows.push(item("task-step",{stepId:step.stepId,title:step.title,state:step.state,outcomeKind:step.outcomeKind},{kind:step.outcomeKind==="observed-job"?"durable-job-projection":"main-agent-checkpoint",revision:s.revision},false,step.stepId));
  for(const m of array(learn,64)){
    if(!id(m.memoryId)||typeof m.content!=="string")continue;
    rows.push(item("learn-retrieval",text(m.content,2048),{kind:"explicit-learn-result",memoryId:m.memoryId,revision:text(m.revision,128)||null,freshness:"retrieved-not-revalidated",authority:false},false,m.memoryId));
  }
  if(graph?.revision){
    const terms=query.toLowerCase().split(/\s+/).filter(Boolean).slice(0,8),changed=new Set(f.changedFiles??[]);
    const scoreSymbol=s=>terms.reduce((n,t)=>n+Number((s.name+" "+s.source.path).toLowerCase().includes(t))*3,0)+(changed.has(s.source.path)?5:0);
    const symbols=graph.symbols.map(s=>({s,score:scoreSymbol(s)})).filter(x=>x.score>0).sort((a,b)=>b.score-a.score||a.s.id.localeCompare(b.s.id)).slice(0,100);
    for(const {s} of symbols)rows.push(item("symbol",{name:s.name,kind:s.kind,source:s.source,confidence:s.confidence},{kind:"graph",revision:graph.revision,freshness:["syntax-only","partial"].includes(graph.state)?"observed-revision":"stale",coverage:graph.coverage},false,s.id));
    if(["verify","review","test"].includes(phase))for(const e of graph.edges.filter(e=>changed.has(e.from)||changed.has(e.to)).slice(0,64))rows.push(item("dependency",{from:e.from,to:e.to,resolution:e.resolution,source:e.source},{kind:"graph",revision:graph.revision,freshness:graph.state,coverage:graph.coverage},false,[e.from,e.source.offset]));
  }
  const terms=query.toLowerCase().split(/\s+/).filter(Boolean).slice(0,8);
  return rows.map(row=>{const content=JSON.stringify(row.content).toLowerCase();return {row,score:terms.reduce((sum,t)=>sum+Number(content.includes(t))*2,0)+(["task-step","changed-file"].includes(row.kind)?3:0)+(phase==="resume"&&row.kind==="narrative-summary"?5:0)};}).sort((a,b)=>b.score-a.score||a.row.itemId.localeCompare(b.row.itemId)).map(x=>x.row);
}
export function createContextService({scope,store,taskRuntime,graph,fileIndex,clock=Date.now,ttlMs=10*60*1000,maxDeliveries=64}={}){
  assert(scope&&["accountId","agentId","projectId","workspaceId"].every(k=>id(scope[k]))&&store&&taskRuntime&&typeof graph?.capture==="function","full_context_provider_required");
  scope=Object.freeze(Object.fromEntries(["accountId","agentId","projectId","workspaceId"].map(k=>[k,scope[k]])));
  assert(Number.isSafeInteger(maxDeliveries)&&maxDeliveries>0&&maxDeliveries<=128&&Number.isSafeInteger(ttlMs)&&ttlMs>0&&ttlMs<=3600000,"full_context_cache_limit");
  const issued=new Map();
  function prune(){for(const [key,value] of issued)if(clock()-value.at>=ttlMs)issued.delete(key);while(issued.size>=maxDeliveries)issued.delete(issued.keys().next().value);}
  function check(principal,taskSessionId,consumerId){assert(same(scope,principal)&&id(taskSessionId)&&id(consumerId),"full_unauthorized");}
  const keyOf=(taskSessionId,consumerId)=>JSON.stringify([scope.accountId,scope.agentId,scope.projectId,scope.workspaceId,taskSessionId,consumerId]);
  async function compose({principal,taskSessionId,consumerId,phase="resume",query="",budgetBytes=24000,requirements=[],learn=[],cursor,refresh=false,focused=false,detail="compact"}){
    check(principal,taskSessionId,consumerId);
    assert(PHASES.has(phase)&&typeof query==="string"&&query.length<=512&&Number.isSafeInteger(budgetBytes)&&budgetBytes>=4096&&budgetBytes<=48000,"full_context_invalid_budget_or_query");
    assert(Array.isArray(requirements)&&requirements.length<=32&&requirements.every(v=>typeof v==="string"&&v.length<=512)&&Array.isArray(learn)&&learn.length<=64&&learn.every(m=>m&&id(m.memoryId)&&typeof m.content==="string"&&m.content.length<=8192&&(m.revision===undefined||typeof m.revision==="string"&&m.revision.length<=128)),"full_context_invalid_input");
    assert(["compact","expanded"].includes(detail)&& (focused||detail==="compact"),"full_context_invalid_detail");
    const key=keyOf(taskSessionId,consumerId),prior=issued.get(cursor?.deliveryId);
    let stable=false,task,projection,g,files,focus,allRequired,allOptional,signature;
    for(let attempt=0;attempt<2;attempt++){
      task=await taskRuntime.read({principal,taskSessionId});
      assert(!task.workspace||task.workspace.workspaceId===scope.workspaceId,"full_context_workspace_mismatch");
      // Focused retrieval is a one-shot advisory pack, not a context delivery
      // protocol. Reuse the task projection and avoid another durable read/ACK.
      projection=focused?task:await store.snapshot({principal,taskSessionId,consumerId,cursor:prior?.key===key&&prior.acknowledged?prior.storeCursor:undefined});
      g=await graph.capture({principal});assert(same(scope,g.scope),"full_context_graph_scope");
      files=focused&&fileIndex?await fileIndex.capture({principal}):null;
      if(files)assert(same(scope,files.scope),"full_context_index_scope");
      if(!focused)signature=digest([phase,query,taskStamp(task),sourceStamp(g),learn.map(m=>[m.memoryId,m.revision,digest(m.content)]),requirements]);
      focus=focused?taskFocus({files,graph:g,query,requirements,recorded:task.session.facts.requirements??[],changedFiles:task.session.facts.changedFiles??[],phase,detail}):null;
      allRequired=essentials(task,requirements,focused);
      const contextRows=focus?.rows.map(r=>item("code-candidate",r.content,r.source,false,r.content.path))??[];
      allOptional=[...contextRows,...optional(task,focused?null:g,learn,query,phase)];
      const nextTask=await taskRuntime.read({principal,taskSessionId}),nextGraph=await graph.capture({principal});
      const nextFiles=focused&&fileIndex?await fileIndex.capture({principal}):null;
      if(taskStamp(task)===taskStamp(nextTask)&&sourceStamp(g)===sourceStamp(nextGraph)&&sourceStamp(files)===sourceStamp(nextFiles)&&projection.session.revision===task.session.revision&&projection.cursor.sequence===task.cursor.sequence&&projection.cursor.producerEpoch===task.cursor.producerEpoch){stable=true;break;}
    }
    const isDelta=!focused&&stable&&!refresh&&!projection.gap&&prior?.key===key&&prior.acknowledged===true&&prior.signature===signature&&clock()-prior.at<ttlMs;
    const rows=[],seen=new Set(),delivered=new Set(),omissions={essential:0,optional:0,alreadyDelivered:0};
    const overhead=1800;let bytes=overhead;
    for(const row of [...allRequired,...allOptional]){
      if(focused&&!stable&&row.kind==="code-candidate"){omissions.optional++;continue;}
      if(seen.has(row.itemId))continue;seen.add(row.itemId);
      if(!row.essential&&isDelta&&prior.delivered.has(row.fingerprint)){omissions.alreadyDelivered++;continue;}
      const wireRow=focused?compactFocusedRow(row):row,cost=size(wireRow)+2;
      if(bytes+cost>budgetBytes){omissions[row.essential?"essential":"optional"]++;continue;}
      rows.push(wireRow);bytes+=cost;if(!focused)delivered.add(row.fingerprint);
    }
    const deliveryId=focused?null:randomUUID();
    const result={apiVersion:1,taskSessionId,consumerId,phase,deliveryId,mode:isDelta?"delta":"full",state:!stable?"stale":omissions.essential||omissions.optional||g.state!=="syntax-only"?"partial":"observed",items:rows,omissions,requiredContextUnavailable:omissions.essential>0||!stable,sourceRevisions:focused?{taskRevision:task.session.revision,fileRevision:files?.revision??null,...(files?.revision&&sourceStamp({revision:files.revision})===sourceStamp({revision:g.revision})?{graphRevisionMatchesFile:true}:{graphRevision:g.revision??null})}:{taskRevision:task.session.revision,workspaceRevision:g.revision??null},...(focus?{taskFocus:{...focus.meta,...(!stable?{deferredReferences:undefined,deferredReferenceCount:undefined}:{}),state:stable?focus.meta.state:"stale",deliveredFiles:rows.filter(r=>r.kind==="code-candidate").length,acknowledgmentSupported:false,delivery:"one-shot advisory candidates; verify live source before editing"}}:{}),budget:{unit:"utf8-json-bytes",limit:budgetBytes},retainedByModel:false,limitations:focused?["Lexical/syntactic candidates, not proven reuse, root cause or test evidence.","Verify live source; tracker and Learn context are caller-supplied, not fetched or revalidated."]:["Delivered does not mean retained by the model.","Checkpoint narratives and explicit Learn retrieval are not authority or observed execution.","Graph/source coverage may be partial; stale spans are labeled.","No transcript or implicit cloud retrieval."],deliveryCursor:focused?null:projection.cursor};
    function updateFocusedDelivery(){
      if(!focus)return;
      const contents=result.items.filter(row=>row.kind==="code-candidate").map(row=>row.content);
      result.taskFocus.deliveredFiles=contents.length;
      if(focus.meta.reviewCriteria){
        const selected=focus.meta.reviewCriteria,summary=criterionAnchorSummary(selected.count,contents),deliveredIds=new Set(summary.anchored);
        result.taskFocus.reviewCriteria={...selected,...summary,basis:"delivered-candidates",anchoredCriteriaOmitted:selected.anchored.filter(id=>!deliveredIds.has(id)).length};
      }
    }
    // Exact serialized bound includes the delivered criterion inventory. Its
    // size can change after a row is removed, so refresh it inside this loop.
    updateFocusedDelivery();
    while(size(result)>budgetBytes&&result.items.length){
      const removed=result.items.pop();omissions[removed.essential?"essential":"optional"]++;if(!focused)delivered.delete(removed.fingerprint);result.requiredContextUnavailable||=removed.essential===true;result.state=stable?"partial":"stale";
      if(removed.kind==="code-candidate")updateFocusedDelivery();
    }
    assert(size(result)<=budgetBytes,"full_context_metadata_over_budget");
    if(stable&&!focused){prune();issued.set(deliveryId,{key,at:clock(),signature,storeCursor:projection.cursor,delivered:new Set([...(isDelta?prior.delivered:[]),...delivered]),acknowledged:false});}
    return result;
  }
  async function acknowledge({principal,taskSessionId,consumerId,deliveryId}){
    check(principal,taskSessionId,consumerId);const entry=issued.get(deliveryId);
    assert(entry&&entry.key===keyOf(taskSessionId,consumerId)&&clock()-entry.at<ttlMs,"full_context_delivery_unavailable");
    const ack=await store.acknowledgeConsumer({principal,taskSessionId,consumerId,cursor:entry.storeCursor,revision:entry.storeCursor.revision});
    assert(ack?.acknowledged===true,"full_context_ack_failed");entry.acknowledged=true;return {acknowledged:true,retainedByModel:false,cursor:{deliveryId}};
  }
  return Object.freeze({compose,acknowledge});
}
