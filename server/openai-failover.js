'use strict';

const http = require('node:http');
const { randomBytes, timingSafeEqual } = require('node:crypto');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const path = require('node:path');
const fs = require('node:fs');

// Explicit billing and spend-limit rejections prove no model work started.
const QUOTA_CODES = new Set([
  'insufficient_quota', 'credit_balance_exhausted',
  'organization_spend_limit_exceeded', 'project_spend_limit_exceeded',
  'api_key_spend_limit_exceeded', 'organization_usage_limit_exceeded'
]);
function emptyKeyStats(count) {
  return { version:1, updatedAt:0, accounts:Array.from({length:count}, (_, index) => ({
    id:'paid' + (index + 1), attempts:0, successes:0, failures:0, quotaFailures:0,
    lastAttemptAt:0, lastSuccessAt:0, lastFailureAt:0, lastStatus:null, lastModel:null, cooldownUntil:0
  })) };
}
function normalizeKeyStats(value, count) {
  const stats = emptyKeyStats(count);
  if (!value || !Array.isArray(value.accounts)) return stats;
  stats.updatedAt = Number.isFinite(value.updatedAt) ? value.updatedAt : 0;
  for (let index = 0; index < count; index++) {
    const saved = value.accounts[index];
    if (!saved || typeof saved !== 'object') continue;
    const target = stats.accounts[index];
    for (const field of ['attempts','successes','failures','quotaFailures','lastAttemptAt','lastSuccessAt','lastFailureAt','cooldownUntil']) {
      if (Number.isFinite(saved[field]) && saved[field] >= 0) target[field] = saved[field];
    }
    if (Number.isInteger(saved.lastStatus)) target.lastStatus = saved.lastStatus;
    if (typeof saved.lastModel === 'string' && saved.lastModel.length <= 160) target.lastModel = saved.lastModel;
  }
  return stats;
}
function loadKeyStats(file, count) {
  if (!file) return emptyKeyStats(count);
  try { return normalizeKeyStats(JSON.parse(fs.readFileSync(file, 'utf8')), count); }
  catch { return emptyKeyStats(count); }
}
function saveKeyStats(file, stats) {
  if (!file) return;
  try {
    fs.mkdirSync(path.dirname(file), { recursive:true, mode:0o700 });
    const tmp = file + '.tmp-' + process.pid + '-' + randomBytes(6).toString('hex');
    fs.writeFileSync(tmp, JSON.stringify(stats), { mode:0o600 });
    fs.renameSync(tmp, file);
  } catch { /* Usage recording must never block a model request. */ }
}

