@echo off
chcp 65001 >nul
echo.
echo  [실거래 허용 모드]
echo  실제 돈으로 매매할 수 있는 모드예요. 반드시 모의투자로 며칠 확인한 뒤 쓰세요.
echo  손실은 전적으로 본인 책임이에요.
echo.
set /p OK=계속하려면 YES를 입력하고 엔터: 
if /i not "%OK%"=="YES" exit /b
call "%~dp0_launcher.bat" --allow-live
