import {canonicalFixtureDirectory} from "../fixtures/canonical-directory.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import childProcess from "node:child_process";
import {syncBuiltinESMExports} from "node:module";
import {pathToFileURL} from "node:url";
import {generateKeyPairSync,sign,createHash} from "node:crypto";
import {prepareFullLaunch} from "../../cli/full-launch.mjs";
import {FULL_PREPARATION_TIMEOUT_MS} from "../../cli/full-prepare.mjs";

const hash=value=>createHash("sha256").update(value).digest("hex");
const deferred=()=>{let resolve;const promise=new Promise(yes=>{resolve=yes;});return {promise,resolve};};
const live=child=>child.exitCode===null&&child.signalCode===null;
// Fixture watchdogs remain real even while the product deadline is virtual.
const realSetTimeout=globalThis.setTimeout,realClearTimeout=globalThis.clearTimeout;
const bounded=(promise,label,ms=10000)=>new Promise((resolve,reject)=>{
  const timer=realSetTimeout(()=>reject(Error(label+"_deadline")),ms);
  promise.then(value=>{realClearTimeout(timer);resolve(value);},error=>{realClearTimeout(timer);reject(error);});
});
function archive(entries){
  const blocks=[];
  for(const [name,body] of entries){
    const header=Buffer.alloc(512),put=(offset,size,value)=>header.write(value,offset,size,"ascii");
    const octal=(offset,size,value)=>put(offset,size,value.toString(8).padStart(size-1,"0")+"\0");
    put(0,100,name);octal(100,8,0o600);octal(108,8,0);octal(116,8,0);
    octal(124,12,body.length);octal(136,12,0);header.fill(32,148,156);
    put(156,1,"0");put(257,6,"ustar\0");put(263,2,"00");
    put(148,8,header.reduce((sum,value)=>sum+value,0).toString(8).padStart(6,"0")+"\0 ");
    blocks.push(header,body,Buffer.alloc((512-body.length%512)%512));
  }
  return Buffer.concat([...blocks,Buffer.alloc(1024)]);
}
async function fixture(t,{holdRequests=false}={}){
  const root=canonicalFixtureDirectory(await fs.mkdtemp(path.join(os.tmpdir(),"full-preparation-")));
  const children=[],waiters=[];
  let forkSpy;
  t.after(async()=>{
    forkSpy?.mock.restore();syncBuiltinESMExports();
    const cleanup=await Promise.allSettled(children.map(async item=>{
      if(live(item.child))item.child.kill("SIGKILL");
      // All stdio is ignored and the helper cannot spawn children. Actual OS
      // exit plus IPC disconnect also proves fixture cleanup when the parent
      // deliberately disconnected and Node does not emit aggregate close.
      await bounded(Promise.all([item.exited,item.disconnected]),"owned_preparer_exit_and_ipc");
      assert.ok(item.processExit&&item.disconnectObserved,"actual owned process and IPC closure must be observed");
    }));
    const failures=cleanup.filter(value=>value.status==="rejected").map(value=>value.reason);
    if(!failures.length)await fs.rm(root,{recursive:true,force:true,maxRetries:3,retryDelay:100});
    t.diagnostic(JSON.stringify({ownedPreparers:children.length,
      exitedPreparers:children.filter(item=>item.processExit).length,disconnectedPreparers:children.filter(item=>item.disconnectObserved).length,
      aggregateClosedPreparers:children.filter(item=>item.exit).length,fixtureRemoved:failures.length===0,
      lifecycle:children.map(item=>({processExit:item.processExit,ipcDisconnected:item.disconnectObserved,aggregateClose:item.exit}))}));
    if(failures.length)throw new AggregateError(failures,"preparation fixture retained after unconfirmed child cleanup");
  });
  const home=path.join(root,"home"),source=path.join(root,"source"),cacheRoot=path.join(home,"full-cache");
  await fs.mkdir(home);await fs.mkdir(source);
  const keys=generateKeyPairSync("ed25519"),publicKey=keys.publicKey.export({type:"spki",format:"pem"});
  const sentinel=path.join(root,"entry-must-not-run");
  const entry=Buffer.from("import fs from 'node:fs';fs.writeFileSync("+JSON.stringify(sentinel)+",'unexpected');\n");
  const bytes=archive([["runtime/entry.mjs",entry],["runtime/payload.bin",Buffer.alloc(1024*1024,0x52)]]);
  const manifest={packageName:"@anusornneal/chat-relay-mod-full",apiVersion:1,version:"1.0.0-preparation",
    coreVersions:["1.9.0"],platform:process.platform,arch:process.arch,sha256:hash(bytes),sizeBytes:bytes.length,
    capabilities:["full.sessions"],entrypoint:"runtime/entry.mjs",schema:{minReadable:0,maxReadable:2,writeVersion:2}};
  const payload=Buffer.from(JSON.stringify(manifest));
  const envelope=signer=>({keyId:"fixture",payload:payload.toString("base64"),signature:sign(null,payload,signer).toString("base64")});
  async function writeRelease(signer=keys.privateKey,body=bytes){
    await fs.writeFile(path.join(source,"manifest.json"),JSON.stringify(envelope(signer)));
    await fs.writeFile(path.join(source,"artifact.tar"),body);
  }
  await writeRelease();
  const settings={headless:true,requestedVersion:manifest.version,trustedKeys:new Map([["fixture",publicKey]]),sourceDirectory:source};
  const config={relayUrl:"https://relay.example.test",agentId:"preparation-fixture",
    userToken:"fixture-parent-user-secret",agentToken:"fixture-parent-agent-secret",user:{id:"parent-config-only"}};
  const principal={accountId:"parent-principal-only",agentId:config.agentId,scopes:["read"]};
  const originalFork=childProcess.fork;
  let inspectReceipt=()=>null;
  forkSpy=t.mock.method(childProcess,"fork",(...args)=>{
    const child=originalFork(...args),spawned=deferred(),closed=deferred(),exited=deferred(),disconnected=deferred();
    const item={child,options:args[2],outbound:[],messages:[],events:[],spawned:spawned.promise,closed:closed.promise,exit:null,
      exited:exited.promise,disconnected:disconnected.promise,processExit:null,disconnectObserved:false};
    child.on("error",()=>{}); // production client separately handles launch errors
    child.once("spawn",()=>spawned.resolve());
    child.once("exit",(status,signal)=>{item.processExit={status,signal};exited.resolve(item.processExit);});
    child.once("disconnect",()=>{item.disconnectObserved=true;disconnected.resolve();});
    child.once("close",(status,signal)=>{item.exit={status,signal};item.events.push("close");closed.resolve(item.exit);});
    child.on("message",message=>{item.messages.push(message);item.events.push("message");item.receiptState=inspectReceipt();});
    const send=child.send.bind(child);
    child.send=(message,...rest)=>{
      if(message?.kind==="full.prepare"){
        item.outbound.push(structuredClone(message));
        if(holdRequests){
          const callback=rest.at(-1);
          if(typeof callback==="function")queueMicrotask(()=>callback(null));
          return true;
        }
      }
      return send(message,...rest);
    };
    children.push(item);
    waiters.shift()?.resolve(item);
    return child;
  });
  syncBuiltinESMExports();
  const launch=options=>prepareFullLaunch({settings,config,home,coreVersion:"1.9.0",...options});
  return {root,home,source,cacheRoot,settings,config,principal,entry,sentinel,bytes,children,launch,writeRelease,
    nextChild(){const value=deferred();waiters.push(value);return value.promise;},
    onReceipt(callback){inspectReceipt=callback;}};
}

