@echo off
setlocal
set "NODE=C:\Program Files\nodejs\node.exe"
set "DIR=%~dp0"
start "roost-mock-live" /MIN "%NODE%" "%DIR%server.mjs"
echo Starting roost-mock-live ...
timeout /t 2 /nobreak >nul
start "" "http://127.0.0.1:18090/"
