@echo off
chcp 936 >nul
cd /d "%~dp0"
echo ==============================================
echo    Bilibili Danmaku Bot - Starting...
echo    Service runs in background (no window)
echo    Browser will open the bot page automatically
echo ==============================================

REM Stop a previous instance of THIS bot before starting.
REM [v5.6 C6] Two problems with the old code:
REM   1) `findstr ":3000"` is a plain SUBSTRING match - it also hits :30000 and
REM      :13000, so an unrelated program listening there could be killed.
REM   2) It killed the PORT OWNER unconditionally. On a machine where some other
REM      tool already listens on 3000, that tool got killed for no reason.
REM Now we match by FOLDER PATH instead: only node/python whose ExecutablePath or
REM CommandLine belongs to this bot folder get stopped. If port 3000 is taken by
REM someone else we do NOT touch it - server.js picks the next free port by itself
REM and writes the real one to save\port.txt.
set "BOTDIR=%~dp0"
powershell -NoProfile -Command "$d = $env:BOTDIR; Get-CimInstance Win32_Process -Filter 'Name=''node.exe'' or Name=''python.exe''' | Where-Object { ($_.ExecutablePath -and $_.ExecutablePath.StartsWith($d, [System.StringComparison]::OrdinalIgnoreCase)) -or ($_.CommandLine -and $_.CommandLine.Contains($d)) } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue; Write-Host ('  Stopped old instance ' + $_.Name + ' PID ' + $_.ProcessId) }"
timeout /t 1 /nobreak >nul

REM Start node hidden in background (VBS wrapper, no console window, logs to files)
wscript //nologo "%~dp0start-hidden.vbs"
timeout /t 3 /nobreak >nul

REM Read actual port written by server.js (auto-fallback if 3000 is occupied)
set DPORT=3000
if exist "%~dp0save\port.txt" set /p DPORT=<"%~dp0save\port.txt"
start "" http://localhost:%DPORT%
echo.
echo Done! You can close this window - the bot keeps running.
echo To stop: double-click the stop script in this folder
echo   (or close the bot page and wait 7s - it shuts down itself)
timeout /t 6 /nobreak >nul
exit