// Never replay a network failure or a response that has begun streaming.
async function startJsFailover(accounts, { cooldownMs = 5 * 60_000, now = Date.now, authToken, statsFile } = {}) {
  if (!Array.isArray(accounts) || accounts.length === 0) throw new Error('OpenAI accounts required');
  const state = accounts.map(() => ({ retryAt:0, probing:false, lastQuota:null }));
  const keyStats = loadKeyStats(statsFile, accounts.length);
  let next = 0;
  function recordAttempt(index, model) {
    const item = keyStats.accounts[index];
    item.attempts++; item.lastAttemptAt = now(); item.lastModel = model || null;
    keyStats.updatedAt = item.lastAttemptAt; saveKeyStats(statsFile, keyStats);
  }
  function recordOutcome(index, status, quota = false, cooldownUntil = 0) {
    const item = keyStats.accounts[index], at = now();
    item.lastStatus = status;
    if (status >= 200 && status < 300) { item.successes++; item.lastSuccessAt = at; item.cooldownUntil = 0; }
    else {
      item.failures++; item.lastFailureAt = at;
      if (quota) item.quotaFailures++;
      if (cooldownUntil) item.cooldownUntil = cooldownUntil;
    }
    keyStats.updatedAt = at; saveKeyStats(statsFile, keyStats);
  }

  function preferredIndex(promptCacheKey, eligible) {
    if (typeof promptCacheKey !== 'string' || !promptCacheKey || promptCacheKey.length > 160) return null;
    const choices = [...eligible];
    if (!choices.length) return null;
    let hash = 0xcbf29ce484222325n;
    for (const byte of Buffer.from(promptCacheKey)) {
      hash ^= BigInt(byte);
      hash = BigInt.asUintN(64, hash * 0x100000001b3n);
    }
    return choices[Number(hash % BigInt(choices.length))];
  }
  function selectAccount(attempted, eligible, preferred) {
    const time = now();
    const order = [];
    if (preferred !== null) order.push(preferred);
    for (let offset = 0; offset < accounts.length; offset++) {
      const index = (next + offset) % accounts.length;
      if (!order.includes(index)) order.push(index);
    }
    for (const index of order) {
      const item = state[index];
      if (!eligible.has(index) || attempted.has(index) || item.probing || item.retryAt > time) continue;
      const probe = item.retryAt !== 0;
      if (probe) item.probing = true;
      if (preferred === null) next = (index + 1) % accounts.length;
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
  const token = authToken || randomBytes(32).toString('hex');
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
      let model, promptCacheKey;
      try {
        const parsed = JSON.parse(body);
        model = parsed?.model;
        promptCacheKey = parsed?.prompt_cache_key;
      } catch { /* preserve upstream validation */ }
      const known = typeof model === 'string' && accounts.some(account => account.models?.includes(model));
      const eligible = new Set(accounts.flatMap((account,index) => !known || account.models?.includes(model) ? [index] : []));
      let response;
      const attempted = new Set();
      const preferred = preferredIndex(promptCacheKey, eligible);
      while (true) {
        const selection = selectAccount(attempted, eligible, preferred);
        if (!selection) { forwardQuota(res, eligible); return; }
        const { index, probe } = selection;
        const item = state[index], account = accounts[index];
        attempted.add(index);
        try {
          recordAttempt(index, model);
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
              recordOutcome(index, 429, true, item.retryAt);
              item.lastQuota = {body:errorBody, type:response.headers.get('content-type')};
              continue;
            }
            if (probe) item.retryAt = now() + cooldownMs;
            recordOutcome(index, 429, false, probe ? item.retryAt : 0);
            const headers = { 'content-type':response.headers.get('content-type') || 'application/json' };
            for (const name of ['retry-after','x-request-id']) if (response.headers.has(name)) headers[name] = response.headers.get(name);
            res.writeHead(response.status, headers);
            res.end(errorBody); return;
          }
          if (response.ok && (response.headers.get('content-type') || '').includes('text/event-stream') && response.body) {
            const reader = response.body.getReader();
            const chunks = []; let size = 0, text = '';
            const outputMarkers = ['response.output_item.added','response.output_text.delta','response.function_call_arguments.delta','response.reasoning_summary_text.delta'];
            const readyMarkers = [...outputMarkers,'response.completed','response.failed','response.incomplete','"type":"error"','"type": "error"'];
            while (size < 262144 && !readyMarkers.some(marker => text.includes(marker))) {
              const { done, value } = await reader.read();
              if (done) break;
              chunks.push(value); size += value.length;
              text = Buffer.concat(chunks.map(chunk => Buffer.from(chunk))).toString('utf8');
            }
            const outputAt = Math.min(...outputMarkers.map(marker => {
              const at = text.indexOf(marker); return at < 0 ? text.length : at;
            }));
            const prefix = text.slice(0, outputAt);
            const quotaCode = (prefix.includes('"type":"error"') || prefix.includes('"type": "error"'))
              ? [...QUOTA_CODES].find(code => prefix.includes('"code":"' + code + '"') || prefix.includes('"code": "' + code + '"'))
              : null;
            if (quotaCode) {
              try { await reader.cancel(); } catch { /* already closed */ }
              item.retryAt = now() + cooldownMs;
              recordOutcome(index, 429, true, item.retryAt);
              item.lastQuota = {body:JSON.stringify({error:{code:quotaCode}}), type:'application/json'};
              continue;
            }
            const prefixBytes = Buffer.concat(chunks.map(chunk => Buffer.from(chunk)));
            response = new Response(new ReadableStream({
              start(controller) { if (prefixBytes.length) controller.enqueue(prefixBytes); },
              async pull(controller) {
                const { done, value } = await reader.read();
                if (done) controller.close(); else controller.enqueue(value);
              },
              cancel() { return reader.cancel(); }
            }), { status:response.status, headers:response.headers });
          }
          if (probe) {
            if (response.ok) { item.retryAt = 0; item.lastQuota = null; }
            else item.retryAt = now() + cooldownMs;
          }
          recordOutcome(index, response.status, false, probe && !response.ok ? item.retryAt : 0);
          break;
        } catch (err) {
          // An interrupted or ambiguous response is never replayed on another key.
          if (probe) item.retryAt = now() + cooldownMs;
          recordOutcome(index, null, false, probe ? item.retryAt : 0);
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
    stats:() => normalizeKeyStats(keyStats, accounts.length),
    close() { server.close(); server.closeAllConnections(); } };
}

async function startRust(accounts, cooldownMs, token, statsFile) {
  const binary=path.join(__dirname,'thecast-memory');
  const env={};
  for (const key of ['PATH','SSL_CERT_FILE','SSL_CERT_DIR','NODE_EXTRA_CA_CERTS']) if (process.env[key]) env[key]=process.env[key];
  const child=spawn(binary,['--openai-proxy'],{env,stdio:['pipe','pipe','ignore'],windowsHide:true});
  child.stdin.on('error',()=>{});
  const lines=createInterface({input:child.stdout,crlfDelay:Infinity});
  let settled=false;
  try {
    const port=await new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>finish(new Error('proxy startup timeout')),15000);
      function finish(error,value) { if(settled)return; settled=true;clearTimeout(timer);error?reject(error):resolve(value); }
      child.once('error',err=>finish(err));
      child.once('exit',()=>finish(new Error('proxy stopped')));
      lines.once('line',line=>{
        try {const value=JSON.parse(line).port;if(!Number.isInteger(value)||value<1||value>65535)throw Error('invalid port');finish(null,value);}
        catch(err){finish(err);}
      });
      child.stdin.write(JSON.stringify({accounts,token,cooldownMs,statsFile})+'\n');
    });
    return { child, endpoint:'http://127.0.0.1:'+port+'/v1', close(){child.kill();} };
  } catch(error) {child.kill();throw error;}
}

