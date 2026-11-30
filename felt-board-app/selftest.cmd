@echo off
set ELECTRON_RUN_AS_NODE=
cd /d "%~dp0"
"%~dp0node_modules\electron\dist\electron.exe" --no-sandbox --disable-gpu-sandbox "%~dp0." --selftest > "%~dp0selftest.out" 2>&1
echo EXITCODE=%ERRORLEVEL% >> "%~dp0selftest.out"
