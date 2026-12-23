@echo off
setlocal
for /f "tokens=5" %%P in ('netstat -ano ^| findstr "127.0.0.1:18090" ^| findstr LISTENING') do (
  taskkill /PID %%P /F >nul 2>&1
)
echo roost-mock-live stopped.
