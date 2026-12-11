'use strict';

/**
 * THECAST-AI — cross-platform desktop shell for DeepSeek Harness.
 *
 * The renderer is the ordinary "dsh web" UI. This process owns the window, the
 * connection picker, the local server lifecycle and the browser-trust cookie
 * that "dsh web" requires.
 */

const { app, BrowserWindow, Menu, ipcMain, shell, session, nativeTheme, dialog, WebContentsView } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const http = require('node:http');
const crypto = require('node:crypto');
const { spawn, execFileSync } = require('node:child_process');

const updater = require('./updater');
const macControl = require('./control');

const APP_NAME = 'THECAST-AI';
const IS_WIN = process.platform === 'win32';
const IS_MAC = process.platform === 'darwin';
const IS_LINUX = process.platform === 'linux';
const APP_VERSION = app.getVersion();
const IS_SMOKE = process.argv.includes('--smoke-test');

app.setName(APP_NAME);
if (IS_WIN) app.setAppUserModelId('com.thecast.ai');
nativeTheme.themeSource = 'dark';

/* --------------------------------------------------------------- sandbox --- */
/* Chromium's setuid sandbox is unavailable on distros that restrict
 * unprivileged user namespaces (Ubuntu 24.04+ confines them via AppArmor by
 * default). Fall back to --no-sandbox there so the app can actually start. */
if (IS_LINUX) {
  try {
    const restricted = fs.readFileSync('/proc/sys/kernel/apparmor_restrict_unprivileged_userns', 'utf8').trim() === '1';
    if (restricted) {
      app.commandLine.appendSwitch('no-sandbox');
      app.commandLine.appendSwitch('disable-setuid-sandbox');
    }
  } catch { /* file absent: nothing to do */ }
}

/* ----------------------------------------------------------------- paths --- */

const userDataDir = () => app.getPath('userData');
const connectionsFile = () => path.join(userDataDir(), 'connections.json');
const prefsFile = () => path.join(userDataDir(), 'config.json');
const startPage = () => path.join(__dirname, 'start.html');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function writeJson(file, value) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(value, null, 2));
  } catch (err) {
    console.error('[thecast] cannot write ' + file + ':', err.message);
  }
}

/* ----------------------------------------------------------- connections --- */

const DEFAULT_CONNECTIONS = [
  { id: 'harness', kind: 'remote', name: 'LLM', url: 'https://llm.blacksmithio.com/harness/' },
  { id: 'deepseek', kind: 'remote', name: 'DeepSeek Linux', url: 'https://deepseek.blacksmithio.com' }
];

const LOCAL_DEFAULT = {
  name: '이 리눅스 장비',
  kind: 'local',
  host: '127.0.0.1',
  port: 3080,
  autoStart: true,
  dshBin: '',
  workspace: '',
  trustedHosts: [],
  extraArgs: []
};

function makeId() {
  return 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}

function normalizeConnection(input) {
  const source = input && typeof input === 'object' ? input : {};
  const kind = source.kind === 'remote' ? 'remote' : 'local';
  const conn = {
    id: source.id || makeId(),
    kind,
    name: String(source.name || (kind === 'remote' ? '원격 서버' : '로컬 서버')).trim().slice(0, 80) || '연결'
  };
  if (kind === 'remote') {
    conn.url = String(source.url || '').trim().replace(/\/+$/, '');
  } else {
    conn.host = String(source.host || '127.0.0.1').trim() || '127.0.0.1';
    conn.port = Number(source.port) || 3080;
    conn.autoStart = source.autoStart !== false;
    conn.dshBin = String(source.dshBin || '');
    conn.workspace = String(source.workspace || '');
    conn.trustedHosts = Array.isArray(source.trustedHosts) ? source.trustedHosts.map(String) : [];
    conn.extraArgs = Array.isArray(source.extraArgs) ? source.extraArgs.map(String) : [];
  }
  if (source.autoLocal === true) conn.autoLocal = true;
  return conn;
}

function defaultLocalConnection() {
  return normalizeConnection({ id: 'local', ...LOCAL_DEFAULT });
}

let storeCache = null;

function store() {
  if (storeCache) return storeCache;

  const saved = readJson(connectionsFile());
  if (saved && Array.isArray(saved.items) && saved.items.length > 0) {
    storeCache = {
      version: 1,
      seeded: saved.seeded === true,
      autoConnect: saved.autoConnect === true,
      theme: saved.theme || 'dracula',
      lastUsedId: saved.lastUsedId || saved.items[0].id,
      items: saved.items.map(normalizeConnection)
    };

    for (const item of storeCache.items) {
      if (/THECAST\s*AI.*DSH/i.test(item.name) || /DSH\s*UI/i.test(item.name) || /THECAST\s*하네스/i.test(item.name)) {
        item.name = 'LLM';
      } else if (item.name === 'DeepSeek 서버' || /deepseek\.blacksmithio\.com/i.test(item.url || '')) {
        item.name = 'DeepSeek Linux';
      }
    }

    /* Migrate the legacy Open WebUI / app-ui entry to the DSH harness. */
    let migrated = false;
    for (const item of storeCache.items) {
      if (item.kind === 'remote' && /llm\.blacksmithio\.com/i.test(item.url || '')) {
        item.id = 'harness';
        item.name = 'LLM';
        item.url = 'https://llm.blacksmithio.com/harness/';
        item.kind = 'remote';
        migrated = true;
      }
    }
    if (!storeCache.items.some((item) => item.id === 'harness')) {
      storeCache.items.unshift(normalizeConnection({ id: 'harness', kind: 'remote', name: 'LLM', url: 'https://llm.blacksmithio.com/harness/' }));
      migrated = true;
    }
    if (migrated) {
      if (!storeCache.items.some((item) => item.id === storeCache.lastUsedId)) storeCache.lastUsedId = 'harness';
      persistStore();
    }

    return storeCache;
  }

  /* First run: remote-first. The hosted servers need no local dsh install. */
  const legacy = readJson(prefsFile()) || {};
  const items = DEFAULT_CONNECTIONS.map((seed) => normalizeConnection(seed));
  let lastUsedId = 'harness';

  if (legacy.serverUrl) {
    const remote = normalizeConnection({ name: '원격 서버', kind: 'remote', url: legacy.serverUrl });
    items.push(remote);
    lastUsedId = remote.id;
  }

  storeCache = { version: 1, seeded: true, autoConnect: true, theme: 'dracula', lastUsedId, items };
  persistStore();
  return storeCache;
}

function persistStore() {
  writeJson(connectionsFile(), storeCache);
}

