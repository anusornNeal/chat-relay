import {performance} from "node:perf_hooks";
import {randomUUID} from "node:crypto";
import {REMOTE_FULL_OPERATIONS} from "../../../full-contracts/remote-session.mjs";

const ID=/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const TYPES=new Set(["tool.accepted","tool.completed","job.changed","activity.progress"]);
const MODES=new Set(["normal","debug","profile"]);
const FAILURES=new Set(["authorization","input","conflict","capacity","unavailable","execution","unknown"]);
const ACTIONS=new Set(["ping","fs.stat","fs.list","fs.read","fs.readMany","fs.batch","fs.editMany","fs.write","fs.edit","fs.mkdir","fs.move","fs.delete","fs.artifact","fs.search.start","fs.search.results","terminal.exec","terminal.start","terminal.shell.start","terminal.read","terminal.write","terminal.kill","terminal.list","terminal.batch.start","terminal.batch.status","terminal.batch.read","terminal.batch.cancel","process.list","process.kill","git.worktree.cleanup","desktop.screenshot","desktop.step","desktop.keyboard.input","desktop.mouse.click","desktop.mouse.click_image","desktop.window.list","desktop.window.focus"]);
const id=value=>typeof value==="string"&&ID.test(value);
const duration=value=>Number.isFinite(value)&&value>=0&&value<=86400000?value:null;
const count=value=>Number.isSafeInteger(value)&&value>=0?value:null;
const knownAction=value=>ACTIONS.has(value)||REMOTE_FULL_OPERATIONS.includes(value)?value:typeof value==="string"&&value.startsWith("full.")?"full.operation":"other";
const assert=(condition,code)=>{if(!condition)throw new Error(code);};
const scopeMatches=(a,b)=>a?.accountId===b.accountId&&a?.agentId===b.agentId&&a?.taskSessionId===b.taskSessionId;
function timing(value,source="core-wall-clock-reported"){
  const totalMs=duration(value?.durationMs),queueMs=duration(value?.queueWaitMs),handlerMs=duration(value?.handlerDurationMs);
  return {source,totalMs,queueMs,handlerMs,
    residualMs:totalMs!==null&&queueMs!==null&&handlerMs!==null&&totalMs>=queueMs+handlerMs?totalMs-queueMs-handlerMs:null};
}
/** Monotonic measurement for local elapsed intervals only. */
export function beginLocalMeasurement(clock=()=>performance.now()){
  const start=clock();
  assert(Number.isFinite(start),"full_invalid_clock");
  return ()=>({source:"monotonic-local",durationMs:duration(clock()-start)});
}
function resourceCounts(value){
  if(!value||typeof value!=="object")return null;
  const safe={scope:"agent-wide-authorized"};
  for(const key of ["pending","active","quarantined"])safe[key]=count(value[key]);
  for(const key of ["pressure","sampling","recoveryBlocked"])safe[key]=typeof value[key]==="boolean"?value[key]:null;
  return safe;
}
function usageProjection(value){
  if(!value||!Array.isArray(value.rows))return null;
  return {scope:"agent-wide-authorized",oldestSeq:count(value.oldestSeq),newestSeq:count(value.newestSeq),omitted:count(value.omitted),
    rows:value.rows.slice(-100).map(row=>({seq:count(row.seq),action:knownAction(row.action),ok:typeof row.ok==="boolean"?row.ok:null,
      timing:timing({durationMs:row.timing?.totalMs,queueWaitMs:row.timing?.queueMs,handlerDurationMs:row.timing?.handlerMs}),
      requestBytes:count(row.requestBytes),responseBytes:count(row.responseBytes)}))};
}

/**
 * Scoped disposable projection over existing Core/session event streams.
 * No persistence, network, subscriber callback, or scheduler on ingest.
 * The trusted broker supplies scope and already-authenticated event batches.
 * Caller-provided payloads, paths, commands, errors and free text are ignored.
 */
