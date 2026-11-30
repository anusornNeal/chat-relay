import test,{before,after} from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {execFileSync,spawn} from "node:child_process";
import {fileURLToPath} from "node:url";
import {launchNativeJob,prepareNativeRecovery,reconcileNativeJob,createNativeJobProvider} from "../../agent/full-native-job.mjs";

const linux=process.platform==="linux",pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
let root,helper,signaler;
const gcc=["-std=c11","-O2","-Wall","-Wextra","-Werror","-D_FORTIFY_SOURCE=2","-fstack-protector-strong","-fPIE","-pie","-Wl,-z,relro,-z,now"];
before(async()=>{
  if(!linux)return;
  root=await fs.mkdtemp(path.join(os.tmpdir(),"relay-linux-\u0e17 \u{1f680}-"));
  helper=path.join(root,"relay-full-job");signaler=path.join(root,"pidfd-fixture");
  execFileSync("gcc",[...gcc,fileURLToPath(new URL("../../packages/full-runtime/src/resources/linux-job.c",import.meta.url)),"-o",helper],{timeout:120000});
  execFileSync("gcc",[...gcc,fileURLToPath(new URL("./linux-pidfd-fixture.c",import.meta.url)),"-o",signaler],{timeout:120000});
});
after(async()=>{if(root)await fs.rm(root,{recursive:true,force:true});});
const bounded=async(promise,ms=7000)=>{let timer;try{return await Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error("fixture deadline")),ms);})]);}finally{clearTimeout(timer);}};
async function exists(file){try{await fs.stat(file);return true;}catch(error){if(error.code==="ENOENT")return false;throw error;}}
async function until(check,ms=5000){const deadline=performance.now()+ms;while(performance.now()<deadline){const value=await check();if(value)return value;await pause(25);}throw Error("fixture condition deadline");}
async function stable(file){const size=(await fs.stat(file)).size;await pause(200);assert.equal((await fs.stat(file)).size,size);}
function launch(t,script,args=[],options={}){
  const job=launchNativeJob(helper,process.execPath,["--eval",script,...args],{cwd:root,timeoutMs:10000,...options});
  t.after(async()=>{if(!job.settled)job.force();await bounded(job.completion);});
  return job;
}
async function guard(){const descriptor=await prepareNativeRecovery(root);return {descriptor,file:path.join(root,"native-jobs",descriptor.token+".guard")};}
function raw(t,script,args=[],{file,timeoutMs=10000,pauseOnReady=false}={}){
  const child=spawn(helper,[...(file?["--guard",file]:[]),String(timeoutMs),process.execPath,"--eval",script,...args],{cwd:root,stdio:["pipe","pipe","pipe"]});
  let buffer=Buffer.alloc(0),readyResolve,readyReject,closeResolve,identity=null,final=null,outputBytes=0;
  const ready=new Promise((resolve,reject)=>{readyResolve=resolve;readyReject=reject;});ready.catch(()=>{});
  const closed=new Promise(resolve=>{closeResolve=resolve;});
  child.stdin.on("error",()=>{});child.stderr.resume();
  child.stdout.on("data",data=>{
    buffer=Buffer.concat([buffer,data]);
    while(buffer.length>=4){
      const n=buffer.readUInt32LE(0);assert.ok(n>=1&&n<=8193);
      if(buffer.length<n+4)break;
      const item=buffer.subarray(4,n+4);buffer=buffer.subarray(n+4);
      if(item[0]===82){identity={pid:item.readUInt32LE(1),birth:item.readBigUInt64LE(5).toString()};readyResolve(identity);if(pauseOnReady)child.stdout.pause();}
      if(item[0]===70)final={reason:item[1],exitCode:item.readUInt32LE(2)};
      if(item[0]===79||item[0]===69)outputBytes+=item.length-1;
    }
  });
  child.once("error",readyReject);
  child.once("close",(code,signal)=>{if(!identity)readyReject(Error("helper closed before ready"));closeResolve({code,signal});});
  t.after(async()=>{child.stdout.resume();if(child.exitCode===null&&child.signalCode===null)child.kill("SIGKILL");await bounded(closed);});
  return {child,ready,closed,get final(){return final;},get outputBytes(){return outputBytes;}};
}
const writer="const fs=require('node:fs');fs.appendFileSync(process.argv[1],'x');setInterval(()=>fs.appendFileSync(process.argv[1],'x'),20)";
const launcher="const fs=require('node:fs'),cp=require('node:child_process');const middle=\"require('node:child_process').spawn(process.execPath,['--eval',process.argv[1],process.argv[2]],{detached:true,stdio:'ignore'}).unref()\";cp.spawn(process.execPath,['--eval',middle,process.argv[1],process.argv[2]],{detached:true,stdio:'ignore'}).unref();";
const waitRoot=launcher+"setInterval(()=>{},1000);";
const quote=value=>"'"+value.replaceAll("'","'\\''")+"'";

