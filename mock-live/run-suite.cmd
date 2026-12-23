@echo off
rem One-click local AI-mock test suite (no packing, no manual kernel sync).
rem Examples:
rem   run-suite.cmd                 -> host chain with review off + on
rem   run-suite.cmd --review=on     -> default review ON only
rem   run-suite.cmd --desktop       -> also run desktop full-chain Electron suite
setlocal
cd /d "%~dp0"
"C:\Program Files\nodejs\node.exe" run-suite.mjs %*
exit /b %ERRORLEVEL%
