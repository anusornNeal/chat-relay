import {canonicalFixtureDirectory} from "../fixtures/canonical-directory.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {randomUUID} from "node:crypto";
import {CapabilityScheduler} from "../../agent/capability-scheduler.mjs";
import {FileManager} from "../../agent/file-manager.mjs";
import {GitWorktreeManager} from "../../agent/git-worktree-manager.mjs";
import {startRemoteFull} from "../../agent/full-session-dispatch.mjs";
import {createAuthorizedFullInvocation} from "../../packages/full-contracts/remote-session.mjs";

const agentId="session-lifecycle-fixture",owner={accountId:"lifecycle-owner",agentId};
const foreign={accountId:"foreign-owner",agentId};
const artifact={
  artifactId:"c".repeat(64),
  executablePath:fileURLToPath(new URL("../../packages/full-runtime/src/host/bootstrap.mjs",import.meta.url)),
  capabilities:["full.host","full.sessions","full.sessions.lifecycle","full.workspace.readonly",
    "full.workspace.edit","full.workspace.artifacts","full.intelligence","full.diagnostics"]
};
const deferred=()=>{let resolve;const promise=new Promise(r=>{resolve=r;});return {promise,resolve};};
async function bounded(promise,ms=10000){
  let timer;
  try{return await Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error("lifecycle_fixture_deadline")),ms);})]);}
  finally{clearTimeout(timer);}
}
function denied(response,error){assert.equal(response.ok,false,JSON.stringify(response));assert.equal(response.error,error);}
function deleted(response,taskSessionId){
  assert.deepEqual(response,{acknowledged:true,taskSessionId,deletion:"logical",workspaceFilesDeleted:false,forensicErasure:false});
}

