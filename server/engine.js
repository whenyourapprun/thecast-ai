'use strict';

const { spawn } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');

const { createPromptQueue } = require('./prompt-queue');
const { createRustPromptQueue } = require('./prompt-queue-rust');
const { createMemory } = require('./memory');
const { startOpenAIFailover } = require('./openai-failover');
const { ensureAvailable } = require('./ollama');
const DEFAULT_MODEL = 'gpt-6-luna';
const ASTRA_63 = 'gpt-6.3-astra';
const SOL_62 = 'gpt-6.2-sol';
const OPENAI_API = 'https://api.openai.com/v1';
const REASONING_LEVELS = ['low', 'medium', 'high'];
const DEFAULT_REASONING = 'medium';
const VERSION = '1.19.6';
// Standard rates and capabilities for the Responses API chat models we configure.
function gpt(context, input, output, cache_read, cache_write = 0) {
  return { limit:{context, input:context - 128000, output:128000}, cost:{input,output,cache_read,cache_write} };
}
function chat(context, maxOutput, input, output, cache_read) {
  return { limit:{context, output:maxOutput}, cost:{input,output,cache_read}, reasoning:false, temperature:true };
}
const catalog = {
  [ASTRA_63]: gpt(1050000, 8, 40, 0.4, 10),
  'gpt-6.2-astra': gpt(1050000, 8, 40, 0.4, 10),
  [SOL_62]: gpt(1050000, 2, 10, 0.1, 2.5),
  'gpt-6.1-sol': gpt(1050000, 2, 10, 0.1, 2.5),
  'gpt-6.1-terra': gpt(1050000, 1, 5, 0.05, 1.25),
  'gpt-6-astra': gpt(1050000, 10, 50, 1, 12.5),
  'gpt-6-sol': gpt(1050000, 2, 10, 0.2, 2.5),
  [DEFAULT_MODEL]: gpt(1050000, 0.1, 0.5, 0.01, 0.125),
  'gpt-5.6-sol': gpt(1050000, 4, 20, 0.4, 5),
  'gpt-5.6-terra': gpt(1050000, 2, 12, 0.2, 2.5),
  'gpt-5.6-luna': gpt(1050000, 0.2, 1.2, 0.02, 0.25),
  'gpt-5.5': gpt(1050000, 5, 30, 0.5),
  'gpt-5.5-pro': gpt(1050000, 30, 180, 0),
  'gpt-5.4': gpt(1050000, 2.5, 15, 0.25),
  'gpt-5.4-pro': gpt(1050000, 30, 180, 0),
  'gpt-5.4-mini': gpt(400000, 0.75, 4.5, 0.075),
  'gpt-5.4-nano': gpt(400000, 0.2, 1.25, 0.02),
  'gpt-5.3-codex': gpt(400000, 1.75, 14, 0.175),
  'gpt-5.2': gpt(400000, 1.75, 14, 0.175),
  'gpt-5.2-pro': gpt(400000, 21, 168, 0),
  'gpt-5.1': gpt(400000, 1.25, 10, 0.125),
  'gpt-4.1': chat(1047576, 32768, 2, 8, 0.5),
  'gpt-4.1-mini': chat(1047576, 32768, 0.4, 1.6, 0.1),
  'gpt-4o': chat(128000, 16384, 2.5, 10, 1.25),
  'gpt-4o-mini': chat(128000, 16384, 0.15, 0.6, 0.075),
  'chat-latest': chat(400000, 128000, 5, 30, 0.5)
};
const GPT_MODELS = Object.keys(catalog);
const baseModel = id => id.replace(/-\d{4}-\d{2}-\d{2}$/, '');

