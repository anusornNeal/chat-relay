import {randomUUID} from "node:crypto";
import {performance} from "node:perf_hooks";
import path from "node:path";
import {pathToFileURL} from "node:url";
import {DIAGNOSTICS_OPERATION,REMOTE_DIAGNOSTICS_OPERATIONS} from "../packages/full-contracts/remote-session.mjs";

const ID=/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const count=value=>Number.isSafeInteger(value)&&value>=0?value:null;
const failureKind=code=>/unauthor|permission|scope|grant|denied/.test(code)?"authorization":
  /invalid|too_large/.test(code)?"input":/conflict|stale|mismatch/.test(code)?"conflict":
  /queue_full|capacity|pressure|limit/.test(code)?"capacity":/unavailable|not_ready|closed/.test(code)?"unavailable":
  /job|process|launch|timeout/.test(code)?"execution":"unknown";
const keyFor=(principal,taskSessionId)=>JSON.stringify([principal.accountId,principal.agentId,taskSessionId]);
function boundSnapshot(value){
  const bytes=()=>Buffer.byteLength(JSON.stringify(value));
  let omitted=0;
  while(bytes()>56000&&value.activity.events.length){value.activity.events.shift();omitted++;}
  if(omitted){value.activity.gap=true;value.activity.omittedFromResponse=omitted;value.partial=true;}
  for(const key of ["jobs","claims"]){
    const summary=key==="jobs"?"jobSummary":"claimSummary";
    if(value[summary])value[summary]={...value[summary]};
    value[key]=[...(value[key]??[])];
    while(bytes()>56000&&value[key].length){value[key].pop();if(value[summary])value[summary].omitted++;value.partial=true;}
  }
  value.blockers=[...(value.blockers??[])];
  while(bytes()>56000&&value.blockers.length){value.blockers.pop();value.blockersOmitted=(value.blockersOmitted??0)+1;value.partial=true;}
  if(value.task?.steps){
    value.task={...value.task,steps:[...value.task.steps]};
    while(bytes()>56000&&value.task.steps.length){value.task.steps.pop();value.task.stepsOmitted=(value.task.stepsOmitted??0)+1;value.partial=true;}
  }
  if(bytes()>56000)throw Object.assign(new Error("full_response_too_large"),{code:"full_response_too_large"});
  return value;
}

