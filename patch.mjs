import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import readline from 'node:readline';
import { execSync } from 'node:child_process';

const DEFAULT_ASAR = path.join(
  process.env.LOCALAPPDATA || '',
  'Programs',
  'antigravity',
  'resources',
  'app.asar'
);

const IPC_MARKER_START = '// --- Antigravity Path Opener IPC Start ---';
const IPC_MARKER_END = '// --- Antigravity Path Opener IPC End ---';

const PRELOAD_API_MARKER = 'openLocalPath:';
const PRELOAD_INJECT_START = '// --- Antigravity Path Opener Injection Start ---';
const PRELOAD_INJECT_END = '// --- Antigravity Path Opener Injection End ---';

function parseAsar(asarPath) {
  const fd = fs.openSync(asarPath, 'r');
  try {
    const pre = Buffer.alloc(16);
    fs.readSync(fd, pre, 0, 16, 0);
    const jsonSize = pre.readUInt32LE(12);
    const jsonBuf = Buffer.alloc(jsonSize);
    fs.readSync(fd, jsonBuf, 0, jsonSize, 16);
    const header = JSON.parse(jsonBuf.toString('utf8'));
    // ASAR header pickle 4-byte aligned data offset
    const headerPickleSize = pre.readUInt32LE(4) + 8;
    const baseOffset = headerPickleSize;
    return { header, baseOffset };
  } finally {
    fs.closeSync(fd);
  }
}

function getAsarEntry(header, relPath) {
  let node = header;
  for (const part of relPath.split('/')) {
    if (!node.files || !node.files[part]) return null;
    node = node.files[part];
  }
  return node;
}

