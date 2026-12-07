import {canonicalFixtureDirectory} from "../fixtures/canonical-directory.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {spawn} from "node:child_process";
import {once} from "node:events";
import {setTimeout as sleep} from "node:timers/promises";
import {CapabilityScheduler} from "../../agent/capability-scheduler.mjs";
import {canonicalFileResource,ensureDisposableSpace,sameProcessIdentity} from "../../agent/full-resources.mjs";
import {ProcessManager} from "../../agent/process-manager.mjs";
import {TerminalManager} from "../../agent/terminal-manager.mjs";
import {summarizeAgentWork,AgentLifecycle} from "../../agent/lifecycle.mjs";
import {createResourceClient} from "../../packages/full-runtime/src/resources/client.mjs";

let next=0;
const deferred=()=>{let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b;});return {promise,resolve,reject};};
const claims=(...keys)=>keys.map(key=>({key,mode:"write"}));
function options(keys,extra={}){
  const attemptId="a:"+ ++next;
  return {owner:{accountId:"acct",agentId:"agent",taskSessionId:"s:"+next},ownerEpoch:"epoch-1",
    attemptId,claims:claims(...keys),dependenciesReady:true,...extra};
}
const run=(scheduler,keys,work,extra={},action="fs.write")=>scheduler.runFull(action,work,options(keys,extra));
async function until(fn,ms=6000){
  const end=Date.now()+ms;
  while(Date.now()<end){const result=await fn();if(result)return result;await sleep(20);}
  throw Error("fixture condition timed out");
}

test("Lite has no admission, sampler or resource activity",async()=>{
  const scheduler=new CapabilityScheduler();
  assert.equal(scheduler.fullAdmission,null);
  assert.equal("fullResources" in scheduler.snapshot(),false);
  assert.equal(await scheduler.run("fs.read",()=>7),7);
  await assert.rejects(run(scheduler,["fs:/x"],()=>{}),{code:"full_unavailable"});
  const full=new CapabilityScheduler({full:true,fullResourceOptions:{samplePressure:()=>{throw Error("must not sample idle");}}});
  assert.deepEqual(full.snapshot().fullResources,{pending:0,active:0,quarantined:0,pressure:false,sampling:false,recoveryBlocked:false,claims:[]});
});

test("dependency wait takes no permit; bounded ready queue and responsive control",async()=>{
  const scheduler=new CapabilityScheduler({full:true,fileConcurrency:1,maxQueued:1});
  await assert.rejects(run(scheduler,["fs:/parent"],()=>assert.fail("parent ran"),{dependenciesReady:false}),{code:"full_dependency_not_ready"});
  const gate=deferred(),started=deferred();
  const first=run(scheduler,["fs:/child1"],async()=>{started.resolve();await gate.promise;});
  await started.promise;
  const second=run(scheduler,["fs:/child2"],()=>2);
  await assert.rejects(run(scheduler,["fs:/child3"],()=>3),{code:"queue_full"});
  assert.equal(scheduler.snapshot().filesystem.active,1);
  assert.equal(await scheduler.run("terminal.read",()=>42),42);
  gate.resolve();await first;assert.equal(await second,2);
  await until(()=>scheduler.snapshot().fullResources.active===0);
});

test("atomic opposing claims across lanes, independent work and cancellation",async()=>{
  const scheduler=new CapabilityScheduler({full:true,fileConcurrency:2,terminalExecConcurrency:2});
  const gate=deferred(),started=deferred();
  const first=run(scheduler,["fs:/a","fs:/b"],async()=>{started.resolve();await gate.promise;});
  await started.promise;
  const abort=new AbortController();
  const second=run(scheduler,["fs:/b","fs:/a"],()=>assert.fail("opposing claim ran"),{signal:abort.signal},"terminal.exec");
  const cancelled=assert.rejects(second,{code:"full_cancelled_before_start"});
  assert.equal(await run(scheduler,["fs:/c"],()=>3,{},"terminal.exec"),3);
  assert.equal(scheduler.snapshot().fullResources.active,1);
  abort.abort();await cancelled;
  const timeout=run(scheduler,["fs:/a/nested"],()=>assert.fail("overlap ran"),{queueTimeoutMs:100});
  await assert.rejects(timeout,{code:"queue_timeout"});
  gate.resolve();await first;
  assert.equal(await run(scheduler,["fs:/b","fs:/a"],()=>5),5);
  assert.equal(scheduler.snapshot().fullResources.pending,0);
  assert.equal(scheduler.snapshot().fullResources.active,0);
});

