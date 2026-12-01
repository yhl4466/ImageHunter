@echo off
setlocal
cd /d %~dp0searxng
if not exist .venv (echo 创建虚拟环境... & python -m venv .venv)
if not exist .venv\Lib\site-packages\flask (echo 安装依赖(首次较慢)... & .venv\Scripts\python.exe -m pip install -q -r requirements.txt --proxy http://127.0.0.1:10901)
set "SEARXNG_SETTINGS_PATH=%~dp0searxng\settings.yml"
echo SearXNG 启动中: http://127.0.0.1:8888
.venv\Scripts\python.exe -m searx.webapp