function readAsarText(asarPath, parsed, relPath) {
  const entry = getAsarEntry(parsed.header, relPath);
  if (!entry || entry.unpacked || entry.offset === undefined) {
    throw new Error(`无法读取 ASAR 内文件: ${relPath}`);
  }
  const fd = fs.openSync(asarPath, 'r');
  try {
    const buf = Buffer.alloc(entry.size);
    fs.readSync(fd, buf, 0, entry.size, parsed.baseOffset + Number(entry.offset));
    return buf.toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

function rebuildAsar(srcAsarPath, dstAsarPath, replacements) {
  const parsed = parseAsar(srcAsarPath);
  const srcFd = fs.openSync(srcAsarPath, 'r');

  const filesToWrite = [];
  let nextOffset = 0;

  function cloneTree(node, prefix = '') {
    if (node.files) {
      const out = { files: {} };
      for (const [name, child] of Object.entries(node.files)) {
        const rel = prefix ? `${prefix}/${name}` : name;
        out.files[name] = cloneTree(child, rel);
      }
      return out;
    }
    if (node.unpacked || node.link !== undefined) {
      return { ...node };
    }
    const replacement = replacements.get(prefix);
    const size = replacement ? replacement.length : node.size;
    const oldOffset = Number(node.offset);
    const newEntry = { ...node, size, offset: String(nextOffset) };
    filesToWrite.push({
      rel: prefix,
      oldOffset,
      oldSize: node.size,
      newBuf: replacement || null,
    });
    nextOffset += size;
    return newEntry;
  }

  try {
    const newHeader = cloneTree(parsed.header);
    const jsonBuf = Buffer.from(JSON.stringify(newHeader), 'utf8');
    const alignedJsonLen = (jsonBuf.length + 3) & ~3;
    const padLen = alignedJsonLen - jsonBuf.length;

    // Electron ASAR pickle header (16 bytes):
    // [0..3]: uint32 4
    // [4..7]: uint32 picklePayloadSize = 8 + alignedJsonLen
    // [8..11]: uint32 headerSize = 4 + alignedJsonLen
    // [12..15]: uint32 jsonBuf.length
    const prefixBuf = Buffer.alloc(16);
    prefixBuf.writeUInt32LE(4, 0);
    prefixBuf.writeUInt32LE(8 + alignedJsonLen, 4);
    prefixBuf.writeUInt32LE(4 + alignedJsonLen, 8);
    prefixBuf.writeUInt32LE(jsonBuf.length, 12);

    const outFd = fs.openSync(dstAsarPath, 'w');
    try {
      fs.writeSync(outFd, prefixBuf);
      fs.writeSync(outFd, jsonBuf);
      if (padLen > 0) {
        fs.writeSync(outFd, Buffer.alloc(padLen));
      }

      const chunkBuf = Buffer.allocUnsafe(1024 * 1024);
      for (const item of filesToWrite) {
        if (item.newBuf) {
          fs.writeSync(outFd, item.newBuf);
        } else {
          let remaining = item.oldSize;
          let pos = parsed.baseOffset + item.oldOffset;
          while (remaining > 0) {
            const toRead = Math.min(remaining, chunkBuf.length);
            fs.readSync(srcFd, chunkBuf, 0, toRead, pos);
            fs.writeSync(outFd, chunkBuf, 0, toRead);
            pos += toRead;
            remaining -= toRead;
          }
        }
      }
    } finally {
      fs.closeSync(outFd);
    }
  } finally {
    fs.closeSync(srcFd);
  }
}

function stripBlock(text, startMarker, endMarker) {
  const startIdx = text.indexOf(startMarker);
  if (startIdx === -1) return text;
  const endIdx = text.indexOf(endMarker, startIdx);
  if (endIdx === -1) return text;
  const afterEnd = endIdx + endMarker.length;
  const lineEnd = text.indexOf('\n', afterEnd);
  const cutEnd = lineEnd === -1 ? afterEnd : lineEnd + 1;
  return text.slice(0, startIdx) + text.slice(cutEnd);
}

function buildIpcInjection() {
  return `${IPC_MARKER_START}
    const __agyPath = require('path');
    const __agyFs = require('fs');
    const __agyOs = require('os');
    const __agyCp = require('child_process');
    const __resolveLocalTarget = (rawInput) => {
        if (typeof rawInput !== 'string') return null;
        let s = rawInput.trim();
        if (!s || s.length > 1024) return null;
        if (/^file:\\/\\//i.test(s)) {
            try {
                const u = new URL(s);
                s = (0, url_1.fileURLToPath)(u);
            } catch {
                return null;
            }
        }
        // 去掉末尾常见的标点或行号锚点 (#L10-L20, :123)
        s = s.replace(/#L\\d+(?:-L?\\d+)?$/i, '');
        // 稳妥剥离 Windows 路径末尾 :line(:col)
        s = s.replace(/^([A-Za-z]:[\\\\/].*?):\\d+(?::\\d+)?$/, '$1');
        // 展开 %VAR% 环境变量
        s = s.replace(/%([A-Za-z0-9_]+)%/g, (m, name) => process.env[name] || m);
        if (process.platform === 'win32') {
            s = s.replace(/\\//g, '\\\\');
            if (!/^[A-Za-z]:\\\\/.test(s) && !/^\\\\\\\\[^\\\\]+\\\\[^\\\\]+/.test(s)) return null;
        } else {
            if (!s.startsWith('/')) return null;
        }
        return __agyPath.normalize(s);
    };
    localOnly('path-opener:stat', (_event, rawPath) => {
        const target = __resolveLocalTarget(rawPath);
        if (!target) return { exists: false };
        try {
            const st = __agyFs.statSync(target);
            return { exists: true, path: target, isDirectory: st.isDirectory(), isFile: st.isFile() };
        } catch {
            return { exists: false };
        }
    });
    localOnly('path-opener:open', async (_event, rawPath) => {
        const target = __resolveLocalTarget(rawPath);
        if (!target || !__agyFs.existsSync(target)) return { ok: false, error: '路径不存在' };
        const err = await electron_1.shell.openPath(target);
        return err ? { ok: false, error: err } : { ok: true, path: target };
    });
    localOnly('path-opener:reveal', (_event, rawPath) => {
        const target = __resolveLocalTarget(rawPath);
        if (!target || !__agyFs.existsSync(target)) return { ok: false, error: '路径不存在' };
        electron_1.shell.showItemInFolder(target);
        return { ok: true, path: target };
    });
    localOnly('path-opener:open-external', async (_event, rawUrl) => {
        if (typeof rawUrl !== 'string') return { ok: false, error: '无效链接' };
        try {
            const u = new URL(rawUrl.trim());
            if (u.protocol !== 'http:' && u.protocol !== 'https:') {
                return { ok: false, error: '仅支持 http/https 链接' };
            }
            await electron_1.shell.openExternal(u.toString());
            return { ok: true, url: u.toString() };
        } catch (err) {
            return { ok: false, error: String(err && err.message ? err.message : err) };
        }
    });
    const __agyExtAppCache = new Map();
    const __resolveDefaultAppInfo = (ext) => {
        if (process.platform !== 'win32' || !ext) return { appName: '', exePath: '' };
        const dotExt = ext.startsWith('.') ? ext.toLowerCase() : '.' + ext.toLowerCase();
        if (__agyExtAppCache.has(dotExt)) return __agyExtAppCache.get(dotExt);
        const queryReg = (args) => {
            try {
                return __agyCp.execFileSync('reg.exe', args, {
                    encoding: 'utf8',
                    windowsHide: true,
                    timeout: 800,
                    stdio: ['ignore', 'pipe', 'ignore'],
                });
            } catch {
                return '';
            }
        };
        let progId = '';
        const uc = queryReg([
            'query',
            'HKCU\\\\Software\\\\Microsoft\\\\Windows\\\\CurrentVersion\\\\Explorer\\\\FileExts\\\\' + dotExt + '\\\\UserChoice',
            '/v',
            'ProgId',
        ]);
        const mUc = uc.match(/ProgId\\s+REG_\\w+\\s+(.+)/i);
        if (mUc) progId = mUc[1].trim();
        if (!progId) {
            const extDef = queryReg(['query', 'HKCR\\\\' + dotExt, '/ve']);
            const mDef = extDef.match(/REG_\\w+\\s+(.+)/i);
            if (mDef) progId = mDef[1].trim();
        }
        let appName = '';
        let exePath = '';
        if (progId && !/^\\(.*\\)$/.test(progId)) {
            const cmdOut = queryReg(['query', 'HKCR\\\\' + progId + '\\\\shell\\\\open\\\\command', '/ve']);
            const mCmd = cmdOut.match(/REG_(?:EXPAND_)?SZ\\s+(.+)/i);
            if (mCmd) {
                const rawCmd = mCmd[1].trim();
                const mExe = rawCmd.match(/^"([^"]+)"|^([^\\s]+)/);
                if (mExe) {
                    const candidateExe = (mExe[1] || mExe[2]).replace(/%([A-Za-z0-9_]+)%/g, (m, n) => process.env[n] || m);
                    const exeBase = __agyPath.basename(candidateExe).replace(/\\.exe$/i, '');
                    if (exeBase && !/^\\(.*\\)$/.test(exeBase) && !/^(rundll32|cmd|conhost)$/i.test(exeBase)) {
                        if (__agyFs.existsSync(candidateExe)) {
                            exePath = candidateExe;
                        }
                        const friendlyMap = {
                            winword: 'Word',
                            excel: 'Excel',
                            powerpnt: 'PowerPoint',
                            wps: 'WPS',
                            et: 'WPS 表格',
                            wpp: 'WPS 演示',
                            code: 'VS Code',
                            cursor: 'Cursor',
                            antigravity: 'Antigravity',
                            notepad: '记事本',
                            'notepad++': 'Notepad++',
                            msedge: 'Edge',
                            chrome: 'Chrome',
                            firefox: 'Firefox',
                            acrord32: 'Acrobat',
                            acrobat: 'Acrobat',
                            explorer: '资源管理器',
                            wt: 'Windows 终端',
                            mspaint: '画图',
                            photosapp: '照片',
                        };
                        appName = friendlyMap[exeBase.toLowerCase()] || exeBase;
                    }
                }
            }
        }
        const info = { appName, exePath };
        __agyExtAppCache.set(dotExt, info);
        return info;
    };
    localOnly('path-opener:file-meta', async (_event, rawPath) => {
        const target = __resolveLocalTarget(rawPath);
        if (!target || !__agyFs.existsSync(target)) return { ok: false };
        let isDirectory = false;
        try {
            isDirectory = __agyFs.statSync(target).isDirectory();
        } catch {}
        const appInfo = isDirectory ? { appName: '', exePath: '' } : __resolveDefaultAppInfo(__agyPath.extname(target));
        let iconDataUrl = '';
        const iconSource = !isDirectory && appInfo.exePath ? appInfo.exePath : target;
        try {
            const img = await electron_1.app.getFileIcon(iconSource, { size: 'small' });
            if (img && !img.isEmpty()) iconDataUrl = img.toDataURL();
        } catch {}
        return { ok: true, path: target, isDirectory, iconDataUrl, appName: appInfo.appName };
    });
    localOnly('path-opener:save-as', async (event, rawPath) => {
        const target = __resolveLocalTarget(rawPath);
        if (!target || !__agyFs.existsSync(target)) return { ok: false, error: '文件不存在' };
        try {
            const st = __agyFs.statSync(target);
            if (!st.isFile()) return { ok: false, error: '仅支持另存文件' };
            const win = electron_1.BrowserWindow.fromWebContents(event.sender) || undefined;
            const ext = __agyPath.extname(target).replace(/^\\./, '');
            const filters = ext
                ? [{ name: ext.toUpperCase() + ' 文件', extensions: [ext] }, { name: '所有文件', extensions: ['*'] }]
                : [{ name: '所有文件', extensions: ['*'] }];
            const res = await electron_1.dialog.showSaveDialog(win, {
                title: '另存为',
                defaultPath: __agyPath.basename(target),
                filters,
            });
            if (res.canceled || !res.filePath) return { ok: false, canceled: true };
            __agyFs.copyFileSync(target, res.filePath);
            return { ok: true, savedPath: res.filePath };
        } catch (err) {
            return { ok: false, error: String(err && err.message ? err.message : err) };
        }
    });
    localOnly('path-opener:run-in-terminal', (_event, payload) => {
        if (!payload || typeof payload.code !== 'string') return { ok: false, error: '无效命令内容' };
        const code = payload.code.replace(/\\r?\\n/g, '\\r\\n').trim();
        if (!code) return { ok: false, error: '命令内容为空' };
        const lang = String(payload.lang || '').toLowerCase();
        const admin = Boolean(payload.admin);
        const isCmd = /^(cmd|bat|batch|dos)$/.test(lang);
        const stamp = Date.now() + '-' + Math.random().toString(36).slice(2, 7);
        try {
            if (process.platform === 'win32') {
                const sysRoot = process.env.SystemRoot || 'C:\\\\Windows';
                const cmdExe = __agyPath.join(sysRoot, 'System32', 'cmd.exe');
                const psExe = __agyPath.join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
                if (isCmd) {
                    const tmpFile = __agyPath.join(__agyOs.tmpdir(), 'agy-run-' + stamp + '.cmd');
                    const cmdBody = '@echo off\\r\\nchcp 65001 >nul\\r\\n' + code + '\\r\\n';
                    __agyFs.writeFileSync(tmpFile, cmdBody, 'utf8');
                    const verbPart = admin ? ' -Verb RunAs' : '';
                    const psScript = "Start-Process -FilePath '" + cmdExe.replace(/'/g, "''") + "'" + verbPart + " -WindowStyle Normal -ArgumentList @('/k', ([char]34 + $env:AGY_RUN_FILE + [char]34))";
                    const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
                    __agyCp.spawn(psExe, ['-NoProfile', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded], {
                        detached: false,
                        stdio: 'ignore',
                        windowsHide: true,
                        env: Object.assign({}, process.env, { AGY_RUN_FILE: tmpFile }),
                    }).unref();
                    return { ok: true, file: tmpFile, shell: 'cmd', admin };
                } else {
                    const tmpFile = __agyPath.join(__agyOs.tmpdir(), 'agy-run-' + stamp + '.ps1');
                    // PowerShell 5.1 需要 UTF-8 BOM 才能正确识别脚本里的中文
                    const psBody = '\\uFEFF' + code + '\\r\\n';
                    __agyFs.writeFileSync(tmpFile, psBody, 'utf8');
                    const verbPart = admin ? ' -Verb RunAs' : '';
                    const psScript = "Start-Process -FilePath '" + psExe.replace(/'/g, "''") + "'" + verbPart + " -WindowStyle Normal -ArgumentList @('-NoExit', '-ExecutionPolicy', 'Bypass', '-File', ([char]34 + $env:AGY_RUN_FILE + [char]34))";
                    const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
                    __agyCp.spawn(psExe, ['-NoProfile', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded], {
                        detached: false,
                        stdio: 'ignore',
                        windowsHide: true,
                        env: Object.assign({}, process.env, { AGY_RUN_FILE: tmpFile }),
                    }).unref();
                    return { ok: true, file: tmpFile, shell: 'powershell', admin };
                }
            }
            return { ok: false, error: '当前仅支持 Windows 系统终端调起' };
        } catch (err) {
            return { ok: false, error: String(err && err.message ? err.message : err) };
        }
    });
${IPC_MARKER_END}
`;
}

function patchIpcHandlers(raw) {
  let text = stripBlock(raw, IPC_MARKER_START, IPC_MARKER_END);
  const anchor = '    return {\n        closeContextMenu:';
  const anchorCrlf = '    return {\r\n        closeContextMenu:';
  const idx = text.indexOf(anchor) !== -1 ? text.indexOf(anchor) : text.indexOf(anchorCrlf);
  if (idx === -1) {
    throw new Error('未在 dist/ipcHandlers.js 中找到注入锚点 (closeContextMenu)');
  }
  return text.slice(0, idx) + buildIpcInjection() + text.slice(idx);
}

function __agyPathOpenerClient() {
  if (window.__agyPathOpenerInstalled) return;
  window.__agyPathOpenerInstalled = true;

  const native = window.electronNative;
  if (!native || typeof native.statLocalPath !== 'function') return;

  const style = document.createElement('style');
  style.id = 'agy-path-opener-style';
  style.textContent = [
    'code[data-agy-local-path="1"] {',
    '  cursor: pointer !important;',
    '  text-decoration: underline dotted rgba(128, 128, 128, 0.55) !important;',
    '  text-underline-offset: 2px !important;',
    '  transition: background-color 0.15s ease;',
    '}',
    'code[data-agy-local-path="1"]:hover {',
    '  background-color: rgba(59, 130, 246, 0.14) !important;',
    '}',
    '.agy-term-bar {',
    '  display: inline-flex;',
    '  align-items: center;',
    '  gap: 4px;',
    '  flex-shrink: 0;',
    '}',
    '.agy-term-bar.agy-inline {',
    '  position: static;',
    '  margin-left: auto;',
    '  margin-right: 6px;',
    '  opacity: 0.88;',
    '  transition: opacity 0.15s ease;',
    '}',
    '.agy-term-bar.agy-inline:hover {',
    '  opacity: 1;',
    '}',
    '.agy-term-bar.agy-abs {',
    '  position: absolute;',
    '  top: 4px;',
    '  right: 68px;',
    '  z-index: 20;',
    '  opacity: 0.88;',
    '  transition: opacity 0.15s ease;',
    '}',
    '.agy-term-bar.agy-abs:hover {',
    '  opacity: 1;',
    '}',
    '.agy-term-btn {',
    '  appearance: none;',
    '  border: 1px solid rgba(128, 128, 128, 0.35);',
    '  background: rgba(128, 128, 128, 0.14);',
    '  color: inherit;',
    '  font-family: inherit;',
    '  font-size: 11px;',
    '  font-weight: 500;',
    '  line-height: 1.2;',
    '  padding: 3px 7px;',
    '  border-radius: 5px;',
    '  cursor: pointer;',
    '  display: inline-flex;',
    '  align-items: center;',
    '  gap: 3px;',
    '  white-space: nowrap;',
    '  transition: background-color 0.15s ease, border-color 0.15s ease, color 0.15s ease;',
    '}',
    '.agy-term-bar.agy-abs .agy-term-btn {',
    '  background: rgba(30, 41, 59, 0.86);',
    '  color: #f8fafc;',
    '  backdrop-filter: blur(4px);',
    '}',
    '.agy-term-btn:hover {',
    '  background: rgba(37, 99, 235, 0.92);',
    '  border-color: rgba(96, 165, 250, 0.75);',
    '  color: #ffffff;',
    '}',
    '.agy-term-btn.agy-admin:hover {',
    '  background: rgba(217, 119, 6, 0.92);',
    '  border-color: rgba(251, 191, 36, 0.78);',
    '  color: #ffffff;',
    '}',
    '.agy-ctx-menu {',
    '  position: fixed;',
    '  z-index: 2147483646;',
    '  min-width: 176px;',
    '  max-width: 280px;',
    '  padding: 6px;',
    '  border-radius: 14px;',
    '  background: #ffffff;',
    '  color: #1f2329;',
    '  border: 1px solid rgba(0, 0, 0, 0.07);',
    '  box-shadow: 0 10px 30px rgba(0, 0, 0, 0.13), 0 2px 6px rgba(0, 0, 0, 0.06);',
    '  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei UI", sans-serif;',
    '  font-size: 13.5px;',
    '  user-select: none;',
    '  -webkit-user-select: none;',
    '  animation: agyCtxFadeIn 0.1s ease-out;',
    '}',
    '.agy-ctx-menu.agy-ctx-dark {',
    '  background: #25262b;',
    '  color: #e5e7eb;',
    '  border-color: rgba(255, 255, 255, 0.1);',
    '  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.45), 0 2px 8px rgba(0, 0, 0, 0.28);',
    '}',
    '@keyframes agyCtxFadeIn {',
    '  from { opacity: 0; transform: scale(0.97); }',
    '  to { opacity: 1; transform: scale(1); }',
    '}',
    '.agy-ctx-item {',
    '  display: flex;',
    '  align-items: center;',
    '  gap: 10px;',
    '  width: 100%;',
    '  box-sizing: border-box;',
    '  height: 36px;',
    '  padding: 0 12px;',
    '  border: none;',
    '  border-radius: 9px;',
    '  background: transparent;',
    '  color: inherit;',
    '  font: inherit;',
    '  text-align: left;',
    '  cursor: pointer;',
    '  transition: background-color 0.12s ease;',
    '}',
    '.agy-ctx-item:hover {',
    '  background: rgba(0, 0, 0, 0.06);',
    '}',
    '.agy-ctx-menu.agy-ctx-dark .agy-ctx-item:hover {',
    '  background: rgba(255, 255, 255, 0.1);',
    '}',
    '.agy-ctx-icon {',
    '  width: 18px;',
    '  height: 18px;',
    '  display: inline-flex;',
    '  align-items: center;',
    '  justify-content: center;',
    '  flex-shrink: 0;',
    '  color: #374151;',
    '}',
    '.agy-ctx-menu.agy-ctx-dark .agy-ctx-icon {',
    '  color: #cbd5e1;',
    '}',
    '.agy-ctx-icon img {',
    '  width: 16px;',
    '  height: 16px;',
    '  object-fit: contain;',
    '  display: block;',
    '}',
    '.agy-ctx-icon svg {',
    '  width: 16px;',
    '  height: 16px;',
    '  display: block;',
    '}',
    '.agy-ctx-label {',
    '  overflow: hidden;',
    '  text-overflow: ellipsis;',
    '  white-space: nowrap;',
    '}',
    '.agy-ctx-sep {',
    '  height: 1px;',
    '  margin: 4px 8px;',
    '  background: rgba(0, 0, 0, 0.07);',
    '}',
    '.agy-ctx-menu.agy-ctx-dark .agy-ctx-sep {',
    '  background: rgba(255, 255, 255, 0.1);',
    '}',
  ].join('\n');
  (document.head || document.documentElement).appendChild(style);

  function findHeaderInContainer(container, preEl) {
    const preRect = preEl.getBoundingClientRect();
    const btns = Array.from(container.querySelectorAll('button')).filter(
      (b) => !b.classList.contains('agy-term-btn') && !b.closest('.agy-term-bar')
    );
    if (!btns.length) return null;

    const topBtns = btns.filter((b) => {
      const r = b.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) return false;
      const isBeforePre = Boolean(b.compareDocumentPosition(preEl) & Node.DOCUMENT_POSITION_FOLLOWING);
      if (isBeforePre) return true;
      if (preRect.height > 0 && r.top >= preRect.top - 80 && r.top <= preRect.top + 60) {
        return true;
      }
      return false;
    });
    if (!topBtns.length) return null;

    // 优先选取包含多个按钮的同一排按钮组（例如 @ + 复制），否则取第一个顶部按钮
    const byParent = new Map();
    for (const b of topBtns) {
      const p = b.parentElement;
      if (!p) continue;
      if (!byParent.has(p)) byParent.set(p, []);
      byParent.get(p).push(b);
    }
    let chosenList = null;
    for (const list of byParent.values()) {
      if (!chosenList || list.length > chosenList.length) {
        chosenList = list;
      }
    }
    return chosenList ? chosenList[0] : topBtns[0];
  }

  function findCodeBlockHeader(preEl) {
    // 1. 先检查 <pre> 自身内部（Antigravity 的代码块头部栏可能直接嵌套在 <pre> 内）
    const innerAnchor = findHeaderInContainer(preEl, preEl);
    if (innerAnchor) {
      return { wrapper: preEl, anchorBtn: innerAnchor };
    }

    // 2. 再向上查找仅包含当前这一个 <pre> 的外层代码块容器
    let fallbackWrapper = preEl;
    let cur = preEl.parentElement;
    for (let depth = 0; depth < 5 && cur; depth++, cur = cur.parentElement) {
      if (cur === document.body || cur === document.documentElement) break;
      const tag = cur.tagName;
      if (tag === 'MAIN' || tag === 'ARTICLE' || tag === 'SECTION') break;
      if (cur.querySelectorAll('pre').length !== 1) break;
      fallbackWrapper = cur;

      const anchor = findHeaderInContainer(cur, preEl);
      if (anchor) {
        return { wrapper: cur, anchorBtn: anchor };
      }
    }
    return { wrapper: fallbackWrapper, anchorBtn: null };
  }

  function findInnerHeaderRow(preEl, anchorBtn) {
    if (!anchorBtn || !preEl.contains(anchorBtn)) return null;
    let cur = anchorBtn;
    while (cur && cur !== preEl && cur.parentElement) {
      const parent = cur.parentElement;
      if (parent !== preEl && !preEl.contains(parent)) break;
      const curRect = cur.getBoundingClientRect();
      // 只有当同级兄弟位于 cur 下方且包含文本时，cur 才是整条头部栏（避免把同排左侧语言名误当成代码正文）
      let hasBelowCodeSibling = false;
      for (const sib of Array.from(parent.children)) {
        if (sib === cur || sib.classList.contains('agy-term-bar')) continue;
        const sibRect = sib.getBoundingClientRect();
        if (
          sibRect.height > 0 &&
          sibRect.top >= curRect.bottom - 4 &&
          (sib.innerText || sib.textContent || '').trim().length > 0
        ) {
          hasBelowCodeSibling = true;
          break;
        }
      }
      if (hasBelowCodeSibling) {
        return { headerRow: cur, container: parent };
      }
      cur = parent;
    }
    return null;
  }

  function extractCleanCodeText(preEl, anchorBtn, detectedLang) {
    // 若存在独立且不包含按钮的 <code> 标签，优先直接读取
    const codeEl = preEl.querySelector('code');
    if (codeEl && !codeEl.querySelector('button') && !codeEl.closest('.agy-term-bar')) {
      const t = (codeEl.innerText || codeEl.textContent || '').trim();
      if (t) return t;
    }

    // 若头部栏嵌套在 <pre> 内部，直接读取与头部栏同级的代码正文兄弟节点（在真实 DOM 上读 innerText 保留完整换行）
    const inner = findInnerHeaderRow(preEl, anchorBtn);
    if (inner) {
      const parts = [];
      for (const child of Array.from(inner.container.childNodes)) {
        if (child === inner.headerRow) continue;
        if (child.nodeType === 1) {
          if (child.classList.contains('agy-term-bar') || child.closest('.agy-term-bar')) continue;
          const txt = child.innerText || child.textContent || '';
          if (txt.trim()) parts.push(txt);
        } else if (child.nodeType === 3) {
          const txt = child.textContent || '';
          if (txt.trim()) parts.push(txt);
        }
      }
      const joined = parts.join('\n').trim();
      if (joined) return joined;
    }

    // 兜底：从完整文本剥离末尾注入按钮文字与首行孤立语言标签
    let raw = (preEl.innerText || preEl.textContent || '').trim();
    const lines = raw.split(/\r?\n/);
    while (lines.length > 0 && /^(?:▶\s*运行|管理员)$/.test(lines[lines.length - 1].trim())) {
      lines.pop();
    }
    if (detectedLang && lines.length > 1 && lines[0].trim().toLowerCase() === detectedLang.toLowerCase()) {
      lines.shift();
    }
    return lines.join('\n').trim();
  }

  function extractCodeBlockInfo(preEl) {
    if (!preEl || preEl.tagName !== 'PRE') return null;
    const { wrapper, anchorBtn } = findCodeBlockHeader(preEl);
    const codeEl = preEl.querySelector('code');

    let lang = '';
    const cls = (((codeEl && codeEl.className) || '') + ' ' + (preEl.className || '')).toLowerCase();
    const m = cls.match(/language-([a-z0-9_-]+)/);
    if (m) lang = m[1];

    // 优先在头部栏内查找语言标签（支持头部栏在 <pre> 内部或外部）
    if (!lang) {
      const inner = findInnerHeaderRow(preEl, anchorBtn);
      const searchRoot = inner ? inner.headerRow : wrapper;
      const candidates = searchRoot.querySelectorAll('span, div, p, code');
      for (const el of candidates) {
        if (!inner && (el === preEl || preEl.contains(el))) continue;
        if (el.closest('button') || el.closest('.agy-term-bar')) continue;
        const t = (el.textContent || '').trim().toLowerCase();
        if (!t || t.length > 40) continue;
        const lm = t.match(/^(powershell|pwsh|ps1|cmd|bat|batch|dos|bash|sh|shell|zsh|console|terminal)\b/);
        if (lm) {
          lang = lm[1];
          break;
        }
      }
    }

    const code = extractCleanCodeText(preEl, anchorBtn, lang);
    if (!code) return null;

    // 内容特征兜底（针对未标语言或特殊渲染的终端命令块）
    if (
      !lang &&
      /^(?:Write-Host|Get-|Set-|New-|Remove-|Invoke-|Start-Process|Stop-Process|echo\s+|cd\s+|dir\b|cls\b|ver\b|taskkill\b|tasklist\b|schtasks\b|winget\b|choco\s+|scoop\s+|git\s+|npm\s+|npx\s+|pnpm\s+|yarn\s+|node\s+|python\s+|py\s+|pip\s+|pip3\s+|uv\s+|docker\s+|kubectl\s+|curl\s+|pwsh\b|powershell\b|cmd\b|ipconfig\b|netstat\b|ping\s+|nslookup\s+|reg\s+|sc\s+|net\s+|gemini-bridge\b)/im.test(
        code
      )
    ) {
      lang =
        /(?:^|\s)(?:echo\s+|ver\b|dir\b|taskkill\s+\/|cmd\.exe|chcp\s+\d+)/im.test(code) &&
        !/Write-Host|\$[A-Za-z_]+/.test(code)
          ? 'cmd'
          : 'powershell';
    }
    return { preEl, code, lang, wrapper, anchorBtn };
  }

  function isTerminalLang(lang) {
    return /^(powershell|pwsh|ps1|cmd|bat|batch|dos|bash|sh|shell|zsh|console|terminal)$/.test(
      String(lang || '').toLowerCase()
    );
  }

  const barMap = new WeakMap();
  const retryCountMap = new WeakMap();

  function buildTermBar(preEl, mode) {
    const bar = document.createElement('div');
    bar.className = 'agy-term-bar ' + (mode === 'inline' ? 'agy-inline' : 'agy-abs');

    const runBtn = document.createElement('button');
    runBtn.type = 'button';
    runBtn.className = 'agy-term-btn';
    runBtn.textContent = '▶ 运行';
    runBtn.title = '在系统终端执行此代码（Shift+点击以管理员身份运行）';
    runBtn.addEventListener('click', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      const latest = extractCodeBlockInfo(preEl);
      if (latest && typeof native.runInTerminal === 'function') {
        void native.runInTerminal({ code: latest.code, lang: latest.lang, admin: Boolean(ev.shiftKey) });
      }
    });

    const adminBtn = document.createElement('button');
    adminBtn.type = 'button';
    adminBtn.className = 'agy-term-btn agy-admin';
    adminBtn.textContent = '管理员';
    adminBtn.title = '以管理员身份在系统终端执行（将弹出 UAC 确认）';
    adminBtn.addEventListener('click', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      const latest = extractCodeBlockInfo(preEl);
      if (latest && typeof native.runInTerminal === 'function') {
        void native.runInTerminal({ code: latest.code, lang: latest.lang, admin: true });
      }
    });

    bar.appendChild(runBtn);
    bar.appendChild(adminBtn);
    return bar;
  }

  function ensureTerminalButton(preEl, allowFallback = false) {
    if (!preEl || preEl.tagName !== 'PRE' || !preEl.isConnected) return;
    const existing = barMap.get(preEl);
    if (existing && existing.isConnected) {
      // 如果之前是绝对定位兜底，现在原生头部按钮出现了，则升级迁移到原生工具栏内
      if (existing.classList.contains('agy-abs')) {
        const { anchorBtn } = findCodeBlockHeader(preEl);
        if (anchorBtn && anchorBtn.parentElement) {
          existing.classList.remove('agy-abs');
          existing.classList.add('agy-inline');
          anchorBtn.parentElement.insertBefore(existing, anchorBtn);
        }
      }
      return;
    }

    const info = extractCodeBlockInfo(preEl);
    if (!info || !isTerminalLang(info.lang)) return;

    const { wrapper, anchorBtn } = info;
    if (anchorBtn && anchorBtn.parentElement) {
      const bar = buildTermBar(preEl, 'inline');
      anchorBtn.parentElement.insertBefore(bar, anchorBtn);
      barMap.set(preEl, bar);
      return;
    }

    // 流式输出刚渲染 <pre> 时原生头部按钮可能尚未就绪：先延迟重试，不急于落入绝对定位兜底
    const tried = retryCountMap.get(preEl) || 0;
    if (!allowFallback && tried < 2) {
      retryCountMap.set(preEl, tried + 1);
      setTimeout(() => ensureTerminalButton(preEl, tried + 1 >= 2), tried === 0 ? 250 : 750);
      return;
    }

    // 兜底：确认无原生顶部按钮时，绝对定位挂载到代码块右上角（留出右侧原生图标宽度）
    if (getComputedStyle(wrapper).position === 'static') {
      wrapper.style.position = 'relative';
    }
    const bar = buildTermBar(preEl, 'abs');
    wrapper.appendChild(bar);
    barMap.set(preEl, bar);
  }

  let scanTimer = null;
  function scheduleCodeBlockScan() {
    if (scanTimer !== null) return;
    scanTimer = setTimeout(() => {
      scanTimer = null;
      const pres = document.querySelectorAll('pre');
      for (const pre of pres) {
        ensureTerminalButton(pre);
      }
    }, 150);
  }

  scheduleCodeBlockScan();
  if (typeof MutationObserver === 'function' && document.documentElement) {
    const observer = new MutationObserver((mutations) => {
      for (const m of mutations) {
        if (m.addedNodes && m.addedNodes.length > 0) {
          scheduleCodeBlockScan();
          break;
        }
      }
    });
    observer.observe(document.documentElement, { childList: true, subtree: true });
  }

  const statCache = new Map();
  async function checkPath(raw) {
    if (!raw || raw.length > 512) return { exists: false };
    if (statCache.has(raw)) return statCache.get(raw);
    if (statCache.size > 400) statCache.clear();
    try {
      const res = await native.statLocalPath(raw);
      statCache.set(raw, res || { exists: false });
      return res || { exists: false };
    } catch {
      return { exists: false };
    }
  }

  function looksLikeLocalPath(txt) {
    if (!txt) return false;
    const s = txt.trim();
    if (s.length < 4 || s.length > 400 || /[\r\n]/.test(s)) return false;
    return /^(?:[A-Za-z]:[\\/]|%[A-Za-z0-9_]+%[\\/]|\\\\[^\\]+\\[^\\]+)/.test(s);
  }

  function extractPathFromElement(node) {
    if (!node || node.nodeType !== 1) return null;
    if (typeof node.getAttribute === 'function') {
      for (const attr of ['href', 'data-href', 'data-uri', 'data-path', 'title', 'aria-label']) {
        const val = (node.getAttribute(attr) || '').trim();
        if (/^file:\/\//i.test(val) || looksLikeLocalPath(val)) {
          return val;
        }
      }
    }
    // 兼容 React 自定义芯片组件（从 __reactProps$... 提取 href/uri/path）
    for (const k of Object.keys(node)) {
      if (k.startsWith('__reactProps$')) {
        const props = node[k];
        if (props && typeof props === 'object') {
          for (const pk of ['href', 'uri', 'path', 'filePath', 'fsPath']) {
            const pv = props[pk];
            if (typeof pv === 'string' && (/^file:\/\//i.test(pv) || looksLikeLocalPath(pv))) {
              return pv;
            }
          }
          if (props.children && typeof props.title === 'string' && looksLikeLocalPath(props.title)) {
            return props.title;
          }
        }
      }
    }
    return null;
  }

  function looksLikeWebUrl(txt) {
    if (!txt) return false;
    const s = txt.trim();
    if (s.length < 8 || s.length > 2048 || /[\s\r\n]/.test(s)) return false;
    return /^https?:\/\/[^\s/$.?#].[^\s]*$/i.test(s);
  }

  function extractWebUrlFromElement(node) {
    if (!node || node.nodeType !== 1) return null;
    if (typeof node.getAttribute === 'function') {
      for (const attr of ['href', 'data-href', 'data-url', 'title']) {
        const val = (node.getAttribute(attr) || '').trim();
        if (looksLikeWebUrl(val)) return val;
      }
    }
    for (const k of Object.keys(node)) {
      if (k.startsWith('__reactProps$')) {
        const props = node[k];
        if (props && typeof props === 'object') {
          for (const pk of ['href', 'url', 'uri']) {
            const pv = props[pk];
            if (typeof pv === 'string' && looksLikeWebUrl(pv)) {
              return pv.trim();
            }
          }
        }
      }
    }
    return null;
  }

  function findTargetFromEvent(e) {
    const pathNodes = typeof e.composedPath === 'function' ? e.composedPath() : [e.target];
    for (const node of pathNodes) {
      if (!node || node.nodeType !== 1) continue;
      if (node.tagName === 'CODE' && !node.closest('pre')) {
        const text = (node.textContent || '').trim();
        if (looksLikeLocalPath(text)) {
          return { kind: 'code-path', raw: text, el: node };
        }
        if (looksLikeWebUrl(text)) {
          return { kind: 'code-url', raw: text, el: node };
        }
      }
      const chipPath = extractPathFromElement(node);
      if (chipPath) {
        return { kind: 'file-link', raw: chipPath, el: node };
      }
      const webUrl = extractWebUrlFromElement(node);
      if (webUrl) {
        return { kind: 'web-link', raw: webUrl, el: node };
      }
    }
    return null;
  }

  document.addEventListener(
    'pointerover',
    (e) => {
      const pathNodes = typeof e.composedPath === 'function' ? e.composedPath() : [e.target];
      for (const node of pathNodes) {
        if (!node || node.nodeType !== 1) continue;
        if (node.tagName === 'PRE') {
          ensureTerminalButton(node);
          break;
        }
        if (node.querySelector && node.querySelectorAll('pre').length === 1) {
          ensureTerminalButton(node.querySelector('pre'));
          break;
        }
      }
      const target = findTargetFromEvent(e);
      if (!target || target.kind !== 'code-path') return;
      if (target.el.dataset.agyLocalChecked === '1') return;
      target.el.dataset.agyLocalChecked = '1';
      void checkPath(target.raw).then((st) => {
        if (st && st.exists) {
          target.el.dataset.agyLocalPath = '1';
          target.el.title = (st.isDirectory ? '左键打开文件夹' : '左键打开文件') + ' | 右键更多操作\n' + st.path;
        }
      });
    },
    { capture: true, passive: true }
  );

  let activeMenuEl = null;
  let activeMenuCleanup = null;

  function closeCustomContextMenu() {
    if (activeMenuCleanup) {
      try {
        activeMenuCleanup();
      } catch {}
      activeMenuCleanup = null;
    }
    if (activeMenuEl && activeMenuEl.parentNode) {
      activeMenuEl.parentNode.removeChild(activeMenuEl);
    }
    activeMenuEl = null;
  }

  function isDarkTheme() {
    try {
      const bg = getComputedStyle(document.body || document.documentElement).backgroundColor || '';
      const m = bg.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
      if (m) {
        const lum = 0.299 * Number(m[1]) + 0.587 * Number(m[2]) + 0.114 * Number(m[3]);
        return lum < 128;
      }
    } catch {}
    return Boolean(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
  }

  const ICONS = {
    sidebar:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2.5"/><line x1="9" y1="3" x2="9" y2="21"/></svg>',
    folder:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6.5A2.5 2.5 0 0 1 5.5 4h4l2 2.5h7A2.5 2.5 0 0 1 21 9v8.5a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17.5z"/></svg>',
    openExt:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M14 4h6v6"/><path d="M10 14L20 4"/><path d="M18 13v5a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h5"/></svg>',
    copy:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>',
    save:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"/><polyline points="17 21 17 13 7 13 7 21"/><polyline points="7 3 7 8 15 8"/></svg>',
    play:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><polygon points="6 4 20 12 6 20 6 4"/></svg>',
    shield:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2l7 4v6c0 5-3.5 8.5-7 10-3.5-1.5-7-5-7-10V6l7-4z"/></svg>',
  };

  function showCustomContextMenu(clientX, clientY, items) {
    closeCustomContextMenu();
    const menu = document.createElement('div');
    menu.className = 'agy-ctx-menu' + (isDarkTheme() ? ' agy-ctx-dark' : '');

    for (const item of items) {
      if (item.type === 'separator') {
        const sep = document.createElement('div');
        sep.className = 'agy-ctx-sep';
        menu.appendChild(sep);
        continue;
      }
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'agy-ctx-item';

      const iconWrap = document.createElement('span');
      iconWrap.className = 'agy-ctx-icon';
      if (item.iconDataUrl) {
        const img = document.createElement('img');
        img.src = item.iconDataUrl;
        img.alt = '';
        iconWrap.appendChild(img);
      } else if (item.icon && ICONS[item.icon]) {
        iconWrap.innerHTML = ICONS[item.icon];
      }

      const labelSpan = document.createElement('span');
      labelSpan.className = 'agy-ctx-label';
      labelSpan.textContent = item.label;

      btn.appendChild(iconWrap);
      btn.appendChild(labelSpan);
      btn.addEventListener('click', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        closeCustomContextMenu();
        if (typeof item.onClick === 'function') {
          void item.onClick();
        }
      });
      menu.appendChild(btn);
    }

    document.body.appendChild(menu);
    activeMenuEl = menu;

    const rect = menu.getBoundingClientRect();
    const left = Math.max(8, Math.min(clientX, window.innerWidth - rect.width - 8));
    const top = Math.max(8, Math.min(clientY, window.innerHeight - rect.height - 8));
    menu.style.left = left + 'px';
    menu.style.top = top + 'px';

    const onDown = (ev) => {
      if (!menu.contains(ev.target)) closeCustomContextMenu();
    };
    const onKey = (ev) => {
      if (ev.key === 'Escape') closeCustomContextMenu();
    };
    const onScrollOrBlur = () => closeCustomContextMenu();

    setTimeout(() => {
      window.addEventListener('mousedown', onDown, true);
      window.addEventListener('contextmenu', onDown, true);
      window.addEventListener('keydown', onKey, true);
      window.addEventListener('wheel', onScrollOrBlur, true);
      window.addEventListener('blur', onScrollOrBlur);
    }, 0);

    activeMenuCleanup = () => {
      window.removeEventListener('mousedown', onDown, true);
      window.removeEventListener('contextmenu', onDown, true);
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('wheel', onScrollOrBlur, true);
      window.removeEventListener('blur', onScrollOrBlur);
    };
  }

  let swallowNextClick = false;
  let bypassNextClick = false;

  document.addEventListener(
    'mousedown',
    (e) => {
      if (e.button !== 0 || !(e.altKey || e.ctrlKey)) return;
      const target = findTargetFromEvent(e);
      if (!target) return;
      swallowNextClick = true;
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      if (target.kind === 'web-link' || target.kind === 'code-url') {
        if (typeof native.openExternalUrl === 'function') {
          void native.openExternalUrl(target.raw);
        }
        return;
      }
      void checkPath(target.raw).then((st) => {
        if (st && st.exists) {
          void native.openLocalPath(st.path);
        }
      });
    },
    true
  );

  document.addEventListener(
    'click',
    (e) => {
      if (bypassNextClick) {
        bypassNextClick = false;
        return;
      }
      if (swallowNextClick) {
        swallowNextClick = false;
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        return;
      }
      if (e.button !== 0) return;
      const sel = window.getSelection && window.getSelection();
      if (sel && sel.toString().length > 0) return;
      const target = findTargetFromEvent(e);
      if (!target) return;

      if (target.kind === 'file-link') {
        if (e.altKey || e.ctrlKey) {
          e.preventDefault();
          e.stopPropagation();
          e.stopImmediatePropagation();
          void native.openLocalPath(target.raw);
        }
        return;
      }

      if (target.kind === 'code-path') {
        void checkPath(target.raw).then((st) => {
          if (st && st.exists) {
            void native.openLocalPath(st.path);
          }
        });
      }
    },
    true
  );

  document.addEventListener(
    'contextmenu',
    (e) => {
      const menuX = e.clientX;
      const menuY = e.clientY;
      const target = findTargetFromEvent(e);
      if (target) {
        if (target.kind === 'web-link' || target.kind === 'code-url') {
          e.preventDefault();
          e.stopPropagation();
          e.stopImmediatePropagation();
          const items = [
            {
              label: '外部浏览器打开',
              icon: 'openExt',
              onClick: () => {
                if (typeof native.openExternalUrl === 'function') {
                  return native.openExternalUrl(target.raw);
                }
                window.open(target.raw, '_blank', 'noopener,noreferrer');
              },
            },
            {
              label: '复制链接地址',
              icon: 'copy',
              onClick: async () => {
                try {
                  await navigator.clipboard.writeText(target.raw);
                } catch {}
              },
            },
          ];
          showCustomContextMenu(menuX, menuY, items);
          return;
        }

        // 同步阶段立即阻止默认菜单，防止 await 期间原生右键菜单提前弹出
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        void checkPath(target.raw).then(async (st) => {
          if (!st || !st.exists) return;
          let meta = null;
          if (typeof native.getFileMeta === 'function') {
            try {
              meta = await native.getFileMeta(st.path);
            } catch {}
          }
          const items = [];
          if (target.kind === 'file-link' && !st.isDirectory) {
            items.push({
              label: '在侧边栏打开',
              icon: 'sidebar',
              onClick: () => {
                bypassNextClick = true;
                if (target.el && typeof target.el.click === 'function') {
                  target.el.click();
                }
              },
            });
          }
          if (st.isDirectory) {
            items.push({
              label: '打开文件夹',
              icon: 'folder',
              onClick: () => native.openLocalPath(st.path),
            });
            items.push({
              label: '在文件夹显示',
              icon: 'openExt',
              onClick: () => native.revealLocalPath(st.path),
            });
            items.push({
              label: '复制文件夹路径',
              icon: 'copy',
              onClick: async () => {
                try {
                  await navigator.clipboard.writeText(st.path);
                } catch {}
              },
            });
          } else {
            items.push({
              label: '在文件夹显示',
              icon: 'folder',
              onClick: () => native.revealLocalPath(st.path),
            });
            const appName = meta && meta.appName ? meta.appName : '';
            items.push({
              label: appName ? '用 ' + appName + ' 打开' : '用默认程序打开',
              icon: 'openExt',
              iconDataUrl: meta && meta.iconDataUrl ? meta.iconDataUrl : '',
              onClick: () => native.openLocalPath(st.path),
            });
            items.push({
              label: '复制文件路径',
              icon: 'copy',
              onClick: async () => {
                try {
                  await navigator.clipboard.writeText(st.path);
                } catch {}
              },
            });
            if (typeof native.saveLocalPathAs === 'function') {
              items.push({
                label: '另存为...',
                icon: 'save',
                onClick: () => native.saveLocalPathAs(st.path),
              });
            }
          }
          showCustomContextMenu(menuX, menuY, items);
        });
        return;
      }

      // 代码块右键菜单：在系统终端执行 / 以管理员身份执行 / 复制代码
      const el = e.target && e.target.nodeType === 1 ? e.target : null;
      const preEl = el ? el.closest('pre') : null;
      if (preEl && typeof native.runInTerminal === 'function') {
        const info = extractCodeBlockInfo(preEl);
        if (info) {
          e.preventDefault();
          e.stopPropagation();
          e.stopImmediatePropagation();
          const selText = (window.getSelection && window.getSelection().toString()) || '';
          const items = [
            {
              label: '在系统终端执行',
              icon: 'play',
              onClick: () => native.runInTerminal({ code: info.code, lang: info.lang, admin: false }),
            },
            {
              label: '以管理员身份执行',
              icon: 'shield',
              onClick: () => native.runInTerminal({ code: info.code, lang: info.lang, admin: true }),
            },
            { type: 'separator' },
            {
              label: selText ? '复制选中内容' : '复制整段代码',
              icon: 'copy',
              onClick: async () => {
                try {
                  await navigator.clipboard.writeText(selText || info.code);
                } catch {}
              },
            },
          ];
          showCustomContextMenu(menuX, menuY, items);
          return;
        }
      }

      // 空白位置屏蔽默认“复制”右键菜单：保留输入框内与有划选文本时的右键菜单
      const isEditable = el && (el.closest('input, textarea, [contenteditable="true"]') || el.isContentEditable);
      const hasSelection = !!(window.getSelection && window.getSelection().toString().trim().length > 0);
      if (!isEditable && !hasSelection) {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
      }
    },
    true
  );
}

function buildClientScript() {
  return `(${__agyPathOpenerClient.toString()})();`;
}

function buildPreloadRendererInjection() {
  const clientScript = buildClientScript();

  return `${PRELOAD_INJECT_START}
;(function () {
  try {
    const run = () => {
      try {
        void electron_1.webFrame.executeJavaScript(${JSON.stringify(clientScript)}).catch((err) => {
          console.error('[AGY-PathOpener] ClientExecError:', err);
        });
      } catch (err) {
        console.error('[AGY-PathOpener] WebFrameError:', err);
      }
    };
    if (typeof document !== 'undefined') {
      if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', run, { once: true });
      } else {
        run();
      }
      window.addEventListener('load', run, { once: true });
    }
  } catch (e) {
    console.error('[AGY-PathOpener] Injection Error:', e);
  }
})();
${PRELOAD_INJECT_END}
`;
}

function patchPreload(raw) {
  let text = stripBlock(raw, PRELOAD_INJECT_START, PRELOAD_INJECT_END);
  if (!text.includes(PRELOAD_API_MARKER)) {
    const apiAnchor = '    revealInFilePicker: (path) => electron_1.ipcRenderer.invoke(\'shell:reveal-in-file-picker\', path),';
    const idx = text.indexOf(apiAnchor);
    if (idx === -1) {
      throw new Error('未在 dist/preload.js 中找到 revealInFilePicker 锚点');
    }
    const extraApi = [
      apiAnchor,
      '    statLocalPath: (p) => electron_1.ipcRenderer.invoke(\'path-opener:stat\', p),',
      '    openLocalPath: (p) => electron_1.ipcRenderer.invoke(\'path-opener:open\', p),',
      '    revealLocalPath: (p) => electron_1.ipcRenderer.invoke(\'path-opener:reveal\', p),',
    ].join('\n');
    text = text.slice(0, idx) + extraApi + text.slice(idx + apiAnchor.length);
  }
  if (!text.includes('runInTerminal:')) {
    const runAnchor = '    revealLocalPath: (p) => electron_1.ipcRenderer.invoke(\'path-opener:reveal\', p),';
    const rIdx = text.indexOf(runAnchor);
    if (rIdx !== -1) {
      text =
        text.slice(0, rIdx + runAnchor.length) +
        '\n    runInTerminal: (payload) => electron_1.ipcRenderer.invoke(\'path-opener:run-in-terminal\', payload),' +
        text.slice(rIdx + runAnchor.length);
    }
  }
  if (!text.includes('saveLocalPathAs:')) {
    const metaAnchor = '    runInTerminal: (payload) => electron_1.ipcRenderer.invoke(\'path-opener:run-in-terminal\', payload),';
    const mIdx = text.indexOf(metaAnchor);
    if (mIdx !== -1) {
      text =
        text.slice(0, mIdx + metaAnchor.length) +
        '\n    getFileMeta: (p) => electron_1.ipcRenderer.invoke(\'path-opener:file-meta\', p),' +
        '\n    saveLocalPathAs: (p) => electron_1.ipcRenderer.invoke(\'path-opener:save-as\', p),' +
        text.slice(mIdx + metaAnchor.length);
    }
  }
  if (!text.includes('openExternalUrl:')) {
    const extAnchor = '    saveLocalPathAs: (p) => electron_1.ipcRenderer.invoke(\'path-opener:save-as\', p),';
    const eIdx = text.indexOf(extAnchor);
    if (eIdx !== -1) {
      text =
        text.slice(0, eIdx + extAnchor.length) +
        '\n    openExternalUrl: (u) => electron_1.ipcRenderer.invoke(\'path-opener:open-external\', u),' +
        text.slice(eIdx + extAnchor.length);
    }
  }
  return text + '\n' + buildPreloadRendererInjection();
}

function resolveAsarPath(argv) {
  const idx = argv.indexOf('--asar');
  if (idx !== -1 && argv[idx + 1]) {
    return path.resolve(argv[idx + 1]);
  }
  const eqArg = argv.find((a) => a.startsWith('--asar='));
  if (eqArg) {
    return path.resolve(eqArg.slice('--asar='.length));
  }
  return DEFAULT_ASAR;
}

function sleepMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function isAntigravityRunning() {
  try {
    const out = execSync('tasklist /NH', { encoding: 'utf8' });
    return /^(?:Antigravity|language_server)\.exe\b/im.test(out);
  } catch {
    return false;
  }
}

function waitEnter(promptText) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(promptText, () => {
      rl.close();
      resolve();
    });
  });
}

