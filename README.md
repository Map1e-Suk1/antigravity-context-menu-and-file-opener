# Antigravity Context Menu & File Opener

为 **Google Antigravity** 桌面端（Windows）提供对话正文路径/文件一键打开与右键菜单优化，支持与现有汉化补丁共存的零依赖增量 `app.asar` 注入。

## 功能特性

1. **正文行内路径直接打开与右键定位**
   - 自动识别对话正文 `<code>` 中的本地路径（支持 `C:\...`、`E:/...`、`%LOCALAPPDATA%\...` 等环境变量展开，跳过大段代码块 `<pre>`）；
   - 悬停时自动校验本机路径是否真实存在，存在才显示手型光标与虚线下划线（不误伤普通代码）；
   - **左键点击**（无划选文本时）：直接用系统默认程序打开文件，或直接打开文件夹；
   - **右键点击**：弹出原生 Electron 菜单，支持 **「用默认程序打开文件 / 打开文件夹」**、**「在资源管理器中定位（`explorer /select`）」**、**「复制完整路径」**。

2. **原生 `file://` 文件芯片增强**
   - 保留原生左键跳转内置编辑器行为；
   - **`Alt + 左键` / `Ctrl + 左键`**：直接调用系统默认程序打开对应文件；
   - **右键点击**：弹出原生菜单，支持默认程序打开、在资源管理器中定位或复制完整路径。

3. **屏蔽空白区域默认“复制”右键菜单**
   - 在对话界面空白处右键（非输入框、未划选文本、非路径或文件芯片）时直接拦截，不再弹出多余的“复制”菜单；
   - 划选文字后的右键「复制」与输入框内的右键编辑菜单正常保留。

4. **代码块一键调用系统终端执行**
   - 在命令行代码块（`powershell` / `pwsh` / `cmd` / `bat` / `batch` / `bash` / `sh` 等）头部工具栏内直接嵌入 **「▶ 运行」** 与 **「管理员」** 快捷按钮，与原生按钮同一排显示；
   - 右键任意代码块也可选择 **「▶ 在系统终端执行」**、**「🛡️ 以管理员身份在终端执行」** 或复制代码；
   - 自动将命令写入临时脚本（PowerShell 使用 UTF-8 BOM，CMD 使用 `chcp 65001`）并通过 `Start-Process` 调起独立系统终端窗口执行（`-NoExit` / `/k` 保留输出不闪退）。

## 环境要求

- Windows 10 / 11
- **Node.js 18+**（零第三方依赖，无需 `npm install`）

## 使用方法

### 1. 安装 / 更新补丁
1. **完全退出 Antigravity**（注意检查右下角系统托盘图标是否已退出）；
2. 双击运行 **`apply.bat`**，或执行命令：
   ```powershell
   node patch.mjs --apply
   ```
3. 重新启动 Antigravity 即可生效。

> 若 Antigravity 安装在非默认路径，可通过 `--asar` 指定 `app.asar` 位置：
> ```powershell
> node patch.mjs --apply --asar "D:\Apps\Antigravity\resources\app.asar"
> ```

### 2. 校验打包（不修改原文件）
```powershell
node patch.mjs --dry-run
```

### 3. 一键还原
完全退出 Antigravity 后双击 **`restore.bat`**，或执行：
```powershell
node patch.mjs --restore
```

## 注意事项与官方更新说明

- **修改原理**：本工具并非官方插件，而是直接对本地客户端 `resources\app.asar` 中的 `dist/ipcHandlers.js` 与 `dist/preload.js` 进行增量注入；
- **不会导致官方更新失效**：本工具不会改动官方更新器逻辑，Antigravity 的自动更新（`electron-updater`）在升级时会校验并覆盖安装新版 `app.asar`；若极端情况下遇到更新异常，可先运行 `restore.bat` 一键还原再更新；
- **更新后重打补丁**：每次 Antigravity 客户端版本升级或重打汉化后，旧补丁会被新版 `app.asar` 覆盖失效，重新运行一次 `apply.bat` 即可恢复生效（若新版客户端内部代码变动导致锚点不匹配，脚本会直接报错中止，不会损坏新版客户端）；
- **自动备份与共存**：首次运行 `--apply` 时会自动在同一目录下生成备份文件 `app.asar.pre-path-opener.bak`（随时可通过 `restore.bat` 还原），且补丁采用增量标记注入，可与常见 `app.asar` 汉化补丁共存。
