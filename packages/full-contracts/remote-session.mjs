import {FullContractError,FULL_LIMITS} from "./index.mjs";

const ID=/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const AGENT=/^[a-z0-9_-]{1,64}$/;
const id=value=>typeof value==="string"&&ID.test(value);
const record=value=>value!==null&&typeof value==="object"&&!Array.isArray(value);
const require=(condition,code)=>{if(!condition)throw new FullContractError(code);};
const exact=(value,fields)=>record(value)&&Object.keys(value).every(key=>fields.includes(key));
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
  "full.workspace.ensure":{fields:["taskSessionId","kind","mode","repoPath","sharedPath"],session:true,write:true},
  "full.workspace.read":{fields:["taskSessionId","relativePath"],session:true}
};
export const REMOTE_FULL_OPERATIONS=Object.freeze(Object.keys(descriptors));
export const REMOTE_SESSION_OPERATIONS=Object.freeze(REMOTE_FULL_OPERATIONS.filter(op=>!op.startsWith("full.workspace.")));
export const REMOTE_WORKSPACE_OPERATIONS=Object.freeze(REMOTE_FULL_OPERATIONS.filter(op=>op.startsWith("full.workspace.")));
export const WORKSPACE_BROKER_OPERATIONS=Object.freeze(["full.internal.workspace.snapshot","full.internal.workspace.set"]);
export const REMOTE_FULL_CAPABILITIES=Object.freeze(["full.host","full.sessions","full.workspace.readonly"]);

/** Public request contains data only. It cannot choose an authority, a job,
 * an evidence producer, an arbitrary absolute read target or host capability. */
export function parseRemoteFullRequest(value){
  require(exact(value,["operation","input"])&&typeof value.operation==="string"&&Object.hasOwn(descriptors,value.operation),"full_capability_unavailable");
  const {operation,input}=value,descriptor=descriptors[operation];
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
      require(["main","shared"].includes(input.mode),"full_explicit_workspace_required");
      const boundedPath=value=>typeof value==="string"&&value.length>0&&value.length<=512&&!value.includes("\u0000");
      require(boundedPath(input.repoPath),"full_invalid_resource_path");
      require(input.mode==="shared"?boundedPath(input.sharedPath):!has("sharedPath"),"full_invalid_resource_path");
    }else require(!has("repoPath")&&!has("sharedPath")&&(!has("mode")||input.mode==="none"),"full_invalid_workspace_mode");
  }
  if(operation==="full.workspace.read"){
    require(typeof input.relativePath==="string"&&input.relativePath.length>0&&input.relativePath.length<=512&&input.relativePath.split("/").every(part=>part.length>0&&part!=="."&&part!==".."&&part.toLowerCase()!==".git"&&!/[\\:\u0000-\u001f]/.test(part)&&!/[. ]$/.test(part)&&!/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part)),"full_invalid_resource_path");
  }
  let encoded;try{encoded=JSON.stringify(input);}catch{throw new FullContractError("full_invalid_remote_input");}
  require(typeof encoded==="string"&&new TextEncoder().encode(encoded).byteLength<=FULL_LIMITS.frameBytes-4096,"full_frame_too_large");
  return {operation,input:JSON.parse(encoded),requiredScopes:descriptor.write?["read","write"]:["read"]};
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
