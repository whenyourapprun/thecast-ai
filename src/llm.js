'use strict';

/** LLM server client (OpenAI-compatible) with free/paid model routing. */

let cfg = { baseUrl: 'https://llm.blacksmithio.com', key: '' };

function configure(next) {
  cfg = { ...cfg, ...(next || {}) };
}

function headers() {
  return { Authorization: 'Bearer ' + cfg.key, 'Content-Type': 'application/json' };
}

function apiError(status, body) {
  if (status === 401) return new Error('API 키가 올바르지 않습니다. 설정에서 LLM API 키를 확인하세요.');
  if (status === 429) return new Error('요청이 너무 많습니다. 잠시 후 다시 시도하세요.');
  if (status === 502 || status === 504) return new Error('서버 응답이 지연되거나 실패했습니다. 잠시 후 재시도하세요.');
  return new Error('LLM 서버 오류 (' + status + ')' + (body ? ': ' + String(body).slice(0, 200) : ''));
}

async function listModels() {
  const url = cfg.baseUrl.replace(/\/$/, '') + '/app/v1/models';
  const res = await fetch(url, { headers: headers() });
  if (!res.ok) throw apiError(res.status, await res.text().catch(() => ''));
  const data = await res.json();
  return Array.isArray(data.data) ? data.data : [];
}

async function chat({ model, messages, maxTokens = 1500, stream = true, onDelta } = {}) {
  const url = cfg.baseUrl.replace(/\/$/, '') + '/app/v1/chat/completions';
  const body = { model, messages, max_tokens: Math.max(Number(maxTokens) || 1500, 1500), stream };
  const res = await fetch(url, { method: 'POST', headers: headers(), body: JSON.stringify(body) });
  if (!res.ok) throw apiError(res.status, await res.text().catch(() => ''));

  if (!stream) {
    const json = await res.json();
    return (json.choices && json.choices[0] && json.choices[0].message && json.choices[0].message.content) || '';
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let text = '';

  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    buffer += decoder.decode(chunk.value, { stream: true });
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === '[DONE]') continue;
      try {
        const json = JSON.parse(payload);
        const delta = json.choices && json.choices[0] && json.choices[0].delta && json.choices[0].delta.content;
        if (delta) { text += delta; if (onDelta) onDelta(delta); }
      } catch { /* partial */ }
    }
  }

  if (!text) {
    const retry = await chat({ model, messages, maxTokens: 1500, stream: false });
    if (retry) { if (onDelta) onDelta(retry); text = retry; }
  }
  return text;
}

async function runTask({ task, model, url, maxSteps } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 330000);
  try {
    const body = {
      task,
      model: model || 'Qwen3-VL-8B',
      max_steps: Math.min(Math.max(Number(maxSteps) || 6, 1), 12)
    };
    if (url) body.url = url;
    const res = await fetch(cfg.baseUrl.replace(/\/$/, '') + '/app/task', {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify(body),
      signal: controller.signal
    });
    if (!res.ok) throw apiError(res.status, await res.text().catch(() => ''));
    return await res.json();
  } catch (err) {
    if (err && err.name === 'AbortError') throw new Error('작업이 5분 30초를 초과했습니다.');
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { configure, listModels, chat, runTask, apiError };
