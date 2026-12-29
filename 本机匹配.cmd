@echo off
setlocal
cd /d "%~dp0"
set "RL_NODE=node"
if exist "%~dp0runtime\node.exe" set "RL_NODE=%~dp0runtime\node.exe"
"%RL_NODE%" cli.cjs --desktop
if errorlevel 1 (
  pause
  exit /b 1
)
"%RL_NODE%" -e "const p=require('node:path');const f=p.resolve('\u672c\u673a\u8c03\u5ea6\u53f0.html');require('node:child_process').execFile('explorer.exe',[f],{windowsHide:true})"
