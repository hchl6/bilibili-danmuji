@echo off
chcp 65001 >nul
cd /d "%~dp0"
title Danmuji - Chinese Path Self-Check

echo ============================================
echo   Danmuji - Chinese Path / Encoding Self-Check
echo ============================================
echo.
echo Running checks, please wait (about 10 seconds)...
echo.

set "NODE_EXE=runtime\node\node.exe"
if exist "%NODE_EXE%" (
  "%NODE_EXE%" tools\cn-check.js
) else (
  echo [WARN] bundled node not found, trying system node...
  node tools\cn-check.js
)

echo.
echo ============================================
echo   Report saved as the txt file in this folder
echo   Please send it to the author.
echo ============================================
echo.
pause
