import fs from "node:fs/promises";
import path from "node:path";
import {spawn} from "node:child_process";
import {createHash} from "node:crypto";
import {StringDecoder} from "node:string_decoder";
import {FullContractError} from "../packages/full-contracts/index.mjs";
import {validateCommand} from "./terminal-manager.mjs";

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
export function launchNativeJob(helper,program,args,{cwd,timeoutMs,env=nativeEnvironment()}={}){
  if(!path.isAbsolute(helper)||!path.isAbsolute(program)||!path.isAbsolute(cwd)||!timeout(timeoutMs))throw err("full_invalid_native_job");
  const child=spawn(helper,[String(timeoutMs),program,...args],{cwd,env,windowsHide:true,stdio:["pipe","pipe","pipe"]});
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
        identity=Object.freeze({state:"present",pid,birth,scheme:"windows-filetime"});readyResolve(identity);
      }else if((tag===79||tag===69)&&identity)output.add(tag===79?"stdout":"stderr",data);
      else if(tag===70&&identity&&data.length===5&&data[0]<=2){
        proof={identity,treeStopped:true,reason:["exited","cancelled","timed-out"][data[0]],exitCode:data.readUInt32LE(1)};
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

export async function createNativeJobProvider({artifact,platform=process.platform,arch=process.arch}){
  if(platform!=="win32"||!["x64","arm64"].includes(arch)||!artifact.capabilities.includes("full.jobs"))return null;
  const helper=path.resolve(path.dirname(artifact.executablePath),"../../../../native/relay-full-job.exe");
  const systemRoot=process.env.SystemRoot??process.env.WINDIR;
  if(!systemRoot||!path.isAbsolute(systemRoot))return null;
  const shell=path.join(systemRoot,"System32","WindowsPowerShell","v1.0","powershell.exe");
  try{
    const stat=await fs.lstat(helper);
    if(!stat.isFile()||stat.isSymbolicLink()||path.relative(helper,await fs.realpath(helper))!=="")return null;
    // Exercise actual atomic job membership + native tree-empty proof. In
    // restrictive parent jobs or unsupported OS configurations, fail closed.
    const probe=launchNativeJob(helper,process.execPath,["--eval","process.exit(0)"],{cwd:path.dirname(helper),timeoutMs:3000});
    const result=await probe.completion;
    if(!result.treeStopped||result.reason!=="exited"||result.exitCode!==0)return null;
    return Object.freeze({
      launch(command,cwd,timeoutMs){
        validateCommand(command);
        // Preserve command semantics, avoid a second shell and shell quoting.
        const script="[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false); "+command;
        const encoded=Buffer.from(script,"utf16le").toString("base64");
        return launchNativeJob(helper,shell,["-NoLogo","-NoProfile","-NonInteractive","-EncodedCommand",encoded],{cwd,timeoutMs});
      }
    });
  }catch{return null;}
}
