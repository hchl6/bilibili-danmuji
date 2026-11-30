' Launch transparent danmaku overlay (Electron)
' Uses WScript.Shell.Run (same reliable channel as start-hidden.vbs)
'
' [v3.9] Chinese-path safety:
' The old version put "<dir>\runtime\electron\electron.exe" and "<dir>\overlay" straight
' into the command line. Electron itself parses wide-char arguments fine, but the whole
' chain (WScript.Shell -> CreateProcess -> Chromium command line parsing) carries the CJK
' path, so a single hop that converts through the system codepage (cp936) loses characters.
' Symptom: double-clicking the overlay does literally nothing (not even overlay.log).
'
' New approach: sh.CurrentDirectory points at the project root, and the command line only
' uses pure-ASCII relative paths, so no CJK byte ever enters it.
'
' Keep this file pure ASCII - wscript reads .vbs as ANSI when there is no BOM, so CJK
' bytes can be mis-decoded and swallow the following line.
Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
dir = fso.GetParentFolderName(WScript.ScriptFullName)
q = Chr(34)
sh.CurrentDirectory = dir
sh.Run q & "runtime\electron\electron.exe" & q & " " & q & "overlay" & q, 0, False
