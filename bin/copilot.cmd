@echo off
rem T3 Code enables its Copilot integration only for a launcher named copilot.
setlocal DisableDelayedExpansion
set "NODE=%COPILOT_FUSION_NODE%"
if defined NODE goto check_node
if defined ProgramW6432 if exist "%ProgramW6432%\nodejs\node.exe" set "NODE=%ProgramW6432%\nodejs\node.exe"
if not defined NODE if defined ProgramFiles set "NODE=%ProgramFiles%\nodejs\node.exe"

:check_node
if not "%NODE:~1,2%"==":\" goto node_missing
if /i not "%NODE:~-4%"==".exe" goto node_missing
if not exist "%NODE%" goto node_missing
"%NODE%" "%~dp0..\agent.mjs" %*
exit /b %errorlevel%

:node_missing
>&2 echo copilot-fusion-acp: Node.js not found; set COPILOT_FUSION_NODE to the absolute path of node.exe.
exit /b 127
