import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import {generateKeyPairSync} from "node:crypto";
import {execFileSync} from "node:child_process";
import {FULL_PACKAGE,FULL_API_VERSION} from "../../packages/full-contracts/index.mjs";
import {encodeArchive} from "../../scripts/full-packaging/pack.mjs";
import {signCandidate} from "../../scripts/full-packaging/sign.mjs";
import {digest,verifySignedManifest} from "../../cli/mod-manifest.mjs";
test("offline signer binds clean reviewed source and exact archive; refuses dirty or modified candidate",async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),"full-sign-"));t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const candidate=path.join(root,"candidate");await fs.mkdir(candidate);
  const sourceRepository=path.join(root,"source"),name="packages/full-runtime/src/host/bootstrap.mjs",data=Buffer.from("export {};");
  await fs.mkdir(path.join(sourceRepository,path.dirname(name)),{recursive:true});await fs.writeFile(path.join(sourceRepository,name),data);
  const git=(...args)=>execFileSync("git",["-C",sourceRepository,...args],{encoding:"utf8",stdio:["ignore","pipe","pipe"]});
  git("init");git("add",".");git("-c","user.name=Fixture","-c","user.email=fixture@example.test","commit","-m","Fixture source");
  const revision=git("rev-parse","HEAD").trim(),version="1.0.0-headless",keyFile=path.join(root,"private.pem");
  const metadata={sourceCommit:revision,sourceDirty:false,sourceFingerprint:digest(Buffer.from(JSON.stringify([[name,digest(data)]]))),nativeSigning:"not-verified"};
  const archive=encodeArchive([{name,data},{name:"release-metadata.json",data:Buffer.from(JSON.stringify(metadata))}]);
  const {privateKey,publicKey}=generateKeyPairSync("ed25519");
  await fs.writeFile(keyFile,privateKey.export({type:"pkcs8",format:"pem"}),{mode:0o600});
  const manifest={packageName:FULL_PACKAGE,apiVersion:FULL_API_VERSION,version,coreVersions:["1.9.0"],platform:process.platform,arch:process.arch,sha256:digest(archive),sizeBytes:archive.length,capabilities:["full.host"],entrypoint:name,schema:{minReadable:0,maxReadable:3,writeVersion:3},metadata};
  const write=async value=>fs.writeFile(path.join(candidate,"manifest.unsigned.json"),JSON.stringify(value));
  await write(manifest);await fs.writeFile(path.join(candidate,"artifact.tar"),archive);
  const args={candidate,keyFile,keyId:"release",expectedCommit:revision,sourceRepository,output:path.join(root,"signed")};
  const result=await signCandidate(args);assert.equal(result.signature,"verified");assert.equal(result.published,false);
  const envelope=JSON.parse(await fs.readFile(path.join(result.output,"manifest.json"),"utf8"));
  const verified=verifySignedManifest(envelope,{trustedKeys:new Map([["release",publicKey.export({type:"spki",format:"pem"})]]),requestedVersion:version,coreVersion:"1.9.0",platform:process.platform,arch:process.arch,schemaVersion:0,supportedCapabilities:["full.host"]});
  assert.equal(verified.manifest.sha256,digest(archive));assert.deepEqual(await fs.readFile(path.join(result.output,"artifact.tar")),archive);
  await assert.rejects(signCandidate({...args,expectedCommit:"c".repeat(40),output:path.join(root,"wrong-source")}),/clean_revision_bound_candidate_required/);
  await write({...manifest,metadata:{...manifest.metadata,sourceDirty:true}});
  await assert.rejects(signCandidate({...args,output:path.join(root,"dirty")}),/clean_revision_bound_candidate_required/);
  const forged=encodeArchive([{name,data:Buffer.from("different code")},{name:"release-metadata.json",data:Buffer.from(JSON.stringify(metadata))}]);
  await write({...manifest,sha256:digest(forged),sizeBytes:forged.length});await fs.writeFile(path.join(candidate,"artifact.tar"),forged);
  await assert.rejects(signCandidate({...args,output:path.join(root,"forged-clean-source")}),/candidate_source_mismatch/);
  await write(manifest);await fs.writeFile(path.join(candidate,"artifact.tar"),archive);await fs.appendFile(path.join(candidate,"artifact.tar"),"tamper");
  await assert.rejects(signCandidate({...args,output:path.join(root,"tampered")}),/candidate_integrity_mismatch/);
});

