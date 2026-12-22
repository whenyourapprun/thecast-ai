'use strict';

const { spawn } = require('node:child_process');
const path = require('node:path');

// Only the server can select a loopback endpoint. Never proxy client URLs or
// pass OpenAI credentials to discovery or local inference.
const ORIGIN = 'http://127.0.0.1:11434';

async function inventory(origin) {
  const response = await fetch(origin + '/api/tags', { redirect:'error', signal:AbortSignal.timeout(3000) });
  if (!response.ok) throw new Error('Ollama inventory unavailable');
  const { models } = await response.json();
  return models.filter(m => typeof m?.name === 'string' &&
    /^[a-zA-Z0-9][a-zA-Z0-9_.-]*(?:\/[a-zA-Z0-9][a-zA-Z0-9_.-]*)*(?::[a-zA-Z0-9][a-zA-Z0-9_.-]*)?$/.test(m.name) &&
    m.name.length <= 160 && !m.remote_host && !m.remote_model && !/[:-]cloud$/i.test(m.name));
}

async function discoverOllamaJs(origin = ORIGIN) {
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(origin)) throw new Error('Invalid Ollama endpoint');
  const entries = await inventory(origin).catch(() => []);
  const models = {};
  await Promise.all(entries.slice(0, 32).map(async ({ name }) => {
    try {
      const response = await fetch(origin + '/api/show', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({model:name}),
        redirect:'error', signal:AbortSignal.timeout(3500)
      });
      if (!response.ok) return;
      const data = await response.json();
      const caps = data.capabilities;
      if (!Array.isArray(caps) || !caps.includes('completion') || data.remote_model || data.remote_host) return;
      const vision = caps.includes('vision');
      const context = Number(data.parameters?.match(/^num_ctx\s+(\d+)/m)?.[1]) || 65536;
      models[name] = {
        name, tool_call: caps.includes('tools'), attachment: vision,
        modalities: {input:vision ? ['text','image'] : ['text'], output:['text']},
        limit: {context, output:Math.min(8192, Math.floor(context / 4))}
      };
    } catch { /* Ignore an unavailable model without taking GPT offline. */ }
  }));
  return { origin, models };
}

// Keep the original implementation as a compatibility fallback if the Rust
// binary is unavailable during upgrades; no API credentials are inherited.
function rustCall(action, origin, id) {
  return new Promise((resolve, reject) => {
    const child = spawn(path.join(__dirname, 'thecast-memory'), ['--ollama'], {
      env:{ PATH:process.env.PATH || '' }, windowsHide:true, stdio:['pipe','pipe','ignore']
    });
    let output='', done=false;
    const finish = (err, value) => {
      if (done) return; done=true; clearTimeout(timer);
      err ? reject(err) : resolve(value);
    };
    const timer = setTimeout(() => { child.kill(); finish(new Error('Rust discovery timeout')); }, 9000);
    child.once('error', err => finish(err));
    child.stdout.on('data', chunk => { output += chunk; if (output.length > 1_000_000) child.kill(); });
    child.once('close', code => {
      if (code !== 0) return finish(new Error('Rust discovery unavailable'));
      try {
        const data=JSON.parse(output);
        if (!Object.hasOwn(data,'result')) throw new Error('invalid response');
        finish(null,data.result);
      } catch (err) { finish(err); }
    });
    child.stdin.on('error',()=>{});
    child.stdin.end(JSON.stringify({action,origin,id}));
  });
}

async function discoverOllama(origin = ORIGIN) {
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(origin)) throw new Error('Invalid Ollama endpoint');
  try {
    const data=await rustCall('discover',origin);
    if (data && data.origin===origin && data.models && typeof data.models==='object' && !Array.isArray(data.models)) return data;
  } catch { /* Rust helper unavailable: retain the existing local-only path. */ }
  return discoverOllamaJs(origin);
}

async function ensureAvailable(ollama, id) {
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(ollama?.origin || '')) throw new Error('Invalid Ollama endpoint');
  let available;
  try {
    available=await rustCall('available',ollama.origin,id);
    if (typeof available !== 'boolean') throw new Error('invalid response');
  } catch {
    const entries=await inventory(ollama.origin).catch(() => []);
    available=entries.some(m => m.name === id);
  }
  if (!available) throw new Error('로컬 Ollama 모델을 사용할 수 없습니다. 서버 상태를 확인하거나 다른 모델을 직접 선택하세요.');
}

module.exports = { discoverOllama, ensureAvailable };
