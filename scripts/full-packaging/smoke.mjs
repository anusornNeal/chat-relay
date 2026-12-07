import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import {generateKeyPairSync,sign} from "node:crypto";
import {installArtifact,readArchive} from "../../cli/mod-cache.mjs";
import {checkInstalledClosure,checkInstalledNativeClosure,checkNativeArchive} from "./pack.mjs";
import {REMOTE_FULL_CAPABILITIES} from "../../packages/full-contracts/remote-session.mjs";
import {assertCoreFirstArchive} from "./runtime-profile.mjs";
import {canonicalFixtureDirectory} from "../../test/fixtures/canonical-directory.mjs";

const dir=path.resolve(process.argv[2]||"");
const raw=JSON.parse(await fs.readFile(path.join(dir,"manifest.unsigned.json"),"utf8"));
const artifact=await fs.readFile(path.join(dir,"artifact.tar"));
const packed=readArchive(artifact);
assertCoreFirstArchive(raw,packed.records);
const nativeBinaries=checkNativeArchive(raw,packed);
const {publicKey,privateKey}=generateKeyPairSync("ed25519");
const payload=Buffer.from(JSON.stringify(raw));
// Disposable test trust, not release signing. Private key never leaves memory.
const envelope={keyId:"candidate-test",payload:payload.toString("base64"),signature:sign(null,payload,privateKey).toString("base64")};
const root=canonicalFixtureDirectory(await fs.mkdtemp(path.join(os.tmpdir(),"relay-full-closure-")));
try {
  const installed=await installArtifact(root,envelope,artifact,{trustedKeys:new Map([["candidate-test",publicKey.export({type:"spki",format:"pem"})]]),requestedVersion:raw.version,schemaVersion:0,coreVersion:raw.coreVersions[0],platform:process.platform,arch:process.arch,supportedCapabilities:[...REMOTE_FULL_CAPABILITIES]});
  await checkInstalledClosure(installed.directory);
  await checkInstalledNativeClosure(installed.directory,raw);
  console.log(JSON.stringify({ok:true,fixtureTrust:true,installedArtifactId:installed.artifactId,version:raw.version,mode:raw.metadata.mode,bytes:artifact.length,nativeBinaries,nativeClosure:"header-fingerprint-executable-mode",nativeRuntimeProbe:"separate-provider-and-MCP-verification"}));
}finally{await fs.rm(root,{recursive:true,force:true});}
