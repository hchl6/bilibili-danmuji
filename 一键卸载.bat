@echo off
title Uninstall Bilibili Danmaku Bot
REM [v3.9] Project dir is taken from this script's own location - never hardcode a folder name.
REM Old version hardcoded '*bilibili-danmuji*'. Once the project is renamed (e.g. to a Chinese
REM folder name, or a friend extracts to D:\<chinese>\...), no process could be matched -> exe
REM files inside runtime\ stay locked -> the folder cannot be fully deleted, leaving debris.
REM Now the real path is passed to PowerShell through an environment variable.
REM (Keep this file pure ASCII: Chinese bytes in a .bat can be mis-decoded by cmd's codepage
REM  and may swallow the trailing CR, merging the next line into the comment.)
set "BOTDIR=%~dp0"
echo ==============================================
echo   Uninstall Bilibili Danmaku Bot
echo ==============================================
echo.

REM ---- 1. Stop ALL bot processes (real port + any node/python from this folder) ----
echo [1/4] Stopping bot processes...
REM [v5.6 C6] Old code hardcoded ":3000" with a SUBSTRING match and killed the
REM port owner unconditionally. Two fixes: (a) read the REAL port from
REM save\port.txt (server.js falls back to another port when 3000 is taken, and
REM then the old code matched nothing), (b) verify the process is ours before
REM killing it, so an unrelated program on that port is never touched.
set "PORT=3000"
if exist "%~dp0save\port.txt" for /f "usebackq delims=" %%A in ("%~dp0save\port.txt") do set "PORT=%%A"
echo %PORT%| findstr /r "^[0-9][0-9]*$" >nul || set "PORT=3000"
set "DPORT=%PORT%"
powershell -NoProfile -Command "$port = 0; [void][int]::TryParse($env:DPORT, [ref]$port); if ($port -le 0) { return }; $d = $env:BOTDIR; $conns = @(); try { $conns = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction Stop } catch { $conns = @() }; foreach ($c in $conns) { $p = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $c.OwningProcess) -ErrorAction SilentlyContinue; if (-not $p) { continue }; $ours = ($p.ExecutablePath -and $p.ExecutablePath.StartsWith($d, [System.StringComparison]::OrdinalIgnoreCase)) -or ($p.CommandLine -and $p.CommandLine.Contains($d)) -or ($p.Name -eq 'node.exe' -and $p.CommandLine -and $p.CommandLine.Contains('server.js')); if ($ours) { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue; Write-Host ('  Stopped server PID ' + $p.ProcessId) } else { Write-Host ('  Port ' + $port + ' is held by another program (PID ' + $p.ProcessId + ') - left untouched') } }"
REM Kill every node/python belonging to THIS bot folder (covers: vbs-hidden node,
REM player.py, orphan processes) - otherwise the exe files inside runtime\ are
REM locked and the folder cannot be fully deleted.
REM Match by ExecutablePath prefix first - most reliable, because node may be started with a
REM relative path and its CommandLine then contains no absolute path. CommandLine is the fallback.
REM Both are derived from $env:BOTDIR, so renaming the folder has no effect.
powershell -NoProfile -Command "$d = $env:BOTDIR; Get-CimInstance Win32_Process -Filter 'Name=''node.exe'' or Name=''python.exe''' | Where-Object { ($_.ExecutablePath -and $_.ExecutablePath.StartsWith($d, [System.StringComparison]::OrdinalIgnoreCase)) -or ($_.CommandLine -and $_.CommandLine.Contains($d)) } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue; Write-Host ('  Stopped ' + $_.Name + ' PID ' + $_.ProcessId) }"
REM Wait for file locks to release before deleting
timeout /t 2 /nobreak >nul
echo.

REM ---- 2. Confirm before deleting ----
echo [2/4] This will PERMANENTLY DELETE the bot folder:
echo   %~dp0
echo.
set /p CONFIRM=Type YES to confirm uninstall: 
if /i not "%CONFIRM%"=="YES" (
  echo.
  echo Cancelled. Nothing was deleted.
  echo.
  pause
  exit /b 1
)

REM ---- 3. Clean temp files ----
echo [3/4] Cleaning temp files...
if exist "%~dp0save" rd /s /q "%~dp0save" >nul 2>&1
if exist "%~dp0tmp" rd /s /q "%~dp0tmp" >nul 2>&1
if exist "%~dp0log.txt" del /q "%~dp0log.txt" >nul 2>&1
if exist "%~dp0log-err.txt" del /q "%~dp0log-err.txt" >nul 2>&1
echo   Done.

REM ---- 4. Self-delete the whole folder (delayed, after this bat exits) ----
echo [4/4] Deleting bot folder...
echo.
echo ==============================================
echo   Uninstall complete. The bot folder will
echo   delete itself in a moment.
echo.
echo   Note: This bot is a green app - it writes NO
echo   registry entries, so nothing to clean there.
echo.
echo   Browser data: if you used "Scan QR login", your
echo   Bilibili cookie is stored in the browser for
echo   localhost:3000. To remove it: open the page,
echo   press F12 - Application - Local Storage -
echo   clear the localhost:3000 entries.
echo ==============================================
timeout /t 2 /nobreak >nul
REM Self-delete via PowerShell: wait 3s for this bat to exit, then Remove-Item
REM with retry (in case a file is still locked, retry once after 2s).
REM [v3.9] Same treatment for the self-delete step: never splice %~dp0 into a command
REM line, use $env:BOTDIR instead. The old form cd '%~dp0..' pushed a possibly-CJK path
REM through powershell -Command, where a cp936/UTF-8 round trip can yield a non-existent
REM path -> self-delete fails silently and the folder is still there afterwards.
start "" powershell -NoProfile -Command "Start-Sleep 3; $d = $env:BOTDIR.TrimEnd('\'); Set-Location -LiteralPath (Split-Path -Parent $d); Remove-Item -LiteralPath $d -Recurse -Force -ErrorAction SilentlyContinue; Start-Sleep 2; Remove-Item -LiteralPath $d -Recurse -Force -ErrorAction SilentlyContinue"
exit /b 0
