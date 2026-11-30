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
import {jobIsSettled} from "../../packages/full-contracts/index.mjs";
import {createAuthorizedFullInvocation,parseAuthorizedFullInvocation,ARTIFACT_BROKER_OPERATION,JOB_BROKER_OPERATION,RESOURCE_HEALTH_OPERATION} from "../../packages/full-contracts/remote-session.mjs";

const linux=process.platform==="linux",pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const agentId="linux-native-fixture",owner={accountId:"owner",agentId},foreign={accountId:"foreign",agentId};
const quote=value=>"'"+value.replaceAll("'","'\\''")+"'";
const command=(source,args=[])=>[process.execPath,"--eval",source,...args].map(quote).join(" ");
let buildRoot,helper,signaler;
before(async()=>{
  if(!linux)return;
  buildRoot=await fs.mkdtemp(path.join(os.tmpdir(),"relay-linux-ipc-build-"));
  helper=path.join(buildRoot,"relay-full-job");signaler=path.join(buildRoot,"pidfd-fixture");
  const flags=["-std=c11","-O2","-Wall","-Wextra","-Werror","-D_FORTIFY_SOURCE=2","-fstack-protector-strong","-fPIE","-pie","-Wl,-z,relro,-z,now"];
  execFileSync("gcc",[...flags,fileURLToPath(new URL("../../packages/full-runtime/src/resources/linux-job.c",import.meta.url)),"-o",helper],{timeout:120000});
  execFileSync("gcc",[...flags,fileURLToPath(new URL("../full-resources/linux-pidfd-fixture.c",import.meta.url)),"-o",signaler],{timeout:120000});
});
after(async()=>{if(buildRoot)await fs.rm(buildRoot,{recursive:true,force:true});});
const bounded=async(promise,ms=10000)=>{let timer;try{return await Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error("fixture deadline")),ms);})]);}finally{clearTimeout(timer);}};
async function until(check,ms=7000){const deadline=performance.now()+ms;while(performance.now()<deadline){const result=await check();if(result)return result;await pause(25);}throw Error("fixture condition deadline");}
async function exists(file){try{await fs.stat(file);return true;}catch(error){if(error.code==="ENOENT")return false;throw error;}}
async function taskIdentity(pid){
  const value=await fs.readFile("/proc/"+pid+"/stat","utf8"),end=value.lastIndexOf(")"),fields=value.slice(end+2).split(" ");
  assert.equal(Number(value.slice(0,value.indexOf(" "))),pid);
  return {pid,birth:fields[19],parent:Number(fields[1])};
}
function killExact(identity){execFileSync(signaler,[String(identity.pid),identity.birth],{timeout:5000});}
async function fixture(t){
  const root=await fs.mkdtemp(path.join(os.tmpdir(),"relay-linux-ipc-\u0e17-")),artifactRoot=path.join(root,"artifact"),state=path.join(root,"state"),cwd=path.join(root,"owned documents");
  await fs.mkdir(path.join(artifactRoot,"native"),{recursive:true});await fs.mkdir(cwd);
  const native=path.join(artifactRoot,"native","relay-full-job");await fs.copyFile(helper,native);await fs.chmod(native,0o755);
  // Test artifact layout only: real host modules, actual fork/IPC and store.
  // The executable under test is the compiled authoritative source snapshot.
  await fs.symlink(fileURLToPath(new URL("../../packages",import.meta.url)),path.join(artifactRoot,"packages"),"dir");
  const artifact={artifactId:"d".repeat(64),executablePath:path.join(artifactRoot,"packages","full-runtime","src","host","bootstrap.mjs"),
    capabilities:["full.host","full.sessions","full.workspace.readonly","full.workspace.artifacts","full.jobs","full.jobs.recovery"]};
  const coreRunnerId=randomUUID(),scheduler=new CapabilityScheduler({full:true}),hosts=[],brokers=[],releaseOnCleanup=[];
  let host,broker,afterReserve=null,binding=null,lastReservation=null;
  t.after(async()=>{
    for(const release of releaseOnCleanup)release();
    const failures=[];
    for(const item of [...brokers].reverse()){try{await item.close();}catch(error){failures.push(error);}}
    for(const item of [...hosts].reverse()){try{assert.equal((await item.dispose()).confirmed,true);}catch(error){failures.push(error);}}
    try{await fs.rm(root,{recursive:true,force:true});}catch(error){failures.push(error);}
    if(failures.length)throw new AggregateError(failures,"native IPC fixture cleanup");
  });
  const bootHost=async()=>{
    host=await startFullHost({optIn:true,artifact,coreRunnerId,headless:true,configuration:{agentId,sessionDirectory:state}});
    hosts.push(host);return host;
  };
  const bootBroker=async()=>{
    const selected=host;
    const facade={get ownerEpoch(){return selected.ownerEpoch;},get operations(){return selected.operations;},
      async request(operation,payload,options){
        const result=await selected.request(operation,payload,options);
        if(operation===JOB_BROKER_OPERATION&&payload?.kind==="reserve"){
          lastReservation=result;
          if(afterReserve)await afterReserve(result);
        }
        return result;
      }};
    broker=await createRemoteJobBroker({host:facade,artifact,scheduler,terminalEnabled:true,recoveryDirectory:state,
      workspaceFor:async()=>binding,verifyWorkspace:async()=>cwd,canonicalKey:async target=>"fs:"+target});
    assert.ok(broker);brokers.push(broker);return broker;
  };
  const hostCall=async(operation,input,principal=owner)=>host.request(operation,createAuthorizedFullInvocation({operation,input},principal),{taskSessionId:input.taskSessionId});
  await bootHost();
  const session=(await hostCall("full.session.ensure",{intent:"create",idempotencyKey:"create"})).session,taskSessionId=session.taskSessionId;
  binding={taskSessionId,workspaceId:"native-workspace",workspaceKind:"artifact",mode:"isolated",state:"ready",rootRef:cwd,primaryRootRef:root};
  const ensure=createAuthorizedFullInvocation({operation:"full.workspace.ensure",input:{taskSessionId,kind:"artifact",artifactRoot:root}},owner);
  await host.request(ARTIFACT_BROKER_OPERATION,{invocation:ensure,binding,expectedRevision:session.revision},{taskSessionId});
  await bootBroker();
  const call=async(operation,input,principal=owner)=>{
    const invocation=createAuthorizedFullInvocation({operation,input:{taskSessionId,...input}},principal);
    return broker.dispatch(invocation,parseAuthorizedFullInvocation(invocation,agentId));
  };
  const readGuard=async()=>{
    const descriptor=lastReservation?.job?.recovery;assert.equal(descriptor?.protocol,"linux-pidns-guard-v1");
    const file=path.join(state,"native-jobs",descriptor.token+".guard"),bytes=await fs.readFile(file);
    assert.equal(bytes.length,160);return {descriptor,file,bytes,identity:{pid:bytes.readUInt32LE(130),birth:bytes.readBigUInt64LE(134).toString()}};
  };
  return {root,cwd,state,native,scheduler,taskSessionId,call,hostCall,readGuard,bootHost,bootBroker,
    get host(){return host;},get broker(){return broker;},
    holdReserve(callback){afterReserve=callback;},onCleanup(fn){releaseOnCleanup.push(fn);}
  };
}