async function ensureAntigravityClosed(args) {
  if (!isAntigravityRunning()) return;
  if (args.has('--interactive') && !args.has('--kill')) {
    console.log('\n[提示] 检测到 Antigravity 相关进程（Antigravity.exe / language_server.exe）仍在运行。');
    await waitEnter('请先保存工作后按 Enter 自动结束相关进程并继续（直接关闭窗口可取消）...');
  } else if (!args.has('--kill')) {
    throw new Error('检测到 Antigravity 相关进程仍在运行，请先完全退出后再执行补丁（或附加 --kill 参数自动结束）！');
  }
  console.log('正在结束 Antigravity 相关进程树...');
  for (const img of ['Antigravity.exe', 'language_server.exe']) {
    try {
      execSync(`taskkill /F /T /IM ${img}`, { stdio: 'ignore' });
    } catch {}
  }
  for (let i = 0; i < 15; i++) {
    if (!isAntigravityRunning()) break;
    sleepMs(400);
  }
  sleepMs(600);
}

function replaceFileWithRetry(tmpPath, targetPath) {
  let lastErr;
  for (let i = 0; i < 10; i++) {
    try {
      fs.renameSync(tmpPath, targetPath);
      return;
    } catch (err) {
      lastErr = err;
      if (err && (err.code === 'EPERM' || err.code === 'EBUSY' || err.code === 'EACCES')) {
        sleepMs(500);
        continue;
      }
      throw err;
    }
  }
  // renameSync 被安全软件或目录锁拦截时，尝试原地覆盖写入
  try {
    fs.copyFileSync(tmpPath, targetPath);
    try { fs.unlinkSync(tmpPath); } catch {}
    return;
  } catch (copyErr) {
    lastErr = copyErr;
  }
  throw new Error(
    `无法写入 ${targetPath}（${lastErr?.code || 'EPERM'}）。请打开任务管理器确认所有 Antigravity / language_server 进程均已结束，或暂时放行杀毒软件拦截后重试。`
  );
}