const CONNECTION_BADGE_CSS = "[data-slot=\"sidebar\"] button[class*=\"_brand\"]{display:none !important}\n#thecast-conn-badge{display:flex;align-items:center;gap:8px;min-width:0;\n  font:600 13px/1.35 -apple-system,\"Noto Sans KR\",\"Segoe UI\",system-ui,sans-serif;\n  letter-spacing:.01em;color:#e7ecf5;cursor:pointer}\n#thecast-conn-badge.in-logo{flex:1 1 auto;max-width:100%;padding:6px 8px;border-radius:9px;margin-right:2px}\n#thecast-conn-badge.in-logo:hover{background:rgba(148,163,184,.08)}\n#thecast-conn-badge .thecast-conn-badge-glyph{display:grid;place-items:center;width:20px;height:20px;flex:0 0 auto;color:#2dd4bf}\n#thecast-conn-badge.remote .thecast-conn-badge-glyph{color:#818cf8}\n#thecast-conn-badge .thecast-conn-badge-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}\n#thecast-conn-badge .thecast-conn-badge-img{display:none;width:26px;height:26px;border-radius:7px;object-fit:cover;flex:0 0 auto}\n#thecast-conn-badge.floating{position:fixed;top:12px;left:12px;z-index:2147483000;\n  padding:6px 12px 6px 10px;border-radius:999px;background:rgba(13,17,24,.85);\n  border:1px solid rgba(45,212,191,.35);backdrop-filter:blur(6px);\n  box-shadow:0 4px 14px rgba(0,0,0,.35);color:#a7f3ea;font-size:12px}\n#thecast-conn-badge.floating.remote{border-color:rgba(129,140,248,.4);color:#c7d2fe}\nbody.thecast-collapsed [data-slot=sidebar] .logoRow{justify-content:center}\nbody.thecast-collapsed #thecast-conn-badge{width:36px;height:36px;padding:0;gap:0;justify-content:center}\nbody.thecast-collapsed #thecast-conn-badge .thecast-conn-badge-glyph{display:none}\nbody.thecast-collapsed #thecast-conn-badge .thecast-conn-badge-name{display:none}\nbody.thecast-collapsed #thecast-conn-badge .thecast-conn-badge-img{display:block}\nbody.thecast-collapsed [data-slot=sidebar] button[data-sidebar-toggle]{display:none}";
const CONNECTION_BADGE_ICONS = { local: "<svg viewBox=\"0 0 24 24\" width=\"16\" height=\"16\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"1.8\" stroke-linecap=\"round\" stroke-linejoin=\"round\"><rect x=\"2.5\" y=\"4\" width=\"19\" height=\"12.5\" rx=\"2.2\"/><path d=\"M8.5 20.5h7M12 16.5v4\"/></svg>", remote: "<svg viewBox=\"0 0 24 24\" width=\"16\" height=\"16\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"1.8\" stroke-linecap=\"round\" stroke-linejoin=\"round\"><path d=\"M7 18.5a4.5 4.5 0 0 1-.4-9 6 6 0 0 1 11.6 1.6A3.9 3.9 0 0 1 17.5 18.5z\"/></svg>" };
const CONNECTION_ICON_DATA_URL = "data:image/png;base64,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";

/* Replace the DSH brand with the active connection; click it to switch (or expand). */
async function applyConnectionBadge(targetWc) {
  const target = targetWc || dshWC();
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (!target || !/^https?:/i.test(target.getURL())) return;
  const conn = currentConnection();
  if (!conn) return;
  const detail = conn.kind === 'remote' ? conn.url : 'http://' + conn.host + ':' + conn.port;
  const payload = { label: conn.name, detail, remote: conn.kind === 'remote', icons: CONNECTION_BADGE_ICONS, icon: CONNECTION_ICON_DATA_URL };

  const body = [
    'var cfg=' + JSON.stringify(payload) + ';',
    'var ID="thecast-conn-badge";',
    'function ensure(){',
    'var badge=document.getElementById(ID);',
    'if(!badge){',
    'badge=document.createElement("div");badge.id=ID;',
    'var glyph=document.createElement("span");glyph.className="thecast-conn-badge-glyph";',
    'var img=document.createElement("img");img.className="thecast-conn-badge-img";img.alt="";img.src=cfg.icon;',
    'var name=document.createElement("span");name.className="thecast-conn-badge-name";',
    'badge.appendChild(glyph);badge.appendChild(img);badge.appendChild(name);',
    'badge.addEventListener("click",function(){',
    'if(document.body.classList.contains("thecast-collapsed")){var t=document.querySelector("[data-sidebar-toggle]");if(t)t.click();return;}',
    'if(window.thecast&&window.thecast.showPicker)window.thecast.showPicker();',
    '});',
    '}',
    'var slot=document.querySelector("[data-slot=sidebar]");',
    'var host=slot?slot.firstElementChild:null;',
    'var logoRow=host?host.firstElementChild:null;',
    'var inLogo=false;',
    'if(host&&logoRow&&/logoRow/i.test(logoRow.className||"")){',
    'inLogo=true;',
    'if(badge.parentNode!==logoRow||logoRow.firstElementChild!==badge){logoRow.insertBefore(badge,logoRow.firstElementChild);}',
    '}else if(!badge.isConnected){document.body.appendChild(badge);}',
    'var collapsed=Boolean(host)&&host.getBoundingClientRect().width<120;',
    'if(document.body.classList.contains("thecast-collapsed")!==collapsed)document.body.classList.toggle("thecast-collapsed",collapsed);',
    'badge.className=(inLogo?"thecast-conn-badge in-logo":"thecast-conn-badge floating")+(cfg.remote?" remote":"");',
    'var glyphEl=badge.querySelector(".thecast-conn-badge-glyph");',
    'var iconKey=cfg.remote?"remote":"local";',
    'if(glyphEl.getAttribute("data-icon")!==iconKey){glyphEl.innerHTML=cfg.icons[iconKey];glyphEl.setAttribute("data-icon",iconKey);}',
    'var label=badge.querySelector(".thecast-conn-badge-name");',
    'if(label.textContent!==cfg.label)label.textContent=cfg.label;',
    'badge.title=collapsed?cfg.label+" · 클릭해서 사이드바 열기":cfg.detail+" · 클릭해서 연결 전환";',
    '}',
    'ensure();',
    'if(!window.__thecastBadgeObserver){var scheduled=false;window.__thecastBadgeObserver=new MutationObserver(function(){if(scheduled)return;scheduled=true;requestAnimationFrame(function(){scheduled=false;ensure();});});window.__thecastBadgeObserver.observe(document.body,{childList:true,subtree:true});}',
  ].join('');

  try {
    await target.insertCSS(CONNECTION_BADGE_CSS);
    await target.executeJavaScript('(function(){' + body + '})();');
  } catch (err) {
    console.error('[thecast] badge injection failed:', err.message);
  }
}

const DRACULA_CSS = "html,body{background:#282a36 !important;}\nbody{color:#f8f8f2 !important;}\n.pI_x6G_frame,.wSkVaW_root,._emptyTabHost_123xe_145{background:#282a36 !important;}\n.pI_x6G_sidebarCol,.hHd-Xa_root{background:#21222c !important;}\n.uV2eYG_card,._bubble_1sgyj_1{background:#44475a !important;}\n._block_kjs70_4,._plain_kjs70_103,._header_1mqf1_10{background:#21222c !important;}\n._bannerWrap_kjs70_24{background:#282a36 !important;}\n.nyYjTG_file{background:#2b2e3f !important;}\n.hHd-Xa_newSession{background:#44475a !important;color:#f8f8f2 !important;}\n.YDXeBa_sessionRow.YDXeBa_selected,.R_Yw7q_frame{background:rgba(189,147,249,.16) !important;}\n::selection{background:#6272a4 !important;color:#f8f8f2 !important;}\na{color:#8be9fd !important;}\n[data-slot='conversation.composer']{background:transparent !important;}\n[data-slot='conversation.input.dock']{background:#21222c !important;border-color:#44475a !important;}\n[data-slot='conversation.composer.bar']{background:#21222c !important;}\n[data-slot='conversation.header']{background:#282a36 !important;}\n[data-slot='sidebar.session.row']:hover{background:rgba(189,147,249,.10) !important;}\n::-webkit-scrollbar-thumb{background:#44475a !important;}\n.uV2eYG_primary{background:#bd93f9 !important;color:#282a36 !important;}\n.wSkVaW_tabLabel{color:#8be9fd !important;}\n[data-slot='conversation.input.model']{color:#bd93f9 !important;}\n[data-slot='conversation.composer.dock']{color:#6272a4 !important;}";