// Each case owns the process-local builtin spy. It delegates to actual fork;
// only the outgoing private request is withheld in explicit fault scenarios.
test("Full preparation returns only after its actual child exits, preserves transport settings and keeps parent authority private",{
  concurrency:false,timeout:30000
},async t=>{
  const f=await fixture(t);
  const preload=path.join(f.root,"preload.mjs"),preloadMarker=path.join(f.root,"preload-must-not-run");
  await fs.writeFile(preload,"import fs from 'node:fs';fs.writeFileSync("+JSON.stringify(preloadMarker)+",'unexpected');\n");
  const values={NODE_OPTIONS:"--import="+pathToFileURL(preload).href,
    AGENT_TOKEN:"fixture-agent-env-secret",RELAY_PRIVATE:"fixture-relay-env-secret",
    CHAT_RELAY_FULL_BOOTSTRAP:"fixture-bootstrap-env-secret",NODE_CHANNEL_TEST:"fixture-parent-channel",
    HTTP_PROXY:"http://127.0.0.1:9",HTTPS_PROXY:"http://127.0.0.1:9",NO_PROXY:"localhost,127.0.0.1",
    NODE_USE_ENV_PROXY:"0",NODE_USE_SYSTEM_CA:"1"};
  const previous=new Map(Object.keys(values).map(key=>[key,process.env[key]])),argv=[...process.execArgv];
  t.after(()=>{
    for(const [key,value] of previous)if(value===undefined)delete process.env[key];else process.env[key]=value;
    process.execArgv.splice(0,process.execArgv.length,...argv);
  });
  Object.assign(process.env,values);
  process.execArgv.splice(0,process.execArgv.length,"--use-env-proxy","--use-system-ca","--use-bundled-ca",
    "--import="+pathToFileURL(preload).href,"--test-name-pattern=never-in-helper");
  let resolved=false;
  f.onReceipt(()=>resolved);
  const bootstrap=await f.launch({settings:{...f.settings,headless:false},principal:f.principal}).then(value=>{resolved=true;return value;});
  assert.equal(f.children.length,1);
  const child=f.children[0];
  assert.deepEqual(child.exit,{status:0,signal:null},"bootstrap requires actual zero child close");
  assert.deepEqual(child.events,["message","close"]);
  assert.equal(child.receiptState,false,"an IPC receipt alone must not resolve preparation");
  assert.equal(child.messages.length,1);
  assert.equal(child.options.serialization,"json");
  assert.deepEqual(child.options.execArgv,["--use-env-proxy","--use-system-ca","--use-bundled-ca"]);
  const environment=Object.fromEntries(Object.entries(child.options.env).map(([key,value])=>[key.toLowerCase(),value]));
  for(const key of ["node_options","agent_token","relay_private","chat_relay_full_bootstrap","node_channel_test"])
    assert.equal(Object.hasOwn(environment,key),false,"execution/Relay environment is not inherited: "+key);
  for(const key of ["HTTP_PROXY","HTTPS_PROXY","NO_PROXY","NODE_USE_ENV_PROXY","NODE_USE_SYSTEM_CA"])
    assert.equal(environment[key.toLowerCase()],values[key],"configured transport value is preserved: "+key);
  assert.equal(child.outbound.length,1);
  const frame=child.outbound[0],serialized=JSON.stringify(frame);
  assert.deepEqual(Object.keys(frame.target).sort(),["arch","cacheRoot","coreVersion","platform","requestedVersion","schemaVersion","trustedKeys"]);
  for(const privateValue of [f.config.userToken,f.config.agentToken,f.principal.accountId,"fixture-agent-env-secret","fixture-bootstrap-env-secret"])
    assert.equal(serialized.includes(privateValue),false,"parent authority/credential is absent from preparation request");
  assert.deepEqual(bootstrap.localPrincipal,f.principal);
  assert.equal(bootstrap.headless,false);
  assert.equal(await fs.readFile(bootstrap.artifact.executablePath,"utf8"),f.entry.toString());
  await assert.rejects(fs.stat(preloadMarker),{code:"ENOENT"});
  await assert.rejects(fs.stat(f.sentinel),{code:"ENOENT"});
});

