@echo off
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0tools\khoi-dong-lai.ps1"
if errorlevel 1 (
    pause
    exit /b 1
)
exit /b 0