async function fixture(t,{capabilities=artifact.capabilities}={}){
  const root=canonicalFixtureDirectory(await fs.mkdtemp(path.join(os.tmpdir(),"relay-session-lifecycle-live-")));
  const allowed=path.join(root,"allowed"),documents=path.join(allowed,"Documents");
  const runtimes=[],pending=new Set(),gates=[],leases=[];
  const scheduler=new CapabilityScheduler({full:true});
  let runtime,nextEditGate=null,edits=0;
  t.after(async()=>{
    const errors=[];let requestsSettled=false;
    for(const gate of gates)gate.release.resolve();
    try{await bounded(Promise.allSettled([...pending]),12000);requestsSettled=true;}catch(error){errors.push(error);}
    const stoppedEpochs=new Set();
    for(const instance of runtimes){
      try{
        const stopped=await bounded(instance.dispose(),20000);
        assert.equal(stopped.confirmed,true,"owned host shutdown must be confirmed");
        const proof=await bounded(instance.host.exited);
        assert.equal(proof.confirmed,true);
        stoppedEpochs.add(proof.ownerEpoch);
      }catch(error){errors.push(error);}
    }
    for(const held of leases){
      if(!stoppedEpochs.has(held.ownerEpoch))continue;
      try{held.lease.confirmRequestOwnerStopped({ownerEpoch:held.ownerEpoch,confirmed:true});}
      catch(error){errors.push(error);}
    }
    const resourcesIdle=scheduler.snapshot().fullResources.active===0;
    if(!resourcesIdle)errors.push(new Error("lifecycle_fixture_claims_unresolved"));
    if(requestsSettled&&resourcesIdle&&stoppedEpochs.size===runtimes.length){
      try{await fs.rm(root,{recursive:true,force:true});}catch(error){errors.push(error);}
    }
    if(errors.length)throw new AggregateError(errors,"session lifecycle fixture cleanup failed; unconfirmed files retained");
    t.diagnostic(JSON.stringify({scope:"actual Core and forked SQLite host",ownedHostsClosed:runtimes.length,fixtureRemoved:true,remainingClaims:0}));
  });
  await fs.mkdir(documents,{recursive:true});
  const files=new FileManager(allowed);
  const boot=async()=>{
    runtime=await startRemoteFull({agentId,bootstrap:{headless:true,artifact:{...artifact,capabilities},
      sessionDirectory:path.join(root,"state"),coreRunnerId:randomUUID()},
      workspaceBroker:{git:new GitWorktreeManager([allowed]),roots:()=>[allowed],scheduler,terminalEnabled:false,
        files:{async editMany(...args){
          edits++;
          const gate=nextEditGate;
          if(gate){nextEditGate=null;gate.entered.resolve();await gate.release.promise;}
          return files.editMany(...args);
        }}
      }});
    runtimes.push(runtime);return runtime;
  };
  await boot();
  const invocation=(operation,input,principal=owner)=>createAuthorizedFullInvocation({operation,input},principal);
  const track=promise=>{pending.add(promise);promise.then(()=>pending.delete(promise),()=>pending.delete(promise));return promise;};
  function request(operation,input,principal=owner,scopes){
    let authorized;
    try{authorized=invocation(operation,input,principal);}
    catch(error){return Promise.resolve({ok:false,error:error.code??error.message});}
    if(scopes)authorized={...authorized,principal:{...authorized.principal,scopes}};
    return track(runtime.dispatch(authorized));
  }
  const call=async(operation,input,principal=owner,scopes)=>{
    const response=await request(operation,input,principal,scopes);
    assert.equal(response.ok,true,JSON.stringify(response));return response.result;
  };
  const create=async title=>(await call("full.session.ensure",{intent:"create",idempotencyKey:randomUUID(),title})).session;
  const ensure=taskSessionId=>call("full.workspace.ensure",{taskSessionId,kind:"artifact",artifactRoot:documents});
  const finish=async taskSessionId=>{
    const state=await call("full.session.snapshot",{taskSessionId});
    return call("full.task.status",{taskSessionId,expectedRevision:state.session.revision,status:"completed"});
  };
  return {root,allowed,documents,scheduler,request,call,create,ensure,finish,boot,
    get runtime(){return runtime;},get edits(){return edits;},
    trackLease(lease,ownerEpoch){leases.push({lease,ownerEpoch});},
    async stop(){const stopped=await bounded(runtime.dispose(),20000);assert.equal(stopped.confirmed,true);return runtime.host.exited;},
    async restart(){const epoch=runtime.host.ownerEpoch;await this.stop();await boot();assert.notEqual(runtime.host.ownerEpoch,epoch);},
    async beginDeferredEdit(taskSessionId,relativePath,content){
      const gate={entered:deferred(),release:deferred()};gates.push(gate);nextEditGate=gate;
      const result=request("full.workspace.edit",{taskSessionId,operations:[{op:"create",relativePath,content}]});
      await bounded(Promise.race([gate.entered.promise,result.then(response=>{throw new Error("edit_not_admitted: "+JSON.stringify(response));})]));
      return {result,release:()=>gate.release.resolve()};
    }
  };
}

