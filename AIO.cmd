@echo off
rem Double-click to open the AIO console. Keep this window while you use the page.
cd /d "%~dp0"
node src\main.ts dashboard
if errorlevel 1 if "%~1"=="--background" (
    powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0tools\bat-het.ps1" -DashboardError
    exit /b 1
)
if errorlevel 1 pause
