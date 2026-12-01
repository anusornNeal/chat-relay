import {createPublicKey} from "node:crypto";
import {readBounded} from "./full-release-files.mjs";
import {fetchReleasePair} from "./full-release-source.mjs";
import {getAgentVersion} from "../agent/protocol.mjs";
import {ModError} from "./mod-manifest.mjs";
import {fileURLToPath} from "node:url";

const keyId="official-release";
const pinFile=fileURLToPath(new URL("./full-release-default.json",import.meta.url));
const fail=code=>{throw new ModError(code);};
const stableVersion=v=>typeof v==="string"&&/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(v);
export function officialTarget({coreVersion,requestedVersion,platform,arch}){
  // Only Windows x64 has native release qualification for this launch.
  if(platform!=="win32"||arch!=="x64")fail("full_official_target_unsupported");
  if(!stableVersion(coreVersion)||![coreVersion+"-gui",coreVersion+"-headless"].includes(requestedVersion))
    fail("full_invalid_release_configuration");
  const mode=requestedVersion.endsWith("-gui")?"gui":"headless";
  return {base:new URL("https://github.com/anusornNeal/chat-relay/releases/download/v"+coreVersion+"/"),prefix:"full-"+platform+"-"+arch+"-"+mode+"-"};
}
// The release CI embeds this public-only pin in the published Core package.
// No TOFU, server-provided key or runtime signing-key access.
export async function officialFullSettings({headless=true,coreVersion=getAgentVersion(),platform=process.platform,arch=process.arch,pinPath=pinFile}={}){
  const requestedVersion=coreVersion+(headless?"-headless":"-gui");
  officialTarget({coreVersion,requestedVersion,platform,arch});
  let pin;try{pin=JSON.parse((await readBounded(pinPath,4096)).toString("utf8"));}
  catch(e){fail(e.code==="ENOENT"?"full_release_unconfigured":"full_invalid_release_configuration");}
  if(pin?.version!==coreVersion||typeof pin.publicKey!=="string"||pin.publicKey.length>1024)fail("full_invalid_release_configuration");
  try{if(createPublicKey(pin.publicKey).asymmetricKeyType!=="ed25519")fail("full_invalid_release_configuration");}
  catch{fail("full_invalid_release_configuration");}
  return {headless,requestedVersion,trustedKeys:new Map([[keyId,pin.publicKey]]),official:true};
}
export function fetchOfficialFullRelease(target,signal,fetcher=fetch){
  const {base,prefix}=officialTarget(target);
  // Github release assets redirect once to a signed CDN URL. Never follow
  // arbitrary hosts, credentials, ports, non-HTTPS or further redirects.
  const download=async(url,options)=>{
    let response=await fetcher(url,{...options,redirect:"manual"});
    if([301,302,303,307,308].includes(response.status)){
      let next;try{next=new URL(response.headers.get("location"));}catch{fail("full_download_failed");}
      if(next.protocol!=="https:"||next.username||next.password||next.port||next.hash||
        !["release-assets.githubusercontent.com","objects.githubusercontent.com"].includes(next.hostname))fail("full_download_failed");
      await response.body?.cancel();
      response=await fetcher(next,options);
    }
    return response;
  };
  return fetchReleasePair(name=>new URL(prefix+name,base),signal,download);
}