// Local disposable diagnostic rings, scoped by authenticated identity. Only
// the existing host supplies authoritative state; this never writes a store.
export async function createRemoteDiagnostics({host,artifact,scheduler}){
  if(!artifact.capabilities.includes("full.diagnostics")||!host.operations.includes(DIAGNOSTICS_OPERATION))return null;
  const {createDiagnostics}=await import(pathToFileURL(path.resolve(path.dirname(artifact.executablePath),"../observability/diagnostics.mjs")).href);
  const rings=new Map();
  function entry(principal,taskSessionId){
    const scope={accountId:principal.accountId,agentId:principal.agentId,taskSessionId};
    const key=keyFor(principal,taskSessionId);
    let e=rings.get(key);
    if(e)rings.delete(key);
    else {
      while(rings.size>=16)rings.delete(rings.keys().next().value);
      e={scope,sequence:0,costSequence:0,costs:[],ring:createDiagnostics({scope,capacity:32})};
    }
    rings.set(key,e);return e;
  }
  function completed(parsed,response,start,metadata={}){
    if(REMOTE_DIAGNOSTICS_OPERATIONS.includes(parsed.operation)||parsed.operation==="full.session.delete")return;
    const observedStart=performance.now();
    const taskSessionId=parsed.input.taskSessionId??response.result?.session?.taskSessionId??(parsed.operation==="full.coding.prepare"?response.result?.taskSessionId:undefined);
    if(!taskSessionId)return;
    // A successful host/broker operation authorizes this task. Denied attempts
    // may only enter an already authorized own-task ring, never seed one from
    // caller-supplied foreign/unknown task IDs.
    if(!response.ok&&!rings.has(keyFor(parsed.principal,taskSessionId)))return;
    const e=entry(parsed.principal,taskSessionId),mode=e.ring.modeStatus({principal:e.scope}).mode;
    const durationMs=Math.max(0,performance.now()-start);
    const jobId=response.result?.job?.jobId??response.result?.jobId;
    const event={type:"tool.completed",requestId:ID.test(metadata.requestId??"")?metadata.requestId:randomUUID(),
      producerEpoch:host.ownerEpoch,sequence:++e.sequence,taskSessionId,action:parsed.operation,ok:response.ok===true,
      ...(ID.test(jobId??"")?{jobId}:{}),...(response.ok?{}:{failure:failureKind(String(response.error??""))}),
      durationMs,localMeasurement:{source:"monotonic-local",durationMs}};
    if(mode!=="normal"){
      event.requestBytes=count(metadata.requestBytes)??Buffer.byteLength(JSON.stringify(parsed.input));
      event.responseBytes=count(metadata.responseBytes)??Buffer.byteLength(JSON.stringify(response));
      const resources=scheduler?.fullAdmission?.snapshot({owner:e.scope});
      event.active=resources?.claims.length??null;
      // Global queue totals would reveal another account's workload; omit.
    }
    e.ring.ingest({principal:e.scope,events:[event]});
    const measuredAt=performance.now();
    e.costs[e.costSequence++%128]={at:measuredAt,ms:measuredAt-observedStart,mode};
  }
  function projection(e,cursor){
    const view=e.ring.read({principal:e.scope,cursor}),now=performance.now();
    const costs=e.costs.filter(value=>value.mode===view.mode&&now-value.at<900000).map(value=>value.ms).sort((a,b)=>a-b);
    return {...view,instrumentation:{source:"core-monotonic-observer",scope:"last-128-observations-within-15-minutes",mode:view.mode,
      samples:costs.length,eventProcessingP95Ms:costs.length?costs[Math.ceil(costs.length*0.95)-1]:null,
      maxMs:costs.at(-1)??null,limitations:["Measures local synchronous projection work; excludes IPC, network, queue wait and snapshot export."]}};
  }
  async function authorize(invocation,parsed){
    // Keep the original operation and exact principal scopes. The host parses
    // the same contract and verifies account/agent/task ownership before the
    // Core changes a capture mode or exposes any live projection.
    if(!host.operations.includes(parsed.operation))throw Object.assign(new Error("full_capability_unavailable"),{code:"full_capability_unavailable"});
    const state=await host.request(parsed.operation,invocation,{taskSessionId:parsed.input.taskSessionId,timeoutMs:10000});
    return {state,e:entry(parsed.principal,parsed.input.taskSessionId)};
  }
  function live(e){
    const resources=scheduler?.fullAdmission?.observeResources?.()??null;
    const admission=scheduler?.fullAdmission?.snapshot({owner:e.scope});
    return admission?{scope:"task",activeReservations:admission.claims.length,
      quarantinedReservations:admission.claims.filter(c=>c.state==="quarantined").length,
      agentRecoveryBlocked:admission.recoveryBlocked,agentPressure:admission.pressure,
      resources}:null;
  }
  async function snapshot(invocation,parsed){
    const {state,e}=await authorize(invocation,parsed);
    return boundSnapshot({...state,live:live(e),activity:projection(e,parsed.input.cursor),limitations:[
      "Activity is a bounded, disposable projection of authorized Full requests; it resets after restart or eviction.",
      "Request completion is distinct from job completion. Durable job and claim states come from the session journal.",
      "Failures before any successful task authorization are omitted. No raw command, output, error text or path is retained.",
      "Shared resource samples describe the Core process and system, not a task or the complete managed process tree."
    ]});
  }
  async function configure(invocation,parsed){
    const {e}=await authorize(invocation,parsed);
    const mode=e.ring.setMode({principal:e.scope,mode:parsed.input.mode,durationMs:parsed.input.durationMs,confirmed:parsed.input.confirmed});
    e.costSequence=0;e.costs=[];
    return {...mode,taskSessionId:e.scope.taskSessionId,retention:"disposable-local-memory",resources:live(e)};
  }
  async function exportSnapshot(invocation,parsed){
    const {state,e}=await authorize(invocation,parsed);
    if(parsed.input.confirmed!==true)throw Object.assign(new Error("full_diagnostic_export_confirmation_required"),{code:"full_diagnostic_export_confirmation_required"});
    // The explicit result contains scrubbed metadata only. It neither writes
    // a file nor starts an upload; the caller decides whether to save it.
    return {version:1,scope:{...e.scope},activity:projection(e),live:live(e),
      authoritative:{revision:count(state.task?.revision),workspaceReady:state.gates?.workspaceReady===true,
        unresolvedJobs:count(state.gates?.jobsUnresolved),unresolvedClaims:count(state.gates?.claimsUnresolved),
        evidenceCount:count(state.gates?.recordedEvidence),qaStatus:"not-assessed"},
      redaction:"allowlisted-identifiers-and-numeric-metadata",persistence:"none",automaticUpload:false};
  }
  return Object.freeze({completed,snapshot,configure,exportSnapshot,forgetSession:owner=>rings.delete(keyFor(owner,owner.taskSessionId)),close:()=>rings.clear()});
}
