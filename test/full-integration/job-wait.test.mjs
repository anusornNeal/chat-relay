import {canonicalFixtureDirectory} from "../fixtures/canonical-directory.mjs";
import test,{before,after} from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {execFileSync} from "node:child_process";
import {fileURLToPath} from "node:url";
import {randomUUID} from "node:crypto";
import {startFullHost} from "../../agent/full-host.mjs";
import {createRemoteJobBroker} from "../../agent/full-job-broker.mjs";
import {CapabilityScheduler} from "../../agent/capability-scheduler.mjs";
import {FullContractError} from "../../packages/full-contracts/index.mjs";
import {createAuthorizedFullInvocation,parseAuthorizedFullInvocation,ARTIFACT_BROKER_OPERATION,JOB_BROKER_OPERATION,RESOURCE_HEALTH_OPERATION} from "../../packages/full-contracts/remote-session.mjs";

const windows=process.platform==="win32",agentId="job-wait-fixture";
const owner={accountId:"wait-owner",agentId},foreign={accountId:"foreign-owner",agentId};
const quote=value=>"'"+String(value).replaceAll("'","''")+"'";
const command=(source,args=[])=>"& "+[process.execPath,"--eval",source,...args].map(quote).join(" ");
const deferred=()=>{let resolve;const promise=new Promise(done=>{resolve=done;});return {promise,resolve};};
const bounded=async(promise,ms=10000)=>{let timer;try{return await Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error("fixture deadline")),ms);})]);}finally{clearTimeout(timer);}};
let buildRoot,helper;
before(async()=>{
  if(!windows)return;
  buildRoot=canonicalFixtureDirectory(await fs.mkdtemp(path.join(os.tmpdir(),"relay-job-wait-build-")));
  helper=path.join(buildRoot,"relay-full-job.exe");
  execFileSync("rustc",["--edition=2021","-C","opt-level=s","-C","panic=abort",fileURLToPath(new URL("../../packages/full-runtime/src/resources/windows-job.rs",import.meta.url)),"-o",helper],{timeout:120000,windowsHide:true});
});
after(async()=>{if(buildRoot)await fs.rm(buildRoot,{recursive:true,force:true,maxRetries:4,retryDelay:100});});

