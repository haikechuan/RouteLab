@echo off
setlocal
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
 echo RouteLab requires Node.js 24 or newer. Install Node.js 24+ and reopen this window.
 pause
 exit /b 1
)
node -e "process.exit(Number(process.versions.node.split('.')[0])>=24?0:1)"
if errorlevel 1 (
 echo Unsupported Node.js. Check where node and node --version. Select Node.js 24+ and retry.
 pause
 exit /b 1
)
node local-server.cjs --open
if errorlevel 1 pause
