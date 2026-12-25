@echo off
setlocal DisableDelayedExpansion
"%SystemRoot%\System32\chcp.com" 65001 >nul
set "NODE_OPTIONS="
set "NODE_USE_ENV_PROXY="
set "ELECTRON_RUN_AS_NODE="
set "RUNTIME=%~dp0runtime\node.exe"
if not exist "%RUNTIME%" set "RUNTIME=%~dp0release\desktop-win-x64\runtime\node.exe"
if not exist "%RUNTIME%" set "RUNTIME=node.exe"
echo 请确认已保存改分并暂停批阅。即将重新启动本目录的阅卷服务。
"%RUNTIME%" "%~dp0scripts\restart-desktop.mjs"
if errorlevel 1 goto failed
call "%~dp0start-paper-grader.bat"
if errorlevel 1 goto failed
"%RUNTIME%" "%~dp0scripts\restart-desktop.mjs" --verify
if errorlevel 1 goto failed
exit /b 0
:failed
echo 未完成重启，请查看上方提示。
pause
exit /b 1
