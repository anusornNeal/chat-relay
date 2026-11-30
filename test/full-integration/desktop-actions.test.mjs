import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {randomUUID} from "node:crypto";
import {setImmediate as nextTurn} from "node:timers/promises";
import {CapabilityScheduler} from "../../agent/capability-scheduler.mjs";
import {GitWorktreeManager} from "../../agent/git-worktree-manager.mjs";
import {startRemoteFull} from "../../agent/full-session-dispatch.mjs";
import {startSupervisedFull} from "../../agent/full-runtime-supervisor.mjs";
import {createRemoteDesktopActions} from "../../agent/full-desktop-actions.mjs";
import {FullContractError} from "../../packages/full-contracts/index.mjs";
import {createAuthorizedFullInvocation,parseRemoteFullRequest,parseAuthorizedFullInvocation,DESKTOP_BROKER_OPERATION} from "../../packages/full-contracts/remote-session.mjs";

const principal={accountId:"desktop-owner",agentId:"desktop-fixture"};
const deferred=()=>{let resolve;const promise=new Promise(r=>{resolve=r;});return {promise,resolve};};
async function bounded(promise,ms=10000){let timer;try{return await Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error("fixture_deadline")),ms);})]);}finally{clearTimeout(timer);}}
async function fixture(t,{supervised=false,gate=false,result={ok:true}}={}){
  const root=await fs.mkdtemp(path.join(os.tmpdir(),"full-desktop-action-"));
  const scheduler=new CapabilityScheduler({full:true}),started=deferred(),release=deferred(),recovering=deferred(),recovered=deferred();
  let effects=0,runtime;
  const desktop={getConfig:()=>({enabled:true,supported:true,platform:"controlled-fixture"}),
    listWindows:async()=>({ok:true,windows:[]}),
    step:async()=>{effects++;started.resolve();if(gate)await release.promise;return {...result,timing:{requestedActions:1,executedActions:1,totalMs:1}};}};
  const artifact={artifactId:"a".repeat(64),executablePath:fileURLToPath(new URL("../../packages/full-runtime/src/host/bootstrap.mjs",import.meta.url)),
    capabilities:["full.host","full.sessions","full.workspace.readonly","full.desktop"]};
  const options={agentId:principal.agentId,bootstrap:{headless:true,artifact,sessionDirectory:path.join(root,"state"),coreRunnerId:randomUUID()},
    workspaceBroker:{git:new GitWorktreeManager([root]),roots:()=>[root],scheduler,desktop},
    onState:state=>{if(state.state==="recovering")recovering.resolve();if(state.state==="available")recovered.resolve();}};
  runtime=await(supervised?startSupervisedFull(options):startRemoteFull(options));
  const request=(operation,input,who=principal)=>createAuthorizedFullInvocation({operation,input},who);
  const call=async(operation,input,who=principal)=>{const response=await runtime.dispatch(request(operation,input,who));assert.equal(response.ok,true,JSON.stringify(response));return response.result;};
  const {session}=await call("full.session.ensure",{intent:"create",idempotencyKey:"desktop"});
  const taskSessionId=session.taskSessionId;
  await call("full.workspace.ensure",{taskSessionId,kind:"desktop"});
  t.after(async()=>{release.resolve();await runtime?.dispose();await fs.rm(root,{recursive:true,force:true,maxRetries:3,retryDelay:100});});
  return {root,scheduler,desktop,artifact,options,get runtime(){return runtime;},request,call,taskSessionId,started,release,recovering,recovered,get effects(){return effects;},
    async restart(){await runtime.dispose();runtime=await startRemoteFull(options);return runtime;}};
}

test("desktop contracts require actual desktop grants and bound typed actions before dispatch",()=>{
  const input={taskSessionId:"task",idempotencyKey:"one",actions:[{type:"wait",ms:10}]};
  assert.deepEqual(parseRemoteFullRequest({operation:"full.desktop.windows",input:{taskSessionId:"task"}}).requiredScopes,["read","desktop_read"]);
  assert.deepEqual(parseRemoteFullRequest({operation:"full.desktop.step",input}).requiredScopes,["read","write","desktop_control"]);
  const invocation=createAuthorizedFullInvocation({operation:"full.desktop.step",input},principal);
  assert.throws(()=>parseAuthorizedFullInvocation({...invocation,principal:{...invocation.principal,scopes:["read","write"]}},principal.agentId),/unauthorized/);
  for(const patch of [{captureAfter:true},{actions:[{type:"wait",ms:2000},{type:"wait",ms:1}]},{actions:[{type:"accessibility",operation:"click",ref:"@fake:e1"}]},{actions:[{type:"key",key:"Enter",command:"forged"}]}])
    assert.throws(()=>parseRemoteFullRequest({operation:"full.desktop.step",input:{...input,...patch}}),/full_invalid/);
});

