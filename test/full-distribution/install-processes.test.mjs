import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {fork} from "node:child_process";
import {fileURLToPath,pathToFileURL} from "node:url";
import {generateKeyPairSync,sign,createHash} from "node:crypto";
import {resolveFullMod} from "../../cli/mod-loader.mjs";

const hash=bytes=>createHash("sha256").update(bytes).digest("hex");
const deferred=()=>{let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b;});promise.catch(()=>{});return {promise,resolve,reject};};
async function bounded(promise,label,ms=15000){
  let timer;
  try{return await Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error(label+" deadline")),ms);})]);}
  finally{clearTimeout(timer);}
}
function archive(entries){
  const blocks=[];
  for(const [name,body] of entries){
    const header=Buffer.alloc(512),put=(start,size,text)=>header.write(text,start,size,"ascii");
    const octal=(start,size,value)=>put(start,size,value.toString(8).padStart(size-1,"0")+"\0");
    put(0,100,name);octal(100,8,0o600);octal(108,8,0);octal(116,8,0);
    octal(124,12,body.length);octal(136,12,0);header.fill(32,148,156);
    put(156,1,"0");put(257,6,"ustar\0");put(263,2,"00");
    put(148,8,header.reduce((sum,value)=>sum+value,0).toString(8).padStart(6,"0")+"\0 ");
    blocks.push(header,body,Buffer.alloc((512-body.length%512)%512));
  }
  return Buffer.concat([...blocks,Buffer.alloc(1024)]);
}
// A fixture-only wrapper pauses after an actual staged file write. The loader,
// signature validation, extraction, final marker and publication are unchanged.
// The parent kills a real OS process while its own incomplete stage is on disk.
const installerSource=String.raw`
const fs=require("node:fs/promises"),path=require("node:path");
const send=value=>new Promise((resolve,reject)=>process.send(value,error=>error?reject(error):resolve()));
(async()=>{
  const fixture=JSON.parse(await fs.readFile(process.argv[2],"utf8")),mode=process.argv[3];
  const originalWrite=fs.writeFile;
  let held=false;
  if(mode==="hold"){
    fs.writeFile=async(...args)=>{
      const result=await originalWrite(...args),file=String(args[0]);
      if(!held&&path.basename(file)==="barrier.bin"&&path.basename(path.dirname(file))==="runtime"&&path.basename(path.dirname(path.dirname(file))).startsWith(".stage-")){
        held=true;
        const release=new Promise(resolve=>{
          const receive=message=>{if(message?.kind==="release"){process.off("message",receive);resolve();}};
          process.on("message",receive);
        });
        await send({kind:"staged",pid:process.pid,stage:path.dirname(path.dirname(file))});
        await release;
      }
      return result;
    };
    require("node:module").syncBuiltinESMExports();
  }
  const {resolveFullMod}=await import(fixture.loader);
  const result=await resolveFullMod({...fixture.options,trustedKeys:new Map(fixture.trustedKeys),
    ...(mode==="hold"?{provider:async()=>({envelope:fixture.envelope,artifact:await fs.readFile(fixture.archive)})}:{})});
  await send({kind:"result",pid:process.pid,ok:result.ok,reason:result.reason??null,
    artifactId:result.artifact?.artifactId??null,directory:result.artifact?.directory??null,
    executablePath:result.artifact?.executablePath??null});
  process.disconnect();
})().catch(async error=>{
  try{await send({kind:"failure",code:error.code??"fixture_child_failed",message:error.message});}catch{}
  process.exitCode=1;process.disconnect?.();
});
`;
async function fixture(t){
  const root=await fs.mkdtemp(path.join(os.tmpdir(),"full-install-processes-")),children=[];
  t.after(async()=>{
    for(const item of children)if(item.child.exitCode===null&&item.child.signalCode===null)item.child.kill("SIGKILL");
    await Promise.all(children.map(item=>bounded(item.exited.promise,"fixture child teardown",5000).catch(()=>{})));
    await fs.rm(root,{recursive:true,force:true,maxRetries:3,retryDelay:100});
  });
  const bytes=archive([
    ["runtime/entry.mjs",Buffer.from("export const installed = 'verified';\n")],
    ["runtime/before.bin",Buffer.alloc(1024*1024,0x31)],
    ["runtime/barrier.bin",Buffer.alloc(1024*1024,0x72)],
    ["runtime/after.txt",Buffer.from("must exist only in a complete published tree\n")]
  ]);
  const keys=generateKeyPairSync("ed25519"),key=keys.publicKey.export({type:"spki",format:"pem"});
  const manifest={packageName:"@anusornneal/chat-relay-mod-full",apiVersion:1,version:"1.0.0",coreVersions:["1.9.0"],
    platform:process.platform,arch:process.arch,sha256:hash(bytes),sizeBytes:bytes.length,capabilities:["full.sessions"],
    entrypoint:"runtime/entry.mjs",schema:{minReadable:0,maxReadable:2,writeVersion:2}};
  const payload=Buffer.from(JSON.stringify(manifest)),envelope={keyId:"fixture",payload:payload.toString("base64"),signature:sign(null,payload,keys.privateKey).toString("base64")};
  const options={full:true,cacheRoot:path.join(root,"cache"),requestedVersion:"1.0.0",coreVersion:"1.9.0",
    platform:process.platform,arch:process.arch,schemaVersion:1,supportedCapabilities:["full.sessions"]};
  const program=path.join(root,"installer.cjs"),configuration=path.join(root,"fixture.json"),archivePath=path.join(root,"artifact.tar");
  await fs.writeFile(program,installerSource);await fs.writeFile(archivePath,bytes);
  await fs.writeFile(configuration,JSON.stringify({loader:pathToFileURL(fileURLToPath(new URL("../../cli/mod-loader.mjs",import.meta.url))).href,
    options,trustedKeys:[["fixture",key]],envelope,archive:archivePath}));
  function start(mode="hold"){
    const staged=deferred(),result=deferred(),exited=deferred();
    const child=fork(program,[configuration,mode],{execArgv:[],stdio:["ignore","ignore","pipe","ipc"],windowsHide:true});
    let errorText="",hasStage=false,hasResult=false;
    child.stderr.on("data",chunk=>{errorText=(errorText+chunk).slice(-4096);});
    child.on("message",message=>{
      if(message?.kind==="staged"){hasStage=true;staged.resolve(message);}
      if(message?.kind==="result"){hasResult=true;result.resolve(message);}
      if(message?.kind==="failure"){const error=new Error(message.code+": "+message.message);staged.reject(error);result.reject(error);}
    });
    child.once("error",error=>{staged.reject(error);result.reject(error);});
    child.once("exit",(code,signal)=>{
      exited.resolve({code,signal});
      if(!hasStage)staged.reject(new Error("installer exited before stage: "+errorText));
      if(!hasResult)result.reject(new Error("installer exited before result: "+errorText));
    });
    const item={child,staged,result,exited};children.push(item);return item;
  }
  async function stage(item){
    const observed=await bounded(item.staged.promise,"actual staged write");
    assert.equal(observed.pid,item.child.pid);
    assert.equal(path.dirname(observed.stage),await fs.realpath(options.cacheRoot));
    assert.match(path.basename(observed.stage),/^\.stage-/);
    assert.equal((await fs.stat(path.join(observed.stage,"runtime","barrier.bin"))).size,1024*1024);
    await assert.rejects(fs.stat(path.join(observed.stage,"runtime","after.txt")),{code:"ENOENT"});
    await assert.rejects(fs.stat(path.join(observed.stage,"complete.json")),{code:"ENOENT"});
    return observed.stage;
  }
  async function release(items){
    await Promise.all(items.map(item=>new Promise((resolve,reject)=>item.child.send({kind:"release"},error=>error?reject(error):resolve()))));
    const outcomes=await bounded(Promise.all(items.map(item=>item.result.promise)),"parallel publication",20000);
    const exits=await Promise.all(items.map(item=>bounded(item.exited.promise,"installer exit")));
    assert.ok(exits.every(exit=>exit.code===0&&exit.signal===null),JSON.stringify(exits));
    assert.ok(outcomes.every(outcome=>outcome.ok===true),JSON.stringify(outcomes));
    assert.equal(new Set(outcomes.map(outcome=>outcome.directory)).size,1);
    return outcomes;
  }
  async function offline(){
    const item=start("offline"),outcome=await bounded(item.result.promise,"offline installer");
    assert.deepEqual(await bounded(item.exited.promise,"offline exit"),{code:0,signal:null});
    return outcome;
  }
  return {root,options:{...options,trustedKeys:new Map([["fixture",key]])},start,stage,release,offline};
}

