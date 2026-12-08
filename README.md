# Antigravity Context Menu & File Opener

> [!WARNING]
> **重要提示：本项目通过直接修改本地客户端文件（`resources\app.asar`）实现功能，并非官方扩展。介意修改客户端文件的用户请勿使用！**
> 首次运行会自动生成 `app.asar.pre-path-opener.bak` 备份，随时可通过 `restore.bat` 一键还原。

为 **Google Antigravity** 桌面端（Windows）深度优化日常交互体验：**几乎 1:1 复刻 DSH 风格的圆角卡片右键菜单**（浅色/深色主题自适应、线性图标与本机默认软件图标），补齐文件/路径一键打开、另存为、网址右键及命令行代码块终端执行能力，并支持与现有汉化补丁共存的零依赖增量 `app.asar` 注入。

## 效果展示

### 1. DSH 风格圆角右键菜单（文件芯片 / 行内路径 / 网址链接）

| 原生文件芯片右键（含真实软件图标） | 网址链接右键 |
| :---: | :---: |
| ![文件芯片右键菜单](assets/context-menu-file-chip.png) | ![网址链接右键菜单](assets/context-menu-url.png) |

| 行内文件路径右键 | 行内文件夹路径右键 |
| :---: | :---: |
| ![行内文件路径右键菜单](assets/context-menu-inline-file.png) | ![行内文件夹路径右键菜单](assets/context-menu-inline-folder.png) |

### 2. 代码块头部内嵌「▶ 运行」「管理员」快捷按钮

**PowerShell 代码块：**

![PowerShell 代码块运行按钮](assets/codeblock-powershell.png)

**CMD 代码块：**

![CMD 代码块运行按钮](assets/codeblock-cmd.png)

## 核心亮点与功能特性

1. **1:1 复刻 DSH 风格的圆角卡片右键菜单**
   - 替换生硬的系统默认右键菜单，采用柔和圆角大卡片 + 药丸高亮外观，自动适配 Antigravity 浅色/深色主题；
   - **原生文件芯片右键**：提供 **「在侧边栏打开」**、**「在文件夹显示」**、**「用 XX 打开」**（自动识别本机默认软件名称并提取软件真实图标，如 VS Code / Word / Firefox 等）、**「复制文件路径」**、**「另存为...」**（弹出系统另存为对话框）；
   - **行内本地路径右键**：与文件芯片保持统一的圆角菜单外观（文件支持「在文件夹显示」「用 XX 打开」「复制文件路径」「另存为...」；文件夹支持「打开文件夹」「在文件夹显示」「复制文件夹路径」）；
   - **网址链接右键**：提供 **「外部浏览器打开」** 与 **「复制链接地址」**（同时支持 `Alt + 左键` / `Ctrl + 左键` 直接用外部浏览器打开）。

2. **正文行内路径与文件芯片快捷打开**
   - 自动识别对话正文 `<code>` 中的本地路径（支持 `C:\...`、`E:/...`、`%LOCALAPPDATA%\...` 等环境变量展开，跳过大段代码块 `<pre>`）；
   - 悬停时自动校验本机路径是否真实存在，存在才显示手型光标与虚线下划线（不误伤普通代码）；
   - 行内路径**左键点击**直接用系统默认程序打开文件或文件夹；文件芯片保留原生左键在侧边栏打开，**`Alt + 左键` / `Ctrl + 左键`** 直接用系统默认程序打开。

3. **屏蔽空白区域默认“复制”右键菜单**
   - 在对话界面空白处右键（非输入框、未划选文本、非路径/文件/网址/代码块）时直接拦截，不再弹出多余的“复制”菜单；
   - 划选文字后的右键「复制」与输入框内的右键编辑菜单正常保留。

4. **代码块一键调用系统终端执行**
   - 在命令行代码块（`powershell` / `pwsh` / `cmd` / `bat` / `batch` / `bash` / `sh` 等）头部工具栏内直接嵌入 **「▶ 运行」** 与 **「管理员」** 快捷按钮，与原生按钮同一排显示；
   - 右键任意代码块也可使用同款圆角菜单选择 **「在系统终端执行」**、**「以管理员身份执行」** 或复制代码；
   - 自动将命令写入临时脚本（PowerShell 使用 UTF-8 BOM，CMD 使用 `chcp 65001`）并通过 `Start-Process` 调起独立系统终端窗口执行（`-NoExit` / `/k` 保留输出不闪退）。

## 环境要求

- Windows 10 / 11
- **Node.js 18+**（零第三方依赖，无需 `npm install`）

## 使用方法

### 1. 安装 / 更新补丁
1. 双击运行 **`apply.bat`**（若 Antigravity 仍在运行，脚本会提示保存工作后按 Enter 自动结束相关进程并写入），或退出客户端后执行：
   ```powershell
   node patch.mjs --apply
   ```
2. 重新启动 Antigravity 即可生效。

> 若 Antigravity 安装在非默认路径，可通过 `--asar` 指定 `app.asar` 位置：
> ```powershell
> node patch.mjs --apply --asar "D:\Apps\Antigravity\resources\app.asar"
> ```

### 2. 校验打包（不修改原文件）
```powershell
node patch.mjs --dry-run
```

### 3. 一键还原
双击 **`restore.bat`**，或退出客户端后执行：
```powershell
node patch.mjs --restore
```

## 注意事项与官方更新说明

- **修改原理**：本工具并非官方插件，而是直接对本地客户端 `resources\app.asar` 中的 `dist/ipcHandlers.js` 与 `dist/preload.js` 进行增量注入；介意修改客户端文件的用户请勿使用；
- **不会导致官方更新失效**：本工具不会改动官方更新器逻辑，Antigravity 的自动更新（`electron-updater`）在升级时会校验并覆盖安装新版 `app.asar`；若极端情况下遇到更新异常，可先运行 `restore.bat` 一键还原再更新；
- **更新后重打补丁**：每次 Antigravity 客户端版本升级或重打汉化后，旧补丁会被新版 `app.asar` 覆盖失效，重新运行一次 `apply.bat` 即可恢复生效（若新版客户端内部代码变动导致锚点不匹配，脚本会直接报错中止，不会损坏新版客户端）；
- **自动备份与共存**：首次运行 `--apply` 时会自动在同一目录下生成备份文件 `app.asar.pre-path-opener.bak`（随时可通过 `restore.bat` 还原），且补丁采用增量标记注入，可与常见 `app.asar` 汉化补丁共存。