async function fixture(t,{waitEnabled=true,verification=false}={}){
  const root=canonicalFixtureDirectory(await fs.mkdtemp(path.join(os.tmpdir(),"relay-job-wait-"))),artifactRoot=path.join(root,"artifact"),state=path.join(root,"state"),cwd=path.join(root,"owned");
  await fs.mkdir(path.join(artifactRoot,"native"),{recursive:true});await fs.mkdir(cwd);
  let baseCommit;
  if(verification){
    const git=(...args)=>execFileSync("git",["-C",cwd,...args],{encoding:"utf8",windowsHide:true}).trim();
    git("init","-b","main");git("config","user.name","Relay wait fixture");git("config","user.email","test@example.test");
    await fs.writeFile(path.join(cwd,"input.txt"),"observed input");
    git("add",".");git("commit","-m","fixture");baseCommit=git("rev-parse","HEAD");
  }
  await fs.copyFile(helper,path.join(artifactRoot,"native","relay-full-job.exe"));
  await fs.symlink(fileURLToPath(new URL("../../packages",import.meta.url)),path.join(artifactRoot,"packages"),"junction");
  const artifact={artifactId:"e".repeat(64),executablePath:path.join(artifactRoot,"packages","full-runtime","src","host","bootstrap.mjs"),
    capabilities:["full.host","full.sessions","full.workspace.readonly","full.workspace.artifacts","full.jobs","full.jobs.recovery",...(waitEnabled?["full.jobs.wait"]:[]),...(verification?["full.intelligence","full.verification"]:[])]};
  const scheduler=new CapabilityScheduler({full:true}),releases=[],calls=[];
  let host,broker,afterReserve,beforeFinish,afterAcceptance,binding;
  const runFull=scheduler.runFull.bind(scheduler);
  scheduler.runFull=async(...args)=>{
    const result=await runFull(...args);
    if(args[0]==="terminal.start")await afterAcceptance?.(result);
    return result;
  };
  t.after(async()=>{
    for(const release of releases)release();
    const errors=[];
    try{if(broker)assert.equal(await broker.close(),true,"all owned jobs must settle at cleanup");}catch(error){errors.push(error);}
    try{if(host)assert.equal((await host.dispose()).confirmed,true);}catch(error){errors.push(error);}
    try{await fs.rm(root,{recursive:true,force:true,maxRetries:4,retryDelay:100});}catch(error){errors.push(error);}
    if(errors.length)throw new AggregateError(errors,"job wait fixture cleanup");
  });
  host=await startFullHost({optIn:true,artifact,coreRunnerId:randomUUID(),headless:true,configuration:{agentId,sessionDirectory:state}});
  const hostCall=async(operation,input,principal=owner)=>host.request(operation,createAuthorizedFullInvocation({operation,input},principal),{taskSessionId:input.taskSessionId});
  const session=(await hostCall("full.session.ensure",{intent:"create",idempotencyKey:"create"})).session,taskSessionId=session.taskSessionId;
  binding={taskSessionId,workspaceId:"wait-workspace",workspaceKind:verification?"git":"artifact",mode:verification?"main":"isolated",state:"ready",rootRef:cwd,primaryRootRef:verification?cwd:root,...(verification?{branch:"main",baseCommit}:{})};
  const ensure=createAuthorizedFullInvocation({operation:"full.workspace.ensure",input:verification?{taskSessionId,kind:"git",mode:"main",repoPath:cwd}:{taskSessionId,kind:"artifact",artifactRoot:root}},owner);
  await host.request(verification?"full.internal.workspace.set":ARTIFACT_BROKER_OPERATION,{invocation:ensure,binding,expectedRevision:session.revision},{taskSessionId});
  const facade={get ownerEpoch(){return host.ownerEpoch;},get operations(){return host.operations;},
    async request(operation,payload={},options){
      calls.push({operation,kind:payload.kind});
      if(operation===JOB_BROKER_OPERATION&&payload.kind==="finish")await beforeFinish?.(payload);
      const result=await host.request(operation,payload,options);
      if(operation===JOB_BROKER_OPERATION&&payload.kind==="reserve")await afterReserve?.(result);
      return result;
    }};
  const bootBroker=async()=>{
    broker=await createRemoteJobBroker({host:facade,artifact,scheduler,terminalEnabled:true,recoveryDirectory:state,
      workspaceFor:async()=>binding,verifyWorkspace:async()=>cwd,canonicalKey:async target=>"fs:"+target});
    assert.ok(broker);assert.equal(broker.waitEnabled,waitEnabled);
  };
  await bootBroker();
  const call=async(operation,input,principal=owner)=>{
    const invocation=createAuthorizedFullInvocation({operation,input:{taskSessionId,...input}},principal);
    return broker.dispatch(invocation,parseAuthorizedFullInvocation(invocation,agentId));
  };
  return {root,cwd,host,scheduler,call,calls,taskSessionId,hostCall,get broker(){return broker;},
    holdReserve(callback){afterReserve=callback;},holdFinish(callback){beforeFinish=callback;},holdAcceptance(callback){afterAcceptance=callback;},onCleanup(fn){releases.push(fn);},
    lookups(){return calls.filter(item=>item.operation===JOB_BROKER_OPERATION&&item.kind==="lookup").length;},
    async reopenBroker(){assert.equal(await broker.close(),true);await bootBroker();}
  };
}

test("bounded wait shares acceptance only and returns output after durable finalization and lease release",{skip:!windows,timeout:30000},async t=>{
  const f=await fixture(t),reserved=deferred(),allowLaunch=deferred(),finishing=deferred(),allowFinish=deferred();
  f.onCleanup(allowLaunch.resolve);f.onCleanup(allowFinish.resolve);
  f.holdReserve(async()=>{reserved.resolve();await allowLaunch.promise;});
  f.holdFinish(async()=>{finishing.resolve();await allowFinish.promise;});
  const marker=path.join(f.cwd,"once.txt");
  const request={idempotencyKey:"one-launch",command:command("require('node:fs').appendFileSync(process.argv[1],'x');process.stdout.write('z'.repeat(40000));process.exitCode=17",[marker]),timeoutMs:10000};
  let waitingReturned=false;
  const waiting=f.call("full.job.start",{...request,waitMs:8000}).then(result=>{waitingReturned=true;return result;});
  await bounded(reserved.promise);
  await assert.rejects(fs.stat(marker),{code:"ENOENT"},"intent ACK must precede native launch");
  const immediate=f.call("full.job.start",request);
  allowLaunch.resolve();
  const accepted=await bounded(immediate);
  assert.equal(accepted.disposition,"accepted");
  assert.equal(Object.hasOwn(accepted,"settled"),false,"omitted wait preserves the acceptance-only response");
  assert.equal(Object.hasOwn(accepted,"outputAvailable"),false);
  await bounded(finishing.promise);
  assert.equal(waitingReturned,false,"native completion alone must not satisfy a durable wait");
  assert.equal(f.scheduler.snapshot().fullResources.active,1);
  assert.equal(f.broker.blocksLegacyEffects(),true);
  allowFinish.resolve();
  const result=await bounded(waiting);
  assert.equal(result.job.jobId,accepted.job.jobId);
  assert.equal(result.job.state,"exited");assert.equal(result.job.exitCode,17);
  assert.equal(result.settled,true);assert.equal(result.liveOwner,false);
  assert.equal(result.outputAvailable,true);assert.equal(result.hasMore,true);
  assert.ok(Buffer.byteLength(JSON.stringify(result))<32768,"job metadata and the first output page stay bounded");
  assert.equal(f.scheduler.snapshot().fullResources.active,0);assert.equal(f.broker.blocksLegacyEffects(),false);
  assert.equal(f.lookups(),2,"start plus trusted finish lookup; no status polling while waiting");
  let output=result.chunks.map(row=>row.text).join(""),page=result;
  while(page.hasMore){
    page=await f.call("full.job.read",{jobId:result.job.jobId,afterSeq:page.nextSeq,waitMs:0});
    assert.equal(page.settled,true);output+=page.chunks.map(row=>row.text).join("");
  }
  assert.equal(output,"z".repeat(40000));
  const retry=await f.call("full.job.start",{...request,waitMs:8000});
  assert.equal(retry.disposition,"retry");assert.equal(retry.settled,true);assert.equal(retry.job.jobId,result.job.jobId);
  assert.equal(await fs.readFile(marker,"utf8"),"x","changing wait preference never replays effects");
  await assert.rejects(f.call("full.job.read",{jobId:result.job.jobId,waitMs:8000},foreign),/full_unauthorized/);
  await assert.rejects(f.call("full.job.read",{jobId:result.job.jobId,afterSeq:page.nextSeq+1,waitMs:0}),/full_invalid_cursor/);
  await assert.rejects(f.call("full.job.start",{...request,command:command("process.exit(0)"),waitMs:0}),/full_idempotency_conflict/);
  assert.equal((await f.host.request(RESOURCE_HEALTH_OPERATION,{})).unresolved,0);
});