test("offline signer rejects invalid Linux native closure before reading its key",async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),"full-sign-linux-"));t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const candidate=path.join(root,"candidate"),sourceRepository=path.join(root,"source"),native="native/relay-full-job";
  await fs.mkdir(candidate);
  const entries=[
    {name:"packages/full-runtime/src/host/bootstrap.mjs",data:Buffer.from("export {};")},
    {name:"packages/full-runtime/src/resources/linux-job.c",data:Buffer.from("/* Header-only signer fixture; never executed. */\n")},
  ];
  for(const {name,data} of entries){await fs.mkdir(path.join(sourceRepository,path.dirname(name)),{recursive:true});await fs.writeFile(path.join(sourceRepository,name),data);}
  const git=(...args)=>execFileSync("git",["-C",sourceRepository,...args],{encoding:"utf8",stdio:["ignore","pipe","pipe"]});
  git("init");git("add",".");git("-c","user.name=Fixture","-c","user.email=fixture@example.test","commit","-m","Fixture Linux source");
  const revision=git("rev-parse","HEAD").trim(),version="1.0.0-linux-native",keyFile=path.join(root,"private.pem");
  const elf=(machine=62)=>{const bytes=Buffer.alloc(128);Buffer.from("7f454c46","hex").copy(bytes);bytes[4]=2;bytes[5]=1;bytes[6]=1;bytes.writeUInt16LE(3,16);bytes.writeUInt16LE(machine,18);bytes.writeUInt32LE(1,20);bytes.writeBigUInt64LE(64n,24);bytes.writeUInt16LE(64,52);return bytes;};
  const bytes=elf(),sourceFingerprint=digest(Buffer.from(JSON.stringify(entries.map(({name,data})=>[name,digest(data)]))));
  const write=async({helper=bytes,helperName=native,executable=true,missing=false,binaries={[native]:digest(helper)},extra=[],sourceEntries=entries}={})=>{
    const metadata={mode:"headless",sourceCommit:revision,sourceDirty:false,sourceFingerprint,binaries,nativeSigning:"not-verified"};
    const archive=encodeArchive([...sourceEntries,...(missing?[]:[{name:helperName,data:helper,executable}]),...extra,{name:"release-metadata.json",data:Buffer.from(JSON.stringify(metadata))}]);
    const manifest={packageName:FULL_PACKAGE,apiVersion:FULL_API_VERSION,version,coreVersions:["1.9.0"],platform:"linux",arch:"x64",sha256:digest(archive),sizeBytes:archive.length,capabilities:["full.host","full.jobs","full.jobs.recovery"],entrypoint:entries[0].name,schema:{minReadable:0,maxReadable:3,writeVersion:3},metadata};
    await fs.writeFile(path.join(candidate,"manifest.unsigned.json"),JSON.stringify(manifest));
    await fs.writeFile(path.join(candidate,"artifact.tar"),archive);return manifest;
  };
  const args={candidate,keyFile:path.join(root,"does-not-exist.pem"),keyId:"release",expectedCommit:revision,sourceRepository};
  const invalid=[
    [{sourceEntries:entries.map(entry=>entry.name.endsWith("/linux-job.c")?{...entry,data:Buffer.from("/* Changed native source. */")}:entry)},/candidate_source_mismatch/],
    [{missing:true},/native_binary_missing/],
    [{executable:false},/native_binary_not_executable/],
    [{helper:elf(183)},/native_arch_mismatch/],
    [{helperName:"native/relay-full-job.exe"},/undeclared_native_binary/],
    [{extra:[{name:"unexpected/tool",data:Buffer.from("x"),executable:true}]},/undeclared_native_binary/],
    [{binaries:{[native]:"0".repeat(64)}},/candidate_binary_fingerprint_mismatch/],
    [{binaries:{[native]:digest(bytes),"native/extra":digest(bytes)}},/undeclared_native_fingerprint/],
  ];
  for(const [index,[variant,error]] of invalid.entries()){
    await write(variant);const output=path.join(root,"rejected-"+index);
    await assert.rejects(signCandidate({...args,output}),error);
    await assert.rejects(fs.lstat(output),{code:"ENOENT"});
  }
  const {privateKey,publicKey}=generateKeyPairSync("ed25519"),secret=Buffer.from(privateKey.export({type:"pkcs8",format:"pem"}));
  try{await fs.writeFile(keyFile,secret,{mode:0o600});}finally{secret.fill(0);}
  const manifest=await write(),result=await signCandidate({...args,keyFile,output:path.join(root,"signed")});
  const envelope=JSON.parse(await fs.readFile(path.join(result.output,"manifest.json"),"utf8"));
  const verified=verifySignedManifest(envelope,{trustedKeys:new Map([["release",publicKey.export({type:"spki",format:"pem"})]]),requestedVersion:version,coreVersion:"1.9.0",platform:"linux",arch:"x64",schemaVersion:0,supportedCapabilities:["full.host","full.jobs","full.jobs.recovery"]});
  assert.equal(verified.manifest.sha256,manifest.sha256);
  assert.equal(result.signature,"verified");assert.equal(result.published,false);
  // This is an offline header/signature boundary test, not a Linux runtime probe.
});
