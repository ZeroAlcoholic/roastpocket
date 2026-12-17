@echo off
rem Start the EL600 Modbus TCP gateway (COM3 -> 127.0.0.1:5020), then Artisan.
rem Artisan keeps its Rolltech EL / MODBUS TCP settings between runs.
start "EL600 gateway" /min python -u "%~dp0tools\gateway\el600_gateway.py" --com COM3 --port 5020
timeout /t 3 /nobreak >nul
start "" "C:\Program Files\Artisan\artisan.exe"
