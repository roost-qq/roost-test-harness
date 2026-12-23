@echo off
setlocal
set "EXE=C:\Users\q9079\WorkBuddy AI\workbody.work\Roost-Desktop\upstream\deepseek-harness\apps\desktop\.desktop-build\targets\win-x64\unsigned-artifacts\win-unpacked\Roost Desktop.exe"
set "DEEPSEEK_BASE_URL=http://127.0.0.1:18080/@roost-mock-live/mock/v1"
set "DEEPSEEK_API_KEY=local-test-key"
set "ROOST_MOCK_API_KEY=local-test-key"
set "ROOST_DESKTOP_MANAGED=1"
start "Roost Desktop (Mock AI)" "%EXE%"
echo Launched Roost Desktop with local mock API.
