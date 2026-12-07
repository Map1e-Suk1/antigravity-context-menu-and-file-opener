@echo off
chcp 65001 >nul
title Antigravity Patch Installer
node "%~dp0patch.mjs" --apply --interactive
echo.
pause
