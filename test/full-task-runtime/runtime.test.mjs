import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {openSessionStore} from "../../packages/full-runtime/src/session/store.mjs";
import {createTaskRuntime} from "../../packages/full-runtime/src/tasks/runtime.mjs";

function fixture(t){
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),"relay-task-runtime-"));
  const principal={accountId:"account",agentId:"agent",scopes:["read","write","terminal"]};
  let store=openSessionStore({directory,ownerEpoch:"epoch-1"}),calls=[];
  const taskSessionId=store.ensure({principal,intent:"create",idempotencyKey:"create",title:"Task"}).session.taskSessionId;
  const scope={principal,taskSessionId};
  const runtime=()=>createTaskRuntime({store,now:()=>"2026-11-30T00:00:00Z",cancelJob:async request=>{calls.push(request);}});
  const read=()=>runtime().read(scope);
  const args=()=>({...scope,expectedRevision:read().session.revision});
  const register=(jobId,attemptId="attempt-1")=>store.registerJob({...scope,jobId,attemptId,ownerEpoch:"producer"});
  const event=(jobId,sequence,state,extra={})=>runtime().applyJobEvent({...scope,jobId,event:{jobId,attemptId:"attempt-1",ownerEpoch:"producer",sequence,state,...extra}});
  t.after(()=>{store.close();fs.rmSync(directory,{recursive:true,force:true});});
  return {scope,runtime,read,args,register,event,calls,get store(){return store;},restart(){store.close();store=openSessionStore({directory,ownerEpoch:"epoch-2"});}};
}
test("generic task needs no plan; optional phases and revised plan preserve provenance",t=>{
  const f=fixture(t),r=f.runtime();
  assert.equal(f.read().taskRuntime.phase,null);
  r.checkpoint({...f.args(),facts:{summary:"Read-only research",requirements:["Find answer"]}});
  r.setPhase({...f.args(),phase:"execute"});
  r.setPlan({...f.args(),steps:[{stepId:"one",title:"Research"},{stepId:"two",title:"Optional"}],reason:"Add optional plan"});
  r.reportNarrative({...f.args(),stepId:"one",state:"completed",note:"Reported by agent"});
  r.setPlan({...f.args(),steps:[{stepId:"one",title:"Research"}],reason:"Drop unused step"});
  assert.equal(f.read().taskRuntime.planRevision,2);
  assert.equal(f.read().taskRuntime.steps[0].outcomeKind,"narrative");
  assert.equal(f.read().requirementCoverage.status,"not-assessed");
  assert.throws(()=>r.setPlan({...f.args(),steps:[],reason:"Discard history"}),{code:"full_task_step_has_history"});
  r.reportStatus({...f.args(),status:"completed"});
  assert.equal(f.read().session.status,"completed");assert.equal(f.read().qaStatus,"not-assessed");
});
test("launch ACK is not success; job journal controls projection, duplicate and late events",t=>{
  const f=fixture(t),r=f.runtime();
  r.setPlan({...f.args(),steps:[{stepId:"one",title:"Run job"},{stepId:"two",title:"Other job"}],reason:"Plan"});
  f.register("job-1");f.register("job-2");
  r.bindJob({...f.args(),stepId:"one",jobId:"job-1",attemptId:"attempt-1"});
  r.bindJob({...f.args(),stepId:"two",jobId:"job-2",attemptId:"attempt-1"});
  assert.equal(f.read().taskRuntime.steps[0].state,"pending");
  assert.throws(()=>r.reportNarrative({...f.args(),stepId:"one",state:"completed",note:"Claimed"}),{code:"full_authoritative_job_required"});
  f.event("job-1",1,"running");f.event("job-1",2,"exited",{exitCode:9});
  assert.equal(f.event("job-1",1,"running").applied,false);
  assert.equal(f.event("job-1",3,"exited",{exitCode:0}).applied,false);
  f.event("job-2",1,"running");f.restart();
  assert.deepEqual(f.read().taskRuntime.steps.map(s=>s.state),["failed","unknown"]);
  assert.deepEqual(f.read().session.facts.evidence,[]);
  assert.throws(()=>f.runtime().reportStatus({...f.args(),status:"completed"}),{code:"full_task_steps_unresolved"});
});
test("facts and explicit evidence survive handoff without declaring coverage",t=>{
  const f=fixture(t),r=f.runtime();
  r.setPlan({...f.args(),steps:[{stepId:"one",title:"Review"}],reason:"Plan"});
  r.checkpoint({...f.args(),facts:{requirements:["R1","R2"],blockers:["R2 not verified"],changedFiles:["src/file.mjs"]}});
  const evidence={evidenceId:"e-1",taskSessionId:f.scope.taskSessionId,checkId:"R1",revision:{workspaceId:"ws",generation:1,fingerprint:"sha256:"+"a".repeat(64),coverage:"complete"},kind:"manual",outcome:"pass",sourceRef:"fixture:observed",observedAt:"2026-11-30T00:00:00Z"};
  r.recordEvidence({...f.args(),stepId:"one",evidence});
  r.recordEvidence({...f.args(),stepId:"one",evidence});
  f.restart();
  const v=f.read();
  assert.deepEqual(v.taskRuntime.steps[0].evidenceIds,["e-1"]);
  assert.deepEqual(v.session.facts.evidence,[evidence]);
  assert.deepEqual(v.session.facts.blockers,["R2 not verified"]);
  assert.equal(v.requirementCoverage.status,"not-assessed");
  assert.throws(()=>f.runtime().checkpoint({...f.args(),expectedRevision:1,facts:{summary:"stale"}}),{code:"full_revision_conflict"});
});
test("cancellation request is not a stop or resource release",async t=>{
  const f=fixture(t),r=f.runtime();
  r.setPlan({...f.args(),steps:[{stepId:"one",title:"Job"},{stepId:"two",title:"Another"}],reason:"Plan"});
  for(const [stepId,jobId] of [["one","job-1"],["two","job-2"]]){
    f.register(jobId);
    r.bindJob({...f.args(),stepId,jobId,attemptId:"attempt-1"});
    f.event(jobId,1,"running");
  }
  f.store.setClaim({...f.scope,claim:{resourceId:"resource",taskSessionId:f.scope.taskSessionId,ownerEpoch:"producer",attemptId:"attempt-1",mode:"write",state:"reserved"}});
  const requested=await r.requestCancellation({...f.scope,stepId:"one"});
  assert.equal(requested.requested,true);assert.equal(f.calls.length,1);
  assert.equal(f.read().taskRuntime.steps[0].state,"running");
  f.event("job-1",2,"cancel-requested");f.event("job-2",2,"cancel-requested");
  assert.equal(f.event("job-1",3,"cancelled",{stopConfirmed:false}).applied,false);
  f.event("job-1",3,"cancelled",{stopConfirmed:true});
  assert.equal(f.read().taskRuntime.steps[0].state,"cancelled");
  assert.equal(f.read().taskRuntime.steps[1].state,"cancel-requested");
  assert.equal(f.read().claimSummary.unresolved,1);
  assert.throws(()=>r.reportStatus({...f.args(),status:"cancelled"}),{code:"full_jobs_unresolved"});
  f.event("job-2",3,"outcome-unknown");
  assert.equal(f.read().taskRuntime.steps[1].state,"unknown");
  f.event("job-2",4,"exited",{exitCode:0});
  assert.throws(()=>r.reportStatus({...f.args(),status:"cancelled"}),{code:"full_resources_unresolved"});
});
test("Flowly metadata is optional, scoped, and cannot overwrite newer observation",t=>{
  const f=fixture(t),r=f.runtime();
  r.checkpoint({...f.args(),facts:{requirements:["Local fact"]}});
  const reference={cardId:"REL-50",revision:"rev-2",availability:"current",observedAt:"2026-11-30T00:01:00Z"};
  r.setFlowlyReference({...f.args(),reference});
  r.setFlowlyReference({...f.args(),reference:{...reference,availability:"offline",observedAt:"2026-11-30T00:02:00Z"}});
  assert.throws(()=>r.setFlowlyReference({...f.args(),reference}),{code:"full_stale_flowly_reference"});
  assert.equal(f.read().taskRuntime.flowly.availability,"offline");
  assert.deepEqual(f.read().session.facts.requirements,["Local fact"]);
  assert.throws(()=>r.read({principal:{...f.scope.principal,accountId:"other"},taskSessionId:f.scope.taskSessionId}),{code:"full_unauthorized"});
});
