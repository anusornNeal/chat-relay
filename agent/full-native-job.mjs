import fs from "node:fs/promises";
import path from "node:path";
import {spawn,execFile} from "node:child_process";
import {createHash,randomBytes} from "node:crypto";
import {StringDecoder} from "node:string_decoder";
import {FullContractError} from "../packages/full-contracts/index.mjs";
import {nativeJobPlatform,validNativeRecovery} from "../packages/full-contracts/native-job.mjs";
import {validateCommand} from "./terminal-manager.mjs";
import {powerShellUtf8Script} from "./windows-powershell.mjs";

const err=code=>new FullContractError(code);
const MAX_OUTPUT_BYTES=128*1024,MAX_FRAME=8193,MAX_PAGE=24*1024;
const timeout=(v)=>Number.isSafeInteger(v)&&v>=1000&&v<=1800000;
const nativeEnvironment=()=>Object.fromEntries(Object.entries(process.env).filter(([key])=>{
  // Inherited Relay credentials and bootstrap/IPC state must never reach jobs.
  // Preserve normal developer environment (including SDK/tool paths).
  return !/^(?:RELAY_|AGENT_|CHAT_RELAY_|NODE_CHANNEL_|OPENAI_APPS_|TEST_ADMIN_TOKEN$|CALLER_TOKEN$|ADMIN_TOKEN$)/i.test(key);
}));
// Stable selected toolchain environment identity, not a claim of a complete
// machine/dependency snapshot. Hash values rather than disclosing paths.
export function verificationEnvironment(artifactId){
  const keys=new Set(["path","java_home","android_home","android_sdk_root","gradle_user_home","node_options","systemroot"]);
  const selected=Object.entries(nativeEnvironment()).filter(([key])=>keys.has(key.toLowerCase())).map(([key,value])=>[key.toLowerCase(),value]).sort(([a],[b])=>a.localeCompare(b));
  const digest=createHash("sha256").update(JSON.stringify([process.version,artifactId,selected])).digest("hex");
  return "native-v1:"+process.platform+"-"+process.arch+":"+digest;
}
function outputBuffer(){
  const rows=[];let seq=0,bytes=0;
  const decoders={stdout:new StringDecoder("utf8"),stderr:new StringDecoder("utf8")};
  function append(stream,text){
    if(!text)return;
    // Bound JSON expansion even for binary/control-character-heavy output.
    for(let offset=0;offset<text.length;){
      let end=Math.min(offset+2048,text.length);
      if(end<text.length&&/[\uD800-\uDBFF]/.test(text[end-1]))end--;
      const part=text.slice(offset,end);offset=end;
      const n=Buffer.byteLength(part);rows.push({seq:++seq,stream,text:part,n});bytes+=n;
      while(bytes>MAX_OUTPUT_BYTES||rows.length>256)bytes-=rows.shift().n;
    }
  }
  return {
    add(stream,chunk){append(stream,decoders[stream].write(chunk));},
    end(){for(const stream of ["stdout","stderr"])append(stream,decoders[stream].end());},
    read(afterSeq=0){
      if(afterSeq>seq)throw err("full_invalid_cursor");
      const oldest=rows[0]?.seq??seq+1,items=[];let size=0;
      for(const {n,...row} of rows){
        if(row.seq<=afterSeq)continue;
        const cost=Buffer.byteLength(JSON.stringify(row));
        if(size+cost>MAX_PAGE&&items.length)break;
        items.push(row);size+=cost;
      }
      return {chunks:items,nextSeq:items.at(-1)?.seq??Math.min(seq,Math.max(afterSeq,oldest-1)),oldestSeq:oldest,
        truncated:afterSeq<oldest-1,hasMore:(items.at(-1)?.seq??afterSeq)<seq};
    }
  };
}

/** Framed trusted helper channel, NOT command stdout. Descendants inherit only
 * separate output pipes; text pretending to be a proof is just output data. */