test("desktop controlled adapter: intent precedes effects, duplicate does not replay, scopes and conflicting Core claims remain enforced",async t=>{
  const f=await fixture(t,{gate:true}),input={taskSessionId:f.taskSessionId,idempotencyKey:"typed-one",actions:[{type:"text",text:"fixture-not-persisted"}]};
  const effect=f.runtime.dispatch(f.request("full.desktop.step",input));await bounded(f.started.promise);
  try{
    const snapshot=await f.call("full.session.snapshot",{taskSessionId:f.taskSessionId});
    assert.equal(snapshot.claimSummary.unresolved,3);assert.ok(!JSON.stringify(snapshot).includes("fixture-not-persisted"));
    assert.equal(f.runtime.blocksLegacyEffects(),true);
    const duplicate=await f.call("full.desktop.step",input);assert.equal(duplicate.deliveryState,"running");assert.equal(duplicate.replayed,false);
    assert.equal((await f.runtime.dispatch(f.request("full.desktop.step",input,{...principal,accountId:"foreign"}))).ok,false);
    assert.equal((await f.runtime.dispatch(f.request("full.desktop.windows",{taskSessionId:f.taskSessionId},{...principal,accountId:"foreign"}))).ok,false);
    const different=await f.runtime.dispatch(f.request("full.desktop.step",{...input,actions:[{type:"wait",ms:0}]}));assert.equal(different.error,"full_idempotency_conflict");
    let read=false;
    const queued=f.scheduler.runFull("fs.read",()=>{read=true;},{owner:{...principal,taskSessionId:"other-task"},ownerEpoch:f.runtime.host.ownerEpoch,
      attemptId:randomUUID(),claims:[{key:"effects:agent",mode:"read"}],dependenciesReady:true});
    await nextTurn();assert.equal(read,false);assert.ok(f.scheduler.snapshot().fullResources.pending>0);
    f.release.resolve();const response=await bounded(effect);assert.equal(response.ok,true);assert.equal(response.result.deliveryState,"completed");await queued;
    assert.equal(f.effects,1);assert.equal(f.runtime.blocksLegacyEffects(),false);
    assert.equal((await f.call("full.session.snapshot",{taskSessionId:f.taskSessionId})).claimSummary.unresolved,0);
    assert.equal((await f.call("full.desktop.step",input)).deliveryState,"settled");assert.equal(f.effects,1);
  }finally{f.release.resolve();await effect;}
});

test("desktop controlled adapter timeout keeps durable uncertainty and blocks replay across a Full restart",async t=>{
  const f=await fixture(t,{result:{ok:false,error:"input_timeout"}}),input={taskSessionId:f.taskSessionId,idempotencyKey:"uncertain",actions:[{type:"wait",ms:0}]};
  const response=await f.runtime.dispatch(f.request("full.desktop.step",input));
  assert.equal(response.error,"full_desktop_outcome_unknown");
  assert.equal(f.runtime.blocksLegacyEffects(),true);assert.equal(f.scheduler.fullAdmission.recoveryBlocked,true);
  assert.equal((await f.call("full.desktop.step",input)).deliveryState,"unknown");assert.equal(f.effects,1);
  assert.equal((await f.runtime.dispose()).forced,true);
  const next=await f.restart();
  const snapshot=await next.dispatch(f.request("full.session.snapshot",{taskSessionId:f.taskSessionId}));
  assert.equal(snapshot.ok,true);assert.equal(snapshot.result.claimSummary.unresolved,3);
  assert.ok(snapshot.result.claims.every(claim=>claim.state==="quarantined"));
  const retried=await next.dispatch(f.request("full.desktop.step",input));
  assert.equal(retried.ok,true);assert.equal(retried.result.deliveryState,"unknown");assert.equal(f.effects,1);
  assert.equal(next.blocksLegacyEffects(),true);
});

