@echo off
cd /d "%~dp0"
where py >nul 2>nul
if not errorlevel 1 (
  py -3 server_manager.py
  goto done
)
where python >nul 2>nul
if not errorlevel 1 (
  python server_manager.py
  goto done
)
echo Install Python 3.10 or later for Windows with Tcl/Tk from python.org.
:done
pause
