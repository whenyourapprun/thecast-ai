'use strict';

// Keep the original session partition so existing SSO logins survive upgrades.
const { openCode, connectionStore, tabState, writeProfile, openCodeStatus } = require('./llm-connections');
const partition = 'persist:thecast-harness';

const { app, BrowserWindow, Menu, ipcMain, shell, session, nativeTheme, dialog, WebContentsView } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const crypto = require('node:crypto');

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

let storeCache = null;
let profileWritable = false;

function store() {
  if (!storeCache) {
    storeCache = connectionStore(readJson(connectionsFile()));
    try {
      writeProfile(connectionsFile(), storeCache, true);
      profileWritable = true;
      writeProfile(path.join(userDataDir(), 'chat.json'), tabState, true);
    } catch (err) {
      console.error('[thecast] cannot migrate connection settings:', err.code);
    }
  }
  return storeCache;
}

const CONNECTION_BADGE_CSS = "[data-slot=\"sidebar\"] button[class*=\"_brand\"]{display:none !important}\n#thecast-conn-badge{display:flex;align-items:center;gap:8px;min-width:0;\n  font:600 13px/1.35 -apple-system,\"Noto Sans KR\",\"Segoe UI\",system-ui,sans-serif;\n  letter-spacing:.01em;color:#e7ecf5;cursor:pointer}\n#thecast-conn-badge.in-logo{flex:1 1 auto;max-width:100%;padding:6px 8px;border-radius:9px;margin-right:2px}\n#thecast-conn-badge.in-logo:hover{background:rgba(148,163,184,.08)}\n#thecast-conn-badge .thecast-conn-badge-glyph{display:grid;place-items:center;width:20px;height:20px;flex:0 0 auto;color:#2dd4bf}\n#thecast-conn-badge.remote .thecast-conn-badge-glyph{color:#818cf8}\n#thecast-conn-badge .thecast-conn-badge-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}\n#thecast-conn-badge .thecast-conn-badge-img{display:none;width:26px;height:26px;border-radius:7px;object-fit:cover;flex:0 0 auto}\n#thecast-conn-badge.floating{position:fixed;top:12px;left:12px;z-index:2147483000;\n  padding:6px 12px 6px 10px;border-radius:999px;background:rgba(13,17,24,.85);\n  border:1px solid rgba(45,212,191,.35);backdrop-filter:blur(6px);\n  box-shadow:0 4px 14px rgba(0,0,0,.35);color:#a7f3ea;font-size:12px}\n#thecast-conn-badge.floating.remote{border-color:rgba(129,140,248,.4);color:#c7d2fe}\nbody.thecast-collapsed [data-slot=sidebar] .logoRow{justify-content:center}\nbody.thecast-collapsed #thecast-conn-badge{width:36px;height:36px;padding:0;gap:0;justify-content:center}\nbody.thecast-collapsed #thecast-conn-badge .thecast-conn-badge-glyph{display:none}\nbody.thecast-collapsed #thecast-conn-badge .thecast-conn-badge-name{display:none}\nbody.thecast-collapsed #thecast-conn-badge .thecast-conn-badge-img{display:block}\nbody.thecast-collapsed [data-slot=sidebar] button[data-sidebar-toggle]{display:none}";
const CONNECTION_BADGE_ICONS = { local: "<svg viewBox=\"0 0 24 24\" width=\"16\" height=\"16\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"1.8\" stroke-linecap=\"round\" stroke-linejoin=\"round\"><rect x=\"2.5\" y=\"4\" width=\"19\" height=\"12.5\" rx=\"2.2\"/><path d=\"M8.5 20.5h7M12 16.5v4\"/></svg>", remote: "<svg viewBox=\"0 0 24 24\" width=\"16\" height=\"16\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"1.8\" stroke-linecap=\"round\" stroke-linejoin=\"round\"><path d=\"M7 18.5a4.5 4.5 0 0 1-.4-9 6 6 0 0 1 11.6 1.6A3.9 3.9 0 0 1 17.5 18.5z\"/></svg>" };
const CONNECTION_ICON_DATA_URL = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAHK0lEQVR42u1YbUhUaRt+zsecMzM5MKGNSjPjouPHjNbrTkK2QRCkUduUUVlIWWuEthms0dL27rs/Yo1gAytE+rPLLkOgRR8qQRnRrhnl62SjkFJWYjWjztiO0ex4RmfOud8f98thVms3zQkWzvVjGJ774Tn35/Vc5xCiQIECBQoUKFCgQIECBR8OhmFomsb/FEX9gyP553mPHjc0NKxfvx7/2+321NTUoqKi/v7+zMxMQohcnPkFPS+dAwCEkL0VFQUFBQCwbNmy9PR0v99vMpmsVuuCBQvilzv6AxPPsmxiYuK6desYhvk9EPD7/RaLJTMzs7m5WZKkaDQqSZIoihRF0TT91taiafpdprgHAADRaNTv97vd7uXLl0+Gw1arlRDS1NQUjUYBAMeaZVnciSuxrlMUJUmSJEnTTO8Pds65BwCdTvf14a81Wo0gCFmZWWZzWnFxcSgUYhiG5/mWlpZQKEQIef36Nc/zKSkp4+Pjb968kb2XJIkQYjAYWJYdHh4WRVFe/EgVUKlUn9o/LSgosNvteUvyKJpKSkrKteXabLbc3NxFixbhbBw/fnxsbGxoaGh4ePjkyZMMwzAMI0lSQUHBnTt3fD6f1+vt7+/fuHGjJElxmvW/gcFgWLt2rd/vP1VXl52TLa9XVFQAAACcPXu2urr6t19/A4Dy8nKkKUEQAoHAd//57vDhw8+ePQOADZ9/jqzw8W4uQsjSpUs3bdrEcdzExETFF1/k5OQUFRWpVCqapsvLywFg//79csXGA+MtzS2EkI6ODt/oaCxB9bjdT548YRhmVgPNzp2/aFoURZvNZrFYLl++rFarCSELEhIePXr08uVLAJAkCSNsb29nGEalUoXDYb/fr9MlcByX/6/8qchUW1ubVqMlFAmHw2mffKLX6zMyMgYGBt5/GNg5ey9JktVqzc7OvnLlyv/vKQBJkiiKEgQBWxlzybIsMilFURRNoWcURYmiKAgC8kEkErl+/booiuFwGPktjhVA7rNarVarFb3HR4ozCBHrgB7jMEiSxHHc1NRUb29PekbGhg0bJicncfOuXbuGh4dfvHgxKy6i5+A9ISQvL89ms6H3uEJRVEJCAsdxf0oPw067pHiO53ieEPJVTU1SUpLH4zly5EhNTc3g4KDT6TQajVin+MoejUazevVqlUrFsizLsphvnufb29u3bt2Kw82yLCGktLTU6/VmZWXJE3/79u0LFy7gUSs/+8zlcmFlHj9+7HA44ieZ/hTATJp7lxZgGEar1caa1Go1Vkl21Gg0pqWlyefM2p85zC4hJDk52W63L168OBAIPHjwYGhoCN0VRXFWp2H65XeJSCQSx9xjevR6fX19PQobGY2NjUaj8a0pnFaZmS2OYi7udxY+w2w29/X1AUBzc/P27dtXrlxZsqnE6XQCgM/nW7J0ydzagKbpEydObN68OV4zgGJYrVbfv38fAPBJsVizZs3IyEjH7Q6e53Ezy7KYWvwj36+owNGEi3gyAPzy8894381/AEgpX+7/EgAqKytRFCD/IAghWq3WYDDMVgjI+R4fHz/5ww/x7Z/u7u6RkZHYdM70A5GYmFhbW9vd3e1yuaqrq4uLiy9dupSSkkIISUhIOHbsmMvl6ujo2LNnDyHkmyPf3Lp1SxCEwcHBGzduFBYWznMjoa8ajSYUCrW2tr5LLSK9UhRlMpmePn0KAP/t7Ozp6QEAYUIAgNzcXELIxYsXAeDatWv37t0DgIMHDx49etTtdguC4PV6XS7XqlWr4hbAH39cvXr1XQHQNI3t29rSGo1GV6xYgetbtmyJRCKCIGRkZBBCotFoU2Mjmvbu3SsL1WAwWFdXF9+PDg+6u32jo9j001pIDmnhwoUgwenTpwkhHMdhSE1NTQBgsVgoijp37hwA9PT0nDlzxmazYeRqtToYDDY0NMhZmOc3MvTvx59+MiQnV1ZWiqIoiwikFFEUTSZTfn5+YmIiocjz589j59vr8cpibufOnQcOHBAEYd++fX19fd/++1tZt6HUe38dOnca3bZt27QNDodjcnLS7Xbr9XqPx3Pf5ZJNWq12YGBAFEWj0Ziamnro0CHZdP78eWFCQGINBoP19fUy48XxIuvt7QWAmzdvVlVVORyOqqqqtrY2AOjr60tPTyeElJWV4QaHw7G9tPThw4co981ms8lkAoCurq6SkpKysjKPx9PZ2YlCcCIUamhoiGMAcgw6na72++/HxsZkHTE2NlZbW6vT6eRm27179+joKFq7urqcTufExITFYiGE7Nixw+fzoenu3buZFgsG8OrVq1N1p+IbQCy7cRxntVoLCwtzcnLksUMr/rIsa7PZUEjTNG02m+XR53k+OzvbbDbHnmw0GvV6/Uf6DDqTRqfx0l98Vog14Wh9qD9zDgMhN9JbNxBC8C0Z30Jnmt4qrRUoUKBAgQIFChQoUKDgvfA/IedZPyB7CosAAAAASUVORK5CYII=";

