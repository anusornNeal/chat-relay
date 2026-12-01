' Launch Chat Relay through npx, without opening a terminal window.
Option Explicit
Dim shell, fso, root, command, result, nodePath, npxPath, packagePath, env
Set shell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
root = fso.GetParentFolderName(WScript.ScriptFullName)
shell.CurrentDirectory = root
If WScript.Arguments.Count = 0 Then
    command = "npx.cmd --yes @anusornneal/chat-relay@latest remote --full"
ElseIf WScript.Arguments.Count = 3 Then
    ' Local candidate: run the actual npx CLI with an explicitly supported Node.
    nodePath = WScript.Arguments(0)
    npxPath = WScript.Arguments(1)
    packagePath = WScript.Arguments(2)
    If Not SafeFile(nodePath) Or Not SafeFile(npxPath) Or Not SafeFile(packagePath) Then
        MsgBox "The local Node, npx or package file is invalid.", vbExclamation, "Chat Relay"
        WScript.Quit 1
    End If
    Set env = shell.Environment("PROCESS")
    env("PATH") = fso.GetParentFolderName(nodePath) & ";" & env("PATH")
    shell.CurrentDirectory = fso.GetParentFolderName(packagePath)
    command = Quote(nodePath) & " " & Quote(npxPath) & " --yes --offline --package " & Quote(packagePath) & " chat-relay remote --full"
Else
    MsgBox "Use the launcher without arguments, or supply Node, npx-cli.js and a local npm package.", vbExclamation, "Chat Relay"
    WScript.Quit 1
End If
On Error Resume Next
result = shell.Run(command, 0, True)
If Err.Number <> 0 Then
    MsgBox "Chat Relay could not start. Check Node.js and npx.", vbExclamation, "Chat Relay"
    WScript.Quit 1
End If
On Error GoTo 0
If result <> 0 Then
    MsgBox "Chat Relay could not start. Run npx @anusornneal/chat-relay@latest remote --full --plain for diagnostics.", vbExclamation, "Chat Relay"
End If
WScript.Quit result

Function Quote(value)
    Quote = Chr(34) & value & Chr(34)
End Function
Function SafeFile(value)
    SafeFile = False
    If InStr(value, Chr(34)) > 0 Or InStr(value, "%") > 0 Then Exit Function
    If InStr(value, Chr(10)) > 0 Or InStr(value, Chr(13)) > 0 Then Exit Function
    If Not fso.FileExists(value) Then Exit Function
    SafeFile = True
End Function
