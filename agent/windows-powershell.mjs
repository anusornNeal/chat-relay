// Windows PowerShell 5.1 uses the console code page for redirected IO and
// ASCII for text piped to native programs. Relay's text transports use UTF-8.
// Run this before any user input is read; do not transform arbitrary stdin.
export const POWERSHELL_UTF8_SETUP =
  "try { $OutputEncoding = [Console]::InputEncoding = [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false) } catch { throw };";

function encodePowerShellScript(script) {
  return Buffer.from(script, "utf16le").toString("base64");
}

export function powerShellUtf8Script(script) {
  // Pass this ASCII-only text to -Command. Windows PowerShell 5.1 forces
  // redirected stderr into CLIXML with -EncodedCommand, even with Text output.
  // See PowerShell/PowerShell#5912 and #8115 (the later PowerShell Core fix).
  // Parse user code separately so leading param()/using statements stay valid.
  // The invocation is last, preserving its exit status and the current scope.
  return POWERSHELL_UTF8_SETUP + "\n" + powerShellStdinEnvelope(script);
}

// The -Command - parser may already have buffered stdin using the OEM code
// page. Only ASCII crosses that parser; decode after it has parsed the wrapper.
// Dot-source the envelope so the enclosed script keeps its existing scope.
export function powerShellStdinEnvelope(script) {
  return ". ([ScriptBlock]::Create([Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('" +
    encodePowerShellScript(script) + "'))))";
}
