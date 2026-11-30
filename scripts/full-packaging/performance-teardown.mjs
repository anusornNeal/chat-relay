import {execFile} from "node:child_process";
import path from "node:path";

const captureScript=String.raw`$ErrorActionPreference='Stop'
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
$reader=[IO.StreamReader]::new([Console]::OpenStandardInput(),[Text.UTF8Encoding]::new($false))
$request=$reader.ReadToEnd()|ConvertFrom-Json
$all=@(Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate)
$selected=@{}
$rootRow=$all|Where-Object {$_.ProcessId -eq $request.rootPid}|Select-Object -First 1
if($null -eq $rootRow){throw 'fixture_root_missing'}
$selected[[string]$rootRow.ProcessId]=$rootRow
do {
  $added=$false
  foreach($row in $all){
    if($selected.ContainsKey([string]$row.ParentProcessId) -and -not $selected.ContainsKey([string]$row.ProcessId)){
      if($selected.Count -ge 128){throw 'fixture_tree_limit'}
      $selected[[string]$row.ProcessId]=$row
      $added=$true
    }
  }
} while($added)
$rootProcess=Get-Process -Id $request.rootPid -ErrorAction Stop
$records=@($selected.Values|ForEach-Object {
  [pscustomobject]@{pid=[uint32]$_.ProcessId;parentPid=[uint32]$_.ParentProcessId;creationDate=$(if($null -eq $_.CreationDate){$null}else{$_.CreationDate.ToUniversalTime().ToString('o')})}
})
[pscustomobject]@{root=[pscustomobject]@{pid=[uint32]$request.rootPid;birth=$rootProcess.StartTime.ToUniversalTime().ToString('o')};records=$records}|ConvertTo-Json -Depth 5 -Compress`;

