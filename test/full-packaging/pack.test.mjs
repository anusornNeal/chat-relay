import test from "node:test";
import assert from "node:assert/strict";
import {encodeArchive,checkNativeHeader} from "../../scripts/full-packaging/pack.mjs";
import {readArchive} from "../../cli/mod-cache.mjs";
const entry=(name,text,executable=false)=>({name,data:Buffer.from(text),executable});
test("native target header rejects cross-architecture binaries",()=>{
  const pe=Buffer.alloc(128);pe.write("MZ");pe.writeUInt32LE(64,60);pe.writeUInt32LE(0x4550,64);pe.writeUInt16LE(0x8664,68);
  checkNativeHeader(pe,"win32","x64");assert.throws(()=>checkNativeHeader(pe,"win32","arm64"),/native_arch_mismatch/);
  const elf=Buffer.alloc(64);Buffer.from("7f454c46","hex").copy(elf);elf[4]=2;elf[5]=1;elf.writeUInt16LE(183,18);
  checkNativeHeader(elf,"linux","arm64");assert.throws(()=>checkNativeHeader(elf,"linux","x64"),/native_arch_mismatch/);
  const mach=Buffer.alloc(64);mach.writeUInt32LE(0xfeedfacf,0);mach.writeUInt32LE(0x0100000c,4);
  checkNativeHeader(mach,"darwin","arm64");assert.throws(()=>checkNativeHeader(mach,"darwin","x64"),/native_arch_mismatch/);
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
