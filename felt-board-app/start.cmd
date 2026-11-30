@echo off
setlocal
set "ELECTRON_RUN_AS_NODE="
cd /d "%~dp0"

rem Node owns a per-launch media broker. VBS hides its console window.
rem launch.cjs always preserves the required --no-sandbox Electron switch.
if not defined FELT_NODE_EXE (
  for /f "delims=" %%N in ('where node.exe 2^>nul') do if not defined FELT_NODE_EXE set "FELT_NODE_EXE=%%N"
)
"%SystemRoot%\System32\wscript.exe" //nologo "%~dp0start.vbs"
endlocal