/* Default Dracula palette for the DSH UI. */
async function applyDraculaTheme(targetWc) {
  const target = targetWc || dshWC();
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (!target || !/^https?:/i.test(target.getURL())) return;
  if (store().theme === 'default') return;
  try {
    await target.insertCSS(DRACULA_CSS);
  } catch (err) {
    console.error('[thecast] theme injection failed:', err.message);
  }
}

function rendererState() {
  const s = store();
  return {
    app: { name: APP_NAME, version: APP_VERSION, platform: process.platform },
    autoConnect: s.autoConnect,
    lastUsedId: s.lastUsedId,
    connections: s.items.map((item) => ({ ...item }))
  };
}

function saveConnection(input) {
  const s = store();
  const conn = normalizeConnection(input);
  const index = s.items.findIndex((item) => item.id === conn.id);
  if (index >= 0) s.items[index] = conn;
  else s.items.push(conn);
  persistStore();
  buildMenu();
  return rendererState();
}

function deleteConnection(id) {
  const s = store();
  if (s.items.length <= 1) throw new Error('연결이 하나뿐이라 삭제할 수 없습니다.');
  s.items = s.items.filter((item) => item.id !== id);
  if (s.lastUsedId === id) s.lastUsedId = s.items[0].id;
  persistStore();
  buildMenu();
  return rendererState();
}

/* ----------------------------------------------------------------- dsh ---- */

function dshCandidates() {
  const home = os.homedir();
  const list = [];
  if (IS_WIN) {
    if (process.env.APPDATA) list.push(path.join(process.env.APPDATA, 'npm', 'dsh.cmd'));
    list.push(path.join(home, 'AppData', 'Roaming', 'npm', 'dsh.cmd'));
    list.push('dsh.cmd');
  } else {
    list.push(path.join(home, '.local', 'lib', 'dsh', 'node_modules', '.bin', 'dsh'));
    list.push(path.join(home, '.local', 'bin', 'dsh'));
    list.push('/usr/local/bin/dsh');
    list.push('/opt/homebrew/bin/dsh');
    list.push('/usr/bin/dsh');
    list.push('dsh');
  }
  return list;
}

function resolveDsh(conn) {
  const tried = [];
  const ordered = [conn.dshBin, process.env.DSH_BIN, ...dshCandidates()].filter(Boolean);
  for (const candidate of ordered) {
    const looksLikePath = candidate.includes(path.sep) || candidate.endsWith('.cmd') || candidate.endsWith('.js');
    if (looksLikePath) {
      if (!fs.existsSync(candidate)) { tried.push(candidate); continue; }
      if (candidate.endsWith('.js')) {
        return { cmd: process.env.DSH_NODE || process.execPath, argsPrefix: [candidate], label: candidate };
      }
      return { cmd: candidate, argsPrefix: [], label: candidate };
    }
    return { cmd: candidate, argsPrefix: [], label: candidate };
  }
  throw new Error(
    'dsh 실행 파일을 찾지 못했습니다.\n' +
    'Node.js 24+ 와 @deepseek-ai/dsh 를 설치한 뒤 다시 시도하세요.\n' +
    '  npm install -g @deepseek-ai/dsh\n' +
    '탐색 경로: ' + tried.join(', ')
  );
}

/* ------------------------------------------------------------- auth fence -- */

function credentialsPath() {
  if (process.env.DSH_CREDENTIALS) return process.env.DSH_CREDENTIALS;
  const dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
  return path.join(dshHome, '.credentials.yaml');
}

const b64url = (buf) => Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

function browserSessionSecret() {
  const raw = fs.readFileSync(credentialsPath(), 'utf8');
  const match = /client-connection\/browser-session:[\s\S]*?secret:\s*([A-Za-z0-9_-]{20,})/.exec(raw);
  if (!match) throw new Error('browser-session secret not found in ' + credentialsPath());
  return Buffer.from(match[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64');
}

/* Same cookie shape "dsh web" issues for a launch URL. */
function mintAuthCookie(authority, days = 7) {
  const secret = browserSessionSecret();
  const issuedAt = Date.now();
  const expiresAt = issuedAt + days * 86400000;
  const payload = b64url(Buffer.from(JSON.stringify({ version: 1, authority, issuedAt, expiresAt }), 'utf8'));
  const sig = b64url(crypto.createHmac('sha256', secret).update(payload).digest());
  const name = 'dsh-auth-' + b64url(crypto.createHash('sha256').update(authority).digest());
  return { name, value: 'v1.' + payload + '.' + sig, expiresAt };
}

async function ensureSessionCookie(host, port) {
  const authority = host + ':' + port;
  const deadline = Date.now() + 25000;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const cookie = mintAuthCookie(authority);
      await session.defaultSession.cookies.set({
        url: 'http://' + authority + '/',
        name: cookie.name,
        value: cookie.value,
        expirationDate: cookie.expiresAt / 1000,
        httpOnly: true,
        secure: false,
        sameSite: 'lax'
      });
      return;
    } catch (err) {
      lastError = err;
      await sleep(400);
    }
  }
  throw new Error('dsh web 인증 쿠키를 준비하지 못했습니다: ' + (lastError ? lastError.message : 'unknown'));
}

/* --------------------------------------------------------------- server --- */

function probe(host, port, timeout = 1500) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (result) => { if (!done) { done = true; resolve(result); } };
    const req = http.get({ host, port, path: '/', timeout, headers: { 'user-agent': 'THECAST-AI/' + APP_VERSION } }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { if (body.length < 4096) body += chunk; });
      res.on('end', () => {
        if (res.statusCode === 200) return finish({ state: 'up', detail: 'ok' });
        if (res.statusCode === 401 && /dsh web authentication required/i.test(body)) return finish({ state: 'up', detail: 'auth-required' });
        finish({ state: 'other', detail: 'HTTP ' + res.statusCode });
      });
    });
    req.on('timeout', () => { req.destroy(); finish({ state: 'down', detail: 'timeout' }); });
    req.on('error', (err) => finish({ state: 'down', detail: err.code || err.message }));
  });
}

let serverProc = null;
let serverLogPath = null;
let serverConnId = null;

