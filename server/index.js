'use strict';

const http = require('node:http');
const path = require('node:path');
const fs = require('node:fs');
const { createHash } = require('node:crypto');
const { startEngine } = require('./engine');
const { discoverOllama } = require('./ollama');
const { createHostMetrics } = require('./host-metrics');

const assets = new Map([
  ['/opencode/', ['public/index.html', 'text/html']],
  ['/opencode/app.css', ['public/app.css', 'text/css']],
  ['/opencode/app.js', ['public/app.js', 'text/javascript']],
  ['/opencode/markdown.js', ['node_modules/markdown-it/dist/browser/markdown-it.umd.min.js', 'text/javascript']]
]);

function events(engine, res) {
  const controller = new AbortController();
  // Force a new SSO check periodically, even when the app stays open.
  const expiry = setTimeout(() => res.end(), 120000);
  const heartbeat = setInterval(() => res.write(': keepalive\n\n'), 15000);
  res.once('close', () => {
    controller.abort();
    clearTimeout(expiry);
    clearInterval(heartbeat);
  });
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'X-Accel-Buffering': 'no' });
  res.write('retry: 1500\n\n');
  engine.watch(controller.signal, id => res.write('data: ' + id + '\n\n'))
    .catch(() => {}).finally(() => res.end());
}

async function body(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 12000000) throw new Error('첨부 파일이 너무 큽니다.');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

// Large uploads and completed tool results should not cross the network on every
// update. Verify the prefix so edits and compaction always trigger a full refresh.
function compactHistory(result, known) {
  const messages = result.messages;
  const count = Math.max(0, messages.length - 1);
  const hash = createHash('sha256');
  let offset = 0;
  for (let i = 0; i < count; i++) {
    hash.update(JSON.stringify(messages[i]));
    if (i + 1 === known?.count && known.digest === hash.copy().digest('hex')) offset = i + 1;
  }
  return { ...result, messages: messages.slice(offset), offset, known: { count, digest: hash.digest('hex') } };
}

function createServer(engine, hostMetrics = createHostMetrics()) {
  const server = http.createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src data:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
    if (req.method === 'GET' && req.url === '/opencode/ready') {
      res.writeHead(204, { 'X-Thecast-OpenCode': 'ready' });
      return res.end();
    }
    if (req.method === 'GET' && req.url === '/opencode/host-metrics' && hostMetrics) {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      return res.end(JSON.stringify(await hostMetrics()));
    }
    if (req.method === 'GET' && assets.has(req.url)) {
      const [file, type] = assets.get(req.url);
      return fs.readFile(path.join(__dirname, file), (err, bytes) => {
        if (err) { res.writeHead(500); return res.end(); }
        res.writeHead(200, { 'Content-Type': type + '; charset=utf-8' });
        if (req.url === '/opencode/' && process.argv.includes('--cast-member')) {
          return res.end(bytes.toString().replace(/<meta name="balance-baseline"[^>]*>/g, ''));
        }
        res.end(bytes);
      });
    }
    if (req.method === 'GET' && req.url === '/opencode/events') return events(engine, res);
    if (req.method !== 'POST' || req.url !== '/opencode/api') {
      res.writeHead(404);
      return res.end();
    }
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    try {
      const { action, args } = await body(req);
      const result = await engine.call(action, args);
      res.end(JSON.stringify({ result: action === 'read' ? compactHistory(result, args.known) : result }));
    } catch (err) {
      res.statusCode = 400;
      const message = /^(OpenCode|OPENAI_API_KEY|[가-힣])/.test(err.message) ? err.message : '요청 처리에 실패했습니다.';
      res.end(JSON.stringify({ error: message }));
    }
  });
  server.once('close', () => hostMetrics?.close?.());
  return server;
}

async function main() {
  const member = process.argv.includes('--cast-member');
  const state = process.env.STATE_DIRECTORY || '/var/lib/thecast-opencode';
  const runtime = process.env.RUNTIME_DIRECTORY || '/run/thecast-opencode';
  const workspace = member ? path.join(state, 'workspace') : process.env.THECAST_WORKSPACE;
  if (member) {
    if (!/^thecast-member-[a-f0-9]{32}$/.test(path.basename(state)) || path.basename(state) !== path.basename(runtime)) throw new Error('Invalid member directory');
    fs.mkdirSync(workspace, {recursive:true, mode:0o700});
  }
  // Both user services can be starting together after a reboot.
  let ollama = await discoverOllama();
  if (!Object.keys(ollama.models).length) {
    await new Promise(resolve => setTimeout(resolve, 1500));
    ollama = await discoverOllama();
  }
  if (!workspace || (!process.env.OPENAI_API_KEY && !Object.keys(ollama.models).length)) throw new Error('작업 폴더와 사용 가능한 모델이 필요합니다.');
  process.umask(0o077);
  const engine = await startEngine({
    binary: path.join(__dirname, 'node_modules/opencode-ai/bin/opencode.exe'),
    workspace, state, ollama, model: process.env.THECAST_OPENAI_MODEL,
    chatOnly: member,
    adminTools: !member && process.env.THECAST_ADMIN_TOOLS === '1',
    adminMcpDir: process.env.THECAST_ADMIN_MCP_DIR,
    apiKey: process.env.OPENAI_API_KEY,
    secondApiKey: process.env.OPENAI_API_KEY_2
  });
  const server = createServer(engine, member ? null : createHostMetrics());
  if (member) {
    const idle = setTimeout(stop, 60 * 60 * 1000);
    idle.unref();
    server.on('request', () => idle.refresh());
  }
  let stopping = false;
  function stop() {
    stopping = true;
    server.close();
    server.closeAllConnections();
    engine.stop();
  }
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  engine.child.once('exit', () => {
    if (!stopping) { process.exitCode = 1; stop(); }
  });
  server.on('error', () => { process.exitCode = 1; stop(); });
  await engine.ready;
  if (process.env.THECAST_ADMIN_MCP_DIR) {
    engine.mcpStatus().then(status => console.log('MCP status', status))
      .catch(() => console.error('MCP 상태 확인 실패'));
  }
  if (!stopping) server.listen(path.join(runtime, 'engine.sock'));
}

if (require.main === module) main().catch(() => {
  console.error('OpenCode 시작 실패. 서버 설정과 실행 파일을 확인하세요.');
  process.exitCode = 1;
});

module.exports = { createServer, compactHistory };
