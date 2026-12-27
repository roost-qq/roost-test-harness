@echo off
rem One-click local AI-mock test suite (no packing, no manual kernel sync).
rem Examples:
rem   run-suite.cmd                 -> 0.4 native managed host chain (injected dsh-roost)
rem   run-suite.cmd --builtin       -> use 0.4 bundled kernel
rem   run-suite.cmd --desktop --matrix --ux --audit -> full layered suite
setlocal
cd /d "%~dp0"
"C:\Program Files\nodejs\node.exe" run-suite.mjs %*
exit /b %ERRORLEVEL%
