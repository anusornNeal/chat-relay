import test from "node:test";
import assert from "node:assert/strict";
import {encodeArchive,checkNativeHeader,checkNativeArchive} from "../../scripts/full-packaging/pack.mjs";
import {digest} from "../../cli/mod-manifest.mjs";
import {readArchive} from "../../cli/mod-cache.mjs";
const entry=(name,text,executable=false)=>({name,data:Buffer.from(text),executable});
const pe64=(machine=0x8664)=>{const bytes=Buffer.alloc(128);bytes.write("MZ");bytes.writeUInt32LE(64,60);bytes.writeUInt32LE(0x4550,64);bytes.writeUInt16LE(machine,68);return bytes;};
const elf64=(machine=62)=>{const bytes=Buffer.alloc(128);Buffer.from("7f454c46","hex").copy(bytes);bytes[4]=2;bytes[5]=1;bytes[6]=1;bytes.writeUInt16LE(3,16);bytes.writeUInt16LE(machine,18);bytes.writeUInt32LE(1,20);bytes.writeBigUInt64LE(64n,24);bytes.writeUInt16LE(64,52);return bytes;};
test("native target header rejects cross-architecture binaries",()=>{
  const pe=pe64();
  checkNativeHeader(pe,"win32","x64");assert.throws(()=>checkNativeHeader(pe,"win32","arm64"),/native_arch_mismatch/);
  const elf=elf64(183);
  checkNativeHeader(elf,"linux","arm64");assert.throws(()=>checkNativeHeader(elf,"linux","x64"),/native_arch_mismatch/);
  const mach=Buffer.alloc(64);mach.writeUInt32LE(0xfeedfacf,0);mach.writeUInt32LE(0x0100000c,4);
  checkNativeHeader(mach,"darwin","arm64");assert.throws(()=>checkNativeHeader(mach,"darwin","x64"),/native_arch_mismatch/);
});
test("Linux native header rejects non-executable, foreign ABI and malformed ELF variants",()=>{
  for(const mutate of [bytes=>{bytes[4]=1;},bytes=>{bytes[5]=2;},bytes=>{bytes[6]=0;},bytes=>{bytes[7]=9;},bytes=>bytes.writeUInt16LE(1,16),bytes=>bytes.writeUInt32LE(0,20),bytes=>bytes.writeBigUInt64LE(0n,24),bytes=>bytes.writeUInt16LE(0,52)]){
    const bytes=elf64();mutate(bytes);assert.throws(()=>checkNativeHeader(bytes,"linux","x64"),/invalid_native_elf/);
  }
});
test("declared Linux native capability requires exact executable ELF and fingerprint closure",()=>{
  const native="native/relay-full-job",bytes=elf64();
  const manifest={platform:"linux",arch:"x64",capabilities:["full.jobs","full.jobs.recovery"],metadata:{mode:"headless",binaries:{[native]:digest(bytes)}}};
  const archive=(entries)=>readArchive(encodeArchive([{name:"packages/full-runtime/src/host/bootstrap.mjs",data:Buffer.from("export {};")},...entries]));
  assert.deepEqual(checkNativeArchive(manifest,archive([{name:native,data:bytes,executable:true}])),[native]);
  assert.throws(()=>checkNativeArchive(manifest,archive([])),/native_binary_missing/);
  assert.throws(()=>checkNativeArchive(manifest,archive([{name:native,data:bytes}])),/native_binary_not_executable/);
  const arm=elf64(183);
  assert.throws(()=>checkNativeArchive({...manifest,metadata:{...manifest.metadata,binaries:{[native]:digest(arm)}}},archive([{name:native,data:arm,executable:true}])),/native_arch_mismatch/);
  assert.throws(()=>checkNativeArchive(manifest,archive([{name:native,data:bytes,executable:true},{name:"unexpected/tool",data:Buffer.from("unexpected"),executable:true}])),/undeclared_native_binary/);
  assert.throws(()=>checkNativeArchive(manifest,archive([{name:"native/relay-full-job.exe",data:bytes,executable:true}])),/undeclared_native_binary/);
  assert.throws(()=>checkNativeArchive({...manifest,capabilities:["full.jobs.recovery"]},archive([])),/native_recovery_requires_jobs/);
  assert.throws(()=>checkNativeArchive({...manifest,platform:"darwin"},archive([])),/native_jobs_platform_unavailable/);
  assert.throws(()=>checkNativeArchive({...manifest,metadata:{...manifest.metadata,binaries:{}}},archive([{name:native,data:bytes,executable:true}])),/candidate_binary_fingerprint_mismatch/);
});
test("Windows native archives keep directory structure without admitting compiler sidecars or extra executables",()=>{
  const helper="native/relay-full-job.exe",gui="gui/chat-relay-full-desktop.exe",bytes=pe64();
  for(const mode of ["headless","gui"]){
    const names=mode==="gui"?[gui,helper]:[helper];
    const manifest={platform:"win32",arch:"x64",capabilities:["full.jobs","full.jobs.recovery"],
      metadata:{mode,binaries:Object.fromEntries(names.map(name=>[name,digest(bytes)]))}};
    const archive=(extra=[])=>readArchive(encodeArchive([
      entry("packages/full-runtime/src/host/bootstrap.mjs","export {};"),
      ...names.map(name=>({name,data:bytes,executable:true})),...extra
    ]));
    const valid=archive();
    assert.equal(valid.tree.get("native").directory,true);
    assert.equal(valid.records.has("native"),false,"implicit directories are tree nodes, not native files");
    assert.deepEqual(checkNativeArchive(manifest,valid),names);
    assert.throws(()=>checkNativeArchive(manifest,archive([entry("native/relay-full-job.pdb","compiler sidecar")])),/undeclared_native_binary/);
    assert.throws(()=>checkNativeArchive(manifest,archive([entry("native/other-helper.exe","undeclared helper")])),/undeclared_native_binary/);
    assert.throws(()=>checkNativeArchive(manifest,archive([entry("tools/extra.exe","executable outside native",true)])),/undeclared_native_binary/);
  }
});
test("portable ustar bytes deterministic across entry ordering; preserve executable bit",()=>{
  const entries=[entry("packages/full-runtime/src/host/bootstrap.mjs","test"),entry("gui/chat-relay-full-desktop","binary",true),entry("packages/"+"a".repeat(85)+"/"+"b".repeat(20)+".js","long")];
  const first=encodeArchive(entries);assert.deepEqual(first,encodeArchive([...entries].reverse()));
  const archive=readArchive(first);
  assert.equal(archive.records.get(entries[0].name).data.toString(),"test");
  assert.equal(archive.records.get(entries[1].name).executable,true);
  assert.equal(archive.records.get(entries[2].name).data.toString(),"long");
});
test("reject unsafe paths and case-folded collisions via release loader validation",()=>{
  assert.throws(()=>encodeArchive([entry("../bad","x")]),/full_unsafe_path/);
  assert.throws(()=>encodeArchive([entry("A/file","x"),entry("a/file","y")]),/full_archive_collision/);
  assert.throws(()=>encodeArchive([entry("x".repeat(101),"x")]),/tar_field_overflow/);
});
