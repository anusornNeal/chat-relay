import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import {generateKeyPairSync} from "node:crypto";
import {execFileSync} from "node:child_process";
import {signCandidate} from "./sign.mjs";
import {verifySignedManifest,digest} from "../../cli/mod-manifest.mjs";
import {REMOTE_FULL_CAPABILITIES} from "../../packages/full-contracts/remote-session.mjs";
import {fetchOfficialFullRelease} from "../../cli/full-release-official.mjs";

const [operation,rootArg,outputArg]=process.argv.slice(2);
const version=JSON.parse(await fs.readFile("package.json","utf8")).version;
if(!/^\d+\.\d+\.\d+$/.test(version))throw Error("stable_core_version_required");
const commit=execFileSync("git",["rev-parse","HEAD"],{encoding:"utf8"}).trim();
const modes=["gui","headless"], keyId="official-release";
const prefix=mode=>"full-win32-x64-"+mode+"-";
const target=mode=>({coreVersion:version,requestedVersion:version+"-"+mode,platform:"win32",arch:"x64"});
const check=(ok,code)=>{if(!ok)throw Error(code);};
async function verifyPair(mode,publicKey,envelope,archive){
  const {manifest}=verifySignedManifest(envelope,{...target(mode),trustedKeys:new Map([[keyId,publicKey]]),schemaVersion:0,supportedCapabilities:[...REMOTE_FULL_CAPABILITIES]});
  const {metadata}=JSON.parse(Buffer.from(envelope.payload,"base64").toString("utf8"));
  check(metadata?.sourceCommit===commit&&metadata.sourceDirty===false,"official_source_mismatch");
  check(metadata.mode===mode&&metadata.guiRenderer===(mode==="gui"?"slint-skia-software":"none"),"official_renderer_mismatch");
  check(archive.length===manifest.sizeBytes&&digest(archive)===manifest.sha256,"official_archive_mismatch");
}
if(operation==="sign"){
  const root=path.resolve(rootArg),out=path.resolve(outputArg);
  const temp=await fs.mkdtemp(path.join(os.tmpdir(),"relay-release-sign-"));
  try{
    const {publicKey,privateKey}=generateKeyPairSync("ed25519");
    const pem=publicKey.export({type:"spki",format:"pem"});
    const keyFile=path.join(temp,"key.pem");
    await fs.writeFile(keyFile,privateKey.export({type:"pkcs8",format:"pem"}),{mode:0o600,flag:"wx"});
    await fs.mkdir(out,{recursive:true});
    for(const mode of modes){
      const candidate=path.join(root,version+"-"+mode+"-win32-x64"),signed=path.join(temp,mode);
      await signCandidate({candidate,keyFile,keyId,expectedCommit:commit,output:signed});
      const manifest=await fs.readFile(path.join(signed,"manifest.json"));
      const archive=await fs.readFile(path.join(signed,"artifact.tar"));
      await verifyPair(mode,pem,JSON.parse(manifest),archive);
      await fs.writeFile(path.join(out,prefix(mode)+"manifest.json"),manifest,{flag:"wx"});
      await fs.writeFile(path.join(out,prefix(mode)+"artifact.tar"),archive,{flag:"wx"});
    }
    await fs.writeFile(path.join(out,"public-pin.json"),JSON.stringify({version,publicKey:pem},null,2)+"\n",{flag:"wx"});
  }finally{await fs.rm(temp,{recursive:true,force:true});}
}else if(operation==="verify"){
  const root=path.resolve(rootArg);
  const pin=JSON.parse(await fs.readFile(path.join(root,"public-pin.json"),"utf8"));
  check(pin.version===version,"official_pin_mismatch");
  for(const mode of modes){
    const localManifest=JSON.parse(await fs.readFile(path.join(root,prefix(mode)+"manifest.json"),"utf8"));
    const remote=await fetchOfficialFullRelease(target(mode),AbortSignal.timeout(120000));
    check(JSON.stringify(remote.envelope)===JSON.stringify(localManifest),"published_manifest_mismatch");
    const chunks=[];for await(const chunk of remote.artifact)chunks.push(Buffer.from(chunk));
    await verifyPair(mode,pin.publicKey,remote.envelope,Buffer.concat(chunks));
  }
  // Only the public trust anchor is included in npm. Runtime binaries stay lazy.
  await fs.copyFile(path.join(root,"public-pin.json"),"cli/full-release-default.json");
  const packed=JSON.parse(execFileSync(process.platform==="win32"?"npm.cmd":"npm",["pack","--dry-run","--json","--ignore-scripts"],{encoding:"utf8",shell:process.platform==="win32"}))[0];
  check(packed.files.some(x=>x.path==="cli/full-release-default.json"),"public_pin_missing_from_npm");
}else throw Error("use sign <candidates> <assets> or verify <assets>");
