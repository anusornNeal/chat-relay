import {jobSucceeded,validateEvidence} from "../../../full-contracts/index.mjs";
import {normalizeTaskRuntime,identifier,requireStore,StoreError} from "../session/metadata.mjs";

const EMPTY=()=>({version:1,phase:null,planRevision:0,steps:[],changes:[]});
const check=(condition,code)=>requireStore(condition,code);
const terminal=new Set(["completed","failed","cancelled"]);
const narrativeStates=new Set(["pending","running","blocked","completed","failed"]);
const jobStates={accepted:"pending",running:"running","cancel-requested":"cancel-requested","outcome-unknown":"unknown",cancelled:"cancelled"};
function stateForJob(job){
  if(job.state==="exited")return jobSucceeded(job)?"completed":"failed";
  return jobStates[job.state]??"unknown";
}
function stepFor(runtime,stepId){
  const step=runtime.steps.find(value=>value.stepId===stepId);
  check(step,"full_task_step_not_found");return step;
}
function changedRuntime(runtime,steps,reason,at){
  check(typeof reason==="string"&&reason.trim().length>0,"full_plan_reason_required");
  const revision=runtime.planRevision+1;
  // A bounded, explicit history; planRevision still records the total revision.
  return {...runtime,planRevision:revision,steps,changes:[...runtime.changes,{revision,reason,at}].slice(-16)};
}
function asRuntime(snapshot){return normalizeTaskRuntime(snapshot.session.facts.taskRuntime??EMPTY());}

/**
 * Task-level projection over the single REL-48 durable store. Job results are
 * derived from the durable producer journal, never from launch ACK or prose.
 * The broker, not IPC callers, supplies the principal and trusted job/evidence
 * providers. No Flowly API calls, scheduler, extra DB or per-event checkpoint.
 */