test("REL48 authenticated export and explicit terminal deletion preserve files and unrelated sessions after restart",{timeout:35000},async t=>{
  const f=await fixture(t),session=await f.create("Lifecycle owner"),id=session.taskSessionId;
  const survivor=await f.create("Unrelated survivor"),workspace=await f.ensure(id);
  const directory=path.join(f.documents,workspace.binding.workspaceId),file=path.join(directory,"notes.txt");
  const text="Owned documents remain: ท 🚀\n";
  const write=await f.call("full.workspace.edit",{taskSessionId:id,operations:[{op:"create",relativePath:"notes.txt",content:text}]});
  assert.equal(write.succeeded,1);
  const context=await f.call("full.intelligence.context",{taskSessionId:id,consumerId:"lifecycle-context"});
  assert.equal(context.freshness,"session-metadata");
  await f.call("full.intelligence.acknowledge",{taskSessionId:id,consumerId:"lifecycle-context",deliveryId:context.pack.deliveryId});
  const active=await f.call("full.session.snapshot",{taskSessionId:id});
  denied(await f.request("full.session.export",{taskSessionId:id}),"full_export_confirmation_required");
  denied(await f.request("full.session.delete",{taskSessionId:id,expectedRevision:active.session.revision}),"full_delete_confirmation_required");
  denied(await f.request("full.session.delete",{taskSessionId:id,confirmed:true,expectedRevision:active.session.revision}),"full_session_active");
  for(const principal of [foreign,{...owner,agentId:"other-agent"}]){
    denied(await f.request("full.session.export",{taskSessionId:id,confirmed:true},principal),"full_unauthorized");
    denied(await f.request("full.session.delete",{taskSessionId:id,confirmed:true,expectedRevision:active.session.revision},principal),"full_unauthorized");
  }
  denied(await f.request("full.session.delete",{taskSessionId:id,confirmed:true,expectedRevision:active.session.revision},owner,["read"]),"full_unauthorized");
  const pages=[],seen=new Set();let cursor;
  do{
    const page=await f.call("full.session.export",{taskSessionId:id,confirmed:true,...(cursor?{cursor}:{})},owner,["read"]);
    assert.equal(page.format,"chat-relay.session-export");assert.equal(page.version,1);
    assert.equal(page.taskSessionId,id);assert.equal(page.ownerEpoch,f.runtime.host.ownerEpoch);
    assert.ok(Buffer.byteLength(JSON.stringify(page))<=49152);
    assert.equal(page.complete,page.nextCursor===null);
    if(pages.length)assert.equal(page.exportId,pages[0].exportId);
    pages.push(page);cursor=page.nextCursor;
    assert.ok(pages.length<=8,"small metadata fixture must finish with bounded pages");
    if(cursor){assert.ok(!seen.has(cursor));seen.add(cursor);}
  }while(cursor);
  assert.equal(pages[0].section,"session");
  const exportedWorkspace=pages.find(page=>page.section==="workspace").items[0];
  assert.equal(exportedWorkspace.workspaceId,workspace.binding.workspaceId);
  for(const key of ["rootRef","primaryRootRef","baselineStatusFingerprint"])assert.equal(Object.hasOwn(exportedWorkspace,key),false);
  assert.equal(pages[0].retention.scope,"all-retained-public-session-records");
  assert.equal(pages[0].retention.counts.session,1);assert.equal(pages[0].retention.counts.workspace,1);
  assert.equal(pages[0].retention.counts.jobs,0);
  const finished=await f.finish(id),args={taskSessionId:id,confirmed:true,expectedRevision:finished.revision};
  denied(await f.request("full.session.delete",{...args,expectedRevision:finished.revision-1}),"full_revision_conflict");
  deleted(await f.call("full.session.delete",args),id);
  denied(await f.request("full.session.snapshot",{taskSessionId:id}),"full_unauthorized");
  denied(await f.request("full.session.export",{taskSessionId:id,confirmed:true}),"full_unauthorized");
  denied(await f.request("full.session.delete",args),"full_unauthorized");
  assert.equal(await fs.readFile(file,"utf8"),text);
  assert.equal((await f.call("full.session.snapshot",{taskSessionId:survivor.taskSessionId})).session.taskSessionId,survivor.taskSessionId);
  await f.restart();
  denied(await f.request("full.session.snapshot",{taskSessionId:id}),"full_unauthorized");
  assert.equal((await f.call("full.session.snapshot",{taskSessionId:survivor.taskSessionId})).session.taskSessionId,survivor.taskSessionId);
  assert.equal(await fs.readFile(file,"utf8"),text);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(directory,".relay-workspace-owner.json"),"utf8")),
    {workspaceId:workspace.binding.workspaceId,taskSessionId:id});
});

