'use strict';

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

async function discoverOllama(origin = ORIGIN) {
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

async function ensureAvailable(ollama, id) {
  const entries = await inventory(ollama.origin).catch(() => []);
  if (!entries.some(m => m.name === id)) throw new Error('로컬 Ollama 모델을 사용할 수 없습니다. 서버 상태를 확인하거나 다른 모델을 직접 선택하세요.');
}

module.exports = { discoverOllama, ensureAvailable };
