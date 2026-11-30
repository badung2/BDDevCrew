@echo off
setlocal
set "BDDEVCREW_HOME=%USERPROFILE%\.BDDevCrew"
set "CREW_EXE=%~dp0release\portable-current\BDDevCrew.exe"
if not exist "%CREW_EXE%" (
  echo BDDevCrew portable launcher not found.
  pause
  exit /b 1
)
start "" /d "%~dp0." "%CREW_EXE%" %*
exit /b %errorlevel%
