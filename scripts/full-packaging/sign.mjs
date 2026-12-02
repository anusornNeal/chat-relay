import fs from "node:fs/promises";
import path from "node:path";
import {createPrivateKey,createPublicKey,sign} from "node:crypto";
import {parseArgs} from "node:util";
import {pathToFileURL,fileURLToPath} from "node:url";
import {execFileSync} from "node:child_process";
import {digest,verifySignedManifest,MAX_MANIFEST_BYTES,MAX_ARTIFACT_BYTES} from "../../cli/mod-manifest.mjs";
import {readArchive} from "../../cli/mod-cache.mjs";
import {checkNativeArchive} from "./pack.mjs";
import {CORE_FIRST_SCOPE,coreFirstSource,assertCoreFirstArchive} from "./runtime-profile.mjs";
import {REMOTE_FULL_CAPABILITIES} from "../../packages/full-contracts/remote-session.mjs";

// Signing is explicit and offline. This neither uploads nor approves a release.
// The caller supplies a protected Ed25519 key; never print/copy its contents.
export async function signCandidate({candidate,keyFile,keyId,expectedCommit,output,sourceRepository=fileURLToPath(new URL("../../",import.meta.url))}){
  if(!/^[A-Za-z0-9_-]{1,64}$/.test(keyId??"")||!/^[a-f0-9]{40}$/.test(expectedCommit??""))throw Error("explicit_signer_and_source_required");
  const source=path.resolve(candidate),target=path.resolve(output);
  if(source===target)throw Error("separate_release_directory_required");
  const read=async(file,max)=>{
    const stat=await fs.lstat(file);
    if(!stat.isFile()||stat.isSymbolicLink()||stat.size>max)throw Error("unsafe_signing_input");
    const bytes=await fs.readFile(file);if(bytes.length!==stat.size)throw Error("signing_input_changed");return bytes;
  };
  const manifest=await read(path.join(source,"manifest.unsigned.json"),MAX_MANIFEST_BYTES);
  const raw=JSON.parse(manifest.toString("utf8"));
  if(raw.metadata?.sourceCommit!==expectedCommit||raw.metadata?.sourceDirty!==false||!raw.metadata?.sourceFingerprint)throw Error("clean_revision_bound_candidate_required");
  const archive=await read(path.join(source,"artifact.tar"),MAX_ARTIFACT_BYTES);
  if(archive.length!==raw.sizeBytes||digest(archive)!==raw.sha256)throw Error("candidate_integrity_mismatch");
  const packed=readArchive(archive);
  const packedMetadata=packed.records.get("release-metadata.json");
  if(!packedMetadata||JSON.stringify(JSON.parse(packedMetadata.data.toString("utf8")))!==JSON.stringify(raw.metadata))throw Error("candidate_metadata_mismatch");
  const git=(...args)=>execFileSync("git",["-C",path.resolve(sourceRepository),...args],{maxBuffer:32*1024*1024});
  const scope=raw.metadata.sourceFingerprintScope;
  if(scope!==undefined&&scope!=="tracked-runtime-and-contracts"&&scope!==CORE_FIRST_SCOPE)throw Error("unknown_source_fingerprint_scope");
  assertCoreFirstArchive(raw,packed.records);
  const files=git("ls-tree","-r","--name-only","-z",expectedCommit,"--","packages/full-contracts","packages/full-runtime").toString("utf8").split("\0").filter(scope===CORE_FIRST_SCOPE?coreFirstSource:Boolean).sort();
  if(files.length===0)throw Error("reviewed_source_tree_required");
  const fingerprints=[];
  for(const name of files){
    const entry=packed.records.get(name),reviewed=git("show",expectedCommit+":"+name);
    if(!entry||!entry.data.equals(reviewed))throw Error("candidate_source_mismatch");
    fingerprints.push([name,digest(entry.data)]);
  }
  if(digest(Buffer.from(JSON.stringify(fingerprints)))!==raw.metadata.sourceFingerprint)throw Error("candidate_source_fingerprint_mismatch");
  // Target/native executability and capability closure are checked before the
  // signing key is read, without executing any candidate code or native file.
  checkNativeArchive(raw,packed);
  const secret=await read(path.resolve(keyFile),16384);
  let privateKey;try{privateKey=createPrivateKey(secret);}finally{secret.fill(0);}
  if(privateKey.asymmetricKeyType!=="ed25519")throw Error("ed25519_required");
  const publicKey=createPublicKey(privateKey).export({format:"pem",type:"spki"});
  const envelope={keyId,payload:manifest.toString("base64"),signature:sign(null,manifest,privateKey).toString("base64")};
  verifySignedManifest(envelope,{trustedKeys:new Map([[keyId,publicKey]]),requestedVersion:raw.version,schemaVersion:raw.schema.writeVersion,coreVersion:raw.coreVersions[0],platform:raw.platform,arch:raw.arch,supportedCapabilities:[...REMOTE_FULL_CAPABILITIES]});
  await fs.mkdir(path.dirname(target),{recursive:true});
  const stage=await fs.mkdtemp(path.join(path.dirname(target),".signed-full-"));
  try{
    await fs.writeFile(path.join(stage,"manifest.json"),JSON.stringify(envelope,null,2)+"\n",{flag:"wx"});
    await fs.writeFile(path.join(stage,"artifact.tar"),archive,{flag:"wx"});
    await fs.writeFile(path.join(stage,"public-key.pem"),publicKey,{flag:"wx"});
    try{await fs.lstat(target);throw Error("release_destination_exists");}catch(error){if(error.code!=="ENOENT")throw error;}
    await fs.rename(stage,target);
  }finally{await fs.rm(stage,{recursive:true,force:true});}
  return {output:target,keyId,sourceCommit:expectedCommit,sha256:raw.sha256,version:raw.version,signature:"verified",nativeSigning:raw.metadata.nativeSigning,published:false};
}
if(process.argv[1]&&pathToFileURL(path.resolve(process.argv[1])).href===import.meta.url){
  const {values}=parseArgs({options:{candidate:{type:"string"},"key-file":{type:"string"},"key-id":{type:"string"},"expected-commit":{type:"string"},output:{type:"string"}}});
  console.log(JSON.stringify(await signCandidate({candidate:values.candidate,keyFile:values["key-file"],keyId:values["key-id"],expectedCommit:values["expected-commit"],output:values.output}),null,2));
}
