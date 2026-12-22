@echo off
chcp 65001 >nul
title WorkBuddy 积分账本
cd /d "%~dp0"

echo.
echo   WorkBuddy 积分账本
echo   ------------------------------------
echo.

REM 1. 定位 Node.js：系统已装则用系统，否则自动获取便携版 LTS
set "NODE_EXE="
where node >nul 2>nul
if not errorlevel 1 set "NODE_EXE=node"
if not defined NODE_EXE if exist "%~dp0.node-runtime\node.exe" set "NODE_EXE=%~dp0.node-runtime\node.exe"

if not defined NODE_EXE (
  echo   [未找到 Node.js，首次运行需联网自动获取 LTS 版]
  echo.
  powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0get-node.ps1"
  if errorlevel 1 goto :NODE_FAIL
  set "NODE_EXE=%~dp0.node-runtime\node.exe"
)

REM 2. 检查 WorkBuddy 是否已登录（IPC 端点）
if not exist "%USERPROFILE%\.workbuddy\wbipc\endpoint.json" (
  echo   [未检测到 WorkBuddy 登录态]
  echo.
  echo   请先打开 WorkBuddy 客户端并登录自己的账号，
  echo   保持客户端在后台运行，然后重新双击本文件。
  echo.
  pause
  exit /b 1
)

REM 3. 首次运行：采集本人账本（没有账本文件时）
if not exist "ledger.json" (
  echo   首次运行，正在采集你的积分账本，请稍候...
  echo.
  "%NODE_EXE%" collect.js
  if errorlevel 1 goto :COLLECT_FAIL
  echo.
  echo   账本已建立，正在启动服务...
  echo.
)

REM 4. 检查 8799 端口是否被占用（避免重复启动）
netstat -ano | findstr ":8799 " | findstr LISTENING >nul 2>nul
if not errorlevel 1 (
  echo   服务已在运行，直接打开页面。
  start "" "http://127.0.0.1:8799/"
  timeout /t 3 >nul
  exit /b 0
)

REM 5. 启动实时服务（后台）并打开浏览器
start "积分账本服务" /min "%NODE_EXE%" server.js
timeout /t 3 >nul
start "" "http://127.0.0.1:8799/"

echo.
echo   已启动，浏览器正在打开页面。
echo   页面每 15 秒自动刷新余额与消耗。
echo.
echo   关闭方法：关掉那个最小化运行的"积分账本服务"窗口即可。
echo   下次使用：再次双击本文件（会跳过采集，直接用已有账本）。
echo.
timeout /t 8 >nul
exit /b 0

:COLLECT_FAIL
echo.
echo   [采集失败] 请确认 WorkBuddy 已登录、网络正常后重试。
echo.
pause
exit /b 1

:NODE_FAIL
echo.
echo   [Node.js 自动获取失败]
echo   请检查网络后重试；或手动安装 Node.js LTS：https://nodejs.org
echo.
pause
exit /b 1
