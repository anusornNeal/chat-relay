import fs from "node:fs/promises";
import {constants} from "node:fs";
import path from "node:path";
import {createHash,randomUUID} from "node:crypto";
import {configDir} from "./config.mjs";
import {getAgentVersion} from "../agent/protocol.mjs";
import {resolveFullMod} from "./mod-loader.mjs";
import {releaseSourceUrl,fetchFullRelease} from "./full-release-source.mjs";
import {ModError,MAX_ARTIFACT_BYTES,MAX_MANIFEST_BYTES} from "./mod-manifest.mjs";
import {REMOTE_FULL_CAPABILITIES} from "../packages/full-contracts/remote-session.mjs";

const require=(ok,code)=>{if(!ok)throw new ModError(code);};
async function regularFile(file,max){
  const stat=await fs.lstat(file);
  require(stat.isFile()&&!stat.isSymbolicLink()&&stat.size<=max,"full_unsafe_release_file");
  return stat;
}
async function readBounded(file,max){
  await regularFile(file,max);
  const handle=await fs.open(file,constants.O_RDONLY|(constants.O_NOFOLLOW??0));
  try{
    const stat=await handle.stat();require(stat.isFile()&&stat.size<=max,"full_unsafe_release_file");
    const bytes=Buffer.alloc(stat.size+1);let used=0;
    while(used<bytes.length){const {bytesRead}=await handle.read(bytes,used,bytes.length-used,null);if(!bytesRead)break;used+=bytesRead;}
    require(used===stat.size,"full_unsafe_release_file");
    return bytes.subarray(0,used);
  }finally{await handle.close();}
}
export function supportedFullNode(version=process.versions.node){
  const match=/^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if(!match)return false;
  const [major,minor,patch]=match.slice(1).map(Number);
  const atLeast=(m,p)=>minor>m||minor===m&&patch>=p;
  return major===22&&atLeast(23,4)||major===24&&atLeast(22,1)||major===26&&atLeast(12,1)||major>26;
}
export async function readFullReleaseSettings({home=configDir(),headless=true}={}){
  // Local explicit trust only. No release URL, key or version from relay
  // payloads, and no attempt to contact a server before configuration.
  let raw;
  try{raw=JSON.parse((await readBounded(path.join(home,"full-release.json"),MAX_MANIFEST_BYTES)).toString("utf8"));}
  catch(error){throw new ModError(error.code==="ENOENT"?"full_release_unconfigured":"full_invalid_release_configuration");}
  require(raw&&typeof raw==="object"&&!Array.isArray(raw)&&Object.keys(raw).every(k=>["headlessVersion","guiVersion","trustedKeys","sourceDirectory","guiSourceDirectory","sourceUrl","guiSourceUrl"].includes(k)),"full_invalid_release_configuration");
  const requestedVersion=headless?raw.headlessVersion:raw.guiVersion;
  require(typeof requestedVersion==="string"&&/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[A-Za-z0-9.-]+)?$/.test(requestedVersion)&&requestedVersion.length<=64,"full_invalid_release_configuration");
  const entries=Object.entries(raw.trustedKeys??{});
  require(raw.trustedKeys&&typeof raw.trustedKeys==="object"&&!Array.isArray(raw.trustedKeys)&&entries.length>=1&&entries.length<=8&&entries.every(([key,value])=>/^[A-Za-z0-9_-]{1,64}$/.test(key)&&typeof value==="string"&&value.length<=1024&&value.includes("BEGIN PUBLIC KEY")),"full_invalid_release_configuration");
  for(const value of [raw.sourceDirectory,raw.guiSourceDirectory])require(value===undefined||typeof value==="string"&&path.isAbsolute(value),"full_invalid_release_configuration");
  for(const url of [raw.sourceUrl,raw.guiSourceUrl])if(url!==undefined)releaseSourceUrl(url);
  const sourceDirectory=headless?raw.sourceDirectory:raw.guiSourceDirectory??(raw.guiSourceUrl?undefined:raw.sourceDirectory);
  const sourceUrl=headless?raw.sourceUrl:raw.guiSourceUrl??(raw.guiSourceDirectory?undefined:raw.sourceUrl);
  require(!(sourceDirectory&&sourceUrl),"full_invalid_release_configuration");
  return {headless,requestedVersion,trustedKeys:new Map(entries),sourceDirectory,sourceUrl};
}
async function* artifactBytes(file,signal){
  await regularFile(file,MAX_ARTIFACT_BYTES);
  const handle=await fs.open(file,constants.O_RDONLY|(constants.O_NOFOLLOW??0));
  try{
    const stat=await handle.stat();require(stat.isFile()&&stat.size<=MAX_ARTIFACT_BYTES,"full_unsafe_release_file");
    for await(const chunk of handle.createReadStream({autoClose:false,signal}))yield chunk;
  }finally{await handle.close();}
}
async function localRelease(directory,signal){
  const stat=await fs.lstat(directory);require(stat.isDirectory()&&!stat.isSymbolicLink(),"full_unsafe_release_file");
  const root=await fs.realpath(directory);
  const envelope=JSON.parse((await readBounded(path.join(root,"manifest.json"),MAX_MANIFEST_BYTES*2)).toString("utf8"));
  return {envelope,artifact:artifactBytes(path.join(root,"artifact.tar"),signal)};
}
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
export async function prepareFullLaunch({settings,config,principal,home=configDir(),nodeVersion=process.versions.node,coreVersion=getAgentVersion()}){
  require(supportedFullNode(nodeVersion),"full_node_unsupported");
  const sessionDirectory=fullStateDirectory(home,config);
  const schemaVersion=await inspectFullSchema(sessionDirectory);
  const result=await resolveFullMod({full:true,cacheRoot:path.resolve(home,"full-cache"),requestedVersion:settings.requestedVersion,coreVersion,platform:process.platform,arch:process.arch,schemaVersion,trustedKeys:settings.trustedKeys,supportedCapabilities:[...REMOTE_FULL_CAPABILITIES],...(settings.sourceDirectory?{provider:({signal})=>localRelease(settings.sourceDirectory,signal)}:settings.sourceUrl?{provider:({signal})=>fetchFullRelease(settings.sourceUrl,signal)}:{})});
  require(result.ok,result.reason??"full_unavailable");
  const artifact=result.artifact;
  require(artifact.capabilities.includes("full.sessions"),"full_capability_unavailable");
  const headless=settings.headless!==false;
  if(!headless)require(principal?.agentId===config.agentId&&principal.scopes?.includes("read"),"full_unauthorized");
  return {headless,coreRunnerId:randomUUID(),sessionDirectory,...(!headless?{localPrincipal:principal}:{}),artifact:{artifactId:artifact.artifactId,executablePath:artifact.executablePath,capabilities:[...artifact.capabilities]}};
}
