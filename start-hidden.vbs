' start-hidden.vbs - Launch Bilibili Danmaku Bot hidden (no console window)
' Green edition: use bundled node from runtime/
'
' [v3.9] Chinese-path safety:
' The old version put the project's absolute path into the command line:
'     cmd /c cd /d "<dir>" && "<dir>\runtime\node\node.exe" server.js > log.txt
' When <dir> contains non-ASCII characters it has to survive WScript.Shell -> cmd.exe ->
' CreateProcess, and cmd's /C quote-stripping rules (see MSDN) drift when the path has
' spaces or CJK characters plus multiple quotes. Worst case the whole command is
' swallowed - double-click and nothing happens at all.
'
' New approach: set the working directory via sh.CurrentDirectory, then keep the
' command line 100% ASCII by using RELATIVE paths only.
' The doubled q & q at the front and the trailing q wrap the whole command in one
' extra pair of quotes, so cmd applies the "strip first and last quote" rule correctly
' instead of eating the opening quote of the exe path.
'
' Keep this file pure ASCII - wscript reads .vbs as ANSI when there is no BOM, so CJK
' bytes can be mis-decoded and swallow the following line.
Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
dir = fso.GetParentFolderName(WScript.ScriptFullName)
q = Chr(34)
sh.CurrentDirectory = dir
cmd = "cmd /c " & q & q & "runtime\node\node.exe" & q & " server.js > log.txt 2> log-err.txt" & q
sh.Run cmd, 0, False
