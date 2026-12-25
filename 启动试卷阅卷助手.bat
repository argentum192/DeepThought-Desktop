@echo off
setlocal DisableDelayedExpansion
call "%~dp0start-paper-grader.bat" %*
exit /b %ERRORLEVEL%
