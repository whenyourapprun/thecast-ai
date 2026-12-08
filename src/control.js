'use strict';

/**
 * THECAST-AI local control server.
 * Exposes a small authenticated JSON API so the DSH agent can drive this Mac.
 * Defaults to 127.0.0.1; set control.bind = "0.0.0.0" for LAN access.
 */

const http = require('node:http');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const { exec, spawn } = require('node:child_process');

const IS_MAC = process.platform === 'darwin';

let server = null;
let tunnelProc = null;
let tunnelUrl = null;
let current = { token: '', port: 9230, bind: '127.0.0.1' };

function json(res, code, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) });
  res.end(body);
}

function run(cmd, timeout = 30000) {
  return new Promise((resolve) => {
    exec(cmd, { timeout, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ code: err && typeof err.code === 'number' ? err.code : (err ? 1 : 0), stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

function osa(script) {
  return run('/usr/bin/osascript -e ' + JSON.stringify(script).replace(/'/g, "'\\''"));
}

async function screenshot() {
  if (!IS_MAC) return { error: 'screenshot is only implemented on macOS' };
  const file = path.join(os.tmpdir(), 'thecast-shot-' + Date.now() + '.png');
  const r = await run('/usr/sbin/screencapture -x -t png ' + JSON.stringify(file));
  if (r.code !== 0) return { error: r.stderr || 'screencapture failed' };
  const png = fs.readFileSync(file).toString('base64');
  try { fs.unlinkSync(file); } catch { /* ignore */ }
  return { png };
}

async function handle(req, res, body) {
  const url = new URL(req.url, 'http://localhost');
  const route = url.pathname;
  const auth = req.headers['authorization'] || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';

  if (route === '/health') return json(res, 200, { ok: true, platform: process.platform, host: os.hostname(), version: process.env.THECAST_VERSION || '', tunnel: tunnelUrl });

  if (token !== current.token) return json(res, 401, { error: 'unauthorized' });

  if (route === '/exec' && req.method === 'POST') {
    if (!body || typeof body.cmd !== 'string') return json(res, 400, { error: 'cmd required' });
    const result = await run('/bin/bash -lc ' + JSON.stringify(body.cmd), Math.min(Number(body.timeout) || 30000, 120000));
    return json(res, 200, result);
  }

  if (route === '/screenshot' && req.method === 'GET') {
    return json(res, 200, await screenshot());
  }

  if (route === '/type' && req.method === 'POST') {
    if (!IS_MAC) return json(res, 501, { error: 'macOS only' });
    const text = String(body && body.text || '');
    const r = await osa('tell application "System Events" to keystroke ' + JSON.stringify(text));
    return json(res, 200, r);
  }

  if (route === '/key' && req.method === 'POST') {
    if (!IS_MAC) return json(res, 501, { error: 'macOS only' });
    const keys = String(body && body.keys || '');
    const r = await osa('tell application "System Events" to key code ' + JSON.stringify(keys));
    return json(res, 200, r);
  }

  if (route === '/open' && req.method === 'POST') {
    if (!IS_MAC) return json(res, 501, { error: 'macOS only' });
    const target = String(body && body.target || '');
    const r = await run('/usr/bin/open ' + JSON.stringify(target));
    return json(res, 200, r);
  }

  if (route === '/windows' && req.method === 'GET') {
    if (!IS_MAC) return json(res, 501, { error: 'macOS only' });
    const r = await osa('tell application "System Events" to get name of every process whose background only is false');
    return json(res, 200, { raw: r.stdout.trim() });
  }

  return json(res, 404, { error: 'not found' });
}

async function listenWithFallback(server, basePort, bind) {
  for (let port = basePort; port < basePort + 10; port += 1) {
    const ok = await new Promise((resolve, reject) => {
      const onError = (err) => {
        server.off('listening', onOk);
        if (err.code === 'EADDRINUSE') resolve(false); else reject(err);
      };
      const onOk = () => { server.off('error', onError); resolve(true); };
      server.once('error', onError);
      server.once('listening', onOk);
      server.listen(port, bind);
    });
    if (ok) return port;
  }
  throw new Error('control port unavailable');
}

async function start(config) {
  if (server) return info();
  current = {
    token: config.token || '',
    port: Number(config.port) || 9330,
    bind: config.bind || '127.0.0.1'
  };
  server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; if (raw.length > 2 * 1024 * 1024) req.destroy(); });
    req.on('end', () => {
      let body = null;
      if (raw) { try { body = JSON.parse(raw); } catch { body = null; } }
      handle(req, res, body).catch((err) => json(res, 500, { error: err.message }));
    });
  });
  current.port = await listenWithFallback(server, current.port, current.bind);
  return info();
}

function stop() {
  if (server) { try { server.close(); } catch { /* ignore */ } }
  server = null;
}

function info() {
  if (!server) return { running: false };
  return { running: true, host: current.bind, port: current.port, token: current.token, tunnel: tunnelUrl };
}

function startTunnel(cloudflaredPath) {
  if (!server) throw new Error('제어 서버가 먼저 실행 중이어야 합니다.');
  if (tunnelProc) return { url: tunnelUrl };
  const bin = cloudflaredPath || 'cloudflared';
  tunnelProc = spawn(bin, ['tunnel', '--url', 'http://127.0.0.1:' + current.port, '--no-autoupdate'], { stdio: ['ignore', 'pipe', 'pipe'] });
  return new Promise((resolve, reject) => {
    let acc = '';
    const timer = setTimeout(() => reject(new Error('터널 URL을 받지 못했습니다. cloudflared 설치를 확인하세요.')), 20000);
    const onData = (chunk) => {
      acc += String(chunk);
      const match = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/.exec(acc);
      if (match) { tunnelUrl = match[0]; clearTimeout(timer); resolve({ url: tunnelUrl }); }
    };
    tunnelProc.stdout.on('data', onData);
    tunnelProc.stderr.on('data', onData);
    tunnelProc.on('error', (err) => { clearTimeout(timer); reject(err); });
  });
}

function stopTunnel() {
  if (tunnelProc) { try { tunnelProc.kill(); } catch { /* ignore */ } }
  tunnelProc = null;
  tunnelUrl = null;
}

module.exports = { start, stop, info, startTunnel, stopTunnel };
