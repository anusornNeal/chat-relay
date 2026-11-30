import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {openSessionStore} from "../../packages/full-runtime/src/session/store.mjs";
const principal={accountId:"owner",agentId:"agent",scopes:["read","write","terminal"]};
const other={accountId:"other",agentId:"agent",scopes:["read","write","terminal"]};
const epoch="owner-epoch";
function setup(store,p,key){
  const session=store.ensure({principal:p,intent:"create",idempotencyKey:key}).session;
  const taskSessionId=session.taskSessionId,workspaceId="workspace-"+key;
  store.setWorkspace({principal:p,taskSessionId,expectedRevision:session.revision,binding:{taskSessionId,workspaceId,mode:"isolated",workspaceKind:"git",state:"ready"}});
  return {taskSessionId,workspaceId};
}
const claim=(taskSessionId,attemptId,resourceId)=>({resourceId,taskSessionId,attemptId,ownerEpoch:epoch,mode:"exclusive",state:"reserved"});
const intent=(binding,attemptId,jobId,claims)=>({principal,...binding,attemptId,jobId,requestFingerprint:"a".repeat(64),claims});
const event=(attemptId,jobId,sequence,state,fields={})=>({attemptId,jobId,ownerEpoch:epoch,sequence,state,...fields});
async function fixture(t){
  const directory=await fs.mkdtemp(path.join(os.tmpdir(),"relay-owned-journal-"));
  let store=openSessionStore({directory,ownerEpoch:epoch});
  t.after(async()=>{store.close();await fs.rm(directory,{recursive:true,force:true});});
  return {get store(){return store;},restart(){store.close();store=openSessionStore({directory,ownerEpoch:"next-epoch"});return store;}};
}
test("owned job reservation is atomic; failed claim conflict leaves neither job nor partial claim",async t=>{
  const f=await fixture(t),s=f.store;
  const a=setup(s,principal,"a"),b=setup(s,other,"b");
  s.setClaim({principal:other,taskSessionId:b.taskSessionId,claim:claim(b.taskSessionId,"foreign","r:shared")});
  const request=intent(a,"attempt-one","job-one",[claim(a.taskSessionId,"attempt-one","r:unique"),claim(a.taskSessionId,"attempt-one","r:shared")]);
  assert.throws(()=>s.reserveOwnedJob(request),/full_claim_conflict/);
  assert.equal(s.lookupOwnedJob({principal,taskSessionId:a.taskSessionId,jobId:"job-one"}),null);
  assert.deepEqual(s.listClaims({principal,taskSessionId:a.taskSessionId}).items,[]);
  assert.equal(s.unresolvedResources().unresolved,1);
});
test("durable job finalization releases all claims atomically and only once, including a lost finish ACK",async t=>{
  const f=await fixture(t),s=f.store,a=setup(s,principal,"a");
  const args=intent(a,"attempt","job",[claim(a.taskSessionId,"attempt","r:one"),claim(a.taskSessionId,"attempt","r:two")]);
  const saved=s.reserveOwnedJob(args);assert.equal(saved.disposition,"accepted");assert.equal(saved.job.state,"accepted");
  assert.equal(s.reserveOwnedJob(args).disposition,"retry");
  assert.throws(()=>s.reserveOwnedJob({...args,requestFingerprint:"b".repeat(64)}),/full_idempotency_conflict/);
  const target={principal,taskSessionId:a.taskSessionId,jobId:"job"};
  assert.throws(()=>s.finishOwnedJob({...target,event:event("attempt","job",1,"cancelled",{stopConfirmed:false,stopReason:"cancelled"})}));
  assert.equal(s.unresolvedResources().unresolved,2);
  const terminal=event("attempt","job",1,"exited",{exitCode:19});
  const final=s.finishOwnedJob({...target,event:terminal});assert.equal(final.released,true);assert.equal(final.job.exitCode,19);
  assert.equal(s.unresolvedResources().unresolved,0);
  assert.equal(s.finishOwnedJob({...target,event:{...terminal,sequence:2}}).released,true);
  assert.throws(()=>s.finishOwnedJob({...target,event:{...terminal,exitCode:0}}),/full_job_outcome_conflict/);
  assert.throws(()=>s.lookupOwnedJob({...target,principal:other}),/full_unauthorized/);
  const restored=f.restart();
  assert.equal(restored.lookupOwnedJob(target).exitCode,19);assert.equal(restored.unresolvedResources().unresolved,0);
});
test("unknown launch and restart never release durable resource claims",async t=>{
  const f=await fixture(t),s=f.store,a=setup(s,principal,"a");
  s.reserveOwnedJob(intent(a,"attempt","job",[claim(a.taskSessionId,"attempt","r:one")]));
  const target={principal,taskSessionId:a.taskSessionId,jobId:"job"};
  s.recordJobEvent({...target,event:event("attempt","job",1,"running")});
  const restored=f.restart();
  assert.equal(restored.lookupOwnedJob(target).state,"outcome-unknown");
  assert.equal(restored.listClaims({principal,taskSessionId:a.taskSessionId}).items[0].state,"quarantined");
  assert.equal(restored.unresolvedResources().unresolved,1);
  assert.throws(()=>restored.finishOwnedJob({...target,event:event("attempt","job",2,"exited",{exitCode:0})}),/full_job_owner_mismatch/);
});

test("private guarded recovery matches exact attempt, epoch and token before atomic release",async t=>{
  const f=await fixture(t),s=f.store,a=setup(s,principal,"a");
  const recovery={protocol:"windows-job-guard-v1",token:"c".repeat(64)};
  s.reserveOwnedJob({...intent(a,"attempt","job",[claim(a.taskSessionId,"attempt","r:one")]),recovery});
  const restored=f.restart(),record=restored.listRecoverableJobs().items[0];
  assert.equal(record.taskSessionId,a.taskSessionId);assert.equal(record.ownerEpoch,epoch);
  const args={taskSessionId:a.taskSessionId,jobId:"job",attemptId:"attempt",previousOwnerEpoch:epoch,proof:{...recovery,treeStopped:true,reason:"cancelled",exitCode:0}};
  assert.throws(()=>restored.recoverOwnedJob({...args,proof:{...args.proof,token:"d".repeat(64)}}),/full_job_reconciliation_required/);
  assert.throws(()=>restored.recoverOwnedJob({...args,attemptId:"different"}),/full_job_owner_mismatch/);
  assert.throws(()=>restored.recoverOwnedJob({...args,previousOwnerEpoch:"different"}),/full_job_owner_mismatch/);
  assert.equal(restored.unresolvedResources().unresolved,1);
  const final=restored.recoverOwnedJob(args);
  assert.equal(final.released,true);assert.equal(final.job.state,"cancelled");assert.equal(final.job.stopReason,"cancelled");
  assert.equal(final.job.ownerEpoch,epoch);assert.ok(final.job.recoveredAt);
  assert.equal(restored.unresolvedResources().unresolved,0);
  assert.deepEqual(restored.listRecoverableJobs().items,[]);
  assert.equal(restored.recoverOwnedJob(args).released,true);
});
