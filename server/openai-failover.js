'use strict';

const http = require('node:http');
const { randomBytes, timingSafeEqual } = require('node:crypto');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');

// Explicit billing and spend-limit rejections prove no model work started.
const QUOTA_CODES = new Set([
  'insufficient_quota', 'credit_balance_exhausted',
  'organization_spend_limit_exceeded', 'project_spend_limit_exceeded',
  'api_key_spend_limit_exceeded', 'organization_usage_limit_exceeded'
]);
// Never replay a network failure or a response that has begun streaming.
async function startOpenAIFailover(accounts) {
  const token = randomBytes(32).toString('hex');
  const tokenBuffer = Buffer.from('Bearer ' + token);
  const server = http.createServer(async (req, res) => {
    const auth = Buffer.from(req.headers.authorization || '');
    if (auth.length !== tokenBuffer.length || !timingSafeEqual(auth, tokenBuffer)) {
      res.writeHead(401).end(); return;
    }
    if (req.method !== 'POST' || !/^\/v1\/responses(?:\/compact)?(?:\?[^#]*)?$/.test(req.url)) {
      res.writeHead(404).end(); return;
    }
    const controller = new AbortController();
    res.on('close', () => controller.abort());
    try {
      const chunks = []; let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 64 * 1024 * 1024) { res.writeHead(413).end(); return; }
        chunks.push(chunk);
      }
      const body = Buffer.concat(chunks);
      let response;
      for (let i = 0; i < accounts.length; i++) {
        const account = accounts[i];
        response = await fetch(account.endpoint + req.url.slice(3), {
          method:'POST', redirect:'error', signal:controller.signal,
          headers: { authorization:'Bearer ' + account.key, 'content-type':req.headers['content-type'] || 'application/json', accept:req.headers.accept || 'application/json' },
          body
        });
        if (response.status !== 429 || i === accounts.length - 1) break;
        const errorBody = await response.text();
        let quota = false;
        try { quota = QUOTA_CODES.has(JSON.parse(errorBody)?.error?.code); } catch { /* forward original response */ }
        if (!quota) {
          res.writeHead(response.status, { 'content-type':response.headers.get('content-type') || 'application/json' });
          res.end(errorBody); return;
        }
      }
      const headers = {};
      for (const name of ['content-type', 'retry-after', 'x-request-id']) {
        if (response.headers.has(name)) headers[name] = response.headers.get(name);
      }
      res.writeHead(response.status, headers);
      if (response.body) await pipeline(Readable.fromWeb(response.body), res);
      else res.end();
    } catch {
      if (!res.headersSent && !res.destroyed) res.writeHead(502).end();
      else if (!res.destroyed) res.destroy();
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return { token, endpoint:'http://127.0.0.1:' + server.address().port + '/v1',
    close() { server.close(); server.closeAllConnections(); } };
}

module.exports = { startOpenAIFailover };
