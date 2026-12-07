// Windows PowerShell 5.1 uses the console code page for redirected IO and
// ASCII for text piped to native programs. Relay's text transports use UTF-8.
// Run this before any user input is read; do not transform arbitrary stdin.
export const POWERSHELL_UTF8_SETUP =
  "try { $OutputEncoding = [Console]::InputEncoding = [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false) } catch { throw };";

// Represent caller-supplied text as data, not PowerShell syntax. In particular,
// PowerShell accepts typographic quotes as string delimiters.
export function powerShellLiteral(value) {
  const encoded = Buffer.from(String(value), "utf16le").toString("base64");
  return "([Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('" + encoded + "')))";
}

function encodePowerShellScript(script) {
  return Buffer.from(script, "utf16le").toString("base64");
}

export function powerShellUtf8Script(script) {
  // Pass this ASCII-only text to -Command. Windows PowerShell 5.1 forces
  // redirected stderr into CLIXML with -EncodedCommand, even with Text output.
  // See PowerShell/PowerShell#5912 and #8115 (the later PowerShell Core fix).
  // The envelope preserves the exit status of a final native command.
  return POWERSHELL_UTF8_SETUP + "\n" + powerShellStdinEnvelope(script);
}

// The -Command - parser may already have buffered stdin using the OEM code
// page. Only ASCII crosses that parser; decode after it has parsed the wrapper.
// Dot-source the script block so using/param statements and script scope remain
// unchanged. PowerShell otherwise exits 0 when a final native executable exits
// non-zero. Inspect the parsed final pipeline before execution, then propagate
// $LASTEXITCODE only when its final command resolves to a native Application.
// An explicit "exit $LASTEXITCODE" in the user's script remains authoritative.
export function powerShellStdinEnvelope(script) {
  const encoded=encodePowerShellScript(script);
  return [
    "$__relayScript = [ScriptBlock]::Create([Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('"+encoded+"')));",
    "$__relayStatements = $__relayScript.Ast.EndBlock.Statements;",
    "$__relayLastStatement = if ($__relayStatements.Count -gt 0) { $__relayStatements[$__relayStatements.Count - 1] } else { $null };",
    "$__relayLastCommand = if ($__relayLastStatement -is [System.Management.Automation.Language.PipelineAst] -and $__relayLastStatement.PipelineElements.Count -gt 0) { $__relayLastStatement.PipelineElements[$__relayLastStatement.PipelineElements.Count - 1] } else { $null };",
    ". $__relayScript;",
    "if ($__relayLastCommand -is [System.Management.Automation.Language.CommandAst]) {",
    "  $__relayCommandName = $__relayLastCommand.GetCommandName();",
    "  if (-not $__relayCommandName -and $__relayLastCommand.CommandElements.Count -gt 0 -and $__relayLastCommand.CommandElements[0] -is [System.Management.Automation.Language.VariableExpressionAst]) {",
    "    $__relayVariablePath = $__relayLastCommand.CommandElements[0].VariablePath;",
    "    $__relayVariableName = $__relayVariablePath.UserPath;",
    "    if ($__relayVariablePath.DriveName) { $__relayVariableName = $__relayVariableName.Substring($__relayVariableName.IndexOf(':') + 1) };",
    "    if ($__relayVariablePath.DriveName -eq 'env') { $__relayCommandName = [Environment]::GetEnvironmentVariable($__relayVariableName) } else { $__relayCommandName = Get-Variable -Name $__relayVariableName -ValueOnly -ErrorAction SilentlyContinue };",
    "  }",
    "  if ($__relayCommandName -is [System.Management.Automation.CommandInfo]) { $__relayResolvedCommand = $__relayCommandName }",
    "  elseif ($__relayCommandName) { $__relayResolvedCommand = Get-Command -Name ([string]$__relayCommandName) -ErrorAction SilentlyContinue | Select-Object -First 1 };",
    "  if ($__relayCommandName -or $__relayLastCommand.CommandElements[0] -is [System.Management.Automation.Language.VariableExpressionAst]) {",
    "    while ($__relayResolvedCommand -and $__relayResolvedCommand.CommandType -eq [System.Management.Automation.CommandTypes]::Alias) { $__relayResolvedCommand = $__relayResolvedCommand.ResolvedCommand };",
    "    if (-not $__relayResolvedCommand) { exit 1 };",
    "    if ($__relayResolvedCommand.CommandType -eq [System.Management.Automation.CommandTypes]::Application) { if ($null -eq $LASTEXITCODE) { exit 1 } else { exit $LASTEXITCODE } };",
    "  }",
    "}"
  ].join("\n");
}