/* Keep the LLM badge and sidebar toggle in the hosted conversation view. */
async function applyConnectionBadge(targetWc) {
  const target = targetWc || dshWC();
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (!target || !/^https?:/i.test(target.getURL())) return;
  const conn = openCode;
  const detail = conn.url;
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
    'badge.title=collapsed?cfg.label+" · 클릭해서 사이드바 열기":cfg.detail+" · 클릭해서 연결 설정 열기";',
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

/* Default Dracula palette for the LLM UI. */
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

/* ------------------------------------------------------------------ ui ---- */

let mainWindow = null;
let dshView = null;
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

// SSO signs the lifetime. Persist the server-issued cookie as-is across app restarts.
async function persistAuthCookies(wc) {
  try {
    if (wc.isDestroyed() || new URL(wc.getURL()).origin !== new URL(openCode.url).origin) return;
    await wc.session.cookies.flushStore();
  } catch {
    console.error('[cookies] SSO 저장소 동기화 실패');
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
  '[data-composer-input] { min-height: 22px !important; padding-inline: 14px 8px !important; }',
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
    if (!/^https:\/\/llm\.blacksmithio\.com\/opencode\//i.test(current)) return;
    await wc.insertCSS(HARNESS_UI_CSS);
    const script = harnessUiScript();
    if (script) await wc.executeJavaScript(script);
  } catch (err) {
    console.error('[harness-ui]', err.message);
  }
}

function wireView(view) {
  const wc = view.webContents;

  wc.on('page-title-updated', (event) => {
    event.preventDefault();
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.setTitle(APP_NAME);
  });

  wc.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) {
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
    return { action: 'deny' };
  });

  wc.on('will-navigate', (event, url) => {
    if (!/^https?:/i.test(url)) event.preventDefault();
  });

  wc.on('did-start-navigation', (_, details) => {
    if (details.isMainFrame && !details.isSameDocument && wc === dshWC()) publishBalances({});
  });
  wc.on('did-finish-load', () => {
    applyDraculaTheme(wc);
    applyConnectionBadge(wc);
    applyHarnessUi(wc);
    persistAuthCookies(wc);
  });

  wc.on('did-fail-load', (_event, code, description, failedUrl, isMainFrame) => {
    if (!isMainFrame || code === -3) return;
    if (!loading && wc === dshWC()) {
      failConnect('페이지를 불러오지 못했습니다.' + String.fromCharCode(10) + description + ' (' + code + ')' + String.fromCharCode(10) + failedUrl);
    }
  });
}

