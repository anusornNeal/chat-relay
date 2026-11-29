import { createHash, createPublicKey, verify } from "node:crypto";
import { negotiateManifest } from "../packages/full-contracts/index.mjs";

export const MAX_ARTIFACT_BYTES = 256 * 1024 * 1024;
export const MAX_MANIFEST_BYTES = 64 * 1024;
export const MAX_FILES = 8192;
export class ModError extends Error {
  constructor(code, message = code) { super(message); this.name = "ModError"; this.code = code; }
}
export function requireMod(condition, code, message) { if (!condition) throw new ModError(code, message); }
export const digest = value => createHash("sha256").update(value).digest("hex");

// A portable archive path is deliberately narrower than the host filesystem.
// Case-folded collisions, Windows devices, ADS, trailing dots and traversal are rejected.
export function portablePath(value) {
  requireMod(typeof value === "string" && value.length > 0 && value.length <= 240, "full_unsafe_path");
  const parts = value.split("/");
  requireMod(parts.every(part => /^[A-Za-z0-9_.@+-]+$/.test(part) &&
    part !== "." && part !== ".." && !part.endsWith(".") &&
    !/^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(part)), "full_unsafe_path");
  requireMod(!["manifest.json", "artifact.tar", "complete.json"].includes(parts[0].toLowerCase()), "full_reserved_path");
  return value;
}
function decodeBase64(value, max) {
  requireMod(typeof value === "string" && value.length <= Math.ceil(max / 3) * 4 &&
    /^[A-Za-z0-9+/]+={0,2}$/.test(value), "full_invalid_signed_manifest");
  const data = Buffer.from(value, "base64");
  requireMod(data.length <= max && data.toString("base64") === value, "full_invalid_signed_manifest");
  return data;
}
export function verifySignedManifest(envelope, { trustedKeys, requestedVersion, schemaVersion, ...target }) {
  requireMod(envelope && typeof envelope === "object" && typeof envelope.keyId === "string" &&
    /^[A-Za-z0-9_-]{1,64}$/.test(envelope.keyId), "full_invalid_signed_manifest");
  requireMod(trustedKeys instanceof Map && trustedKeys.has(envelope.keyId), "full_untrusted_signer",
    "No trusted first-party signing key for this artifact.");
  const payload = decodeBase64(envelope.payload, MAX_MANIFEST_BYTES);
  const signature = decodeBase64(envelope.signature, 64);
  let key;
  try { key = createPublicKey(trustedKeys.get(envelope.keyId)); } catch { throw new ModError("full_untrusted_signer"); }
  requireMod(key.asymmetricKeyType === "ed25519" && signature.length === 64 &&
    verify(null, payload, key, signature), "full_bad_signature");
  let raw;
  try { raw = JSON.parse(payload.toString("utf8")); } catch { throw new ModError("full_invalid_signed_manifest"); }
  let negotiated;
  try { negotiated = negotiateManifest(raw, target); } catch (error) { throw new ModError(error.code || "full_invalid_manifest"); }
  const { manifest, capabilities } = negotiated;
  requireMod(manifest.version === requestedVersion, "full_version_mismatch");
  requireMod(manifest.sizeBytes <= MAX_ARTIFACT_BYTES, "full_artifact_too_large");
  const entrypoint = portablePath(raw.entrypoint);
  requireMod(entrypoint.endsWith(".mjs"), "full_invalid_entrypoint");
  const schema = raw.schema;
  requireMod(schema && [schema.minReadable, schema.maxReadable, schema.writeVersion].every(x => Number.isSafeInteger(x) && x >= 0) &&
    schema.minReadable <= schema.maxReadable && schema.writeVersion >= schema.minReadable &&
    schema.writeVersion <= schema.maxReadable, "full_invalid_schema_contract");
  requireMod(Number.isSafeInteger(schemaVersion) && schemaVersion >= 0, "full_schema_unknown",
    "Inspect the local datastore schema before selecting a runtime.");
  requireMod(schemaVersion >= schema.minReadable && schemaVersion <= schema.maxReadable &&
    schema.writeVersion >= schemaVersion, "full_schema_incompatible",
    "Keep the current runtime or use a compatible migration/recovery artifact; no state was changed.");
  return Object.freeze({ manifest: Object.freeze({...manifest, coreVersions:Object.freeze(manifest.coreVersions), capabilities:Object.freeze(manifest.capabilities)}),
    capabilities: Object.freeze(capabilities), artifactId: digest(payload), entrypoint,
    schema: Object.freeze({minReadable:schema.minReadable,maxReadable:schema.maxReadable,writeVersion:schema.writeVersion}) });
}
