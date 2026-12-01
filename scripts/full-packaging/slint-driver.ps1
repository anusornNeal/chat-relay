param([int]$GuiPid,[string]$Operation="inspect",[string]$Name="",[string]$ImagePath="")
$ErrorActionPreference='Stop'
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
Add-Type -AssemblyName System.Drawing
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class RelayNativeWindow {
 [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
 [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr hWnd,uint msg,IntPtr wParam,IntPtr lParam);
 [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hwnd);
 [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hwnd,out RECT rect);
 [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left,Top,Right,Bottom; }
}
'@
$proc=Get-Process -Id $GuiPid
$hwnd=$proc.MainWindowHandle
if($hwnd -eq 0 -or $proc.MainWindowTitle -ne "Chat Relay" -or -not [RelayNativeWindow]::IsWindowVisible($hwnd)){ [pscustomobject]@{visible=$false;pid=$GuiPid;privateBytes=$proc.PrivateMemorySize64;workingSetBytes=$proc.WorkingSet64}|ConvertTo-Json -Compress;exit 0}
$root=[System.Windows.Automation.AutomationElement]::FromHandle($hwnd)
$children=$root.FindAll([System.Windows.Automation.TreeScope]::Descendants,[System.Windows.Automation.Condition]::TrueCondition)
# Offscreen/virtualized UIA elements can have Rect.Empty (infinite coordinates).
function Safe-Bound([double]$value) {
 if([double]::IsNaN($value) -or [double]::IsInfinity($value)){return $null}
 return $value
}
$rows=@(foreach($item in $children){try{$bounds=$item.Current.BoundingRectangle;[pscustomobject]@{name=$item.Current.Name;kind=$item.Current.ControlType.ProgrammaticName;enabled=$item.Current.IsEnabled;x=(Safe-Bound $bounds.X);y=(Safe-Bound $bounds.Y);width=(Safe-Bound $bounds.Width);height=(Safe-Bound $bounds.Height)}}catch{}})
if($Operation -eq 'click'){
 $match=$children|Where-Object {$_.Current.Name -ceq $Name -and $_.Current.ControlType -eq [System.Windows.Automation.ControlType]::Button}|Select-Object -First 1
 if(-not $match){throw ('Button not found: '+$Name)}
 $pattern=$match.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern);$pattern.Invoke()
}elseif($Operation -eq 'close'){
 $windowPattern=$null
 if($root.TryGetCurrentPattern([System.Windows.Automation.WindowPattern]::Pattern,[ref]$windowPattern)){ $windowPattern.Close() }
 elseif(-not [RelayNativeWindow]::PostMessage($hwnd,0x112,[IntPtr]0xF060,[IntPtr]::Zero)){throw "Window close request failed"}
}elseif($Operation -eq 'capture'){
 [void][RelayNativeWindow]::SetForegroundWindow($hwnd)
 Start-Sleep -Milliseconds 250
 $rect=New-Object RelayNativeWindow+RECT
 if(-not [RelayNativeWindow]::GetWindowRect($hwnd,[ref]$rect)){throw 'Window bounds unavailable'}
 $width=$rect.Right-$rect.Left;$height=$rect.Bottom-$rect.Top
 if($width -le 0 -or $height -le 0){throw 'Window bounds invalid'}
 $bitmap=New-Object System.Drawing.Bitmap($width,$height)
 $g=[System.Drawing.Graphics]::FromImage($bitmap)
 try{$g.CopyFromScreen($rect.Left,$rect.Top,0,0,$bitmap.Size);$bitmap.Save($ImagePath,[System.Drawing.Imaging.ImageFormat]::Png)}finally{$g.Dispose();$bitmap.Dispose()}
}
[pscustomobject]@{visible=$true;pid=$GuiPid;title=$proc.MainWindowTitle;privateBytes=$proc.PrivateMemorySize64;workingSetBytes=$proc.WorkingSet64;elements=$rows}|ConvertTo-Json -Depth 4 -Compress
