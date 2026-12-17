@echo off
setlocal
set "PY=D:\Programs\miniforge3\python.exe"
if not exist "%PY%" set "PY=python"
"%PY%" -B "%~dp0tools\archive\el600_archive.py" %*
if errorlevel 1 pause
