param([Parameter(Mandatory=$true)][string]$PlanPath)
$ErrorActionPreference="Stop"
[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false)
$plan=Get-Content -LiteralPath $PlanPath -Raw -Encoding UTF8 | ConvertFrom-Json
if($plan.actions.Count -gt 12){throw "too many fixture actions"}
Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class GuiStateWindow {
  [DllImport("user32.dll")] public static extern IntPtr GetDlgItem(IntPtr hwnd,int id);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hwnd);
  [DllImport("user32.dll")] public static extern bool IsWindowEnabled(IntPtr hwnd);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hwnd);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hwnd,out uint id);
  [DllImport("user32.dll",EntryPoint="SendMessageTimeoutW",CharSet=CharSet.Unicode,SetLastError=true)]
  static extern IntPtr Number(IntPtr hwnd,uint msg,UIntPtr w,IntPtr l,uint flags,uint timeout,out UIntPtr value);
  [DllImport("user32.dll",EntryPoint="SendMessageTimeoutW",CharSet=CharSet.Unicode,SetLastError=true)]
  static extern IntPtr Text(IntPtr hwnd,uint msg,UIntPtr w,StringBuilder l,uint flags,uint timeout,out UIntPtr value);
  [DllImport("user32.dll",EntryPoint="SendMessageTimeoutW",CharSet=CharSet.Unicode,SetLastError=true)]
  static extern IntPtr SetText(IntPtr hwnd,uint msg,UIntPtr w,string l,uint flags,uint timeout,out UIntPtr value);
  [DllImport("user32.dll")] public static extern bool PostMessageW(IntPtr hwnd,uint msg,UIntPtr w,IntPtr l);
  public delegate bool EnumProc(IntPtr hwnd,IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc callback,IntPtr l);
  [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr hwnd,StringBuilder name,int size);
  public static IntPtr FindOwned(uint pid,string cls){
    IntPtr found=IntPtr.Zero;
    EnumWindows((h,l)=>{uint owner;GetWindowThreadProcessId(h,out owner);if(owner!=pid)return true;
      var name=new StringBuilder(128);GetClassName(h,name,128);
      if(name.ToString()!=cls)return true;found=h;return false;},IntPtr.Zero);
    return found;
  }
  public static long Send(IntPtr hwnd,uint msg,long w,long l) {
    UIntPtr value; if(Number(hwnd,msg,(UIntPtr)(ulong)w,(IntPtr)l,2,1500,out value)==IntPtr.Zero)throw new Exception("owned window message timeout");
    return unchecked((long)value.ToUInt64());
  }
  public static string Read(IntPtr hwnd) {
    long size=Send(hwnd,14,0,0); if(size<0||size>24000)throw new Exception("owned control text bound");
    var text=new StringBuilder((int)size+1);UIntPtr value;
    if(Text(hwnd,13,(UIntPtr)(uint)(size+1),text,2,1500,out value)==IntPtr.Zero)throw new Exception("owned control read timeout");
    return text.ToString();
  }
  public static void Write(IntPtr hwnd,string value) {
    if(value==null||value.Length>512)throw new Exception("fixture edit value bound");UIntPtr result;
    if(SetText(hwnd,12,UIntPtr.Zero,value,2,1500,out result)==IntPtr.Zero)throw new Exception("owned control write timeout");
  }
  public static string[] Rows(IntPtr hwnd) {
    long count=Send(hwnd,0x18B,0,0);if(count<0||count>100)throw new Exception("list row bound");
    var rows=new string[(int)count];
    for(int i=0;i<count;i++){
      long size=Send(hwnd,0x18A,i,0);if(size<0||size>4096)throw new Exception("list text bound");
      var text=new StringBuilder((int)size+1);UIntPtr result;
      if(Text(hwnd,0x189,(UIntPtr)(uint)i,text,2,1500,out result)==IntPtr.Zero)throw new Exception("owned list read timeout");
      rows[i]=text.ToString();
    }
    return rows;
  }
}
'@
$process=Get-Process -Id ([int]$plan.pid) -ErrorAction Stop
if(-not [String]::Equals($process.MainModule.FileName,[IO.Path]::GetFullPath($plan.binary),[StringComparison]::OrdinalIgnoreCase)){throw "fixture process image mismatch"}
$window=[GuiStateWindow]::FindOwned([uint32]$process.Id,"ChatRelayFullNative")
if($window -eq [IntPtr]::Zero -or -not [GuiStateWindow]::IsWindow($window)){throw "fixture window unavailable"}
[uint32]$windowPid=0
[void][GuiStateWindow]::GetWindowThreadProcessId($window,[ref]$windowPid)
if($windowPid -ne $process.Id){throw "fixture window owner mismatch"}
function Control([int]$id){
  $handle=[GuiStateWindow]::GetDlgItem($window,$id)
  if($handle -eq [IntPtr]::Zero){throw "fixture control missing: $id"}
  return $handle
}
foreach($action in @($plan.actions)){
  $id=[int]$action.id
  if($action.type -in @("close","tray-open","quit","visible","hidden")){
    $kind=[string]$action.type
    if($kind -eq "quit"){
      [void][GuiStateWindow]::PostMessageW($window,0x111,[UIntPtr]::new([uint64]133),[IntPtr]::Zero)
      $until=[DateTime]::UtcNow.AddSeconds(5)
      do{$dialog=[GuiStateWindow]::FindOwned([uint32]$process.Id,"#32770");if($dialog -ne [IntPtr]::Zero){break};Start-Sleep -Milliseconds 50}while([DateTime]::UtcNow -lt $until)
      if($dialog -eq [IntPtr]::Zero -or [GuiStateWindow]::Read($dialog) -ne "Quit Chat Relay"){throw "expected owned quit confirmation"}
      [void][GuiStateWindow]::PostMessageW($dialog,0x111,[UIntPtr]::new([uint64]1),[IntPtr]::Zero)
      [pscustomobject]@{ok=$true;quitConfirmed=$true;pid=$process.Id}|ConvertTo-Json -Compress
      exit 0
    }
    if($kind -eq "close"){[void][GuiStateWindow]::PostMessageW($window,0x10,[UIntPtr]::Zero,[IntPtr]::Zero)}
    if($kind -eq "tray-open"){[void][GuiStateWindow]::PostMessageW($window,0x8003,[UIntPtr]::new([uint64]1),[IntPtr]::new([int64]0x202))}
    $visible=$kind -in @("tray-open","visible")
    $until=[DateTime]::UtcNow.AddSeconds(8)
    do{if(-not [GuiStateWindow]::IsWindow($window)){throw "monitor process/window disappeared"};if([GuiStateWindow]::IsWindowVisible($window) -eq $visible){break};Start-Sleep -Milliseconds 50}while([DateTime]::UtcNow -lt $until)
    if([GuiStateWindow]::IsWindowVisible($window) -ne $visible){throw "monitor visibility mismatch: $kind"}
    [pscustomobject]@{ok=$true;visible=$visible;pid=$process.Id}|ConvertTo-Json -Compress
    exit 0
  }
  $handle=Control $id
  if(-not [GuiStateWindow]::IsWindowEnabled($handle) -or -not [GuiStateWindow]::IsWindowVisible($handle)){throw "fixture action requires an enabled visible control: $id"}
  switch($action.type){
    "click" {
      if($id -notin @(100,103,104,114,120,121,122,123,132)){throw "fixture button is not allowlisted"}
      [void][GuiStateWindow]::Send($handle,0xF5,0,0)
    }
    "select" {
      if($id -ne 102){throw "fixture selection must target the task list"}
      $rows=[GuiStateWindow]::Rows($handle)
      if([int]$action.index -lt 0 -or [int]$action.index -ge $rows.Count){throw "fixture selection out of bounds"}
      [void][GuiStateWindow]::Send($handle,0x186,[int]$action.index,0)
      [void][GuiStateWindow]::Send($window,0x111,$id -bor (1 -shl 16),$handle.ToInt64())
    }
    "combo" {
      if($id -notin @(130) -or [int]$action.index -lt 0 -or [int]$action.index -gt 24){throw "fixture combo out of bounds"}
      [void][GuiStateWindow]::Send($handle,0x14E,[int]$action.index,0)
      [void][GuiStateWindow]::Send($window,0x111,$id -bor (1 -shl 16),$handle.ToInt64())
    }
    "edit" {
      if($id -notin @(101)){throw "fixture edit is not allowlisted"}
      [GuiStateWindow]::Write($handle,[string]$action.value)
    }
    default {throw "unsupported fixture action"}
  }
}
$until=[DateTime]::UtcNow.AddSeconds(12)
do{
  $status=[GuiStateWindow]::Read((Control 10))
  $detail=[GuiStateWindow]::Read((Control 20))
  $rows=@([GuiStateWindow]::Rows((Control 102)))
  $errors=[Collections.Generic.List[string]]::new()
  foreach($value in @($plan.expect.detailContains)){if($value -and -not $detail.Contains([string]$value)){$errors.Add("missing detail: "+$value)}}
  foreach($value in @($plan.expect.detailAbsent)){if($value -and $detail.Contains([string]$value)){$errors.Add("unexpected detail: "+$value)}}
  foreach($value in @($plan.expect.statusContains)){if($value -and -not $status.Contains([string]$value)){$errors.Add("missing status: "+$value)}}
  foreach($id in @($plan.expect.missing)){if($null -ne $id -and [GuiStateWindow]::GetDlgItem($window,[int]$id) -ne [IntPtr]::Zero){$errors.Add("unexpected mutation control: "+$id)}}
  foreach($id in @($plan.expect.enabled)){if($null -ne $id -and -not [GuiStateWindow]::IsWindowEnabled((Control $id))){$errors.Add("disabled control: "+$id)}}
  foreach($id in @($plan.expect.disabled)){if($null -ne $id -and [GuiStateWindow]::IsWindowEnabled((Control $id))){$errors.Add("enabled control: "+$id)}}
  foreach($id in @($plan.expect.visible)){if($null -ne $id -and -not [GuiStateWindow]::IsWindowVisible((Control $id))){$errors.Add("hidden control: "+$id)}}
  foreach($id in @($plan.expect.hidden)){if($null -ne $id -and [GuiStateWindow]::IsWindowVisible((Control $id))){$errors.Add("visible control: "+$id)}}
  if($null -ne $plan.expect.rowsCount -and $rows.Count -ne [int]$plan.expect.rowsCount){$errors.Add("row count mismatch")}
  if($plan.expect.uniqueRows -and @($rows|Select-Object -Unique).Count -ne $rows.Count){$errors.Add("indistinguishable rows")}
  foreach($value in @($plan.expect.rowContains)){if($value -and -not ($rows|Where-Object {$_.Contains([string]$value)})){$errors.Add("missing row: "+$value)}}
  if($null -ne $plan.expect.selectedIndex -and [GuiStateWindow]::Send((Control 102),0x188,0,0) -ne [int]$plan.expect.selectedIndex){$errors.Add("selected index mismatch")}
  if($null -ne $plan.expect.maxDetailUnits -and $detail.Length -gt [int]$plan.expect.maxDetailUnits){$errors.Add("detail bound exceeded")}
  foreach($field in @($plan.expect.fields)){if($null -ne $field -and [GuiStateWindow]::Read((Control $field.id)) -cne [string]$field.value){$errors.Add("field value mismatch: "+$field.id)}}
  if($errors.Count -eq 0){break}
  Start-Sleep -Milliseconds 100
}while([DateTime]::UtcNow -lt $until)
$result=[pscustomobject]@{ok=($errors.Count -eq 0);pid=$process.Id;processBirthUtc=$process.StartTime.ToUniversalTime().ToString("o");status=$status;detailUnits=$detail.Length;detailPrefix=$detail.Substring(0,[Math]::Min(600,$detail.Length));detailSuffix=$detail.Substring([Math]::Max(0,$detail.Length-350));rows=$rows;selectedIndex=[GuiStateWindow]::Send((Control 102),0x188,0,0);errors=@($errors)}
$result|ConvertTo-Json -Depth 8 -Compress
if(-not $result.ok){exit 1}
