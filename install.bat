@echo off
rem Windows version of install.sh: install taskmgr as global commands (taskmgr, tm). Each is a small
rem .cmd that runs this folder's script with node, put in npm's global folder, which is on PATH
rem wherever node is.
setlocal
cd /d "%~dp0"

where node >nul 2>&1 || (echo Node.js is required: https://nodejs.org/ 1>&2 & exit /b 1)
if not exist node_modules (echo node_modules\ not found - run setup.bat first 1>&2 & exit /b 1)

set "BIN="
for /f "usebackq delims=" %%i in (`npm config get prefix`) do set "BIN=%%i"
if not defined BIN (echo Cannot find npm's global folder 1>&2 & exit /b 1)

echo Installing taskmgr globally into %BIN%...
call :shim taskmgr cli.js || exit /b 1
call :shim tm cli.js || exit /b 1

rem npm's global folder is not always on PATH (nvm for Windows from scoop: PATH has a folder of
rem shims for the node in use, which cannot be written to). The commands then go into the first
rem folder of PATH under your user folder that can be written to (scoop's shims, for one).
where tm.cmd >nul 2>&1 && goto :installed
set "NPMBIN=%BIN%"
set "FOUND="
for %%d in ("%PATH:;=" "%") do call :try "%%~d"
if not defined FOUND goto :notfound
del "%NPMBIN%\taskmgr.cmd" "%NPMBIN%\tm.cmd" >nul 2>&1
echo %NPMBIN% is not on PATH: installed into %FOUND% instead
goto :installed

:notfound
echo The commands are in %NPMBIN%, which is not on PATH: add that folder to PATH to use them. 1>&2
goto :startup

:installed
echo Done. Commands available: taskmgr, tm

:startup

rem Start with Windows or not: start_with_windows_os.bat asks (up / down arrow keys). Whatever comes
rem of it, the commands above are installed.
echo.
echo Start taskmgr (the web UI) with Windows?
call "%~dp0start_with_windows_os.bat" || echo Not changed. Run start_with_windows_os.bat later to choose again.
exit /b 0

rem A folder of PATH: the commands are written there if it is under the user folder and none was
rem found yet; FOUND is then that folder.
:try
if defined FOUND exit /b 0
set "BIN=%~1"
if not defined BIN exit /b 0
if "%BIN:~-1%"=="\" set "BIN=%BIN:~0,-1%"
call set "REST=%%BIN:%USERPROFILE%\=%%"
if "%REST%"=="%BIN%" exit /b 0
if /i "%BIN%"=="%NPMBIN%" exit /b 0
call :shim taskmgr cli.js >nul 2>&1 || exit /b 0
call :shim tm cli.js >nul 2>&1 || exit /b 0
set "FOUND=%BIN%"
exit /b 0

:shim
(
  echo @echo off
  echo rem taskmgr command, written by %~dp0install.bat
  echo node "%~dp0%2" %%*
) > "%BIN%\%1.cmd" || exit /b 1
echo   %1
exit /b 0
