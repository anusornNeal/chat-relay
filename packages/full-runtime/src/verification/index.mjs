import {randomUUID} from "node:crypto";
import {validateEvidence,validateRevision,jobSucceeded} from "../../../full-contracts/index.mjs";
const ID=/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const id=v=>typeof v==="string"&&ID.test(v);
const fp=v=>typeof v==="string"&&/^sha256:[a-f0-9]{64}$/.test(v);
const assert=(ok,code)=>{if(!ok)throw Error(code);};
const kinds=new Set(["mental","static","automated","manual","user-attested"]);
const outcomes=new Set(["pass","fail","blocked","not-run","unknown"]);
const PREFIX="relay-verification:v1:";
const nonempty=(v,max)=>typeof v==="string"&&v.trim().length>0&&v.length<=max;
function checkSpec(raw){
  assert(raw&&id(raw.checkId)&&kinds.has(raw.kind)&&nonempty(raw.title,256)&&Array.isArray(raw.requirementIds)&&raw.requirementIds.length<=32&&raw.requirementIds.every(id),"full_invalid_verification_check");
  return {checkId:raw.checkId,kind:raw.kind,title:raw.title,requirementIds:[...new Set(raw.requirementIds)],mandatory:raw.mandatory===true,available:raw.available!==false,actionRef:nonempty(raw.actionRef,256)?raw.actionRef:null,reason:nonempty(raw.reason,256)?raw.reason:null};
}
export function planVerification({requirements,mandatoryChecks=[],recommendedChecks=[],impact=null,risk="normal",knownImplementationComplete=false,staticReviewComplete=false}){
  assert(["trivial","low","normal","high"].includes(risk)&&Array.isArray(requirements)&&requirements.length<=64&&requirements.every(r=>r&&id(r.requirementId)&&nonempty(r.title,512)),"full_invalid_verification_plan");
  const requirementIds=new Set(requirements.map(r=>r.requirementId));assert(requirementIds.size===requirements.length,"full_duplicate_requirement");
  assert(Array.isArray(mandatoryChecks)&&mandatoryChecks.length<=64&&Array.isArray(recommendedChecks)&&recommendedChecks.length<=64,"full_verification_check_limit");
  const checks=new Map();
  for(const [items,mandatory] of [[mandatoryChecks,true],[recommendedChecks,false]]){
    for(const raw of items){
      const c=checkSpec({...raw,mandatory});
      assert(c.requirementIds.every(x=>requirementIds.has(x)),"full_unknown_requirement");
      if(checks.has(c.checkId)){if(mandatory)throw Error("full_duplicate_mandatory_check");continue;}
      if(!mandatory&&risk==="trivial"&&c.kind==="automated")continue;
      checks.set(c.checkId,c);
    }
  }
  // Candidate paths have no executable authority, and are never substituted
  // for mandatory project/user checks.
  const advisoryTestCandidates=(impact?.testCandidates??[]).slice(0,128).map(x=>({path:x.path,reason:x.reason??"impact candidate"}));
  const eligibleForExecution=knownImplementationComplete===true&&staticReviewComplete===true;
  return {requirements:structuredClone(requirements),checks:[...checks.values()],risk,eligibleForExecution,advisoryTestCandidates,mandatoryUnavailable:[...checks.values()].filter(c=>c.mandatory&&!c.available).map(c=>c.checkId),automaticExecution:false,limitations:["Risk and impact are recommendations; only explicit user/project checks are mandatory.","Mental/static review does not substitute for an automated, manual or user-attested check."]};
}
function normalizeInputs(inputs,max=12,allowEmpty=false){
  assert(Array.isArray(inputs)&&(allowEmpty||inputs.length>0)&&inputs.length<=max,"full_verification_input_limit");
  const seen=new Set();
  return inputs.map(input=>{
    assert(input&&nonempty(input.key,160)&&fp(input.fingerprint)&&!seen.has(input.key),"full_invalid_verification_input");
    seen.add(input.key);return {key:input.key,fingerprint:input.fingerprint};
  }).sort((a,b)=>a.key.localeCompare(b.key));
}
function normalizeMetadata(value){
  assert(value&&kinds.has(value.method)&&nonempty(value.source,256)&&nonempty(value.action,256)&&nonempty(value.environment,160)&&nonempty(value.actualResult,256)&&Array.isArray(value.requirementIds)&&value.requirementIds.length<=32&&value.requirementIds.every(id),"full_invalid_verification_metadata");
  assert(value.checkActionRef===null||nonempty(value.checkActionRef,256),"full_invalid_verification_action_ref");
  const result={method:value.method,source:value.source,action:value.action,checkActionRef:value.checkActionRef,environment:value.environment,actualResult:value.actualResult,requirementIds:[...new Set(value.requirementIds)],inputs:normalizeInputs(value.inputs)};
  if(value.job){
    assert([value.job.jobId,value.job.attemptId,value.job.ownerEpoch].every(id),"full_invalid_verification_job");
    result.job={jobId:value.job.jobId,attemptId:value.job.attemptId,ownerEpoch:value.job.ownerEpoch};
  }
  return result;
}
function encode(meta){
  const value=PREFIX+JSON.stringify(normalizeMetadata(meta));
  // Frozen REL-43 evidence contract has one bounded sourceRef field. Do
  // not drop metadata or create a second evidence store.
  assert(value.length<=2048&&Buffer.byteLength(value)<=2048,"full_verification_metadata_over_budget");
  return value;
}
// Check bounded provenance before a real job is allowed to start.
export function assertJobEvidenceBudget({check,metadata,jobId,attemptId,ownerEpoch}){
  return encode({...metadata,method:"automated",checkActionRef:check.actionRef,requirementIds:check.requirementIds,actualResult:"Exit code 4294967295; input stability unconfirmed",job:{jobId,attemptId,ownerEpoch}});
}
function decode(sourceRef){
  if(typeof sourceRef!=="string"||!sourceRef.startsWith(PREFIX))return null;
  try{return normalizeMetadata(JSON.parse(sourceRef.slice(PREFIX.length)));}catch{return null;}
}
function jobOutcome(job){
  if(job.state==="exited")return jobSucceeded(job)?"pass":Number.isSafeInteger(job.exitCode)||job.signal?"fail":"unknown";
  if(job.state==="cancelled")return "blocked";
  return "unknown";
}
const actualJobResult=job=>job.state==="exited"?[Number.isSafeInteger(job.exitCode)?"Exit code "+job.exitCode:null,job.signal?"Signal "+job.signal:null].filter(Boolean).join("; ")||"Exit outcome unknown":job.state==="cancelled"?"Cancellation confirmed":"Job "+job.state;
function createEvidence({taskSessionId,check,revision,metadata,outcome,observedAt,evidenceId=randomUUID()}){
  assert(outcomes.has(outcome)&&check.kind===metadata.method,"full_verification_kind_mismatch");
  const kind=check.kind==="mental"?"static":check.kind;
  return validateEvidence({taskSessionId,evidenceId,checkId:check.checkId,revision,kind,outcome,sourceRef:encode({...metadata,checkActionRef:check.actionRef,requirementIds:check.requirementIds}),observedAt});
}
export function assessVerification({plan,evidence,currentRevision,currentInputs,environment,jobObservations=[]}){
  assert(plan&&Array.isArray(plan.checks)&&Array.isArray(plan.requirements)&&Array.isArray(evidence)&&evidence.length<=32,"full_invalid_verification_assessment");
  assert(nonempty(environment,160),"full_invalid_verification_environment");
  const revision=validateRevision(currentRevision),inputs=new Map(normalizeInputs(currentInputs,1024,true).map(x=>[x.key,x.fingerprint]));
  const records=evidence.map(validateEvidence).reverse();
  const rows=plan.checks.map(raw=>{
    const check=checkSpec(raw);
    const items=records.filter(e=>e.checkId===check.checkId).map(e=>{
      const meta=decode(e.sourceRef);let freshness="current",reasons=[];
      if(!meta){freshness="unknown";reasons.push("unrecognized evidence provenance");}
      else{
        if(meta.method!==check.kind||meta.requirementIds.length!==check.requirementIds.length||!check.requirementIds.every(x=>meta.requirementIds.includes(x))){freshness="stale";reasons.push("check or requirement mapping changed");}
        if(meta.checkActionRef!==check.actionRef){freshness="stale";reasons.push("check action changed");}
        if(meta.environment!==environment){freshness="stale";reasons.push("environment changed");}
        if(e.revision.workspaceId!==revision.workspaceId){freshness="stale";reasons.push("workspace changed");}
        for(const input of meta.inputs){
          const actual=inputs.get(input.key);
          if(!actual){if(freshness!=="stale")freshness="unknown";reasons.push("input unavailable: "+input.key);}
          else if(actual!==input.fingerprint){freshness="stale";reasons.push("input changed: "+input.key);}
        }
        if(revision.coverage!=="complete"&&freshness==="current"){freshness="unknown";reasons.push("current input coverage incomplete");}
      }
      return {evidenceId:e.evidenceId,kind:e.kind,method:meta?.method??"unknown",observedOutcome:e.outcome,observedAt:e.observedAt,revision:e.revision,freshness,reasons,metadata:meta};
    }).sort((a,b)=>Date.parse(b.observedAt)-Date.parse(a.observedAt));
    // Never pick an older pass to hide a newer failure/unknown.
    const latest=items[0];let status=check.available?"not-run":"blocked";
    if(latest)status=latest.freshness==="current"?latest.observedOutcome:latest.freshness==="stale"?"stale":"unknown";
    // Do not hide a newer unrecorded execution behind an older recorded pass.
    const recorded=new Set(items.map(e=>e.metadata?.job?.jobId).filter(Boolean));
    const pending=jobObservations.filter(j=>j.checkId===check.checkId&&j.actionRef===check.actionRef&&!recorded.has(j.jobId)&&
      (!["exited","cancelled"].includes(j.state)||!j.observedAt||!latest||Date.parse(j.observedAt)>=Date.parse(latest.observedAt))).sort((a,b)=>(b.observedAt??b.preparedAt??"").localeCompare(a.observedAt??a.preparedAt??""));
    if(pending.length)status="unknown";
    if(!check.available&&status==="pass")status="blocked";
    return {...check,status,evidence:items,...(pending.length?{unrecordedJob:{jobId:pending[0].jobId,state:pending[0].state},observationRequired:true}:{})};
  });
  const requirements=plan.requirements.map(r=>{
    const relevant=rows.filter(c=>c.requirementIds.includes(r.requirementId)),required=relevant.filter(c=>c.mandatory),coverage=required.length?required:relevant;
    let status="unverified";
    if(coverage.length&&coverage.every(c=>c.status==="pass"))status="checks-passed";
    else if(coverage.some(c=>c.status==="fail"))status="failed";
    else if(coverage.some(c=>c.status==="blocked"))status="blocked";
    else if(coverage.some(c=>c.status==="stale"))status="stale";
    return {...r,status,checks:relevant.map(c=>c.checkId)};
  });
  return {requirements,checks:rows,qaStatus:requirements.length&&requirements.every(r=>r.status==="checks-passed")&&rows.filter(r=>r.mandatory).every(r=>r.status==="pass")?"checks-passed":"not-passed",limitations:["Check results are evidence for specified criteria, not blanket runtime correctness or release approval.","Relevant-input fingerprints determine freshness; global generation change alone is not invalidation."]};
}
/** Only trusted host adapters may call observation methods. Broker admission
 * executes actual checks; this service never spawns processes or approves QA.
 */
