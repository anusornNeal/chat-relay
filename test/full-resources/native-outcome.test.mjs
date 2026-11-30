import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {createHash} from "node:crypto";
import {newJob,applyJobEvent,jobIsSettled,jobSucceeded} from "../../packages/full-contracts/index.mjs";
import {validNativeRecovery} from "../../packages/full-contracts/native-job.mjs";
import {parseRemoteFullRequest} from "../../packages/full-contracts/remote-session.mjs";
import {openSessionStore} from "../../packages/full-runtime/src/session/store.mjs";
import {createTaskRuntime} from "../../packages/full-runtime/src/tasks/runtime.mjs";
import {planVerification,assessVerification,createVerificationService} from "../../packages/full-runtime/src/verification/index.mjs";

const principal={accountId:"owner",agentId:"native-agent",scopes:["read","write","terminal"]};
const epoch="native-owner",recovery={protocol:"linux-pidns-guard-v1",token:"a".repeat(64)};
const event=(sequence,state,fields={})=>({jobId:"job",attemptId:"attempt",ownerEpoch:epoch,sequence,state,...fields});
async function fixture(t){
  const directory=await fs.mkdtemp(path.join(os.tmpdir(),"relay-native-outcome-"));
  let generation=0,store=openSessionStore({directory,ownerEpoch:epoch});
  t.after(async()=>{store.close();await fs.rm(directory,{recursive:true,force:true});});
  const session=store.ensure({principal,intent:"create",idempotencyKey:"create"}).session;
  const taskSessionId=session.taskSessionId,workspaceId="workspace";
  store.setWorkspace({principal,taskSessionId,expectedRevision:session.revision,binding:{taskSessionId,workspaceId,mode:"isolated",workspaceKind:"git",state:"ready"}});
  const scope={principal,taskSessionId};
  const reserve=(fields={})=>store.reserveOwnedJob({...scope,workspaceId,jobId:"job",attemptId:"attempt",requestFingerprint:"f".repeat(64),recovery,
    claims:["r:one","r:two"].map(resourceId=>({resourceId,taskSessionId,attemptId:"attempt",ownerEpoch:epoch,mode:"exclusive",state:"reserved"})),...fields});
  return {scope,reserve,get store(){return store;},restart(){store.close();store=openSessionStore({directory,ownerEpoch:"successor-"+(++generation)});return store;}};
}

test("native stopped-unknown is immutable and never success; public inputs cannot forge stop proof",()=>{
  const accepted=newJob({jobId:"job",attemptId:"attempt",ownerEpoch:epoch});
  const unknown=applyJobEvent(accepted,event(1,"outcome-unknown"));
  assert.equal(jobIsSettled(unknown),false);
  assert.equal(applyJobEvent(unknown,event(2,"outcome-unknown")),unknown);
  assert.equal(applyJobEvent(unknown,{...event(2,"outcome-unknown",{stopConfirmed:true}),attemptId:"foreign"}),unknown);
  const stopped=applyJobEvent(unknown,event(2,"outcome-unknown",{stopConfirmed:true}));
  assert.equal(jobIsSettled(stopped),true);assert.equal(jobSucceeded(stopped),false);
  assert.equal(stopped.exitCode,undefined);assert.equal(stopped.stopReason,undefined);
  assert.equal(applyJobEvent(stopped,event(3,"exited",{exitCode:0})),stopped);
  for(const operation of ["full.job.status","full.job.cancel","full.job.reconcile"]){
    for(const extra of [{stopConfirmed:true},{treeStopped:true},{proof:{treeStopped:true}},{event:event(2,"outcome-unknown",{stopConfirmed:true})},{recovery}]){
      assert.throws(()=>parseRemoteFullRequest({operation,input:{taskSessionId:"task",jobId:"job",...extra}}));
    }
  }
  assert.equal(validNativeRecovery(Object.assign(Object.create(recovery),{extra:1,other:2})),false);
  assert.equal(validNativeRecovery(recovery),true);
  assert.equal(validNativeRecovery({protocol:"windows-job-guard-v1",token:"b".repeat(64)}),true);
  for(const value of [{...recovery,pid:1},{...recovery,token:"x".repeat(64)},{...recovery,protocol:"linux-killpg"},null,[]]){
    assert.equal(validNativeRecovery(value),false);
  }
});