async function availableModels(apiKey, endpoint) {
  if (!apiKey) return [];
  try {
    const response = await fetch(endpoint + '/models', {
      headers:{authorization:'Bearer ' + apiKey}, redirect:'error', signal:AbortSignal.timeout(5000)
    });
    if (!response.ok) throw new Error('Model inventory unavailable');
    const { data } = await response.json();
    const ids = new Set(data.map(entry => entry.id).filter(id => typeof id === 'string'));
    const snapshots = [...ids].filter(id => baseModel(id) !== id).sort().reverse();
    return GPT_MODELS.flatMap(id => [
      ...(ids.has(id) ? [id] : []),
      ...snapshots.filter(value => baseModel(value) === id)
    ]);
  } catch {
    // Keep the known chat aliases usable if model discovery is temporarily unavailable.
    return GPT_MODELS;
  }
}

function autoReasoning(text, hasImage, levels) {
  const complex = /\b(?:debug(?:ging)?|root[- ]cause|deadlock|race condition|performance bottleneck|architecture review|design review|migration plan|trade[- ]offs?)\b|디버깅|근본\s*원인|원인(?:을|\s*분석)|교착\s*상태|경쟁\s*조건|성능\s*병목|(?:아키텍처|설계)\s*검토|마이그레이션\s*계획|트레이드오프/i;
  const quick = /^(?:please\s+)?(?:translate|define|spell)\b|(?:번역|맞춤법|한\s*줄\s*요약)\s*(?:해\s*줘|해\s*주세요|확인해\s*줘|확인해\s*주세요)[.!?\s]*$/i;
  if (levels.includes('high') && complex.test(text)) return 'high';
  if (levels.includes('low') && !hasImage && text.length <= 240 && quick.test(text)) return 'low';
  return DEFAULT_REASONING;
}

function modelConfig(id) {
  return {
    name:id, attachment:true, reasoning:true, tool_call:true, temperature:false,
    // OpenCode filters attachments according to the model's input modalities.
    modalities:{input:['text','image','pdf'],output:['text']},
    ...catalog[baseModel(id)]
  };
}

