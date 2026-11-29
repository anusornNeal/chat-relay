// Windows release prototype measurement. Uses a private loopback Core fixture;
// no account credentials, production relay or user processes are touched.
import { spawn, fork, execFile } from "node:child_process";
import { promisify } from "node:util";
import { once } from "node:events";
import { randomBytes, randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { setTimeout as wait } from "node:timers/promises";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";

const run = promisify(execFile);
const spike = fileURLToPath(new URL("./", import.meta.url));
const repo = path.resolve(spike, "../..");
const [exe, reportFile] = process.argv.slice(2);
if(process.platform!=="win32" || !exe || !reportFile) throw Error("Usage on Windows: node measure.mjs <prototype.exe> <report.json>");
const parentRoot = path.basename(path.dirname(repo))==="worktrees"?path.resolve(repo,"../../.."):repo;
const workspace=path.join(parentRoot,".workspace");
await fs.mkdir(workspace,{recursive:true});
const directory=await fs.mkdtemp(path.join(workspace,"rel44-bench-"));
const file=path.join(directory,"fixture.txt");
await fs.writeFile(file,"fixture");
const token=randomBytes(32).toString("hex");
const children=new Set();
let core, host, gui, connection, hello;
const pending=new Map();
const wss=new WebSocketServer({host:"127.0.0.1",port:0});
await once(wss,"listening");
wss.on("connection",socket=>{
  connection=socket;
  socket.on("message",raw=>{
    const m=JSON.parse(String(raw));
    if(m.control==="agent_hello"){hello=m;return;}
    if(m.control==="agent_heartbeat"){socket.send(JSON.stringify({control:"agent_heartbeat_ack",connectionGeneration:1}));return;}
    const entry=pending.get(m.requestId);if(entry){pending.delete(m.requestId);clearTimeout(entry.timer);entry.resolve(m.payload);}
  });
});
function own(child){children.add(child);return child;}
async function waitMessage(child,predicate,timeout=15000) {
  return new Promise((resolve,reject)=>{
    const finish=(error,value)=>{clearTimeout(timer);child.off("message",onMessage);child.off("exit",onExit);child.off("error",onError);error?reject(error):resolve(value);};
    const onMessage=m=>{if(predicate(m))finish(null,m);};const onExit=()=>finish(Error("owned_process_exited"));const onError=e=>finish(e);
    const timer=setTimeout(()=>finish(Error("owned_process_timeout")),timeout);
    child.on("message",onMessage);child.once("exit",onExit);child.once("error",onError);
  });
}
async function stopChild(child, graceful=false) {
  if(!child||child.exitCode!==null||child.signalCode!==null)return;
  const exited=once(child,"exit");
  if(graceful&&child.connected) child.send({type:"stop"}); else child.kill();
  await Promise.race([exited,wait(3000)]);
  if(child.exitCode===null&&child.signalCode===null){child.kill();await Promise.race([exited,wait(2000)]);}
}
async function sample(roots) {
  const code="$private=@{}; Get-CimInstance Win32_PerfFormattedData_PerfProc_Process -ErrorAction SilentlyContinue | ForEach-Object {$private[[int]$_.IDProcess]=[int64]$_.WorkingSetPrivate}; Get-CimInstance Win32_Process | ForEach-Object {[pscustomobject]@{ProcessId=$_.ProcessId;ParentProcessId=$_.ParentProcessId;Name=$_.Name;WorkingSetSize=$_.WorkingSetSize;KernelModeTime=$_.KernelModeTime;UserModeTime=$_.UserModeTime;PrivatePageCount=$_.PrivatePageCount;PrivateWorkingSet=$private[[int]$_.ProcessId]}} | ConvertTo-Json -Compress";
  const {stdout}=await run("powershell.exe",["-NoProfile","-NonInteractive","-Command",code],{maxBuffer:8*1024*1024,windowsHide:true,timeout:15000});
  const all=JSON.parse(stdout), selected=new Set(roots.filter(Boolean));
  let changed=true;while(changed){changed=false;for(const p of all){if(selected.has(p.ParentProcessId)&&!selected.has(p.ProcessId)){selected.add(p.ProcessId);changed=true;}}}
  const records=all.filter(p=>selected.has(p.ProcessId)).map(p=>({pid:p.ProcessId,ppid:p.ParentProcessId,name:p.Name,rssBytes:Number(p.WorkingSetSize)||0,privateWorkingSetBytes:p.PrivateWorkingSet==null?null:Number(p.PrivateWorkingSet),privateCommitBytes:p.PrivatePageCount==null?null:Number(p.PrivatePageCount),cpuTicks:(Number(p.KernelModeTime)||0)+(Number(p.UserModeTime)||0)}));
  const sumMetric=key=>records.every(p=>Number.isFinite(p[key]))?records.reduce((n,p)=>n+p[key],0):null;
  return {at:performance.now(),rssBytes:records.reduce((n,p)=>n+p.rssBytes,0),privateWorkingSetBytes:sumMetric("privateWorkingSetBytes"),privateCommitBytes:sumMetric("privateCommitBytes"),processes:records};
}
function cpuPercent(a,b) {
  const earlier=new Map(a.processes.map(p=>[p.pid,p]));
  const ticks=b.processes.reduce((n,p)=>n+Math.max(0,p.cpuTicks-(earlier.get(p.pid)?.cpuTicks??p.cpuTicks)),0);
  return 100*(ticks/10000)/(b.at-a.at)/os.availableParallelism();
}
const percentile=(values,p)=>[...values].sort((a,b)=>a-b)[Math.min(values.length-1,Math.ceil(values.length*p)-1)];
const report={version:1,startedAt:new Date().toISOString(),environment:{platform:process.platform,arch:process.arch,node:process.version,os:os.release(),logicalCpu:os.availableParallelism(),cpu:os.cpus()[0]?.model,totalMemoryBytes:os.totalmem(),profile:"release",cpuDenominator:"total logical CPU capacity",memory:"sum of observed process-tree working sets (shared pages may double count); also private working set and private committed bytes when every selected PID has metrics",baseline:"actual Core local-agent via isolated loopback WebSocket; no CLI supervisor/Cloudflare",gui:"Tauri release prototype; local mock host only"},measurements:{},lifecycle:{}};
const request=payload=>new Promise((resolve,reject)=>{const requestId=randomUUID();const timer=setTimeout(()=>{pending.delete(requestId);reject(Error("core_fixture_timeout"));},3000);pending.set(requestId,{timer,resolve,reject});connection.send(JSON.stringify({requestId,payload}));});
function hostQuery(port,credential=token){return new Promise((resolve,reject)=>{const socket=net.createConnection({host:"127.0.0.1",port});let data="";socket.setTimeout(3000,()=>socket.destroy(Error("host_timeout")));socket.on("error",reject);socket.on("connect",()=>socket.write(JSON.stringify({operation:"snapshot",token:credential,client:"benchmark"})+"\n"));socket.on("data",chunk=>data+=chunk.toString("utf8"));socket.on("end",()=>{try{resolve(JSON.parse(data));}catch(e){reject(e);}});});}
async function measure(roots,port) {
  await wait(700);
  const idleA=await sample(roots);
  await wait(2200);
  const idleB=await sample(roots);
  const timings=[];
  const activeA=await sample(roots);
  const activeUntil=performance.now()+2000;
  let calls=0;
  while(performance.now()<activeUntil&&calls<200){const start=performance.now();const result=await request({action:"fs.stat",path:file});if(!result||result.ok===false)throw Error("core_stat_failed");timings.push(performance.now()-start);if(port){const view=await hostQuery(port);if(view.mode!=="prototype")throw Error("mock_snapshot_failed");}calls++;}
  const activeB=await sample(roots);
  return {idleRssBytes:idleB.rssBytes,idlePrivateWorkingSetBytes:idleB.privateWorkingSetBytes,idlePrivateCommitBytes:idleB.privateCommitBytes,idleCpuPercent:cpuPercent(idleA,idleB),activeRssBytes:activeB.rssBytes,activePrivateWorkingSetBytes:activeB.privateWorkingSetBytes,activeCpuPercent:cpuPercent(activeA,activeB),calls,localCoreP50Ms:percentile(timings,.5),localCoreP95Ms:percentile(timings,.95),processes:idleB.processes,webViewDescendants:idleB.processes.filter(p=>/webview/i.test(p.name)).length};
}
async function openGui(port) {
  const ready=waitMessage(host,m=>m.type==="snapshot",20000);
  const started=performance.now();
  gui=own(spawn(exe,[],{env:{...process.env,RELAY_SPIKE_PORT:String(port),RELAY_SPIKE_TOKEN:token},stdio:"ignore",windowsHide:false}));
  await ready;return performance.now()-started;
}
try {
  const coreStarted=performance.now();
  core=own(spawn(process.execPath,[path.join(repo,"agent/local-agent.mjs")],{cwd:repo,env:{...process.env,RELAY_URL:"http://127.0.0.1:"+wss.address().port,AGENT_TOKEN:"fixture-only",AGENT_ID:"rel44-fixture",ALLOWED_ROOTS:directory,TERMINAL_ENABLED:"0",DESKTOP_ENABLED:"0",CHAT_RELAY_UI:"plain",CHAT_RELAY_USAGE_DISABLED:"1",CHAT_RELAY_HOME:directory},stdio:"ignore",windowsHide:true}));
  for(let i=0;i<150&&!hello&&core.exitCode===null;i++)await wait(30);
  if(!hello)throw Error("core_fixture_startup_failed");
  report.measurements.core={startupMs:performance.now()-coreStarted,...await measure([core.pid])};
  const hostStarted=performance.now();
  host=own(fork(path.join(spike,"host.mjs"),[],{env:{...process.env,RELAY_SPIKE_TOKEN:token},stdio:["ignore","ignore","ignore","ipc"],windowsHide:true}));
  const {port}=await waitMessage(host,m=>m.type==="ready");
  report.measurements.headless={startupMs:performance.now()-hostStarted,...await measure([core.pid,host.pid],port)};
  report.measurements.gui={startupMs:await openGui(port),...await measure([core.pid,host.pid,gui.pid],port)};
  report.measurements.gui.executableBytes=(await fs.stat(exe)).size;
  report.measurements.gui.incrementalRssBytes=report.measurements.gui.idleRssBytes-report.measurements.core.idleRssBytes;
  report.measurements.headless.incrementalRssBytes=report.measurements.headless.idleRssBytes-report.measurements.core.idleRssBytes;
  for(const mode of ["headless","gui"])for(const [source,key] of [["idlePrivateWorkingSetBytes","incrementalPrivateWorkingSetBytes"],["idlePrivateCommitBytes","incrementalPrivateCommitBytes"]]){const a=report.measurements[mode][source],b=report.measurements.core[source];report.measurements[mode][key]=Number.isFinite(a)&&Number.isFinite(b)?a-b:null;}
  report.measurements.gui.addedLocalCoreP95Ms=report.measurements.gui.localCoreP95Ms-report.measurements.core.localCoreP95Ms;
  const started=waitMessage(host,m=>m.type==="job-started");host.send({type:"start-job",durationMs:25000});await started;
  const before=await hostQuery(port);
  // Close only the disposable prototype window. Never touch other processes.
  const closeCode="$p=Get-Process -Id "+gui.pid+" -ErrorAction Stop; if($p.ProcessName -ne 'relay-full-prototype'){throw 'unexpected process'}; $p.CloseMainWindow()";
  let graceful=false;
  try{const result=await run("powershell.exe",["-NoProfile","-NonInteractive","-Command",closeCode],{timeout:5000,windowsHide:true});graceful=/True/i.test(result.stdout);if(graceful&&gui.exitCode===null)await Promise.race([once(gui,"exit"),wait(3000)]);}catch{}
  const actualGracefulClose=graceful&&(gui.exitCode!==null||gui.signalCode!==null);
  await stopChild(gui);
  const closed=await hostQuery(port);
  const warmMs=await openGui(port);
  const reopened=await hostQuery(port);
  // Crash this owned prototype and reconnect. The host and its child must survive.
  await stopChild(gui);
  const afterCrash=await hostQuery(port);
  const reopenedAfterCrashMs=await openGui(port);
  const last=await hostQuery(port);
  report.lifecycle={normalCloseVerified:actualGracefulClose,jobBefore:before.job,jobAfterClose:closed.job,jobAfterReopen:reopened.job,jobAfterCrash:afterCrash.job,jobAfterCrashReopen:last.job,warmGuiStartupMs:warmMs,crashReopenStartupMs:reopenedAfterCrashMs,sameJob:[closed,reopened,afterCrash,last].every(x=>x.job?.startedAt===before.job?.startedAt),hostPid:host.pid,corePid:core.pid};
  report.lifecycle.continuedAfterClose=closed.job?.state==="running";
  report.lifecycle.continuedAfterCrash=afterCrash.job?.state==="running";
  report.lifecycle.reconnected=report.lifecycle.sameJob&&report.lifecycle.continuedAfterClose&&report.lifecycle.continuedAfterCrash;
  // Let the owned fixture child finish naturally, then observe its authoritative exit.
  let outcome=last;
  for(let i=0;i<70&&outcome.job?.state!=="exited";i++){await wait(500);outcome=await hostQuery(port);}
  report.lifecycle.finalJob=outcome.job;
  report.lifecycle.noSecondCloudRunner=true; // only the one fixture agent and host were launched by this harness
  report.status="measured";
  report.limitations=["One Windows x64 cold trial and two reopen observations; not a production performance guarantee.","Real agent fixture excludes CLI supervisor, cloud latency and actual Full modules.","Working-set sum is not unique/private bytes; detached WebView subprocesses must be investigated before declaring complete accounting.","macOS and Linux native builds/runs not measured by this harness."];
} catch(error) {report.status="failed";report.error=String(error);process.exitCode=1;}
finally {
  for(const child of [...children].reverse())await stopChild(child,child===host);
  for(const socket of wss.clients)socket.terminate();
  await new Promise(resolve=>wss.close(resolve));
  for(const entry of pending.values()){clearTimeout(entry.timer);entry.reject(Error("fixture_closed"));}
  await fs.rm(directory,{recursive:true,force:true});
  report.endedAt=new Date().toISOString();
  await fs.writeFile(reportFile,JSON.stringify(report,null,2),"utf8");
  console.log(JSON.stringify({status:report.status,error:report.error,measurements:Object.fromEntries(Object.entries(report.measurements).map(([key,{processes,...value}])=>[key,value])),lifecycle:report.lifecycle,reportFile}));
}