function createLlmView() {
  const view = new WebContentsView({
    webPreferences: {
      partition,
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: true
    }
  });
  mainWindow.contentView.addChildView(view);
  wireView(view);
  return view;
}

let balances = {};
function publishBalances(values) {
  balances = values;
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('api:balances', values);
}

function createWindow() {
  balances = {};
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

  dshView = createLlmView();
  const layout = () => {
    if (!mainWindow || mainWindow.isDestroyed() || !dshWC()) return;
    const [width, height] = mainWindow.getContentSize();
    dshView.setBounds({ x: 0, y: 46, width, height: Math.max(0, height - 46) });
  };
  layout();
  mainWindow.on('resize', layout);
  mainWindow.on('close', () => {
    try { savePrefs({ windowBounds: mainWindow.getNormalBounds() }); } catch { }
  });
  const view = dshView;
  mainWindow.on('closed', () => {
    if (!view.webContents.isDestroyed()) view.webContents.close();
    if (dshView === view) { dshView = null; connectToken++; }
  });
  showPicker().then(() => {
    if (view === dshView && (store().autoConnect || IS_SMOKE)) connectLlm();
  });
  return mainWindow;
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

async function connectLlm() {
  const token = ++connectToken;
  const wc = dshWC();
  if (!wc) return { ok: false };
  loading = true;
  progress(openCode.name + '에 연결하는 중…');
  try {
    const status = await openCodeStatus(session.fromPartition(partition));
    if (token !== connectToken) return { ok: false };
    if (status === 'unavailable') {
      throw new Error('LLM 서버에 연결할 수 없습니다. 네트워크와 서버 상태를 확인한 후 다시 시도하세요.');
    }
    // A signed-out user must be sent to the existing SSO login flow.
    await wc.loadURL(openCode.url);
    if (token !== connectToken) return { ok: false };
    loading = false;
    return { ok: true };
  } catch (err) {
    if (token === connectToken) await failConnect(err.message);
    return { ok: false };
  }
}

/* ----------------------------------------------------------------- menu --- */

function buildMenu() {
  const template = [
    ...(IS_MAC ? [{
      label: APP_NAME,
      submenu: [
        { role: 'about', label: APP_NAME + ' 정보' },
        { label: '업데이트 확인…', click: () => { updater.check(true).catch(() => {}); } },
        { type: 'separator' },
        { label: '연결 설정 열기', click: () => showPicker() },
        { type: 'separator' },
        { role: 'hide', label: '숨기기' },
        { role: 'quit', label: APP_NAME + ' 종료' }
      ]
    }] : []),
    {
      label: '파일',
      submenu: [
        { label: '로그 폴더 열기', click: () => shell.openPath(app.getPath('logs')) },
        { type: 'separator' },
        IS_MAC ? { role: 'close', label: '창 닫기' } : { role: 'quit', label: '종료' }
      ]
    },
    {
      label: '연결',
      submenu: [
        { label: openCode.name, type: 'radio', checked: true, accelerator: 'CmdOrCtrl+Shift+O', click: () => showPicker() }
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
            const status = await openCodeStatus(session.fromPartition(partition));
            const label = { ready: '정상', login: '로그인 필요', unavailable: '연결할 수 없음' };
            await dialog.showMessageBox({
              type: 'info', title: 'THECAST-AI 서버 상태', message: openCode.name + ' · ' + label[status],
              detail: openCode.url
            });
          }
        },
        { label: '다시 연결', click: () => connectLlm() },
        { type: 'separator' },
        { label: 'Mac 제어 서버 시작', click: () => { startControl().then(() => showControlInfo()).catch((err) => dialog.showMessageBox({ type: 'error', message: '제어 서버 시작 실패', detail: err.message })); } },
        { label: 'Mac 제어 서버 중지', click: () => { stopControl(); } },
        { label: 'Mac 제어 LAN 공개 (0.0.0.0)', click: () => { saveControlConfig({ bind: '0.0.0.0' }); macControl.stop(); startControl().then(() => showControlInfo()).catch((err) => dialog.showMessageBox({ type: 'error', message: 'LAN 공개 실패', detail: err.message })); } },
        { label: 'Mac 제어 터널 시작', click: async () => { try { const r = await macControl.startTunnel(controlConfig().cloudflared || undefined); dialog.showMessageBox({ type: 'info', message: '터널 준비 완료', detail: r.url }); } catch (err) { dialog.showMessageBox({ type: 'error', message: '터널 시작 실패', detail: err.message }); } } },
        { label: 'Mac 제어 정보', click: () => { showControlInfo(); } }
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
            detail: 'OpenCode · OpenAI API 데스크톱 애플리케이션\nElectron ' + process.versions.electron + ' / Chromium ' + process.versions.chrome + '\nNode ' + process.versions.node
          })
        },
        { label: 'OpenCode GitHub', click: () => shell.openExternal('https://github.com/anomalyco/opencode') },
        { type: 'separator' },
        { label: '업데이트 확인', click: () => { updater.check(true).catch(() => {}); } }
      ]
    }
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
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

  ipcMain.handle('ui:getState', event => ({ ...tabState, icon: CONNECTION_ICON_DATA_URL,
    balances: event.sender === mainWindow?.webContents ? balances : {} }));
  ipcMain.handle('ui:hostMetrics', async event => {
    const wc = dshWC();
    if (event.sender !== mainWindow?.webContents || event.senderFrame !== event.sender.mainFrame ||
        wc?.getURL() !== openCode.url) return null;
    try {
      const response = await wc.session.fetch(openCode.url + 'host-metrics', {
        credentials: 'include', redirect: 'error', signal: AbortSignal.timeout(2000)
      });
      if (!response.ok) return [401, 403, 404].includes(response.status) ? null : {};
      const data = await response.json();
      return wc === dshWC() && wc.getURL() === openCode.url ? data : null;
    } catch {
      return {};
    }
  });
  ipcMain.on('api:balances', (event, values) => {
    if (event.sender !== dshWC() || event.senderFrame !== event.sender.mainFrame ||
        event.sender.getURL() !== openCode.url || !values) return;
    const clean = {};
    for (const id of ['openai', 'openai-thecast']) {
      const amount = values[id];
      if (amount === null || (Number.isFinite(amount) && amount >= 0 && amount <= 1e9)) clean[id] = amount;
    }
    publishBalances(clean);
  });
  ipcMain.on('api:edit', (event, provider) => {
    const wc = dshWC();
    if (event.sender === mainWindow?.webContents && wc?.getURL() === openCode.url &&
        typeof provider === 'string' && Object.hasOwn(balances, provider)) wc.send('api:edit', provider);
  });
  ipcMain.handle('thecast:connect', (_event, id) => id === openCode.id ? connectLlm() : { ok: false });
  ipcMain.handle('thecast:set-auto-connect', (_event, value) => {
    const s = store();
    if (!profileWritable) throw new Error('연결 설정을 저장할 수 없습니다.');
    const next = { ...s, autoConnect: Boolean(value) };
    writeProfile(connectionsFile(), next);
    storeCache = next;
    return rendererState();
  });

  ipcMain.on('thecast:picker', () => { showPicker(); });
  ipcMain.on('thecast:quit', () => app.quit());
}

