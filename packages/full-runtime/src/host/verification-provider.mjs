import fs from "node:fs/promises";
import path from "node:path";
import {createHash} from "node:crypto";
import {FullContractError} from "../../../full-contracts/index.mjs";
import {normalizeVerificationPlan} from "../session/metadata.mjs";
import {createGitFileSource} from "../intelligence/files/git-source.mjs";
import {planVerification,assessVerification,createVerificationService,assertJobEvidenceBudget} from "../verification/index.mjs";

const check=(ok,code)=>{if(!ok)throw new FullContractError(code);};
const digest=value=>createHash("sha256").update(JSON.stringify(value)).digest("hex");
const actionRef=(command,timeoutMs,paths)=>"sha256:"+digest([command,timeoutMs,[...paths].sort()]);
const inside=(root,target)=>{
  const rel=path.relative(root,target);
  return rel===""||(!path.isAbsolute(rel)&&rel!==".."&&!rel.startsWith(".."+path.sep));
};
const sameInputs=(a,b)=>a.length===b.length&&a.every(x=>b.some(y=>x.key===y.key&&x.fingerprint===y.fingerprint));
const planView=p=>planVerification({...p,mandatoryChecks:p.checks.filter(c=>c.mandatory),recommendedChecks:p.checks.filter(c=>!c.mandatory)});
const environmentOkay=value=>typeof value==="string"&&/^native-v1:[a-z0-9-]+:[a-f0-9]{64}$/.test(value)&&value.length<=160;
const scope=call=>({principal:call.principal,taskSessionId:call.input.taskSessionId});
const metadataFor=v=>({method:"automated",source:"trusted:windows-job-object",action:"declared-command:"+v.check.actionRef,environment:v.environment,inputs:v.inputs,requirementIds:v.check.requirementIds});
const viewLimit="Only declared input files and selected toolchain environment variables are compared. Exit status is not proof that a command checks the stated requirement. External writes and transient changes between observations are not ruled out.";

