param([Parameter(Mandatory=$true)][int]$GuiProcessId,[Parameter(Mandatory=$true)][string]$Binary,[ValidateSet('inspect','close')][string]$Operation='inspect')
$ErrorActionPreference='Stop'
$process=Get-Process -Id $GuiProcessId -ErrorAction Stop
if ([IO.Path]::GetFullPath($process.Path) -ne [IO.Path]::GetFullPath($Binary)) { throw 'Owned GUI image mismatch' }
Add-Type @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class RelayQaWindow {
 public delegate bool Callback(IntPtr hwnd,IntPtr arg);
 [DllImport("user32.dll")] public static extern bool EnumWindows(Callback callback,IntPtr arg);
 [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hwnd,out uint pid);
 [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hwnd);
 [DllImport("user32.dll",CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr hwnd,StringBuilder text,int max);
 [DllImport("user32.dll",CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr hwnd,StringBuilder text,int max);
 [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr hwnd,uint msg,IntPtr w,IntPtr l);
}
'@
$script:matches=[Collections.Generic.List[object]]::new()
[RelayQaWindow]::EnumWindows({param($window,$unused)
 [uint32]$owner=0
 [void][RelayQaWindow]::GetWindowThreadProcessId($window,[ref]$owner)
 if ($owner -eq $GuiProcessId -and [RelayQaWindow]::IsWindowVisible($window)) {
  $title=[Text.StringBuilder]::new(512)
  [void][RelayQaWindow]::GetWindowText($window,$title,512)
  if ($title.Length -gt 0) {
   $className=[Text.StringBuilder]::new(256)
   [void][RelayQaWindow]::GetClassName($window,$className,256)
   $script:matches.Add([pscustomobject]@{handle=$window.ToInt64();title=$title.ToString();className=$className.ToString()})
  }
 }
 return $true
},[IntPtr]::Zero) | Out-Null
if ($Operation -eq 'close') {
 $main=@($script:matches | Where-Object { $_.title -like '*Chat Relay*' -or $_.title -like '*Relay Full*' })
 if ($main.Count -ne 1) { throw ('Expected one owned monitor, found '+$main.Count) }
 if (-not [RelayQaWindow]::PostMessage([IntPtr]$main[0].handle,0x0010,[IntPtr]::Zero,[IntPtr]::Zero)) { throw 'WM_CLOSE delivery failed' }
}
[pscustomobject]@{pid=$GuiProcessId;operation=$Operation;windows=@($script:matches);delivered=($Operation -eq 'close')} | ConvertTo-Json -Compress -Depth 4
