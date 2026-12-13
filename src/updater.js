'use strict';

/**
 * GitHub-release updater that works without code signing.
 * macOS: download the arch zip, replace the .app bundle, relaunch.
 * Windows: run the NSIS installer.
 * Linux: replace the AppImage and relaunch.
 */

const { app, dialog, shell, Notification } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');

const REPO = 'whenyourapprun/thecast-ai-download';
const API = 'https://api.github.com/repos/' + REPO + '/releases/latest';
const APP_NAME = 'THECAST-AI';

function parseVersion(v) {
  return String(v || '').replace(/^v/i, '').split(/[.-]/).map((x) => parseInt(x, 10) || 0);
}

function isNewer(latest, current) {
  const a = parseVersion(latest);
  const b = parseVersion(current);
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const x = a[i] || 0;
    const y = b[i] || 0;
    if (x > y) return true;
    if (x < y) return false;
  }
  return false;
}

function pickAsset(release, version) {
  const assets = (release && release.assets) || [];
  const find = (name) => assets.find((a) => a.name === name);
  if (process.platform === 'darwin') {
    const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
    return find('THECAST-AI-' + version + (arch === 'arm64' ? '-arm64' : '') + '-mac.zip') || find('THECAST-AI-' + version + '-arm64-mac.zip');
  }
  if (process.platform === 'win32') return find('THECAST-AI-Setup-' + version + '.exe');
  return find('THECAST-AI-' + version + '.AppImage');
}

async function download(url, dest) {
  let lastError = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const res = await fetch(url, { headers: { 'User-Agent': APP_NAME, Accept: 'application/octet-stream' } });
      if (!res.ok) throw new Error('다운로드 실패 (' + res.status + ')');
      const total = Number(res.headers.get('content-length') || 0);
      // 스트림이 디스크에 완전히 기록된 뒤에 resolve 해야 한다.
      await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(dest));
      const size = fs.statSync(dest).size;
      if (!size || (total && size !== total)) throw new Error('다운로드 크기 불일치 (' + size + '/' + total + ')');
      return;
    } catch (err) {
      lastError = err;
      try { fs.rmSync(dest, { force: true }); } catch { /* ignore */ }
      if (attempt < 2) await new Promise((r) => setTimeout(r, 1500));
    }
  }
  throw new Error('다운로드 실패: ' + (lastError && lastError.message));
}

function bundlePath() {
  return path.resolve(process.execPath, '..', '..', '..');
}

function runScript(script) {
  const file = path.join(os.tmpdir(), 'thecast-update-' + Date.now() + '.sh');
  fs.writeFileSync(file, script, { mode: 0o755 });
  const child = spawn('/bin/sh', [file], { detached: true, stdio: 'ignore' });
  child.unref();
}

function logUpdate(message) {
  try {
    const file = path.join(app.getPath('userData'), 'update.log');
    fs.appendFileSync(file, '[' + new Date().toISOString() + '] ' + message + '\n');
  } catch { /* ignore */ }
}