function startServer(conn) {
  const { cmd, argsPrefix, label } = resolveDsh(conn);
  const args = [
    ...argsPrefix,
    'web',
    '--no-open',
    '--host', conn.host,
    '--port', String(conn.port),
    ...(conn.trustedHosts || []).flatMap((h) => ['--trusted-host', h]),
    ...(conn.extraArgs || [])
  ];
  serverLogPath = path.join(app.getPath('logs'), 'server.log');
  fs.mkdirSync(path.dirname(serverLogPath), { recursive: true });
  const log = fs.createWriteStream(serverLogPath, { flags: 'a' });
  log.write('\n=== ' + new Date().toISOString() + '  [' + conn.name + '] ' + label + ' ' + args.slice(argsPrefix.length).join(' ') + '\n');

  serverProc = spawn(cmd, args, {
    cwd: conn.workspace || os.homedir(),
    env: { ...process.env, FORCE_COLOR: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    shell: IS_WIN
  });
  serverConnId = conn.id;
  serverProc.stdout.setEncoding('utf8');
  serverProc.stderr.setEncoding('utf8');
  serverProc.stdout.on('data', (chunk) => log.write(chunk));
  serverProc.stderr.on('data', (chunk) => log.write(chunk));
  serverProc.on('error', (err) => log.write('[spawn error] ' + err.message + '\n'));
  serverProc.on('exit', (code, signal) => {
    log.write('[exit] code=' + code + ' signal=' + signal + '\n');
    log.end();
    serverProc = null;
    serverConnId = null;
  });
  return serverProc;
}

function stopServer() {
  if (!serverProc) return;
  const proc = serverProc;
  serverProc = null;
  serverConnId = null;
  try { proc.kill('SIGTERM'); } catch { /* already gone */ }
}

async function waitForServer(conn, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await probe(conn.host, conn.port, 1200);
    if (result.state === 'up') return result;
    if (!serverProc) {
      throw new Error('dsh web 이 종료되었습니다. 로그: ' + (serverLogPath || '-'));
    }
    await sleep(400);
  }
  throw new Error('dsh web 이 ' + Math.round(timeoutMs / 1000) + '초 안에 준비되지 않았습니다.\n로그: ' + (serverLogPath || '-'));
}

/* ------------------------------------------------------------------ ui ---- */

let mainWindow = null;
let dshView = null;
const dshViews = new Map();
let loading = true;

const dshWC = () => (dshView && !dshView.webContents.isDestroyed() ? dshView.webContents : null);
const shellWC = () => (mainWindow && !mainWindow.isDestroyed() ? mainWindow.webContents : null);
let connectToken = 0;

function iconFile() {
  const packaged = path.join(process.resourcesPath || '', 'icon.png');
  const dev = path.join(__dirname, '..', 'build', 'icon.png');
  if (app.isPackaged && fs.existsSync(packaged)) return packaged;
  return fs.existsSync(dev) ? dev : undefined;
}

function prefs() {
  return readJson(prefsFile()) || {};
}

function savePrefs(patch) {
  writeJson(prefsFile(), { ...prefs(), ...patch });
}

function onStartPage() {
  const wc = dshWC();
  return Boolean(wc) && wc.getURL().startsWith('file:');
}

function sendToStart(channel, payload) {
  const wc = dshWC();
  if (!wc) return;
  if (onStartPage()) wc.send(channel, payload);
}

function progress(message) {
  sendToStart('thecast:progress', message);
}

/* Keep QR-login sessions alive for about a week instead of a short token TTL. */
const AUTH_COOKIE_SECONDS = 7 * 24 * 60 * 60;

async function persistAuthCookies(wc) {
  try {
    const current = wc.getURL();
    if (!/^https?:/i.test(current)) return;
    const origin = new URL(current).origin;
    const ses = wc.session;
    const cookies = await ses.cookies.get({ url: origin });
    const now = Math.floor(Date.now() / 1000);
    const target = now + AUTH_COOKIE_SECONDS;
    let changed = false;
    for (const cookie of cookies) {
      if (!/dsh[-_]?auth/i.test(cookie.name)) continue;
      if (cookie.expirationDate && cookie.expirationDate >= target - 3600) continue;
      await ses.cookies.set({
        url: origin,
        name: cookie.name,
        value: cookie.value,
        path: cookie.path || '/',
        secure: cookie.secure,
        httpOnly: cookie.httpOnly,
        sameSite: cookie.sameSite,
        expirationDate: target
      });
      changed = true;
    }
    if (changed) await ses.cookies.flushStore();
  } catch (err) {
    console.error('[cookies]', err.message);
  }
}

/* Harness UI tweaks: hide model/access pickers, rename tabs, trim sidebar entries. */
const HARNESS_UI_CSS = [
  '[data-slot="conversation.input.model"] > * { display: none !important; }',
  '[data-slot="conversation.input.permission"] > * { display: none !important; }',
  'button[aria-label="More conversation views"] { display: none !important; }',
  'button[aria-label="More actions"] { display: none !important; }',
  'button[aria-label="Open right sidebar"] { display: none !important; }',
  '[data-slot="conversation.composer.dock"] { display: none !important; }',
  '[data-composer-card] { padding: 6px 8px !important; }',
  '[data-composer-input] { min-height: 22px !important; padding: 2px 8px 0 14px !important; }',
  '[data-composer-card] > :last-child { height: 30px !important; min-height: 30px !important; }'
].join('\n');

function harnessUiScript() {
  try {
    return fs.readFileSync(path.join(__dirname, 'harness-ui.js'), 'utf8');
  } catch {
    return '';
  }
}

async function applyHarnessUi(wc) {
  try {
    const current = wc.getURL();
    if (!/llm\.blacksmithio\.com/i.test(current)) return;
    await wc.insertCSS(HARNESS_UI_CSS);
    const script = harnessUiScript();
    if (script) await wc.executeJavaScript(script);
  } catch (err) {
    console.error('[harness-ui]', err.message);
  }
}

/* Copy DSH user settings from the LLM harness to the DeepSeek view. */
function apiBaseFor(url) {
  return /\/harness\//i.test(String(url || '')) ? '/harness/api' : '/api';
}

function harnessWebContents() {
  for (const view of dshViews.values()) {
    try {
      if (/llm\.blacksmithio\.com\/harness/i.test(view.webContents.getURL())) return view.webContents;
    } catch { /* gone */ }
  }
  return null;
}

async function readHarnessSettings() {
  const wc = harnessWebContents();
  if (!wc) return null;
  const base = apiBaseFor(wc.getURL());
  const expr = 'fetch(' + JSON.stringify(base + '/settings/describe') + ',{method:"POST",headers:{"content-type":"application/json"},' +
    'body:JSON.stringify({type:"client-request",rpcId:"thecast-read",method:"settings/describe",payload:{args:{}}})})' +
    '.then(function(r){return r.json();})';
  try { return await wc.executeJavaScript(expr); } catch { return null; }
}

async function applyHarnessSettings(targetWc, opts) {
  const options = opts || {};
  if (!targetWc || !/deepseek\.blacksmithio\.com/i.test(targetWc.getURL())) return { ok: 0, total: 0 };
  const doc = await readHarnessSettings();
  const value = doc && doc.result && doc.result.ok ? doc.result.value : null;
  const namespaces = (value && value.namespaces) || [];
  const patches = namespaces
    .filter((n) => n && n.user && Object.keys(n.user).length > 0 && !(n.secrets && n.secrets.length))
    .map((n) => ({ ns: n.ns, patch: n.user }));
  if (!patches.length) return { ok: 0, total: 0 };

  const primary = apiBaseFor(targetWc.getURL());
  const alt = primary === '/api' ? '/harness/api' : '/api';
  const updateScript = (base) => '(async function(){var list=' + JSON.stringify(patches) + ';var ok=0;' +
    'for(var i=0;i<list.length;i++){try{' +
    'var r=await fetch(' + JSON.stringify(base + '/settings/update') + ',{method:"POST",headers:{"content-type":"application/json"},' +
    'body:JSON.stringify({type:"client-request",rpcId:"thecast-w"+i,method:"settings/update",payload:{args:{ns:list[i].ns,patch:list[i].patch}}})});' +
    'var j=await r.json();if(j&&j.result&&j.result.ok)ok++;}catch(e){}}return ok;})()';
  try {
    let ok = Number(await targetWc.executeJavaScript(updateScript(primary))) || 0;
    if (ok === 0) ok = Number(await targetWc.executeJavaScript(updateScript(alt))) || 0;
    if (options.reload && ok > 0) targetWc.reload();
    return { ok, total: patches.length };
  } catch {
    return { ok: 0, total: patches.length };
  }
}

