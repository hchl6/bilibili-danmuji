@echo off
chcp 936 >nul
cd /d "%~dp0"
title Clear All Logs

echo ============================================
echo   Bilibili Danmaku Bot - Clear All Logs
echo ============================================
echo.

rem --- root logs ---
if exist "%~dp0diagnose.log"      del /f /q "%~dp0diagnose.log"
if exist "%~dp0events.log"        del /f /q "%~dp0events.log"
if exist "%~dp0log.txt"           del /f /q "%~dp0log.txt"
if exist "%~dp0log-err.txt"       del /f /q "%~dp0log-err.txt"
if exist "%~dp0log-launcher.txt"  del /f /q "%~dp0log-launcher.txt"

rem --- save dir logs (config.json / port.txt are KEPT) ---
if exist "%~dp0save\diagnose.log"     del /f /q "%~dp0save\diagnose.log"
if exist "%~dp0save\events.log"       del /f /q "%~dp0save\events.log"
if exist "%~dp0save\overlay.log"      del /f /q "%~dp0save\overlay.log"
if exist "%~dp0save\diagnose.old.log" del /f /q "%~dp0save\diagnose.old.log"
if exist "%~dp0save\events.old.log"   del /f /q "%~dp0save\events.old.log"

echo.
echo Done! All log files cleared.
echo config.json and port.txt are kept.
echo.
echo If some files could not be deleted,
echo stop the bot first, then run this again.
echo.
pause
