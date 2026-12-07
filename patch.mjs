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
        s = s.replace(/#L\\d+(?:-L?\\d+)?$/i, '').replace(/^(?:[A-Za-z]:)?[^:]+\\K:\\d+(?::\\d+)?$/, '');
        // 兼容 JS 无 \\K，稳妥剥离 Windows 路径末尾 :line(:col)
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
    localOnly('path-opener:run-in-terminal', (_event, payload) => {
        if (!payload || typeof payload.code !== 'string') return { ok: false, error: '无效命令内容' };
        const code = payload.code.replace(/\\r?\\n/g, '\\r\\n').trim();
        if (!code) return { ok: false, error: '命令内容为空' };
        const lang = String(payload.lang || '').toLowerCase();
        const admin = Boolean(payload.admin);
        const isCmd = /^(cmd|bat|dos)$/.test(lang);
        const stamp = Date.now() + '-' + Math.random().toString(36).slice(2, 7);
        try {
            if (process.platform === 'win32') {
                if (isCmd) {
                    const tmpFile = __agyPath.join(__agyOs.tmpdir(), 'agy-run-' + stamp + '.cmd');
                    const cmdBody = '@echo off\\r\\nchcp 65001 >nul\\r\\n' + code + '\\r\\n';
                    __agyFs.writeFileSync(tmpFile, cmdBody, 'utf8');
                    if (admin) {
                        const psCmd = "Start-Process cmd.exe -Verb RunAs -ArgumentList '/k', $env:AGY_RUN_FILE";
                        __agyCp.spawn('powershell.exe', ['-NoProfile', '-WindowStyle', 'Hidden', '-Command', psCmd], {
                            detached: true,
                            stdio: 'ignore',
                            windowsHide: true,
                            env: Object.assign({}, process.env, { AGY_RUN_FILE: tmpFile }),
                        }).unref();
                    } else {
                        __agyCp.spawn('cmd.exe', ['/c', 'start', '""', 'cmd.exe', '/k', tmpFile], {
                            detached: true,
                            stdio: 'ignore',
                            windowsHide: false,
                        }).unref();
                    }
                    return { ok: true, file: tmpFile, shell: 'cmd', admin };
                } else {
                    const tmpFile = __agyPath.join(__agyOs.tmpdir(), 'agy-run-' + stamp + '.ps1');
                    // PowerShell 5.1 需要 UTF-8 BOM 才能正确识别脚本里的中文
                    const psBody = '\\uFEFF' + code + '\\r\\n';
                    __agyFs.writeFileSync(tmpFile, psBody, 'utf8');
                    if (admin) {
                        const psCmd = "Start-Process powershell.exe -Verb RunAs -ArgumentList '-NoExit','-ExecutionPolicy','Bypass','-File', $env:AGY_RUN_FILE";
                        __agyCp.spawn('powershell.exe', ['-NoProfile', '-WindowStyle', 'Hidden', '-Command', psCmd], {
                            detached: true,
                            stdio: 'ignore',
                            windowsHide: true,
                            env: Object.assign({}, process.env, { AGY_RUN_FILE: tmpFile }),
                        }).unref();
                    } else {
                        __agyCp.spawn('cmd.exe', ['/c', 'start', '""', 'powershell.exe', '-NoExit', '-ExecutionPolicy', 'Bypass', '-File', tmpFile], {
                            detached: true,
                            stdio: 'ignore',
                            windowsHide: false,
                        }).unref();
                    }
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

function buildPreloadRendererInjection() {
  const clientScript = `(() => {
  if (window.__agyPathOpenerInstalled) return;
  window.__agyPathOpenerInstalled = true;

  const native = window.electronNative;
  if (!native || typeof native.statLocalPath !== 'function') return;

  const style = document.createElement('style');
  style.id = 'agy-path-opener-style';
  style.textContent = \`
    code[data-agy-local-path="1"] {
      cursor: pointer !important;
      text-decoration: underline dotted rgba(128, 128, 128, 0.55) !important;
      text-underline-offset: 2px !important;
      transition: background-color 0.15s ease;
    }
    code[data-agy-local-path="1"]:hover {
      background-color: rgba(59, 130, 246, 0.14) !important;
    }
    .agy-term-bar {
      position: absolute;
      top: 6px;
      right: 74px;
      z-index: 20;
      display: inline-flex;
      align-items: center;
      gap: 4px;
      opacity: 0;
      pointer-events: none;
      transition: opacity 0.15s ease;
    }
    pre:hover .agy-term-bar,
    .agy-term-host:hover > .agy-term-bar,
    .agy-term-bar:focus-within {
      opacity: 1;
      pointer-events: auto;
    }
    .agy-term-btn {
      appearance: none;
      border: 1px solid rgba(128, 128, 128, 0.35);
      background: rgba(30, 41, 59, 0.88);
      color: #f8fafc;
      font-size: 11px;
      line-height: 1.2;
      padding: 3px 7px;
      border-radius: 5px;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 3px;
      backdrop-filter: blur(4px);
    }
    .agy-term-btn:hover {
      background: rgba(37, 99, 235, 0.92);
      border-color: rgba(96, 165, 250, 0.7);
    }
    .agy-term-btn.agy-admin:hover {
      background: rgba(217, 119, 6, 0.92);
      border-color: rgba(251, 191, 36, 0.75);
    }
  \`;
  (document.head || document.documentElement).appendChild(style);

  function extractCodeBlockInfo(preEl) {
    if (!preEl || preEl.tagName !== 'PRE') return null;
    const codeEl = preEl.querySelector('code') || preEl;
    const code = (codeEl.innerText || codeEl.textContent || '').trim();
    if (!code) return null;

    let lang = '';
    const cls = ((codeEl.className || '') + ' ' + (preEl.className || '')).toLowerCase();
    const m = cls.match(/language-([a-z0-9_-]+)/);
    if (m) lang = m[1];

    // 向上最多查找 3 层容器，匹配头部栏中的语言标记（避免仅取第一个 div 漏掉或混入按钮文字）
    if (!lang) {
      let cur = preEl.parentElement;
      for (let depth = 0; depth < 3 && cur; depth++, cur = cur.parentElement) {
        const candidates = cur.querySelectorAll('span, div, p, code');
        for (const el of candidates) {
          if (el === preEl || preEl.contains(el)) continue;
          const t = (el.textContent || '').trim().toLowerCase();
          if (!t || t.length > 40) continue;
          const lm = t.match(/^(powershell|pwsh|ps1|cmd|bat|dos|bash|sh|shell|zsh|console|terminal)\b/);
          if (lm) {
            lang = lm[1];
            break;
          }
        }
        if (lang) break;
      }
    }

    // 内容特征兜底（针对未标语言或特殊渲染的终端命令块）
    if (!lang && /^(?:Write-Host|Get-|Set-|New-|Remove-|Invoke-|Start-Process|echo\s+|cd\s+|dir\b|cls\b|ver\b|taskkill\b|schtasks\b|winget\b|git\s+|npm\s+|npx\s+|node\s+|python\s+|pip\s+|gemini-bridge\b)/im.test(code)) {
      lang = /(?:^|\s)(?:echo\s+|ver\b|dir\b|taskkill\s+\/|cmd\.exe)/im.test(code) && !/Write-Host|\$[A-Za-z_]+/.test(code) ? 'cmd' : 'powershell';
    }
    return { preEl, code, lang };
  }

  function isTerminalLang(lang) {
    return /^(powershell|pwsh|ps1|cmd|bat|dos|bash|sh|shell|zsh|console|terminal)$/.test(String(lang || '').toLowerCase());
  }

  function ensureTerminalButton(preEl) {
    if (!preEl || preEl.dataset.agyTermAttached === '1') return;
    const info = extractCodeBlockInfo(preEl);
    if (!info || !isTerminalLang(info.lang)) return;
    preEl.dataset.agyTermAttached = '1';

    let host = preEl;
    let cur = preEl.parentElement;
    for (let depth = 0; depth < 2 && cur; depth++, cur = cur.parentElement) {
      if (cur.querySelector('button')) {
        host = cur;
        break;
      }
    }
    if (getComputedStyle(host).position === 'static') {
      host.style.position = 'relative';
    }
    host.classList.add('agy-term-host');

    const bar = document.createElement('div');
    bar.className = 'agy-term-bar';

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
    host.appendChild(bar);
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
    if (s.length < 4 || s.length > 400 || /[\\r\\n]/.test(s)) return false;
    return /^(?:[A-Za-z]:[\\\\/]|%[A-Za-z0-9_]+%[\\\\/]|\\\\\\\\[^\\\\]+\\\\[^\\\\]+)/.test(s);
  }

  function extractPathFromElement(node) {
    if (!node || node.nodeType !== 1) return null;
    if (typeof node.getAttribute === 'function') {
      for (const attr of ['href', 'data-href', 'data-uri', 'data-path', 'title', 'aria-label']) {
        const val = (node.getAttribute(attr) || '').trim();
        if (/^file:\\/\\//i.test(val) || looksLikeLocalPath(val)) {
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
            if (typeof pv === 'string' && (/^file:\\/\\//i.test(pv) || looksLikeLocalPath(pv))) {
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

  function findTargetFromEvent(e) {
    const pathNodes = typeof e.composedPath === 'function' ? e.composedPath() : [e.target];
    for (const node of pathNodes) {
      if (!node || node.nodeType !== 1) continue;
      if (node.tagName === 'CODE' && !node.closest('pre')) {
        const text = (node.textContent || '').trim();
        if (looksLikeLocalPath(text)) {
          return { kind: 'code-path', raw: text, el: node };
        }
      }
      const chipPath = extractPathFromElement(node);
      if (chipPath) {
        return { kind: 'file-link', raw: chipPath, el: node };
      }
    }
    return null;
  }

  document.addEventListener('pointerenter', (e) => {
    const pathNodes = typeof e.composedPath === 'function' ? e.composedPath() : [e.target];
    for (const node of pathNodes) {
      if (node && node.nodeType === 1 && node.tagName === 'PRE') {
        ensureTerminalButton(node);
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
        target.el.title = (st.isDirectory ? '左键打开文件夹' : '左键打开文件') + ' | 右键更多操作\\n' + st.path;
      }
    });
  }, { capture: true, passive: true });

  let swallowNextClick = false;

  document.addEventListener('mousedown', (e) => {
    if (e.button !== 0 || !(e.altKey || e.ctrlKey)) return;
    const target = findTargetFromEvent(e);
    if (!target) return;
    swallowNextClick = true;
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
    void checkPath(target.raw).then((st) => {
      if (st && st.exists) {
        void native.openLocalPath(st.path);
      }
    });
  }, true);

  document.addEventListener('click', (e) => {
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
  }, true);

  document.addEventListener('contextmenu', (e) => {
    const target = findTargetFromEvent(e);
    if (target) {
      // 同步阶段立即阻止默认菜单，防止 await 期间原生右键菜单提前弹出
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      void checkPath(target.raw).then(async (st) => {
        if (!st || !st.exists) return;
        const items = [
          { id: 'open', label: st.isDirectory ? '打开文件夹' : '用默认程序打开文件' },
          { id: 'reveal', label: '在资源管理器中定位' },
          { type: 'separator' },
          { id: 'copy', label: '复制完整路径' },
        ];
        const picked = await native.showContextMenu(items);
        if (picked === 'open') {
          await native.openLocalPath(st.path);
        } else if (picked === 'reveal') {
          await native.revealLocalPath(st.path);
        } else if (picked === 'copy') {
          try {
            await navigator.clipboard.writeText(st.path);
          } catch {}
        }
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
          { id: 'run', label: '▶ 在系统终端执行' },
          { id: 'run-admin', label: '🛡️ 以管理员身份在终端执行' },
          { type: 'separator' },
          { id: 'copy-code', label: selText ? '复制选中内容' : '复制整段代码' },
        ];
        void native.showContextMenu(items).then(async (picked) => {
          if (picked === 'run') {
            await native.runInTerminal({ code: info.code, lang: info.lang, admin: false });
          } else if (picked === 'run-admin') {
            await native.runInTerminal({ code: info.code, lang: info.lang, admin: true });
          } else if (picked === 'copy-code') {
            try {
              await navigator.clipboard.writeText(selText || info.code);
            } catch {}
          }
        });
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
  }, true);
})();`;

  return `${PRELOAD_INJECT_START}
;(function () {
  try {
    const run = () => {
      try {
        void electron_1.webFrame.executeJavaScript(${JSON.stringify(clientScript)}).catch(() => {});
      } catch {}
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

  // 打包前先用 V8 编译校验两份脚本语法，杜绝 SyntaxError
  new vm.Script(ipcPatched, { filename: 'dist/ipcHandlers.js' });
  new vm.Script(preloadPatched, { filename: 'dist/preload.js' });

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
