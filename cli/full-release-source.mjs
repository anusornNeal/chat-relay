import {ModError,MAX_ARTIFACT_BYTES,MAX_MANIFEST_BYTES} from "./mod-manifest.mjs";

const require=(ok,code)=>{if(!ok)throw new ModError(code);};
export function releaseSourceUrl(value){
  let url;try{url=new URL(value);}catch{throw new ModError("full_invalid_release_configuration");}
  require(url.protocol==="https:"&&!url.username&&!url.password&&!url.search&&!url.hash,"full_invalid_release_configuration");
  if(!url.pathname.endsWith("/"))url.pathname+="/";
  return url.href;
}
async function boundedBytes(response,maximum){
  require(response.ok&&response.body,"full_download_failed");
  const advertised=response.headers.get("content-length");
  require(advertised===null||/^\d+$/.test(advertised)&&Number(advertised)<=maximum,"full_artifact_too_large");
  const chunks=[];let size=0;
  for await(const chunk of response.body){size+=chunk.byteLength;require(size<=maximum,"full_artifact_too_large");chunks.push(Buffer.from(chunk));}
  return Buffer.concat(chunks,size);
}
// Explicit local release configuration only; no request-controlled URLs,
// credentials, cookies, redirects, package scripts or mutable version aliases.
export async function fetchFullRelease(source,signal,fetcher=fetch){
  const base=releaseSourceUrl(source);
  const options={signal,redirect:"error",credentials:"omit"};
  const response=await fetcher(new URL("manifest.json",base),options);
  const bytes=await boundedBytes(response,MAX_MANIFEST_BYTES*2);
  let envelope;try{envelope=JSON.parse(bytes.toString("utf8"));}catch{throw new ModError("full_invalid_signed_manifest");}
  // Delay the archive GET until the resolver has verified the manifest's
  // signature, exact version, target and schema compatibility.
  async function* artifact(){
    const response=await fetcher(new URL("artifact.tar",base),options);
    require(response.ok&&response.body,"full_download_failed");
    const advertised=response.headers.get("content-length");
    require(advertised===null||/^\d+$/.test(advertised)&&Number(advertised)<=MAX_ARTIFACT_BYTES,"full_artifact_too_large");
    let size=0;
    for await(const chunk of response.body){size+=chunk.byteLength;require(size<=MAX_ARTIFACT_BYTES,"full_artifact_too_large");yield chunk;}
  }
  return {envelope,artifact:artifact()};
}