function deepseekWebContents() {
  for (const view of dshViews.values()) {
    try {
      if (/deepseek\.blacksmithio\.com/i.test(view.webContents.getURL())) return view.webContents;
    } catch { /* gone */ }
  }
  return null;
}

function wireView(view, tabId) {
  const wc = view.webContents;

  wc.on('page-title-updated', (event) => {
    event.preventDefault();
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.setTitle(APP_NAME);
  });

  wc.setWindowOpenHandler(({ url }) => {
    const conn = currentConnection();
    if (conn && conn.kind === 'remote' && /^https?:/i.test(url)) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          width: 1100,
          height: 800,
          backgroundColor: '#282a36',
          autoHideMenuBar: true,
          webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true }
        }
      };
    }
    if (/^https?:/i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });

  wc.on('will-navigate', (event, url) => {
    if (url.startsWith('file:')) return;
    const conn = currentConnection();
    if (conn && conn.kind === 'remote') {
      if (!/^https?:/i.test(url)) event.preventDefault();
      return;
    }
    const target = currentTarget();
    if (target && !url.startsWith(target)) {
      event.preventDefault();
      if (/^https?:/i.test(url)) shell.openExternal(url);
    }
  });

  wc.on('did-finish-load', () => {
    applyDraculaTheme(wc);
    applyConnectionBadge(wc);
    applyHarnessUi(wc);
    persistAuthCookies(wc);
    setTimeout(() => persistAuthCookies(wc), 4000);
    if (/deepseek\.blacksmithio\.com/i.test(wc.getURL())) {
      setTimeout(() => { applyHarnessSettings(wc).catch(() => {}); }, 2500);
    }
  });

  wc.on('did-fail-load', (_event, code, description, failedUrl, isMainFrame) => {
    if (!isMainFrame || code === -3) return;
    if (!loading && tabId === (uiState && uiState.activeId)) {
      failConnect('페이지를 불러오지 못했습니다.' + String.fromCharCode(10) + description + ' (' + code + ')' + String.fromCharCode(10) + failedUrl);
    }
  });
}

function ensureDshView(tabId) {
  if (dshViews.has(tabId)) return dshViews.get(tabId);
  const view = new WebContentsView({
    webPreferences: {
      partition: 'persist:thecast-harness',
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: true
    }
  });
  dshViews.set(tabId, view);
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.contentView.addChildView(view);
  wireView(view, tabId);
  const [w, h] = mainWindow.getContentSize();
  try { view.setBounds({ x: 0, y: 46, width: w, height: Math.max(0, h - 46) }); } catch { /* ignore */ }
  try { view.setVisible(false); } catch { /* ignore */ }
  return view;
}

function activateView(tabId) {
  if (!uiState) return;
  const tab = uiState.tabs.find((t) => t.id === tabId);
  const isDsh = Boolean(tab) && tab.kind === 'dsh';
  for (const [id, view] of dshViews.entries()) {
    try { view.setVisible(isDsh && id === tabId); } catch { /* gone */ }
  }
  dshView = isDsh ? (dshViews.get(tabId) || null) : null;
  if (isDsh && dshView && mainWindow) {
    const [w, h] = mainWindow.getContentSize();
    try { dshView.setBounds({ x: 0, y: 46, width: w, height: Math.max(0, h - 46) }); } catch { /* ignore */ }
  }
}

function tabIdForWebContents(wc) {
  for (const [id, view] of dshViews.entries()) {
    if (view.webContents === wc) return id;
  }
  return null;
}

function newDshTab(title) {
  if (!uiState) loadUiState();
  const id = 'conn-' + Date.now().toString(36);
  uiState.tabs.push({ id, kind: 'dsh', title: title || '새 연결', connId: null });
  uiState.activeId = id;
  saveUiState();
  return id;
}

function closeDshTab(tabId) {
  const view = dshViews.get(tabId);
  if (view) {
    try { mainWindow.contentView.removeChildView(view); } catch { /* ignore */ }
    try { view.webContents.close(); } catch { /* ignore */ }
    dshViews.delete(tabId);
  }
  uiState.tabs = uiState.tabs.filter((t) => t.id !== tabId);
  if (!uiState.tabs.some((t) => t.kind === 'dsh')) {
    const id = 'conn-' + Date.now().toString(36);
    uiState.tabs.push({ id, kind: 'dsh', title: '새 연결', connId: null });
    ensureDshView(id).webContents.loadFile(startPage()).catch(() => {});
  }
  if (!uiState.tabs.some((t) => t.id === uiState.activeId)) {
    uiState.activeId = (uiState.tabs.find((t) => t.kind === 'dsh') || uiState.tabs[0]).id;
  }
  saveUiState();
  activateView(uiState.activeId);
  broadcastTabs();
}

function createWindow() {
  const bounds = prefs().windowBounds || {};
  mainWindow = new BrowserWindow({
    x: bounds.x,
    y: bounds.y,
    width: bounds.width || 1440,
    height: bounds.height || 940,
    minWidth: 900,
    minHeight: 620,
    show: true,
    transparent: false,
    backgroundColor: '#282a36',
    title: APP_NAME,
    icon: iconFile(),
    autoHideMenuBar: false,
    webPreferences: {
      preload: path.join(__dirname, 'shell-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: true
    }
  });

  mainWindow.loadFile(path.join(__dirname, 'shell.html'));

  const initialTab = uiState && uiState.tabs.some((t) => t.id === uiState.activeId) ? uiState.activeId : 'dsh';
  ensureDshView(initialTab);
  activateView(initialTab);

  const layout = () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    const [w, h] = mainWindow.getContentSize();
    for (const view of dshViews.values()) {
      try { view.setBounds({ x: 0, y: 46, width: w, height: Math.max(0, h - 46) }); } catch { /* gone */ }
    }
  };
  layout();
  mainWindow.on('resize', layout);

  mainWindow.on('close', () => {
    try { savePrefs({ windowBounds: mainWindow.getNormalBounds() }); } catch { }
  });

  const boot = dshViews.get(initialTab);
  if (boot) boot.webContents.loadFile(startPage()).catch(() => {});
  return mainWindow;
}

function currentConnection() {
  const s = store();
  return s.items.find((item) => item.id === s.lastUsedId) || null;
}

function currentTarget() {
  const s = store();
  const conn = s.items.find((item) => item.id === s.lastUsedId);
  if (!conn) return '';
  return conn.kind === 'remote' ? conn.url : 'http://' + conn.host + ':' + conn.port;
}

async function showPicker() {
  connectToken++;
  loading = true;
  const wc = dshWC();
  if (!mainWindow || mainWindow.isDestroyed() || !wc) return;
  mainWindow.setTitle(APP_NAME);
  try {
    await wc.loadFile(startPage());
  } catch { /* window gone */ }
}

function openPickerTab() {
  if (!uiState) loadUiState();
  const id = newDshTab('새 연결');
  ensureDshView(id);
  activateView(id);
  saveUiState();
  broadcastTabs();
  const view = dshViews.get(id);
  if (view) view.webContents.loadFile(startPage()).catch(() => {});
}