export function createRemoteVerificationProvider({store,taskRuntime,intelligence}){
  const evidenceService=createVerificationService({store,taskRuntime});
  function plan(call){
    const {input}=call,args=scope(call);
    const current=taskRuntime.read(args);
    check(current.session.revision===input.expectedRevision,"full_revision_conflict");
    const normalized=normalizeVerificationPlan({version:1,requirements:input.requirements,risk:input.risk??"normal",knownImplementationComplete:input.knownImplementationComplete,staticReviewComplete:input.staticReviewComplete,checks:input.checks.map(c=>({checkId:c.checkId,title:c.title,kind:"automated",requirementIds:c.requirementIds,mandatory:c.mandatory,paths:c.paths,actionRef:actionRef(c.command,c.timeoutMs??120000,c.paths)}))});
    const saved=store.checkpoint({...args,expectedRevision:input.expectedRevision,facts:{...current.session.facts,verificationPlan:normalized}});
    return {acknowledged:true,revision:saved.revision,plan:normalized,eligibleForExecution:planView(normalized).eligibleForExecution,automaticExecution:false,authority:"declared-plan",limitations:[viewLimit]};
  }
  async function sourceFor(call,workspaceId,verifiedRoot){
    const task=taskRuntime.read(scope(call)),binding=task.workspace;
    check(binding?.workspaceKind==="git"&&binding.state==="ready"&&binding.workspaceId===workspaceId&&typeof verifiedRoot==="string"&&path.relative(verifiedRoot,binding.rootRef)==="","full_workspace_conflict");
    check(path.relative(verifiedRoot,await fs.realpath(binding.rootRef))==="","full_workspace_changed");
    return createGitFileSource({root:verifiedRoot,checkTarget:async target=>inside(verifiedRoot,target),gitTimeoutMs:3000});
  }
  async function observe(call,workspaceId,verifiedRoot,paths,signal){
    const source=await sourceFor(call,workspaceId,verifiedRoot);
    const inputs=[];
    for(const key of paths){
      check(!signal?.aborted,"full_cancelled_before_start");
      const result=await source.read(key);
      if(result.state==="ready")inputs.push({key,fingerprint:result.entry.fingerprint});
    }
    return inputs;
  }
  async function prepare(call,{workspaceId,verifiedRoot,environment,jobId,attemptId,ownerEpoch,signal}){
    const stored=taskRuntime.read(scope(call)).session.facts.verificationPlan;
    check(stored&&environmentOkay(environment)&&intelligence,"full_verification_provider_required");
    const p=planView(stored),c=stored.checks.find(c=>c.checkId===call.input.verificationCheckId);
    check(p.eligibleForExecution&&c&&p.checks.some(x=>x.checkId===c.checkId),"full_verification_batch_not_ready");
    check(c.actionRef===actionRef(call.input.command,call.input.timeoutMs,c.paths),"full_verification_action_mismatch");
    // Refresh explicitly at check launch under the existing exclusive Core
    // lease, then re-read declared bytes (never trust a cached stat alone).
    const captured=await intelligence.run({operation:"full.intelligence.refresh",input:{taskSessionId:call.input.taskSessionId},principal:call.principal},{workspaceId,verifiedRoot,signal,verificationPaths:c.paths});
    const inputs=await observe(call,workspaceId,verifiedRoot,c.paths,signal);
    check(sameInputs(captured.inputs,inputs),"full_verification_inputs_changed");
    const value={check:c,planFingerprint:digest(stored),revision:captured.revision,inputs,environment,observationState:"before-observed",preparedAt:new Date().toISOString()};
    assertJobEvidenceBudget({check:c,metadata:metadataFor(value),jobId,attemptId,ownerEpoch});
    return value;
  }
  async function finish(call,{job,verifiedRoot,signal}){
    const v=job.verification;
    if(!v)return undefined;
    let state="unknown";
    try{
      if(verifiedRoot){
        const after=await observe(call,v.revision.workspaceId,verifiedRoot,v.check.paths,signal);
        state=after.length!==v.inputs.length?"unknown":sameInputs(v.inputs,after)?"stable":"changed";
      }
    }catch{}
    return {observationState:state,observedAt:new Date().toISOString()};
  }
  async function record(call){
    const args=scope(call),job=store.lookupOwnedJob({...args,jobId:call.input.jobId}),v=job?.verification;
    check(v&&job.requestFingerprint&&["exited","cancelled"].includes(job.state)&&["stable","changed","unknown"].includes(v.observationState)&&typeof v.observedAt==="string","full_verification_job_unobserved");
    const current=taskRuntime.read(args),evidenceId="evidence-"+job.jobId;
    const existing=current.session.facts.evidence.find(e=>e.evidenceId===evidenceId);
    if(existing)return {acknowledged:true,disposition:"retry",revision:current.session.revision,evidence:existing};
    check(current.session.revision===call.input.expectedRevision,"full_revision_conflict");
    const saved=await evidenceService.recordJob({...args,expectedRevision:call.input.expectedRevision,check:v.check,jobId:job.jobId,attemptId:job.attemptId,ownerEpoch:job.ownerEpoch,revision:v.revision,metadata:metadataFor(v),evidenceId,inputsStable:v.observationState==="stable",observedAt:v.observedAt});
    return {acknowledged:true,disposition:"recorded",revision:saved.revision,evidence:saved.session.facts.evidence.find(e=>e.evidenceId===evidenceId)};
  }
  async function assess(call,{workspaceId,verifiedRoot,environment,signal}){
    const args=scope(call),task=taskRuntime.read(args),p=task.session.facts.verificationPlan;
    check(p&&environmentOkay(environment),"full_verification_plan_required");
    const revision=store.readWorkspaceRevision({...args,workspaceId});
    check(revision,"full_index_refresh_required");
    const currentInputs=await observe(call,workspaceId,verifiedRoot,[...new Set(p.checks.flatMap(c=>c.paths))],signal);
    const latest=taskRuntime.read(args);
    check(latest.session.revision===task.session.revision,"full_revision_conflict");
    const result=assessVerification({plan:planView(p),evidence:latest.session.facts.evidence,currentRevision:revision,currentInputs,environment,jobObservations:store.verificationJobs(args)});
    // Preserve newest evidence and all check/requirement statuses; no unbounded
    // copy of prior evidence histories in a control response.
    const checks=result.checks.map(c=>({...c,evidenceCount:c.evidence.length,evidence:c.evidence.slice(0,1)}));
    return {...result,checks,revision,sessionRevision:latest.session.revision,observedInputCount:currentInputs.length,revisionBasis:"published-index-with-live-declared-input-reads",limitations:[...result.limitations,viewLimit]};
  }
  return Object.freeze({plan,prepare,finish,record,assess});
}
