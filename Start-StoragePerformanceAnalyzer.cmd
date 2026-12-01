@echo off
rem Azure Storage Performance Analyzer - double-click launcher.
rem Starts Start-StoragePerformanceAnalyzer.ps1 with the execution policy relaxed for this PowerShell process only
rem (nothing is changed permanently). Uses PowerShell 7 when installed, otherwise Windows PowerShell 5.1.
rem Any arguments are passed on, for example: Start-StoragePerformanceAnalyzer.cmd -Port 9000 -NoBrowser
setlocal
set "SCRIPT=%~dp0Start-StoragePerformanceAnalyzer.ps1"
where pwsh.exe >nul 2>nul
if %errorlevel%==0 (
  pwsh.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%SCRIPT%" %*
) else (
  powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%SCRIPT%" %*
)
set "RC=%errorlevel%"
if not "%RC%"=="0" (
  echo.
  echo The tool stopped with exit code %RC%.
  pause
)
exit /b %RC%
