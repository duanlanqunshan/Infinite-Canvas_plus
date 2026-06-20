@echo off
cd /d "%~dp0"

set "PYEXE=%~dp0python\python.exe"
if not exist "%PYEXE%" set "PYEXE=python"

"%PYEXE%" -c "import requests, fastapi, httpx, PIL, uvicorn" >nul 2>&1
if errorlevel 1 goto :install_deps

goto :start_server

:install_deps
echo Dependencies missing. Installing automatically...
echo.

"%PYEXE%" -m pip --version >nul 2>&1
if errorlevel 1 (
    echo [1/4] Installing pip...
    if not exist "%~dp0get-pip.py" (
        echo [ERROR] get-pip.py not found.
        echo Please run 安装依赖.bat or restore get-pip.py.
        pause
        exit /b 1
    )
    "%PYEXE%" "%~dp0get-pip.py" --quiet
    if errorlevel 1 (
        echo [ERROR] Failed to install pip.
        pause
        exit /b 1
    )
)

echo [2/4] Installing project dependencies from local packages...
"%PYEXE%" -m pip install --no-index --find-links=packages -r requirements.txt
if errorlevel 1 (
    echo [3/4] Offline install failed, trying online install...
    "%PYEXE%" -m pip install -r requirements.txt
    if errorlevel 1 (
        echo [ERROR] Dependency installation failed.
        pause
        exit /b 1
    )
)

echo [4/4] Installing Uvicorn WebSocket extras...
"%PYEXE%" -m pip install "uvicorn[standard]"

echo.
echo Dependencies installed.
echo.

:start_server

echo Starting ComfyUI-API-Modelscope...
echo Visit: http://127.0.0.1:3000/
echo Press Ctrl+C to stop.
echo.

start /b cmd /c "timeout /t 3 /nobreak >nul && start http://127.0.0.1:3000/"
"%PYEXE%" main.py

echo.
echo Server stopped.
pause