test("actual journal keeps unknown claims fenced until private stop confirmation, including restart and lost ACK",async t=>{
  const f=await fixture(t),s=f.store;f.reserve();
  const target={...f.scope,jobId:"job"};
  const uncertain=s.finishOwnedJob({...target,event:event(1,"outcome-unknown")});
  assert.equal(uncertain.released,false);assert.equal(s.unresolvedResources().unresolved,2);
  assert.ok(s.listClaims(f.scope).items.every(c=>c.state==="quarantined"));
  assert.throws(()=>s.recordJobEvent({...target,event:event(2,"outcome-unknown",{stopConfirmed:true})}),/full_invalid_job_event/);
  assert.throws(()=>s.finishOwnedJob({...target,principal:{...principal,accountId:"foreign"},event:event(2,"outcome-unknown",{stopConfirmed:true})}),/full_unauthorized/);
  const proof=event(2,"outcome-unknown",{stopConfirmed:true}),done=s.finishOwnedJob({...target,event:proof});
  assert.equal(done.released,true);assert.equal(done.job.state,"outcome-unknown");assert.equal(done.job.stopConfirmed,true);
  assert.equal(done.job.exitCode,undefined);assert.equal(s.unresolvedResources().unresolved,0);
  assert.ok(s.listClaims(f.scope).items.every(c=>c.state==="released"));
  assert.equal(s.finishOwnedJob({...target,event:{...proof,sequence:3}}).released,true);
  assert.throws(()=>s.finishOwnedJob({...target,event:event(3,"exited",{exitCode:0})}),/full_job_outcome_conflict/);
  assert.deepEqual(s.listRecoverableJobs().items,[]);
  const snapshot=s.snapshot({...f.scope,consumerId:"reader"});
  assert.equal(snapshot.jobSummary.unresolved,1,"outcome uncertainty stays visible");
  assert.equal(snapshot.claimSummary.unresolved,0,"it is not a live-writer gate");
  const restarted=f.restart();
  assert.equal(restarted.lookupOwnedJob(target).stopConfirmed,true);
  assert.equal(restarted.unresolvedResources().unresolved,0);
  assert.deepEqual(restarted.listRecoverableJobs().items,[]);
  assert.equal(restarted.reserveOwnedJob({...f.scope,workspaceId:"workspace",jobId:"explicit-next",attemptId:"next",
    requestFingerprint:"e".repeat(64),claims:[{resourceId:"r:one",taskSessionId:f.scope.taskSessionId,attemptId:"next",ownerEpoch:restarted.ownerEpoch,mode:"exclusive",state:"reserved"}]}).disposition,"accepted");
});

test("recovery atomically releases an old Linux attempt with unknown outcome; absent proof and Windows mismatch stay fenced",async t=>{
  const f=await fixture(t);f.reserve();
  let s=f.restart(),record=s.listRecoverableJobs().items[0];
  assert.equal(record.recovery.protocol,recovery.protocol);
  assert.equal(s.unresolvedResources().unresolved,2);
  assert.equal(s.lookupOwnedJob({...f.scope,jobId:"job"}).stopConfirmed,undefined);
  const args={taskSessionId:f.scope.taskSessionId,jobId:"job",attemptId:"attempt",previousOwnerEpoch:epoch,proof:{...recovery,treeStopped:true,reason:"outcome-unknown"}};
  for(const proof of [{...args.proof,treeStopped:false},{...args.proof,token:"b".repeat(64)},{...args.proof,exitCode:0}]){
    assert.throws(()=>s.recoverOwnedJob({...args,proof}),/full_job_reconciliation_required/);
    assert.equal(s.unresolvedResources().unresolved,2);
  }
  assert.throws(()=>s.recoverOwnedJob({...args,previousOwnerEpoch:"wrong"}),/full_job_owner_mismatch/);
  const done=s.recoverOwnedJob(args);
  assert.equal(done.job.state,"outcome-unknown");assert.equal(done.job.stopConfirmed,true);
  assert.equal(done.job.exitCode,undefined);assert.equal(done.job.stopReason,undefined);assert.ok(done.job.recoveredAt);
  assert.equal(done.released,true);assert.equal(s.unresolvedResources().unresolved,0);
  assert.equal(s.recoverOwnedJob(args).released,true);
  assert.deepEqual(s.listRecoverableJobs().items,[]);
  s=f.restart();assert.equal(s.lookupOwnedJob({...f.scope,jobId:"job"}).stopConfirmed,true);
  const win={protocol:"windows-job-guard-v1",token:"c".repeat(64)};
  s.reserveOwnedJob({...f.scope,workspaceId:"workspace",jobId:"windows-old",attemptId:"windows-attempt",requestFingerprint:"d".repeat(64),recovery:win,
    claims:[{resourceId:"r:windows",taskSessionId:f.scope.taskSessionId,attemptId:"windows-attempt",ownerEpoch:s.ownerEpoch,mode:"exclusive",state:"reserved"}]});
  assert.throws(()=>s.recoverOwnedJob({taskSessionId:f.scope.taskSessionId,jobId:"windows-old",attemptId:"windows-attempt",previousOwnerEpoch:s.ownerEpoch,proof:{...win,treeStopped:true,reason:"outcome-unknown"}}),/full_job_reconciliation_required/);
  assert.equal(s.unresolvedResources().unresolved,1);
});

