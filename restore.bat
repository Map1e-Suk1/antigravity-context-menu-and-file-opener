@echo off
chcp 65001 >nul
title Antigravity Patch Restorer
node "%~dp0patch.mjs" --restore --interactive
echo.
pause
