import fs from "node:fs/promises";
import {constants} from "node:fs";
import path from "node:path";
import {execFile} from "node:child_process";
import {promisify} from "node:util";
import {createHash} from "node:crypto";
const exec=promisify(execFile);
const skipDirs=new Set([".git",".workspace","workspace","node_modules",".gradle",".idea",".cache",".next","build","dist","target","coverage","out","vendor"]);
const sensitive=/^(?:\.env(?:\.|$)|\.npmrc|\.pypirc|\.netrc|\.ssh|id_(?:rsa|ed25519|ecdsa)(?:\.|$)|(?:credentials?|secrets?)(?:[._-]|$))|\.(?:pem|key|p12|pfx|jks|keystore)$/i;
const generated=/\.(?:min\.js|map|class|jar|apk|aab|dex|so|dll|exe|png|jpe?g|gif|webp|ico|pdf|zip|gz|tgz|woff2?|ttf)$/i;
export function eligiblePath(relative){
  if(typeof relative!=="string"||relative.length===0||relative.length>1024||relative.includes("\\")||/[\u0000-\u001f:]/.test(relative)||relative.startsWith("/"))return false;
  const parts=relative.split("/");
  if(parts.some(p=>!p||p==="."||p===".."||skipDirs.has(p.toLowerCase())||sensitive.test(p)))return false;
  return !generated.test(parts.at(-1));
}
const samePath=(a,b)=>process.platform==="win32"?a.toLowerCase()===b.toLowerCase():a===b;
const inside=(root,target)=>{const r=path.relative(root,target);return r===""||(!r.startsWith(".."+path.sep)&&r!==".."&&!path.isAbsolute(r));};
const stampOf=s=>[s.dev,s.ino,s.size,s.mtimeNs,s.ctimeNs].map(String).join(":");
const digest=bytes=>"sha256:"+createHash("sha256").update(bytes).digest("hex");
const missing=e=>e?.code==="ENOENT"||e?.code==="ENOTDIR";
async function git(root,args,timeoutMs){
  const {stdout}=await exec("git",["-C",root,"--literal-pathspecs","--no-optional-locks","-c","core.fsmonitor=false","-c",`core.hooksPath=${process.platform==="win32"?"NUL":"/dev/null"}`,...args],{encoding:"utf8",windowsHide:true,timeout:timeoutMs,maxBuffer:8*1024*1024,env:{...process.env,GIT_TERMINAL_PROMPT:"0"}});
  return stdout;
}
/**
 * Git enumerates tracked and nonignored untracked files in the selected
 * worktree. The trusted broker supplies canonical scope/authorization.
 * Never follow symlinks/junctions; ignore and secret policy are independent.
 */
