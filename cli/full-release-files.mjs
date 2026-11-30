import fs from "node:fs/promises";
import {constants} from "node:fs";
import path from "node:path";
import {requireMod,MAX_ARTIFACT_BYTES,MAX_MANIFEST_BYTES} from "./mod-manifest.mjs";

const require=requireMod;
export async function regularFile(file,max){
  const stat=await fs.lstat(file);
  require(stat.isFile()&&!stat.isSymbolicLink()&&stat.size<=max,"full_unsafe_release_file");
  return stat;
}
export async function readBounded(file,max){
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
async function* artifactBytes(file,signal){
  await regularFile(file,MAX_ARTIFACT_BYTES);
  const handle=await fs.open(file,constants.O_RDONLY|(constants.O_NOFOLLOW??0));
  try{
    const stat=await handle.stat();require(stat.isFile()&&stat.size<=MAX_ARTIFACT_BYTES,"full_unsafe_release_file");
    for await(const chunk of handle.createReadStream({autoClose:false,signal}))yield chunk;
  }finally{await handle.close();}
}
export async function localRelease(directory,signal){
  const stat=await fs.lstat(directory);require(stat.isDirectory()&&!stat.isSymbolicLink(),"full_unsafe_release_file");
  const root=await fs.realpath(directory);
  const envelope=JSON.parse((await readBounded(path.join(root,"manifest.json"),MAX_MANIFEST_BYTES*2)).toString("utf8"));
  return {envelope,artifact:artifactBytes(path.join(root,"artifact.tar"),signal)};
}
