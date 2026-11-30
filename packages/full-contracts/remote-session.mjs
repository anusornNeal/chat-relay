import {FullContractError,FULL_LIMITS} from "./index.mjs";

const ID=/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const AGENT=/^[a-z0-9_-]{1,64}$/;
const id=value=>typeof value==="string"&&ID.test(value);
const record=value=>value!==null&&typeof value==="object"&&!Array.isArray(value);
const require=(condition,code)=>{if(!condition)throw new FullContractError(code);};
const exact=(value,fields)=>record(value)&&Object.keys(value).every(key=>fields.includes(key));
const relativePath=relative=>typeof relative==="string"&&relative.length>0&&relative.length<=512&&relative.split("/").every(part=>part.length>0&&part!=="."&&part!==".."&&![".git",".workspace"].includes(part.toLowerCase())&&!/[\\:\u0000-\u001f]/.test(part)&&!/[. ]$/.test(part)&&!/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part));
const descriptors={
  "full.session.ensure":{fields:["intent","taskSessionId","idempotencyKey","title","projectKey"],write:true},
  "full.session.list":{fields:["after","limit"]},
  "full.session.snapshot":{fields:["taskSessionId","consumerId","cursor"],session:true},
  "full.session.acknowledge":{fields:["taskSessionId","consumerId","cursor","revision"],session:true},
  "full.task.checkpoint":{fields:["taskSessionId","expectedRevision","facts"],session:true,write:true},
  "full.task.plan":{fields:["taskSessionId","expectedRevision","steps","reason"],session:true,write:true},
  "full.task.phase":{fields:["taskSessionId","expectedRevision","phase"],session:true,write:true},
  "full.task.narrative":{fields:["taskSessionId","expectedRevision","stepId","state","note"],session:true,write:true},
  "full.task.status":{fields:["taskSessionId","expectedRevision","status"],session:true,write:true},
  "full.workspace.ensure":{fields:["taskSessionId","kind","mode","repoPath","sharedPath","baseRef"],session:true,write:true},
  "full.workspace.read":{fields:["taskSessionId","relativePath"],session:true},
  "full.workspace.edit":{fields:["taskSessionId","operations"],session:true,write:true},
  "full.intelligence.refresh":{fields:["taskSessionId"],session:true,write:true},
  "full.intelligence.search":{fields:["taskSessionId","query","limit","cursor"],session:true},
  "full.intelligence.symbols":{fields:["taskSessionId","query","limit","cursor"],session:true},
  "full.intelligence.dependencies":{fields:["taskSessionId","files","direction","depth"],session:true},
  "full.intelligence.impact":{fields:["taskSessionId","baseGeneration","proposedPaths","proposedSymbolIds","mandatoryChecks"],session:true},
  "full.intelligence.context":{fields:["taskSessionId","consumerId","phase","query","budgetBytes","requirements","learn","cursor","refresh"],session:true},
  "full.intelligence.acknowledge":{fields:["taskSessionId","consumerId","deliveryId"],session:true},
  "full.job.start":{fields:["taskSessionId","idempotencyKey","command","timeoutMs","verificationCheckId"],session:true,terminal:true,write:true},
  "full.job.status":{fields:["taskSessionId","jobId"],session:true},
  "full.job.read":{fields:["taskSessionId","jobId","afterSeq"],session:true,terminal:true},
  "full.job.cancel":{fields:["taskSessionId","jobId"],session:true,terminal:true,write:true},
  "full.job.reconcile":{fields:["taskSessionId","jobId"],session:true,terminal:true,write:true},
  "full.verification.plan":{fields:["taskSessionId","expectedRevision","requirements","checks","risk","knownImplementationComplete","staticReviewComplete"],session:true,write:true},
  "full.verification.record":{fields:["taskSessionId","expectedRevision","jobId"],session:true,write:true},
  "full.verification.assess":{fields:["taskSessionId"],session:true},
  "full.diagnostics.snapshot":{fields:["taskSessionId","cursor"],session:true}
};
export const REMOTE_FULL_OPERATIONS=Object.freeze(Object.keys(descriptors));
export const REMOTE_SESSION_OPERATIONS=Object.freeze(REMOTE_FULL_OPERATIONS.filter(op=>op.startsWith("full.session.")||op.startsWith("full.task.")));
export const REMOTE_WORKSPACE_OPERATIONS=Object.freeze(REMOTE_FULL_OPERATIONS.filter(op=>op.startsWith("full.workspace.")));
export const REMOTE_INTELLIGENCE_OPERATIONS=Object.freeze(REMOTE_FULL_OPERATIONS.filter(op=>op.startsWith("full.intelligence.")));
export const REMOTE_JOB_OPERATIONS=Object.freeze(REMOTE_FULL_OPERATIONS.filter(op=>op.startsWith("full.job.")));
export const VERIFICATION_ASSESS_OPERATION="full.internal.verification.assess";
export const DIAGNOSTICS_OPERATION="full.diagnostics.snapshot";
export const JOB_BROKER_OPERATION="full.internal.jobs.run";
export const RESOURCE_HEALTH_OPERATION="full.internal.resources.health";
export const INTELLIGENCE_BROKER_OPERATION="full.internal.intelligence.run";
export const WORKSPACE_BROKER_OPERATIONS=Object.freeze(["full.internal.workspace.snapshot","full.internal.workspace.set"]);
export const EDIT_BROKER_OPERATION="full.internal.workspace.edit";
export const ISOLATION_BROKER_OPERATION="full.internal.workspace.set-isolated";
export const REMOTE_FULL_CAPABILITIES=Object.freeze(["full.host","full.sessions","full.workspace.readonly","full.workspace.isolated","full.workspace.edit","full.intelligence","full.jobs","full.verification","full.diagnostics"]);

