import * as fs from "node:fs/promises";
import path from "node:path";
import { digest, ModError, requireMod, portablePath, MAX_FILES, MAX_ARTIFACT_BYTES, MAX_MANIFEST_BYTES, verifySignedManifest } from "./mod-manifest.mjs";
const BLOCK = 512;
const text = bytes => bytes.subarray(0, bytes.indexOf(0) === -1 ? bytes.length : bytes.indexOf(0)).toString("utf8");
function octal(bytes) {
  const value = text(bytes).trim();
  requireMod(/^[0-7]+$/.test(value), "full_invalid_archive");
  const number = Number.parseInt(value, 8);
  requireMod(Number.isSafeInteger(number), "full_invalid_archive");
  return number;
}

// Strict uncompressed POSIX ustar subset, no PAX/GNU extensions, links or devices.
// The release packager must emit portable names and regular files only (directories optional).
export function readArchive(bytes) {
  requireMod(Buffer.isBuffer(bytes) && bytes.length <= MAX_ARTIFACT_BYTES && bytes.length % BLOCK === 0, "full_invalid_archive");
  const records = new Map();
  const folded = new Map();
  function register(name, directory, record) {
    const parts = name.split("/");
    for (let i = 1; i <= parts.length; i++) {
      const partial = parts.slice(0,i).join("/");
      const key = partial.toLowerCase();
      const isDir = i < parts.length || directory;
      const prev = folded.get(key);
      requireMod(!prev || (prev.name === partial && prev.directory && isDir), "full_archive_collision");
      if (!prev) folded.set(key, {name: partial,directory:isDir});
      requireMod(folded.size <= MAX_FILES, "full_archive_file_limit");
    }
    requireMod(!records.has(name), "full_archive_collision");
    records.set(name, record);
  }
  let offset = 0, ended = false;
  while (offset + BLOCK <= bytes.length) {
    const header = bytes.subarray(offset, offset + BLOCK);
    if (header.every(x => x === 0)) {
      requireMod(bytes.length - offset >= BLOCK*2 && bytes.subarray(offset).every(x=>x===0), "full_invalid_archive_end");
      ended = true; break;
    }
    const expected = octal(header.subarray(148,156));
    let sum = 0;
    for (let i=0;i<BLOCK;i++) sum += i>=148 && i<156 ? 32 : header[i];
    requireMod(sum===expected && text(header.subarray(257,263))==="ustar" &&
      text(header.subarray(263,265))==="00", "full_invalid_archive_header");
    const type=header[156];
    requireMod(type===0 || type===48 || type===53, "full_archive_entry_type");
    const directory=type===53;
    const prefix=text(header.subarray(345,500));
    const file=text(header.subarray(0,100));
    const name=portablePath((prefix ? prefix+"/"+file : file).replace(directory ? /\/$/ : /$^/,""));
    const size=octal(header.subarray(124,136));
    const mode=octal(header.subarray(100,108));
    const start=offset+BLOCK, end=start+size, next=start+Math.ceil(size/BLOCK)*BLOCK;
    requireMod(end<=bytes.length && next<=bytes.length && (!directory || size===0), "full_truncated_archive");
    requireMod((mode&0o7000)===0, "full_archive_entry_mode");
    register(name,directory,{directory, data:bytes.subarray(start,end), executable:!directory && !!(mode&0o111)});
    offset=next;
  }
  requireMod(ended && records.size>0, "full_invalid_archive_end");
  return {records, tree:folded};
}
async function ensureRoot(root) {
  await fs.mkdir(root,{recursive:true,mode:0o700});
  const stat=await fs.lstat(root);
  requireMod(stat.isDirectory()&&!stat.isSymbolicLink(), "full_unsafe_cache");
  return fs.realpath(root);
}
async function fileBytes(file, limit) {
  const stat=await fs.lstat(file);
  requireMod(stat.isFile()&&!stat.isSymbolicLink()&&stat.size<=limit, "full_unsafe_cache");
  return fs.readFile(file);
}
function verifyBytes(bytes, verified) {
  requireMod(bytes.length===verified.manifest.sizeBytes && digest(bytes)===verified.manifest.sha256, "full_integrity_mismatch");
  const archive=readArchive(bytes);
  requireMod(archive.records.has(verified.entrypoint) && !archive.records.get(verified.entrypoint).directory, "full_missing_entrypoint");
  return archive;
}
async function verifyTree(root, archive) {
  const pending=[""];
  const seen=new Set();
  while(pending.length) {
    const prefix=pending.pop();
    for(const name of await fs.readdir(path.join(root,prefix))) {
      const relative=prefix?prefix+"/"+name:name;
      if (!prefix && ["manifest.json","artifact.tar","complete.json"].includes(name)) continue;
      const expected=archive.tree.get(relative.toLowerCase());
      requireMod(expected && expected.name===relative && !seen.has(relative), "full_cache_extra_file");
      seen.add(relative);
      const full=path.join(root,relative);
      const stat=await fs.lstat(full);
      requireMod(!stat.isSymbolicLink(), "full_unsafe_cache");
      if(expected.directory) {
        requireMod(stat.isDirectory(),"full_cache_tree_mismatch"); pending.push(relative);
      } else {
        const original=archive.records.get(relative);
        requireMod(stat.isFile()&&stat.size===original.data.length &&
          digest(await fileBytes(full,MAX_ARTIFACT_BYTES))===digest(original.data),"full_cache_tree_mismatch");
        if(process.platform!=="win32") requireMod(Boolean(stat.mode&0o111)===original.executable,"full_cache_tree_mismatch");
      }
    }
  }
  requireMod(seen.size===archive.tree.size,"full_cache_tree_mismatch");
}
export async function verifyCacheEntry(directory, options) {
  const stat=await fs.lstat(directory);
  requireMod(stat.isDirectory()&&!stat.isSymbolicLink(),"full_unsafe_cache");
  let envelope, marker;
  try {
    envelope=JSON.parse((await fileBytes(path.join(directory,"manifest.json"),MAX_MANIFEST_BYTES*2)).toString("utf8"));
    marker=JSON.parse((await fileBytes(path.join(directory,"complete.json"),1024)).toString("utf8"));
  } catch(error) { throw new ModError(error.code==="ENOENT"?"full_cache_missing":error.code||"full_cache_invalid"); }
  const verified=verifySignedManifest(envelope,options);
  requireMod(path.basename(directory)===verified.artifactId && marker.artifactId===verified.artifactId &&
    marker.complete===true,"full_cache_invalid");
  const archive=verifyBytes(await fileBytes(path.join(directory,"artifact.tar"),MAX_ARTIFACT_BYTES),verified);
  await verifyTree(directory,archive);
  return {...verified, directory, executablePath:path.join(directory,verified.entrypoint)};
}
export async function findCached(root, options) {
  let names,canonical;
  try {
    const stat=await fs.lstat(root);
    requireMod(stat.isDirectory()&&!stat.isSymbolicLink(),"full_unsafe_cache");
    canonical=await fs.realpath(root);
    names=await fs.readdir(canonical);
  } catch(error) { if(error.code==="ENOENT") return null; throw error; }
  const entries=names.filter(name=>/^[a-f0-9]{64}$/.test(name));
  requireMod(entries.length<=512,"full_cache_entry_limit");
  const compatible=[];
  let failure=null;
  for(const name of entries) {
    try { compatible.push(await verifyCacheEntry(path.join(canonical,name),options)); }
    catch(error) {
      if(!["full_version_mismatch","full_core_incompatible","full_target_incompatible"].includes(error.code)) failure=error;
    }
  }
  requireMod(compatible.length<=1,"full_cache_ambiguous","Multiple signed artifacts match the requested version; select an explicit release identity.");
  if(!compatible.length && failure) throw failure;
  return compatible[0]||null;
}
export async function installArtifact(root, envelope, bytes, options) {
  const verified=verifySignedManifest(envelope,options);
  const archive=verifyBytes(bytes,verified);
  const canonical=await ensureRoot(root);
  const destination=path.join(canonical,verified.artifactId);
  try { return await verifyCacheEntry(destination,options); }
  catch(error) { if(!["ENOENT","full_cache_missing"].includes(error.code)) throw error; }
  const stage=await fs.mkdtemp(path.join(canonical,".stage-"));
  try {
    const directories=[...archive.tree.values()].filter(x=>x.directory).sort((a,b)=>a.name.split("/").length-b.name.split("/").length);
    for(const entry of directories) await fs.mkdir(path.join(stage,entry.name),{mode:0o700});
    for(const [name,record] of archive.records) {
      if(!record.directory) await fs.writeFile(path.join(stage,name),record.data,{flag:"wx",mode:record.executable?0o700:0o600});
    }
    await fs.writeFile(path.join(stage,"manifest.json"),JSON.stringify({keyId:envelope.keyId,payload:envelope.payload,signature:envelope.signature}),{flag:"wx",mode:0o600});
    await fs.writeFile(path.join(stage,"artifact.tar"),bytes,{flag:"wx",mode:0o600});
    await verifyTree(stage,archive);
    await fs.writeFile(path.join(stage,"complete.json"),JSON.stringify({artifactId:verified.artifactId,complete:true}),{flag:"wx",mode:0o600});
    // Immutable, nonempty destination; concurrent winners are reverified, never replaced.
    // Unique staging dirs mean no installer lock can be held over a job or orphaned by a crash.
    try { await fs.rename(stage,destination); }
    catch(error) {
      if(!["EEXIST","ENOTEMPTY","EPERM","EACCES"].includes(error.code)) throw error;
      return await verifyCacheEntry(destination,options);
    }
    return await verifyCacheEntry(destination,options);
  } finally { await fs.rm(stage,{recursive:true,force:true}); }
}