function installMac(zipPath) {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'thecast-upd-'));
  try {
    execFileSync('ditto', ['-x', '-k', zipPath, work], { stdio: ['ignore', 'ignore', 'pipe'] });
  } catch (err) {
    const detail = (err.stderr ? err.stderr.toString() : '').trim() || err.message;
    throw new Error('압축 해제 실패: ' + detail + ' (zip: ' + fs.statSync(zipPath).size + ' bytes)');
  }
  const entry = fs.readdirSync(work).find((name) => name.endsWith('.app'));
  if (!entry) throw new Error('업데이트 앱을 찾지 못했습니다.');
  const newApp = path.join(work, entry);
  const current = bundlePath();

  if (current.includes('AppTranslocation') || (!current.startsWith('/Applications') && !current.startsWith('/Users/'))) {
    throw new Error('앱이 읽기 전용 임시 경로(다운로드/dmg)에서 실행 중입니다. 앱을 응용 프로그램(Applications) 폴더로 옮긴 뒤 다시 업데이트하세요.');
  }

  try {
    fs.accessSync(path.dirname(current), fs.constants.W_OK);
  } catch {
    throw new Error('앱 폴더에 쓸 수 없습니다: ' + path.dirname(current) + '\n' + '앱을 응용 프로그램 폴더로 옮긴 뒤 다시 시도하세요.');
  }

  const log = path.join(app.getPath('userData'), 'update.log');
  const pid = process.pid;
  const script = [
    '#!/bin/sh',
    'APP="$1"; NEW="$2"; PID="$3"; WORK="$4"; LOG="$5"; APPOLD="$1.old"; APPNEW="$1.new"',
    'while kill -0 "$PID" 2>/dev/null; do sleep 1; done',
    'echo "[$(date)] swap start app=$APP" >> "$LOG"',
    'rm -rf "$APPNEW"',
    'if ! /usr/bin/ditto "$NEW" "$APPNEW" 2>>"$LOG"; then echo "[$(date)] copy failed" >> "$LOG"; exit 1; fi',
    'rm -rf "$APPOLD"',
    'if ! mv "$APP" "$APPOLD" 2>>"$LOG"; then echo "[$(date)] move old failed" >> "$LOG"; exit 1; fi',
    'if ! mv "$APPNEW" "$APP" 2>>"$LOG"; then echo "[$(date)] swap failed; restoring" >> "$LOG"; mv "$APPOLD" "$APP"; exit 1; fi',
    'xattr -cr "$APP" 2>/dev/null || true',
    'codesign --force --deep --sign - "$APP" >>"$LOG" 2>&1 || true',
    'if [ ! -x "$APP/Contents/MacOS/THECAST-AI" ]; then echo "[$(date)] binary missing after swap; restoring" >> "$LOG"; rm -rf "$APP"; mv "$APPOLD" "$APP"; exit 1; fi',
    'if ! open "$APP" >>"$LOG" 2>&1; then echo "[$(date)] open failed; direct exec" >> "$LOG"; ("$APP/Contents/MacOS/THECAST-AI" >>"$LOG" 2>&1 &) ; fi',
    'echo "[$(date)] swap done" >> "$LOG"',
    'sleep 3',
    'rm -rf "$APPOLD" "$WORK"',
    ''
  ].join('\n');
  const file = path.join(os.tmpdir(), 'thecast-update-' + Date.now() + '.sh');
  fs.writeFileSync(file, script, { mode: 0o755 });
  logUpdate('mac install start: ' + current + ' <- ' + newApp);
  spawn('/bin/sh', [file, current, newApp, String(pid), work, log], { detached: true, stdio: 'ignore' }).unref();
  app.quit();
}

function installWin(file) {
  spawn(file, [], { detached: true, stdio: 'ignore' }).unref();
  app.quit();
}

function installLinux(file) {
  const target = process.env.APPIMAGE;
  if (!target) {
    throw new Error('이 설치 방식(.deb/시스템 설치)에서는 자동 교체를 지원하지 않습니다.' + '\n' + '다운로드 페이지에서 새 버전을 설치하세요.');
  }
  const pid = process.pid;
  const script = [
    '#!/bin/sh',
    'while kill -0 ' + pid + ' 2>/dev/null; do sleep 1; done',
    'cp "' + file + '" "' + target + '.new"',
    'chmod +x "' + target + '.new"',
    'mv "' + target + '.new" "' + target + '"',
    'nohup "' + target + '" >/dev/null 2>&1 &',
    ''
  ].join('\n');
  runScript(script);
  app.quit();
}

let busy = false;
let failedVersion = '';

function notify(title, body) {
  try { new Notification({ title, body, silent: true }).show(); } catch { /* unsupported */ }
}