test("three actual preparers publish one immutable cache and a fresh cache-only child works after source removal",{
  concurrency:false,timeout:30000
},async t=>{
  const f=await fixture(t);
  const results=await Promise.all(Array.from({length:3},()=>f.launch()));
  assert.equal(f.children.length,3);
  assert.equal(new Set(f.children.map(item=>item.child.pid)).size,3);
  assert.ok(f.children.every(item=>item.exit?.status===0&&item.exit.signal===null));
  assert.equal(new Set(results.map(result=>result.artifact.artifactId)).size,1);
  assert.equal(new Set(results.map(result=>result.artifact.executablePath)).size,1);
  assert.deepEqual(await fs.readdir(f.cacheRoot),[results[0].artifact.artifactId]);
  await fs.rm(f.source,{recursive:true});
  const offline=await f.launch({settings:{...f.settings,sourceDirectory:undefined}});
  assert.equal(f.children.length,4);
  assert.deepEqual(offline.artifact,results[0].artifact);
  assert.deepEqual(f.children.at(-1).exit,{status:0,signal:null});
  assert.equal(f.children.at(-1).outbound[0].source.kind,"cache-only");
});

test("actual preparation preserves signature, archive and cached-tree rejection and fails GUI authority before spawn",{
  concurrency:false,timeout:30000
},async t=>{
  const f=await fixture(t);
  await assert.rejects(f.launch({settings:{...f.settings,headless:false}}),{code:"full_unauthorized"});
  assert.equal(f.children.length,0);
  await assert.rejects(fs.stat(f.cacheRoot),{code:"ENOENT"});
  const forged=generateKeyPairSync("ed25519");
  await f.writeRelease(forged.privateKey);
  await assert.rejects(f.launch(),{code:"full_bad_signature"});
  await assert.rejects(fs.stat(f.cacheRoot),{code:"ENOENT"});
  const changed=Buffer.from(f.bytes);changed[520]^=1;
  await f.writeRelease(undefined,changed);
  await assert.rejects(f.launch(),{code:"full_integrity_mismatch"});
  await assert.rejects(fs.stat(f.cacheRoot),{code:"ENOENT"});
  await f.writeRelease();
  const installed=await f.launch();
  await fs.writeFile(installed.artifact.executablePath,"tampered");
  await assert.rejects(f.launch({settings:{...f.settings,sourceDirectory:undefined}}),{code:"full_cache_tree_mismatch"});
  assert.ok(f.children.every(item=>item.exit?.status===0&&item.exit.signal===null),"resolver error receipts are fully closed, healthy child outcomes");
});