async function startEngine({ binary, workspace, state, model = DEFAULT_MODEL, apiKey, secondApiKey, testEndpoint, secondTestEndpoint, ollama, adminTools = false, adminMcpDir, chatOnly = false }) {
  if (chatOnly && adminTools) throw new Error('Invalid workspace policy');
  if (!/^(?:gpt-[a-z0-9.-]+|chat-latest)$/.test(model)) throw new Error('OpenAI GPT 모델 이름을 확인하세요.');
  if (secondApiKey && (!apiKey || apiKey === secondApiKey)) throw new Error('서로 다른 두 개의 OpenAI 키가 필요합니다.');
  if (!path.isAbsolute(workspace) || !fs.statSync(workspace).isDirectory()) throw new Error('작업 폴더를 확인하세요.');
  workspace = fs.realpathSync(workspace);
  fs.mkdirSync(state, { recursive: true, mode: 0o700 });
  for (const endpoint of [testEndpoint, secondTestEndpoint]) {
    if (endpoint && !/^http:\/\/127\.0\.0\.1:\d+\/v1$/.test(endpoint)) throw new Error('Invalid test endpoint');
  }
  const [primaryModels, secondaryModels] = await Promise.all([
    availableModels(apiKey, testEndpoint || OPENAI_API), availableModels(secondApiKey, secondTestEndpoint || OPENAI_API)
  ]);
  const failover = secondApiKey ? await startOpenAIFailover([
    {key:apiKey, endpoint:testEndpoint || OPENAI_API, models:primaryModels},
    {key:secondApiKey, endpoint:secondTestEndpoint || OPENAI_API, models:secondaryModels}
  ]) : null;
  const config = {
    enabled_providers: apiKey || !ollama ? ['openai'] : [],
    model: apiKey || !Object.keys(ollama?.models || {}).length ? 'openai/' + model : 'ollama/' + Object.keys(ollama.models)[0],
    share: 'disabled',
    autoupdate: false,
    permission: chatOnly ? { '*': 'deny', question: 'allow', todowrite: 'allow' } : {
      '*': 'ask', read: { '*': 'allow', '*.env*': 'deny', '*.pem': 'deny' },
      glob: 'allow', grep: 'allow', list: 'allow', todowrite: 'allow', question: 'allow',
      // Only the server operator can enable unattended tools. Session requests
      // cannot override this policy. Keep sensitive reads and loop protection.
      ...(adminTools === true ? {
        bash: 'allow', edit: 'allow', external_directory: 'allow',
        webfetch: 'allow', websearch: 'allow', codesearch: 'allow',
        task: 'allow', skill: 'allow', lsp: 'allow', doom_loop: 'ask'
      } : { external_directory: 'ask' })
    }
  };
  if (apiKey) {
    // Supplement the bundled catalog because runtime model updates are disabled.
    config.provider = { openai: {
      models:Object.fromEntries(primaryModels.map(id => [id, modelConfig(id)])),
      ...((failover || testEndpoint) ? {options:{baseURL:failover?.endpoint || testEndpoint}} : {})
    } };
  }
  if (secondApiKey) {
    config.enabled_providers.push('openai-thecast');
    config.provider['openai-thecast'] = {
      npm:'@ai-sdk/openai', name:'OpenAI THECAST', env:['OPENAI_API_KEY_2'],
      options:{baseURL:failover.endpoint},
      models:Object.fromEntries(secondaryModels.map(id => [id, modelConfig(id)]))
    };
  }
  if (ollama && Object.keys(ollama.models).length) {
    config.enabled_providers.push('ollama');
    config.provider ??= {};
    config.provider.ollama = {
      npm: '@ai-sdk/openai-compatible', name: 'Ollama', models: ollama.models,
      options: { baseURL: ollama.origin + '/v1', timeout: 600000 }
    };
  } else config.small_model = 'openai/' + model;
  const password = randomBytes(32).toString('hex');
  const env = {};
  for (const k of ['HOME', 'USER', 'PATH', 'LANG', 'SHELL', 'TMPDIR', 'TMP', 'TEMP', 'SystemRoot', 'USERPROFILE', 'PATHEXT', 'ComSpec']) {
    if (process.env[k]) env[k] = process.env[k];
  }
  if (chatOnly) env.HOME = state;
  if (adminTools === true) {
    // User services and desktop tools need the existing login session.
    for (const k of ['XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS', 'DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY']) {
      if (process.env[k]) env[k] = process.env[k];
    }
    env.PATH = [path.resolve(__dirname, 'node_modules/.bin'), path.join(state, 'bin'), path.dirname(process.execPath), env.PATH].filter(Boolean).join(path.delimiter);
    if (adminMcpDir) {
      try { require('./admin-mcp').attachAdminMcp(config, adminMcpDir, env); }
      catch (err) { failover?.close(); throw err; }
    }
  }
  Object.assign(env, {
    XDG_DATA_HOME: path.join(state, 'data'), XDG_STATE_HOME: path.join(state, 'state'),
    XDG_CACHE_HOME: path.join(state, 'cache'), XDG_CONFIG_HOME: path.join(state, 'config'),
    OPENCODE_DISABLE_AUTOUPDATE: '1', OPENCODE_DISABLE_MODELS_FETCH: '1',
    OPENCODE_DISABLE_PROJECT_CONFIG: '1', OPENCODE_DISABLE_CLAUDE_CODE: '1',
    OPENCODE_CONFIG_CONTENT: JSON.stringify(config), OPENCODE_SERVER_PASSWORD: password
  });
  if (apiKey) env.OPENAI_API_KEY = failover?.token || apiKey;
  if (secondApiKey) env.OPENAI_API_KEY_2 = failover.token;
  const child = spawn(binary, ['serve', '--pure', '--hostname', '127.0.0.1', '--port', '0'], {
    cwd: workspace, env, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore']
  });
  function stop() {
    if (child.killed || !child.pid || child.exitCode !== null || child.signalCode) return;
    child.kill();
    const deadline = setTimeout(() => child.kill('SIGKILL'), 5000);
    deadline.unref();
    child.once('exit', () => clearTimeout(deadline));
  }
  const ready = new Promise((resolve, reject) => {
    const fail = () => {
      clearTimeout(timeout);
      reject(new Error('OpenCode를 시작하지 못했습니다. 실행 파일과 작업 폴더를 확인하세요.'));
    };
    const timeout = setTimeout(() => { fail(); stop(); }, 25000);
    child.once('error', fail);
    child.once('exit', fail);
    readline.createInterface({ input: child.stdout }).on('line', line => {
      const match = line.match(/listening on (http:\/\/127\.0\.0\.1:\d+)/);
      if (match) { clearTimeout(timeout); resolve(match[1]); }
    });
  });
  const auth = 'Basic ' + Buffer.from('opencode:' + password).toString('base64');
  async function request(route, data, method = data === undefined ? 'GET' : 'POST') {
    const url = await ready;
    if (child.exitCode !== null || child.signalCode || child.killed) throw new Error('OpenCode가 종료되었습니다. 다시 연결하세요.');
    const response = await fetch(url + route, {
      method, redirect: 'error',
      headers: { authorization: auth, 'content-type': 'application/json' },
      body: JSON.stringify(data), signal: AbortSignal.timeout(20000)
    });
    if (!response.ok) throw new Error('OpenCode 요청 실패 (HTTP ' + response.status + ')');
    if (response.status === 204) return;
    // OpenCode may echo request details in provider errors or tool output.
    let payload = await response.text();
    for (const secret of [apiKey, secondApiKey, failover?.token, password, auth]) {
      if (secret) payload = payload.replaceAll(secret, '[redacted]');
    }
    return JSON.parse(payload);
  }
  // Forward change notifications only. The browser re-reads the selected session.
  async function watch(signal, notify) {
    const url = await ready;
    const response = await fetch(url + '/event', { headers: { authorization: auth }, signal, redirect: 'error' });
    if (!response.ok) throw new Error('OpenCode event stream unavailable');
    const stream = require('node:stream').Readable.fromWeb(response.body);
    for await (const line of readline.createInterface({ input: stream })) {
      if (!line.startsWith('data:')) continue;
      const event = JSON.parse(line.slice(5));
      if (!/^(session|message|permission|question|todo)\./.test(event.type)) continue;
      const { sessionID, info, part } = event.properties || {};
      const id = sessionID || part?.sessionID || info?.sessionID || info?.id;
      if (/^ses[a-zA-Z0-9_-]+$/.test(id)) notify(id);
    }
  }
  const paidModels = [];
  const reasoningModels = {};
  const verified = ready.then(async () => {
    const health = await request('/global/health');
    if (!health.healthy || health.version !== VERSION) throw new Error('OpenCode ' + VERSION + ' 버전이 필요합니다.');
    if (apiKey || config.provider?.ollama) {
      const providers = await request('/provider');
      const providerModels = id => providers.connected.includes(id) ? providers.all.find(p => p.id === id)?.models : undefined;
      const supports = (id, name) => Object.hasOwn(providerModels(id) || {}, name);
      const addModel = (provider, id) => {
        const key = provider + '/' + id;
        paidModels.push(key);
        const variants = providerModels(provider)[id].variants || {};
        const levels = REASONING_LEVELS.filter(level => Object.hasOwn(variants, level) &&
          (level !== 'low' || !baseModel(id).endsWith('-pro')));
        if (levels.length > 1 && levels.includes(DEFAULT_REASONING)) levels.unshift('auto');
        if (levels.length) reasoningModels[key] = levels;
      };
      for (const id of primaryModels) {
        if (supports('openai', id)) addModel('openai', id);
      }
      for (const id of secondaryModels) {
        if (supports('openai-thecast', id)) addModel('openai-thecast', id);
      }
      if (config.provider?.ollama && Object.keys(ollama.models).some(name => !supports('ollama', name))) {
        throw new Error('OpenCode의 Ollama 모델 설정을 확인하세요.');
      }
    }
  });
  verified.catch(() => { failover?.close(); stop(); });
  const listeners = new Set();
  // Failover happens before a response starts, avoiding replay of a tool-using turn.
  const memory = createMemory(state);
  const checkModel = selected => selected.providerID === 'ollama' ? ensureAvailable(ollama, selected.modelID) : undefined;
  const notify = id => { for (const listener of listeners) listener(id); };
  let queue;
  try {
    queue = await createRustPromptQueue(request, checkModel, notify, undefined, undefined, memory,
      () => { failover?.close(); stop(); });
  } catch {
    // Compatibility during upgrades or when the helper cannot start.
    queue = createPromptQueue(request, checkModel, notify, undefined, undefined, memory);
  }
  child.once('exit', () => { queue.close(); failover?.close(); });
  return {
    ready: verified, child,
    async watch(signal, notify) {
      listeners.add(notify);
      try { await watch(signal, notify); }
      finally { listeners.delete(notify); }
    },
    async mcpStatus() {
      await verified;
      const result = await request('/mcp');
      return Object.fromEntries(Object.keys(config.mcp || {}).map(name => [name, result[name]?.status || 'missing']));
    },
    stop() { queue.close(); failover?.close(); stop(); },
    async call(action, args = {}) {
      await verified;
      const cfg = { model, paidModels, reasoningModels, ollama, workspace, configured: Boolean(apiKey), queue, memory, failoverEnabled: Boolean(failover) };
      const execute = () => dispatch(request, cfg, action, args);
      if (!['prompt','abort','queueRemove','queueResume','queueSteer'].includes(action)) return execute();
      return queue.serial(valid(args.id, /^ses[a-zA-Z0-9_-]+$/), execute);
    }
  };
}

