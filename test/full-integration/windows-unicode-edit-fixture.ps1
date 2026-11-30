param([Parameter(Mandatory=$true)][string]$Directory)
$ErrorActionPreference = "Stop"
# PowerShell 5 hosts older .NET compatibility defaults. Enable the standard
# multiline Ctrl+A behavior in this fixture process before WinForms loads.
$selectAllSwitch = "Switch.System.Windows.Forms.DoNotSupportSelectAllShortcutInMultilineTextBox"
[AppContext]::SetSwitch($selectAllSwitch, $false)
[bool]$legacySelectAll = $true
if (-not [AppContext]::TryGetSwitch($selectAllSwitch, [ref]$legacySelectAll) -or $legacySelectAll) { throw "owned_gui_select_all_policy_unavailable" }
$utf8 = [Text.UTF8Encoding]::new($false)
$config = [IO.File]::ReadAllText((Join-Path $Directory "config.json"), $utf8) | ConvertFrom-Json
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public static class RelayUnicodeFixture {
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool IsProcessDPIAware();
  [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(POINT point);
  [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr window,uint flags);
  [DllImport("user32.dll",SetLastError=true)] public static extern bool SetWindowPos(IntPtr window,IntPtr after,int x,int y,int width,int height,uint flags);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr window,out uint pid);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr window);
  [DllImport("user32.dll")] public static extern bool IsWindowEnabled(IntPtr window);
  [DllImport("user32.dll")] public static extern short GetAsyncKeyState(int key);
  public static int[] ActiveModifiers() {
    var active = new List<int>();
    foreach (int key in new int[] { 0x10, 0x11, 0x12, 0x5b, 0x5c }) {
      if ((GetAsyncKeyState(key) & 0x8000) != 0) active.Add(key);
    }
    return active.ToArray();
  }
}
"@
# Match the production worker's physical screen-coordinate space.
[void][RelayUnicodeFixture]::SetProcessDPIAware()
$form = New-Object System.Windows.Forms.Form
$form.Text = [string]$config.title
$form.Width = 660
$form.Height = 280
$form.StartPosition = [System.Windows.Forms.FormStartPosition]::CenterScreen
$edit = New-Object System.Windows.Forms.TextBox
$edit.Multiline = $true
$edit.AcceptsReturn = $true
$edit.AcceptsTab = $true
$edit.ShortcutsEnabled = $true
$edit.Dock = [System.Windows.Forms.DockStyle]::Fill
$edit.Font = [System.Drawing.Font]::new("Segoe UI", 13)
$form.Controls.Add($edit)
$report = Join-Path $Directory "state.json"
$temporary = Join-Path $Directory "state.next.json"
$stop = Join-Path $Directory "stop"
$raise = Join-Path $Directory "raise"
$script:raiseAttempted = $false
$script:raiseSucceeded = $false
$script:raiseError = $null
$started = [Diagnostics.Stopwatch]::StartNew()
$script:publication = 0
$script:publishFailure = $null
function Publish-State {
  $script:publication++
  $point = $edit.PointToScreen([Drawing.Point]::new(20,20))
  $nativePoint = [RelayUnicodeFixture+POINT]::new()
  $nativePoint.X = $point.X
  $nativePoint.Y = $point.Y
  $pointWindow = [RelayUnicodeFixture]::WindowFromPoint($nativePoint)
  $pointRoot = [RelayUnicodeFixture]::GetAncestor($pointWindow, 2)
  [uint32]$pointOwner = 0
  [void][RelayUnicodeFixture]::GetWindowThreadProcessId($pointRoot, [ref]$pointOwner)
  $state = [pscustomobject]@{
    processId = $PID
    publication = $script:publication
    observedAt = [DateTime]::UtcNow.ToString("o")
    windowId = $form.Handle.ToInt64().ToString()
    editId = $edit.Handle.ToInt64().ToString()
    title = $form.Text
    text = $edit.Text
    selectionStart = $edit.SelectionStart
    selectionLength = $edit.SelectionLength
    shortcutsEnabled = $edit.ShortcutsEnabled
    multilineCtrlAEnabled = -not $legacySelectAll
    foregroundId = [RelayUnicodeFixture]::GetForegroundWindow().ToInt64().ToString()
    focused = $edit.ContainsFocus
    pointRootWindowId = $pointRoot.ToInt64().ToString()
    pointProcessId = $pointOwner
    pointVisible = [RelayUnicodeFixture]::IsWindowVisible($pointWindow)
    pointEnabled = [RelayUnicodeFixture]::IsWindowEnabled($pointWindow)
    modifiersDown = @([RelayUnicodeFixture]::ActiveModifiers())
    dpiAware = [RelayUnicodeFixture]::IsProcessDPIAware()
    raise = [pscustomobject]@{ attempted = $script:raiseAttempted; succeeded = $script:raiseSucceeded; error = $script:raiseError }
    x = $point.X
    y = $point.Y
  }
  [IO.File]::WriteAllText($temporary, ($state | ConvertTo-Json -Compress), $utf8)
  if ([IO.File]::Exists($report)) {
    # PS5 binds $null to an empty String here; File.Replace requires a true
    # null backup path. Otherwise every publication after the first fails.
    [IO.File]::Replace($temporary, $report, [NullString]::Value)
  } else {
    [IO.File]::Move($temporary, $report)
  }
}
$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 50
$timer.Add_Tick({
  if ([IO.File]::Exists($stop) -or $started.Elapsed.TotalSeconds -ge 75) {
    $timer.Stop()
    $form.Close()
    return
  }
  try {
    if (-not $script:raiseAttempted -and [IO.File]::Exists($raise)) {
      $script:raiseAttempted = $true
      # One normal own-window Z-order request, without activation, movement,
      # resizing, owner reordering or HWND_TOPMOST. Windows may refuse it.
      $script:raiseSucceeded = [RelayUnicodeFixture]::SetWindowPos($form.Handle, [IntPtr]::Zero, 0, 0, 0, 0, 0x213)
      $script:raiseError = if ($script:raiseSucceeded) { 0 } else { [Runtime.InteropServices.Marshal]::GetLastWin32Error() }
      [IO.File]::Delete($raise)
    }
    Publish-State
  }
  catch {
    $script:publishFailure = $_.Exception.Message
    $timer.Stop()
    $form.Close()
  }
})
$form.Add_Shown({
  try {
    $form.Activate()
    $edit.Focus() | Out-Null
    Publish-State
    $timer.Start()
  } catch {
    $script:publishFailure = $_.Exception.Message
    $timer.Stop()
    $form.Close()
  }
})
try {
  [System.Windows.Forms.Application]::Run($form)
  if ($null -ne $script:publishFailure) { throw ("owned_gui_report_failed: " + $script:publishFailure) }
} finally {
  $timer.Stop()
  $timer.Dispose()
  $edit.Dispose()
  $form.Dispose()
}
