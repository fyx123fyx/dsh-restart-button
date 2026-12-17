Option Explicit
Dim fso, shell, here
Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
here = fso.GetParentFolderName(WScript.ScriptFullName)
' The final True keeps this hidden wscript alive as the guard's parent, so the guard's ancestry
' chain stays inspectable: powershell.exe <- wscript.exe <- taskhostw.exe. No window is shown.
shell.Run "powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File """ & here & "\guard.ps1""", 0, True