test("read claims share, writer waits, aged background wins across lanes",async()=>{
  let now=Date.now();
  const scheduler=new CapabilityScheduler({full:true,fileConcurrency:3,terminalExecConcurrency:2,
    fullResourceOptions:{now:()=>now,agingMs:100,samplePressure:()=>({memoryPressure:false})}});
  const gate=deferred(),both=deferred();let readers=0;
  const read=()=>run(scheduler,[],async()=>{if(++readers===2)both.resolve();await gate.promise;},
    {claims:[{key:"fs:/root",mode:"read"}]});
  const a=read(),b=read();await both.promise;
  const order=[];
  const background=run(scheduler,["fs:/root/file"],()=>order.push("background"),{priority:"background"},"terminal.exec");
  now+=250;
  const interactive=run(scheduler,["fs:/root/file"],()=>order.push("interactive"),{priority:"interactive"});
  gate.resolve();await Promise.all([a,b,background,interactive]);
  assert.deepEqual(order,["background","interactive"]);
  await until(()=>!scheduler.snapshot().fullResources.sampling);
});

test("pressure defers background, one demand sampler resumes it; external child unaffected",async()=>{
  let pressure=true,samples=0;
  const scheduler=new CapabilityScheduler({full:true,fullResourceOptions:{backgroundWorkers:1,sampleMs:1000,
    samplePressure:()=>{samples++;return {memoryPressure:pressure};}}});
  const child=spawn(process.execPath,["-e","setTimeout(()=>{},2500)"],{windowsHide:true,stdio:"ignore"});
  const exit=once(child,"exit");
  try{
    const gate=deferred(),started=deferred();
    let secondRan=false;
    const first=run(scheduler,["cache:one"],async()=>{started.resolve();await gate.promise;},{priority:"background"});
    const second=run(scheduler,["cache:two"],()=>{secondRan=true;},{priority:"background"});
    assert.equal(scheduler.snapshot().fullResources.pending,2);
    assert.equal(await run(scheduler,["fs:/control"],()=>1,{priority:"interactive"}),1);
    pressure=false;await started.promise;
    assert.equal(secondRan,false);
    assert.equal(child.exitCode,null);
    assert.ok(samples>=2);
    gate.resolve();await Promise.all([first,second]);
    assert.equal(secondRan,true);await until(()=>!scheduler.snapshot().fullResources.sampling);
  }finally{await exit;}
});

test("real owned writer holds reservation after request, quarantine and verified exit before next writer",async t=>{
  const dir=canonicalFixtureDirectory(await fs.mkdtemp(path.join(os.tmpdir(),"relay-resource-writer-")));
  const file=path.join(dir,"write.log"),releaseFile=path.join(dir,"release-writer");
  const pm=new ProcessManager();
  const child=spawn(process.execPath,["-e",
    "const fs=require('fs'); const p=process.argv[1],release=process.argv[2];const t=setInterval(()=>{if(fs.existsSync(release))clearInterval(t);else fs.appendFileSync(p,'x');},25);const limit=setTimeout(()=>clearInterval(t),60000);limit.unref();",file,releaseFile],
    {windowsHide:true,stdio:"ignore"});
  const exited=once(child,"exit");
  t.after(async()=>{await fs.writeFile(releaseFile,"release");await exited;await fs.rm(dir,{recursive:true,force:true});});
  let badProof=true,persisted=false;
  const scheduler=new CapabilityScheduler({full:true,fullResourceOptions:{
    proveStopped:async record=>{
      const actual=await pm.inspectIdentity(child.pid);
      const stopped=child.exitCode!==null&&actual.state==="absent";
      return {treeStopped:stopped,ownerEpoch:record.ownerEpoch,attemptId:record.attemptId,jobId:record.jobId,
        identity:badProof?{...record.process,birth:"reused-pid"}:record.process};
    },
    commitRelease:async()=>persisted,
  }});
  const key=await canonicalFileResource(dir,{checkTarget:()=>true});
  const lease=await run(scheduler,[key],async(_,reservation)=>{
    reservation.retain("job-writer");
    const identity=await pm.inspectIdentity(child.pid);
    assert.equal(identity.state,"present");reservation.recordProcess(identity);
    return reservation;
  });
  await until(async()=>{try{return (await fs.stat(file)).size>0;}catch{return false;}});
  lease.quarantine();
  assert.equal(scheduler.snapshot().fullResources.quarantined,1);
  assert.equal((await scheduler.fullAdmission.reconcile(lease.id)).released,false);
  const before=await fs.stat(file);await sleep(100);assert.ok((await fs.stat(file)).size>before.size);
  const lifecycle=new AgentLifecycle({workSummary:()=>summarizeAgentWork({scheduler:scheduler.snapshot()})});
  lifecycle.drain();assert.equal(lifecycle.snapshot().readyToRestart,false);
  let nextWriter=false;
  const waiting=run(scheduler,[key],()=>{nextWriter=true;});
  await fs.writeFile(releaseFile,"release");
  await exited;lease.rootExited();
  assert.equal((await scheduler.fullAdmission.reconcile(lease.id)).released,false);
  badProof=false;
  assert.equal((await scheduler.fullAdmission.reconcile(lease.id)).reason,"full_claim_persist_failed");
  assert.equal(nextWriter,false);persisted=true;
  assert.equal((await scheduler.fullAdmission.reconcile(lease.id)).released,true);
  await waiting;assert.equal(nextWriter,true);
  assert.equal((await scheduler.fullAdmission.reconcile(lease.id)).released,false);
  await until(()=>lifecycle.snapshot().readyToRestart);
});

