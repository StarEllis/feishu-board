@echo off
chcp 65001 >nul
cd /d "%~dp0"
rem 让 Node 的 fetch 走系统里设置的 HTTP(S)_PROXY（查行情用；飞书本身直连）
set NODE_USE_ENV_PROXY=1
node server.mjs
pause
