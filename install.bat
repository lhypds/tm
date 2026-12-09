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

rem npm's global folder is not always on PATH (nvm for Windows from scoop: PATH has another folder,
rem linked to the node in use). The commands then go beside the node that PATH finds instead.
where tm.cmd >nul 2>&1 && goto :installed
set "NODEDIR="
for /f "usebackq delims=" %%i in (`where node`) do if not defined NODEDIR set "NODEDIR=%%~dpi"
if not defined NODEDIR goto :notfound
set "NPMBIN=%BIN%"
set "BIN=%NODEDIR:~0,-1%"
echo %NPMBIN% is not on PATH: installing beside node, into %BIN%...
call :shim taskmgr cli.js || (set "BIN=%NPMBIN%" & goto :notfound)
call :shim tm cli.js || (set "BIN=%NPMBIN%" & goto :notfound)
del "%NPMBIN%\taskmgr.cmd" "%NPMBIN%\tm.cmd" >nul 2>&1
where tm.cmd >nul 2>&1 && goto :installed

:notfound
echo The commands are in %BIN%, which is not on PATH: add that folder to PATH to use them. 1>&2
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

:shim
(
  echo @echo off
  echo rem taskmgr command, written by %~dp0install.bat
  echo node "%~dp0%2" %%*
) > "%BIN%\%1.cmd" || exit /b 1
echo   %1
exit /b 0
