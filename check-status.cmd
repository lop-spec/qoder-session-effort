@echo off
chcp 65001 >/dev/null
cd /d "%~dp0"
set "PYCMD="
where py >/dev/null 2>/dev/null && set "PYCMD=py -3"
if not defined PYCMD (
  for /f "delims=" %%i in ('where python 2^>/dev/null ^| findstr /v /i "WindowsApps"') do if not defined PYCMD set "PYCMD=%%i"
)
if not defined PYCMD if exist "D:\video10x-local\py311\tools\python.exe" set "PYCMD=D:\video10x-local\py311\tools\python.exe"
if not defined PYCMD set "PYCMD=python"
%PYCMD% -I manage-patch.py status %*
echo.
pause