test("managed terminal uses explicit provider, hides owned output and retains quarantine after root exit",async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),"relay-resource-terminal-"));
  const terminals=new TerminalManager({fastExec:false}),pm=new ProcessManager();
  t.after(async()=>{terminals.close();await fs.rm(dir,{recursive:true,force:true});});
  const scheduler=new CapabilityScheduler({full:true});
  let ownedChild,lease,requested=0;
  const launch=await run(scheduler,["fs:/fixture"],(_,reservation)=>{
    lease=reservation;
    return terminals.startOwned('node -e "setTimeout(()=>{},2200)"',dir,{
      reservation,jobId:"terminal-job",
      // Only this disposable known fixture. Production arbitrary shell requires
      // a native containment provider; ordinary spawn is not that provider.
      launchOwned:(file,args,opts)=>{ownedChild=spawn(file,args,opts);return ownedChild;},
      captureIdentity:child=>pm.inspectIdentity(child.pid),
      cancelTree:async(child,identity)=>{assert.equal(child,ownedChild);assert.ok(sameProcessIdentity(identity,await pm.inspectIdentity(child.pid)));requested++;},
    });
  },{},"terminal.start");
  assert.equal(terminals.list().length,0);
  assert.throws(()=>terminals.read(launch.sessionId),/full_owned_job_requires_broker/);
  await assert.rejects(terminals.kill(launch.sessionId),/full_owned_job_requires_broker/);
  assert.equal(terminals.list({reservation:lease}).length,1);
  await until(()=>lease.snapshot().process);
  const result=await terminals.cancelOwned(launch.sessionId,{reservation:lease});
  assert.equal(result.cancelRequested,true);assert.equal(requested,1);
  assert.equal(lease.snapshot().state,"reserved");
  await until(()=>terminals.read(launch.sessionId,0,2048,lease).status==="exited");
  assert.equal(lease.snapshot().state,"quarantined");
  assert.equal(lease.snapshot().rootExited,true);
  assert.equal((await scheduler.fullAdmission.reconcile(lease.id)).released,false);
});

test("known absent launch still waits for durable release; public diagnostics do not leak claims",async()=>{
  let persisted=false;
  const scheduler=new CapabilityScheduler({full:true,fullResourceOptions:{commitRelease:async()=>persisted}});
  const own=options(["fs:/fixture"]);
  const lease=await scheduler.runFull("terminal.start",(_,r)=>{r.retain("failed-launch");r.spawnFailed();return r;},own);
  assert.equal(lease.snapshot().launchFailed,true);
  assert.equal(scheduler.snapshot().fullResources.claims.length,0);
  assert.equal(scheduler.fullAdmission.snapshot({owner:own.owner}).claims.length,1);
  assert.equal((await scheduler.fullAdmission.reconcile(lease.id)).reason,"full_claim_persist_failed");
  persisted=true;
  assert.equal((await scheduler.fullAdmission.reconcile(lease.id)).released,true);
  assert.equal(lease.rootExited(),null);
  assert.equal(lease.quarantine(),null);
});

