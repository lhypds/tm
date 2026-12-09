@echo off
rem Windows version of uninstall.sh: undo what start_with_windows_os.bat, start.bat and install.bat
rem put outside this folder: the start at login, the pm2 apps (web UI and taskmgrd) and the commands
rem in npm's global folder (only those that run this folder's scripts). Nothing in this folder is
rem touched: .env, taskmgr.json, data\, logs\ and the tasks stay.
setlocal
cd /d "%~dp0"

echo Uninstalling taskmgr...

rem 1. The start at login (start_with_windows_os.bat)
call "%~dp0start_with_windows_os.bat" --remove

rem 2. The pm2 apps (start.bat): stopped and dropped from pm2's list
set "PM2_NAME=taskmgr"
if exist .env for /f "usebackq tokens=1,* delims==" %%a in (".env") do (
  if "%%a"=="PM2_NAME" set "PM2_NAME=%%b"
)
where pm2 >nul 2>&1
if errorlevel 1 (
  echo pm2 not found: no web UI or taskmgrd to remove
) else (
  for %%n in ("%PM2_NAME%" taskmgrd) do (
    call pm2 describe %%n >nul 2>&1 && (call pm2 delete %%n >nul & echo Removed %%~n from pm2) || echo %%~n was not running under pm2
  )
)

rem 3. The global commands (install.bat)
set "BIN="
for /f "usebackq delims=" %%i in (`npm config get prefix`) do set "BIN=%%i"
if not defined BIN (echo Cannot find npm's global folder 1>&2 & exit /b 1)

rem They are beside node instead when npm's global folder is not on PATH (see install.bat).
set "NODEDIR=%BIN%\"
for /f "usebackq delims=" %%i in (`where node 2^>nul`) do set "NODEDIR=%%~dpi" & goto :commands
:commands

rem taskmgr-web and taskmgrd are no longer installed; still removed here for older installs.
for %%d in ("%BIN%" "%NODEDIR:~0,-1%") do for %%n in (taskmgr tm taskmgr-web taskmgrd) do (
  if exist "%%~d\%%n.cmd" (
    findstr /c:"%~dp0install.bat" "%%~d\%%n.cmd" >nul 2>&1 && (del "%%~d\%%n.cmd" & echo Removed the command %%n)
  )
)

echo Done.
echo Left as they are: this folder (.env, taskmgr.json, data\, logs\, your tasks), pm2 and pnpm,
echo and tasks/ in the global gitignore (globally_ignore_tasks.bat). Delete the folder to finish.