test("independent Node installers race publication and all resolve one complete verified cache entry",{timeout:45000},async t=>{
  const f=await fixture(t),installers=Array.from({length:3},()=>f.start());
  const stages=await Promise.all(installers.map(item=>f.stage(item)));
  assert.equal(new Set(installers.map(item=>item.child.pid)).size,3);
  assert.equal(new Set(stages).size,3,"each OS process must own a different real stage");
  assert.equal((await resolveFullMod(f.options)).reason,"full_cache_missing","incomplete stages are never an offline cache entry");
  const outcomes=await f.release(installers),directory=outcomes[0].directory;
  assert.deepEqual(await fs.readdir(f.options.cacheRoot),[outcomes[0].artifactId]);
  assert.equal(await fs.readFile(path.join(directory,"runtime","after.txt"),"utf8"),"must exist only in a complete published tree\n");
  const offline=await f.offline();assert.equal(offline.ok,true);
  assert.equal(offline.artifactId,outcomes[0].artifactId);assert.equal(offline.directory,directory);
});

test("killing an actual installer before commit leaves an ignored partial stage while other processes safely publish",{timeout:45000},async t=>{
  const f=await fixture(t),victim=f.start(),orphan=await f.stage(victim);
  assert.equal(victim.child.kill("SIGKILL"),true);
  const stopped=await bounded(victim.exited.promise,"killed installer exit");
  assert.ok(stopped.code!==0||stopped.signal!==null,"the owner must actually exit without a successful commit");
  assert.equal((await resolveFullMod(f.options)).reason,"full_cache_missing");
  assert.deepEqual(await fs.readdir(f.options.cacheRoot),[path.basename(orphan)]);
  const peers=Array.from({length:3},()=>f.start());
  await Promise.all(peers.map(item=>f.stage(item)));
  const outcomes=await f.release(peers);
  const names=await fs.readdir(f.options.cacheRoot);
  assert.deepEqual(names.filter(name=>/^[a-f0-9]{64}$/.test(name)),[outcomes[0].artifactId]);
  assert.deepEqual(names.filter(name=>name.startsWith(".stage-")),[path.basename(orphan)]);
  await assert.rejects(fs.stat(path.join(orphan,"complete.json")),{code:"ENOENT"});
  assert.equal((await fs.stat(path.join(orphan,"runtime","barrier.bin"))).size,1024*1024);
  const offline=await f.offline();assert.equal(offline.ok,true);
  assert.equal(offline.artifactId,outcomes[0].artifactId);
  assert.equal(await fs.readFile(offline.executablePath,"utf8"),"export const installed = 'verified';\n");
});