test("Linux namespace provider preserves argv, UID, cwd and Unicode output; private output cannot forge proof",{skip:!linux,timeout:15000},async t=>{
  const argument="Thai \u0e17\u0e14\u0e2a\u0e2d\u0e1a \u{1f680} 'quotes' \"double\"\nnext";
  const script="const fs=require('node:fs');process.stdout.write(JSON.stringify({argument:process.argv[1],cwd:process.cwd(),uid:process.getuid(),pid:process.pid,procPid:Number(fs.readFileSync('/proc/self/stat','utf8').split(' ')[0]),procStatus:fs.readFileSync('/proc/self/status','utf8').split('\\n').find(line=>line.startsWith('NSpid:'))}));process.stderr.write(process.argv[1]);process.exitCode=17";
  const job=launch(t,script,[argument]),identity=await job.ready,done=await bounded(job.completion);
  assert.equal(identity.scheme,"linux-pidns-init-starttime");assert.equal(done.treeStopped,true);assert.equal(done.reason,"exited");assert.equal(done.exitCode,17);
  const rows=job.read().chunks;
  const observed=JSON.parse(rows.filter(r=>r.stream==="stdout").map(r=>r.text).join(""));
  assert.equal(observed.argument,argument);assert.equal(observed.cwd,root);assert.equal(observed.uid,process.getuid());
  assert.equal(observed.pid,observed.procPid,"payload procfs must use its own PID namespace");
  assert.deepEqual(observed.procStatus.trim().split(/\s+/).slice(1),[String(observed.pid)]);
  assert.notEqual(observed.pid,identity.pid,"guardian identity remains in the parent observer namespace");
  assert.equal(rows.filter(r=>r.stream==="stderr").map(r=>r.text).join(""),argument);
  const forged=launch(t,"process.stdout.write(Buffer.from([6,0,0,0,70,0,0,0,0,0]));process.stdout.write('x'.repeat(350000));process.exitCode=9");
  assert.equal((await bounded(forged.completion)).exitCode,9);
  assert.equal(forged.read().truncated,true);assert.ok(Buffer.byteLength(JSON.stringify(forged.read()))<60000);
  const inherited=launchNativeJob(helper,signaler,["--sigpipe-default"],{cwd:root,timeoutMs:3000});
  t.after(async()=>{if(!inherited.settled)inherited.force();await bounded(inherited.completion);});
  const signalState=await bounded(inherited.completion);assert.equal(signalState.treeStopped,true);assert.equal(signalState.exitCode,0,"ordinary payload must receive default SIGPIPE");
});

test("Linux natural root exit terminates double-fork setsid writers before tree proof",{skip:!linux,timeout:12000},async t=>{
  const marker=path.join(root,"natural-writer");
  const job=launch(t,launcher+"const timer=setInterval(()=>{if(fs.existsSync(process.argv[2])){clearInterval(timer);process.exit(19);}},10)",[writer,marker]);
  const done=await bounded(job.completion);
  assert.equal(done.treeStopped,true);assert.equal(done.reason,"exited");assert.equal(done.exitCode,19);
  await stable(marker);
});

test("Linux cancellation, deadline and Core stdin EOF stop every namespace descendant",{skip:!linux,timeout:22000},async t=>{
  for(const reason of ["cancelled","timed-out"]){
    const marker=path.join(root,reason),job=launch(t,waitRoot,[writer,marker],{timeoutMs:reason==="timed-out"?1200:10000});
    await job.ready;await until(()=>exists(marker));if(reason==="cancelled")job.cancel();
    const done=await bounded(job.completion);assert.equal(done.treeStopped,true);assert.equal(done.reason,reason);await stable(marker);
  }
  const marker=path.join(root,"core-eof"),g=await guard(),job=raw(t,waitRoot,[writer,marker],{file:g.file});
  await job.ready;await until(()=>exists(marker));job.child.stdin.end();
  assert.deepEqual(await bounded(job.closed),{code:0,signal:null});assert.equal(job.final.reason,1);await stable(marker);
  const recovered=await reconcileNativeJob(helper,root,g.descriptor);
  assert.equal(recovered.treeStopped,true);assert.equal(recovered.reason,"cancelled");
});

