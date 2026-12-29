@echo off
setlocal
cd /d "%~dp0" || exit /b 1
if not exist "RouteLab\runtime\node.exe" (
  echo Extract the entire RouteLab Windows ZIP first.
  pause
  exit /b 1
)
"RouteLab\runtime\node.exe" install.cjs
set "result=%errorlevel%"
pause
exit /b %result%
