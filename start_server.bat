@echo off
setlocal
set "NODE="
where node >nul 2>nul && set "NODE=node"
if not defined NODE if exist "%USERPROFILE%\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe" set "NODE=%USERPROFILE%\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe"
if not defined NODE (echo 未找到 node,请安装 Node.js 18+ & pause & exit /b 1)
start "" http://127.0.0.1:8787
"%NODE%" "%~dp0server.mjs"
