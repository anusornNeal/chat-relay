import {createHash,randomUUID} from "node:crypto";
import {FULL_API_VERSION,FULL_LIMITS,jobSucceeded} from "../../../full-contracts/index.mjs";
const ID=/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const OP=/^full\.[a-z][a-z0-9.-]{0,95}$/;
const plain=v=>v!==null&&typeof v==="object"&&!Array.isArray(v)&&(Object.getPrototypeOf(v)===Object.prototype||Object.getPrototypeOf(v)===null);
const id=v=>typeof v==="string"&&ID.test(v);
const assert=(ok,code)=>{if(!ok)throw Error(code);};
const safeKey=k=>!["__proto__","constructor","prototype"].includes(k)&&id(k);
const scalar=v=>v===null||typeof v==="boolean"||typeof v==="string"&&v.length<=4096||typeof v==="number"&&Number.isFinite(v);
const done=new Set(["succeeded","failed","blocked","skipped","cancelled","decision-needed","unknown"]);
const JOB_STATES=new Set(["accepted","running","cancel-requested","exited","cancelled","outcome-unknown"]);
const bound=(v,d,m)=>Number.isSafeInteger(v)&&v>0&&v<=m?v:d;
export const PLAN_LIMITS=Object.freeze({steps:32,dependencies:16,parallel:4,argumentDepth:5,argumentBytes:8192,resultBytes:4096,planBytes:32768});
function ref(value){
  if(!plain(value)||Object.keys(value).length!==1||!Object.hasOwn(value,"$result"))return null;
  const r=value.$result;
  assert(plain(r)&&Object.keys(r).every(k=>["step","key","type"].includes(k))&&id(r.step)&&safeKey(r.key)&&["string","number","boolean","null"].includes(r.type),"full_invalid_plan_reference");
  return {step:r.step,key:r.key,type:r.type};
}
function validateValue(value,dependencies,descriptor,key,depth=0){
  assert(depth<=PLAN_LIMITS.argumentDepth,"full_plan_depth");
  if(scalar(value))return value;
  if(Array.isArray(value)){assert(value.length<=64,"full_plan_array_limit");return value.map(v=>validateValue(v,dependencies,descriptor,key,depth+1));}
  assert(plain(value),"full_invalid_plan_value");
  const r=ref(value);
  if(r){assert(depth===0&&dependencies.includes(r.step)&&descriptor.resultArguments?.includes(key),"full_plan_reference_not_allowed");return {$result:r};}
  const out=Object.create(null);for(const k of Object.keys(value)){assert(safeKey(k),"full_invalid_plan_key");out[k]=validateValue(value[k],dependencies,descriptor,key,depth+1);}return out;
}
function resolveArgs(step,states){
  const args=Object.create(null);
  for(const [key,value] of Object.entries(step.arguments)){
    const r=ref(value);
    if(!r){args[key]=value;continue;}
    const output=states[r.step]?.result;
    assert(plain(output)&&Object.hasOwn(output,r.key),"full_plan_result_missing");
    const found=output[r.key],type=found===null?"null":typeof found;
    assert(type===r.type&&scalar(found),"full_plan_result_type");args[key]=found;
  }
  return args;
}
function keysOnly(value,keys){return plain(value)&&Object.keys(value).every(k=>keys.includes(k));}
export async function validatePlan(input,{operations,preflight}){
  assert(keysOnly(input,["apiVersion","planId","taskSessionId","steps","parallel","timeoutMs"])&&input.apiVersion===FULL_API_VERSION&&id(input.planId)&&id(input.taskSessionId),"full_invalid_plan");
  assert(Array.isArray(input.steps)&&input.steps.length>0&&input.steps.length<=PLAN_LIMITS.steps,"full_plan_step_limit");
  try{assert(Buffer.byteLength(JSON.stringify(input))<=PLAN_LIMITS.planBytes,"full_plan_size");}catch{throw Error("full_plan_size");}
  assert(typeof preflight==="function"&&plain(operations),"full_plan_broker_required");
  assert(Number.isSafeInteger(input.timeoutMs)&&input.timeoutMs>0&&input.timeoutMs<=FULL_LIMITS.controlTimeoutMs,"full_invalid_plan_timeout");
  assert(Number.isSafeInteger(input.parallel)&&input.parallel>0&&input.parallel<=PLAN_LIMITS.parallel,"full_invalid_plan_parallel");
  const steps=[],seen=new Set();
  for(const raw of input.steps){
    assert(keysOnly(raw,["id","operation","dependsOn","arguments","condition"])&&id(raw.id)&&safeKey(raw.id)&&!seen.has(raw.id)&&typeof raw.operation==="string"&&OP.test(raw.operation)&&Object.hasOwn(operations,raw.operation),"full_invalid_plan_step");
    seen.add(raw.id);
    assert(Array.isArray(raw.dependsOn)&&raw.dependsOn.length<=PLAN_LIMITS.dependencies&&new Set(raw.dependsOn).size===raw.dependsOn.length&&raw.dependsOn.every(id)&&!raw.dependsOn.includes(raw.id),"full_invalid_plan_dependencies");
    assert(plain(raw.arguments)&&Object.keys(raw.arguments).length<=32,"full_invalid_plan_arguments");
    const descriptor=operations[raw.operation];
    assert(descriptor?.allowed===true&&Array.isArray(descriptor.resultArguments),"full_plan_operation_unavailable");
    const args=Object.create(null);
    for(const [k,v] of Object.entries(raw.arguments)){assert(safeKey(k),"full_invalid_plan_key");args[k]=validateValue(v,raw.dependsOn,descriptor,k);}
    assert(Buffer.byteLength(JSON.stringify(args))<=PLAN_LIMITS.argumentBytes,"full_plan_argument_limit");
    let condition=null;
    if(raw.condition!==undefined){
      assert(keysOnly(raw.condition,["step","key","equals"])&&raw.dependsOn.includes(raw.condition.step)&&safeKey(raw.condition.key)&&scalar(raw.condition.equals),"full_invalid_plan_condition");
      condition={step:raw.condition.step,key:raw.condition.key,equals:raw.condition.equals};
    }
    steps.push({id:raw.id,operation:raw.operation,dependsOn:[...raw.dependsOn],arguments:args,condition});
  }
  const byId=new Map(steps.map(s=>[s.id,s])),visiting=new Set(),visited=new Set();
  function visit(s){if(visited.has(s.id))return;assert(!visiting.has(s.id),"full_plan_cycle");visiting.add(s.id);for(const dep of s.dependsOn){assert(byId.has(dep),"full_plan_dependency_missing");visit(byId.get(dep));}visiting.delete(s.id);visited.add(s.id);}
  for(const step of steps)visit(step);
  const plan={apiVersion:FULL_API_VERSION,planId:input.planId,taskSessionId:input.taskSessionId,steps,parallel:input.parallel,timeoutMs:input.timeoutMs};
  assert(Buffer.byteLength(JSON.stringify(plan))<=PLAN_LIMITS.planBytes,"full_plan_size");
  // Broker-owned operation descriptors and preflight must validate fixed
  // targets and incompatible resources for the entire plan. Only explicitly
  // allowlisted non-authority result fields may contain references.
  for(const step of steps)assert(await preflight({taskSessionId:plan.taskSessionId,step,plan})===true,"full_plan_preflight_denied");
  return plan;
}
function safeResult(value){
  if(!plain(value))return null;
  const out=Object.create(null);
  for(const [key,val] of Object.entries(value)){if(safeKey(key)&&scalar(val)&&Object.keys(out).length<32)out[key]=val;}
  if(Buffer.byteLength(JSON.stringify(out))>PLAN_LIMITS.resultBytes)return null;
  return out;
}
function outcome(reply,prior){
  if(reply?.kind==="decision-needed")return {...prior,state:"decision-needed",reason:"model_decision_required"};
  if(reply?.kind==="result"&&typeof reply.ok==="boolean")return {...prior,state:reply.ok?"succeeded":"failed",result:safeResult(reply.result)};
  if(reply?.kind==="job"&&reply.job&&id(reply.job.jobId)&&reply.job.attemptId===prior.attemptId&&id(reply.job.ownerEpoch)&&JOB_STATES.has(reply.job.state)){
    const j=reply.job;
    if(prior.job&&(prior.job.jobId!==j.jobId||prior.job.ownerEpoch!==j.ownerEpoch))return {...prior,state:"unknown",reason:"job_identity_mismatch"};
    const job={jobId:j.jobId,attemptId:j.attemptId,ownerEpoch:j.ownerEpoch,state:j.state,...(Number.isSafeInteger(j.exitCode)?{exitCode:j.exitCode}:{}),...(id(j.signal)?{signal:j.signal}:{})};
    let state=j.state==="exited"?jobSucceeded(j)?"succeeded":Number.isSafeInteger(j.exitCode)||j.signal?"failed":"unknown":j.state==="cancelled"&&j.stopConfirmed===true?"cancelled":j.state==="outcome-unknown"||j.state==="cancelled"?"unknown":j.state==="cancel-requested"?"cancel-requested":"active";
    return {...prior,job,state,...(state==="succeeded"?{result:safeResult(reply.result)}:{})};
  }
  return {...prior,state:"unknown",reason:"unconfirmed_broker_outcome"};
}
const hash=plan=>createHash("sha256").update(JSON.stringify(plan)).digest("hex");
// A coordinator, not a resource executor. The trusted broker owns all
// scheduler permits, scope checks, actual jobs and cancellation. The injected
// checkpoint provider owns durable CAS and must use the existing session store.
export async function createPlanExecution({input,operations,broker,checkpoint,recovered=null}){
  assert(broker&&["preflight","authorize","executeReady","status","cancel"].every(k=>typeof broker[k]==="function")&&typeof checkpoint==="function","full_plan_broker_required");
  const plan=await validatePlan(input,{operations,preflight:broker.preflight.bind(broker)}),fingerprint=hash(plan);
  let state={planId:plan.planId,taskSessionId:plan.taskSessionId,fingerprint,revision:0,cancelRequested:false,steps:Object.fromEntries(plan.steps.map(s=>[s.id,{state:"pending"}]))};
  if(recovered){
    assert(recovered.planId===plan.planId&&recovered.taskSessionId===plan.taskSessionId&&recovered.fingerprint===fingerprint&&Number.isSafeInteger(recovered.revision)&&recovered.revision>=0,"full_plan_recovery_mismatch");
    // Persisted source is trusted; submission might have occurred before a
    // crash. Never replay it without explicit authoritative reconciliation.
    state=structuredClone(recovered);
    for(const step of plan.steps){const s=state.steps[step.id];assert(s&&typeof s.state==="string","full_plan_recovery_invalid");if(s.state==="submitting")state.steps[step.id]={...s,state:"unknown",reason:"interrupted_submission"};}
  }
  let busy=false,saveFailed=false,abortAdmission=false,activeController=null,pendingGuard=null;
  async function commit(next){
    const expectedRevision=state.revision,revision=expectedRevision+1;
    const proposed={...next,revision};
    let ack;try{ack=await checkpoint({expectedRevision,state:structuredClone(proposed)});}catch{saveFailed=true;throw Error("full_plan_checkpoint_failed");}
    if(ack?.acknowledged!==true||ack.revision!==revision){saveFailed=true;throw Error("full_plan_checkpoint_failed");}
    state=proposed;
  }
  const view=()=>({ ...structuredClone(state),settled:Object.values(state.steps).every(s=>done.has(s.state)),complete:Object.values(state.steps).every(s=>done.has(s.state)&&!["unknown","decision-needed"].includes(s.state)),allSucceeded:Object.values(state.steps).every(s=>s.state==="succeeded"||s.state==="skipped"),saveFailed});
  async function guarded(work){assert(!busy,"full_plan_busy");assert(!saveFailed,"full_plan_checkpoint_failed");busy=true;let release;pendingGuard=new Promise(resolve=>{release=resolve;});try{return await work();}finally{busy=false;pendingGuard=null;release();}}
  async function advance({signal}={}){return guarded(async()=>{
    let rows={...state.steps};
    for(const step of plan.steps){
      const prior=rows[step.id];if(!["active","cancel-requested"].includes(prior.state)||!prior.job)continue;
      try{const reply=await broker.status({taskSessionId:plan.taskSessionId,jobId:prior.job.jobId});rows[step.id]=reply?.kind==="job"?outcome(reply,prior):{...prior,state:"unknown",reason:"unconfirmed_job_status"};}catch{rows[step.id]={...prior,state:"unknown",reason:"status_unavailable"};}
    }
    // Dependency propagation is deterministic and never runs a blocked child.
    for(let pass=0;pass<plan.steps.length;pass++)for(const step of plan.steps){
      const prior=rows[step.id];if(prior.state!=="pending")continue;
      if(state.cancelRequested||abortAdmission||signal?.aborted){rows[step.id]={state:"cancelled",reason:"not_admitted"};continue;}
      if(step.dependsOn.some(dep=>done.has(rows[dep].state)&&!["succeeded","skipped"].includes(rows[dep].state))){rows[step.id]={state:"blocked",reason:"dependency_not_successful"};}
    }
    if(JSON.stringify(rows)!==JSON.stringify(state.steps))await commit({...state,steps:rows});
    if(state.cancelRequested||abortAdmission||signal?.aborted)return view();
    const running=Object.values(rows).filter(s=>["active","cancel-requested","submitting"].includes(s.state)).length;
    const ready=plan.steps.filter(step=>rows[step.id].state==="pending"&&step.dependsOn.every(dep=>["succeeded","skipped"].includes(rows[dep].state))).slice(0,Math.max(0,plan.parallel-running));
    if(!ready.length)return view();
    const prepared=[];
    for(const step of ready){
      if(step.condition){
        const output=rows[step.condition.step]?.result;
        if(!plain(output)||!Object.hasOwn(output,step.condition.key)){rows[step.id]={state:"decision-needed",reason:"condition_input_missing"};continue;}
        if(!Object.is(output[step.condition.key],step.condition.equals)){rows[step.id]={state:"skipped",reason:"condition_false"};continue;}
      }
      let args;
      try{args=resolveArgs(step,rows);assert(await broker.authorize({taskSessionId:plan.taskSessionId,operation:step.operation,arguments:args})===true,"full_plan_authorization_denied");}
      catch(error){rows[step.id]={state:"blocked",reason:error.message?.startsWith("full_plan_")?error.message:"authorization_failed"};continue;}
      const attemptId=randomUUID();rows[step.id]={state:"submitting",attemptId};prepared.push({step,args,attemptId});
    }
    // Commit all submission intents before effects. Broker revalidates scopes
    // and resource keys at execute time, after this asynchronous checkpoint.
    await commit({...state,steps:rows});
    activeController=new AbortController();
    const admissionSignal=signal?AbortSignal.any([signal,activeController.signal]):activeController.signal;
    const results=await Promise.all(prepared.map(async({step,args,attemptId})=>{
      const prior=rows[step.id];
      if(abortAdmission||signal?.aborted)return [step.id,{...prior,state:"cancelled",reason:"not_admitted"}];
      try{return [step.id,outcome(await broker.executeReady({taskSessionId:plan.taskSessionId,attemptId,operation:step.operation,arguments:args,dependenciesReady:true,timeoutMs:plan.timeoutMs},{signal:admissionSignal}),prior)];}
      catch{return [step.id,{...prior,state:"unknown",reason:"submission_outcome_unknown"}];}
    }));
    activeController=null;
    await commit({...state,steps:{...rows,...Object.fromEntries(results)}});
    return view();
  });}
  async function cancel(){
    // Interrupt queued admission immediately, then serialize the durable
    // cancellation intent after the in-flight wave has reported its outcome.
    abortAdmission=true;activeController?.abort();
    if(busy)await pendingGuard;
    return guarded(async()=>{
    let rows={...state.steps};for(const step of plan.steps)if(rows[step.id].state==="pending")rows[step.id]={state:"cancelled",reason:"not_admitted"};
    await commit({...state,cancelRequested:true,steps:rows});
    for(const step of plan.steps){
      const prior=rows[step.id];if(!["active","cancel-requested"].includes(prior.state)||!prior.job)continue;
      try{const reply=await broker.cancel({taskSessionId:plan.taskSessionId,jobId:prior.job.jobId});rows[step.id]=reply?.kind==="job"?outcome(reply,prior):{...prior,state:"cancel-requested",reason:"stop_not_confirmed"};}
      catch{rows[step.id]={...prior,state:"unknown",reason:"cancel_outcome_unknown"};}
    }
    await commit({...state,steps:rows});return view();
  });}
  async function reconcile(stepId){return guarded(async()=>{
    const prior=state.steps[stepId];assert(plan.steps.some(s=>s.id===stepId)&&prior?.state==="unknown"&&id(prior.attemptId)&&typeof broker.reconcile==="function","full_plan_reconcile_unavailable");
    const reply=await broker.reconcile({taskSessionId:plan.taskSessionId,attemptId:prior.attemptId,...(prior.job?{jobId:prior.job.jobId}:{})});
    const next=prior.job&&reply?.kind!=="job"?{...prior,reason:"unconfirmed_job_status"}:outcome(reply,prior);
    await commit({...state,steps:{...state.steps,[stepId]:next}});return view();
  });}
  if(recovered&&JSON.stringify(state.steps)!==JSON.stringify(recovered.steps))await commit(state);
  return Object.freeze({view,advance,cancel,reconcile});
}