async function main() {
  const argv = process.argv.slice(2);
  const args = new Set(argv);
  const asarPath = resolveAsarPath(argv);
  if (!fs.existsSync(asarPath)) {
    throw new Error(`未找到 app.asar: ${asarPath}`);
  }
  const backupPath = `${asarPath}.pre-path-opener.bak`;

  if (args.has('--restore')) {
    if (!fs.existsSync(backupPath)) {
      throw new Error(`未找到备份文件: ${backupPath}`);
    }
    await ensureAntigravityClosed(args);
    fs.copyFileSync(backupPath, asarPath);
    console.log('已成功从备份还原 app.asar');
    return;
  }

  const parsed = parseAsar(asarPath);
  const ipcOrig = readAsarText(asarPath, parsed, 'dist/ipcHandlers.js');
  const preloadOrig = readAsarText(asarPath, parsed, 'dist/preload.js');

  const ipcPatched = patchIpcHandlers(ipcOrig);
  const preloadPatched = patchPreload(preloadOrig);

  // 打包前先用 V8 编译校验三份脚本语法（含渲染端注入脚本），杜绝 SyntaxError
  new vm.Script(ipcPatched, { filename: 'dist/ipcHandlers.js' });
  new vm.Script(preloadPatched, { filename: 'dist/preload.js' });
  new vm.Script(buildClientScript(), { filename: 'renderer-client.js' });

  const replacements = new Map([
    ['dist/ipcHandlers.js', Buffer.from(ipcPatched, 'utf8')],
    ['dist/preload.js', Buffer.from(preloadPatched, 'utf8')],
  ]);

  if (args.has('--dry-run')) {
    const tmpOut = path.join(path.dirname(asarPath), 'app.asar.path-opener-dryrun.tmp');
    rebuildAsar(asarPath, tmpOut, replacements);
    const verifyParsed = parseAsar(tmpOut);
    const vPreload = readAsarText(tmpOut, verifyParsed, 'dist/preload.js');
    const vIpc = readAsarText(tmpOut, verifyParsed, 'dist/ipcHandlers.js');
    fs.unlinkSync(tmpOut);
    if (!vPreload.includes(PRELOAD_INJECT_START) || !vIpc.includes(IPC_MARKER_START)) {
      throw new Error('dry-run 校验失败：注入标记缺失');
    }
    console.log(`dry-run 校验通过！ipcHandlers: ${ipcOrig.length} -> ${vIpc.length}, preload: ${preloadOrig.length} -> ${vPreload.length}`);
    return;
  }

  await ensureAntigravityClosed(args);

  if (!fs.existsSync(backupPath)) {
    fs.copyFileSync(asarPath, backupPath);
    console.log(`已创建备份: ${backupPath}`);
  }

  const tmpOut = `${asarPath}.path-opener.tmp`;
  rebuildAsar(asarPath, tmpOut, replacements);
  replaceFileWithRetry(tmpOut, asarPath);
  console.log('补丁已成功写入 app.asar！现在可以重新启动 Antigravity。');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
