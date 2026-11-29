import * as fs from "node:fs/promises";
import { ModError, requireMod, verifySignedManifest, MAX_ARTIFACT_BYTES } from "./mod-manifest.mjs";
import { findCached, installArtifact } from "./mod-cache.mjs";

const errors = Object.freeze({
  full_cache_missing:"No verified cached Full artifact. Connect to the configured first-party release source or explicitly use Lite.",
  full_release_unconfigured:"A pinned compatible Full version and trusted release configuration are required.",
  full_download_failed:"Download failed; the existing cache was not replaced.",
  full_unsafe_cache:"The configured cache is not a safe local directory."
});
async function collectArtifact(body, expected) {
  if(Buffer.isBuffer(body)) {
    requireMod(body.length===expected,"full_integrity_mismatch"); return body;
  }
  requireMod(body && typeof body[Symbol.asyncIterator]==="function","full_download_failed");
  const chunks=[]; let size=0;
  for await(const chunk of body) {
    requireMod(Buffer.isBuffer(chunk)||chunk instanceof Uint8Array,"full_download_failed");
    size+=chunk.byteLength;
    requireMod(size<=expected && size<=MAX_ARTIFACT_BYTES,"full_artifact_too_large");
    chunks.push(Buffer.from(chunk));
  }
  requireMod(size===expected,"full_truncated_archive");
  return Buffer.concat(chunks,size);
}
// Release transport and key provisioning are injected by the first-party integration.
// A provider must obey the AbortSignal and return bounded signed metadata + streamed bytes.
// Never invoke a package installer or run package lifecycle scripts.
export async function resolveFullMod({ full=false, cacheRoot, requestedVersion, provider,
  runningArtifactId, timeoutMs=60000, ...options }={}) {
  if(!full) return {ok:true,mode:"lite"};
  try {
    requireMod(typeof cacheRoot==="string"&&cacheRoot.length>0 &&
      typeof requestedVersion==="string"&&requestedVersion.length>0,"full_release_unconfigured");
    const target={...options,requestedVersion};
    try {
      const stat=await fs.lstat(cacheRoot);
      requireMod(stat.isDirectory()&&!stat.isSymbolicLink(),"full_unsafe_cache");
    } catch(error) { if(error.code!=="ENOENT") throw error; }
    let artifact=await findCached(cacheRoot,target);
    if(!artifact) {
      requireMod(typeof provider==="function","full_cache_missing");
      requireMod(Number.isSafeInteger(timeoutMs)&&timeoutMs>0&&timeoutMs<=120000,"full_invalid_timeout");
      const controller=new AbortController();
      let timer;
      let download;
      try {
        download=await Promise.race([
          (async()=>{
            const release=await provider({requestedVersion,coreVersion:target.coreVersion,platform:target.platform,arch:target.arch,signal:controller.signal});
            requireMod(!controller.signal.aborted,"full_download_timeout");
            const verified=verifySignedManifest(release?.envelope,target);
            const bytes=await collectArtifact(release?.artifact,verified.manifest.sizeBytes);
            requireMod(!controller.signal.aborted,"full_download_timeout");
            return {envelope:release.envelope,bytes};
          })(),
          new Promise((_,reject)=>{ timer=setTimeout(()=>{controller.abort();reject(new ModError("full_download_timeout"));},timeoutMs); })
        ]);
      } finally { clearTimeout(timer); }
      artifact=await installArtifact(cacheRoot,download.envelope,download.bytes,target);
    }
    return {ok:true,mode:"full",activation:runningArtifactId&&runningArtifactId!==artifact.artifactId?"restart-required":"ready",artifact};
  } catch(error) {
    const code=error instanceof ModError ? error.code : "full_download_failed";
    return {ok:false,error:"full_unavailable",reason:code,message:errors[code]|| (error instanceof ModError?error.message:errors.full_download_failed),fallback:"explicit-lite-only"};
  }
}
