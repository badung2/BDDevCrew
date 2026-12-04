@echo off
setlocal
set "BDDEVCREW_HOME=%USERPROFILE%\.BDDevCrew"
set "BDDEVCREW_9ROUTER_DASHBOARD_CONFIG=C:\Magi-System\Dashboard\dbconn_config.asp"
set "CREW_EXE=%~dp0node_modules\electron\dist\electron.exe"
if not exist "%CREW_EXE%" (
  echo Electron not found. Run npm ci in the BDDevCrew repository.
  pause
  exit /b 1
)
pushd "%~dp0" || exit /b 1
call npm.cmd run build
set "CREW_BUILD_EXIT=%errorlevel%"
popd
if not "%CREW_BUILD_EXIT%"=="0" (
  echo BDDevCrew build failed with exit code %CREW_BUILD_EXIT%. The running server was not stopped.
  pause
  exit /b %CREW_BUILD_EXIT%
)
set "CREW_PREV_CP="
for /f "tokens=2 delims=:" %%C in ('chcp') do for /f %%P in ("%%C") do set "CREW_PREV_CP=%%P"
chcp 65001 >nul
powershell.exe -NoLogo -NoProfile -File "%~dp0Daemon\stop-serv.ps1"
if errorlevel 1 (
  if defined CREW_PREV_CP chcp %CREW_PREV_CP% >nul
  pause
  exit /b 1
)
start "" /d "%~dp0." /b /wait "%CREW_EXE%" . --serv %*
set "CREW_EXIT=%errorlevel%"
if not "%CREW_EXIT%"=="0" (
  echo BDDevCrew launcher failed with exit code %CREW_EXIT%.
  pause
)
if defined CREW_PREV_CP chcp %CREW_PREV_CP% >nul
exit /b %CREW_EXIT%