test("canonical paths respect trusted target checks, recovery gate and disposable disk policy",async t=>{
  const dir=canonicalFixtureDirectory(await fs.mkdtemp(path.join(os.tmpdir(),"relay-resource-path-")));t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const target=path.join(dir,"not-yet","x");
  assert.equal(await canonicalFileResource(target,{checkTarget:value=>value===target}),await canonicalFileResource(path.join(dir,"not-yet",".","x"),{checkTarget:()=>true}));
  await assert.rejects(canonicalFileResource(target,{checkTarget:()=>false}),{code:"full_unauthorized"});
  const scheduler=new CapabilityScheduler({full:true});
  scheduler.fullAdmission.setRecoveryBlocked(true);
  const pending=run(scheduler,["fs:/x"],()=>4);
  assert.equal(await scheduler.run("terminal.read",()=>9),9);
  assert.equal(scheduler.snapshot().fullResources.pending,1);
  scheduler.fullAdmission.setRecoveryBlocked(false);assert.equal(await pending,4);
  const disposable=path.join(dir,"cache.bin"),durable=path.join(dir,"checkpoint.json");
  await fs.writeFile(disposable,"cache");await fs.writeFile(durable,"durable");
  let free=1;
  const space=await ensureDisposableSpace({freeBytes:()=>free,minBytes:10,reclaimDisposable:async()=>{await fs.rm(disposable);free=10;}});
  assert.equal(space.reclaimed,true);assert.equal(await fs.readFile(durable,"utf8"),"durable");
  await assert.rejects(ensureDisposableSpace({freeBytes:()=>1,minBytes:10,reclaimDisposable:()=>{}}),{code:"full_disk_pressure"});
  const calls=[];
  const client=createResourceClient(async(...args)=>{calls.push(args);return 8;});
  assert.throws(()=>client.executeReady({taskSessionId:"s",attemptId:"a",operation:"fs.write",dependenciesReady:false}),/full_dependency_not_ready/);
  assert.equal(await client.executeReady({taskSessionId:"s",attemptId:"a",operation:"fs.write",dependenciesReady:true}),8);
  assert.equal(calls[0][0],"full.resources.execute");
  assert.equal("claims" in calls[0][1],false);
});

test("early helper crash requires the exact private containment proof and durable release acknowledgement",async()=>{
  let correct=false,persisted=false;
  const containment={protocol:"windows-job-guard-v1",token:"a".repeat(64)};
  const scheduler=new CapabilityScheduler({full:true,fullResourceOptions:{
    proveStopped:async record=>({treeStopped:true,ownerEpoch:record.ownerEpoch,attemptId:record.attemptId,jobId:record.jobId,containment:{...containment,token:(correct?"a":"b").repeat(64)}}),
    commitRelease:async()=>persisted
  }});
  const own=options(["fs:/guarded"]);
  const lease=await scheduler.runFull("terminal.start",(_,r)=>{r.retain("guarded-job");r.recordContainment(containment);r.quarantine();return r;},own);
  assert.equal(lease.snapshot().process,null);assert.equal(lease.snapshot().launchFailed,false);
  assert.doesNotMatch(JSON.stringify(scheduler.fullAdmission.snapshot({owner:own.owner})),new RegExp(containment.token));
  assert.equal((await scheduler.fullAdmission.reconcile(lease.id)).released,false);
  correct=true;assert.equal((await scheduler.fullAdmission.reconcile(lease.id)).reason,"full_claim_persist_failed");
  persisted=true;assert.equal((await scheduler.fullAdmission.reconcile(lease.id)).released,true);
  assert.equal(scheduler.snapshot().fullResources.active,0);
});

test("confirmed Full host exit releases only its non-retained quarantined request",async()=>{
  const scheduler=new CapabilityScheduler({full:true}),own=options(["fs:/host-only"]);
  const lease=await scheduler.runFull("fs.read",(_,r)=>{r.quarantine();return r;},own);
  assert.throws(()=>lease.confirmRequestOwnerStopped({ownerEpoch:"wrong",confirmed:true}),/full_reconciliation_required/);
  assert.throws(()=>lease.confirmRequestOwnerStopped({ownerEpoch:own.ownerEpoch,confirmed:false}),/full_reconciliation_required/);
  assert.equal(scheduler.snapshot().fullResources.active,1);
  assert.equal(lease.confirmRequestOwnerStopped({ownerEpoch:own.ownerEpoch,confirmed:true}),true);
  assert.equal(scheduler.snapshot().fullResources.active,0);
  const native=await run(scheduler,["fs:/native"],(_,r)=>{r.retain("native-job");r.quarantine();return r;});
  assert.throws(()=>native.confirmRequestOwnerStopped({ownerEpoch:own.ownerEpoch,confirmed:true}),/full_reconciliation_required/);
  assert.equal(scheduler.snapshot().fullResources.active,1);
});
