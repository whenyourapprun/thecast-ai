'use strict';

/**
 * GitHub-release updater that works without code signing.
 * macOS: download the arch zip, replace the .app bundle, relaunch.
 * Windows: run the NSIS installer.
 * Linux: replace the AppImage and relaunch.
 */

const { app, dialog } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');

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
  const res = await fetch(url, { headers: { 'User-Agent': APP_NAME } });
  if (!res.ok) throw new Error('다운로드 실패 (' + res.status + ')');
  const file = fs.createWriteStream(dest);
  const reader = res.body.getReader();
  await new Promise((resolve, reject) => {
    file.on('error', reject);
    (async () => {
      try {
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) break;
          file.write(Buffer.from(chunk.value));
        }
        file.end();
        resolve();
      } catch (err) { reject(err); }
    })();
  });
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

function installMac(zipPath) {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'thecast-upd-'));
  execFileSync('ditto', ['-x', '-k', zipPath, work], { stdio: 'ignore' });
  const entry = fs.readdirSync(work).find((name) => name.endsWith('.app'));
  if (!entry) throw new Error('업데이트 앱을 찾지 못했습니다.');
  const newApp = path.join(work, entry);
  const current = bundlePath();
  const pid = process.pid;
  const script = [
    '#!/bin/sh',
    'while kill -0 ' + pid + ' 2>/dev/null; do sleep 1; done',
    'rm -rf "' + current + '.old"',
    'mv "' + current + '" "' + current + '.old"',
    'cp -R "' + newApp + '" "' + current + '"',
    'xattr -dr com.apple.quarantine "' + current + '" 2>/dev/null',
    'open "' + current + '"',
    'rm -rf "' + current + '.old" "' + work + '"',
    ''
  ].join('\n');
  runScript(script);
  app.quit();
}

function installWin(file) {
  spawn(file, [], { detached: true, stdio: 'ignore' }).unref();
  app.quit();
}

function installLinux(file) {
  const target = process.env.APPIMAGE || process.execPath;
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

async function check(interactive) {
  if (!app.isPackaged) {
    if (interactive) dialog.showMessageBox({ type: 'info', message: '개발 모드에서는 업데이트를 확인할 수 없습니다.' });
    return;
  }
  let release;
  try {
    const res = await fetch(API, { headers: { 'User-Agent': APP_NAME, Accept: 'application/vnd.github+json' } });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    release = await res.json();
  } catch (err) {
    if (interactive) dialog.showMessageBox({ type: 'error', message: '업데이트 확인 실패', detail: err.message });
    return;
  }

  const latest = String(release.tag_name || '').replace(/^v/, '');
  const current = app.getVersion();
  if (!isNewer(latest, current)) {
    if (interactive) dialog.showMessageBox({ type: 'info', message: '최신 버전입니다.', detail: APP_NAME + ' ' + current });
    return;
  }

  const asset = pickAsset(release, latest);
  if (!asset) {
    if (interactive) dialog.showMessageBox({ type: 'error', message: '이 운영체제용 업데이트 파일이 없습니다.', detail: release.html_url || '' });
    return;
  }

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

  try {
    const dest = path.join(os.tmpdir(), asset.name);
    await download(asset.browser_download_url, dest);
    if (process.platform === 'darwin') installMac(dest);
    else if (process.platform === 'win32') installWin(dest);
    else installLinux(dest);
  } catch (err) {
    dialog.showMessageBox({ type: 'error', message: '업데이트 실패', detail: err.message });
  }
}

function setupUpdater() {
  if (!app.isPackaged) return;
  setTimeout(() => { check(false).catch(() => {}); }, 8000);
}

module.exports = { setupUpdater, check };
