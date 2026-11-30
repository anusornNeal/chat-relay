import { validateEvidence } from "../../../full-contracts/index.mjs";
import { planVerification } from "../verification/index.mjs";
import { eligiblePath } from "../intelligence/files/git-source.mjs";
export class StoreError extends Error {
  constructor(code, message = code, details) { super(message); this.name="StoreError"; this.code=code; if(details!==undefined)this.details=details; }
}
export function requireStore(condition,code,message,details){if(!condition)throw new StoreError(code,message,details);}
export const identifier=value=>typeof value==="string"&&/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(value);
export function id(value){requireStore(identifier(value),"full_invalid_identifier");return value;}
export function boundedText(value,max=512) {
  requireStore(typeof value==="string"&&value.length<=max&&Buffer.byteLength(value,"utf8")<=max*4,"full_invalid_metadata");
  // Allowlisted summaries, not transcripts/commands. Best-effort defense in depth:
  // the trusted broker must exclude arbitrary secrets before calling the repository.
  return value.replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9+/_=.-]+/gi,"[redacted credential]")
    .replace(/\b(?:api[_-]?key|password|passwd|secret|access[_-]?token|refresh[_-]?token|authorization)\s*[:=]\s*[^\s,;]+/gi,"[redacted credential]")
    .replace(/-----BEGIN [^-]+ PRIVATE KEY-----[\s\S]*?-----END [^-]+ PRIVATE KEY-----/g,"[redacted private key]");
}
export function principal(value,scope) {
  requireStore(value&&identifier(value.accountId)&&identifier(value.agentId)&&Array.isArray(value.scopes)&&value.scopes.includes(scope),"full_unauthorized");
  return {accountId:value.accountId,agentId:value.agentId};
}
const statusValues=["active","blocked","completed","cancelled"];
export function status(value){requireStore(statusValues.includes(value),"full_invalid_session_status");return value;}
export function closed(value){return value==="completed"||value==="cancelled";}
function strings(value,maxItems,maxLength) {
  requireStore(Array.isArray(value)&&value.length<=maxItems,"full_invalid_metadata");
  return value.map(x=>boundedText(x,maxLength));
}
function relativePath(value) {
  const result=boundedText(value,512);
  requireStore(result.length>0&&!result.startsWith("/")&&!result.includes("\\")&&!result.includes(":")&&
    result.split("/").every(x=>x&&x!=="."&&x!==".."),"full_invalid_relative_path");
  requireStore(!result.split("/").some(x=>/^\.env(?:\.|$)|^(?:id_rsa|id_ed25519|credentials(?:\.json)?)$/i.test(x)),"full_sensitive_metadata");
  return result;
}
export const EMPTY_FACTS=Object.freeze({requirements:[],decisions:[],changedFiles:[],outcomes:[],evidence:[],blockers:[],summary:"",nextSteps:[]});
export function normalizeFacts(value,taskSessionId) {
  requireStore(value&&typeof value==="object"&&!Array.isArray(value),"full_invalid_checkpoint");
  const allowed=[...Object.keys(EMPTY_FACTS),"taskRuntime","verificationPlan"];
  requireStore(Object.keys(value).every(key=>allowed.includes(key)),"full_invalid_checkpoint_field");
  const f={...EMPTY_FACTS,...value};
  requireStore(Array.isArray(f.changedFiles)&&f.changedFiles.length<=128&&Array.isArray(f.evidence)&&f.evidence.length<=32,"full_invalid_checkpoint");
  const result={requirements:strings(f.requirements,32,512),decisions:strings(f.decisions,32,512),
    changedFiles:f.changedFiles.map(relativePath),outcomes:strings(f.outcomes,32,512),blockers:strings(f.blockers,32,512),
    summary:boundedText(f.summary,2048),nextSteps:strings(f.nextSteps,32,512),
    evidence:f.evidence.map(raw=>{
      let v;try{v=validateEvidence(raw);}catch(error){throw new StoreError(error.code||"full_invalid_evidence");}
      requireStore(v.taskSessionId===taskSessionId,"full_unauthorized");
      return {...v,sourceRef:boundedText(v.sourceRef,2048)};
    })};
  if(f.taskRuntime!==undefined)result.taskRuntime=normalizeTaskRuntime(f.taskRuntime);
  if(f.verificationPlan!==undefined)result.verificationPlan=normalizeVerificationPlan(f.verificationPlan);
  requireStore(Buffer.byteLength(JSON.stringify(result))<=24*1024,"full_checkpoint_too_large");
  return result;
}
// Only a trusted verification adapter can write this field. Commands are
// represented by action fingerprints, never persisted as raw shell text.
export function normalizeVerificationPlan(value){
  requireStore(value?.version===1&&Array.isArray(value.requirements)&&value.requirements.length>=1&&value.requirements.length<=16&&Array.isArray(value.checks)&&value.checks.length>=1&&value.checks.length<=8,"full_invalid_verification_plan");
  const requirements=value.requirements.map(r=>({requirementId:id(r.requirementId),title:boundedText(r.title,256)}));
  const checks=value.checks.map(c=>{
    requireStore(c.kind==="automated"&&typeof c.mandatory==="boolean"&&typeof c.actionRef==="string"&&/^sha256:[a-f0-9]{64}$/.test(c.actionRef)&&Array.isArray(c.paths)&&c.paths.length>=1&&c.paths.length<=6&&c.paths.every(p=>eligiblePath(p)&&p.length<=100&&relativePath(p)===p)&&new Set(c.paths.map(p=>p.toLowerCase())).size===c.paths.length,"full_invalid_verification_check");
    requireStore(Array.isArray(c.requirementIds)&&c.requirementIds.length>=1&&c.requirementIds.length<=8,"full_invalid_verification_check");
    return {checkId:id(c.checkId),kind:"automated",title:boundedText(c.title,128),requirementIds:[...new Set(c.requirementIds.map(id))],mandatory:c.mandatory,actionRef:c.actionRef,paths:[...c.paths].sort()};
  });
  requireStore(new Set(checks.map(c=>c.checkId)).size===checks.length&&new Set(checks.flatMap(c=>c.paths)).size<=12,"full_invalid_verification_plan");
  const plan={version:1,requirements,checks,risk:value.risk,knownImplementationComplete:value.knownImplementationComplete===true,staticReviewComplete:value.staticReviewComplete===true};
  try{planVerification({...plan,mandatoryChecks:checks.filter(c=>c.mandatory),recommendedChecks:checks.filter(c=>!c.mandatory)});}catch{throw new StoreError("full_invalid_verification_plan");}
  return plan;
}
// Versioned task-runtime state is an allowlisted part of the same facts
// checkpoint, not an independent database or opaque serialized blob.
export function normalizeTaskRuntime(value) {
  const phases=["prepare","execute","validate","complete"];
  const states=["pending","running","completed","failed","blocked","cancel-requested","cancelled","unknown"];
  requireStore(value&&typeof value==="object"&&!Array.isArray(value)&&value.version===1&&
    (value.phase===null||phases.includes(value.phase))&&Number.isSafeInteger(value.planRevision)&&value.planRevision>=0&&
    Array.isArray(value.steps)&&value.steps.length<=32&&Array.isArray(value.changes)&&value.changes.length<=16,"full_invalid_task_runtime");
  const steps=value.steps.map(step=>{
    requireStore(step&&identifier(step.stepId)&&states.includes(step.state)&&
      ["not-observed","observed-job","narrative"].includes(step.outcomeKind),"full_invalid_task_step");
    const normalized={stepId:step.stepId,title:boundedText(step.title,256),state:step.state,outcomeKind:step.outcomeKind};
    for(const key of ["jobId","attemptId"])if(step[key]!==undefined)normalized[key]=id(step[key]);
    if(step.note!==undefined)normalized.note=boundedText(step.note,512);
    if(step.evidenceIds!==undefined){requireStore(Array.isArray(step.evidenceIds)&&step.evidenceIds.length<=16,"full_invalid_task_step");normalized.evidenceIds=step.evidenceIds.map(id);}
    requireStore(step.outcomeKind!=="observed-job"||Boolean(normalized.jobId&&normalized.attemptId),"full_invalid_task_step");
    return normalized;
  });
  requireStore(new Set(steps.map(x=>x.stepId)).size===steps.length,"full_duplicate_task_step");
  const changes=value.changes.map(change=>{
    requireStore(change&&Number.isSafeInteger(change.revision)&&change.revision>=1&&change.revision<=value.planRevision&&
      typeof change.at==="string"&&change.at.length<=40&&Number.isFinite(Date.parse(change.at)),"full_invalid_plan_change");
    return {revision:change.revision,at:change.at,reason:boundedText(change.reason,512)};
  });
  const result={version:1,phase:value.phase,planRevision:value.planRevision,steps,changes};
  if(value.flowly!==undefined){
    const ref=value.flowly;
    requireStore(ref&&identifier(ref.cardId)&&["current","stale","offline"].includes(ref.availability)&&
      typeof ref.observedAt==="string"&&ref.observedAt.length<=40&&Number.isFinite(Date.parse(ref.observedAt)),"full_invalid_flowly_reference");
    result.flowly={cardId:ref.cardId,revision:boundedText(ref.revision,256),availability:ref.availability,observedAt:ref.observedAt};
  }
  return result;
}
export function normalizeHistory(value,taskSessionId) {
  requireStore(value&&["tool.accepted","tool.completed","job.changed","activity.progress"].includes(value.type)&&
    identifier(value.requestId)&&identifier(value.producerEpoch)&&Number.isSafeInteger(value.sequence)&&value.sequence>0&&
    typeof value.at==="string"&&Number.isFinite(Date.parse(value.at))&&value.at.length<=40&&
    value.taskSessionId===taskSessionId,"full_invalid_history");
  const event={type:value.type,requestId:value.requestId,producerEpoch:value.producerEpoch,sequence:value.sequence,at:value.at,taskSessionId};
  for(const key of ["activityId","toolCallId","action","jobId"]) if(identifier(value[key]))event[key]=value[key];
  if(typeof value.ok==="boolean")event.ok=value.ok;
  if(Number.isFinite(value.durationMs)&&value.durationMs>=0)event.durationMs=value.durationMs;
  return event;
}
