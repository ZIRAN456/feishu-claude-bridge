' Feishu Claude Bridge - silent launcher
' Double-click to start without a console window; logs go to src\bridge.log.
Option Explicit
Dim sh, fso, here, root, nodeExe, scriptPath
Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
here = fso.GetParentFolderName(WScript.ScriptFullName)
root = fso.GetParentFolderName(here)
nodeExe = sh.ExpandEnvironmentStrings("%ProgramFiles%") & "\nodejs\node.exe"
If Not fso.FileExists(nodeExe) Then nodeExe = "node.exe"
scriptPath = root & "\src\boot.js"

If Not fso.FileExists(scriptPath) Then
  MsgBox "boot.js not found: " & scriptPath, 16, "Feishu Claude Bridge"
  WScript.Quit 1
End If

sh.CurrentDirectory = root
' Give a previous instance time to exit (used by /restart).
WScript.Sleep 2000
sh.Run """" & nodeExe & """ """ & scriptPath & """", 0, False
