import test,{before,after} from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {execFileSync,spawn} from "node:child_process";
import {fileURLToPath} from "node:url";
import {launchNativeJob,prepareNativeRecovery,reconcileNativeJob} from "../../agent/full-native-job.mjs";
import {createRemoteJobBroker} from "../../agent/full-job-broker.mjs";
import {CapabilityScheduler} from "../../agent/capability-scheduler.mjs";
import {FullContractError} from "../../packages/full-contracts/index.mjs";
import {JOB_BROKER_OPERATION,RESOURCE_HEALTH_OPERATION} from "../../packages/full-contracts/remote-session.mjs";
const windows=process.platform==="win32";
const pause=ms=>new Promise(r=>setTimeout(r,ms));
let root,helper;
before(async()=>{
  if(!windows)return;
  root=await fs.mkdtemp(path.join(os.tmpdir(),"relay-native-job-"));
  helper=path.join(root,"job.exe");
  execFileSync("rustc",["--edition=2021","-C","opt-level=s","-C","panic=abort",fileURLToPath(new URL("../../packages/full-runtime/src/resources/windows-job.rs",import.meta.url)),"-o",helper],{timeout:120000,windowsHide:true});
});
after(async()=>{if(root)await fs.rm(root,{recursive:true,force:true,maxRetries:4,retryDelay:100});});
const launch=(script,args=[],timeoutMs=10000)=>launchNativeJob(helper,process.execPath,["--eval",script,...args],{cwd:root,timeoutMs});
async function exists(file){try{await fs.access(file);return true;}catch{return false;}}
async function waitFor(fn,ms=5000){const end=Date.now()+ms;while(Date.now()<end){if(await fn())return;await pause(40);}throw Error("fixture timed out");}

test("native job proves tree empty and preserves output, argv and root exit code",{skip:!windows},async()=>{
  const argument='quoted " Unicode 日本語 \\';
  const p=launch("process.stdout.write(process.argv[1]);process.stderr.write('stderr');process.exitCode=17;",[argument]);
  const identity=await p.ready;
  const final=await p.completion;
  assert.equal(final.treeStopped,true,JSON.stringify(final));assert.equal(final.exitCode,17);
  assert.deepEqual(final.identity,identity);assert.equal(identity.scheme,"windows-filetime");
  const rows=p.read().chunks;
  assert.equal(rows.filter(x=>x.stream==="stdout").map(x=>x.text).join(""),argument);
  assert.equal(rows.filter(x=>x.stream==="stderr").map(x=>x.text).join(""),"stderr");
});

test("root exit does not release a job while a detached descendant is alive",{skip:!windows},async()=>{
  const marker=path.join(root,"normal-child.txt");
  const descendant="setTimeout(()=>require('node:fs').writeFileSync(process.argv[1],'complete'),650)";
  const parent="require('node:child_process').spawn(process.execPath,['--eval',process.argv[1],process.argv[2]],{detached:true,stdio:'ignore'}).unref()";
  const p=launch(parent,[descendant,marker]);
  await p.ready;
  assert.equal((await p.completion).treeStopped,true);
  assert.equal(await fs.readFile(marker,"utf8"),"complete");
});

test("cancel and deadline kill descendants before native stop proof",{skip:!windows},async()=>{
  const descendant="const fs=require('node:fs');setInterval(()=>fs.appendFileSync(process.argv[1],'x'),50)";
  const parent="require('node:child_process').spawn(process.execPath,['--eval',process.argv[1],process.argv[2]],{detached:true,stdio:'ignore'}).unref()";
  for(const mode of ["cancelled","timed-out"]){
    const marker=path.join(root,mode+".txt");
    const p=launch(parent,[descendant,marker],mode==="timed-out"?1400:10000);
    await p.ready;await waitFor(()=>exists(marker));
    if(mode==="cancelled")p.cancel();
    const final=await p.completion;
    assert.equal(final.treeStopped,true,JSON.stringify(final));assert.equal(final.reason,mode);
    const size=(await fs.stat(marker)).size;await pause(250);assert.equal((await fs.stat(marker)).size,size);
  }
});

test("native output cannot impersonate stop proof and retention is bounded",{skip:!windows},async()=>{
  const p=launch("process.stdout.write(Buffer.from([6,0,0,0,70,0,0,0,0,0]));process.stdout.write('z'.repeat(350000));process.exitCode=9");
  const result=await p.completion;
  assert.equal(result.treeStopped,true);assert.equal(result.exitCode,9);
  const page=p.read(0);assert.equal(page.truncated,true);
  assert.ok(Buffer.byteLength(JSON.stringify(page))<60000);
});

test("durable native guard recovers real completion and fences a delayed duplicate launch",{skip:!windows},async()=>{
  const recovery=await prepareNativeRecovery(root),guardPath=path.join(root,"native-jobs",recovery.token+".guard");
  const p=launchNativeJob(helper,process.execPath,["--eval","process.exitCode=17"],{cwd:root,timeoutMs:10000,guardPath});
  assert.equal((await p.completion).treeStopped,true);
  const proof=await reconcileNativeJob(helper,root,recovery);
  assert.equal(proof.treeStopped,true);assert.equal(proof.reason,"exited");assert.equal(proof.exitCode,17);
  const marker=path.join(root,"duplicate-must-not-run.txt");
  const duplicate=launchNativeJob(helper,process.execPath,["--eval","require('node:fs').writeFileSync(process.argv[1],'bad')",marker],{cwd:root,timeoutMs:10000,guardPath});
  await assert.rejects(duplicate.ready);assert.equal((await duplicate.completion).treeStopped,false);
  assert.equal(await exists(marker),false);
});

