@echo off
cd /d "%~dp0"
REM Launch the transparent overlay through the VBS wrapper (hidden window, reliable args)
wscript //nologo "%~dp0start-overlay.vbs"
exit
