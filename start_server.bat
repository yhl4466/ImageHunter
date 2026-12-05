@echo off
chcp 65001 >nul
setlocal EnableExtensions EnableDelayedExpansion
cd /d "%~dp0"
title ImageHunter

set "APP_PORT=8787"
if defined PORT set "APP_PORT=%PORT%"
set "APP_URL=http://127.0.0.1:%APP_PORT%"

rem ---- 浏览器默认无头;只有显式 IH_VISIBLE=1 才显示窗口 ----
if not defined IH_VISIBLE set "IH_VISIBLE=0"
if not defined IH_BROWSER_MAX_PAGES set "IH_BROWSER_MAX_PAGES=2"

rem ---- 找 Node ----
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
for /f "usebackq delims=" %%v in (`powershell.exe -NoProfile -Command "(Get-Content -LiteralPath 'package.json' -Raw -Encoding UTF8 | ConvertFrom-Json).version"`) do set "APP_VER=%%v"
if not defined APP_VER set "APP_VER=dev"
if not defined NODE_MAJOR set "NODE_MAJOR=0"

echo ==========================================
echo   ImageHunter v!APP_VER!
echo   Node !NODE_VER!   端口 !APP_PORT!
echo   浏览器模式:无头(需要窗口时设置 IH_VISIBLE=1)
echo ==========================================
echo.
if !NODE_MAJOR! LSS 22 (
  echo [错误] Node 版本过低,需要 22.5 以上。当前:!NODE_VER!
  pause
  exit /b 1
)

if not exist "data" mkdir "data"

rem ---- 端口占用:只识别 ImageHunter;绝不结束未知进程 ----
set "PID="
for /f "tokens=5" %%p in ('netstat -ano ^| findstr /R /C:":%APP_PORT% .*LISTENING" 2^>nul') do set "PID=%%p"
if defined PID (
  set "EXISTING_VER="
  for /f "usebackq delims=" %%v in (`powershell.exe -NoProfile -Command "try{(Invoke-RestMethod -Uri 'http://127.0.0.1:%APP_PORT%/api/system/health' -TimeoutSec 2).version}catch{}"`) do set "EXISTING_VER=%%v"
  if defined EXISTING_VER (
    echo [提示] 检测到 ImageHunter v!EXISTING_VER! 已在端口 %APP_PORT% 运行。
    start "" "%APP_URL%"
    exit /b 0
  )
  echo [错误] 端口 %APP_PORT% 被 PID !PID! 占用,但不是可识别的 ImageHunter 服务。
  echo 请关闭占用该端口的程序,或先设置 PORT 环境变量使用其他端口。
  echo 示例:set PORT=8788 ^&^& start_server.bat
  pause
  exit /b 1
)

rem ---- 延迟 2 秒再打开浏览器,避免先于服务加载 ----
if not defined IH_NO_BROWSER (
  start "" /b powershell.exe -NoProfile -WindowStyle Hidden -Command "Start-Sleep -Seconds 2; Start-Process '%APP_URL%'"
)

echo 正在启动服务,按 Ctrl+C 停止。停止时会关闭 ImageHunter 自己启动的浏览器。
echo.
"%NODE%" "%~dp0server.mjs"
set "CODE=%ERRORLEVEL%"
echo.
if not "!CODE!"=="0" (
  echo [错误] 服务异常退出,代码 !CODE!。
  echo 常见原因:端口被占用、数据库文件被占用、依赖缺失或 Node 版本过低。
  echo 可查看上方日志;如需重新启动,请先关闭本窗口。
) else (
  echo 服务已停止,已尝试清理临时浏览器实例。
)
if not defined IH_NO_PAUSE pause
exit /b !CODE!