test("REL48 Core deletion rejects an in-flight file edit and synchronously fences only the deleting task",{timeout:30000},async t=>{
  const f=await fixture(t),session=await f.create("Busy lifecycle"),id=session.taskSessionId;
  const survivor=await f.create("Concurrent survivor"),workspace=await f.ensure(id);
  const finished=await f.finish(id),args={taskSessionId:id,confirmed:true,expectedRevision:finished.revision};
  // Terminal metadata alone cannot certify that Core has no admitted file I/O.
  const edit=await f.beginDeferredEdit(id,"late.txt","Completed actual I/O before deletion.\n");
  assert.equal(f.runtime.pending,1);assert.equal(f.scheduler.snapshot().fullResources.active,1);
  denied(await f.request("full.session.delete",args),"full_session_busy");
  assert.equal((await f.call("full.session.snapshot",{taskSessionId:survivor.taskSessionId})).session.taskSessionId,survivor.taskSessionId);
  await assert.rejects(fs.stat(path.join(f.documents,workspace.binding.workspaceId,"late.txt")),{code:"ENOENT"});
  edit.release();const edited=await bounded(edit.result);
  assert.equal(edited.ok,true);assert.equal(edited.result.succeeded,1);assert.equal(f.edits,1);
  assert.equal(f.scheduler.snapshot().fullResources.active,0);
  const deleting=f.request("full.session.delete",args);
  const raced=f.request("full.session.snapshot",{taskSessionId:id}); // Same turn, before any IPC completion.
  const independent=f.request("full.session.snapshot",{taskSessionId:survivor.taskSessionId});
  denied(await raced,"full_session_busy");
  const removed=await deleting;assert.equal(removed.ok,true,JSON.stringify(removed));deleted(removed.result,id);
  const other=await independent;assert.equal(other.ok,true);assert.equal(other.result.session.taskSessionId,survivor.taskSessionId);
  assert.equal(await fs.readFile(path.join(f.documents,workspace.binding.workspaceId,"late.txt"),"utf8"),"Completed actual I/O before deletion.\n");
  denied(await f.request("full.session.snapshot",{taskSessionId:id}),"full_unauthorized");
});

test("REL48 real quarantined Core admission survives request completion and blocks deletion until confirmed host exit",{timeout:30000},async t=>{
  const f=await fixture(t),session=await f.create("Quarantined lifecycle"),id=session.taskSessionId;
  const survivor=await f.create("Quarantine survivor"),workspace=await f.ensure(id),finished=await f.finish(id);
  const epoch=f.runtime.host.ownerEpoch,attemptId=randomUUID();let held;
  // Deliberate real scheduler fault state, not a mocked lease or a native-tree proof.
  await bounded(f.scheduler.runFull("fs.read",(_meta,lease)=>{
    held=lease;f.trackLease(lease,epoch);lease.quarantine();
    return {completed:true};
  },{owner:{...owner,taskSessionId:id},ownerEpoch:epoch,attemptId,
    claims:[{key:"workspace:"+workspace.binding.workspaceId,mode:"read"}],priority:"task",dependenciesReady:true}));
  assert.equal(f.runtime.pending,0);
  assert.equal(f.scheduler.fullAdmission.snapshot({owner:{...owner,taskSessionId:id}}).claims[0].state,"quarantined");
  const args={taskSessionId:id,confirmed:true,expectedRevision:finished.revision};
  denied(await f.request("full.session.delete",args),"full_session_busy");
  assert.equal((await f.call("full.session.snapshot",{taskSessionId:survivor.taskSessionId})).session.taskSessionId,survivor.taskSessionId);
  const proof=await f.stop();
  assert.equal(proof.confirmed,true);assert.equal(proof.ownerEpoch,epoch);
  assert.equal(held.confirmRequestOwnerStopped(proof),true);
  assert.equal(f.scheduler.snapshot().fullResources.active,0);
  await f.boot();
  deleted(await f.call("full.session.delete",args),id);
  assert.equal((await f.call("full.session.snapshot",{taskSessionId:survivor.taskSessionId})).session.taskSessionId,survivor.taskSessionId);
});

test("REL48 optional lifecycle capability keeps old manifests usable without exposing new routes",{timeout:20000},async t=>{
  const f=await fixture(t,{capabilities:artifact.capabilities.filter(value=>value!=="full.sessions.lifecycle")});
  const session=await f.create("Older verified manifest"),id=session.taskSessionId;
  assert.equal(f.runtime.capabilities.includes("full.sessions"),true);
  assert.equal(f.runtime.capabilities.includes("full.sessions.lifecycle"),false);
  denied(await f.request("full.session.export",{taskSessionId:id,confirmed:true}),"full_capability_unavailable");
  denied(await f.request("full.session.delete",{taskSessionId:id,confirmed:true,expectedRevision:session.revision}),"full_capability_unavailable");
  assert.equal((await f.call("full.session.snapshot",{taskSessionId:id})).session.taskSessionId,id);
  assert.equal((await f.call("full.session.list",{})).items.length,1);
});