async function check(interactive) {
  if (!app.isPackaged) {
    if (interactive) dialog.showMessageBox({ type: 'info', message: '개발 모드에서는 업데이트를 확인할 수 없습니다.' });
    return;
  }
  if (process.platform === 'linux' && !process.env.APPIMAGE) {
    if (interactive) {
      dialog.showMessageBox({
        type: 'info',
        message: '이 설치 방식(.deb)은 자동 업데이트를 지원하지 않습니다.',
        detail: '다운로드 페이지에서 새 버전을 설치해 주세요.',
        buttons: ['확인', '다운로드 페이지 열기'],
        defaultId: 0,
        cancelId: 0
      }).then((r) => {
        if (r.response === 1) shell.openExternal('https://github.com/whenyourapprun/thecast-ai-download/releases/latest');
      });
    }
    return;
  }
  if (busy) return;
  busy = true;
  let latest = '';
  try {
    let release;
    try {
      const res = await fetch(API, { headers: { 'User-Agent': APP_NAME, Accept: 'application/vnd.github+json' } });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      release = await res.json();
    } catch (err) {
      logUpdate('check failed: ' + err.message);
      if (interactive) dialog.showMessageBox({ type: 'error', message: '업데이트 확인 실패', detail: err.message });
      return;
    }

    latest = String(release.tag_name || '').replace(/^v/, '');
    const current = app.getVersion();
    if (!isNewer(latest, current)) {
      if (interactive) dialog.showMessageBox({ type: 'info', message: '최신 버전입니다.', detail: APP_NAME + ' ' + current });
      return;
    }
    if (!interactive && failedVersion === latest) return;

    const asset = pickAsset(release, latest);
    if (!asset) {
      if (interactive) dialog.showMessageBox({ type: 'error', message: '이 운영체제용 업데이트 파일이 없습니다.', detail: release.html_url || '' });
      return;
    }

    if (interactive) {
      const answer = await dialog.showMessageBox({
        type: 'question',
        title: '업데이트',
        message: APP_NAME + ' ' + latest + ' 사용 가능',
        detail: '지금 다운로드하고 재시작할까요?',
        buttons: ['지금 업데이트', '나중에'],
        defaultId: 0,
        cancelId: 1
      });
      if (answer.response !== 0) return;
    } else {
      notify(APP_NAME, latest + ' 업데이트 설치를 위해 재시작합니다.');
      await new Promise((r) => setTimeout(r, 1200));
    }

    const dest = path.join(os.tmpdir(), asset.name);
    logUpdate('downloading ' + latest + ' (' + asset.name + ')');
    await download(asset.browser_download_url, dest);

    if (process.platform === 'darwin') installMac(dest);
    else if (process.platform === 'win32') installWin(dest);
    else installLinux(dest);
  } catch (err) {
    failedVersion = latest || failedVersion;
    const logPath = path.join(app.getPath('userData'), 'update.log');
    logUpdate('update failed: ' + err.message + ' | current=' + app.getVersion() + ' latest=' + (latest || '?') + ' appPath=' + bundlePath());
    {
      dialog.showMessageBox({
        type: 'error',
        message: '업데이트 실패',
        detail: err.message +
          '\n\n현재 버전: ' + app.getVersion() +
          '\n앱 경로: ' + bundlePath() +
          '\n로그: ' + logPath,
        buttons: ['확인', '다운로드 페이지 열기'],
        defaultId: 0,
        cancelId: 0
      }).then((r) => {
        if (r.response === 1) shell.openExternal('https://github.com/whenyourapprun/thecast-ai-download/releases/latest');
      });
    }
  } finally {
    busy = false;
  }
}

function setupUpdater() {
  if (!app.isPackaged) return;
  setTimeout(() => { check(false).catch(() => {}); }, 8000);
  setInterval(() => { check(false).catch(() => {}); }, 30 * 60 * 1000);
}

module.exports = { setupUpdater, check };
