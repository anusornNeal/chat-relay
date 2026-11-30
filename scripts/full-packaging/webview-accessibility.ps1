param([Parameter(Mandatory=$true)][string]$PlanPath)
$ErrorActionPreference='Stop'
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
$planFile=Get-Item -LiteralPath $PlanPath
if ($planFile.Length -gt 16384) { throw 'Bounded UI observation plan required' }
$plan=Get-Content -LiteralPath $PlanPath -Raw -Encoding UTF8 | ConvertFrom-Json
$process=Get-Process -Id ([int]$plan.pid) -ErrorAction Stop
if (-not [String]::Equals([IO.Path]::GetFullPath($process.Path),[IO.Path]::GetFullPath($plan.binary),[StringComparison]::OrdinalIgnoreCase)) { throw 'Owned GUI image mismatch' }
if ($plan.birth -and $process.StartTime.ToUniversalTime().ToString('o') -ne $plan.birth) { throw 'Owned GUI process identity changed' }
if (@($plan.actions).Count -gt 8) { throw 'Too many UI observation actions' }
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
function Root {
  $fresh=Get-Process -Id ([int]$plan.pid) -ErrorAction Stop
  if (-not [String]::Equals([IO.Path]::GetFullPath($fresh.Path),[IO.Path]::GetFullPath($plan.binary),[StringComparison]::OrdinalIgnoreCase) -or ($plan.birth -and $fresh.StartTime.ToUniversalTime().ToString('o') -ne $plan.birth)) { throw 'Owned GUI process identity changed' }
  if ($fresh.MainWindowHandle -eq [IntPtr]::Zero) { throw 'Owned monitor is not visible' }
  return [System.Windows.Automation.AutomationElement]::FromHandle($fresh.MainWindowHandle)
}
function Elements($root) {
  return $root.FindAll([System.Windows.Automation.TreeScope]::Descendants,[System.Windows.Automation.Condition]::TrueCondition)
}
function PatternNames($element) {
  return @($element.GetSupportedPatterns() | ForEach-Object { $_.ProgrammaticName })
}
function Snapshot {
  $root=Root
  $elements=Elements $root
  $rows=[Collections.Generic.List[object]]::new()
  $text=[Collections.Generic.List[string]]::new()
  $documentRead=$false
  foreach ($element in $elements) {
    if ($rows.Count -ge 800) { break }
    try {
      $current=$element.Current
      $name=[string]$current.Name
      if ($name.Length -gt 1200) { $name=$name.Substring(0,1200) }
      if ($name) {
        $rows.Add([pscustomobject]@{name=$name;role=$current.ControlType.ProgrammaticName;enabled=$current.IsEnabled;offscreen=$current.IsOffscreen;patterns=@(PatternNames $element)})
        $text.Add($name)
      }
      if (-not $documentRead -and $current.ControlType -eq [System.Windows.Automation.ControlType]::Document) {
        $pattern=$null
        if ($element.TryGetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern,[ref]$pattern)) {
          $documentText=$pattern.DocumentRange.GetText(24000)
          if ($documentText) { $text.Add([string]$documentText);$documentRead=$true }
        }
      }
    } catch [System.Windows.Automation.ElementNotAvailableException] {}
  }
  $combined=[string]::Join("`n",$text)
  if ($combined.Length -gt 48000) { $combined=$combined.Substring(0,48000) }
  return [pscustomobject]@{pid=$process.Id;window=$root.Current.Name;text=$combined;elements=$rows.ToArray();partial=($elements.Count -gt 800)}
}
$actionsObserved=[Collections.Generic.List[object]]::new()
foreach ($action in @($plan.actions)) {
  if ($action.type -ne 'invoke') { throw 'Unsupported UI observation action' }
  $actionDeadline=[DateTime]::UtcNow.AddSeconds(8)
  do {
    $root=Root
    $matches=[Collections.Generic.List[object]]::new()
    $candidates=[Collections.Generic.List[object]]::new()
    foreach ($element in (Elements $root)) {
      try {
        $current=$element.Current
        $name=[string]$current.Name
        $match=if($action.name){$name -eq [string]$action.name}else{$action.contains -and $name.Contains([string]$action.contains)}
        if (-not $match) { continue }
        $candidates.Add([pscustomobject]@{name=$name;role=$current.ControlType.ProgrammaticName;enabled=$current.IsEnabled;offscreen=$current.IsOffscreen;patterns=@(PatternNames $element)})
        if (-not $current.IsEnabled -or $current.IsOffscreen) { continue }
        if ($action.role -and $current.ControlType.ProgrammaticName -ne ('ControlType.'+[string]$action.role)) { continue }
        $invoke=$null;$selection=$null;$toggle=$null;$expand=$null
        if ($element.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern,[ref]$invoke)) {
          $matches.Add([pscustomobject]@{element=$element;kind='Invoke';pattern=$invoke})
        } elseif ($element.TryGetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern,[ref]$selection)) {
          $matches.Add([pscustomobject]@{element=$element;kind='SelectionItem';pattern=$selection})
        } elseif ($current.ControlType -eq [System.Windows.Automation.ControlType]::Button -and $element.TryGetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern,[ref]$toggle)) {
          $matches.Add([pscustomobject]@{element=$element;kind='Toggle';pattern=$toggle})
        } elseif ($current.ControlType -eq [System.Windows.Automation.ControlType]::Button -and $element.TryGetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern,[ref]$expand)) {
          $state=$expand.Current.ExpandCollapseState
          if ($state -eq [System.Windows.Automation.ExpandCollapseState]::Collapsed -or $state -eq [System.Windows.Automation.ExpandCollapseState]::Expanded) {
            $matches.Add([pscustomobject]@{element=$element;kind='ExpandCollapse';pattern=$expand})
          }
        }
      } catch [System.Windows.Automation.ElementNotAvailableException] {}
    }
    if ($matches.Count -gt 0) { break }
    Start-Sleep -Milliseconds 150
  } while([DateTime]::UtcNow -lt $actionDeadline)
  if ($matches.Count -ne 1) {
    $diagnostic=@($candidates.ToArray() | Select-Object -First 8) | ConvertTo-Json -Compress -Depth 4
    throw ('Expected one actionable '+$action.name+$action.contains+', found '+$matches.Count+'; matching elements: '+$diagnostic)
  }
  $target=$matches[0]
  $actionsObserved.Add([pscustomobject]@{name=$target.element.Current.Name;role=$target.element.Current.ControlType.ProgrammaticName;pattern=$target.kind})
  switch ($target.kind) {
    'Invoke' { $target.pattern.Invoke() }
    'SelectionItem' { $target.pattern.Select() }
    'Toggle' { $target.pattern.Toggle() }
    'ExpandCollapse' {
      if ($target.pattern.Current.ExpandCollapseState -eq [System.Windows.Automation.ExpandCollapseState]::Collapsed) { $target.pattern.Expand() } else { $target.pattern.Collapse() }
    }
  }
}
if ($plan.allowWindowClosed) {
  [pscustomobject]@{inputDelivered=$true;pid=$process.Id;actions=$actionsObserved.ToArray();outcome='await independent lifecycle observation'} | ConvertTo-Json -Compress -Depth 5
  exit 0
}
$deadline=[DateTime]::UtcNow.AddSeconds(10)
do {
  $snapshot=Snapshot
  $missing=@($plan.includes | Where-Object { -not $snapshot.text.Contains([string]$_) })
  $present=@($plan.absent | Where-Object { $snapshot.text.Contains([string]$_) })
  if ($missing.Count -eq 0 -and $present.Count -eq 0) { break }
  Start-Sleep -Milliseconds 150
} while([DateTime]::UtcNow -lt $deadline)
$observedOk=$missing.Count -eq 0 -and $present.Count -eq 0
[pscustomobject]@{ok=$observedOk;observedAt=[DateTime]::UtcNow.ToString('o');pid=$snapshot.pid;window=$snapshot.window;text=$snapshot.text;elements=$snapshot.elements;actions=$actionsObserved.ToArray();partial=$snapshot.partial;missing=$missing;unexpected=$present} | ConvertTo-Json -Compress -Depth 6
if (-not $observedOk) { exit 1 }
