@echo off
chcp 65001 >nul
title Antigravity 路径右键增强补丁 - 还原
echo 正在从备份还原 app.asar...
echo 请确保已完全退出 Antigravity。
echo.
node "%~dp0patch.mjs" --restore
echo.
pause
