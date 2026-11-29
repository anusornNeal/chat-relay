import { validateEvidence } from "../../../full-contracts/index.mjs";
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
  const allowed=Object.keys(EMPTY_FACTS);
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
  requireStore(Buffer.byteLength(JSON.stringify(result))<=24*1024,"full_checkpoint_too_large");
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
