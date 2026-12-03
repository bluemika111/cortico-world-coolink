@echo off
chcp 65001 >nul
cd /d "%~dp0"
title Coolink Hub
echo.
echo   Coolink Hub v1 - docs/PROTOCOL-SERVICE.md
echo   ------------------------------------------------
echo.
node hub.mjs %*
if errorlevel 1 (
  echo.
  echo   Failed to start. Need Node.js 22 or newer. See log above.
)
echo.
pause