export function createTaskRuntime({store,now=()=>new Date().toISOString(),cancelJob}){
  check(store&&typeof store.snapshot==="function"&&typeof store.getJob==="function","full_task_store_required");
  function snapshot({principal,taskSessionId}){
    return store.snapshot({principal,taskSessionId,consumerId:"task-runtime"});
  }
  function project(runtime,scope){
    return {...runtime,steps:runtime.steps.map(step=>{
      if(step.outcomeKind!=="observed-job")return step;
      const job=store.getJob({...scope,jobId:step.jobId});
      // A replaced or stale job must never update a newer attempt.
      return {...step,state:job.attemptId===step.attemptId?stateForJob(job):"unknown"};
    })};
  }
  function read(scope){
    const value=snapshot(scope);
    const runtime=project(asRuntime(value),scope);
    return {...value,taskRuntime:runtime,
      unresolvedSteps:runtime.steps.filter(step=>!terminal.has(step.state)).map(step=>step.stepId),
      observedJobOutcomes:runtime.steps.filter(step=>step.outcomeKind==="observed-job").map(({stepId,jobId,attemptId,state})=>({stepId,jobId,attemptId,state})),
      requirementCoverage:{status:"not-assessed",requirements:value.session.facts.requirements,evidence:value.session.facts.evidence},
      qaStatus:"not-assessed"};
  }
  function mutate(scope,transform,{expectedRevision,status,factsPatch}={}){
    check(Number.isSafeInteger(expectedRevision),"full_revision_required");
    const value=snapshot(scope);
    check(value.session.revision===expectedRevision,"full_revision_conflict");
    const runtime=project(asRuntime(value),scope);
    const next=normalizeTaskRuntime(transform(runtime,value));
    const facts={...value.session.facts,...factsPatch,taskRuntime:next};
    const saved=store.checkpoint({...scope,expectedRevision,facts,...(status===undefined?{}:{status})});
    return {...saved,view:read(scope)};
  }
  function setPlan({principal,taskSessionId,expectedRevision,steps,reason}){
    check(Array.isArray(steps)&&steps.length<=32,"full_invalid_task_runtime");
    const scope={principal,taskSessionId};
    return mutate(scope,runtime=>{
      const seen=new Set(),next=[];
      for(const input of steps){
        check(input&&identifier(input.stepId)&&typeof input.title==="string"&&input.title.trim().length>0&&!seen.has(input.stepId),"full_invalid_task_step");
        seen.add(input.stepId);
        const old=runtime.steps.find(step=>step.stepId===input.stepId);
        if(old&&(old.outcomeKind!=="not-observed"||old.evidenceIds?.length))
          check(old.title===input.title,"full_task_step_has_history");
        next.push(old?{...old,title:input.title}:{stepId:input.stepId,title:input.title,state:"pending",outcomeKind:"not-observed"});
      }
      for(const previous of runtime.steps){
        // Reordering is safe; dropping recorded activity or evidence is not.
        if(!seen.has(previous.stepId))check(previous.outcomeKind==="not-observed"&&previous.state==="pending"&&!previous.evidenceIds?.length,"full_task_step_has_history");
      }
      return changedRuntime(runtime,next,reason,now());
    },{expectedRevision});
  }
  function setPhase({principal,taskSessionId,expectedRevision,phase}){
    return mutate({principal,taskSessionId},runtime=>({...runtime,phase}),{expectedRevision});
  }
  function bindJob({principal,taskSessionId,expectedRevision,stepId,jobId,attemptId}){
    const scope={principal,taskSessionId};
    return mutate(scope,runtime=>{
      const step=stepFor(runtime,stepId);
      check(identifier(jobId)&&identifier(attemptId),"full_invalid_task_job");
      const job=store.getJob({...scope,jobId});
      check(job.attemptId===attemptId,"full_task_job_attempt_mismatch");
      check(!runtime.steps.some(other=>other.stepId!==stepId&&other.jobId===jobId),"full_task_job_already_bound");
      if(step.outcomeKind==="observed-job"){
        check(step.jobId===jobId&&step.attemptId===attemptId,"full_task_job_already_bound");
        return runtime;
      }
      check(!terminal.has(step.state),"full_task_step_terminal");
      return {...runtime,steps:runtime.steps.map(old=>old!==step?old:{...step,jobId,attemptId,outcomeKind:"observed-job",state:stateForJob(job)})};
    },{expectedRevision});
  }
  function reportNarrative({principal,taskSessionId,expectedRevision,stepId,state,note}){
    check(narrativeStates.has(state)&&typeof note==="string"&&note.trim().length>0,"full_invalid_task_narrative");
    return mutate({principal,taskSessionId},runtime=>{
      const step=stepFor(runtime,stepId);
      check(step.outcomeKind!=="observed-job","full_authoritative_job_required");
      if(terminal.has(step.state)){
        check(step.state===state&&step.note===note,"full_task_step_terminal");
        return runtime;
      }
      return {...runtime,steps:runtime.steps.map(old=>old!==step?old:{...step,state,note,outcomeKind:"narrative"})};
    },{expectedRevision});
  }
  function checkpoint({principal,taskSessionId,expectedRevision,facts={} }){
    const fields=["requirements","decisions","changedFiles","outcomes","blockers","summary","nextSteps"];
    check(facts&&typeof facts==="object"&&!Array.isArray(facts)&&Object.keys(facts).every(key=>fields.includes(key)),"full_invalid_checkpoint_field");
    return mutate({principal,taskSessionId},runtime=>runtime,{expectedRevision,factsPatch:facts});
  }
  function recordEvidence({principal,taskSessionId,expectedRevision,stepId,evidence}){
    // Only a trusted provider may call this entrypoint. Structural validation
    // does not authenticate sourceRef or imply requirement coverage.
    const value=validateEvidence(evidence);
    check(value.taskSessionId===taskSessionId,"full_unauthorized");
    const scope={principal,taskSessionId},current=snapshot(scope);
    const existing=current.session.facts.evidence;
    const old=existing.find(item=>item.evidenceId===value.evidenceId);
    check(!old||JSON.stringify(old)===JSON.stringify(value),"full_evidence_conflict");
    return mutate(scope,runtime=>{
      if(stepId===undefined)return runtime;
      const step=stepFor(runtime,stepId);
      const evidenceIds=[...new Set([...(step.evidenceIds??[]),value.evidenceId])];
      return {...runtime,steps:runtime.steps.map(item=>item!==step?item:{...step,evidenceIds})};
    },{expectedRevision,factsPatch:{evidence:old?existing:[...existing,value]}});
  }
  function setFlowlyReference({principal,taskSessionId,expectedRevision,reference}){
    return mutate({principal,taskSessionId},runtime=>{
      const next=normalizeTaskRuntime({...runtime,flowly:reference}).flowly;
      check(next,"full_invalid_flowly_reference");
      if(runtime.flowly){
        check(next.cardId===runtime.flowly.cardId,"full_flowly_reference_conflict");
        check(Date.parse(next.observedAt)>=Date.parse(runtime.flowly.observedAt),"full_stale_flowly_reference");
        if(Date.parse(next.observedAt)===Date.parse(runtime.flowly.observedAt))
          check(JSON.stringify(next)===JSON.stringify(runtime.flowly),"full_stale_flowly_reference");
      }
      return {...runtime,flowly:next};
    },{expectedRevision});
  }
  function applyJobEvent({principal,taskSessionId,jobId,event}){
    // The broker verifies producer authority/epoch before invoking this method.
    // Persist once via the session store; duplicate/late events are idempotent.
    return store.recordJobEvent({principal,taskSessionId,jobId,event});
  }
  async function requestCancellation({principal,taskSessionId,stepId}){
    check(typeof cancelJob==="function","full_cancellation_provider_required");
    const scope={principal,taskSessionId},runtime=asRuntime(snapshot(scope));
    const step=stepFor(runtime,stepId);
    check(step.outcomeKind==="observed-job","full_authoritative_job_required");
    const target=store.cancellationTarget({...scope,jobId:step.jobId});
    check(target.attemptId===step.attemptId,"full_task_job_attempt_mismatch");
    if(["exited","cancelled"].includes(target.state))return {requested:false,view:read(scope)};
    // No claim release or synthetic completion; the actual trusted producer
    // emits cancel-requested/stop-confirmed/unknown results independently.
    await cancelJob({...scope,jobId:target.jobId,attemptId:target.attemptId,ownerEpoch:target.ownerEpoch});
    return {requested:true,view:read(scope)};
  }
  function reportStatus({principal,taskSessionId,expectedRevision,status}){
    check(["active","blocked","completed","cancelled"].includes(status),"full_invalid_session_status");
    return mutate({principal,taskSessionId},runtime=>{
      if(status==="completed")check(runtime.steps.every(step=>terminal.has(step.state)),"full_task_steps_unresolved");
      // Store independently refuses a closed state with unresolved jobs/claims.
      // A report of completion is not a QA pass or proof all requirements met.
      return runtime;
    },{expectedRevision,status});
  }
  return Object.freeze({read,setPlan,setPhase,bindJob,reportNarrative,checkpoint,recordEvidence,setFlowlyReference,applyJobEvent,requestCancellation,reportStatus});
}
