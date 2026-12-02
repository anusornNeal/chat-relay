// New releases are Core-first; legacy contracts remain for installed older agents
// and persisted session metadata. Never package the retired runtime providers.
export const CORE_FIRST_SCOPE="tracked-core-first-runtime-and-contracts";
const prefix="packages/full-runtime/src/";
export function retiredRuntimePath(name){
  if(!name.startsWith(prefix))return false;
  const relative=name.slice(prefix.length);
  return ["context/","intelligence/graph/","intelligence/impact/","integration/"].some(dir=>relative.startsWith(dir))||
    ["host/intelligence-provider.mjs","host/verification-provider.mjs","intelligence/files/index.mjs"].includes(relative);
}
export function retiredCapability(capability){
  return capability==="full.coding.prepare"||capability==="full.verification"||capability==="full.intelligence"||capability.startsWith("full.intelligence.");
}
export function coreFirstSource(name){return Boolean(name)&&!retiredRuntimePath(name);}
export function assertCoreFirstArchive(manifest,records){
  if(manifest.metadata?.sourceFingerprintScope!==CORE_FIRST_SCOPE)return;
  if(manifest.capabilities.some(retiredCapability)||manifest.metadata.parser!==undefined)throw Error("core_first_retired_capability");
  for(const name of records.keys())if(retiredRuntimePath(name)||name.split("/").includes("node_modules"))throw Error("core_first_retired_runtime");
}
