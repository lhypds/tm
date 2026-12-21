@echo off
rem Windows version of setup.sh: create .env and data\users.json from the examples and an empty taskmgr.json,
rem install pnpm, the dependencies and pm2, and build the web UI.
setlocal
cd /d "%~dp0"

if not exist .env (
  copy .env.example .env >nul
  echo Copied .env.example to .env
)
if not exist taskmgr.json (
  > taskmgr.json echo {}
  echo Created an empty taskmgr.json
)
if not exist data\users.json (
  copy data\users.example.json data\users.json >nul
  echo Copied data\users.example.json to data\users.json
)

where node >nul 2>&1 || (echo Node.js is required: https://nodejs.org/ 1>&2 & exit /b 1)

rem A pnpm shim can be on PATH without a working pnpm behind it (corepack/nvm after switching Node.js
rem versions), so check that it really runs instead of only looking for the command.
call :pnpm_ok
if errorlevel 1 (
  echo Installing pnpm...
  set COREPACK_ENABLE_DOWNLOAD_PROMPT=0
  call corepack enable pnpm >nul 2>&1
  call corepack prepare pnpm@stable --activate
  call :pnpm_ok
  if errorlevel 1 call npm install -g pnpm
  call :pnpm_ok
  if errorlevel 1 (
    echo Could not install pnpm automatically. Install it manually: https://pnpm.io/installation 1>&2
    exit /b 1
  )
)

echo Installing dependencies...
rem node_modules installed from WSL has the Linux builds of native packages: let pnpm replace them
rem without asking.
call pnpm install --config.confirmModulesPurge=false || exit /b 1

where pm2 >nul 2>&1
if errorlevel 1 (
  echo Installing pm2...
  call npm install -g pm2 || exit /b 1
)

echo Building the web UI...
call pnpm run build || exit /b 1

echo Done. Edit taskmgr.json, data\users.json and .env, then run start.bat.
exit /b 0

:pnpm_ok
pnpm --version 2>nul | findstr /r /c:"^[0-9]" >nul
exit /b %errorlevel%
