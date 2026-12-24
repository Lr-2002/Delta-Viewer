@echo off
setlocal
where py.exe >nul 2>nul
if errorlevel 1 (
    python -X utf8 "%~dp0launch_recovery.py"
) else (
    py -3 -X utf8 "%~dp0launch_recovery.py"
)
set "recovery_status=%errorlevel%"
if not "%recovery_status%"=="0" pause
exit /b %recovery_status%