export function launchNativeJob(helper,program,args,{cwd,timeoutMs,env=nativeEnvironment(),guardPath:recoveryFile,platform=process.platform}={}){
  const provider=nativeJobPlatform(platform);if(!provider)throw err("full_native_provider_unavailable");
  if(!path.isAbsolute(helper)||!path.isAbsolute(program)||!path.isAbsolute(cwd)||!timeout(timeoutMs))throw err("full_invalid_native_job");
  if(recoveryFile!==undefined&&!path.isAbsolute(recoveryFile))throw err("full_invalid_job_recovery");
  const child=spawn(helper,[...(recoveryFile?["--guard",recoveryFile]:[]),String(timeoutMs),program,...args],{cwd,env,windowsHide:true,stdio:["pipe","pipe","pipe"]});
  const output=outputBuffer();
  let readyResolve,readyReject,finish,identity=null,proof=null,bad=false,closed=false,settled=false,cancelRequested=false,buffer=Buffer.alloc(0);
  const ready=new Promise((resolve,reject)=>{readyResolve=resolve;readyReject=reject;});ready.catch(()=>{});
  const completion=new Promise(resolve=>{finish=resolve;});
  function abortProtocol(){
    if(bad)return;
    bad=true;
    readyReject(err("full_native_protocol_error"));
    // Closing only our helper control pipe requests job termination. A forced
    // helper kill is a last resort, never a substitute for stop proof.
    child.stdin.destroy();
  }
  function onData(chunk){
    if(bad)return;
    buffer=buffer.length?Buffer.concat([buffer,chunk]):chunk;
    while(buffer.length>=4){
      const length=buffer.readUInt32LE(0);
      if(length<1||length>MAX_FRAME){abortProtocol();return;}
      if(buffer.length<length+4)break;
      const frame=buffer.subarray(4,4+length);buffer=buffer.subarray(4+length);
      const tag=frame[0],data=frame.subarray(1);
      if(proof){abortProtocol();return;}
      if(tag===82&&data.length===12&&!identity){
        const pid=data.readUInt32LE(0),birth=data.readBigUInt64LE(4).toString();
        if(pid===0||birth==="0"){abortProtocol();return;}
        identity=Object.freeze({state:"present",pid,birth,scheme:provider.identityScheme});readyResolve(identity);
      }else if((tag===79||tag===69)&&identity)output.add(tag===79?"stdout":"stderr",data);
      else if(tag===70&&identity&&data.length===5&&data[0]<=provider.maxReason){
        const reason=["exited","cancelled","timed-out","outcome-unknown"][data[0]];
        proof={identity,treeStopped:true,reason,...(reason==="outcome-unknown"?{}:{exitCode:data.readUInt32LE(1)})};
      }else{abortProtocol();return;}
    }
    if(buffer.length>MAX_FRAME+4)abortProtocol();
  }
  child.stdout.on("data",onData);
  // No raw native error/command text reaches the durable store.
  child.stderr.resume();child.stdin.on("error",()=>{});
  child.once("error",()=>{readyReject(err("full_native_launch_failed"));bad=true;});
  const handshake=setTimeout(()=>{if(!identity)abortProtocol();},10000);handshake.unref();
  const watchdog=setTimeout(()=>{if(!closed){abortProtocol();try{child.kill();}catch{}}},timeoutMs+20000);watchdog.unref();
  child.once("close",(code,signal)=>{
    closed=true;clearTimeout(handshake);clearTimeout(watchdog);output.end();
    if(!identity)readyReject(err("full_native_launch_failed"));
    settled=true;
    finish(!bad&&proof&&buffer.length===0&&code===0&&!signal?Object.freeze(proof):Object.freeze({treeStopped:false,reason:"outcome-unknown"}));
  });
  return Object.freeze({
    ready,completion,read:afterSeq=>output.read(afterSeq),
    get settled(){return settled;},
    cancel(){if(!closed&&!cancelRequested){cancelRequested=true;child.stdin.end(Buffer.from([1]));}},
    // Used only for bounded shutdown of the exact helper child handle. No PID
    // lookup and no fabricated tree proof if the helper failed to settle.
    force(){if(!closed){abortProtocol();try{child.kill();}catch{}}}
  });
}


