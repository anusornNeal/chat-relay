import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {spawn,execFileSync} from "node:child_process";
import {randomUUID} from "node:crypto";
import {fileURLToPath} from "node:url";
import {createPresentationEndpoint} from "../../packages/full-runtime/src/host/presentation.mjs";
import {FULL_API_VERSION} from "../../packages/full-contracts/index.mjs";

const binary=path.resolve(process.argv[2]||"");
const directory=await fs.mkdtemp(path.join(os.tmpdir(),"relay-gui-"));
const ownerEpoch=randomUUID();
let snapshots=0,lastSnapshotSequence=0,child,closed,endpoint;
const delay=ms=>new Promise(r=>setTimeout(r,ms));
async function until(predicate,ms=15000){const deadline=Date.now()+ms;while(!predicate()){if(Date.now()>deadline)throw Error("native_smoke_timeout");await delay(50);}}
try{
  endpoint=await createPresentationEndpoint({ownerEpoch,directory,snapshot:async({consumerId,cursor})=>{
    snapshots++;lastSnapshotSequence=cursor?.sequence??0;
    return {apiVersion:FULL_API_VERSION,ownerEpoch,cursor:{consumerId,producerEpoch:ownerEpoch,sequence:cursor?.sequence??0},sessions:[{taskSessionId:"native-smoke",title:"Native IPC smoke",project:"fixture",status:"running",workspace:{mode:"none",state:"ready"},job:{jobId:"job",state:"running"}}],partial:false,commands:{"agent.quit":{available:true}}};
  },command:async({action,input})=>{if(action!=="agent.quit"||input?.confirmed!==true)throw Error("full_invalid_presentation_input");return {acknowledged:true};}});
  const {endpoint:address,token}=endpoint.bootstrap;
  child=spawn(binary,[],{windowsHide:false,stdio:"ignore",env:{...process.env,RELAY_FULL_PRESENTATION_ENDPOINT:address,RELAY_FULL_PRESENTATION_TOKEN:token,RELAY_FULL_PRESENTATION_EPOCH:ownerEpoch}});
  child.on("error",()=>{closed={failed:true};});
  child.on("exit",(code,signal)=>{closed={code,signal};});
  await until(()=>snapshots>0||closed);if(closed)throw Error("native_exit_before_snapshot");
  // Let the initial subscription acknowledgement settle before invalidating.
  // A second initial snapshot alone must not satisfy the event refresh check.
  await delay(400);const beforeEvent=snapshots,beforeSequence=lastSnapshotSequence;
  endpoint.publish({type:"job.changed",requestId:"smoke-event",jobId:"job",at:new Date().toISOString(),ok:true});
  await until(()=>snapshots>beforeEvent&&lastSnapshotSequence>beforeSequence||closed);if(closed)throw Error("native_exit_before_refresh");
  let memory=null,accessibility=null;
  if(process.platform==="win32"){
    accessibility=JSON.parse(execFileSync("powershell.exe",["-NoProfile","-NonInteractive","-File",fileURLToPath(new URL("./native-accessibility.ps1",import.meta.url)),"-GuiProcessId",String(child.pid)],{encoding:"utf8",windowsHide:true,timeout:10000}).trim());
    const script='$root='+child.pid+'; $all=@(Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId); $ids=@($root); do { $new=@($all|Where-Object { $_.ParentProcessId -in $ids -and $_.ProcessId -notin $ids }|ForEach-Object ProcessId); $ids+= $new } while($new.Count -gt 0); $p=@(Get-Process -Id $ids -ErrorAction SilentlyContinue); [pscustomobject]@{processCount=$p.Count;workingSetBytes=($p|Measure-Object WorkingSet64 -Sum).Sum;privateBytes=($p|Measure-Object PrivateMemorySize64 -Sum).Sum}|ConvertTo-Json -Compress';
    memory=JSON.parse(execFileSync("powershell.exe",["-NoProfile","-NonInteractive","-Command",script],{encoding:"utf8",windowsHide:true,timeout:10000}).trim());
    const driver=fileURLToPath(new URL("./native-state-driver.ps1",import.meta.url)),plan=path.join(directory,"quit-plan.json");
    await fs.writeFile(plan,JSON.stringify({pid:child.pid,binary,actions:[{type:"quit"}],expect:{}}));
    execFileSync("powershell.exe",["-NoProfile","-NonInteractive","-File",driver,"-PlanPath",plan],{windowsHide:true,timeout:10000});
  }else child.kill("SIGTERM");
  await until(()=>closed,10000);
  if(process.platform==="win32"&&closed.code!==0)throw Error("native_close_failed");
  console.log(JSON.stringify({ok:true,authenticatedSnapshotRequests:snapshots,eventTriggeredRefresh:true,guiExit:closed,memory,accessibility,scope:"Local fixture only; not visual QA or production containment."}));
}finally{
  if(child&&!closed){child.kill();await until(()=>closed,3000).catch(()=>{});}
  await endpoint?.close();
  await fs.rm(directory,{recursive:true,force:true});
}
