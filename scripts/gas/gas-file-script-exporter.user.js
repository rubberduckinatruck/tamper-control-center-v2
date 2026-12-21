// ==UserScript==
// @name GAS File Script Exporter
// @namespace https://tampermonkey.net/
// @version 2.0.0
// @description Export every file in an Apps Script project as one zip with original file names. Reads the project source from the editor's page data (fresh copy at export time), with an editor-click fallback, a stale-file guard, and an export report.
// @author you
//
// @cc-id gas-file-script-exporter
// @cc-display-name Google Apps Script File Exporter
// @cc-category google-apps-script
// @cc-role development
// @cc-status live
// @cc-tags google, apps script, exporter, backup, development, zip
//
// @match https://script.google.com/*/home/projects/*/edit
// @match https://script.google.com/home/projects/*/edit
// @match https://script.google.com/u/0/home/projects/*
// @grant unsafeWindow
// @run-at document-idle
// @noframes
//
// @updateURL RAW-GITHUB-URL/scripts/google-apps-script/file-script-exporter.user.js
// @downloadURL RAW-GITHUB-URL/scripts/google-apps-script/file-script-exporter.user.js
//
// ==/UserScript==

(function () {
  'use strict';

  // Run only in top window
  if (window.top !== window.self) return;

  const SCRIPT_VERSION = '2.0.0';
  const W = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;

  // ------------------------------ Selectors ------------------------------
  const FILE_LISTBOX_SEL = 'ul[role="listbox"][aria-label="Project files"]';
  const FILE_ITEM_SEL = `${FILE_LISTBOX_SEL} > li[role="option"]`;
  const FILE_NAME_SEL = 'span[jsname="K4r5Ff"]';
  const SAVE_BTN_SEL = 'button[aria-label="Save project to Drive"]';
  const EDITOR_URI_SEL = '[data-uri^="file:///"]';
  const MONACO_EDITOR_SEL = '.monaco-editor';
  const MONACO_VIEWLINES_SEL = '.monaco-editor .view-lines .view-line';
  const MONACO_LINE_NUMBERS_SEL = '.monaco-editor .line-numbers';
  const MONACO_VSCROLL_SEL = '.monaco-editor .scrollbar.vertical';

  // ------------------------------ Constants ------------------------------
  const ILLEGAL_CHARS = /[\\:*?"<>|\u0000-\u001f]/g;
  const TYPE_EXT = { 1: 'gs', 2: 'html', 3: 'json' };
  const DUP_SEP = '_v';
  const ZIP_MIME = 'application/zip';
  const REPORT_FILENAME = '_export_report.txt';
  const TITLE_SUFFIX_RX = /\s*-\s*(Project Editor\s*-\s*)?Apps Script\s*$/i;
  const SCOPE_PREFIX = 'https://www.googleapis.com/auth/';
  const DEFAULT_ZIP_NAME = 'apps-script-project';

  const BTN_ID = 'tm-export-gas-button';
  const PANEL_ID = 'tm-export-gas-panel';
  const PROGRESS_BAR_ID = 'tm-export-gas-progress';
  const LOG_ID = 'tm-export-gas-log';
  const CONTROLS_ROW_ID = 'tm-export-gas-controls';
  const OPTIONS_ROW_ID = 'tm-export-gas-options';
  const FORCE_TXT_CHECKBOX_ID = 'tm-export-gas-force-txt';
  const FORCE_TXT_STORAGE_KEY = 'tm_gas_export_force_txt';

  // Tunables
  const TUNABLES = {
    FETCH_TIMEOUT_MS: 15000,
    MODEL_SWAP_TIMEOUT_MS: 3800,
    ROW_SELECT_TIMEOUT_MS: 1500,
    STALE_RETRY_MAX: 1,
    PRE_CLICK_DELAY_MS: 50,
    POST_CLICK_DELAY_MS: 160,
    RETRY_DELAY_MS: 180,
    SWEEP_STEP_FRACTION: 0.85
  };

  // ------------------------------- State ---------------------------------
  W.__GAS_EXPORTER_STATE__ = { stopRequested: false, running: false };
  const state = W.__GAS_EXPORTER_STATE__;

  // ------------------------------ Utilities ------------------------------
  const sleep = (ms) => new Promise((res) => setTimeout(res, ms));

  function sanitizeSegment(name) {
    const clean = String(name ?? '')
      .replace(ILLEGAL_CHARS, '_')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/[. ]+$/, '');
    return clean === '.' || clean === '..' ? '' : clean;
  }

  // Keeps "/" as a folder separator; drops empty, "." and ".." segments (zip-slip guard).
  function sanitizePath(name) {
    return String(name ?? '')
      .split('/')
      .map(sanitizeSegment)
      .filter(Boolean)
      .join('/');
  }

  function sanitizeZipName(name) {
    return String(name ?? '')
      .replace(/\.zip$/i, '')
      .replace(/[^\p{L}\p{N} ._()-]/gu, '')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/^[. ]+|[. ]+$/g, '');
  }

  function lastSegment(path) {
    const idx = path.lastIndexOf('/');
    return idx >= 0 ? path.slice(idx + 1) : path;
  }

  function splitExtension(path) {
    const seg = lastSegment(path);
    const idx = seg.lastIndexOf('.');
    if (idx <= 0) return { stem: path, ext: '' };
    const cut = path.length - seg.length + idx;
    return { stem: path.slice(0, cut), ext: path.slice(cut) };
  }

  function hasRealExtension(path) {
    return /\.[A-Za-z0-9]+$/.test(lastSegment(path));
  }

  // Duplicate guard keyed on the lowercased full path (Windows/macOS are case-insensitive).
  function nextAvailablePath(path, used) {
    if (!used.has(path.toLowerCase())) {
      used.add(path.toLowerCase());
      return path;
    }
    const { stem, ext } = splitExtension(path);
    for (let n = 2; ; n++) {
      const candidate = `${stem}${DUP_SEP}${n}${ext}`;
      if (!used.has(candidate.toLowerCase())) {
        used.add(candidate.toLowerCase());
        return candidate;
      }
    }
  }

  function getProjectIdFromUrl(href = location.href) {
    try {
      const m = href.match(/\/home\/projects\/([^/?#]+)/);
      return m ? decodeURIComponent(m[1]) : '';
    } catch {
      return '';
    }
  }

  function getProjectTitle() {
    return String(document.title || '').replace(TITLE_SUFFIX_RX, '').trim();
  }

  function getForceTxtSetting() {
    try {
      return localStorage.getItem(FORCE_TXT_STORAGE_KEY) === '1';
    } catch {
      return false;
    }
  }

  function setForceTxtSetting(value) {
    try {
      localStorage.setItem(FORCE_TXT_STORAGE_KEY, value ? '1' : '0');
    } catch {}
  }

  function isForceTxtEnabled() {
    const cb = document.getElementById(FORCE_TXT_CHECKBOX_ID);
    return cb ? !!cb.checked : getForceTxtSetting();
  }

  function hasUnsavedChanges() {
    const btn = document.querySelector(SAVE_BTN_SEL);
    if (!btn) return false;
    return !btn.disabled && btn.getAttribute('aria-disabled') !== 'true';
  }

  function hasContent(text) {
    return /\S/.test(text || '');
  }

  function formatBytes(n) {
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / (1024 * 1024)).toFixed(2)} MB`;
  }

  // ------------------------------- Panel ---------------------------------
  function styleButton(b) {
    Object.assign(b.style, {
      all: 'unset',
      cursor: 'pointer',
      background: '#1f1f1f',
      color: '#ddd',
      padding: '6px 10px',
      borderRadius: '8px',
      fontSize: '12px',
      fontWeight: 600
    });
    b.addEventListener('mouseenter', () => {
      if (!b.disabled) b.style.background = '#262626';
    });
    b.addEventListener('mouseleave', () => {
      b.style.background = '#1f1f1f';
    });
  }

  function mkButton(label, handler, id) {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = label;
    if (id) b.id = id;
    styleButton(b);
    b.addEventListener('click', handler);
    return b;
  }

  function createPanelIfMissing() {
    let panel = document.getElementById(PANEL_ID);
    if (panel) return panel;

    panel = document.createElement('div');
    panel.id = PANEL_ID;
    Object.assign(panel.style, {
      position: 'fixed',
      right: '16px',
      bottom: '16px',
      width: '360px',
      maxHeight: '62vh',
      background: '#121212',
      color: '#eaeaea',
      border: '1px solid #2a2a2a',
      borderRadius: '12px',
      boxShadow: '0 8px 24px rgba(0,0,0,0.25)',
      fontFamily: 'ui-sans-serif,system-ui,-apple-system,Segoe UI,Roboto,Helvetica,Arial',
      zIndex: '2147483647',
      overflow: 'hidden'
    });

    const hdr = document.createElement('div');
    hdr.className = 'hdr';
    Object.assign(hdr.style, {
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: '8px',
      padding: '10px 12px',
      fontWeight: 600,
      fontSize: '13px',
      borderBottom: '1px solid #2a2a2a'
    });

    const hdrLeft = document.createElement('div');
    hdrLeft.className = 'left';
    const title = document.createElement('span');
    title.textContent = 'Apps Script Export';
    const sub = document.createElement('span');
    sub.setAttribute('data-role', 'project');
    sub.style.opacity = '0.8';
    sub.style.marginLeft = '6px';
    hdrLeft.append(title, sub);

    const hdrRight = document.createElement('div');
    hdrRight.className = 'right';
    hdrRight.appendChild(mkButton('Export zip', () => runExport(), BTN_ID));
    hdr.append(hdrLeft, hdrRight);

    const source = document.createElement('div');
    source.setAttribute('data-role', 'source');
    Object.assign(source.style, {
      fontSize: '11px',
      opacity: '0.7',
      padding: '8px 12px 0'
    });
    source.textContent = 'Source: -';

    const prog = Object.assign(document.createElement('progress'), {
      id: PROGRESS_BAR_ID,
      max: 100,
      value: 0
    });
    prog.style.cssText = 'width:calc(100% - 24px);margin:8px 12px 6px;';

    const counts = document.createElement('div');
    counts.className = 'counts';
    Object.assign(counts.style, {
      display: 'flex',
      justifyContent: 'space-between',
      fontSize: '12px',
      opacity: '.85',
      padding: '0 12px 8px'
    });
    const left = document.createElement('span');
    left.setAttribute('data-role', 'left');
    left.textContent = '0 of 0';
    const right = document.createElement('span');
    right.setAttribute('data-role', 'right');
    right.title = 'saved / skipped / partial / failed';
    right.textContent = '+0 -0 ~0 x0';
    counts.append(left, right);

    const optionsRow = document.createElement('div');
    optionsRow.id = OPTIONS_ROW_ID;
    Object.assign(optionsRow.style, {
      display: 'flex',
      alignItems: 'center',
      gap: '10px',
      padding: '6px 12px 10px',
      borderBottom: '1px solid #222',
      fontSize: '12px',
      background: '#101010'
    });

    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.id = FORCE_TXT_CHECKBOX_ID;
    checkbox.checked = getForceTxtSetting();
    checkbox.style.cursor = 'pointer';
    checkbox.addEventListener('change', () => {
      setForceTxtSetting(checkbox.checked);
      logLine(`[*] Option updated: Force .txt = ${checkbox.checked ? 'ON' : 'OFF'}`);
    });

    const checkboxLabel = document.createElement('label');
    checkboxLabel.setAttribute('for', FORCE_TXT_CHECKBOX_ID);
    checkboxLabel.textContent = 'Force all files to .txt';
    Object.assign(checkboxLabel.style, {
      cursor: 'pointer',
      userSelect: 'none',
      color: '#ddd'
    });

    const optionNote = document.createElement('span');
    optionNote.textContent = '(adds .txt, e.g. Code.gs.txt)';
    Object.assign(optionNote.style, {
      opacity: '0.7',
      fontSize: '11px'
    });

    optionsRow.append(checkbox, checkboxLabel, optionNote);

    const log = document.createElement('div');
    log.id = LOG_ID;
    Object.assign(log.style, {
      padding: '8px 12px 12px',
      overflow: 'auto',
      maxHeight: '34vh',
      fontFamily: 'ui-monospace,Menlo,Consolas,monospace',
      fontSize: '12px',
      lineHeight: '1.45',
      whiteSpace: 'pre-wrap'
    });

    const row = document.createElement('div');
    row.id = CONTROLS_ROW_ID;
    Object.assign(row.style, {
      display: 'flex',
      gap: '8px',
      padding: '8px 12px',
      borderTop: '1px solid #2a2a2a',
      background: '#0f0f0f'
    });
    row.append(
      mkButton('Stop', () => {
        if (!state.running) return;
        state.stopRequested = true;
        logLine('[!] Stop requested by user.');
      }),
      mkButton('Clear log', clearLog),
      mkButton('Hide', () => {
        panel.style.display = 'none';
      })
    );

    panel.append(hdr, source, prog, counts, optionsRow, log, row);
    document.body.appendChild(panel);
    setButtonBusy(state.running);
    return panel;
  }

  function showPanel(v) {
    createPanelIfMissing().style.display = v ? 'block' : 'none';
  }

  function panelQuery(sel) {
    return document.querySelector(`#${PANEL_ID} ${sel}`);
  }

  function setHeaderProjectId(id) {
    const sub = panelQuery('[data-role="project"]');
    if (sub) sub.textContent = id ? `- ${id.slice(0, 10)}...` : '';
    if (sub) sub.title = id || '';
  }

  function setSourceLabel(text) {
    const el = panelQuery('[data-role="source"]');
    if (el) el.textContent = `Source: ${text}`;
  }

  function setCounts(c) {
    const left = panelQuery('.counts [data-role="left"]');
    const right = panelQuery('.counts [data-role="right"]');
    const processed = c.done + c.skipped + c.partial + c.failed;
    if (left) left.textContent = `${Math.min(processed, c.total)} of ${c.total}`;
    if (right) right.textContent = `+${c.done} -${c.skipped} ~${c.partial} x${c.failed}`;
    setProgress(processed, c.total);
  }

  function setProgress(curr, total) {
    const bar = document.getElementById(PROGRESS_BAR_ID);
    if (!bar) return;
    bar.max = 100;
    bar.value = total > 0 ? Math.round((curr / total) * 100) : 0;
  }

  function setButtonBusy(busy) {
    const btn = document.getElementById(BTN_ID);
    if (!btn) return;
    btn.disabled = !!busy;
    btn.style.opacity = busy ? '0.5' : '1';
    btn.style.cursor = busy ? 'default' : 'pointer';
    btn.textContent = busy ? 'Exporting...' : 'Export zip';
  }

  function clearLog() {
    const el = document.getElementById(LOG_ID);
    if (el) el.textContent = '';
  }

  function logLine(text) {
    const el = document.getElementById(LOG_ID);
    if (!el) return;
    el.appendChild(document.createTextNode(`${text}\n`));
    el.scrollTop = el.scrollHeight;
  }

  // ------------------------------ Zip Builder ----------------------------
  // Minimal "stored" (uncompressed) zip writer. UTF-8 names (flag bit 11), no Zip64.
  let crcTable = null;

  function crc32(bytes) {
    if (!crcTable) {
      crcTable = new Uint32Array(256);
      for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        crcTable[n] = c >>> 0;
      }
    }
    let crc = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) crc = crcTable[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
    return (crc ^ 0xffffffff) >>> 0;
  }

  function dosDateTime(d) {
    const year = Math.min(Math.max(d.getFullYear(), 1980), 2107);
    return {
      time: (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2),
      date: ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate()
    };
  }

  // entries: [{ path, text }] -> Blob
  function buildZip(entries, when = new Date()) {
    const enc = new TextEncoder();
    const { time, date } = dosDateTime(when);
    const localParts = [];
    const centralParts = [];
    let offset = 0;
    let centralSize = 0;

    for (const entry of entries) {
      const nameBytes = enc.encode(entry.path);
      const data = enc.encode(entry.text);
      const crc = crc32(data);

      const local = new DataView(new ArrayBuffer(30));
      local.setUint32(0, 0x04034b50, true);
      local.setUint16(4, 10, true);
      local.setUint16(6, 0x0800, true);
      local.setUint16(8, 0, true);
      local.setUint16(10, time, true);
      local.setUint16(12, date, true);
      local.setUint32(14, crc, true);
      local.setUint32(18, data.length, true);
      local.setUint32(22, data.length, true);
      local.setUint16(26, nameBytes.length, true);
      local.setUint16(28, 0, true);
      localParts.push(local.buffer, nameBytes, data);

      const central = new DataView(new ArrayBuffer(46));
      central.setUint32(0, 0x02014b50, true);
      central.setUint16(4, 20, true);
      central.setUint16(6, 10, true);
      central.setUint16(8, 0x0800, true);
      central.setUint16(10, 0, true);
      central.setUint16(12, time, true);
      central.setUint16(14, date, true);
      central.setUint32(16, crc, true);
      central.setUint32(20, data.length, true);
      central.setUint32(24, data.length, true);
      central.setUint16(28, nameBytes.length, true);
      central.setUint16(30, 0, true);
      central.setUint16(32, 0, true);
      central.setUint16(34, 0, true);
      central.setUint16(36, 0, true);
      central.setUint32(38, 0, true);
      central.setUint32(42, offset, true);
      centralParts.push(central.buffer, nameBytes);

      offset += 30 + nameBytes.length + data.length;
      centralSize += 46 + nameBytes.length;
    }

    const end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x06054b50, true);
    end.setUint16(4, 0, true);
    end.setUint16(6, 0, true);
    end.setUint16(8, entries.length, true);
    end.setUint16(10, entries.length, true);
    end.setUint32(12, centralSize, true);
    end.setUint32(16, offset, true);
    end.setUint16(20, 0, true);

    return new Blob([...localParts, ...centralParts, end.buffer], { type: ZIP_MIME });
  }

  // -------------------------- Init Data Source ---------------------------
  // The editor page embeds the whole project in an AF_initDataCallback block:
  // data[0] = [[name, type, source, ...], ...] with type 1 = .gs, 2 = .html, 3 = manifest.
  async function fetchFreshPageHtml() {
    const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), TUNABLES.FETCH_TIMEOUT_MS) : null;
    try {
      const res = await fetch(location.href, {
        credentials: 'include',
        cache: 'no-store',
        signal: ctrl ? ctrl.signal : undefined
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.text();
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  // Regex instead of DOMParser: DOMParser is a Trusted Types sink on this page.
  function extractInitBlocksFromHtml(html) {
    const out = [];
    const rx = /<script\b[^>]*>([\s\S]*?)<\/script>/gi;
    let m;
    while ((m = rx.exec(html))) {
      const body = m[1].trim();
      if (body.startsWith('AF_initDataCallback(')) out.push(body);
    }
    return out;
  }

  function extractInitBlocksFromDocument() {
    return Array.from(document.querySelectorAll('script'))
      .map((s) => (s.textContent || '').trim())
      .filter((t) => t.startsWith('AF_initDataCallback('));
  }

  function parseInitData(text) {
    const start = text.indexOf('data:');
    if (start < 0) return null;
    let end = text.lastIndexOf('sideChannel');
    if (end <= start) end = text.lastIndexOf('}');
    if (end <= start) return null;
    let json = text.slice(start + 5, end).trim();
    if (json.endsWith(',')) json = json.slice(0, -1).trim();
    try {
      return JSON.parse(json);
    } catch {
      return null;
    }
  }

  function looksLikeFileList(arr) {
    return (
      Array.isArray(arr) &&
      arr.length > 0 &&
      arr.every((f) => Array.isArray(f) && typeof f[0] === 'string' && TYPE_EXT[f[1]] && typeof f[2] === 'string')
    );
  }

  // Function names per file: data[1] = [[name, [fn, ...] | null, ...], ...]
  function extractFunctions(data) {
    const out = new Map();
    const list = data[1];
    if (!Array.isArray(list)) return out;
    for (const item of list) {
      if (Array.isArray(item) && typeof item[0] === 'string' && Array.isArray(item[1])) {
        const fns = item[1].filter((f) => typeof f === 'string');
        if (fns.length) out.set(item[0], fns);
      }
    }
    return out;
  }

  // Effective OAuth scopes: the first array (searched shallowly) made only of scope URLs.
  function extractScopes(data) {
    const queue = [{ node: data, depth: 0 }];
    while (queue.length) {
      const { node, depth } = queue.shift();
      if (!Array.isArray(node) || depth > 4) continue;
      if (node.length && node.every((v) => typeof v === 'string' && v.startsWith(SCOPE_PREFIX))) return node;
      for (const child of node) {
        if (Array.isArray(child)) queue.push({ node: child, depth: depth + 1 });
      }
    }
    return [];
  }

  function findProjectFiles(blocks) {
    for (const block of blocks) {
      const data = parseInitData(block);
      if (!data || !looksLikeFileList(data[0])) continue;
      return {
        files: data[0].map((f) => ({ name: f[0], type: f[1], source: f[2] })),
        functions: extractFunctions(data),
        scopes: extractScopes(data)
      };
    }
    return null;
  }

  async function loadProjectFromInitData() {
    try {
      const html = await fetchFreshPageHtml();
      const found = findProjectFiles(extractInitBlocksFromHtml(html));
      if (found) return { ...found, sourceLabel: 'fresh page data' };
      logLine('[!] Fresh page loaded, but no project data found in it.');
    } catch (err) {
      logLine(`[!] Fresh page fetch failed: ${err && err.message ? err.message : err}`);
    }
    const found = findProjectFiles(extractInitBlocksFromDocument());
    if (found) {
      logLine('[!] Using page-load copy. Changes saved after the page loaded are NOT included.');
      return { ...found, sourceLabel: 'page-load data (may be stale)' };
    }
    return null;
  }

  // ------------------------------ Real Click ------------------------------
  function realClick(el) {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    const x = Math.floor(r.left + Math.max(1, r.width * 0.5));
    const y = Math.floor(r.top + Math.max(1, r.height * 0.5));
    const opts = { view: W, bubbles: true, cancelable: true, clientX: x, clientY: y, buttons: 1 };

    try {
      if (typeof W.PointerEvent === 'function') el.dispatchEvent(new W.PointerEvent('pointerdown', opts));
    } catch {}
    el.dispatchEvent(new W.MouseEvent('mousedown', opts));
    try {
      if (typeof W.PointerEvent === 'function') el.dispatchEvent(new W.PointerEvent('pointerup', opts));
    } catch {}
    el.dispatchEvent(new W.MouseEvent('mouseup', opts));
    el.dispatchEvent(new W.MouseEvent('click', opts));
    return true;
  }

  // ----------------------------- Monaco Helpers --------------------------
  async function getMonaco() {
    const t0 = performance.now();
    while (performance.now() - t0 < 1500) {
      if (W.monaco && W.monaco.editor) return W.monaco;
      await sleep(100);
    }
    return null;
  }

  function getActiveModel(monaco) {
    try {
      const eds = (monaco && monaco.editor && monaco.editor.getEditors && monaco.editor.getEditors()) || [];
      const ed = eds.find((e) => e.hasTextFocus && e.hasTextFocus()) || eds[0];
      return ed && ed.getModel ? ed.getModel() : null;
    } catch {
      return null;
    }
  }

  // "file:///editor-1/file_12.js" -> "file_12" (matches the row's data-res-id)
  function resIdFromUri(uri) {
    const m = /\/(file_\d+)(\.[a-z0-9]+)?$/i.exec(String(uri || ''));
    return m ? m[1] : '';
  }

  function getActiveResId(monaco) {
    const model = getActiveModel(monaco);
    if (model && model.uri) return resIdFromUri(String(model.uri));
    const el = document.querySelector(EDITOR_URI_SEL);
    return el ? resIdFromUri(el.getAttribute('data-uri')) : '';
  }

  async function waitForFileInEditor(monaco, resId, timeoutMs) {
    const t0 = performance.now();
    while (performance.now() - t0 < timeoutMs) {
      if (getActiveResId(monaco) === resId) return true;
      await sleep(80);
    }
    return false;
  }

  // ------------------------------ DOM Fallback ----------------------------
  // Monaco renders only visible lines, so this can be incomplete; "partial" flags that.
  function readFromViewLines() {
    try {
      const nodes = Array.from(document.querySelectorAll(MONACO_VIEWLINES_SEL));
      if (!nodes.length) return { text: '', partial: false };
      nodes.sort((a, b) => (parseFloat(a.style.top) || 0) - (parseFloat(b.style.top) || 0));
      const text = nodes.map((n) => (n.textContent || '').replace(/\u00a0/g, ' ')).join('\n');

      let partial = false;
      const nums = Array.from(document.querySelectorAll(MONACO_LINE_NUMBERS_SEL))
        .map((n) => parseInt(n.textContent, 10))
        .filter((n) => !Number.isNaN(n));
      if (nums.length && Math.min(...nums) !== 1) partial = true;

      const bar = document.querySelector(MONACO_VSCROLL_SEL);
      const slider = bar && bar.querySelector('.slider');
      if (bar && slider && bar.clientHeight > 0 && slider.offsetHeight < bar.clientHeight - 2) partial = true;

      return { text, partial };
    } catch {
      return { text: '', partial: false };
    }
  }

  // -------------------------- Virtualization Sweep -----------------------
  async function revealAllListItems(listbox) {
    const seen = new Set();
    const collect = () => document.querySelectorAll(FILE_ITEM_SEL).forEach((li) => seen.add(li));

    collect();
    if (!listbox || listbox.scrollHeight <= listbox.clientHeight + 8) return Array.from(seen);

    listbox.scrollTop = 0;
    await sleep(80);
    collect();

    const stepDown = Math.max(140, Math.floor(listbox.clientHeight * TUNABLES.SWEEP_STEP_FRACTION));
    const maxSteps = Math.ceil(listbox.scrollHeight / stepDown + 4);

    for (let i = 0; i < maxSteps; i++) {
      listbox.scrollTop = Math.min(listbox.scrollTop + stepDown, listbox.scrollHeight);
      await sleep(110);
      collect();
      if (listbox.scrollTop + listbox.clientHeight >= listbox.scrollHeight - 2) break;
    }

    listbox.scrollTop = 0;
    await sleep(80);
    collect();

    // Keep list order as shown in the editor
    return Array.from(seen).sort((a, b) => (parseInt(a.getAttribute('data-index'), 10) || 0) - (parseInt(b.getAttribute('data-index'), 10) || 0));
  }

  // ------------------------ getFileTextWithFallbacks ---------------------
  async function getFileTextWithFallbacks(monaco, resId) {
    const matched = resId ? await waitForFileInEditor(monaco, resId, TUNABLES.MODEL_SWAP_TIMEOUT_MS) : false;
    if (!matched) return { text: '', source: 'none', partial: false, changed: false };

    const model = getActiveModel(monaco);
    if (model && model.getValue) {
      return { text: model.getValue(), source: 'editor model', partial: false, changed: true };
    }

    await sleep(TUNABLES.POST_CLICK_DELAY_MS);
    const dom = readFromViewLines();
    return { text: dom.text, source: 'screen text', partial: dom.partial, changed: true };
  }

  // ------------------------------ Download -------------------------------
  function triggerDownload(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.rel = 'noopener';
    a.download = filename;
    a.href = url;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }

  // ------------------------------ Selection ------------------------------
  async function waitForSelected(li, timeoutMs = TUNABLES.ROW_SELECT_TIMEOUT_MS) {
    const t0 = performance.now();
    while (performance.now() - t0 < timeoutMs) {
      if (li.getAttribute('aria-selected') === 'true') return true;
      await sleep(40);
    }
    return false;
  }

  // ------------------------------- Export --------------------------------
  function makeContext(forceTxt) {
    return {
      forceTxt,
      entries: [],
      reportRows: [],
      used: new Set(),
      counts: { total: 0, done: 0, skipped: 0, partial: 0, failed: 0 }
    };
  }

  function zipPathFor(ctx, basePath) {
    let path = sanitizePath(basePath) || 'unnamed';
    if (!hasRealExtension(path)) path += '.txt';
    if (ctx.forceTxt && !/\.txt$/i.test(path)) path += '.txt';
    return nextAvailablePath(path, ctx.used);
  }

  function recordFile(ctx, label, text, info) {
    const pos = `(${ctx.reportRows.length + 1} of ${ctx.counts.total})`;
    if (info.failed) {
      ctx.counts.failed++;
      ctx.reportRows.push(`[FAILED] ${label} - ${info.failed}`);
      logLine(`[x] Failed ${pos}: ${label} - ${info.failed}`);
    } else if (!hasContent(text)) {
      ctx.counts.skipped++;
      ctx.reportRows.push(`[EMPTY] ${label} - not included`);
      logLine(`[-] Skipped (empty) ${pos}: ${label}`);
    } else {
      const path = zipPathFor(ctx, info.basePath);
      ctx.entries.push({ path, text });
      if (info.partial) {
        ctx.counts.partial++;
        ctx.reportRows.push(`[PARTIAL] ${path} - read from ${info.source}, may be incomplete`);
        logLine(`[~] Partial ${pos}: ${path} (read from ${info.source}, may be incomplete)`);
      } else {
        ctx.counts.done++;
        ctx.reportRows.push(`[OK] ${path} - ${text.length} chars, from ${info.source}`);
        logLine(`[OK] ${path} ${pos}`);
      }
    }
    setCounts(ctx.counts);
  }

  function collectFromInitData(ctx, project) {
    ctx.counts.total = project.files.length;
    setCounts(ctx.counts);

    const rows = document.querySelectorAll(FILE_ITEM_SEL);
    const manifestShown = Array.from(rows).some((li) => (li.getAttribute('title') || '').toLowerCase() === 'appsscript.json');
    const expected = project.files.filter((f) => f.type !== 3).length + (manifestShown ? 1 : 0);
    if (rows.length && rows.length !== expected) {
      logLine(`[!] File list shows ${rows.length} files, page data has ${expected}. Exporting page data.`);
    }

    for (const f of project.files) {
      if (state.stopRequested) return true;
      const label = f.type === 3 ? 'appsscript.json' : `${f.name}.${TYPE_EXT[f.type]}`;
      recordFile(ctx, label, f.source, { basePath: label, source: 'page data' });
    }
    return false;
  }

  async function collectByClicking(ctx) {
    const listbox = document.querySelector(FILE_LISTBOX_SEL);
    if (!listbox) {
      logLine('[x] Could not find the Project files list.');
      return false;
    }

    const rows = await revealAllListItems(listbox);
    const files = rows.map((li, idx) => {
      const nameEl = li.querySelector(FILE_NAME_SEL);
      const name = (li.getAttribute('title') || li.getAttribute('aria-label') || (nameEl && nameEl.textContent) || `file_${idx + 1}`).trim();
      return { li, name, nameEl: nameEl || li, resId: li.getAttribute('data-res-id') || '' };
    });

    ctx.counts.total = files.length;
    setCounts(ctx.counts);
    if (!files.length) {
      logLine('[!] No files found in the list.');
      return false;
    }
    if (!files.some((f) => f.name.toLowerCase() === 'appsscript.json')) {
      logLine("[*] appsscript.json is hidden. Turn on 'Show appsscript.json' in Project Settings to include it.");
    }

    const monaco = await getMonaco();
    logLine(monaco ? '[*] Editor API found.' : '[!] Editor API not available; reading screen text (long files may be cut off).');

    for (const f of files) {
      if (state.stopRequested) return true;
      await sleep(TUNABLES.PRE_CLICK_DELAY_MS);

      let result = { text: '', source: 'none', partial: false, changed: false };
      for (let attempt = 0; attempt <= TUNABLES.STALE_RETRY_MAX; attempt++) {
        if (attempt > 0) await sleep(TUNABLES.RETRY_DELAY_MS);
        f.li.scrollIntoView({ block: 'center' });
        realClick(f.nameEl);
        await waitForSelected(f.li);
        result = await getFileTextWithFallbacks(monaco, f.resId);
        if (result.changed) break;
      }

      if (!result.changed) {
        recordFile(ctx, f.name, '', { failed: 'editor did not switch to this file' });
      } else {
        recordFile(ctx, f.name, result.text, { basePath: f.name, source: result.source, partial: result.partial });
      }
      await sleep(TUNABLES.POST_CLICK_DELAY_MS);
    }
    return false;
  }

  function buildReport(ctx, meta) {
    const c = ctx.counts;
    const lines = [
      `GAS File Script Exporter ${SCRIPT_VERSION} - export report`,
      '',
      `Project title: ${meta.title || '-'}`,
      `Project ID: ${meta.projectId || '-'}`,
      `Exported at: ${meta.when.toISOString()}`,
      `Source: ${meta.sourceLabel}`,
      `Force .txt: ${ctx.forceTxt ? 'on' : 'off'}`,
      `Stopped early: ${meta.stopped ? 'yes' : 'no'}`,
      `Unsaved changes at export: ${meta.unsaved ? 'yes (not included)' : 'no'}`,
      `Files: ${c.total} total, ${c.done} saved, ${c.partial} partial, ${c.skipped} empty, ${c.failed} failed`,
      '',
      'Files',
      ...ctx.reportRows
    ];

    if (meta.functions && meta.functions.size) {
      lines.push('', 'Functions by file (from page data)');
      for (const [name, fns] of meta.functions) lines.push(`${name}: ${fns.join(', ')}`);
    }

    if (meta.scopes && meta.scopes.length) {
      lines.push('', 'OAuth scopes in use (from page data)', ...meta.scopes);
    }

    return lines.join('\n') + '\n';
  }

  async function runExport() {
    if (state.running) {
      showPanel(true);
      logLine('[!] Export already running.');
      return;
    }
    state.running = true;
    state.stopRequested = false;
    setButtonBusy(true);

    try {
      showPanel(true);
      clearLog();
      setSourceLabel('-');

      const projectId = getProjectIdFromUrl();
      const title = getProjectTitle();
      const forceTxt = isForceTxtEnabled();
      setHeaderProjectId(projectId);

      const input = prompt('Zip file name:', sanitizeZipName(title) || DEFAULT_ZIP_NAME);
      if (input === null) {
        logLine('[*] Cancelled.');
        return;
      }
      const zipName = sanitizeZipName(input);
      if (!zipName) {
        alert('Zip file name cannot be empty.');
        return;
      }

      const unsaved = hasUnsavedChanges();
      if (unsaved && !confirm('You have unsaved changes. They will NOT be in the export.\n\nContinue anyway?')) {
        logLine('[*] Cancelled (unsaved changes).');
        return;
      }

      logLine(`[*] Starting export: ${zipName}.zip`);
      logLine(`[*] File names: ${forceTxt ? 'original + .txt' : 'original'}`);

      const ctx = makeContext(forceTxt);
      const when = new Date();
      let sourceLabel;
      let stopped;
      let project = await loadProjectFromInitData();

      if (project) {
        sourceLabel = project.sourceLabel;
        setSourceLabel(sourceLabel);
        logLine(`[*] Read ${project.files.length} files from ${sourceLabel}.`);
        stopped = collectFromInitData(ctx, project);
      } else {
        project = { functions: null, scopes: null };
        sourceLabel = 'editor clicks (fallback)';
        setSourceLabel(sourceLabel);
        logLine('[!] Page data not available. Falling back to clicking each file.');
        stopped = await collectByClicking(ctx);
      }

      if (stopped) logLine(`[!] Stopped - zipping ${ctx.entries.length} collected files.`);

      if (!ctx.entries.length) {
        logLine('[x] Nothing to zip.');
        return;
      }

      const report = buildReport(ctx, {
        title,
        projectId,
        when,
        sourceLabel,
        stopped,
        unsaved,
        functions: project.functions,
        scopes: project.scopes
      });
      const fileCount = ctx.entries.length;
      ctx.entries.push({ path: nextAvailablePath(REPORT_FILENAME, ctx.used), text: report });

      const blob = buildZip(ctx.entries, when);
      triggerDownload(blob, `${zipName}.zip`);

      const c = ctx.counts;
      logLine('');
      logLine(`[=] Done: ${zipName}.zip (${fileCount} files + report, ${formatBytes(blob.size)})`);
      logLine(`[=] Saved ${c.done}, partial ${c.partial}, empty ${c.skipped}, failed ${c.failed}.`);
    } catch (err) {
      console.error(err);
      logLine(`[x] Export failed: ${err && err.message ? err.message : err}`);
      alert(`Export failed: ${err && err.message ? err.message : err}`);
    } finally {
      state.running = false;
      state.stopRequested = false;
      setButtonBusy(false);
    }
  }

  // ----------------------- Button Binding + Shortcut ----------------------
  createPanelIfMissing();

  // Re-add the panel only if the page removes it (no rebinding loop).
  new MutationObserver(() => {
    if (!document.getElementById(PANEL_ID)) createPanelIfMissing();
  }).observe(document.body, { childList: true });

  // Keyboard shortcut: Ctrl+Alt+E (works in the code editor, ignored in other text fields)
  window.addEventListener(
    'keydown',
    (e) => {
      if (!e.ctrlKey || !e.altKey || e.repeat || (e.key !== 'e' && e.key !== 'E')) return;
      const t = e.target;
      const inField = t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName || ''));
      if (inField && !(t.closest && t.closest(MONACO_EDITOR_SEL))) return;
      e.preventDefault();
      runExport();
    },
    { passive: false }
  );
})();