test("desktop same-Core completion after actual Full-host crash releases only after successor durable ACK",async t=>{
  const f=await fixture(t,{supervised:true,gate:true}),input={taskSessionId:f.taskSessionId,idempotencyKey:"crash",actions:[{type:"wait",ms:0}]};
  const response=f.runtime.dispatch(f.request("full.desktop.step",input));await bounded(f.started.promise);
  const epoch=f.runtime.host.ownerEpoch;
  process.kill(f.runtime.host.processId);
  await bounded(f.recovering.promise);
  assert.equal(f.runtime.available,false);assert.equal(f.scheduler.snapshot().fullResources.active,1);
  f.release.resolve();
  const interrupted=await bounded(response);
  assert.equal(interrupted.error,"full_desktop_receipt_pending");
  await bounded(f.recovered.promise,15000);
  assert.notEqual(f.runtime.host.ownerEpoch,epoch);assert.equal(f.effects,1);
  assert.equal(f.scheduler.snapshot().fullResources.active,0);assert.equal(f.scheduler.fullAdmission.recoveryBlocked,false);
  assert.equal((await f.call("full.session.snapshot",{taskSessionId:f.taskSessionId})).claimSummary.unresolved,0);
  assert.equal((await f.call("full.desktop.step",input)).deliveryState,"settled");assert.equal(f.effects,1);
});

test("desktop reserve ACK loss preserves a proven non-start and never replays the accepted intent",async t=>{
  const f=await fixture(t);let lost=false;
  const proxy={
    get operations(){return f.runtime.host.operations;},
    get ownerEpoch(){return f.runtime.host.ownerEpoch;},
    async request(operation,payload,options){
      const result=await f.runtime.host.request(operation,payload,options);
      if(operation===DESKTOP_BROKER_OPERATION&&payload.kind==="reserve"&&!lost){lost=true;throw new FullContractError("full_outcome_unknown");}
      return result;
    }
  };
  const broker=await createRemoteDesktopActions({host:proxy,artifact:f.artifact,scheduler:f.scheduler,desktop:f.desktop});
  const invocation=f.request("full.desktop.step",{taskSessionId:f.taskSessionId,idempotencyKey:"lost-ack",actions:[{type:"wait",ms:0}]});
  const parsed=parseAuthorizedFullInvocation(invocation,principal.agentId);
  await assert.rejects(broker.dispatch(invocation,parsed),{code:"full_outcome_unknown"});assert.equal(f.effects,0);
  assert.equal(f.scheduler.fullAdmission.recoveryBlocked,true);
  const retried=await broker.dispatch(invocation,parsed);
  assert.equal(retried.deliveryState,"not-dispatched");assert.equal(retried.replayed,false);assert.equal(f.effects,0);
  assert.equal(f.scheduler.snapshot().fullResources.active,0);
  assert.equal((await f.call("full.session.snapshot",{taskSessionId:f.taskSessionId})).claimSummary.unresolved,0);
  broker.close();
});

test("desktop settled receipts persist after later actions reuse resource claims and after host restart",async t=>{
  const f=await fixture(t),input={taskSessionId:f.taskSessionId,idempotencyKey:"first",actions:[{type:"wait",ms:0}]};
  assert.equal((await f.call("full.desktop.step",input)).deliveryState,"completed");
  assert.equal((await f.call("full.desktop.step",{...input,idempotencyKey:"second"})).deliveryState,"completed");
  assert.equal(f.effects,2);
  assert.equal((await f.call("full.desktop.step",input)).deliveryState,"settled");
  await f.restart();
  assert.equal((await f.call("full.desktop.step",input)).deliveryState,"settled");assert.equal(f.effects,2);
});

test("Core receipt release rejects wrong epoch/attempt and retained native leases",async()=>{
  const scheduler=new CapabilityScheduler({full:true});
  const request={owner:{...principal,taskSessionId:"receipt"},ownerEpoch:"epoch",attemptId:"attempt",claims:[{key:"desktop:agent",mode:"exclusive"}],dependenciesReady:true};
  const lease=await scheduler.runFull("fs.read",async(_,lease)=>{lease.quarantine();return lease;},request);
  for(const proof of [{commitConfirmed:false,ownerEpoch:"epoch",attemptId:"attempt"},{commitConfirmed:true,ownerEpoch:"other",attemptId:"attempt"},{commitConfirmed:true,ownerEpoch:"epoch",attemptId:"other"}])
    assert.throws(()=>lease.confirmRequestSettled(proof),/reconciliation/);
  assert.equal(lease.confirmRequestSettled({commitConfirmed:true,ownerEpoch:"epoch",attemptId:"attempt"}),true);
  const retained=await scheduler.runFull("fs.read",async(_,lease)=>{lease.retain("native");lease.quarantine();return lease;},{...request,attemptId:"native-attempt"});
  assert.throws(()=>retained.confirmRequestSettled({commitConfirmed:true,ownerEpoch:"epoch",attemptId:"native-attempt"}),/reconciliation/);
});