export function createVerificationService({store,taskRuntime,broker,now=()=>new Date().toISOString()}){
  assert(store&&taskRuntime&&typeof store.getJob==="function","full_verification_provider_required");
  const save=({principal,taskSessionId,expectedRevision,evidence})=>taskRuntime.recordEvidence({principal,taskSessionId,expectedRevision,evidence});
  async function recordJob({principal,taskSessionId,expectedRevision,check:raw,jobId,attemptId,ownerEpoch,revision,metadata,evidenceId,inputsStable=true,observedAt=now()}){
    const check=checkSpec(raw);assert(check.kind==="automated","full_verification_kind_mismatch");
    const job=await store.getJob({principal,taskSessionId,jobId});
    assert(job.jobId===jobId&&job.attemptId===attemptId&&job.ownerEpoch===ownerEpoch,"full_verification_job_identity_mismatch");
    const value=createEvidence({taskSessionId,check,revision,metadata:{...metadata,method:"automated",actualResult:actualJobResult(job)+(inputsStable?"":"; input stability unconfirmed"),job:{jobId,attemptId,ownerEpoch}},outcome:inputsStable?jobOutcome(job):"unknown",observedAt,evidenceId});
    return save({principal,taskSessionId,expectedRevision,evidence:value});
  }
  async function recordObservation({principal,taskSessionId,expectedRevision,check:raw,revision,metadata,outcome,evidenceId}){
    const check=checkSpec(raw);assert(check.kind!=="automated","full_verification_authoritative_job_required");
    const value=createEvidence({taskSessionId,check,revision,metadata,outcome,observedAt:now(),evidenceId});
    return save({principal,taskSessionId,expectedRevision,evidence:value});
  }
  async function launchBatch({principal,taskSessionId,plan,checkIds,signal}){
    assert(plan?.eligibleForExecution===true&&broker&&typeof broker.executeReady==="function"&&typeof broker.authorize==="function","full_verification_batch_not_ready");
    assert(Array.isArray(checkIds)&&checkIds.length<=32&&new Set(checkIds).size===checkIds.length,"full_verification_batch_limit");
    const selected=checkIds.map(checkId=>{const check=plan.checks.find(c=>c.checkId===checkId);assert(check&&check.kind==="automated"&&check.available&&check.actionRef,"full_verification_check_unavailable");return check;});
    // All selected checks and their fixed action references must be authorized
    // before any launch, then the trusted broker revalidates at effect time.
    for(const check of selected)assert(await broker.authorize({principal,taskSessionId,check})===true,"full_verification_authorization_denied");
    const results=[];
    for(let i=0;i<selected.length;i+=4){
      if(signal?.aborted)break;
      const wave=await Promise.all(selected.slice(i,i+4).map(async check=>{
        try{const result=await broker.executeReady({principal,taskSessionId,check,dependenciesReady:true,attemptId:randomUUID()},{signal});return {checkId:check.checkId,state:"submitted-not-verified",result};}
        catch{return {checkId:check.checkId,state:"unknown"};}
      }));results.push(...wave);
    }
    return {results,notSubmitted:selected.filter(c=>!results.some(r=>r.checkId===c.checkId)).map(c=>c.checkId),qaStatus:"not-assessed"};
  }
  return Object.freeze({recordJob,recordObservation,launchBatch});
}
