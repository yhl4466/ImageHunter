@echo off
chcp 65001 >nul
setlocal EnableExtensions EnableDelayedExpansion
cd /d "%~dp0"
title ImageHunter Launcher

set "APP_PORT=8787"
if defined PORT set "APP_PORT=%PORT%"
set "APP_URL=http://127.0.0.1:%APP_PORT%"

rem ---- 找到 Node(优先 PATH,其次 DSH 自带运行时,最后常见安装路径) ----
set "NODE="
where node >nul 2>nul && set "NODE=node"
if not defined NODE if exist "%USERPROFILE%\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe" set "NODE=%USERPROFILE%\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe"
if not defined NODE if exist "%ProgramFiles%\nodejs\node.exe" set "NODE=%ProgramFiles%\nodejs\node.exe"
if not defined NODE (
  echo [错误] 未找到 Node.js。请安装 Node.js 22.5 或更高版本:https://nodejs.org/
  pause
  exit /b 1
)

for /f "delims=" %%v in ('"%NODE%" -v 2^>nul') do set "NODE_VER=%%v"
for /f "tokens=1 delims=." %%v in ("!NODE_VER!") do set "NODE_MAJOR=%%v"
set "NODE_MAJOR=!NODE_MAJOR:v=!"
set "APP_VER="
for /f "usebackq tokens=2 delims=:" %%v in (`findstr /C:"version" package.json`) do if not defined APP_VER set "APP_VER=%%v"
if defined APP_VER set "APP_VER=%APP_VER: =%"
if defined APP_VER set "APP_VER=%APP_VER:"=%"
if defined APP_VER set "APP_VER=%APP_VER:,=%"
if not defined APP_VER set "APP_VER=dev"
if not defined NODE_MAJOR set "NODE_MAJOR=0"

echo ==========================================
echo   ImageHunter v!APP_VER!
echo   Node !NODE_VER!   端口 !APP_PORT!
echo ==========================================
echo.
if !NODE_MAJOR! LSS 22 (
  echo [错误] Node 版本过低,需要 22.5 以上。当前:!NODE_VER!
  pause
  exit /b 1
)

if not exist "data" mkdir "data"

rem ---- 端口占用检查 ----
set "PID="
for /f "tokens=5" %%p in ('netstat -ano ^| findstr /R /C:":%APP_PORT% .*LISTENING" 2^>nul') do set "PID=%%p"
if defined PID (
  echo [提示] 端口 %APP_PORT% 已被进程 !PID! 占用,可能上次的 ImageHunter 没关。
  set /p "KILL=结束该进程并重启? [y/N] "
  if /i "!KILL!"=="y" (
    taskkill /PID !PID! /T /F >nul 2>nul
    timeout /t 1 >nul 2>nul
  ) else (
    echo 直接打开已在运行的服务:!APP_URL!
    start "" "!APP_URL!"
    exit /b 0
  )
)

rem ---- 延迟 2 秒再开浏览器,避免页面先于服务加载 ----
if not defined IH_NO_BROWSER start "" /b cmd /c "timeout /t 2 >nul 2>nul & explorer !APP_URL!"

echo 正在启动服务,按 Ctrl+C 可停止。
echo.
"%NODE%" "%~dp0server.mjs"
set "CODE=%ERRORLEVEL%"
echo.
if not "%CODE%"=="0" (
  echo [错误] 服务异常退出,代码 %CODE%。
  echo 常见原因:端口被占用、数据库文件被其他进程锁住、缺少依赖。
) else (
  echo 服务已停止。
)
if not defined IH_NO_PAUSE pause
exit /b %CODE%
