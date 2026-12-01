import fs from "node:fs/promises";
import path from "node:path";
import {createHash,randomUUID} from "node:crypto";
import {configDir} from "./config.mjs";
import {getAgentVersion} from "../agent/protocol.mjs";
import {prepareFullArtifact} from "./full-prepare.mjs";
import {regularFile} from "./full-release-files.mjs";
import {ModError} from "./mod-manifest.mjs";

const require=(ok,code)=>{if(!ok)throw new ModError(code);};
export function supportedFullNode(version=process.versions.node){
  const match=/^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if(!match)return false;
  const [major,minor,patch]=match.slice(1).map(Number);
  const atLeast=(m,p)=>minor>m||minor===m&&patch>=p;
  return major===22&&atLeast(23,4)||major===24&&atLeast(22,1)||major===26&&atLeast(12,1)||major>26;
}
// The public launcher uses only the release-specific pin bundled with Core.
export {officialFullSettings as readFullReleaseSettings} from "./full-release-official.mjs";
export function fullStateDirectory(home,{relayUrl,agentId}){
  require(typeof relayUrl==="string"&&typeof agentId==="string"&&/^[a-z0-9_-]{1,64}$/.test(agentId),"full_invalid_host_configuration");
  const normalized=new URL(relayUrl);
  require(["http:","https:"].includes(normalized.protocol)&&!normalized.username&&!normalized.password&&!normalized.hash&&!normalized.search,"full_invalid_host_configuration");
  const key=createHash("sha256").update(JSON.stringify([normalized.href.replace(/\/+$/,""),agentId])).digest("hex");
  return path.resolve(home,"full-state",key);
}
async function existingDirectory(directory){
  try{
    const stat=await fs.lstat(directory);require(stat.isDirectory()&&!stat.isSymbolicLink(),"full_unsafe_state_directory");return true;
  }catch(error){if(error.code==="ENOENT")return false;throw error;}
}
export async function inspectFullSchema(directory){
  if(!await existingDirectory(path.dirname(directory))||!await existingDirectory(directory))return 0;
  const file=path.join(directory,"sessions.sqlite");
  try{await regularFile(file,Number.MAX_SAFE_INTEGER);}
  catch(error){if(error.code==="ENOENT")return 0;throw error;}
  for(const sidecar of [file+"-wal",file+"-shm"]){
    try{await regularFile(sidecar,Number.MAX_SAFE_INTEGER);}
    catch(error){if(error.code!=="ENOENT")throw error;}
  }
  // Only explicit Full touches node:sqlite. Inspect without migration or
  // acquiring ownership; the supervised host independently checks again.
  const {DatabaseSync}=await import("node:sqlite");
  const db=new DatabaseSync(file,{readOnly:true});
  try{
    const version=db.prepare("PRAGMA user_version").get().user_version;
    const app=db.prepare("PRAGMA application_id").get().application_id;
    require(Number.isSafeInteger(version)&&version>=1&&app===0x4352464d,"full_storage_unrecognized");
    return version;
  }finally{db.close();}
}
export function localFullPrincipal(config,authentication){
  const accountId=authentication?.user?.id;
  const grants=authentication?.agents?.find(agent=>agent.id===config?.agentId)?.scopes;
  require(typeof accountId==="string"&&/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(accountId)&&Array.isArray(grants),"full_unauthorized");
  const scopes=["read","write","terminal"].filter(scope=>(grants.includes("*")||grants.includes(scope))&&(scope!=="terminal"||config.terminalEnabled!==false));
  require(scopes.includes("read"),"full_unauthorized");
  return {accountId,agentId:config.agentId,scopes};
}
// Official keys are release-specific; an unrelated development or previous
// release cache must never block a verified upgrade or weaken signature checks.
export function fullCacheRoot(home,settings,coreVersion){
  if(!settings.official)return path.resolve(home,"full-cache");
  require(typeof coreVersion==="string"&&/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(coreVersion),"full_invalid_release_configuration");
  return path.resolve(home,"full-cache-official",coreVersion);
}
export async function prepareFullLaunch({settings,config,principal,home=configDir(),nodeVersion=process.versions.node,coreVersion=getAgentVersion(),signal}){
  require(supportedFullNode(nodeVersion),"full_node_unsupported");
  const headless=settings.headless!==false;
  if(!headless)require(principal?.agentId===config.agentId&&principal.scopes?.includes("read"),"full_unauthorized");
  const sessionDirectory=fullStateDirectory(home,config);
  const schemaVersion=await inspectFullSchema(sessionDirectory);
  const artifact=await prepareFullArtifact({settings,cacheRoot:fullCacheRoot(home,settings,coreVersion),schemaVersion,coreVersion,signal});
  require(artifact.capabilities.includes("full.sessions"),"full_capability_unavailable");
  return {headless,coreRunnerId:randomUUID(),sessionDirectory,...(!headless?{localPrincipal:principal}:{}),artifact:{artifactId:artifact.artifactId,executablePath:artifact.executablePath,capabilities:[...artifact.capabilities]}};
}
