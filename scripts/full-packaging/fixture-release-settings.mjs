import path from "node:path";
import {readBounded} from "../../cli/full-release-files.mjs";
import {releaseSourceUrl} from "../../cli/full-release-source.mjs";
import {ModError,MAX_MANIFEST_BYTES} from "../../cli/mod-manifest.mjs";
const require=(ok,code)=>{if(!ok)throw new ModError(code);};
export async function readFixtureReleaseSettings({home,headless=true}={}){
  // Isolated source-checkout QA only; never packaged with the public CLI.
  let raw;
  try{raw=JSON.parse((await readBounded(path.join(home,"fixture-release.json"),MAX_MANIFEST_BYTES)).toString("utf8"));}
  catch(error){throw new ModError("full_invalid_release_configuration");}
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