test("recovery fences reserved but never-launched attempts before any delayed helper can start",{skip:!windows},async()=>{
  const recovery=await prepareNativeRecovery(root),guardPath=path.join(root,"native-jobs",recovery.token+".guard");
  const proof=await reconcileNativeJob(helper,root,recovery);
  assert.equal(proof.treeStopped,true);assert.equal(proof.reason,"cancelled");
  const marker=path.join(root,"late-must-not-run.txt");
  const late=launchNativeJob(helper,process.execPath,["--eval","require('node:fs').writeFileSync(process.argv[1],'bad')",marker],{cwd:root,timeoutMs:10000,guardPath});
  await assert.rejects(late.ready);assert.equal((await late.completion).treeStopped,false);
  assert.equal(await exists(marker),false);
});

test("helper crash recovery cannot release a living writer; exact guard plus kernel observation stops descendants",{skip:!windows},async()=>{
  const recovery=await prepareNativeRecovery(root),guardPath=path.join(root,"native-jobs",recovery.token+".guard"),marker=path.join(root,"crash-writer.txt");
  const writer="const fs=require('node:fs');setInterval(()=>fs.appendFileSync(process.argv[1],'x'),25)";
  const parent="require('node:child_process').spawn(process.execPath,['--eval',process.argv[1],process.argv[2]],{detached:true,stdio:'ignore'}).unref()";
  const p=launchNativeJob(helper,process.execPath,["--eval",parent,writer,marker],{cwd:root,timeoutMs:10000,guardPath});
  await p.ready;await waitFor(()=>exists(marker));
  try{assert.equal((await reconcileNativeJob(helper,root,recovery)).treeStopped,false);}
  finally{p.force();}
  assert.equal((await p.completion).treeStopped,false);
  let proof;
  await waitFor(async()=>{proof=await reconcileNativeJob(helper,root,recovery);return proof.treeStopped;});
  assert.equal(proof.reason,"cancelled");
  const size=(await fs.stat(marker)).size;await pause(200);assert.equal((await fs.stat(marker)).size,size);
});

test("missing or corrupt native guard is unknown, never a stop proof",{skip:!windows},async()=>{
  const missing=await prepareNativeRecovery(root),corrupt=await prepareNativeRecovery(root);
  await fs.rm(path.join(root,"native-jobs",missing.token+".guard"));
  await fs.writeFile(path.join(root,"native-jobs",corrupt.token+".guard"),Buffer.alloc(78));
  assert.equal((await reconcileNativeJob(helper,root,missing)).treeStopped,false);
  assert.equal((await reconcileNativeJob(helper,root,corrupt)).treeStopped,false);
});

test("pre-send host queue rejection leaves no native lease or orphan guard",{skip:!windows},async()=>{
  const artifactRoot=path.join(root,"queue-artifact"),nativePath=path.join(artifactRoot,"native","relay-full-job.exe");
  await fs.mkdir(path.dirname(nativePath),{recursive:true});await fs.copyFile(helper,nativePath);
  const artifact={executablePath:path.join(artifactRoot,"packages","full-runtime","src","host","bootstrap.mjs"),capabilities:["full.jobs","full.jobs.recovery"]};
  const host={ownerEpoch:"queue-epoch",operations:[JOB_BROKER_OPERATION,RESOURCE_HEALTH_OPERATION],
    async request(operation,payload={}){
      if(operation===RESOURCE_HEALTH_OPERATION)return {unresolved:0};
      if(payload.kind==="recovery-list")return {items:[],next:null};
      if(payload.kind==="lookup")return null;
      if(payload.kind==="reserve")throw new FullContractError("full_control_queue_full");
      throw Error("unexpected operation "+operation);
    }
  };
  const scheduler=new CapabilityScheduler({full:true});
  const binding={workspaceId:"queue-workspace",workspaceKind:"git",state:"ready",primaryRootRef:root,rootRef:root};
  const broker=await createRemoteJobBroker({host,artifact,scheduler,terminalEnabled:true,recoveryDirectory:root,workspaceFor:async()=>binding,verifyWorkspace:async()=>root,canonicalKey:async target=>"fs:"+target});
  assert.ok(broker);
  const before=(await fs.readdir(path.join(root,"native-jobs"))).sort();
  const invocation={operation:"full.job.start",principal:{accountId:"owner",agentId:"agent",scopes:["read","write","terminal"]},input:{taskSessionId:"queue-task",idempotencyKey:"queue-rejection",command:"Write-Output 'must-not-launch'",timeoutMs:1000}};
  await assert.rejects(broker.dispatch(invocation,invocation),{code:"full_control_queue_full"});
  assert.equal(scheduler.snapshot().fullResources.active,0);
  assert.equal(broker.blocksLegacyEffects(),false);
  assert.deepEqual((await fs.readdir(path.join(root,"native-jobs"))).sort(),before);
  assert.equal(await broker.close(),true);
});
