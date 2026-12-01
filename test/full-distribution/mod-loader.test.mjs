import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { resolveFullMod } from "../../cli/mod-loader.mjs";
import { digest } from "../../cli/mod-manifest.mjs";

const keys=generateKeyPairSync("ed25519");
const trust=new Map([["fixture",keys.publicKey.export({type:"spki",format:"pem"})]]);
function tar(entries) {
  const blocks=[];
  for(const entry of entries) {
    const body=Buffer.from(entry.content||"");
    const h=Buffer.alloc(512);
    const field=(start,size,value)=>h.write(value,start,size,"ascii");
    const oct=(start,size,value)=>field(start,size,value.toString(8).padStart(size-1,"0")+"\0");
    field(0,100,entry.name);oct(100,8,entry.mode??0o644);oct(108,8,0);oct(116,8,0);
    oct(124,12,body.length);oct(136,12,0);
    h.fill(32,148,156);field(156,1,entry.type||"0");field(157,100,entry.link||"");
    field(257,6,"ustar\0");field(263,2,"00");
    field(148,8,h.reduce((n,x)=>n+x,0).toString(8).padStart(6,"0")+"\0 ");
    blocks.push(h,body,Buffer.alloc((512-body.length%512)%512));
  }
  blocks.push(Buffer.alloc(1024));
  return Buffer.concat(blocks);
}
function release({version="1.0.0",schema={minReadable:0,maxReadable:2,writeVersion:2},entries,
  manifestChanges={},signer=keys.privateKey}={}) {
  const artifact=tar(entries||[{name:"runtime/entry.mjs",content:"export const version = 'fixture';"},{name:"runtime/data.txt",content:"fixture-data"}]);
  const manifest={packageName:"@anusornneal/chat-relay-mod-full",apiVersion:1,version,
    coreVersions:["1.9.0"],platform:process.platform,arch:process.arch,sha256:digest(artifact),
    sizeBytes:artifact.length,capabilities:["full.sessions"],entrypoint:"runtime/entry.mjs",schema,...manifestChanges};
  const payload=Buffer.from(JSON.stringify(manifest));
  return {artifact,envelope:{keyId:"fixture",payload:payload.toString("base64"),signature:sign(null,payload,signer).toString("base64")}};
}
async function setup(t) {
  const root=await fs.mkdtemp(path.join(os.tmpdir(),"relay-full-cache-"));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  return {root,options:{full:true,cacheRoot:path.join(root,"cache"),requestedVersion:"1.0.0",
    coreVersion:"1.9.0",platform:process.platform,arch:process.arch,schemaVersion:1,
    supportedCapabilities:["full.sessions"],trustedKeys:trust}};
}
test("Lite ignores provider and never creates cache",async t=>{
  const {options}=await setup(t);let calls=0;
  assert.deepEqual(await resolveFullMod({...options,full:false,provider:()=>{calls++;}}),{ok:true,mode:"lite"});
  assert.equal(calls,0);await assert.rejects(fs.stat(options.cacheRoot),{code:"ENOENT"});
});
test("signed exact artifact installs then starts offline; negotiated capabilities",async t=>{
  const {options}=await setup(t);let calls=0;const fixture=release();
  const online=await resolveFullMod({...options,provider:async()=>{calls++;return fixture;}});
  assert.equal(online.ok,true,JSON.stringify(online));assert.equal(online.activation,"ready");
  assert.deepEqual(online.artifact.capabilities,["full.sessions"]);
  assert.match(await fs.readFile(online.artifact.executablePath,"utf8"),/fixture/);
  const offline=await resolveFullMod(options);
  assert.equal(offline.ok,true,JSON.stringify(offline));assert.equal(offline.artifact.artifactId,online.artifact.artifactId);assert.equal(calls,1);
  assert.equal((await resolveFullMod({...options,requestedVersion:"9.9.9"})).reason,"full_cache_missing");
});
test("signed lifecycle capability is optional across installed-cache reuse and older callers",async t=>{
  const {options}=await setup(t);
  const capabilities=["full.sessions","full.sessions.lifecycle"];
  const fixture=release({manifestChanges:{capabilities}});
  let sourceCalls=0;
  const installed=await resolveFullMod({...options,supportedCapabilities:capabilities,
    provider:async()=>{sourceCalls++;return fixture;}});
  assert.equal(installed.ok,true,JSON.stringify(installed));
  assert.equal(installed.activation,"ready");
  assert.deepEqual(installed.artifact.capabilities,capabilities);

  // Negotiation is performed again from the verified signed manifest. Reusing
  // the same immutable archive never grants a capability the caller lacks.
  const oldCaller=await resolveFullMod(options);
  assert.equal(oldCaller.ok,true,JSON.stringify(oldCaller));
  assert.equal(oldCaller.artifact.artifactId,installed.artifact.artifactId);
  assert.deepEqual(oldCaller.artifact.capabilities,["full.sessions"]);

  const currentCaller=await resolveFullMod({...options,supportedCapabilities:capabilities,
    provider:async()=>{sourceCalls++;throw Error("offline provider must not be called");}});
  assert.equal(currentCaller.ok,true,JSON.stringify(currentCaller));
  assert.equal(currentCaller.artifact.artifactId,installed.artifact.artifactId);
  assert.deepEqual(currentCaller.artifact.capabilities,capabilities);
  assert.equal(sourceCalls,1);
  assert.match(await fs.readFile(currentCaller.artifact.executablePath,"utf8"),/fixture/);
});
test("reject forged signatures, bad hash and incompatible target before installation",async t=>{
  const {options}=await setup(t);
  const other=generateKeyPairSync("ed25519");
  assert.equal((await resolveFullMod({...options,provider:async()=>release({signer:other.privateKey})})).reason,"full_bad_signature");
  const tampered=release();tampered.artifact[600]^=1;
  assert.equal((await resolveFullMod({...options,provider:async()=>tampered})).reason,"full_integrity_mismatch");
  const mismatch=release({manifestChanges:{arch:process.arch==="x64"?"arm64":"x64"}});
  assert.equal((await resolveFullMod({...options,provider:async()=>mismatch})).reason,"full_target_incompatible");
  await assert.rejects(fs.stat(options.cacheRoot),{code:"ENOENT"});
});
test("reject signed traversal, case collision, links, reserved paths and unsafe tree",async t=>{
  const {root,options}=await setup(t);
  for(const entries of [
    [{name:"../escaped.mjs",content:"bad"}],
    [{name:"runtime/entry.mjs"},{name:"runtime/ENTRY.mjs"}],
    [{name:"runtime/entry.mjs",type:"2",link:"outside"}],
    [{name:"runtime/CON.txt"}],
    [{name:"runtime/entry.mjs"},{name:"runtime/entry.mjs/child"}],
    [{name:"artifact.tar"}]
  ]) {
    const result=await resolveFullMod({...options,provider:async()=>release({entries})});
    assert.equal(result.ok,false,JSON.stringify(entries));
  }
  await assert.rejects(fs.stat(path.join(root,"escaped.mjs")),{code:"ENOENT"});
});
test("concurrent installs publish exactly one verified immutable cache entry",async t=>{
  const {options}=await setup(t);const fixture=release();
  const outcomes=await Promise.all(Array.from({length:6},()=>resolveFullMod({...options,provider:async()=>fixture})));
  assert.ok(outcomes.every(x=>x.ok),JSON.stringify(outcomes.filter(x=>!x.ok)));
  assert.equal(new Set(outcomes.map(x=>x.artifact.directory)).size,1);
  assert.deepEqual(await fs.readdir(options.cacheRoot),[outcomes[0].artifact.artifactId]);
  await fs.mkdir(path.join(options.cacheRoot,".stage-interrupted"));
  assert.equal((await resolveFullMod(options)).ok,true);
});
test("cache re-verifies extracted bytes; corrupt target cannot execute",async t=>{
  const {options}=await setup(t);
  const first=await resolveFullMod({...options,provider:async()=>release()});assert.equal(first.ok,true);
  await fs.writeFile(first.artifact.executablePath,"changed");
  assert.equal((await resolveFullMod(options)).reason,"full_cache_tree_mismatch");
});
test("schema downgrade rejected; new artifact staged without replacing running version",async t=>{
  const {options}=await setup(t);
  const first=await resolveFullMod({...options,provider:async()=>release()});assert.equal(first.ok,true);
  const newer=await resolveFullMod({...options,requestedVersion:"2.0.0",schemaVersion:2,runningArtifactId:first.artifact.artifactId,provider:async()=>release({version:"2.0.0"})});
  assert.equal(newer.ok,true,JSON.stringify(newer));assert.equal(newer.activation,"restart-required");
  assert.notEqual(newer.artifact.directory,first.artifact.directory);
  assert.match(await fs.readFile(first.artifact.executablePath,"utf8"),/fixture/);
  const rollback=await resolveFullMod({...options,requestedVersion:"0.9.0",schemaVersion:2,
    provider:async()=>release({version:"0.9.0",schema:{minReadable:0,maxReadable:1,writeVersion:1}})});
  assert.equal(rollback.reason,"full_schema_incompatible");
  assert.equal((await resolveFullMod({...options,schemaVersion:undefined})).reason,"full_schema_unknown");
});
test("stream truncation, timeout and cache unavailable fail closed",async t=>{
  const {options}=await setup(t);
  const fixture=release();
  const truncated=await resolveFullMod({...options,provider:async()=>({...fixture,artifact:(async function*(){yield fixture.artifact.subarray(0,512);})()})});
  assert.equal(truncated.reason,"full_truncated_archive");
  const slow=await resolveFullMod({...options,timeoutMs:20,provider:({signal})=>new Promise((resolve,reject)=>signal.addEventListener("abort",()=>reject(new Error("aborted")),{once:true}))});
  assert.equal(slow.ok,false);assert.equal(slow.error,"full_unavailable");assert.equal(slow.fallback,"explicit-lite-only");
  await assert.rejects(fs.stat(options.cacheRoot),{code:"ENOENT"});
});

test("cache parent aliases return identical verified canonical paths on install and offline reuse",async t=>{
  const {root,options}=await setup(t);
  const real=path.join(root,"real-parent"),alias=path.join(root,"alias-parent");
  await fs.mkdir(real);
  try{await fs.symlink(real,alias,process.platform==="win32"?"junction":"dir");}
  catch(error){if(["EPERM","EACCES"].includes(error.code)){t.skip("link privilege unavailable");return;}throw error;}
  const cacheRoot=path.join(alias,"cache");
  const first=await resolveFullMod({...options,cacheRoot,provider:async()=>release()});
  assert.equal(first.ok,true,JSON.stringify(first));
  const second=await resolveFullMod({...options,cacheRoot});
  assert.equal(second.ok,true,JSON.stringify(second));
  assert.equal(first.artifact.directory,second.artifact.directory);
  assert.equal(second.artifact.directory,path.join(await fs.realpath(cacheRoot),first.artifact.artifactId));
  assert.equal(first.artifact.executablePath,second.artifact.executablePath);
  const unsafe=await resolveFullMod({...options,cacheRoot:alias});
  assert.equal(unsafe.reason,"full_unsafe_cache","cache root link remains forbidden");
});