test("Linux actual host journal ACK gates launch; idempotent retry never replays and foreign account cannot control",{skip:!linux,timeout:25000},async t=>{
  const f=await fixture(t),marker=path.join(f.cwd,"one-write");
  let reserveCommitted,release;
  const committed=new Promise(resolve=>{reserveCommitted=resolve;}),gate=new Promise(resolve=>{release=resolve;});
  f.onCleanup(release);f.holdReserve(async()=>{reserveCommitted();await gate;});
  const request={idempotencyKey:"once",command:command("require('node:fs').appendFileSync(process.argv[1],'x')",[marker]),timeoutMs:5000};
  const pending=f.call("full.job.start",request);
  await bounded(committed);
  assert.equal((await f.readGuard()).bytes[8],0,"native launch stays gated until durable ACK is delivered");
  assert.equal(await exists(marker),false);
  assert.equal(f.scheduler.snapshot().fullResources.active,1);
  assert.equal((await f.host.request("full.host.health",{})).available,true,"control IPC stays usable while start awaits ACK");
  release();const started=await pending;
  assert.equal(started.containment,"linux-pid-namespace");
  const jobId=started.job.jobId;
  const stopped=await until(async()=>{const value=await f.call("full.job.status",{jobId});return jobIsSettled(value.job)&&!value.liveOwner?value:false;});
  assert.equal(stopped.job.exitCode,0);assert.equal(stopped.job.recovery,undefined);assert.equal(stopped.liveOwner,false);
  assert.equal(await fs.readFile(marker,"utf8"),"x");
  assert.equal((await f.call("full.job.start",request)).disposition,"retry");
  assert.equal(await fs.readFile(marker,"utf8"),"x");
  await assert.rejects(f.call("full.job.cancel",{jobId},foreign),/full_unauthorized/);
  assert.equal((await f.host.request(RESOURCE_HEALTH_OPERATION,{})).unresolved,0);
  assert.equal(f.scheduler.snapshot().fullResources.active,0);assert.equal(f.broker.blocksLegacyEffects(),false);
});

