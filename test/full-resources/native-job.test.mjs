import {canonicalFixtureDirectory} from "../fixtures/canonical-directory.mjs";
import test,{before,after} from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {execFileSync,spawn} from "node:child_process";
import {fileURLToPath} from "node:url";
import {launchNativeJob,prepareNativeRecovery,reconcileNativeJob,createNativeJobProvider} from "../../agent/full-native-job.mjs";
import {createRemoteJobBroker} from "../../agent/full-job-broker.mjs";
import {CapabilityScheduler} from "../../agent/capability-scheduler.mjs";
import {FullContractError} from "../../packages/full-contracts/index.mjs";
import {JOB_BROKER_OPERATION,RESOURCE_HEALTH_OPERATION} from "../../packages/full-contracts/remote-session.mjs";
const windows=process.platform==="win32";
const pause=ms=>new Promise(r=>setTimeout(r,ms));
let root,helper;
before(async()=>{
  if(!windows)return;
  root=canonicalFixtureDirectory(await fs.mkdtemp(path.join(os.tmpdir(),"relay-native-job-")));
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

test("long native guard paths preserve launch, exclusive ownership, receipts and duplicate fencing",{skip:!windows,timeout:30000},async t=>{
  const directory=path.join(root,"long-guard","workspace-".repeat(8),"state-".repeat(8),"runtime-ท-".repeat(8));
  await fs.mkdir(directory,{recursive:true});
  const recovery=await prepareNativeRecovery(directory),guardPath=path.join(directory,"native-jobs",recovery.token+".guard");
  assert.ok(guardPath.length>300,"exercise an ordinary absolute path beyond MAX_PATH");
  assert.equal(guardPath.startsWith("\\\\?\\"),false,"caller must not need a verbatim path workaround");
  const release=path.join(root,"long-guard-release.txt"),duplicateMarker=path.join(root,"long-guard-duplicate.txt");
  const script="process.stdout.write('long-path');const timer=setInterval(()=>{if(require('node:fs').existsSync(process.argv[1])){clearInterval(timer);process.exitCode=17;}},20)";
  const p=launchNativeJob(helper,process.execPath,["--eval",script,release],{cwd:root,timeoutMs:10000,guardPath});
  let completed=false;
  try{
    await p.ready;
    assert.equal((await reconcileNativeJob(helper,directory,recovery)).treeStopped,false,"a live guard must remain exclusively owned");
    await fs.writeFile(release,"complete");
    const final=await p.completion;completed=true;
    assert.equal(final.treeStopped,true,JSON.stringify(final));assert.equal(final.reason,"exited");assert.equal(final.exitCode,17);
    assert.equal(p.read().chunks.filter(row=>row.stream==="stdout").map(row=>row.text).join(""),"long-path");
    const receipt=await reconcileNativeJob(helper,directory,recovery);
    assert.equal(receipt.treeStopped,true);assert.equal(receipt.reason,"exited");assert.equal(receipt.exitCode,17);
    const duplicate=launchNativeJob(helper,process.execPath,["--eval","require('node:fs').writeFileSync(process.argv[1],'bad')",duplicateMarker],{cwd:root,timeoutMs:10000,guardPath});
    await assert.rejects(duplicate.ready);assert.equal((await duplicate.completion).treeStopped,false);
    assert.equal(await exists(duplicateMarker),false);
    t.diagnostic(JSON.stringify({guardPathUnits:guardPath.length,liveOwnershipPreserved:true,exitCode:17,duplicateFenced:true}));
  }finally{if(!completed){p.force();await p.completion;}}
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
test("native PowerShell provider preserves Unicode command, cwd and text piped into an actual child",{skip:!windows,timeout:30000},async t=>{
  const artifactRoot=path.join(root,"unicode-provider"),nativePath=path.join(artifactRoot,"native","relay-full-job.exe");
  const cwd=path.join(artifactRoot,"\u0e17 \u{1f680} 'workspace'");
  await fs.mkdir(path.dirname(nativePath),{recursive:true});await fs.mkdir(cwd,{recursive:true});
  await fs.copyFile(helper,nativePath);
  const echo=path.join(cwd,"\u0e17 'child'.mjs");
  await fs.writeFile(echo,"let text='';process.stdin.setEncoding('utf8');process.stdin.on('data',part=>text+=part);process.stdin.on('end',()=>process.stdout.write(JSON.stringify({text,cwd:process.cwd()})));","utf8");
  const provider=await createNativeJobProvider({artifact:{
    executablePath:path.join(artifactRoot,"packages","full-runtime","src","host","bootstrap.mjs"),
    capabilities:["full.jobs"]
  }});
  assert.ok(provider,"actual Windows native containment provider must be available");
  const quote=value=>"'"+String(value).replace(/'/g,"''")+"'";
  const text="\u0e17\u0e14\u0e25\u0e2d\u0e07 \u{1f680} 'single' \"double\" \x60literal $()\nsecond line";
  const command="using namespace System.Text\nparam([string]$unicodeValue = "+quote(text)+")\n$unicodeValue | & "+quote(process.execPath)+" "+quote(echo)+"; [Console]::Error.Write($unicodeValue)";
  const job=await provider.launch(command,cwd,15000);
  let completed=false;
  try{
    await job.ready;
    const final=await job.completion;completed=true;
    assert.equal(final.treeStopped,true,JSON.stringify(final));
    assert.equal(final.exitCode,0);
    const rows=job.read().chunks,stdout=rows.filter(row=>row.stream==="stdout").map(row=>row.text).join("");
    const stderr=rows.filter(row=>row.stream==="stderr").map(row=>row.text).join("");
    const result=JSON.parse(stdout.trim());
    assert.equal(result.text,text+"\r\n","PowerShell must not default the native child's stdin to ASCII");
    assert.equal(path.resolve(result.cwd),path.resolve(cwd));
    assert.equal(stderr,text);
    const maximumText="native-max-4000 \u0e17 \u{1f680}",prefix="[Console]::Out.Write("+quote(maximumText)+")\n#";
    const maximumCommand=prefix+"x".repeat(4000-prefix.length);
    assert.equal(maximumCommand.length,4000);
    const maximumJob=await provider.launch(maximumCommand,cwd,15000);
    let maximumDone=false;
    try{
      await maximumJob.ready;
      const maximumResult=await maximumJob.completion;maximumDone=true;
      assert.equal(maximumResult.treeStopped,true,JSON.stringify(maximumResult));
      assert.equal(maximumResult.exitCode,0);
      assert.equal(maximumJob.read().chunks.filter(row=>row.stream==="stdout").map(row=>row.text).join(""),maximumText);
    }finally{if(!maximumDone){maximumJob.force();await maximumJob.completion;}}
    t.diagnostic(JSON.stringify({provider:"Windows native job",unicodeCommand:true,unicodeCwd:true,childPipelineUtf8:true,maxCommandUnits:4000,treeStopped:true}));
  }finally{if(!completed){job.force();await job.completion;}}
});