test("late cancellation during canonical cache resolution never returns a bootstrap after successful child exit",{
  concurrency:false,timeout:20000
},async t=>{
  const f=await fixture(t),controller=new AbortController(),originalRealpath=fs.realpath;
  let cancelled=false;
  const spy=t.mock.method(fs,"realpath",async(...args)=>{
    const value=await originalRealpath(...args);
    if(path.resolve(String(args[0]))===f.cacheRoot){cancelled=true;controller.abort();}
    return value;
  });
  t.after(()=>spy.mock.restore());
  await assert.rejects(f.launch({signal:controller.signal}),{code:"full_preparation_cancelled"});
  assert.equal(cancelled,true);
  assert.equal(f.children.length,1);
  assert.deepEqual(f.children[0].exit,{status:0,signal:null});
});

test("abort and unexpected actual child death reject without activation and await owned child close",{
  concurrency:false,timeout:30000
},async t=>{
  const f=await fixture(t,{holdRequests:true}),controller=new AbortController();
  const next=f.nextChild();
  const cancelled=assert.rejects(f.launch({signal:controller.signal}),{code:"full_preparation_cancelled"});
  const first=await next;await bounded(first.spawned,"preparer_spawn");
  controller.abort();
  await cancelled;
  assert.ok(first.exit,"abort rejection waits for actual child close");
  const nextCrash=f.nextChild();
  const crashed=assert.rejects(f.launch(),error=>["full_preparation_failed","full_preparation_disconnected"].includes(error.code));
  const second=await nextCrash;await bounded(second.spawned,"preparer_spawn");
  assert.equal(second.child.kill("SIGKILL"),true);
  await crashed;
  assert.ok(second.exit&&!(second.exit.status===0&&second.exit.signal===null));
  await assert.rejects(fs.stat(f.cacheRoot),{code:"ENOENT"});
});

test("virtual parent deadline still waits for actual preparer termination; helper also exits on early parent disconnect",{
  concurrency:false,timeout:30000
},async t=>{
  const f=await fixture(t,{holdRequests:true});
  // Only the parent's deadline clock is simulated. The spawned process and
  // its observed stop are real; the helper receives no test flag or preload.
  t.mock.timers.enable({apis:["setTimeout"]});
  try{
    const next=f.nextChild();
    const rejected=assert.rejects(f.launch(),{code:"full_preparation_timeout"});
    const item=await next;await bounded(item.spawned,"preparer_deadline_spawn");
    t.mock.timers.tick(FULL_PREPARATION_TIMEOUT_MS+1);
    await bounded(rejected,"preparer_virtual_deadline");
    assert.ok(item.exit,"deadline rejection requires actual owned child close");
  }finally{t.mock.timers.reset();}
  const next=f.nextChild();
  const helper=childProcess.fork(new URL("../../cli/full-prepare-child.mjs",import.meta.url),[],{
    execArgv:[],env:f.children[0].options.env,stdio:["ignore","ignore","ignore","ipc"],windowsHide:true});
  const item=await next;await bounded(item.spawned,"direct_preparer_spawn");
  helper.disconnect();
  const [result]=await bounded(Promise.all([item.exited,item.disconnected]),"disconnected_preparer_exit_and_ipc");
  assert.notEqual(result.status,0);
  assert.equal(item.disconnectObserved,true);
  assert.equal(item.messages.length,0);
  await assert.rejects(fs.stat(f.cacheRoot),{code:"ENOENT"});
});