test("fast durable completion before acceptance delivery returns the retained final observation",{skip:!windows,timeout:30000},async t=>{
  const f=await fixture(t),accepted=deferred(),deliver=deferred();
  f.onCleanup(deliver.resolve);
  f.holdAcceptance(async result=>{accepted.resolve(result.job.jobId);await deliver.promise;});
  const pending=f.call("full.job.start",{idempotencyKey:"finish-before-ack",command:command("process.stdout.write('already finished');process.exitCode=17"),timeoutMs:10000,waitMs:8000});
  const jobId=await bounded(accepted.promise);
  // Allow the actual native process, journal finish and local lease release to
  // finish while the acceptance result is deliberately held at the boundary.
  const completed=await f.call("full.job.read",{jobId,waitMs:8000});
  assert.equal(completed.settled,true);assert.equal(completed.liveOwner,false);
  assert.equal(f.scheduler.snapshot().fullResources.active,0);
  deliver.resolve();
  const result=await pending;
  assert.equal(result.job.state,"exited");assert.equal(result.job.exitCode,17);
  assert.equal(result.settled,true);assert.equal(result.liveOwner,false);
  assert.equal(result.chunks.map(row=>row.text).join(""),"already finished");
});

test("verification-bound waited retry projects once with no live entry or retained output",{skip:!windows,timeout:30000},async t=>{
  const f=await fixture(t,{verification:true}),taskSessionId=f.taskSessionId;
  const request={idempotencyKey:"verified-once",command:command("process.stdout.write('verified')"),timeoutMs:10000,verificationCheckId:"check-one"};
  const snapshot=await f.hostCall("full.session.snapshot",{taskSessionId});
  const plan=await f.hostCall("full.verification.plan",{taskSessionId,expectedRevision:snapshot.session.revision,
    requirements:[{requirementId:"requirement-one",title:"Declared input check"}],
    checks:[{checkId:"check-one",title:"Observe input",requirementIds:["requirement-one"],mandatory:true,command:request.command,timeoutMs:request.timeoutMs,paths:["input.txt"]}],
    knownImplementationComplete:true,staticReviewComplete:true});
  assert.equal(plan.eligibleForExecution,true);
  const completed=await f.call("full.job.start",{...request,waitMs:8000});
  assert.equal(completed.settled,true);assert.equal(completed.job.exitCode,0);
  assert.equal(completed.job.verification.checkId,"check-one");
  assert.equal(completed.job.verification.observationState,"stable");
  assert.equal(Object.hasOwn(completed.job,"requestFingerprint"),false);
  assert.equal(Object.hasOwn(completed.job,"recovery"),false);
  await f.reopenBroker();
  const retry=await f.call("full.job.start",{...request,waitMs:0});
  assert.equal(retry.disposition,"retry");assert.equal(retry.settled,true);
  assert.equal(retry.job.jobId,completed.job.jobId);assert.equal(retry.outputAvailable,false);
  assert.deepEqual(retry.job.verification,completed.job.verification);
  assert.equal(Object.hasOwn(retry.job.verification,"check"),false);
  assert.equal(Object.hasOwn(retry.job.verification,"inputs"),false);
});

