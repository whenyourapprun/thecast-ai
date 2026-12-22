'use strict';

// Mounted by the existing SSO gateway AFTER verifyCookie. One owner per workspace.
// Never forward SSO cookies, API keys, arbitrary paths or client-supplied identity.
const http = require('node:http');
const defaultSocket = '/run/thecast-opencode/engine.sock';

function gateway(req, res, pathname, session, owner, socketPath = defaultSocket) {
  const page = pathname === '/opencode' || pathname === '/opencode/';
  res.setHeader('Cache-Control', 'no-store');
  if (!session?.e) {
    if (owner && pathname === '/opencode/ready') res.setHeader('X-Thecast-OpenCode', 'login');
    if (page && req.method === 'GET') {
      res.writeHead(302, { Location: '/__sso/login?next=%2Fopencode%2F' });
    } else res.writeHead(401);
    return res.end();
  }
  if (!owner || session.e !== owner) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('OpenCode 접근 권한이 없습니다.');
  }
  if (pathname === '/opencode') {
    res.writeHead(302, { Location: '/opencode/' });
    return res.end();
  }
  const api = pathname === '/opencode/api';
  if (api && (req.headers.origin !== 'https://llm.blacksmithio.com' ||
      req.headers['content-type'] !== 'application/json' || req.headers['x-thecast'] !== '1')) {
    res.writeHead(403);
    return res.end();
  }
  if (req.method !== (api ? 'POST' : 'GET')) {
    res.writeHead(405);
    return res.end();
  }
  const upstream = http.request({
    socketPath, method: req.method, path: pathname,
    headers: api ? { 'content-type': 'application/json' } : {},
    timeout: 45000
  }, response => {
    res.writeHead(response.statusCode, response.headers);
    response.on('error', () => res.destroy());
    response.pipe(res);
  });
  res.once('close', () => upstream.destroy());
  upstream.on('timeout', () => upstream.destroy());
  upstream.on('error', () => {
    if (!res.headersSent) res.writeHead(503);
    res.end('OpenCode 서버에 연결할 수 없습니다.');
  });
  req.pipe(upstream);
}

module.exports = gateway;
