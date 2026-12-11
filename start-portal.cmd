@echo off
cd /d "%~dp0"
if not exist node_modules (
  echo Installing dependencies. This happens once and needs an internet connection.
  call npm install --omit=dev
)
call npm start
pause
