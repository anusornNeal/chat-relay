import {randomUUID} from "node:crypto";
import {performance} from "node:perf_hooks";
import path from "node:path";
import {pathToFileURL} from "node:url";
import {DIAGNOSTICS_OPERATION} from "../packages/full-contracts/remote-session.mjs";

// Local disposable diagnostic rings, scoped by authenticated identity. All
// authoritative state is supplied by the existing single durable host.
export async function createRemoteDiagnostics({host,artifact,scheduler}){
  if(!artifact.capabilities.includes("full.diagnostics")||!host.operations.includes(DIAGNOSTICS_OPERATION))return null;
  const {createDiagnostics}=await import(pathToFileURL(path.resolve(path.dirname(artifact.executablePath),"../observability/diagnostics.mjs")).href);
  const rings=new Map();
  function entry(principal,taskSessionId){
    const scope={accountId:principal.accountId,agentId:principal.agentId,taskSessionId};
    const key=JSON.stringify([scope.accountId,scope.agentId,scope.taskSessionId]);
    let e=rings.get(key);
    if(e)rings.delete(key);
    else {
      while(rings.size>=16)rings.delete(rings.keys().next().value);
      e={scope,sequence:0,ring:createDiagnostics({scope,capacity:32})};
    }
    rings.set(key,e);return e;
  }
  function completed(parsed,response,start){
    if(parsed.operation===DIAGNOSTICS_OPERATION||!response.ok)return;
    const taskSessionId=parsed.input.taskSessionId??response.result?.session?.taskSessionId;
    if(!taskSessionId)return;
    const e=entry(parsed.principal,taskSessionId);
    const durationMs=Math.max(0,performance.now()-start);
    e.ring.ingest({principal:e.scope,events:[{type:"tool.completed",requestId:randomUUID(),producerEpoch:host.ownerEpoch,sequence:++e.sequence,taskSessionId,action:parsed.operation,ok:true,durationMs,localMeasurement:{source:"monotonic-local",durationMs}}]});
  }
  async function snapshot(invocation,parsed){
    // The host verifies account/agent/task ownership BEFORE a live projection.
    const state=await host.request(DIAGNOSTICS_OPERATION,invocation,{taskSessionId:parsed.input.taskSessionId,timeoutMs:10000});
    const e=entry(parsed.principal,parsed.input.taskSessionId);
    const view=e.ring.read({principal:e.scope,cursor:parsed.input.cursor});
    const admission=scheduler?.fullAdmission?.snapshot({owner:e.scope});
    const live=admission?{scope:"task",activeReservations:admission.claims.length,
      quarantinedReservations:admission.claims.filter(c=>c.state==="quarantined").length,
      agentRecoveryBlocked:admission.recoveryBlocked,agentPressure:admission.pressure}:null;
    return {...state,live,activity:view,limitations:["Activity is a bounded, disposable projection of successful Full calls; it resets after restart or eviction.","Durable job/claim states come from the session journal, not the activity ring.","Live agent-wide flags do not expose other accounts' jobs or resource identities."]};
  }
  return Object.freeze({completed,snapshot});
}
