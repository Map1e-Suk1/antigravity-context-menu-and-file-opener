@echo off
chcp 65001 >nul
title Antigravity 路径右键增强补丁 - 安装
echo 正在准备写入 Antigravity 客户端补丁...
echo 请确保已完全退出 Antigravity（包括托盘图标）。
echo.
node "%~dp0patch.mjs" --apply
echo.
pause
