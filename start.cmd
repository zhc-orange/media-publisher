@echo off
rem One-click launcher (compatibility mode).
rem Why this exists:
rem   1) ELECTRON_RUN_AS_NODE makes Electron behave like plain Node -> startup error
rem   2) On some machines Chromium cannot grant its child processes access to the
rem      cache dir (0x5 access denied) -> the app exits silently
rem   3) The app data dir must be writable and ASCII-only
rem So: clear the env var, put data under .\data, and disable the Chromium sandbox.
setlocal
cd /d "%~dp0"

set "ELECTRON_RUN_AS_NODE="
set "MP_DATA_DIR=%~dp0data"
set "MP_NO_SANDBOX=1"

if not exist "%~dp0data" mkdir "%~dp0data"

if not exist "%~dp0node_modules\electron\dist\electron.exe" (
  echo [ERROR] Electron not found. Run "npm install" in this folder first.
  pause
  exit /b 1
)

"%~dp0node_modules\electron\dist\electron.exe" . --no-sandbox --user-data-dir="%~dp0data"

if errorlevel 1 (
  echo.
  echo [HINT] The app exited with an error. Copy the messages above when reporting.
  pause
)
endlocal
