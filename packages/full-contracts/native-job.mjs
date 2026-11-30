// Private native containment descriptors. Public callers never supply these.
// A protocol is an exact audited provider contract, not an extensible name.
const providers=Object.freeze({
  win32:Object.freeze({protocol:"windows-job-guard-v1",magic:"RLYJOB1\0",guardBytes:78,helper:"relay-full-job.exe",identityScheme:"windows-filetime",containment:"windows-job-object",maxReason:2}),
  linux:Object.freeze({protocol:"linux-pidns-guard-v1",magic:"RLYLNX1\0",guardBytes:160,helper:"relay-full-job",identityScheme:"linux-pidns-init-starttime",containment:"linux-pid-namespace",maxReason:3}),
});
export const NATIVE_RECOVERY_PROTOCOLS=Object.freeze(Object.values(providers).map(value=>value.protocol));
export function nativeJobPlatform(platform){return Object.hasOwn(providers,platform)?providers[platform]:null;}
export function validNativeRecovery(value){
  return value!==null&&typeof value==="object"&&!Array.isArray(value)&&Object.hasOwn(value,"protocol")&&Object.hasOwn(value,"token")&&
    NATIVE_RECOVERY_PROTOCOLS.includes(value.protocol)&&typeof value.token==="string"&&
    /^[a-f0-9]{64}$/.test(value.token)&&Object.keys(value).length===2;
}