const stopScript=String.raw`$ErrorActionPreference='Stop'
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
$reader=[IO.StreamReader]::new([Console]::OpenStandardInput(),[Text.UTF8Encoding]::new($false))
$request=$reader.ReadToEnd()|ConvertFrom-Json
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.Runtime.InteropServices;
public sealed class RelayFixtureStopReceipt {
  public uint pid, parentPid, win32Error;
  public string birth, status;
  public bool exitObserved, handleClosed;
  internal IntPtr handle;
  internal long ticks;
}
public static class RelayFixtureStop {
  [StructLayout(LayoutKind.Sequential)] public struct FileTime { public uint Low, High; }
  [DllImport("kernel32.dll",SetLastError=true)] static extern IntPtr OpenProcess(uint access,[MarshalAs(UnmanagedType.Bool)]bool inherit,uint pid);
  [DllImport("kernel32.dll",SetLastError=true)] [return:MarshalAs(UnmanagedType.Bool)] static extern bool GetProcessTimes(IntPtr handle,out FileTime created,out FileTime exited,out FileTime kernel,out FileTime user);
  [DllImport("kernel32.dll",SetLastError=true)] [return:MarshalAs(UnmanagedType.Bool)] static extern bool TerminateProcess(IntPtr handle,uint code);
  [DllImport("kernel32.dll",SetLastError=true)] static extern uint WaitForSingleObject(IntPtr handle,uint milliseconds);
  [DllImport("kernel32.dll",SetLastError=true)] [return:MarshalAs(UnmanagedType.Bool)] static extern bool CloseHandle(IntPtr handle);
  const uint Timeout=0x102, Failed=0xffffffff;
  static void Unknown(RelayFixtureStopReceipt row,string reason) { row.status="unknown-"+reason;row.win32Error=(uint)Marshal.GetLastWin32Error(); }
  public static RelayFixtureStopReceipt[] Stop(uint rootPid,string expectedRoot,uint[] pids,uint[] parents,string[] observed,uint waitMs) {
    var rows=new RelayFixtureStopReceipt[pids.Length];
    var byPid=new Dictionary<uint,RelayFixtureStopReceipt>();
    try {
      // Acquire every handle before validating or signaling any target.
      for(int i=0;i<pids.Length;i++) {
        var row=new RelayFixtureStopReceipt {pid=pids[i],parentPid=parents[i],status="opened"};
        rows[i]=row;byPid.Add(row.pid,row);
        row.handle=OpenProcess(0x0001|0x1000|0x00100000,false,row.pid);
        if(row.handle==IntPtr.Zero) Unknown(row,"open");
      }
      for(int i=0;i<rows.Length;i++) {
        var row=rows[i];if(row.handle==IntPtr.Zero)continue;
        FileTime created,exited,kernel,user;
        if(!GetProcessTimes(row.handle,out created,out exited,out kernel,out user)){Unknown(row,"creation");continue;}
        row.ticks=((long)created.High<<32)|created.Low;
        row.birth=DateTime.FromFileTimeUtc(row.ticks).ToString("o",CultureInfo.InvariantCulture);
        long observedTicks;
        try { observedTicks=DateTime.ParseExact(observed[i],"o",CultureInfo.InvariantCulture,DateTimeStyles.RoundtripKind).ToFileTimeUtc(); }
        catch {row.status="unknown-observation";continue;}
        // CIM carries microseconds. Bind its ancestry row to this held object.
        if(row.ticks/10!=observedTicks/10){row.status="unknown-cim-incarnation";continue;}
        if(row.pid==rootPid&&!String.Equals(row.birth,expectedRoot,StringComparison.Ordinal)){row.status="unknown-root-identity";continue;}
        uint state=WaitForSingleObject(row.handle,0);
        if(state==Failed){Unknown(row,"wait");continue;}
        if(state==0){row.status="already-exited";row.exitObserved=true;}
        else if(state==Timeout)row.status="validated";
        else row.status="unknown-wait-state";
      }
      // Full creation times guard ParentPID reuse, anchored to the original root.
      foreach(var row in rows) {
        if(row.pid==rootPid||row.status.StartsWith("unknown-",StringComparison.Ordinal))continue;
        RelayFixtureStopReceipt parent;
        if(!byPid.TryGetValue(row.parentPid,out parent)||parent.status.StartsWith("unknown-",StringComparison.Ordinal)){row.status="unknown-parent";continue;}
        if(parent.ticks>row.ticks)row.status="unknown-parent-incarnation";
      }
      bool blocked=false;foreach(var row in rows)if(row.status.StartsWith("unknown-",StringComparison.Ordinal))blocked=true;
      if(blocked){foreach(var row in rows)if(row.status=="validated")row.status="not-signaled";return rows;}
      // Input order is root first, then parents before their captured children.
      var clock=Stopwatch.StartNew();
      foreach(var row in rows) {
        if(row.status!="validated")continue;
        uint state=WaitForSingleObject(row.handle,0);
        if(state==0){row.status="already-exited";row.exitObserved=true;continue;}
        if(state!=Timeout){Unknown(row,"wait");continue;}
        if(TerminateProcess(row.handle,137))row.status="stop-requested";
        else if(WaitForSingleObject(row.handle,0)==0){row.status="already-exited";row.exitObserved=true;}
        else Unknown(row,"terminate");
      }
      foreach(var row in rows) {
        if(row.status!="stop-requested")continue;
        uint remaining=(uint)Math.Max(0,(long)waitMs-clock.ElapsedMilliseconds);
        uint state=WaitForSingleObject(row.handle,remaining);
        if(state==0){row.status="terminated";row.exitObserved=true;}
        else if(state==Failed)Unknown(row,"wait");
        else row.status="unknown-deadline";
      }
      return rows;
    } finally {
      foreach(var row in rows)if(row!=null&&row.handle!=IntPtr.Zero) {
        row.handleClosed=CloseHandle(row.handle);
        if(!row.handleClosed)Unknown(row,"close");
      }
    }
  }
}
'@ -Language CSharp -ErrorAction Stop
[uint32[]]$targetIds=@($request.records|ForEach-Object {$_.pid})
[uint32[]]$parentIds=@($request.records|ForEach-Object {$_.parentPid})
[string[]]$observedDates=@($request.records|ForEach-Object {$_.creationDate})
$receipts=@([RelayFixtureStop]::Stop([uint32]$request.root.pid,[string]$request.root.birth,$targetIds,$parentIds,$observedDates,[uint32]$request.waitMs))
$known=@{}
foreach($row in $receipts){$known[[string]$row.pid]=$row}
# Late descendants are findings only. Never infer new termination authority.
$late=@(Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate|Where-Object {
  -not $known.ContainsKey([string]$_.ProcessId) -and $known.ContainsKey([string]$_.ParentProcessId)
}|ForEach-Object {
  $parent=$known[[string]$_.ParentProcessId]
  if($null -eq $_.CreationDate -or $null -eq $parent.birth -or $_.CreationDate.ToUniversalTime() -ge [datetime]::Parse($parent.birth).ToUniversalTime()){
    [pscustomobject]@{pid=[uint32]$_.ProcessId;parentPid=[uint32]$_.ParentProcessId;status='unknown-late-descendant'}
  }
})
$unknown=@($receipts|Where-Object {$_.status -like 'unknown-*' -or $_.status -eq 'not-signaled'}).Count
$ok=$unknown -eq 0 -and $late.Count -eq 0 -and @($receipts|Where-Object {-not $_.exitObserved -or -not $_.handleClosed}).Count -eq 0
[pscustomobject]@{method='held-process-handles';ok=$ok;root=$request.root;processes=$receipts;unknownCount=($unknown+$late.Count);lateUnknown=@($late|Select-Object -First 128);lateOverflow=($late.Count -gt 128)}|ConvertTo-Json -Depth 6 -Compress`;