async function failConnect(message) {
  loading = false;
  const wc = dshWC();
  if (!mainWindow || mainWindow.isDestroyed() || !wc) return;
  if (!onStartPage()) {
    try { await wc.loadFile(startPage()); } catch { /* window gone */ }
  }
  wc.send('thecast:error', String(message));
  mainWindow.setTitle(APP_NAME + ' — 연결 실패');
}

let cachedLocalToken = '';

/* DSH web requires a per-process launch token; read the current one from the service journal. */
function localWebToken() {
  if (cachedLocalToken) return cachedLocalToken;
  try {
    const out = execFileSync('/bin/bash', ['-lc',
      "journalctl --user -u dsh-web --no-pager -n 4000 2>/dev/null | grep -o 'token=[A-Za-z0-9_-]*' | tail -1"
    ], { timeout: 5000, encoding: 'utf8' });
    const m = String(out || '').trim().match(/token=([A-Za-z0-9_-]+)/);
    if (m) cachedLocalToken = m[1];
  } catch { /* ignore */ }
  return cachedLocalToken;
}

function loadUrl(url, token) {
  return new Promise((resolve, reject) => {
    const win = mainWindow;
    const wc = dshWC();
    if (!win || win.isDestroyed() || !wc) return reject(new Error('window closed'));
    if (token !== connectToken) return resolve();

    let settled = false;
    const onFinish = () => {
      if (settled || token !== connectToken) return;
      settled = true;
      wc.removeListener('did-fail-load', onFail);
      loading = false;
      setTimeout(() => { if (win && !win.isDestroyed()) win.show(); }, 60);
      resolve();
    };
    const onFail = (_e, code, description, failedUrl, isMainFrame) => {
      if (settled || !isMainFrame || code === -3) return;
      settled = true;
      wc.removeListener('did-finish-load', onFinish);
      reject(new Error(description + ' (' + code + ')\n' + failedUrl));
    };
    wc.once('did-finish-load', onFinish);
    wc.on('did-fail-load', onFail);
    wc.loadURL(url).catch((err) => { if (!settled) { settled = true; reject(err); } });
  });
}

/* Add the login-free local connection only where a local dsh web is actually reachable. */
async function ensureLocalConnection() {
  const s = store();
  const isLocal = (item) => (item.kind === 'local'
    ? String(item.host || '') === '127.0.0.1' && Number(item.port) === 3080
    : /^https?:\/\/(127\.0\.0\.1|localhost):3080\/?$/i.test(String(item.url || '')));
  const dropAuto = () => {
    const before = s.items.length;
    s.items = s.items.filter((item) => !(isLocal(item) && item.autoLocal === true));
    if (s.items.length !== before) {
      if (s.lastUsedId && !s.items.some((i) => i.id === s.lastUsedId)) s.lastUsedId = s.items[0] ? s.items[0].id : '';
      persistStore();
      buildMenu();
    }
  };
  if (process.platform !== 'linux') return dropAuto();
  let reachable = false;
  try {
    const result = await probe('127.0.0.1', 3080);
    reachable = Boolean(result && result.state === 'up');
  } catch { reachable = false; }
  if (!reachable) return dropAuto();
  const existing = s.items.find(isLocal);
  if (!existing) {
    s.items.push(normalizeConnection({ id: 'local-dsh', kind: 'local', name: '로컬', host: '127.0.0.1', port: 3080, autoStart: false, autoLocal: true }));
    persistStore();
    buildMenu();
  } else if (existing.kind !== 'local' || existing.name !== '로컬') {
    const converted = normalizeConnection({ id: existing.id, kind: 'local', name: '로컬', host: '127.0.0.1', port: 3080, autoStart: false, autoLocal: true });
    s.items[s.items.indexOf(existing)] = converted;
    if (s.lastUsedId === existing.id) s.lastUsedId = converted.id;
    persistStore();
    buildMenu();
  }
  if (s.localDefaultApplied !== true) {
    const local = s.items.find(isLocal);
    if (local) {
      s.lastUsedId = local.id;
      s.autoConnect = true;
      s.localDefaultApplied = true;
      persistStore();
    }
  }
}

