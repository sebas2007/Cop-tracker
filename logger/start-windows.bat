@echo off
rem LI Heat logger for Windows. Double-click to start. Close this window to stop.
rem Start automatically at login: Win+R, type  shell:startup , put a shortcut to this file there.
title LI Heat logger
cd /d "%~dp0"
set PYTHONUTF8=1
set PY=python
where py >nul 2>nul && set PY=py -3
:loop
%PY% run.py
echo.
echo Logger stopped. Restarting in 30 seconds... (close this window to stop it for good)
timeout /t 30 /nobreak >nul
goto loop