test("wait expiry keeps a live durable job and one later read waits without polling or cancellation",{skip:!windows,timeout:30000},async t=>{
  const f=await fixture(t),marker=path.join(f.cwd,"completed.txt");
  const request={idempotencyKey:"outlives-wait",command:command("setTimeout(()=>{require('node:fs').writeFileSync(process.argv[1],'done');process.stdout.write('finished')},1200)",[marker]),timeoutMs:10000,waitMs:20};
  const result=await f.call("full.job.start",request);
  assert.equal(result.settled,false);assert.equal(result.liveOwner,true);
  assert.ok(["accepted","running"].includes(result.job.state));
  assert.equal(f.scheduler.snapshot().fullResources.active,1);assert.equal(f.broker.blocksLegacyEffects(),true);
  const before=f.lookups();
  const read=await f.call("full.job.read",{jobId:result.job.jobId,waitMs:8000});
  assert.equal(read.settled,true);assert.equal(read.liveOwner,false);
  assert.equal(read.job.state,"exited");assert.equal(read.job.exitCode,0);
  assert.equal(read.chunks.map(row=>row.text).join(""),"finished");
  assert.equal(await fs.readFile(marker,"utf8"),"done");
  assert.equal(f.lookups()-before,2,"one authorized read plus finalization lookup, not polling");
  assert.equal(f.scheduler.snapshot().fullResources.active,0);
  const legacyShape=await f.call("full.job.read",{jobId:result.job.jobId});
  assert.equal(Object.hasOwn(legacyShape,"settled"),false);assert.equal(Object.hasOwn(legacyShape,"liveOwner"),false);
});

test("lost finish ACK never reports a released wait and preserves a newer durable read until reconciliation",{skip:!windows,timeout:30000},async t=>{
  const f=await fixture(t);
  let dropped=false;
  // Commit the terminal event through the real host, then simulate loss of
  // that acknowledgement to the broker, retaining its exact native lease.
  f.holdFinish(async payload=>{
    if(dropped)return;
    dropped=true;
    await f.host.request(JOB_BROKER_OPERATION,payload,{taskSessionId:payload.invocation.input.taskSessionId});
    throw new FullContractError("full_settlement_unknown");
  });
  const result=await f.call("full.job.start",{idempotencyKey:"lost-ack",command:command("process.stdout.write('done')"),timeoutMs:10000,waitMs:8000});
  assert.equal(dropped,true);assert.equal(result.settled,false);assert.equal(result.liveOwner,true);
  assert.equal(f.scheduler.snapshot().fullResources.active,1);assert.equal(f.broker.blocksLegacyEffects(),true);
  const read=await f.call("full.job.read",{jobId:result.job.jobId,waitMs:8000});
  assert.equal(read.job.state,"exited","the newer durable lookup must survive older entry state");
  assert.equal(read.job.exitCode,0);assert.equal(read.settled,false);assert.equal(read.liveOwner,true);
  assert.equal(read.chunks.map(row=>row.text).join(""),"done");
  const reconciled=await f.call("full.job.reconcile",{jobId:result.job.jobId});
  assert.equal(reconciled.released,true);
  const settled=await f.call("full.job.read",{jobId:result.job.jobId,waitMs:0});
  assert.equal(settled.settled,true);assert.equal(settled.liveOwner,false);
  assert.equal(f.scheduler.snapshot().fullResources.active,0);assert.equal(f.broker.blocksLegacyEffects(),false);
});

test("older job manifests reject opted-in wait before starting effects and retain existing job behavior",{skip:!windows,timeout:30000},async t=>{
  const f=await fixture(t,{waitEnabled:false}),marker=path.join(f.cwd,"must-not-start.txt");
  const request={idempotencyKey:"old-manifest",command:command("require('node:fs').writeFileSync(process.argv[1],'created')",[marker]),timeoutMs:10000};
  await assert.rejects(f.call("full.job.start",{...request,waitMs:0}),/full_capability_unavailable/);
  await assert.rejects(fs.stat(marker),{code:"ENOENT"});
  assert.equal(f.lookups(),0);assert.equal(f.scheduler.snapshot().fullResources.active,0);
  const started=await f.call("full.job.start",request);
  assert.equal(Object.hasOwn(started,"settled"),false);
  await assert.rejects(f.call("full.job.read",{jobId:started.job.jobId,waitMs:0}),/full_capability_unavailable/);
  const result=await f.call("full.job.read",{jobId:started.job.jobId});
  assert.equal(Object.hasOwn(result,"settled"),false);
  await f.call("full.job.cancel",{jobId:started.job.jobId});
});