test("Linux guardian SIGKILL uses armed init death and recovery preserves unknown command result",{skip:!linux,timeout:15000},async t=>{
  const marker=path.join(root,"guardian-crash"),g=await guard(),job=raw(t,waitRoot,[writer,marker],{file:g.file});
  await job.ready;await until(()=>exists(marker));
  assert.equal((await reconcileNativeJob(helper,root,g.descriptor)).treeStopped,false,"exclusive guard must remain unavailable while guardian lives");
  job.child.kill("SIGKILL");
  assert.deepEqual(await bounded(job.closed),{code:null,signal:"SIGKILL"});
  assert.equal(job.final,null,"a killed guardian cannot send an observed completion");
  const proof=await until(async()=>{const value=await reconcileNativeJob(helper,root,g.descriptor);return value.treeStopped?value:false;});
  assert.equal(proof.reason,"outcome-unknown");assert.equal(proof.exitCode,undefined);
  await stable(marker);
});

test("Linux trusted init crash yields stopped unknown, never successful exit or user cancellation",{skip:!linux,timeout:12000},async t=>{
  const marker=path.join(root,"init-crash"),g=await guard(),job=launch(t,waitRoot,[writer,marker],{guardPath:g.file});
  const identity=await job.ready;await until(()=>exists(marker));
  execFileSync(signaler,[String(identity.pid),identity.birth],{timeout:5000});
  const done=await bounded(job.completion);
  assert.equal(done.treeStopped,true);assert.equal(done.reason,"outcome-unknown");assert.equal(done.exitCode,undefined);await stable(marker);
  const proof=await reconcileNativeJob(helper,root,g.descriptor);
  assert.equal(proof.treeStopped,true);assert.equal(proof.reason,"outcome-unknown");assert.equal(proof.exitCode,undefined);
});

test("Linux bounded output backpressure does not prevent timeout or namespace termination",{skip:!linux,timeout:15000},async t=>{
  const marker=path.join(root,"slow-reader");
  const flood=waitRoot+"const chunk=Buffer.alloc(65536,120);function pump(){while(process.stdout.write(chunk)){};}process.stdout.on('drain',pump);pump();";
  const job=raw(t,flood,[writer,marker],{timeoutMs:1200,pauseOnReady:true});
  await job.ready;await until(()=>exists(marker));await pause(1600);
  await stable(marker);
  job.child.stdout.resume();
  assert.deepEqual(await bounded(job.closed),{code:0,signal:null});
  assert.equal(job.final.reason,2);assert.ok(job.outputBytes>8192);
});

test("Linux prelaunch tombstone fences delayed helpers; malformed and wrong-observer guards never release",{skip:!linux,timeout:15000},async t=>{
  const g=await guard(),proof=await reconcileNativeJob(helper,root,g.descriptor);
  assert.equal(proof.treeStopped,true);assert.equal(proof.reason,"cancelled");
  const marker=path.join(root,"forbidden-late"),late=launch(t,"require('node:fs').writeFileSync(process.argv[1],'bad')",[marker],{guardPath:g.file});
  await assert.rejects(late.ready);assert.equal((await bounded(late.completion)).treeStopped,false);assert.equal(await exists(marker),false);
  for(const variant of ["missing","short","magic","boot","namespace","protocol"]){
    const item=await guard();
    if(variant==="missing")await fs.unlink(item.file);
    else if(variant==="short")await fs.writeFile(item.file,Buffer.alloc(8));
    else if(variant==="protocol")item.descriptor={...item.descriptor,protocol:"windows-job-guard-v1"};
    else{
      const bytes=await fs.readFile(item.file);
      if(variant==="magic")bytes[0]=0;
      else{
        bytes[8]=1;bytes.writeUInt32LE(process.pid,130);bytes.writeBigUInt64LE(1n,134);bytes.writeBigUInt64LE(1n,150);
        const boot=(await fs.readFile("/proc/sys/kernel/random/boot_id","utf8")).trim();bytes.write(boot,78,"ascii");
        const ns=await fs.stat("/proc/self/ns/pid",{bigint:true});bytes.writeBigUInt64LE(ns.dev,114);bytes.writeBigUInt64LE(ns.ino,122);
        if(variant==="boot")bytes[78]=bytes[78]===48?49:48;else bytes.writeBigUInt64LE(ns.ino+1n,122);
      }
      await fs.writeFile(item.file,bytes);
    }
    assert.equal((await reconcileNativeJob(helper,root,item.descriptor)).treeStopped,false,variant);
  }
});

