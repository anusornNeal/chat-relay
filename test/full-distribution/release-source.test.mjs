import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {generateKeyPairSync,sign} from "node:crypto";
import {releaseSourceUrl,fetchFullRelease} from "../../cli/full-release-source.mjs";
import {resolveFullMod} from "../../cli/mod-loader.mjs";
import {MAX_ARTIFACT_BYTES,MAX_MANIFEST_BYTES} from "../../cli/mod-manifest.mjs";

test("release URLs require explicit HTTPS without credentials, query or fragment",()=>{
  for(const value of ["http://fixture.invalid/v","file:///tmp/v","https://user:password@fixture.invalid/v","https://fixture.invalid/v?token=secret","https://fixture.invalid/v#ref","not-a-url"])
    assert.throws(()=>releaseSourceUrl(value),/invalid_release_configuration/);
  assert.equal(releaseSourceUrl("https://fixture.invalid/pinned/1.0.0"),"https://fixture.invalid/pinned/1.0.0/");
});
test("release transport refuses redirects and credentials and defers archive GET until consumption",async()=>{
  const calls=[],controller=new AbortController();
  const release=await fetchFullRelease("https://fixture.invalid/pinned",controller.signal,async(url,options)=>{
    calls.push({url:String(url),options});
    assert.equal(options.redirect,"error");assert.equal(options.credentials,"omit");assert.equal(options.signal,controller.signal);
    assert.equal(options.headers,undefined);
    return String(url).endsWith("manifest.json")?new Response(JSON.stringify({fixture:true})):new Response(Uint8Array.of(1,2,3));
  });
  assert.equal(calls.length,1);assert.deepEqual(release.envelope,{fixture:true});
  const parts=[];for await(const chunk of release.artifact)parts.push(Buffer.from(chunk));
  assert.deepEqual([...Buffer.concat(parts)],[1,2,3]);assert.equal(calls.length,2);
  assert.equal(calls[1].url,"https://fixture.invalid/pinned/artifact.tar");
  await assert.rejects(fetchFullRelease("https://fixture.invalid/pinned",controller.signal,async()=>new Response(null,{status:302,headers:{location:"https://other.invalid/"}})),/download_failed/);
});
test("signature or pinned-version failure prevents any archive request and cache publication",async t=>{
  const base=fileURLToPath(new URL("../../.workspace/test-release-source/",import.meta.url));
  await fs.mkdir(base,{recursive:true});const root=await fs.mkdtemp(path.join(base,"verify-"));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const keys=generateKeyPairSync("ed25519"),trustedKeys=new Map([["fixture",keys.publicKey.export({type:"spki",format:"pem"})]]);
  const options={full:true,cacheRoot:path.join(root,"cache"),requestedVersion:"1.0.0",coreVersion:"1.9.0",platform:process.platform,arch:process.arch,
    schemaVersion:0,supportedCapabilities:["full.sessions"],trustedKeys};
  for(const kind of ["signature","version"]){
    const payload=Buffer.from(JSON.stringify({packageName:"@anusornneal/chat-relay-mod-full",apiVersion:1,
      version:kind==="version"?"1.1.0":"1.0.0",coreVersions:["1.9.0"],platform:process.platform,arch:process.arch,
      sha256:"a".repeat(64),sizeBytes:1,capabilities:["full.sessions"],entrypoint:"runtime.mjs",schema:{minReadable:0,maxReadable:3,writeVersion:3}}));
    const envelope={keyId:"fixture",payload:payload.toString("base64"),
      signature:(kind==="signature"?Buffer.alloc(64):sign(null,payload,keys.privateKey)).toString("base64")};
    const calls=[];
    const result=await resolveFullMod({...options,provider:({signal})=>fetchFullRelease("https://fixture.invalid/pinned",signal,async url=>{
      calls.push(String(url));
      if(!String(url).endsWith("manifest.json"))throw new Error("archive must not be requested before verification");
      return new Response(JSON.stringify(envelope));
    })});
    assert.equal(result.ok,false);assert.equal(result.reason,kind==="signature"?"full_bad_signature":"full_version_mismatch");
    assert.equal(calls.length,1);
  }
  await assert.rejects(fs.stat(options.cacheRoot),{code:"ENOENT"});
});
test("metadata is byte bounded even without a trustworthy Content-Length",async()=>{
  const signal=new AbortController().signal;
  await assert.rejects(fetchFullRelease("https://fixture.invalid/v",signal,async()=>new Response(" ".repeat(MAX_MANIFEST_BYTES*2+1))),/artifact_too_large/);
  await assert.rejects(fetchFullRelease("https://fixture.invalid/v",signal,async()=>new Response("{}",{headers:{"content-length":String(MAX_MANIFEST_BYTES*2+1)}})),/artifact_too_large/);
  await assert.rejects(fetchFullRelease("https://fixture.invalid/v",signal,async()=>new Response("invalid json")),/invalid_signed_manifest/);
});
test("oversized artifact streams stop consumption without buffering the full archive",async()=>{
  const signal=new AbortController().signal;
  let ended=false,read=0;
  const chunk=Buffer.alloc(1024*1024);
  const release=await fetchFullRelease("https://fixture.invalid/v",signal,async url=>{
    if(String(url).endsWith("manifest.json"))return new Response("{}");
    return {ok:true,headers:new Headers(),body:(async function*(){
      try{for(let i=0;i<=MAX_ARTIFACT_BYTES/chunk.length;i++){read++;yield chunk;}}
      finally{ended=true;}
    })()};
  });
  await assert.rejects(async()=>{for await(const _ of release.artifact){}},/artifact_too_large/);
  assert.equal(read,MAX_ARTIFACT_BYTES/chunk.length+1);assert.equal(ended,true);
});