function runSelfTest() {
  try {
    const s = rendererState();
    if (s.connections.length !== 1 || s.lastUsedId !== openCode.id || !profileWritable) {
      throw new Error('LLM 설정 확인 실패');
    }
    console.log('[selftest] LLM only, version ' + APP_VERSION);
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
    // Activity renewals arrive via fetch, without a page navigation.
    const authCookies = session.fromPartition(partition).cookies;
    authCookies.on('changed', (_event, cookie, cause) => {
      if (cookie.name !== 'tc_sso' || cookie.domain !== new URL(openCode.url).hostname || cause === 'overwrite') return;
      authCookies.flushStore().catch(() => console.error('[cookies] SSO 저장소 동기화 실패'));
    });
    session.defaultSession.setPermissionRequestHandler((_wc, permission, callback) => {
      const allowed = ['clipboard-read', 'clipboard-sanitized-write', 'notifications', 'fullscreen', 'media'];
      callback(allowed.includes(permission));
    });

    buildMenu();
    store();

    if (process.argv.includes('--self-test')) {
      runSelfTest();
      return;
    }

    registerIpc();
    createWindow();
    if (!IS_SMOKE) updater.setupUpdater();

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
  updater.check(false).catch(() => {});
});

app.on('window-all-closed', () => {
  if (!IS_MAC) app.quit();
});

process.on('uncaughtException', (err) => {
  console.error('[thecast] uncaught:', err);
  try { failConnect(err.stack || err.message); } catch { /* noop */ }
});