// The public loopback endpoint remains stable if the isolated Rust process
// exits. Existing requests are never replayed; later requests use the old
// implementation until the owning engine restarts.
async function startOpenAIFailover(accounts, options = {}) {
  if (!Array.isArray(accounts) || accounts.length === 0) throw new Error('OpenAI accounts required');
  if (options.now) return startJsFailover(accounts,options);
  const cooldownMs=options.cooldownMs ?? 5*60_000;
  const token=randomBytes(32).toString('hex');
  let rust;
  try { rust=await startRust(accounts,cooldownMs,token,options.statsFile); }
  catch { return startJsFailover(accounts,{...options,authToken:token}); }
  if (options.onRustStart) options.onRustStart(rust.child);
  let stopped=false, fallback;
  let alive=rust.child.exitCode===null && rust.child.signalCode===null;
  rust.child.once('exit',()=>{alive=false;});
  async function target() {
    if (alive) return rust.endpoint;
    fallback ||= startJsFailover(accounts,{...options,authToken:token});
    return (await fallback).endpoint;
  }
  const server=http.createServer(async (req,res)=>{
    try {
      const endpoint=await target();
      if (stopped || res.destroyed) return;
      const url=new URL(endpoint.slice(0,-3)+req.url);
      const headers={};
      for(const name of ['authorization','content-type','accept']) if(req.headers[name]!==undefined) headers[name]=req.headers[name];
      const upstream=http.request(url,{method:req.method,headers},response=>{
        res.writeHead(response.statusCode,response.headers);
        response.on('error',()=>res.destroy());response.pipe(res);
      });
      res.once('close',()=>upstream.destroy());
      upstream.on('error',()=>{if(!res.headersSent&&!res.destroyed)res.writeHead(502).end();else if(!res.destroyed)res.destroy();});
      req.pipe(upstream);
    } catch { if(!res.headersSent&&!res.destroyed)res.writeHead(502).end(); }
  });
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);}).catch(err=>{rust.close();throw err;});
  return {token,implementation:'rust',endpoint:'http://127.0.0.1:'+server.address().port+'/v1',
    stats:async () => fallback ? (await fallback).stats() : loadKeyStats(options.statsFile, accounts.length),
    close(){stopped=true;server.close();server.closeAllConnections();rust.close();fallback?.then(x=>x.close()).catch(()=>{});} };
}

module.exports = { startOpenAIFailover };