test("Linux guardian crash at the launch boundary fences a delayed retry without assuming an exit result",{skip:!linux,timeout:12000},async t=>{
  const g=await guard(),marker=path.join(root,"early-crash");
  const job=raw(t,"require('node:fs').appendFileSync(process.argv[1],'once');setInterval(()=>{},1000)",[marker],{file:g.file});
  job.child.kill("SIGKILL");await bounded(job.closed);
  const proof=await until(async()=>{const result=await reconcileNativeJob(helper,root,g.descriptor);return result.treeStopped?result:false;});
  assert.ok(["cancelled","outcome-unknown"].includes(proof.reason));
  assert.notEqual(proof.reason,"exited");
  const before=await exists(marker)?await fs.readFile(marker,"utf8"):null;
  const late=launch(t,"require('node:fs').appendFileSync(process.argv[1],'replayed')",[marker],{guardPath:g.file});
  await assert.rejects(late.ready);assert.equal((await bounded(late.completion)).treeStopped,false);
  assert.equal(await exists(marker)?await fs.readFile(marker,"utf8"):null,before);
});

test("Linux recovery observes a synthetic reused-PID guard without signaling the replacement task",{skip:!linux,timeout:12000},async t=>{
  const g=await guard(),job=launch(t,"process.exit(0)",[],{guardPath:g.file});
  assert.equal((await bounded(job.completion)).treeStopped,true);
  const marker=path.join(root,"unrelated-writer");
  const unrelated=spawn(process.execPath,["--eval",writer,marker],{stdio:"ignore"});
  const closed=new Promise(resolve=>unrelated.once("close",resolve));
  t.after(async()=>{if(unrelated.exitCode===null&&unrelated.signalCode===null)unrelated.kill();await bounded(closed);});
  await until(()=>exists(marker));
  const stat=await fs.readFile("/proc/"+unrelated.pid+"/stat","utf8");
  const birth=BigInt(stat.slice(stat.lastIndexOf(")")+2).split(" ")[19]);
  const bytes=await fs.readFile(g.file);
  // Deterministic identity fixture: actual kernel PID reuse is not forced and
  // no host pid_max/ns_last_pid setting is touched. The original namespace
  // record is real; only the stale observer PID/starttime pair is substituted.
  bytes[8]=1;bytes[9]=255;bytes.writeUInt32LE(unrelated.pid,130);bytes.writeBigUInt64LE(birth+1n,134);
  await fs.writeFile(g.file,bytes);
  const proof=await reconcileNativeJob(helper,root,g.descriptor);
  assert.equal(proof.treeStopped,true);assert.equal(proof.reason,"outcome-unknown");assert.equal(proof.exitCode,undefined);
  const size=(await fs.stat(marker)).size;await pause(100);
  assert.ok((await fs.stat(marker)).size>size,"replacement task must remain alive");
  assert.equal(unrelated.exitCode,null);assert.equal(unrelated.signalCode,null);
});

test("Linux actual capability probe and shell provider launch work from a Unicode artifact directory",{skip:!linux,timeout:15000},async t=>{
  const artifactRoot=path.join(root,"artifact \u0e17"),native=path.join(artifactRoot,"native","relay-full-job"),cwd=path.join(artifactRoot,"workspace ' \u{1f680}");
  await fs.mkdir(path.dirname(native),{recursive:true});await fs.mkdir(cwd);await fs.copyFile(helper,native);await fs.chmod(native,0o755);
  const artifact={artifactId:"a".repeat(64),executablePath:path.join(artifactRoot,"packages","full-runtime","src","host","bootstrap.mjs"),capabilities:["full.jobs","full.jobs.recovery"]};
  const provider=await createNativeJobProvider({artifact,recoveryDirectory:root});assert.ok(provider);
  assert.equal(provider.containment,"linux-pid-namespace");
  const value="Thai \u0e17 \u{1f680}\nquoted ' \"";
  const command=quote(process.execPath)+" --eval "+quote("process.stdout.write(process.argv[1]);process.stderr.write(process.cwd())")+" "+quote(value);
  const descriptor=await provider.prepare(),job=await provider.launch(command,cwd,5000,descriptor);
  t.after(async()=>{if(!job.settled)job.force();await bounded(job.completion);});
  assert.equal((await bounded(job.completion)).treeStopped,true);
  const output=job.read().chunks;assert.equal(output.filter(x=>x.stream==="stdout").map(x=>x.text).join(""),value);
  assert.equal(output.filter(x=>x.stream==="stderr").map(x=>x.text).join(""),cwd);
  const receipt=await provider.recover(descriptor);assert.equal(receipt.treeStopped,true);assert.equal(receipt.exitCode,0);
  await provider.discard(descriptor);
  assert.equal(await createNativeJobProvider({artifact,platform:"darwin"}),null);
  await fs.rename(native,native+".unavailable");
  assert.equal(await createNativeJobProvider({artifact}),null);
});
