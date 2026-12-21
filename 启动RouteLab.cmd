@echo off
setlocal
cd /d "%~dp0"
node local-server.cjs --open
if errorlevel 1 pause
