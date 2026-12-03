@echo off
cd /d "%~dp0"
node open-panel.mjs
if errorlevel 1 pause
