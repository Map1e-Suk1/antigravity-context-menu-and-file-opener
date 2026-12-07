@echo off
chcp 65001 >nul
title Antigravity 路径右键增强补丁 - 安装
echo 正在准备写入 Antigravity 客户端补丁...
tasklist /FI "IMAGENAME eq Antigravity.exe" 2>nul | find /I "Antigravity.exe" >nul
if not errorlevel 1 (
  echo.
  echo [提示] 检测到 Antigravity.exe 仍在运行（可能在托盘或后台残留）。
  echo 按任意键将自动结束 Antigravity.exe 并写入补丁，或直接关闭本窗口取消。
  pause >nul
  node "%~dp0patch.mjs" --apply --kill
) else (
  node "%~dp0patch.mjs" --apply
)
echo.
pause
