@echo off
setlocal
cd /d "%~dp0"
set "RL_NODE=node"
if exist "%~dp0runtime\node.exe" set "RL_NODE=%~dp0runtime\node.exe"
if "%RL_NODE%"=="node" where node >nul 2>nul
if "%RL_NODE%"=="node" if errorlevel 1 (
 echo RouteLab requires Node.js 24 or newer. Install Node.js 24+ and reopen this window.
 pause
 exit /b 1
)
"%RL_NODE%" -e "console.log('Node', process.version, 'ABI', process.versions.modules); process.exit(Number(process.versions.node.split('.')[0])>=24?0:1)"
if errorlevel 1 (
 echo Unsupported Node.js. Check where node and node --version. Select Node.js 24+ and retry.
 pause
 exit /b 1
)
"%RL_NODE%" local-server.cjs --open
if errorlevel 1 pause