const recoveryProvider=(platform)=>{const value=nativeJobPlatform(platform);if(!value)throw err("full_invalid_job_recovery");return value;};
async function recoveryFolder(directory,platform=process.platform){
  if(!path.isAbsolute(directory??""))throw err("full_invalid_job_recovery");
  const root=await fs.realpath(directory);
  if(path.relative(root,directory)!==""||(await fs.lstat(directory)).isSymbolicLink())throw err("full_invalid_job_recovery");
  const folder=path.join(root,"native-jobs");await fs.mkdir(folder,{recursive:true,mode:0o700});
  const stat=await fs.lstat(folder);
  if(!stat.isDirectory()||stat.isSymbolicLink()||path.relative(folder,await fs.realpath(folder))!==""||
    (platform==="linux"&&(stat.uid!==process.getuid()||(stat.mode&0o777)!==0o700)))throw err("full_invalid_job_recovery");
  return folder;
}
export async function prepareNativeRecovery(directory,{platform=process.platform}={}){
  const provider=recoveryProvider(platform);
  const folder=await recoveryFolder(directory,platform),token=randomBytes(32).toString("hex"),file=path.join(folder,token+".guard");
  const bytes=Buffer.alloc(provider.guardBytes);bytes.write(provider.magic,0,"ascii");bytes[9]=255;bytes.write(token,14,"ascii");
  const handle=await fs.open(file,"wx",0o600);
  let complete=false;
  try{
    await handle.writeFile(bytes);await handle.sync();
    if(platform==="linux"){const directoryHandle=await fs.open(folder,"r");try{await directoryHandle.sync();}finally{await directoryHandle.close();}}
    complete=true;
  }finally{await handle.close();if(!complete)await fs.unlink(file).catch(()=>{});}
  // No launch until this descriptor is acknowledged in the atomic job journal.
  return Object.freeze({protocol:provider.protocol,token});
}
async function guardPath(directory,recovery,platform=process.platform){
  const provider=recoveryProvider(platform);
  if(!validNativeRecovery(recovery)||recovery.protocol!==provider.protocol)throw err("full_invalid_job_recovery");
  const file=path.join(await recoveryFolder(directory,platform),recovery.token+".guard"),stat=await fs.lstat(file);
  if(!stat.isFile()||stat.isSymbolicLink()||stat.size!==provider.guardBytes||path.relative(file,await fs.realpath(file))!==""||
    (platform==="linux"&&(stat.uid!==process.getuid()||(stat.mode&0o777)!==0o600)))throw err("full_invalid_job_recovery");
  return file;
}
async function discardNativeRecovery(directory,recovery,platform){
  try{await fs.unlink(await guardPath(directory,recovery,platform));}catch{/* retain uncertain evidence; never broad cleanup */}
}
export async function reconcileNativeJob(helper,directory,recovery,{platform=process.platform}={}){
  try{
    const provider=recoveryProvider(platform),file=await guardPath(directory,recovery,platform);
    const {stdout}=await new Promise((resolve,reject)=>{
      execFile(helper,["--reconcile",file],{env:nativeEnvironment(),windowsHide:true,encoding:"buffer",maxBuffer:1024,timeout:5000},(error,stdout,stderr)=>error?reject(error):resolve({stdout,stderr}));
    });
    if(stdout.length!==10||stdout.readUInt32LE(0)!==6||stdout[4]!==75||stdout[5]>provider.maxReason)return {treeStopped:false,reason:"outcome-unknown"};
    const reason=["exited","cancelled","timed-out","outcome-unknown"][stdout[5]];
    return Object.freeze({...recovery,treeStopped:true,reason,...(reason==="outcome-unknown"?{}:{exitCode:stdout.readUInt32LE(6)})});
  }catch{return Object.freeze({treeStopped:false,reason:"outcome-unknown"});}
}

export async function createNativeJobProvider({artifact,recoveryDirectory,platform=process.platform,arch=process.arch}){
  const provider=nativeJobPlatform(platform);
  if(!provider||!["x64","arm64"].includes(arch)||!artifact.capabilities.includes("full.jobs"))return null;
  const helper=path.resolve(path.dirname(artifact.executablePath),"../../../../native",provider.helper);
  let shell="/bin/sh";
  if(platform==="win32"){
    const systemRoot=process.env.SystemRoot??process.env.WINDIR;
    if(!systemRoot||!path.isAbsolute(systemRoot))return null;
    shell=path.join(systemRoot,"System32","WindowsPowerShell","v1.0","powershell.exe");
  }
  try{
    const stat=await fs.lstat(helper);
    if(!stat.isFile()||stat.isSymbolicLink()||path.relative(helper,await fs.realpath(helper))!=="")return null;
    // Exercise the actual provider, not just executable presence. Restrictive
    // parent jobs, disabled user namespaces or unavailable pidfd fail closed.
    const probe=launchNativeJob(helper,process.execPath,["--eval","process.exit(0)"],{cwd:path.dirname(helper),timeoutMs:3000,platform});
    const result=await probe.completion;
    if(!result.treeStopped||result.reason!=="exited"||result.exitCode!==0)return null;
    if(recoveryDirectory!==undefined)await recoveryFolder(recoveryDirectory,platform);
    return Object.freeze({
      containment:provider.containment,
      prepare:recoveryDirectory?()=>prepareNativeRecovery(recoveryDirectory,{platform}):null,
      recover:recoveryDirectory?recovery=>reconcileNativeJob(helper,recoveryDirectory,recovery,{platform}):null,
      discard:recoveryDirectory?recovery=>discardNativeRecovery(recoveryDirectory,recovery,platform):null,
      async launch(command,cwd,timeoutMs,recovery){
        validateCommand(command);
        // Windows uses an ASCII encoded envelope; POSIX argv carries the exact
        // UTF-8 command once. Payload stdin is /dev/null in both providers.
        const args=platform==="win32"?["-NoLogo","-NoProfile","-NonInteractive","-OutputFormat","Text","-Command",powerShellUtf8Script(command)]:["-c",command];
        const recoveryFile=recovery?await guardPath(recoveryDirectory,recovery,platform):undefined;
        return launchNativeJob(helper,shell,args,{cwd,timeoutMs,guardPath:recoveryFile,platform});
      }
    });
  }catch{return null;}
}