test("Linux actual init crash persists stopped unknown, rejects replay, and permits a deliberate next job",{skip:!linux,timeout:25000},async t=>{
  const f=await fixture(t),marker=path.join(f.cwd,"writer");
  const request={idempotencyKey:"init-crash",command:command("const fs=require('node:fs');fs.appendFileSync(process.argv[1],'x');setInterval(()=>fs.appendFileSync(process.argv[1],'x'),20)",[marker]),timeoutMs:10000};
  const started=await f.call("full.job.start",request),jobId=started.job.jobId;
  await until(()=>exists(marker));
  const {identity}=await f.readGuard();assert.deepEqual((await taskIdentity(identity.pid)).birth,identity.birth);
  killExact(identity);
  const stopped=await until(async()=>{const value=await f.call("full.job.status",{jobId});return value.job.stopConfirmed===true&&!value.liveOwner?value:false;});
  assert.equal(stopped.job.state,"outcome-unknown");assert.equal(stopped.job.exitCode,undefined);assert.equal(stopped.job.stopReason,undefined);assert.equal(stopped.liveOwner,false);
  const size=(await fs.stat(marker)).size;await pause(150);assert.equal((await fs.stat(marker)).size,size);
  assert.equal((await f.call("full.job.cancel",{jobId})).requested,false);
  assert.equal((await f.call("full.job.reconcile",{jobId})).released,true);
  assert.equal((await f.call("full.job.start",request)).disposition,"retry");assert.equal((await fs.stat(marker)).size,size);
  assert.equal((await f.host.request(RESOURCE_HEALTH_OPERATION,{})).unresolved,0);
  assert.equal(f.scheduler.snapshot().fullResources.active,0);assert.equal(f.broker.blocksLegacyEffects(),false);
  const next=await f.call("full.job.start",{idempotencyKey:"explicit-next",command:command("process.stdout.write('next job')"),timeoutMs:5000});
  await until(async()=>jobIsSettled((await f.call("full.job.status",{jobId:next.job.jobId})).job));
  assert.equal((await f.call("full.job.read",{jobId:next.job.jobId})).chunks.map(row=>row.text).join(""),"next job");
});

test("Linux actual Full host and guardian crash reconcile the original same-Core lease without replay",{skip:!linux,timeout:30000},async t=>{
  const f=await fixture(t),corePid=process.pid,oldHost=f.host,oldBroker=f.broker,oldEpoch=oldHost.ownerEpoch,marker=path.join(f.cwd,"recovered-writer");
  const request={idempotencyKey:"crash-recovery",command:command("const fs=require('node:fs');fs.appendFileSync(process.argv[1],'start\\n');setInterval(()=>fs.appendFileSync(process.argv[1],'tick\\n'),20)",[marker]),timeoutMs:15000};
  const started=await f.call("full.job.start",request),jobId=started.job.jobId;
  await until(()=>exists(marker));
  const guarded=await f.readGuard(),init=await taskIdentity(guarded.identity.pid);
  assert.equal(init.birth,guarded.identity.birth);
  const guardian=await taskIdentity(init.parent);
  assert.equal(guardian.parent,corePid);assert.equal(await fs.readlink("/proc/"+guardian.pid+"/exe"),f.native);
  killExact(await taskIdentity(oldHost.processId));await bounded(oldHost.exited);
  killExact(guardian);
  await until(()=>f.scheduler.snapshot().fullResources.quarantined>0);
  assert.equal(await oldBroker.close(),false,"lost host settlement retains the original lease");
  assert.equal(f.scheduler.snapshot().fullResources.active,1);
  assert.equal(f.broker.blocksLegacyEffects(),true);
  await f.bootHost();await f.bootBroker();
  assert.equal(process.pid,corePid);assert.notEqual(f.host.ownerEpoch,oldEpoch);
  const recovered=await f.call("full.job.status",{jobId});
  assert.equal(recovered.job.state,"outcome-unknown");assert.equal(recovered.job.stopConfirmed,true);
  assert.equal(recovered.job.exitCode,undefined);assert.equal(recovered.job.ownerEpoch,oldEpoch);assert.ok(recovered.job.recoveredAt);
  assert.equal(recovered.liveOwner,false);
  assert.equal((await f.host.request(RESOURCE_HEALTH_OPERATION,{})).unresolved,0);
  assert.equal(f.scheduler.snapshot().fullResources.active,0);assert.equal(f.broker.blocksLegacyEffects(),false);
  assert.equal((await f.call("full.job.start",request)).disposition,"retry");
  const output=await fs.readFile(marker,"utf8");assert.equal(output.split("start\n").length-1,1);await pause(150);assert.equal(await fs.readFile(marker,"utf8"),output);
  const next=await f.call("full.job.start",{idempotencyKey:"after-recovery",command:command("process.exit(0)"),timeoutMs:5000});
  await until(async()=>jobIsSettled((await f.call("full.job.status",{jobId:next.job.jobId})).job));
});
