@echo off
setlocal
set "BDDEVCREW_HOME=%USERPROFILE%\.BDDevCrew"
if not exist "%BDDEVCREW_HOME%\AppData\Roaming" mkdir "%BDDEVCREW_HOME%\AppData\Roaming"
start "" /D "%~dp0." "%~dp0node_modules\electron\dist\electron.exe" "%~dp0bddevcrew-launch.cjs" %*