/** Public request contains data only. It cannot choose an authority, a job,
 * an evidence producer, an arbitrary absolute read target or host capability. */
export function parseRemoteFullRequest(value){
  require(exact(value,["operation","input"])&&typeof value.operation==="string"&&Object.hasOwn(descriptors,value.operation),"full_capability_unavailable");
  const {operation}=value,descriptor=descriptors[operation];
  const input=record(value.input)?{...value.input}:value.input;
  require(exact(input,descriptor.fields),"full_invalid_remote_input");
  if(descriptor.session||Object.hasOwn(input,"taskSessionId"))require(id(input.taskSessionId),"full_invalid_session_id");
  if(operation==="full.session.ensure"){
    require(["create","ensure","resume","new-attempt"].includes(input.intent)&&id(input.idempotencyKey),"full_invalid_intent");
    if(["resume","new-attempt"].includes(input.intent))require(id(input.taskSessionId),"full_invalid_session_id");
    if(input.intent==="create")require(!Object.hasOwn(input,"taskSessionId"),"full_invalid_session_id");
  }
  if(operation.startsWith("full.task."))require(Number.isSafeInteger(input.expectedRevision)&&input.expectedRevision>=1,"full_revision_required");
  if(operation==="full.session.acknowledge")require(id(input.consumerId)&&Number.isSafeInteger(input.revision)&&input.revision>=1,"full_invalid_cursor");
  if(Object.hasOwn(input,"consumerId"))require(id(input.consumerId),"full_invalid_identifier");
  if(operation==="full.task.plan")require(Array.isArray(input.steps)&&input.steps.length<=32&&input.steps.every(step=>exact(step,["stepId","title"])),"full_invalid_task_step");
  if(operation==="full.task.checkpoint")require(exact(input.facts,["requirements","decisions","changedFiles","outcomes","blockers","summary","nextSteps"]),"full_invalid_checkpoint_field");
  if(operation==="full.workspace.ensure"){
    require(["git","research","desktop","read-only"].includes(input.kind),"full_invalid_workspace_kind");
    const has=key=>Object.hasOwn(input,key);
    if(input.kind==="git"){
      input.mode=input.mode===undefined?"isolated":input.mode;
      require(["isolated","main","shared"].includes(input.mode),"full_invalid_workspace_mode");
      require(!has("baseRef")||(input.mode==="isolated"&&typeof input.baseRef==="string"&&input.baseRef.length>0&&input.baseRef.length<=256&&!/[\u0000\r\n]/.test(input.baseRef)),"full_invalid_workspace_base");
      const boundedPath=value=>typeof value==="string"&&value.length>0&&value.length<=512&&!value.includes("\u0000");
      require(boundedPath(input.repoPath),"full_invalid_resource_path");
      require(input.mode==="shared"?boundedPath(input.sharedPath):!has("sharedPath"),"full_invalid_resource_path");
    }else require(!has("repoPath")&&!has("sharedPath")&&!has("baseRef")&&(!has("mode")||input.mode==="none"),"full_invalid_workspace_mode");
  }
  if(operation==="full.workspace.read"){
    require(relativePath(input.relativePath),"full_invalid_resource_path");
  }
  if(operation==="full.workspace.edit"){
    const ops=input.operations;
    require(Array.isArray(ops)&&ops.length>=1&&ops.length<=8,"full_invalid_edit_batch");
    for(const op of ops){
      require(record(op)&&relativePath(op.relativePath),"full_invalid_resource_path");
      if(op.op==="create")require(exact(op,["op","relativePath","content"])&&typeof op.content==="string"&&op.content.isWellFormed()&&!op.content.includes("\u0000"),"full_invalid_edit_batch");
      else require(op.op==="edit"&&exact(op,["op","relativePath","edits"])&&Array.isArray(op.edits)&&op.edits.length>=1&&op.edits.length<=20&&op.edits.every(e=>exact(e,["oldText","newText","expectedReplacements"])&&typeof e.oldText==="string"&&e.oldText.length>0&&e.oldText.isWellFormed()&&typeof e.newText==="string"&&e.newText.isWellFormed()&&!e.oldText.includes("\u0000")&&!e.newText.includes("\u0000")&&(e.expectedReplacements===undefined||Number.isSafeInteger(e.expectedReplacements)&&e.expectedReplacements>=1&&e.expectedReplacements<=100)),"full_invalid_edit_batch");
    }
    require(new TextEncoder().encode(JSON.stringify(ops)).byteLength<=44000,"full_frame_too_large");
  }
  if(operation==="full.intelligence.search"||operation==="full.intelligence.symbols"){
    require(typeof input.query==="string"&&input.query.trim().length>0&&input.query.length<=(operation.endsWith("symbols")?128:256),"full_invalid_index_query");
    require(input.limit===undefined||Number.isSafeInteger(input.limit)&&input.limit>=1&&input.limit<=10,"full_invalid_page");
  }
  if(operation==="full.intelligence.dependencies"){
    require(Array.isArray(input.files)&&input.files.length>=1&&input.files.length<=8&&input.files.every(p=>typeof p==="string"&&p.length>0&&p.length<=512&&!p.startsWith("/")&&!/[\\:\u0000-\u001f]/.test(p)&&p.split("/").every(x=>x&&x!=="."&&x!=="..")),"full_invalid_graph_roots");
    require(input.direction===undefined||["consumers","dependencies"].includes(input.direction),"full_invalid_graph_direction");
    require(input.depth===undefined||Number.isSafeInteger(input.depth)&&input.depth>=1&&input.depth<=4,"full_invalid_graph_depth");
  }
  if(operation==="full.intelligence.impact"){
    require(input.baseGeneration===undefined||Number.isSafeInteger(input.baseGeneration)&&input.baseGeneration>=1,"full_invalid_revision");
    for(const key of ["proposedPaths","proposedSymbolIds","mandatoryChecks"])
      require(input[key]===undefined||Array.isArray(input[key])&&input[key].length<=32&&input[key].every(v=>typeof v==="string"&&v.length>0&&v.length<=512),"full_invalid_impact_input");
  }
  if(operation==="full.intelligence.context"||operation==="full.intelligence.acknowledge")require(id(input.consumerId),"full_invalid_identifier");
  if(operation==="full.intelligence.context")require(input.budgetBytes===undefined||Number.isSafeInteger(input.budgetBytes)&&input.budgetBytes>=4096&&input.budgetBytes<=32000,"full_context_invalid_budget_or_query");
  if(operation==="full.intelligence.acknowledge")require(id(input.deliveryId),"full_invalid_identifier");
  if(operation==="full.verification.plan"||operation==="full.verification.record")require(Number.isSafeInteger(input.expectedRevision)&&input.expectedRevision>=1,"full_revision_required");
  if(operation==="full.verification.plan"){
    require(Array.isArray(input.requirements)&&input.requirements.length>=1&&input.requirements.length<=16&&input.requirements.every(r=>exact(r,["requirementId","title"])&&id(r.requirementId)&&typeof r.title==="string"&&r.title.trim()&&r.title.length<=256),"full_invalid_verification_plan");
    require(Array.isArray(input.checks)&&input.checks.length>=1&&input.checks.length<=8,"full_invalid_verification_plan");
    for(const c of input.checks){
      require(exact(c,["checkId","title","requirementIds","mandatory","command","timeoutMs","paths"])&&id(c.checkId)&&typeof c.title==="string"&&c.title.trim()&&c.title.length<=128&&Array.isArray(c.requirementIds)&&c.requirementIds.length>=1&&c.requirementIds.length<=8&&c.requirementIds.every(id)&&typeof c.mandatory==="boolean","full_invalid_verification_check");
      require(typeof c.command==="string"&&c.command.trim()&&c.command.length<=4000&&!c.command.includes("\u0000"),"full_invalid_job_request");
      require(c.timeoutMs===undefined||Number.isSafeInteger(c.timeoutMs)&&c.timeoutMs>=1000&&c.timeoutMs<=1800000,"full_invalid_timeout");
      require(Array.isArray(c.paths)&&c.paths.length>=1&&c.paths.length<=6&&c.paths.every(p=>relativePath(p)&&p.length<=100)&&new Set(c.paths.map(p=>p.toLowerCase())).size===c.paths.length,"full_verification_input_limit");
    }
    require(new Set(input.checks.flatMap(c=>c.paths)).size<=12,"full_verification_input_limit");
    require(input.risk===undefined||["trivial","low","normal","high"].includes(input.risk),"full_invalid_verification_plan");
    require(["knownImplementationComplete","staticReviewComplete"].every(k=>input[k]===undefined||typeof input[k]==="boolean"),"full_invalid_verification_plan");
  }
  if(operation==="full.verification.record")require(id(input.jobId),"full_invalid_job");
  if(operation===DIAGNOSTICS_OPERATION&&input.cursor!==undefined)require(exact(input.cursor,["epoch","sequence","sourceGaps"])&&id(input.cursor.epoch)&&Number.isSafeInteger(input.cursor.sequence)&&input.cursor.sequence>=0&&Number.isSafeInteger(input.cursor.sourceGaps)&&input.cursor.sourceGaps>=0,"full_invalid_cursor");
  if(operation==="full.job.start"){
    require(id(input.idempotencyKey)&&typeof input.command==="string"&&input.command.trim().length>0&&input.command.length<=4000&&!input.command.includes("\u0000"),"full_invalid_job_request");
    require(input.verificationCheckId===undefined||id(input.verificationCheckId),"full_invalid_verification_check");
    input.timeoutMs=input.timeoutMs===undefined?120000:input.timeoutMs;
    require(Number.isSafeInteger(input.timeoutMs)&&input.timeoutMs>=1000&&input.timeoutMs<=1800000,"full_invalid_timeout");
  }else if(REMOTE_JOB_OPERATIONS.includes(operation)){
    require(id(input.jobId),"full_invalid_job");
    if(operation==="full.job.read")require(input.afterSeq===undefined||Number.isSafeInteger(input.afterSeq)&&input.afterSeq>=0,"full_invalid_cursor");
  }
  let encoded;try{encoded=JSON.stringify(input);}catch{throw new FullContractError("full_invalid_remote_input");}
  require(typeof encoded==="string"&&new TextEncoder().encode(encoded).byteLength<=FULL_LIMITS.frameBytes-4096,"full_frame_too_large");
  return {operation,input:JSON.parse(encoded),requiredScopes:operation==="full.workspace.ensure"&&input.mode==="isolated"?["read","write","terminal"]:["read",...(descriptor.write?["write"]:[]),...(descriptor.terminal?["terminal"]:[])]};
}
/** Trusted Worker only, AFTER selecting an explicit agent and checking all
 * required ACL scopes. The public /relay route never accepts full.invoke. */
export function createAuthorizedFullInvocation(request,{accountId,agentId}){
  const parsed=parseRemoteFullRequest(request);
  require(id(accountId)&&typeof agentId==="string"&&AGENT.test(agentId),"full_unauthorized");
  return {action:"full.invoke",operation:parsed.operation,input:parsed.input,principal:{accountId,agentId,scopes:parsed.requiredScopes}};
}
/** Defense in depth at the agent and supervised child. No wildcard grants,
 * extra fields or foreign agent identities in an internal invocation. */
export function parseAuthorizedFullInvocation(value,agentId){
  require(exact(value,["action","operation","input","principal"])&&value.action==="full.invoke","full_unauthorized");
  const parsed=parseRemoteFullRequest({operation:value.operation,input:value.input});
  const p=value.principal;
  require(exact(p,["accountId","agentId","scopes"])&&id(p.accountId)&&p.agentId===agentId&&AGENT.test(agentId)&&Array.isArray(p.scopes)&&p.scopes.length===parsed.requiredScopes.length&&parsed.requiredScopes.every(scope=>p.scopes.includes(scope)),"full_unauthorized");
  return {...parsed,principal:{accountId:p.accountId,agentId,scopes:parsed.requiredScopes}};
}
