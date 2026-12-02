' Double-click to start the board in the background with a tray icon (no console window).
' Add /silent (used by the Windows startup shortcut) to start without opening the browser.
Set fso = CreateObject("Scripting.FileSystemObject")
dir = fso.GetParentFolderName(WScript.ScriptFullName)
extra = ""
If WScript.Arguments.Count > 0 Then
  If LCase(WScript.Arguments(0)) = "/silent" Then extra = " -Silent"
End If
CreateObject("WScript.Shell").Run "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File """ & dir & "\tray.ps1""" & extra, 0, False