function valid(value, pattern) {
  if (typeof value !== 'string' || !pattern.test(value)) throw new Error('잘못된 요청입니다.');
  return value;
}

function sessionModel(session) {
  const m = session?.model;
  return m?.providerID && (m.id || m.modelID) ? m.providerID + '/' + (m.id || m.modelID) : undefined;
}

async function selectModel(settings, value, image) {
  const { model, configured, ollama } = settings;
  if (value === undefined) value = 'openai/' + model;
  if (!configured && value === 'openai/' + model) throw new Error('OPENAI_API_KEY 설정이 필요합니다.');
  if (configured && settings.paidModels.includes(value)) {
    const [providerID,id] = value.split('/');
    return {providerID,id};
  }
  const id = typeof value === 'string' && value.startsWith('ollama/') ? value.slice(7) : '';
  if (!ollama || !Object.hasOwn(ollama.models, id)) throw new Error('선택한 모델을 사용할 수 없습니다. 모델을 다시 선택하세요.');
  if (image && !ollama.models[id].attachment) throw new Error('이 모델은 이미지 입력을 지원하지 않습니다.');
  await ensureAvailable(ollama, id);
  return {providerID:'ollama', id};
}


// THECAST-AI Rust router hook: lane decision + internal ledger. Failure never blocks a prompt.
async function routerPost(path, payload) {
  try {
    const r = await fetch('http://127.0.0.1:11436' + path, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload), signal: AbortSignal.timeout(1500)
    });
    return r.ok ? await r.json() : null;
  } catch { return null; }
}

