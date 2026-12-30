@echo off
chcp 65001 >/dev/null
cd /d "%~dp0"
python -I manage-patch.py revert
echo.
pause