export async function createGitFileSource({root,checkTarget,maxPaths=20000,maxFileBytes=256*1024,gitTimeoutMs=15000}={}){
  if(typeof root!=="string"||!path.isAbsolute(root)||typeof checkTarget!=="function")throw new Error("full_file_source_scope_required");
  if(!Number.isSafeInteger(maxPaths)||maxPaths<1||maxPaths>100000||!Number.isSafeInteger(maxFileBytes)||maxFileBytes<1||maxFileBytes>1024*1024)throw new Error("full_file_source_limit");
  if(!Number.isSafeInteger(gitTimeoutMs)||gitTimeoutMs<1000||gitTimeoutMs>15000)throw new Error("full_file_source_limit");
  root=await fs.realpath(root);
  if(await checkTarget(root)!==true)throw new Error("full_unauthorized");
  const top=(await git(root,["rev-parse","--show-toplevel"],gitTimeoutMs)).trim();
  if(!samePath(await fs.realpath(top),root))throw new Error("full_file_source_worktree_root_required");
  async function head(){
    try{return (await git(root,["rev-parse","--verify","--quiet","HEAD"],gitTimeoutMs)).trim();}
    catch(error){if(error.code===1)return null;throw error;}
  }
  async function list({paths}={}){
    if(await checkTarget(root)!==true)throw new Error("full_unauthorized");
    if(paths!==undefined&&(!Array.isArray(paths)||paths.length>256||paths.some(p=>!eligiblePath(p))))throw new Error("full_invalid_file_hints");
    const observations=await Promise.allSettled([
      git(root,["ls-files","-z","--cached","--others","--exclude-standard",...(paths?["--",...paths]:[])],gitTimeoutMs),
      head()
    ]);
    const failed=observations.find(result=>result.status==="rejected");
    if(failed)throw failed.reason;
    const raw=observations[0].value,observedHead=observations[1].value;
    const unique=new Map();
    let aliases=0;
    for(const name of raw.split("\0")){
      if(!eligiblePath(name))continue;
      const key=process.platform==="win32"?name.toLowerCase():name;
      if(unique.has(key)&&unique.get(key)!==name){aliases++;continue;}
      unique.set(key,name);
    }
    const names=[...unique.values()].sort();
    return {paths:names.slice(0,maxPaths),head:observedHead,complete:names.length<=maxPaths&&aliases===0,omitted:Math.max(0,names.length-maxPaths)+aliases};
  }
  async function locate(relative){
    if(!eligiblePath(relative))return {state:"excluded"};
    const target=path.resolve(root,...relative.split("/"));
    if(!inside(root,target)||await checkTarget(target)!==true)throw new Error("full_unauthorized");
    try{
      const info=await fs.lstat(target,{bigint:true});
      if(!info.isFile()||info.isSymbolicLink())return {state:"excluded"};
      const canonical=await fs.realpath(target);
      if(!inside(root,canonical)||!samePath(target,canonical)||await checkTarget(canonical)!==true)return {state:"excluded"};
      return {state:"file",target,stamp:stampOf(info),size:Number(info.size)};
    }catch(error){if(missing(error))return {state:"missing"};throw error;}
  }
  async function stamp(relative){
    const found=await locate(relative);
    return found.state==="file"?found.stamp:found.state;
  }
  async function read(relative,prior){
    let info;
    try{info=await locate(relative);}
    catch(error){if(error.message==="full_unauthorized")throw error;return {state:"unreadable"};}
    if(info.state!=="file")return {state:info.state,stamp:info.state};
    if(prior&&prior.stamp===info.stamp)return {state:"ready",entry:prior,stamp:info.stamp,reused:true};
    if(info.size>maxFileBytes)return {state:"too-large",stamp:info.stamp};
    let handle;
    try{
      handle=await fs.open(info.target,constants.O_RDONLY|(constants.O_NOFOLLOW??0));
      const before=await handle.stat({bigint:true});
      if(!before.isFile()||stampOf(before)!==info.stamp)return {state:"changed"};
      const buffer=Buffer.allocUnsafe(info.size+1);
      let size=0;
      while(size<buffer.length){
        const {bytesRead}=await handle.read(buffer,size,buffer.length-size,null);
        if(!bytesRead)break;size+=bytesRead;
      }
      const after=await handle.stat({bigint:true});
      if(size!==info.size||stampOf(after)!==info.stamp||await stamp(relative)!==info.stamp)return {state:"changed"};
      const bytes=buffer.subarray(0,size);
      if(bytes.includes(0))return {state:"excluded",stamp:info.stamp};
      let text;
      try{text=new TextDecoder("utf-8",{fatal:true}).decode(bytes);}catch{return {state:"excluded",stamp:info.stamp};}
      return {state:"ready",stamp:info.stamp,entry:Object.freeze({path:relative,stamp:info.stamp,fingerprint:digest(bytes),bytes:size,text})};
    }catch(error){
      if(error.message==="full_unauthorized")throw error;
      return {state:missing(error)?"changed":"unreadable"};
    }finally{await handle?.close();}
  }
  return Object.freeze({root,list,head,read,stamp,policy:"git-tracked-and-unignored-untracked; utf8-text; generated/sensitive exclusions"});
}
