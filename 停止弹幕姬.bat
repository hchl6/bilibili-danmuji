@echo off
setlocal
title Stop Bilibili Danmaku Bot
REM [v4.2] Two fixes over the old version:
REM   1) The old script hardcoded port 3000. But server.js falls back to another port when
REM      3000 is already taken, and records the real one in save\port.txt -> the old stop
REM      script matched nothing and the bot kept running with no way to stop it.
REM   2) Killing only the port owner (node.exe) can leave player.py orphaned (the python
REM      child survives its parent), so any node/python.exe belonging to THIS folder is
REM      killed as well.
REM Keep this file pure ASCII: CJK bytes inside a .bat can be mis-decoded by cmd's codepage
REM and may swallow the trailing CR, merging the next line into the comment.
set "BOTDIR=%~dp0"

REM ---- Resolve the real port that server.js wrote (falls back to 3000) ----
set "PORT=3000"
if exist "%BOTDIR%save\port.txt" for /f "usebackq delims=" %%A in ("%BOTDIR%save\port.txt") do set "PORT=%%A"
REM Guard against a corrupted port.txt: anything that is not a plain number -> 3000
echo %PORT%| findstr /r "^[0-9][0-9]*$" >nul || set "PORT=3000"

echo ==============================================
echo    Stop Bilibili Danmaku Bot (port %PORT%)
echo ==============================================

REM ---- 1. Stop the listener on the real port (but verify it is OUR server) ----
REM [v5.6 C6] The old line was `findstr ":%PORT%"` - a SUBSTRING match. With
REM PORT=3000 it also hit :30000 and :13000, and then killed that PID with no
REM questions asked. On a machine with such a program running, this script used
REM to kill an innocent process.
REM Now: get the exact port via Get-NetTCPConnection, then cross-check the owner.
REM It is only killed when it looks like OUR server (node.exe under this folder,
REM or a node.exe whose command line mentions server.js). Anything else is left
REM alone and reported, so clicking "stop" can never hurt another program.
set "DPORT=%PORT%"
powershell -NoProfile -Command "$port = 0; [void][int]::TryParse($env:DPORT, [ref]$port); if ($port -le 0) { return }; $d = $env:BOTDIR; $conns = @(); try { $conns = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction Stop } catch { $conns = @() }; foreach ($c in $conns) { $p = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $c.OwningProcess) -ErrorAction SilentlyContinue; if (-not $p) { continue }; $ours = ($p.ExecutablePath -and $p.ExecutablePath.StartsWith($d, [System.StringComparison]::OrdinalIgnoreCase)) -or ($p.CommandLine -and $p.CommandLine.Contains($d)) -or ($p.Name -eq 'node.exe' -and $p.CommandLine -and $p.CommandLine.Contains('server.js')); if ($ours) { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue; Write-Host ('  Stopped server PID ' + $p.ProcessId) } else { Write-Host ('  Port ' + $port + ' is held by another program (PID ' + $p.ProcessId + ') - left untouched') } }"

REM ---- 2. Kill every node/python launched from THIS folder (orphans included) ----
REM Match by ExecutablePath prefix first (node may be started with a relative path, in which
REM case CommandLine holds no absolute path); CommandLine contains() is the fallback.
REM The folder path is passed via $env:BOTDIR, never spliced into the command line, so a
REM CJK folder name cannot be mangled by a cp936/UTF-8 round trip.
powershell -NoProfile -Command "$d = $env:BOTDIR; $n = 0; Get-CimInstance Win32_Process -Filter 'Name=''node.exe'' or Name=''python.exe''' | Where-Object { ($_.ExecutablePath -and $_.ExecutablePath.StartsWith($d, [System.StringComparison]::OrdinalIgnoreCase)) -or ($_.CommandLine -and $_.CommandLine.Contains($d)) } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue; Write-Host ('  Stopped ' + $_.Name + ' PID ' + $_.ProcessId); $n = $n + 1 }; if ($n -eq 0) { Write-Host '  No bot process left to stop' }"

echo.
echo Done. The bot is fully stopped (server + player + any orphan).
echo.
pause
endlocal
