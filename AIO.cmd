@echo off
rem Double-click to open the AIO console. Keep this window while you use the page.
cd /d "%~dp0"
node src\main.ts dashboard
if errorlevel 1 pause
