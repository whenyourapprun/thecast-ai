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
async function startOpenAIFailover(accounts, { cooldownMs = 5 * 60_000, now = Date.now } = {}) {
  if (!Array.isArray(accounts) || accounts.length === 0) throw new Error('OpenAI accounts required');
  const state = accounts.map(() => ({ retryAt:0, probing:false, lastQuota:null }));
  let next = 0;

  function selectAccount(attempted, eligible) {
    const time = now();
    for (let offset = 0; offset < accounts.length; offset++) {
      const index = (next + offset) % accounts.length;
      const item = state[index];
      if (!eligible.has(index) || attempted.has(index) || item.probing || item.retryAt > time) continue;
      const probe = item.retryAt !== 0;
      if (probe) item.probing = true;
      next = (index + 1) % accounts.length;
      return { index, probe };
    }
    return null;
  }

  function forwardQuota(res, eligible) {
    const unavailable = state.filter((item,index) => eligible.has(index) && item.lastQuota);
    const last = unavailable.at(-1)?.lastQuota;
    const retryAt = Math.min(...unavailable.map(item => item.retryAt));
    const headers = { 'content-type':last?.type || 'application/json' };
    if (Number.isFinite(retryAt)) headers['retry-after'] = String(Math.max(1, Math.ceil((retryAt - now()) / 1000)));
    res.writeHead(429, headers);
    res.end(last?.body || JSON.stringify({error:{code:'insufficient_quota',message:'No API account is currently available.'}}));
  }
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
      // Respect per-account model access when discovery knows the selected model.
      let model;
      try { model = JSON.parse(body)?.model; } catch { /* preserve upstream validation */ }
      const known = typeof model === 'string' && accounts.some(account => account.models?.includes(model));
      const eligible = new Set(accounts.flatMap((account,index) => !known || account.models?.includes(model) ? [index] : []));
      let response;
      const attempted = new Set();
      while (true) {
        const selection = selectAccount(attempted, eligible);
        if (!selection) { forwardQuota(res, eligible); return; }
        const { index, probe } = selection;
        const item = state[index], account = accounts[index];
        attempted.add(index);
        try {
          response = await fetch(account.endpoint + req.url.slice(3), {
            method:'POST', redirect:'error', signal:controller.signal,
            headers: { authorization:'Bearer ' + account.key, 'content-type':req.headers['content-type'] || 'application/json', accept:req.headers.accept || 'application/json' },
            body
          });
          if (response.status === 429) {
            const errorBody = await response.text();
            let quota = false;
            try { quota = QUOTA_CODES.has(JSON.parse(errorBody)?.error?.code); } catch { /* forward original response */ }
            if (quota) {
              item.retryAt = now() + cooldownMs;
              item.lastQuota = {body:errorBody, type:response.headers.get('content-type')};
              continue;
            }
            if (probe) item.retryAt = now() + cooldownMs;
            const headers = { 'content-type':response.headers.get('content-type') || 'application/json' };
            for (const name of ['retry-after','x-request-id']) if (response.headers.has(name)) headers[name] = response.headers.get(name);
            res.writeHead(response.status, headers);
            res.end(errorBody); return;
          }
          if (probe) {
            if (response.ok) { item.retryAt = 0; item.lastQuota = null; }
            else item.retryAt = now() + cooldownMs;
          }
          break;
        } catch (err) {
          // An interrupted or ambiguous response is never replayed on another key.
          if (probe) item.retryAt = now() + cooldownMs;
          throw err;
        } finally {
          if (probe) item.probing = false;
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
