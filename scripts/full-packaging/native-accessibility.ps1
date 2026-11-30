param(
    [Parameter(Mandatory=$true)][ValidateRange(1,2147483647)][int]$GuiProcessId,
    [ValidateSet('dashboard','create','workspace-isolated','workspace-main','workspace-shared','workspace-artifact')][string]$Phase='dashboard',
    [ValidateSet('Activity','Changes','Output','Evidence')][string]$DetailTab='Activity',
    [string]$OutputPath
)
$ErrorActionPreference='Stop'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName UIAutomationClientsideProviders
$provider=[AppDomain]::CurrentDomain.GetAssemblies() | Where-Object { $_.GetName().Name -eq 'UIAutomationClientsideProviders' }
$guiProcess=Get-Process -Id $GuiProcessId -ErrorAction Stop
if ($guiProcess.ProcessName -ne 'chat-relay-full-desktop' -or $guiProcess.MainWindowHandle -eq [IntPtr]::Zero) {
    throw 'Expected a running Chat Relay Full desktop window.'
}
$root=[System.Windows.Automation.AutomationElement]::FromHandle($guiProcess.MainWindowHandle)
$null=$root.Current.ProcessId
# A cold .NET Framework inspection process must initialize the native UIA client
# before registering proxies. Register only here; no machine/provider settings change.
[System.Windows.Automation.ClientSettings]::RegisterClientSideProviderAssembly($provider.GetName())
$expected=[ordered]@{}
if ($Phase -eq 'dashboard') {
    $expected['101']=@('Find task or project on this page','ControlType.Edit')
    $expected['102']=@('Task sessions','ControlType.List')
    $expected['130']=@('Session jobs','ControlType.ComboBox')
    $detailNames=@{Activity='Session activity';Changes='Session changes';Output='Job output';Evidence='Verification evidence'}
    $expected['20']=@($detailNames[$DetailTab],'ControlType.Document')
} elseif ($Phase -eq 'create') {
    $expected['142']=@('Task title','ControlType.Edit')
    $expected['144']=@('Project key (optional)','ControlType.Edit')
} else {
    $expected['146']=@('Task kind','ControlType.ComboBox')
    if ($Phase -eq 'workspace-artifact') {
        $expected['157']=@('Absolute artifact directory','ControlType.Edit')
    } else {
        $expected['148']=@('Workspace mode','ControlType.ComboBox')
        $expected['150']=@('Absolute repository path','ControlType.Edit')
        if ($Phase -eq 'workspace-isolated') {
            $expected['144']=@('Base ref (optional; default HEAD)','ControlType.Edit')
        } elseif ($Phase -eq 'workspace-shared') {
            $expected['152']=@('Absolute shared checkout path','ControlType.Edit')
        }
    }
}
$rows=@(foreach ($id in $expected.Keys) {
    $condition=New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::AutomationIdProperty,$id)
    $element=$root.FindFirst([System.Windows.Automation.TreeScope]::Descendants,$condition)
    if ($null -eq $element) { throw "Missing visible control $id in $Phase." }
    $current=$element.Current
    if ($current.IsOffscreen) { throw "Control $id is not visible in $Phase." }
    if ($current.Name -ne $expected[$id][0]) { throw "Incorrect accessible Name for control $($id): '$($current.Name)'." }
    if ($current.ControlType.ProgrammaticName -ne $expected[$id][1]) { throw "Incorrect control type for $id." }
    if ($current.IsEnabled -and -not $current.IsKeyboardFocusable) { throw "Enabled control $id is not keyboard focusable." }
    $valuePattern=$null
    $hasValue=$element.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern,[ref]$valuePattern)
    $textPattern=$null
    $hasText=$element.TryGetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern,[ref]$textPattern)
    if ($current.ControlType.ProgrammaticName -eq 'ControlType.Edit' -and -not $hasValue) { throw "Edit control $id lost its Value pattern." }
    if ($id -eq '20' -and -not $hasText) { throw 'Details lost their Text pattern.' }
    $valueLength=if($hasValue){$valuePattern.Current.Value.Length}else{$null}
    $textLength=if($hasText){$textPattern.DocumentRange.GetText(-1).Length}else{$null}
    [pscustomobject]@{
        id=$id;name=$current.Name;type=$current.ControlType.ProgrammaticName
        enabled=$current.IsEnabled;keyboardFocusable=$current.IsKeyboardFocusable;focused=$current.HasKeyboardFocus
        valuePattern=$hasValue;textPattern=$hasText;valueLength=$valueLength;textLength=$textLength
    }
})
$result=[pscustomobject]@{
    ok=$true;phase=$Phase;detailTab=$DetailTab;processId=$GuiProcessId;checked=$rows.Count
    controls=$rows;at=[DateTime]::UtcNow.ToString('o')
    scope='Read-only OS UIA properties and stock patterns; no screen-reader speech session.'
}
$json=$result | ConvertTo-Json -Depth 6 -Compress
if ($OutputPath) {
    $fullPath=[IO.Path]::GetFullPath($OutputPath)
    [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($fullPath)) | Out-Null
    [IO.File]::WriteAllText($fullPath,$json+[Environment]::NewLine,[Text.UTF8Encoding]::new($false))
}
$json
