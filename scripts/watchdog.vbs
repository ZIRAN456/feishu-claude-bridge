' Feishu Claude Bridge - watchdog
' Start the bridge if it is not running. Register as a scheduled task (e.g. every 5 minutes).
Option Explicit
Dim sh, fso, here, launcher, svc, procs, p, running
Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
here = fso.GetParentFolderName(WScript.ScriptFullName)
launcher = here & "\start_bridge.vbs"

If Not fso.FileExists(launcher) Then WScript.Quit 1

Set svc = GetObject("winmgmts:\\.\root\cimv2")
Set procs = svc.ExecQuery("SELECT ProcessId,CommandLine FROM Win32_Process WHERE Name='node.exe'")
running = False
For Each p In procs
  If Not IsNull(p.CommandLine) Then
    If InStr(LCase(p.CommandLine), "feishu-claude-bridge") > 0 Then running = True
  End If
Next

If Not running Then
  sh.Run "wscript.exe """ & launcher & """", 0, False
End If