export function createDiagnostics({scope,capacity=256,retentionMs=900000,clock=()=>performance.now(),epoch=randomUUID(),readSession,readResources,readUsage}={}){
  assert(scope&&[scope.accountId,scope.agentId,scope.taskSessionId].every(id),"full_invalid_diagnostic_scope");
  scope=Object.freeze({accountId:scope.accountId,agentId:scope.agentId,taskSessionId:scope.taskSessionId});
  assert(Number.isSafeInteger(capacity)&&capacity>=1&&capacity<=512,"full_invalid_diagnostic_capacity");
  assert(Number.isSafeInteger(retentionMs)&&retentionMs>=100&&retentionMs<=3600000,"full_invalid_diagnostic_retention");
  const ring=new Array(capacity);
  let sequence=0,retained=0,oldest=1,mode="normal",expiresAt=null,sourceEpoch=null,sourceSequence=0;
  const previousEpochs=new Set();
  const counters={accepted:0,dropped:0,expired:0,coalesced:0,sourceGaps:0,duplicates:0,rejected:0};
  function checkScope(principal){assert(scopeMatches(principal,scope),"full_unauthorized");}
  function clearDebug(){
    for(let seq=oldest;seq<=sequence;seq++){
      const item=ring[(seq-1)%capacity];if(item)delete item.event.debug;
    }
  }
  function refresh(now){
    if(expiresAt!==null&&now>=expiresAt){clearDebug();mode="normal";expiresAt=null;}
    // Expired entries are removed on all read/ingest paths, no polling timer.
    // Extra debug/profile metadata is independently scrubbed at its mode expiry.
    while(retained){
      const value=ring[(oldest-1)%capacity];
      if(value&&now-value.receivedAt<retentionMs)break;
      ring[(oldest-1)%capacity]=undefined;oldest++;retained--;counters.expired++;
    }
  }
  function setMode({principal,mode:next,durationMs=300000,confirmed=false}){
    checkScope(principal);
    assert(MODES.has(next),"full_invalid_diagnostic_mode");
    assert(next==="normal"||confirmed===true,"full_diagnostic_confirmation_required");
    assert(next==="normal"||(Number.isSafeInteger(durationMs)&&durationMs>=100&&durationMs<=1800000),"full_invalid_diagnostic_expiry");
    const now=clock();refresh(now);clearDebug();mode=next;expiresAt=next==="normal"?null:now+durationMs;
    return {mode,expiresInMs:expiresAt===null?null:durationMs};
  }
  function sanitize(event,now){
    if(!event||!TYPES.has(event.type)||!id(event.requestId)||!id(event.producerEpoch)||!Number.isSafeInteger(event.sequence)||event.sequence<1)return null;
    // Unknown/unbound task events must never be assigned by guesswork.
    if(event.taskSessionId!==scope.taskSessionId)return null;
    const result={type:event.type,requestId:event.requestId,producerEpoch:event.producerEpoch,sourceSequence:event.sequence,action:knownAction(event.action)};
    for(const key of ["activityId","toolCallId","jobId"])if(id(event[key]))result[key]=event[key];
    if(typeof event.ok==="boolean")result.ok=event.ok;
    if(event.ok===false)result.failure=FAILURES.has(event.failure)?event.failure:"unknown";
    if(event.type==="tool.completed")result.timing=REMOTE_FULL_OPERATIONS.includes(event.action)&&event.localMeasurement?.source==="monotonic-local"?timing({durationMs:event.localMeasurement.durationMs},"monotonic-local"):timing(event);
    if(mode!=="normal"){
      const numeric={requestBytes:count(event.requestBytes),responseBytes:count(event.responseBytes),queueDepth:count(event.queueDepth),active:count(event.active)};
      result.debug={mode,expiresAt,metrics:numeric};
    }
    if(mode==="profile"&&event.localMeasurement?.source==="monotonic-local")
      result.debug.localElapsedMs=duration(event.localMeasurement.durationMs);
    return {receivedAt:now,event:result};
  }
  function append(value){
    if(retained===capacity){oldest++;counters.dropped++;}else retained++;
    ring[sequence%capacity]={...value,sequence:++sequence};
    counters.accepted++;
  }
  function ingest({principal,events,gap=false}){
    checkScope(principal);
    assert(Array.isArray(events)&&events.length<=256,"full_diagnostic_batch_limit");
    const now=clock();refresh(now);
    if(gap)counters.sourceGaps++;
    let pending=null;
    for(const event of events){
      const value=sanitize(event,now);
      if(!value){counters.rejected++;continue;}
      const {producerEpoch,sourceSequence:incomingSequence}=value.event;
      if(previousEpochs.has(producerEpoch)){counters.duplicates++;continue;}
      if(sourceEpoch!==producerEpoch){
        if(sourceEpoch!==null){
          counters.sourceGaps++;
          previousEpochs.add(sourceEpoch);
          if(previousEpochs.size>32)previousEpochs.delete(previousEpochs.values().next().value);
        }
        sourceEpoch=producerEpoch;sourceSequence=0;
      }
      if(incomingSequence<=sourceSequence){counters.duplicates++;continue;}
      // A scoped stream can skip unrelated task events; only the bridge's gap
      // flag or a producer change proves a discontinuity for this projection.
      sourceSequence=incomingSequence;
      // Coalesce consecutive progress for the same activity within this batch.
      if(pending&&pending.event.type==="activity.progress"&&value.event.type==="activity.progress"&&
          pending.event.requestId===value.event.requestId&&pending.event.activityId===value.event.activityId){
        pending=value;counters.coalesced++;continue;
      }
      if(pending)append(pending);
      pending=value;
    }
    if(pending)append(pending);
    return {cursor:{epoch,sequence,sourceGaps:counters.sourceGaps},counters:{...counters}};
  }
  function modeStatus({principal}){
    checkScope(principal);const now=clock();refresh(now);
    return {mode,expiresInMs:expiresAt===null?null:Math.max(0,expiresAt-now)};
  }
  function read({principal,cursor}){
    checkScope(principal);const now=clock();refresh(now);
    const valid=cursor?.epoch===epoch&&Number.isSafeInteger(cursor.sequence)&&cursor.sequence>=oldest-1&&cursor.sequence<=sequence;
    const rows=[];
    for(let seq=valid?cursor.sequence+1:oldest;seq<=sequence;seq++){
      const item=ring[(seq-1)%capacity];if(!item)continue;
      const event={...item.event};
      // Debug details never outlive the explicit capture window.
      if(event.debug){
        if(now>=event.debug.expiresAt||mode==="normal"){delete item.event.debug;delete event.debug;}
        else{const {expiresAt:_,...debug}=event.debug;event.debug=structuredClone(debug);}
      }
      rows.push({sequence:seq,...event,...(event.timing?{timing:{...event.timing}}:{})});
    }
    // Aggregates cover the retained window, so they obey the same time/size
    // bound as the timeline and cannot masquerade as lifetime statistics.
    const actions=new Map();
    for(let seq=oldest;seq<=sequence;seq++){
      const event=ring[(seq-1)%capacity]?.event;if(!event||event.type!=="tool.completed")continue;
      let aggregate=actions.get(event.action);
      if(!aggregate){aggregate={action:event.action,calls:0,failures:0,measured:0,totalMs:0,maxMs:null};actions.set(event.action,aggregate);}
      aggregate.calls++;if(event.ok===false)aggregate.failures++;
      if(event.timing?.totalMs!==null&&event.timing?.totalMs!==undefined){aggregate.measured++;aggregate.totalMs+=event.timing.totalMs;aggregate.maxMs=Math.max(aggregate.maxMs??0,event.timing.totalMs);}
    }
    return {mode,expiresInMs:expiresAt===null?null:Math.max(0,expiresAt-now),events:rows,
      metrics:{scope:"retained-task-window",retained,capacity,retentionMs,actions:[...actions.values()]},
      gap:!valid||cursor?.sourceGaps!==counters.sourceGaps,oldestSequence:oldest,cursor:{epoch,sequence,sourceGaps:counters.sourceGaps},counters:{...counters},
      // Inter-tool gaps are not model reasoning. No guessed token/cost metric.
      timingLimitations:["core-wall-clock-reported is not a monotonic measurement","residual is unclassified local elapsed time","inter-tool waiting is not hidden model reasoning"]};
  }
  async function snapshot({principal,cursor,includeUsage=false}){
    checkScope(principal);
    const view=read({principal,cursor});
    // Only query existing providers on demand; no subsystem polling or writes.
    async function optional(provider,project){
      if(typeof provider!=="function")return {value:null,status:"unavailable"};
      try{const value=project(await provider(scope));return {value,status:value===null?"unavailable":"observed"};}
      catch{return {value:null,status:"provider-failed"};}
    }
    const [resources,usage]=await Promise.all([
      optional(readResources,resourceCounts),
      optional(includeUsage?readUsage:null,usageProjection)
    ]);
    return {...view,resources:resources.value,usage:usage.value,providerStatus:{resources:resources.status,usage:usage.status}};
  }
  async function recover({principal}){
    checkScope(principal);assert(typeof readSession==="function","full_diagnostic_snapshot_required");
    // Separate authoritative state from disposable diagnostics and exports.
    return {diagnostics:read({principal}),authoritative:await readSession(scope)};
  }
  async function exportLocal({principal,confirmed=false}){
    checkScope(principal);assert(confirmed===true,"full_diagnostic_export_confirmation_required");
    // No file path, transmission, raw state or secrets; trusted caller saves.
    return {version:1,scope:{...scope},...(await snapshot({principal,includeUsage:true})),exportedLocally:true};
  }
  return Object.freeze({setMode,modeStatus,ingest,read,snapshot,recover,exportLocal});
}
