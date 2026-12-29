@echo off
chcp 65001 >nul
cd /d "%~dp0"
title 흙수저 트레이더 자동매매
set "PY="
where py >nul 2>nul
if not errorlevel 1 py -3 -c "import sys;sys.exit(0 if sys.version_info>=(3,9) else 1)" >nul 2>nul
if not errorlevel 1 if not defined PY set "PY=py -3"
if defined PY goto havepy
where python >nul 2>nul
if errorlevel 1 goto nopy
python -c "import sys;sys.exit(0 if sys.version_info>=(3,9) else 1)" >nul 2>nul
if errorlevel 1 goto nopy
set "PY=python"
goto havepy

:nopy
echo.
echo  Python이 없어서 자동으로 설치를 시도해요. 잠시만 기다려 주세요...
where winget >nul 2>nul
if errorlevel 1 goto manual
winget install -e --id Python.Python.3.12 --accept-package-agreements --accept-source-agreements
echo.
echo  설치가 끝났으면 이 창을 닫고 같은 파일을 한 번 더 실행해 주세요.
pause
exit /b

:manual
echo.
echo  자동 설치를 할 수 없어요. 열리는 사이트에서 Python을 받아 설치해 주세요.
echo  설치 첫 화면에서 "Add python.exe to PATH"를 꼭 체크하세요.
start https://www.python.org/downloads/
pause
exit /b

:havepy
%PY% -c "import requests, jwt" >nul 2>nul
if not errorlevel 1 goto run
echo.
echo  처음 한 번만 필요한 부품을 설치해요...
%PY% -m pip install --disable-pip-version-check -q -r requirements.txt
if not errorlevel 1 goto run
echo.
echo  부품 설치에 실패했어요. 인터넷 연결을 확인하고 다시 실행해 주세요.
pause
exit /b

:run
echo.
echo  흙수저 트레이더 자동매매를 시작해요. 이 검은 창을 닫으면 프로그램이 꺼져요.
echo  브라우저가 자동으로 열려요. 안 열리면 http://127.0.0.1:8765 로 들어가세요.
echo.
%PY% server.py --open %*
echo.
echo  프로그램이 종료됐어요. 오류가 있었다면 위 내용을 캡처해서 알려 주세요.
pause
