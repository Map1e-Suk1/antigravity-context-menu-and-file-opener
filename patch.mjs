import fs from 'node:fs';
import path from 'node:path';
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
  \`;
  (document.head || document.documentElement).appendChild(style);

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

    // 空白位置屏蔽默认“复制”右键菜单：保留输入框内与有划选文本时的右键菜单
    const el = e.target && e.target.nodeType === 1 ? e.target : null;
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

function main() {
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
    fs.copyFileSync(backupPath, asarPath);
    console.log('已成功从备份还原 app.asar');
    return;
  }

  const parsed = parseAsar(asarPath);
  const ipcOrig = readAsarText(asarPath, parsed, 'dist/ipcHandlers.js');
  const preloadOrig = readAsarText(asarPath, parsed, 'dist/preload.js');

  const ipcPatched = patchIpcHandlers(ipcOrig);
  const preloadPatched = patchPreload(preloadOrig);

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

  // 检查 Antigravity 进程是否在运行
  try {
    const out = execSync('tasklist /FI "IMAGENAME eq Antigravity.exe" /NH', { encoding: 'utf8' });
    if (/Antigravity\.exe/i.test(out)) {
      throw new Error('检测到 Antigravity.exe 正在运行，请先完全退出 Antigravity 后再执行补丁！');
    }
  } catch (err) {
    if (err.message.includes('检测到 Antigravity.exe')) throw err;
  }

  if (!fs.existsSync(backupPath)) {
    fs.copyFileSync(asarPath, backupPath);
    console.log(`已创建备份: ${backupPath}`);
  }

  const tmpOut = `${asarPath}.path-opener.tmp`;
  rebuildAsar(asarPath, tmpOut, replacements);
  fs.renameSync(tmpOut, asarPath);
  console.log('补丁已成功写入 app.asar！现在可以重新启动 Antigravity。');
}

main();
