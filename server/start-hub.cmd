@echo off
chcp 65001 >nul
cd /d "%~dp0"
title Coolink Hub - 服务模式服务端
echo.
echo   Coolink Hub  ^|  docs/PROTOCOL-SERVICE.md v1
echo   ------------------------------------------------
echo.
node hub.mjs %*
if errorlevel 1 (
  echo.
  echo   启动失败。请确认已安装 Node.js 22 或更高版本，并查看上方日志。
)
echo.
pause
