@echo off
cd /d "%~dp0"
for %%f in ("Steam*.exe") do (
  start "" "%%~ff"
  exit /b 0
)
echo Steam exe not found.
pause
