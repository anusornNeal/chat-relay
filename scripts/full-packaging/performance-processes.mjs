import fs from "node:fs/promises";
import path from "node:path";
import {execFile} from "node:child_process";
import {promisify} from "node:util";
import {performance} from "node:perf_hooks";

const execute=promisify(execFile);
const number=value=>Number.isFinite(value)&&value>=0?value:null;
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
let linuxUnits;
async function processRows(){
  if(process.platform==="win32"){
    // The collector is outside the measured tree. It reads only identity and
    // numeric counters and image basename; no command line, environment, path or user name.
    const source=`$ErrorActionPreference='Stop';$privateWorkingSet=@{};Get-CimInstance Win32_PerfRawData_PerfProc_Process -ErrorAction SilentlyContinue | ForEach-Object { $privateWorkingSet[[int]$_.IDProcess]=[double]$_.WorkingSetPrivate };$rows=@(Get-CimInstance Win32_Process | ForEach-Object { $row=[ordered]@{pid=[int]$_.ProcessId;ppid=[int]$_.ParentProcessId;imageName=[string]$_.Name;birth=$null;cpuMs=$null;rssBytes=$null;privateBytes=$null;privateWorkingSetBytes=$privateWorkingSet[[int]$_.ProcessId]};try { $p=Get-Process -Id $_.ProcessId -ErrorAction Stop;$row.birth=$p.StartTime.ToUniversalTime().ToString('o');$row.cpuMs=$p.TotalProcessorTime.TotalMilliseconds;$row.rssBytes=$p.WorkingSet64;$row.privateBytes=$p.PrivateMemorySize64 } catch {};[pscustomobject]$row });ConvertTo-Json -InputObject $rows -Compress`;
    const shell=path.join(process.env.SystemRoot||"C:\\Windows","System32","WindowsPowerShell","v1.0","powershell.exe");
    const {stdout}=await execute(shell,["-NoProfile","-NonInteractive","-EncodedCommand",Buffer.from(source,"utf16le").toString("base64")],
      {timeout:15000,maxBuffer:4*1024*1024,windowsHide:true});
    return {source:"windows-process-counters",rows:JSON.parse(stdout.trim().replace(/^\uFEFF/,""))};
  }
  if(process.platform==="linux"){
    if(!linuxUnits){
      const [ticks,page]=await Promise.all(["CLK_TCK","PAGESIZE"].map(key=>execute("getconf",[key],{timeout:5000})));
      linuxUnits={ticks:Number(ticks.stdout),page:Number(page.stdout)};
      if(![linuxUnits.ticks,linuxUnits.page].every(n=>Number.isFinite(n)&&n>0))throw new Error("invalid_proc_units");
    }
    const names=(await fs.readdir("/proc")).filter(name=>/^\d+$/.test(name)),rows=[];
    // Bound concurrent reads so the observer does not create an I/O flood.
    for(let offset=0;offset<names.length;offset+=32){
      const batch=await Promise.all(names.slice(offset,offset+32).map(async name=>{
        try{
          const raw=await fs.readFile("/proc/"+name+"/stat","utf8"),fields=raw.slice(raw.lastIndexOf(")")+2).trim().split(/\s+/);
          // Kernel comm is a mutable thread name (for example Node MainThread).
          // One extra readlink stays inside the existing 32-row observer bound;
          // retain only its basename, and keep valid counters if access fails.
          let imageName=null;
          try{imageName=path.basename(await fs.readlink("/proc/"+name+"/exe"));}catch{}
          // PID plus birth remain the identity used by snapshot comparisons.
          return {pid:Number(name),ppid:Number(fields[1]),birth:fields[19],imageName,
            cpuMs:(Number(fields[11])+Number(fields[12]))/linuxUnits.ticks*1000,
            rssBytes:Number(fields[21])*linuxUnits.page,privateBytes:null};
        }catch{return null;}
      }));
      rows.push(...batch.filter(Boolean));
    }
    return {source:"linux-proc-stat",rows};
  }
  if(process.platform==="darwin"){
    const {stdout}=await execute("ps",["-axo","pid=,ppid=,rss=,time=,lstart="],{timeout:10000,maxBuffer:4*1024*1024});
    const rows=stdout.trim().split("\n").filter(Boolean).map(line=>{
      const [pid,ppid,rss,cpu,...birth]=line.trim().split(/\s+/),parts=cpu.split(":").map(Number);
      let seconds=0;for(const part of parts)seconds=seconds*60+part;
      return {pid:Number(pid),ppid:Number(ppid),birth:birth.join(" "),cpuMs:seconds*1000,rssBytes:Number(rss)*1024,privateBytes:null};
    });
    return {source:"macos-ps",rows};
  }
  throw new Error("process_tree_measurement_unavailable");
}
export async function processTreeSnapshot(rootPid){
  const started=performance.now(),{source,rows}=await processRows(),finished=performance.now();
  if(!rows.some(row=>row.pid===rootPid&&row.birth!==null))throw new Error("measured_process_root_missing");
  const ids=new Set([rootPid]);
  let added=true;
  while(added){added=false;for(const row of rows)if(ids.has(row.ppid)&&!ids.has(row.pid)){ids.add(row.pid);added=true;}}
  const processes=rows.filter(row=>ids.has(row.pid));
  const total=key=>processes.every(row=>number(row[key])!==null)?processes.reduce((sum,row)=>sum+row[key],0):null;
  return {source,at:(started+finished)/2,collectionMs:finished-started,processes,
    count:processes.length,rssBytes:total("rssBytes"),privateBytes:total("privateBytes"),privateWorkingSetBytes:total("privateWorkingSetBytes"),
    complete:processes.every(row=>row.birth!==null&&number(row.cpuMs)!==null&&number(row.rssBytes)!==null)};
}
export function compareProcessSnapshots(before,after){
  const identity=row=>row.pid+":"+row.birth,prior=new Map(before.processes.map(row=>[identity(row),row]));
  const matched=after.processes.every(row=>prior.has(identity(row)))&&prior.size===after.processes.length;
  const windowMs=after.at-before.at;
  let cpuMs=0;
  const complete=matched&&before.complete&&after.complete&&windowMs>0&&after.processes.every(row=>{
    const delta=row.cpuMs-prior.get(identity(row)).cpuMs;
    if(!Number.isFinite(delta)||delta<0)return false;cpuMs+=delta;return true;
  });
  return {windowMs,matchedProcesses:matched,complete,
    cpuPercent:complete?cpuMs/windowMs*100:null,cpuDenominator:"one-logical-core",
    maxObservedRssBytes:before.rssBytes!==null&&after.rssBytes!==null?Math.max(before.rssBytes,after.rssBytes):null,
    maxObservedPrivateBytes:before.privateBytes!==null&&after.privateBytes!==null?Math.max(before.privateBytes,after.privateBytes):null,
    maxObservedPrivateWorkingSetBytes:before.privateWorkingSetBytes!=null&&after.privateWorkingSetBytes!=null?Math.max(before.privateWorkingSetBytes,after.privateWorkingSetBytes):null,
    beforeProcesses:before.count,afterProcesses:after.count,
    collectionMs:[before.collectionMs,after.collectionMs],
    limitations:["OS snapshots can miss short-lived intermediate processes and are not a lifetime peak.",
      "Resident memory sums can double-count shared pages. Private bytes are reported separately when the OS provides them.",
      "The observer and loopback Worker are outside the measured CLI tree; observer contention can still affect timings.",
      "CPU is unknown when the measured process set changes across the interval."]};
}
export async function measureProcessTreeIdle(rootPid,idleMs=5000){
  if(!Number.isSafeInteger(idleMs)||idleMs<2000||idleMs>60000)throw new Error("invalid_idle_window");
  const before=await processTreeSnapshot(rootPid);
  await delay(idleMs);
  const after=await processTreeSnapshot(rootPid);
  return {source:after.source,...compareProcessSnapshots(before,after)};
}
// Cleanup observes only identities previously captured from the owned tree.
// A reused PID is not the old child; an unreadable birth remains unknown.
export async function remainingProcessIdentities(known){
  if(!Array.isArray(known)||known.length>128||known.some(row=>!Number.isSafeInteger(row.pid)||row.pid<=0||
    !(row.birth===null||typeof row.birth==="string"&&row.birth.length>0)))throw new Error("invalid_process_identities");
  const {source,rows}=await processRows(),current=new Map(rows.map(row=>[row.pid,row]));
  const remaining=[],unknown=[];
  for(const prior of known){
    const row=current.get(prior.pid);if(!row)continue;
    if(!prior.birth||!row.birth)unknown.push({pid:prior.pid});
    else if(row.birth===prior.birth)remaining.push({pid:prior.pid,birth:prior.birth});
  }
  return {source,remaining,unknown};
}
export function distribution(values){
  const sorted=values.filter(Number.isFinite).sort((a,b)=>a-b);
  return {samples:sorted.length,min:sorted[0]??null,median:sorted.length?sorted[Math.ceil(sorted.length*0.5)-1]:null,
    p95:sorted.length?sorted[Math.ceil(sorted.length*0.95)-1]:null,max:sorted.at(-1)??null};
}