test("actual verification and task adapters retain unknown result after native containment settles",async t=>{
  const f=await fixture(t),s=f.store;
  let cancels=0;
  const runtime=createTaskRuntime({store:s,cancelJob:async()=>{cancels++;}});
  const service=createVerificationService({store:s,taskRuntime:runtime});
  const revision={workspaceId:"workspace",generation:1,fingerprint:"sha256:"+"a".repeat(64),coverage:"complete"};
  const input={key:"src/input.js",fingerprint:"sha256:"+"b".repeat(64)};
  const check={checkId:"native-check",kind:"automated",title:"Native check",requirementIds:["r1"],mandatory:true,actionRef:"sha256:"+"c".repeat(64),paths:["src/input.js"]};
  const declared={version:1,requirements:[{requirementId:"r1",title:"Native result"}],checks:[check],risk:"normal",knownImplementationComplete:true,staticReviewComplete:true};
  let view=runtime.read(f.scope);
  s.checkpoint({...f.scope,expectedRevision:view.session.revision,facts:{...view.session.facts,verificationPlan:declared}});
  view=runtime.read(f.scope);
  s.publishWorkspaceRevision({...f.scope,workspaceId:"workspace",expectedGeneration:0,revision});
  f.reserve({verification:{check,planFingerprint:createHash("sha256").update(JSON.stringify(view.session.facts.verificationPlan)).digest("hex"),revision,environment:"node24-native-test",preparedAt:new Date().toISOString(),observationState:"before-observed"}});
  const stopped=s.finishOwnedJob({...f.scope,jobId:"job",event:event(1,"outcome-unknown",{stopConfirmed:true}),verificationOutcome:{observationState:"stable",observedAt:new Date().toISOString()}});
  assert.equal(stopped.job.verification.observationState,"unknown","stop proof cannot manufacture input stability");
  await service.recordJob({...f.scope,expectedRevision:runtime.read(f.scope).session.revision,revision,check,jobId:"job",attemptId:"attempt",ownerEpoch:epoch,
    metadata:{method:"automated",source:"trusted:native-outcome-test",action:"actual persisted job",environment:"node24-native-test",actualResult:"unknown command result",inputs:[input],requirementIds:["r1"]}});
  const evidence=runtime.read(f.scope).session.facts.evidence;
  assert.equal(evidence[0].outcome,"unknown");
  const plan=planVerification({requirements:[{requirementId:"r1",title:"Native result"}],mandatoryChecks:[check]});
  const assessed=assessVerification({plan,evidence,currentRevision:revision,currentInputs:[input],environment:"node24-native-test"});
  assert.equal(assessed.checks[0].status,"unknown");assert.equal(assessed.qaStatus,"not-passed");
  runtime.setPlan({...f.scope,expectedRevision:runtime.read(f.scope).session.revision,steps:[{stepId:"native-step",title:"Native result"}],reason:"Observe the stopped unknown job"});
  runtime.bindJob({...f.scope,expectedRevision:runtime.read(f.scope).session.revision,stepId:"native-step",jobId:"job",attemptId:"attempt"});
  const cancellation=await runtime.requestCancellation({...f.scope,stepId:"native-step"});
  assert.equal(cancellation.requested,false);assert.equal(cancels,0);
  assert.equal(runtime.read(f.scope).taskRuntime.steps[0].state,"unknown");
  assert.throws(()=>runtime.reportStatus({...f.scope,expectedRevision:runtime.read(f.scope).session.revision,status:"completed"}),/full_task_steps_unresolved/);
});
