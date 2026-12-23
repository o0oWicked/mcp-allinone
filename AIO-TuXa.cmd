@echo off
rem Double-click to let ChatGPT and Gemini reach AIO. Keep this window open.
title AIO tu xa
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0tools\tu-xa.ps1" %*
pause
