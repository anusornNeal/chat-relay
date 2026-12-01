' Windows Explorer launcher. No cmd.exe or terminal window is required.
Option Explicit
Dim shell, fso, root, nodePath, command, result
Set shell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
root = fso.GetParentFolderName(WScript.ScriptFullName)
shell.CurrentDirectory = root
nodePath = "node.exe"
If WScript.Arguments.Count > 0 Then
    nodePath = WScript.Arguments(0)
    If Not fso.FileExists(nodePath) Then
        MsgBox "The configured Node.js executable was not found.", vbExclamation, "Chat Relay"
        WScript.Quit 1
    End If
End If
command = """" & nodePath & """ """ & fso.BuildPath(root, "bin\chat-relay.js") & """ remote --full"
On Error Resume Next
result = shell.Run(command, 0, True)
If Err.Number <> 0 Then
    MsgBox "Chat Relay could not start. Check the Node.js installation.", vbExclamation, "Chat Relay"
    WScript.Quit 1
End If
On Error GoTo 0
If result <> 0 Then
    MsgBox "Chat Relay could not start. Run remote --full --plain for diagnostics.", vbExclamation, "Chat Relay"
End If
WScript.Quit result