const birthPattern=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{7}Z$/;
const validPid=value=>Number.isSafeInteger(value)&&value>0&&value<=0xffffffff;
function normalize(snapshot){
  if(!snapshot||!validPid(snapshot.root?.pid)||!birthPattern.test(snapshot.root?.birth??"")||
    !Array.isArray(snapshot.records)||snapshot.records.length<1||snapshot.records.length>128)throw Error("invalid_fixture_ownership");
  const byPid=new Map();
  for(const row of snapshot.records){
    if(!validPid(row?.pid)||!Number.isSafeInteger(row.parentPid)||row.parentPid<0||row.parentPid>0xffffffff||
      !birthPattern.test(row.creationDate??"")||byPid.has(row.pid))throw Error("invalid_fixture_ownership");
    byPid.set(row.pid,{pid:row.pid,parentPid:row.parentPid,creationDate:row.creationDate});
  }
  const root=byPid.get(snapshot.root.pid);if(!root||byPid.has(root.parentPid))throw Error("invalid_fixture_ownership");
  const ordered=[root],seen=new Set([root.pid]);
  for(let i=0;i<ordered.length;i++)for(const row of byPid.values())if(row.parentPid===ordered[i].pid&&!seen.has(row.pid)){seen.add(row.pid);ordered.push(row);}
  if(ordered.length!==byPid.size)throw Error("invalid_fixture_ownership");
  return {root:{pid:root.pid,birth:snapshot.root.birth},records:ordered};
}
function originalChildAlive(child){
  if(!child||!validPid(child.pid)||child.exitCode!==null||child.signalCode!==null)return false;
  // Windows libuv uses the original ChildProcess handle for signal 0, not PID lookup.
  try{return child.kill(0)===true;}catch{return false;}
}
function runPowerShell(script,input){
  if(process.platform!=="win32")throw Error("windows_fixture_cleanup_unavailable");
  const shell=path.join(process.env.SystemRoot||"C:\\Windows","System32","WindowsPowerShell","v1.0","powershell.exe");
  return new Promise((resolve,reject)=>{
    const child=execFile(shell,["-NoLogo","-NoProfile","-NonInteractive","-Command",script],
      {encoding:"utf8",timeout:20000,maxBuffer:1024*1024,windowsHide:true},(error,stdout)=>{
        if(error){reject(error);return;}
        try{resolve(JSON.parse(stdout.trim().replace(/^\uFEFF/,"")));}catch(error){reject(error);}
      });
    child.stdin.on("error",()=>{});
    child.stdin.end(JSON.stringify(input));
  });
}
// This observer is separate from the performance counter collector. Same-row
// CIM creation/ancestry are later bound to held native handles before effects.
// https://learn.microsoft.com/windows/win32/cimwin32prov/win32-process
// https://docs.libuv.org/en/v1.x/process.html#c.uv_process_kill
export async function captureWindowsFixtureTree(child,expectedRoot=null){
  if(!originalChildAlive(child))throw Error("fixture_original_root_not_running");
  const snapshot=normalize(await runPowerShell(captureScript,{rootPid:child.pid}));
  if(!originalChildAlive(child)||snapshot.root.pid!==child.pid)throw Error("fixture_original_root_exited_during_capture");
  if(expectedRoot&&(snapshot.root.pid!==expectedRoot.pid||snapshot.root.birth!==expectedRoot.birth))throw Error("fixture_original_root_identity_changed");
  return snapshot;
}
export async function stopWindowsFixtureTree(snapshot,{waitMs=5000}={}){
  const input=normalize(snapshot);
  if(!Number.isSafeInteger(waitMs)||waitMs<1||waitMs>10000)throw Error("invalid_fixture_stop_deadline");
  return runPowerShell(stopScript,{...input,waitMs});
}
