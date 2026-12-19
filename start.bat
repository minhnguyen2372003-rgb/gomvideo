@echo off
chcp 65001 >nul
title GomVideo
cd /d "%~dp0"

powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\setup.ps1"
if errorlevel 1 (
  echo.
  echo Cai dat that bai, xem loi o tren. Kiem tra ket noi mang roi chay lai start.bat.
  pause
  exit /b 1
)

"%~dp0bin\deno.exe" run --allow-all --no-prompt "%~dp0server.ts" %*
pause