async function connectById(id, opts) {
  const options = opts || {};
  const s = store();
  const conn = s.items.find((item) => item.id === id);
  if (!conn) throw new Error('연결을 찾을 수 없습니다.');

  s.lastUsedId = conn.id;
  persistStore();
  buildMenu();
  loading = true;
  const token = ++connectToken;

  if (!uiState) loadUiState();
  let tabId = options.tabId || (options.sender ? tabIdForWebContents(options.sender) : null);
  if (!tabId) {
    const existing = uiState.tabs.find((t) => t.kind === 'dsh' && t.connId === conn.id);
    const active = uiState.tabs.find((t) => t.id === uiState.activeId);
    if (existing) tabId = existing.id;
    else if (active && active.kind === 'dsh' && !active.connId) tabId = active.id;
    else tabId = newDshTab(conn.name);
  }
  const tab = uiState.tabs.find((t) => t.id === tabId);
  if (tab) { tab.title = conn.name; tab.connId = conn.id; }
  ensureDshView(tabId);
  activateView(tabId);
  broadcastTabs();
  saveUiState();

  if (conn.kind === 'remote') {
    if (!/^https?:\/\//i.test(conn.url)) throw new Error('원격 서버 URL 은 http:// 또는 https:// 로 시작해야 합니다.');
    progress('원격 서버에 연결하는 중… (' + conn.url + ')');
    await loadUrl(conn.url.replace(/\/+$/, '') + '/', token);
    return;
  }

  const authority = conn.host + ':' + conn.port;
  progress('로컬 서버 확인 중… (' + authority + ')');
  let health = await probe(conn.host, conn.port);
  if (token !== connectToken) return;

  if (health.state !== 'up') {
    if (health.state === 'other') {
      throw new Error(authority + ' 포트를 다른 프로그램이 사용하고 있습니다 (' + health.detail + ').\n연결 설정에서 다른 포트를 사용하세요.');
    }
    if (!conn.autoStart) {
      throw new Error('로컬 dsh web 서버가 실행 중이 아닙니다.\n연결 설정에서 자동 실행을 켜거나 dsh web 을 먼저 실행하세요.');
    }
    progress('dsh web 서버를 시작하는 중… (첫 실행은 조금 걸릴 수 있습니다)');
    startServer(conn);
    await waitForServer(conn, 120000);
    if (token !== connectToken) return;
  }

  progress('인증 세션을 준비하는 중…');
  await ensureSessionCookie(conn.host, conn.port);
  if (token !== connectToken) return;

  progress('UI 를 불러오는 중…');
  await loadUrl('http://' + authority + '/', token);
}

/* ----------------------------------------------------------------- menu --- */

function buildMenu() {
  const s = store();
  const targets = s.items.map((item) => ({
    type: 'radio',
    checked: item.id === s.lastUsedId,
    label: item.name + (item.kind === 'remote' ? '  (원격)' : '  (' + item.host + ':' + item.port + ')'),
    click: () => { connectById(item.id).catch((err) => failConnect(err.message)); }
  }));

  const template = [
    ...(IS_MAC ? [{
      label: APP_NAME,
      submenu: [
        { role: 'about', label: APP_NAME + ' 정보' },
        { label: '업데이트 확인…', click: () => { updater.check(true).catch(() => {}); } },
        { type: 'separator' },
        { label: '연결 목록 열기', click: () => showPicker() },
        { type: 'separator' },
        { role: 'hide', label: '숨기기' },
        { role: 'quit', label: APP_NAME + ' 종료' }
      ]
    }] : []),
    {
      label: '파일',
      submenu: [
        { type: 'separator' },
        { label: '연결 설정 파일 열기', click: () => shell.openPath(connectionsFile()) },
        { label: '로그 폴더 열기', click: () => shell.openPath(app.getPath('logs')) },
        { type: 'separator' },
        IS_MAC ? { role: 'close', label: '창 닫기' } : { role: 'quit', label: '종료' }
      ]
    },
    {
      label: '연결',
      submenu: [
        { label: '연결 목록…', accelerator: 'CmdOrCtrl+Shift+O', click: () => showPicker() },
        { type: 'separator' },

        ...targets,
        { type: 'separator' },
        { label: '새 연결 탭', accelerator: 'CmdOrCtrl+Shift+O', click: () => { openPickerTab(); } }
      ]
    },
    {
      label: '편집',
      submenu: [
        { role: 'undo', label: '실행 취소' },
        { role: 'redo', label: '다시 실행' },
        { type: 'separator' },
        { role: 'cut', label: '잘라내기' },
        { role: 'copy', label: '복사' },
        { role: 'paste', label: '붙여넣기' },
        { role: 'selectAll', label: '전체 선택' }
      ]
    },
    {
      label: '보기',
      submenu: [
        { role: 'reload', label: '새로 고침' },
        { role: 'forceReload', label: '강제 새로 고침' },
        { role: 'toggleDevTools', label: '개발자 도구' },
        { type: 'separator' },
        { role: 'resetZoom', label: '기본 크기' },
        { role: 'zoomIn', label: '확대' },
        { role: 'zoomOut', label: '축소' },
        { type: 'separator' },
        { role: 'togglefullscreen', label: '전체 화면' }
      ]
    },
    {
      label: '서버',
      submenu: [
        {
          label: '서버 상태',
          click: async () => {
            const current = store().items.find((item) => item.id === store().lastUsedId);
            const health = current && current.kind === 'local' ? await probe(current.host, current.port) : { state: 'remote' };
            await dialog.showMessageBox({
              type: 'info',
              title: 'THECAST-AI 서버 상태',
              message: 'THECAST-AI ' + APP_VERSION,
              detail: [
                '연결: ' + (current ? current.name : '-'),
                '대상: ' + (current ? (current.kind === 'remote' ? current.url : 'http://' + current.host + ':' + current.port) : '-'),
                '상태: ' + (health.state === 'up' ? '정상' : health.state),
                '서버 프로세스: ' + (serverProc ? '이 앱이 시작함 (' + (serverConnId || '') + ')' : '기존 프로세스 사용'),
                '설정: ' + connectionsFile(),
                '로그: ' + (serverLogPath || path.join(app.getPath('logs'), 'server.log'))
              ].join('\n')
            });
          }
        },
        { label: '서버 재시작', click: () => { stopServer(); setTimeout(() => { connectById(store().lastUsedId).catch((err) => failConnect(err.message)); }, 400); } },
        { type: 'separator' },
        { label: '서버 로그 열기', click: () => shell.openPath(serverLogPath || path.join(app.getPath('logs'), 'server.log')) },
        { type: 'separator' },
        { label: 'Mac 제어 서버 시작', click: () => { startControl().then(() => showControlInfo()).catch((err) => dialog.showMessageBox({ type: 'error', message: '제어 서버 시작 실패', detail: err.message })); } },
        { label: 'Mac 제어 서버 중지', click: () => { stopControl(); } },
        { label: 'Mac 제어 LAN 공개 (0.0.0.0)', click: () => { saveControlConfig({ bind: '0.0.0.0' }); macControl.stop(); startControl().then(() => showControlInfo()).catch((err) => dialog.showMessageBox({ type: 'error', message: 'LAN 공개 실패', detail: err.message })); } },
        { label: 'Mac 제어 터널 시작', click: async () => { try { const r = await macControl.startTunnel(controlConfig().cloudflared || undefined); dialog.showMessageBox({ type: 'info', message: '터널 준비 완료', detail: r.url }); } catch (err) { dialog.showMessageBox({ type: 'error', message: '터널 시작 실패', detail: err.message }); } } },
        { label: 'Mac 제어 정보', click: () => { showControlInfo(); } },
        { type: 'separator' },
        { label: 'LLM 설정을 DeepSeek로 동기화', click: async () => { const wc = deepseekWebContents(); if (!wc) return dialog.showMessageBox({ type: 'info', message: 'DeepSeek 탭을 먼저 연결해 주세요.' }); const r = await applyHarnessSettings(wc, { reload: true }); dialog.showMessageBox({ type: 'info', message: '설정 동기화', detail: r.ok + ' / ' + r.total + ' 항목 적용' }); } }
      ]
    },
    {
      label: '도움말',
      submenu: [
        {
          label: 'THECAST-AI 정보',
          click: () => dialog.showMessageBox({
            type: 'info',
            title: APP_NAME,
            message: APP_NAME + ' ' + APP_VERSION,
            detail: 'DeepSeek Harness 데스크톱 애플리케이션\nElectron ' + process.versions.electron + ' / Chromium ' + process.versions.chrome + '\nNode ' + process.versions.node
          })
        },
        { label: 'DeepSeek Harness GitHub', click: () => shell.openExternal('https://github.com/deepseek-ai/deepseek-harness') },
        { type: 'separator' },
        { label: '업데이트 확인', click: () => { updater.check(true).catch(() => {}); } }
      ]
    }
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

/* -------------------------------------------------------------- tabs ------ */
let uiState = null;

const tabsFile = () => path.join(app.getPath('userData'), 'chat.json');

function loadUiState() {
  const saved = readJson(tabsFile()) || {};
  const tabs = (Array.isArray(saved.tabs) ? saved.tabs : [])
    .filter((t) => t && t.id && t.kind === 'dsh')
    .map((t) => ({ id: t.id, kind: 'dsh', title: t.title || '연결', connId: t.connId || null }));
  if (!tabs.some((t) => t.id === 'dsh')) tabs.unshift({ id: 'dsh', kind: 'dsh', title: '새 연결' });
  uiState = {
    tabs,
    activeId: saved.activeId && tabs.some((t) => t.id === saved.activeId) ? saved.activeId : 'dsh'
  };
}

function saveUiState() {
  if (!uiState) return;
  writeJson(tabsFile(), { tabs: uiState.tabs, activeId: uiState.activeId });
}

function activeConnUrl() {
  const tab = uiState && uiState.tabs.find((t) => t.id === uiState.activeId);
  const conn = tab && tab.connId ? store().items.find((i) => i.id === tab.connId) : null;
  return conn ? String(conn.url || '') : '';
}

function broadcastTabs() {
  const wc = shellWC();
  if (!wc || !uiState) return;
  wc.send('ui:tabs', { tabs: uiState.tabs, activeId: uiState.activeId, connUrl: activeConnUrl() });
}

function applyActiveTab() {
  if (!uiState) return;
  activateView(uiState.activeId);
}

function registerTabIpc() {
  ipcMain.handle('ui:getState', () => ({
    tabs: uiState.tabs,
    activeId: uiState.activeId,
    connUrl: activeConnUrl(),
    icon: CONNECTION_ICON_DATA_URL
  }));

  ipcMain.handle('ui:closeTab', (_event, id) => {
    const closing = uiState.tabs.find((t) => t.id === id);
    if (closing && closing.kind === 'dsh') { closeDshTab(id); return true; }
    return false;
  });

  ipcMain.handle('ui:selectTab', (_event, id) => {
    if (!uiState.tabs.some((t) => t.id === id)) return false;
    uiState.activeId = id;
    saveUiState();
    applyActiveTab();
    broadcastTabs();
    return true;
  });

  ipcMain.on('ui:mounted', () => { applyActiveTab(); broadcastTabs(); });
}

/* ------------------------------------------------------------- control --- */
function controlConfig() {
  const p = prefs();
  const cfg = Object.assign({ enabled: true, port: 9330, bind: '127.0.0.1', token: '', cloudflared: '' }, p.control || {});
  /* DSH owns 9230; migrate the old default to 9330 (fallback handles conflicts). */
  if (cfg.port === 9230) cfg.port = 9330;
  return cfg;
}

function saveControlConfig(patch) {
  savePrefs({ control: Object.assign(controlConfig(), patch) });
}

function startControl() {
  let cfg = controlConfig();
  if (!cfg.token) {
    cfg = Object.assign(cfg, { token: crypto.randomBytes(18).toString('hex') });
    saveControlConfig({ token: cfg.token });
  }
  return macControl.start({ token: cfg.token, port: cfg.port, bind: cfg.bind });
}

function stopControl() { macControl.stop(); }

async function showControlInfo() {
  const info = macControl.info();
  const cfg = controlConfig();
  await dialog.showMessageBox({
    type: 'info',
    title: 'Mac 제어',
    message: info.running ? '제어 서버 실행 중' : '제어 서버 중지됨',
    detail: [
      info.running ? ('URL: http://' + info.host + ':' + info.port) : 'URL: -',
      '토큰: ' + (cfg.token || '-'),
      '터널: ' + (info.tunnel || '없음'),
      '',
      '테스트:',
      '  curl -H "Authorization: Bearer <토큰>" http://' + (info.host || '127.0.0.1') + ':' + (info.port || 9230) + '/health'
    ].join('\n')
  });
}

/* ---------------------------------------------------------------- ipc ----- */

function registerIpc() {
  ipcMain.handle('thecast:state', () => rendererState());

  ipcMain.handle('thecast:connect', async (event, id) => {
    try {
      await connectById(id, { sender: event.sender });
      return { ok: true };
    } catch (err) {
      await failConnect(err.message);
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('thecast:save', (_event, input) => {
    const conn = normalizeConnection(input);
    const state = saveConnection(conn);
    return { state, savedId: conn.id };
  });

  ipcMain.handle('thecast:delete', (_event, id) => deleteConnection(id));

  ipcMain.handle('thecast:set-auto-connect', (_event, value) => {
    store().autoConnect = Boolean(value);
    persistStore();
    return rendererState();
  });

  ipcMain.on('thecast:picker', () => { showPicker(); });
  ipcMain.on('thecast:quit', () => app.quit());
  ipcMain.on('thecast:open-settings', () => { shell.openPath(connectionsFile()); });
}

/* ------------------------------------------------------------ self test --- */

function runSelfTest() {
  const out = [];
  try {
    const initial = rendererState();
    out.push({ step: 'initial', count: initial.connections.length, lastUsedId: initial.lastUsedId });

    const savedState = saveConnection({ id: 'selftest', name: '테스트 원격', kind: 'remote', url: 'https://example.com/' });
    out.push({ step: 'save', count: savedState.connections.length, added: savedState.connections.some((c) => c.id === 'selftest' && c.url === 'https://example.com') });

    const updatedState = saveConnection({ id: 'local', name: '로컬 이름 변경', kind: 'local', host: '127.0.0.1', port: 3081 });
    out.push({ step: 'update', renamed: updatedState.connections.some((c) => c.id === 'local' && c.name === '로컬 이름 변경' && c.port === 3081) });

    const afterDelete = deleteConnection('selftest');
    out.push({ step: 'delete', count: afterDelete.connections.length, removed: !afterDelete.connections.some((c) => c.id === 'selftest') });

    let guard = false;
    try { deleteConnection(afterDelete.items ? afterDelete.items[0].id : 'local'); } catch { guard = true; }
    out.push({ step: 'last-guard', prevented: guard });

    out.push({ step: 'file', path: connectionsFile(), exists: fs.existsSync(connectionsFile()) });
    console.log('[selftest] ' + JSON.stringify(out));
  } catch (err) {
    console.log('[selftest] FAILED ' + err.message);
    process.exitCode = 1;
  } finally {
    setTimeout(() => app.quit(), 100);
  }
}

/* ----------------------------------------------------------------- boot --- */

const gotLock = IS_SMOKE ? true : app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(async () => {
    session.defaultSession.setPermissionRequestHandler((_wc, permission, callback) => {
      const allowed = ['clipboard-read', 'clipboard-sanitized-write', 'notifications', 'fullscreen', 'media'];
      callback(allowed.includes(permission));
    });

    buildMenu();
    loadUiState();

    if (process.argv.includes('--self-test')) {
      runSelfTest();
      return;
    }

    createWindow();
    registerIpc();
    registerTabIpc();
    updater.setupUpdater();
    if (controlConfig().enabled) startControl().catch((err) => console.error('[control]', err.message));

    await ensureLocalConnection();
    const s = store();
    const autoId = s.lastUsedId && s.items.some((item) => item.id === s.lastUsedId)
      ? s.lastUsedId
      : (s.items[0] ? s.items[0].id : '');

    if ((s.autoConnect && autoId) || (IS_SMOKE && autoId)) {
      connectById(autoId).catch((err) => failConnect(err.message));
    }

    if (IS_SMOKE) {
      setTimeout(async () => {
        try {
          const image = await (dshWC() || mainWindow.webContents).capturePage();
          const out = process.env.THECAST_SMOKE_OUT || path.join(os.tmpdir(), 'thecast-smoke.png');
          fs.writeFileSync(out, image.toPNG());
          console.log('[smoke] captured ' + out + ' ' + image.getSize().width + 'x' + image.getSize().height);
          console.log('[smoke] title=' + mainWindow.getTitle() + ' url=' + dshWC().getURL());
          console.log('[smoke] ok');
        } catch (err) {
          console.error('[smoke] failed: ' + err.message);
          process.exitCode = 1;
        } finally {
          setTimeout(() => app.quit(), 200);
        }
      }, 7000);
    }
  });
}

app.on('activate', () => {
  if (!mainWindow || mainWindow.isDestroyed()) { createWindow(); return; }
  if (mainWindow.isMinimized()) mainWindow.restore();
  if (!mainWindow.isVisible()) mainWindow.show();
  mainWindow.focus();
  applyActiveTab();
  updater.check(false).catch(() => {});
});

app.on('window-all-closed', () => {
  if (!IS_MAC) app.quit();
});

app.on('before-quit', () => {
  const stop = prefs().stopServerOnQuit === true;
  if (stop) stopServer();
});

process.on('uncaughtException', (err) => {
  console.error('[thecast] uncaught:', err);
  try { failConnect(err.stack || err.message); } catch { /* noop */ }
});