// The UI never receives provider configuration, credentials or a general HTTP proxy.
async function dispatch(request, settings, action, args) {
  const { model, ollama, workspace, configured, queue } = settings;
  if (action === 'list') {
    const [sessions, status] = await Promise.all([request('/session?roots=true'), request('/session/status')]);
    const models = [
      ...settings.paidModels,
      ...Object.keys(ollama?.models || {}).sort().map(id => 'ollama/' + id)
    ];
    for (const {id} of sessions) {
      if (queue?.active(id) && !status[id]) status[id] = {type:'busy'};
    }
    return { model, models, pdfModels: settings.paidModels, reasoning: { default: DEFAULT_REASONING, models: settings.reasoningModels }, workspace, configured, status: Object.fromEntries(Object.entries(status).map(([id, s]) => [id, { type: s.type }])), sessions: sessions
      .filter(s => s.directory === workspace && !s.parentID && !s.time.archived)
      .map(s => ({ id:s.id, title:s.title, time:s.time, cost:s.cost, model:sessionModel(s) })) };
  }
  if (action === 'memoryList') return settings.memory.list();
  if (action === 'memoryClear') return settings.memory.clear();
  if (action === 'memoryDelete') {
    if (!Number.isSafeInteger(args.memoryID) || args.memoryID < 1) throw new Error('잘못된 요청입니다.');
    return settings.memory.delete(args.memoryID);
  }
  if (action === 'files') {
    const query = valid(args.query, /^[^\0\r\n]{0,100}$/);
    return request('/find/file?type=file&limit=10&query=' + encodeURIComponent(query));
  }
  if (action === 'create') {
    const title = valid(args.title, /\S/).trim().slice(0, 80);
    const selected = await selectModel(settings, args.model, args.hasImage);
    const session = await request('/session', { title, model: selected });
    return session.id;
  }
  const id = valid(args.id, /^ses[a-zA-Z0-9_-]+$/);
  const route = '/session/' + id;
  const session = await request(route);
  if (session.directory !== workspace || session.parentID) throw new Error('다른 작업 폴더의 세션입니다.');
  if (action === 'read') {
    const [messages, todos, status, permissions, questions] = await Promise.all([
      request(route + '/message'), request(route + '/todo'), request('/session/status'),
      request('/permission'), request('/question')
    ]);
    return {
      queue: queue?.snapshot(id),
      messages: messages.map(({ info, parts }) => ({
        info: { role: info.role, time: info.time, error: info.error && { name: info.error.name } },
        parts: parts.filter(p => ['text', 'reasoning', 'tool', 'file'].includes(p.type)).map(p => {
          const { id, type, text, synthetic, tool, state } = p;
          if (type === 'file') {
            if (p.mime === 'application/pdf' && info.role === 'user') return { id, type, mime:p.mime, filename:p.filename };
            return { id, type, url: info.role === 'user' ? p.url : undefined };
          }
          return { id, type, text, synthetic, tool, state: state && {
            input: state.input, status: state.status, title: state.title, output: state.output, error: state.error
          } };
        })
      })), todos, status: status[id] ? { type: status[id].type } : queue?.active(id) ? {type:'busy'} : undefined, cost: session.cost,
      permissions: permissions.filter(p => p.sessionID === id).map(({ id, permission, patterns }) => ({ id, permission, patterns })),
      questions: questions.filter(q => q.sessionID === id)
    };
  }
  if (action === 'abort') return queue.abort(id);
  if (action === 'queueRemove' || action === 'queueSteer') {
    const key = valid(args.key, /^[a-f0-9-]{36}$/);
    if (action === 'queueRemove') return queue.edit(id, key);
    return queue.steer(id, key, valid(args.turn, /^msg_[a-f0-9]{20,40}$/));
  }
  if (action === 'queueResume') return queue.edit(id);
  if (action === 'rename') {
    const title = valid(args.title, /\S/).trim().slice(0, 80);
    return request('/session/' + id, { title }, 'PATCH');
  }
  if (action === 'prompt') {
    const routeText = typeof args.text === 'string' ? args.text : '';
    const requested = args.model === undefined ? sessionModel(session) : args.model;
    const selected = await selectModel(settings, requested, args.image);
    // The selected provider no longer identifies the billed account after failover.
    if (selected.providerID !== 'ollama' && !settings.failoverEnabled) {
      routerPost('/ledger', {
        key: selected.providerID === 'openai-thecast' ? 'paid2' : 'paid1',
        model: selected.providerID + '/' + selected.id,
        input_tokens: Math.ceil(routeText.length / 4), output_tokens: null, est_cost_usd: null,
        lane: selected.providerID === 'openai-thecast' ? 'paid2' : 'paid1', reason: ''
      });
    }
    const levels = settings.reasoningModels?.[selected.providerID + '/' + selected.id] || [];
    // Auto-routing: never ask user for reasoning level; fall back to a supported one.
    let choice = args.variant;
    if (choice !== undefined && !['auto', ...REASONING_LEVELS].includes(choice)) throw new Error('추론 강도를 확인하세요.');
    if (choice === undefined || !levels.includes(choice)) choice = levels.includes(DEFAULT_REASONING) ? DEFAULT_REASONING : undefined;
    const text = valid(args.text, /\S/);
    if (text.length > 200000) throw new Error('메시지가 너무 깁니다.');
    const parts = [{ type: 'text', text }];
    if (args.pdf !== undefined) {
      if (selected.providerID === 'ollama') throw new Error('PDF 첨부를 지원하는 OpenAI 모델을 선택하세요.');
      if (args.image) throw new Error('파일을 한 번에 하나씩 첨부하세요.');
      const { data, name } = args.pdf || {};
      const limit = 8_000_000;
      if (typeof data !== 'string' || data.length > Math.ceil(limit / 3) * 4 ||
          (data.length / 4) * 3 - (data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0) > limit) {
        throw new Error('용량이 8MB 이하인 PDF를 선택하세요.');
      }
      valid(data, /^[A-Za-z0-9+/]+={0,2}$/);
      if (data.length % 4 || !Buffer.from(data.slice(0, 8), 'base64').subarray(0, 5).equals(Buffer.from('%PDF-'))) {
        throw new Error('올바른 PDF 파일을 선택하세요.');
      }
      const filename = valid(name, /^[^\x00-\x1f\x7f/\\]{1,255}$/);
      parts.push({ type:'file', filename, mime:'application/pdf', url:'data:application/pdf;base64,' + data });
    }
    if (args.image) {
      const url = valid(args.image, /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+=*$/);
      if (url.length > 11000000) throw new Error('이미지 용량을 줄여 주세요.');
      parts.push({ type: 'file', mime: url.slice(5, url.indexOf(';')), url });
    }
    const variant = choice === 'auto' ? autoReasoning(text, parts.length > 1, levels) : choice;
    const token = args.token === undefined ? undefined : valid(args.token, /^[a-f0-9-]{36}$/);
    return queue.submit(id, { model: { providerID: selected.providerID, modelID: selected.id }, ...(variant ? { variant } : {}), parts }, token);
  }
  if (action === 'permission' || action === 'question') {
    const target = valid(args.requestID, /^[a-zA-Z0-9_-]+$/);
    const pending = (await request('/' + action)).find(p => p.id === target && p.sessionID === id);
    if (!pending) throw new Error('이미 처리된 요청입니다.');
    const base = '/' + action + '/' + target;
    if (action === 'permission') return request(base + '/reply', { reply: args.allow === true ? 'once' : 'reject' });
    if (!args.answers) return request(base + '/reject', {});
    if (!Array.isArray(args.answers) || args.answers.length !== pending.questions.length ||
        !args.answers.every(a => Array.isArray(a) && a.length && a.every(v => typeof v === 'string' && v.trim()))) {
      throw new Error('답변을 확인하세요.');
    }
    return request(base + '/reply', { answers: args.answers });
  }
  throw new Error('지원하지 않는 요청입니다.');
}

module.exports = { startEngine, dispatch, DEFAULT_MODEL, GPT_MODELS, VERSION };
