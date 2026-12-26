@echo off
rem flight-agent 启动器：进入项目目录、找 node、写日志、挂了自动重启 (autorestart)
setlocal
cd /d "%~dp0.."

set "NODE=%LOCALAPPDATA%\pi-node\current\node.exe"
if not exist "%NODE%" set "NODE=node"

if not exist "data" mkdir "data"

:loop
echo [%date% %time%] starting flight-agent >> "data\bot.out.log"
"%NODE%" src\index.js >> "data\bot.out.log" 2>> "data\bot.err.log"
echo [%date% %time%] process exited (code %ERRORLEVEL%), restart in 15s >> "data\bot.out.log"
timeout /t 15 /nobreak >nul
goto loop
