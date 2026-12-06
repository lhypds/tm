@echo off
rem Windows version of start_with_os.sh: start the web UI (and taskmgrd, see start.bat) when Windows
rem starts, with a small .cmd in the user's Startup folder that runs start.bat at login (in a
rem minimized window that closes when it is done). Install again after moving this folder.
rem   start_with_windows_os.bat             choose install or uninstall with the up and down arrow keys
rem   start_with_windows_os.bat --install   register, without asking
rem   start_with_windows_os.bat --remove    take it away again, without asking (uninstall.bat does this)
setlocal
cd /d "%~dp0"

set "STARTUP=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup"
set "LINK=%STARTUP%\taskmgr-start.cmd"

if /i "%~1"=="--install" goto :install
if /i "%~1"=="--remove" goto :remove
if not "%~1"=="" (echo Usage: %~nx0 [--install ^| --remove] 1>&2 & exit /b 1)

rem Ask "install" or "uninstall" (cmd cannot read arrow keys, PowerShell does): up / down (or k / j)
rem move, enter chooses, q or esc cancels. Starts on the one that changes something. The exit code
rem is 10 install, 11 uninstall; anything else (cancel, or no console to read keys from) changes nothing.
set "SEL=0"
if exist "%LINK%" findstr /c:"%~dp0start_with_windows_os.bat" "%LINK%" >nul 2>&1 && set "SEL=1"
if "%SEL%"=="1" (echo taskmgr starts with Windows now.) else (echo taskmgr does not start with Windows now.)
echo Up / down to move, enter to choose, q to cancel:
set "PS=$ErrorActionPreference='Stop'; $s=[int]$env:SEL; $o='Install: start taskmgr with Windows','Uninstall: do not start taskmgr with Windows';"
set "PS=%PS% while($true){ for($i=0;$i -lt 2;$i++){ if($i -eq $s){Write-Host ('> '+$o[$i]) -ForegroundColor Cyan}else{Write-Host ('  '+$o[$i])} };"
set "PS=%PS% $k=[Console]::ReadKey($true).Key;"
set "PS=%PS% if($k -eq 'UpArrow' -or $k -eq 'K'){$s=0}elseif($k -eq 'DownArrow' -or $k -eq 'J'){$s=1}"
set "PS=%PS% elseif($k -eq 'Enter'){exit (10+$s)}elseif($k -eq 'Escape' -or $k -eq 'Q'){exit 12};"
set "PS=%PS% [Console]::SetCursorPosition(0,[Console]::CursorTop-2) }"
powershell -NoProfile -Command "%PS%"
if errorlevel 12 (echo Cancelled, nothing changed. & exit /b 0)
if errorlevel 11 goto :remove
if not errorlevel 10 (echo Cancelled, nothing changed. & exit /b 0)

:install
if not exist node_modules (echo node_modules\ not found - run setup.bat first 1>&2 & exit /b 1)
if not exist dist\index.html (echo dist\ not found - run setup.bat first 1>&2 & exit /b 1)
where pm2 >nul 2>&1 || (echo pm2 not found - run setup.bat first 1>&2 & exit /b 1)
if not exist "%STARTUP%" (echo Startup folder not found: %STARTUP% 1>&2 & exit /b 1)

> "%LINK%" echo @echo off
>> "%LINK%" echo rem taskmgr autostart, written by %~dp0start_with_windows_os.bat
>> "%LINK%" echo cd /d "%~dp0"
>> "%LINK%" echo start "taskmgr" /min cmd /c start.bat
if not exist "%LINK%" (echo Cannot write %LINK% 1>&2 & exit /b 1)

echo Wrote %LINK%
echo taskmgr starts at your next login (nothing was started now: start.bat does that).
exit /b 0

:remove
rem Only the one that starts this folder's start.bat (another copy of taskmgr keeps its own).
if not exist "%LINK%" (echo taskmgr was not set to start with Windows & goto :eof)
findstr /c:"%~dp0start_with_windows_os.bat" "%LINK%" >nul 2>&1
if errorlevel 1 (echo %LINK% starts another folder's taskmgr: left alone & goto :eof)
del "%LINK%"
echo Removed %LINK%
exit /b 0
