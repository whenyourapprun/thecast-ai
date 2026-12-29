'use strict';

const $ = id => document.getElementById(id);
const md = window.markdownit({ html: false, breaks: true });
md.disable('image');
const drafts = new Map();
const input = $('text');
const sessionKey = 'thecast.opencode.session';
let current = localStorage.getItem(sessionKey) || '';
let busy = false;
let submitting = false;
let lastQueue = '';
let queued = 0;
let submissionToken;
const placeholder = input.placeholder;
let sessions = [];
let attachment = null;
let pendingFile = null;
let generation = 0;
let lastRequests = '';
let historyCache = { messages: [] };
let startedAt = 0;
const modelSelect = $('modelSelect');
const reasoningSelect = $('reasoningSelect');
const reasoningKey = 'thecast.opencode.reasoning';
let reasoning = { models: {} };
let reasoningMenu = '';
const preference = 'thecast.opencode.model';
const defaultModel = 'openai/gpt-6-luna';
let models = [];
let pdfModels = [];
let modelChoice = '';
let modelMenu = '';
let poll;
let refreshPending = false;
let refreshing = false;
let keyUsage = [];
let execution = null;
let activePlan = null;

function el(tag, text, cls) {
  const n = document.createElement(tag);
  if (text != null) n.textContent = text;
  if (cls) n.className = cls;
  return n;
}

function button(label, action) {
  const b = el('button', label);
  b.type = 'button';
  b.onclick = action;
  return b;
}

function error(message = '') {
  $('error').textContent = message;
  $('error').hidden = !message;
}

// Only real interaction renews the idle window. Polling and SSE never do.
let lastTouch = 0, pendingTouch;
async function checkSession(touch = false) {
  if (touch) lastTouch = Date.now();
  try {
    const response = await fetch(touch ? 'activity' : 'ready', {
      method: touch ? 'POST' : 'GET', headers: { 'X-Thecast': '1' },
      cache: 'no-store', signal: AbortSignal.timeout(10000)
    });
    if (response.status === 401) location.replace('/opencode/');
  } catch { /* A network interruption is not a logout. */ }
}
function recordActivity(event) {
  if (!event.isTrusted || document.hidden) return;
  clearTimeout(pendingTouch);
  if (Date.now() - lastTouch >= 60000) checkSession(true);
  else pendingTouch = setTimeout(() => checkSession(true), 1500);
}
for (const name of ['pointerdown', 'keydown', 'wheel', 'focus']) {
  window.addEventListener(name, recordActivity, { passive: true });
}
document.addEventListener('visibilitychange', recordActivity);
setInterval(() => { if (!document.hidden) checkSession(); }, 60000);

async function api(action, args = {}) {
  const response = await fetch('api', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Thecast': '1' },
    body: JSON.stringify({ action, args }), signal: AbortSignal.timeout(30000), redirect: 'error'
  });
  if (response.status === 401) {
    checkSession();
    throw new Error('로그인 상태를 확인하고 있습니다.');
  }
  if (response.status === 403) throw new Error('이 작업 공간에 접근할 권한이 없습니다.');
  if (!response.headers.get('content-type')?.includes('application/json')) throw new Error('서버 연결을 확인하세요.');
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || '요청에 실패했습니다.');
  return data.result;
}

function fold(value) {
  document.body.classList.toggle('fold', value);
  localStorage.setItem('thecast.opencode.fold', String(value));
}

fold(localStorage.getItem('thecast.opencode.fold') === 'true' || innerWidth <= 560);
$('toggle').onclick = () => fold(!document.body.classList.contains('fold'));
$('expand').onclick = () => fold(false);
$('connection').onclick = () => window.thecast?.showPicker();
$('new').onclick = () => select('');
$('title').onclick = () => renameSession();
$('title').onkeydown = e => {
  if (!current) return;
  if (e.key !== 'Enter' && e.key !== ' ') return;
  e.preventDefault();
  renameSession();
};
$('timeline').onclick = e => {
  const link = e.target.closest('a');
  if (!link) return;
  e.preventDefault();
  if (/^https?:\/\//i.test(link.getAttribute('href'))) window.open(link.href, '_blank', 'noopener,noreferrer');
};

function age(ts) {
  const minutes = Math.max(0, Math.floor((Date.now() - ts) / 60000));
  if (minutes < 60) return minutes ? minutes + 'min' : 'now';
  return minutes < 1440 ? Math.floor(minutes / 60) + 'h' : Math.floor(minutes / 1440) + 'd';
}

const viewedKey = 'thecast.sidebar.viewed';
const knownKey = 'thecast.sidebar.known';
const PHASES = { doing: '진행', wait: '대기', done: '완료' };
// A session is a "new request" when it was created after the last visit to this device.
const lastVisit = Number(localStorage.getItem(viewedKey) || 0);

function sessionPhase(s) {
  const st = sidebarStatus[s.id];
  if (st && st.type !== 'idle') return 'doing';
  return Date.now() - (s.time?.updated || 0) < 3600000 ? 'wait' : 'done';
}

window.addEventListener('pagehide', () => localStorage.setItem(viewedKey, String(Date.now())));

const hiddenKey = 'thecast.hiddenSessions';
function hiddenSessions() {
  try { return new Set(JSON.parse(localStorage.getItem(hiddenKey) || '[]')); }
  catch { return new Set(); }
}

const pinnedKey = 'thecast.opencode.pinnedSessions';
let sidebarStatus = {};
function pinnedSessions() {
  try {
    const ids = JSON.parse(localStorage.getItem(pinnedKey) || '[]');
    return Array.isArray(ids) ? ids.filter(id => typeof id === 'string') : [];
  } catch { return []; }
}

function togglePin(id) {
  const pinned = pinnedSessions();
  const wasPinned = pinned.includes(id);
  const next = pinned.filter(value => value !== id);
  if (!wasPinned) next.unshift(id);
  localStorage.setItem(pinnedKey, JSON.stringify(next));
  sidebar();
  if (!wasPinned) $('sessions').scrollTop = 0;
}

function sidebar(status = sidebarStatus) {
  sidebarStatus = status;
  const hidden = hiddenSessions();
  const pinned = new Map(pinnedSessions().map((id, index) => [id, index]));
  const rank = id => pinned.get(id) ?? pinned.size;
  const focus = document.activeElement?.closest('#sessions .session-entry')?.dataset.rowKey;
  const focusPin = document.activeElement?.classList.contains('pin-session');
  const ORDER = ['doing', 'wait', 'done'];
  const rows = [];
  for (const phase of ORDER) {
    const group = sessions.filter(s => !hidden.has(s.id) && sessionPhase(s) === phase)
      .sort((a, b) => rank(a.id) - rank(b.id));
    if (!group.length) continue;
    if (phase !== ORDER[0] || rows.length)     rows.push(el('div'));
    rows.push(el('div', null, 'phase-heading'));
    rows.at(-1).textContent = PHASES[phase];
    for (const s of group) {
      const entry = el('div', null, 'session-entry');
      entry.setAttribute('role', 'treeitem');
      entry.setAttribute('aria-selected', String(s.id === current));
      entry.dataset.rowKey = 'session:' + s.id;
      entry.dataset.slot = 'sidebar.session.row';
      const row = button('', () => select(s.id));
      row.className = 'row';
      row.title = s.title;
      const active = status[s.id] && status[s.id].type !== 'idle';
      row.append(el('i', null, active ? 'busy' : ''), el('span', s.title), el('small', age(s.time.updated)));
      if (lastVisit && (s.time.created || 0) > lastVisit) row.append(el('em', '새', 'new-badge'));
      const pin = button('', () => togglePin(s.id));
      pin.className = 'pin-session';
      pin.title = pinned.has(s.id) ? '고정 해제' : '목록 맨 위에 고정';
      pin.setAttribute('aria-label', '세션 고정: ' + s.title);
      pin.setAttribute('aria-pressed', String(pinned.has(s.id)));
      pin.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 17v5m-5-5h10v-2l-2-3V7l1-2V3H8v2l1 2v5l-2 3z"/></svg>';
      entry.append(row, pin);
      rows.push(entry);
    }
  }
  $('sessions').replaceChildren(...rows);
  if (focus) rows.find(row => row.dataset.rowKey === focus)?.querySelector(focusPin ? '.pin-session' : '.row')?.focus({ preventScroll: true });
  $('title').textContent = sessions.find(s => s.id === current)?.title || 'New Session';
}
window.addEventListener('storage', event => { if (event.key === pinnedKey) sidebar(); });

function modelName(value) {
  const name = value.slice(value.indexOf('/') + 1);
  if (value.startsWith('ollama/')) return name;
  if (name === 'chat-latest') return 'Chat Latest';
  return name.replace(/^gpt-/, 'GPT-')
    .replace(/-(mini|nano|codex|astra|luna|sol|terra|pro)\b/g, (_, suffix) => ' ' +
      (['mini','nano'].includes(suffix) ? suffix : suffix[0].toUpperCase() + suffix.slice(1)))
    .replace(/-(\d{4}-\d{2}-\d{2})$/, ' ($1)');
}

function providerName(value) {
  if (value.startsWith('ollama/')) return 'Ollama';
  return value.startsWith('openai-thecast/') ? 'THECAST' : 'OpenAI';
}

function modelLabel(value) {
  return providerName(value) + ' · ' + modelName(value);
}

const usageKey = 'thecast.opencode.usage.v1';
const paid = ['openai', 'openai-thecast'];
const usd = new Intl.NumberFormat('en-US', {style:'currency', currency:'USD'});
const baselines = Array.from(document.querySelectorAll('meta[name="balance-baseline"]'), node => node.dataset);
let lastBalances = '';
window.thecast?.onBalanceEdit?.(provider => {
  if (paid.includes(provider) && $('usage-' + provider)) enterBalance(provider);
});
window.addEventListener('storage', event => {
  if (event.key === usageKey) schedule();
});

// Count only increases since the last observation, so switching providers
// never moves a session's earlier charges to the new account.
function updateUsage(rows, edit) {
  const saved = localStorage.getItem(usageKey);
  const usage = saved ? JSON.parse(saved) : { seen:{}, totals:{openai:0, 'openai-thecast':0}, balances:{} };
  for (const {id, model, cost} of rows) {
    const provider = model?.split('/')[0];
    const previous = usage.seen[id] || 0;
    if (!provider || !Number.isFinite(cost) || cost <= previous) continue;
    if (paid.includes(provider)) usage.totals[provider] += cost - previous;
    usage.seen[id] = cost;
  }
  // Import an owner-supplied balance once per device, including spend since the snapshot.
  usage.imported ??= {};
  for (const {provider, account, usd, time, costs} of baselines) {
    if (!paid.includes(provider) || usage.imported[provider] >= Number(time) ||
        !models.some(model => model.startsWith(provider + '/'))) continue;
    usage.imported[provider] = Number(time);
    if (usage.balances[provider]?.time >= Number(time)) continue;
    const prior = JSON.parse(costs);
    let delta = 0;
    for (const row of rows) {
      if (!row.model?.startsWith(provider + '/') || !Number.isFinite(row.cost)) continue;
      const created = row.time?.created;
      const before = prior[created] ?? (created >= Number(time) ? 0 : row.cost);
      delta += Math.max(0, row.cost - before);
    }
    usage.balances[provider] = {amount:Number(usd), start:usage.totals[provider] - delta, time:Number(time), account};
  }
  if (edit) {
    const {provider, amount} = edit;
    if (amount === null) delete usage.balances[provider];
    else usage.balances[provider] = {amount, start:usage.totals[provider], time:Date.now()};
  }
  const next = JSON.stringify(usage);
  if (next !== saved) localStorage.setItem(usageKey, next);
  const balances = {}, headerChips = [];
  for (const provider of paid) {
    const label = $('usage-' + provider);
    if (!label) continue;
    const base = usage.balances[provider], spent = usage.totals[provider];
    const remaining = base ? usd.format(Math.max(0, base.amount - (spent - base.start))) : '미입력';
    label.textContent = base ? (base.account ? base.account + ' · ' : '') + '예상 잔액 ' + remaining +
      ' · 입력 후 사용 ' + usd.format(spent - base.start) : '잔액 미확인 · 세션 사용 추정 ' + usd.format(spent);
    label.title = base ? new Date(base.time).toLocaleString('ko-KR') + ' 기준 ' + usd.format(base.amount) : '';
    const automatic = models.some(value => value.startsWith('openai/')) && models.some(value => value.startsWith('openai-thecast/'));
    if (automatic) {
      label.textContent = '자동 전환 사용 중 · 계정별 잔액은 OpenAI에서 확인';
      label.title = '';
    }
    balances[provider] = automatic ? null : base ? Math.max(0, base.amount - (spent - base.start)) : null;
    headerChips.push(el('span', providerName(provider + '/') + ' ' + remaining + ' 추정', 'balanceChip'));
  }
  /* balance display removed by owner request; ledger stays internal */
  const snapshot = JSON.stringify(balances);
  if (lastBalances !== snapshot) {
    window.thecast?.showBalances?.(balances);
    lastBalances = snapshot;
  }
}

function enterBalance(provider) {
  const dialog = $('balanceDialog');
  if (dialog.open) return;
  $('balanceName').textContent = providerName(provider + '/') + ' 기준 잔액';
  $('balanceInput').value = '';
  dialog.returnValue = '';
  dialog.dataset.provider = provider;
  dialog.showModal();
}
$('balanceDialog').onclose = async function () {
  if (this.returnValue !== 'save') return;
  const provider = this.dataset.provider, amount = $('balanceInput').value.trim();
  try {
    const list = await api('list');
    updateUsage(list.sessions, {provider, amount:amount ? Number(amount) : null});
    error();
  } catch (err) { error(err.message); }
};

function isVisibleModel(value) {
  if (value.startsWith('ollama/')) return true;
  if (/^(?:openai|openai-thecast)\/gpt-(?:5\.4-mini|5\.6-luna|6-luna)$/.test(value)) return true;
  const version = /^(?:openai|openai-thecast)\/gpt-(\d+)(?:\.(\d+))?(?:-|$)/.exec(value);
  const major = Number(version?.[1]);
  return major > 6 || (major === 6 && Number(version[2] || 0) >= 2);
}

function modelOptions() {
  const options = [], cards = [];
  const groups = { openai:'기본 API · 유료', 'openai-thecast':'THECAST API · 유료', ollama:'Ollama · 무료 (로컬)' };
  for (const [provider, name] of Object.entries(groups)) {
    const prefix = provider + '/';
    const entries = models.filter(value => value.startsWith(prefix));
    if (!entries.length) continue;
    const group = el('optgroup');
    group.label = name;
    const card = el('div');
    card.append(el('strong', group.label));
    const items = el('div', null, 'modelItems');
    for (const value of entries) {
      group.append(new Option(modelLabel(value), value));
      const item = button(modelName(value), () => chooseModel(value));
      item.value = value;
      item.setAttribute('aria-label', modelLabel(value));
      items.append(item);
    }
    card.append(items);
    cards.push(card);
    options.push(group);
  }
  $('startModels').replaceChildren(...cards);
  return options;
}

function updateModel(list) {
  const active = sessions.find(s => s.id === current);
  models = (list.models || []).filter(isVisibleModel);
  if (list.reasoning) reasoning = list.reasoning;
  // Never silently default to a different paid model when Luna is unavailable.
  const hasPaidModel = models.some(value => /^(?:openai|openai-thecast)\//.test(value));
  const fallback = models.includes(defaultModel) ? defaultModel : hasPaidModel ? '' : models[0] || '';
  if (current && !submitting) {
    modelChoice = localStorage.getItem(preference + '.' + current) || active?.model || fallback;
  } else if (!modelChoice) {
    // New conversations begin with the configured default, not a prior chat's choice.
    modelChoice = fallback;
  }
  // A missing local model must never silently switch a conversation to a paid API.
  const available = models.includes(modelChoice);
  const menu = JSON.stringify([models, available ? '' : modelChoice]);
  if (modelMenu !== menu) {
    const options = modelOptions();
    if (!available) {
      const missing = new Option(models.length ? '모델을 선택해 주세요' : '사용 가능한 모델 없음', modelChoice);
      missing.disabled = true;
      options.unshift(missing);
    }
    modelSelect.replaceChildren(...options);
    modelMenu = menu;
  }
  modelSelect.value = modelChoice;
  const levels = available ? reasoning.models[modelChoice] || [] : [];
  const defaultLevel = levels.includes(reasoning.default) ? reasoning.default : '';
  const reasoningOptions = [defaultLevel, ...levels].join(',');
  if (reasoningMenu !== reasoningOptions) {
    const labels = { auto:'Auto', low:'Low', medium:'Medium', high:'High' };
    const options = levels.map(level => new Option(labels[level], level));
    if (!defaultLevel) options.unshift(new Option(levels.length ? 'Default' : 'Reasoning', ''));
    reasoningSelect.replaceChildren(...options);
    reasoningMenu = reasoningOptions;
  }
  const savedLevel = localStorage.getItem(reasoningKey);
  reasoningSelect.value = levels.includes(savedLevel) ? savedLevel : defaultLevel;
  reasoningSelect.title = levels.includes('auto') ? 'Auto는 다음 메시지의 내용에 따라 추론 강도를 선택합니다.' :
    levels.length ? '다음 메시지의 추론 강도' : '선택한 모델에서 추론 강도를 조절할 수 없습니다.';
  $('billingHelp').hidden = true;
  updateUsage(sessions);
  for (const item of $('startModels').querySelectorAll('div > button[value]')) {
    item.setAttribute('aria-pressed', String(item.value === modelChoice));
  }
  const local = modelChoice.startsWith('ollama/');
  $('modelPicker').classList.toggle('local', local);
  $('modelPicker').title = local ? '무료 · LLM 서버에서 Ollama로 실행' : providerName(modelChoice) + ' 유료 API로 실행';
  $('model').textContent = available ? 'OpenCode  ·  ' + modelLabel(modelChoice) : '사용 가능한 모델을 선택해 주세요.';
  $('model').title = list.workspace;
  const notice = $('modelNotice');
  const changedProvider = active?.model && active.model.split('/')[0] !== modelChoice.split('/')[0];
  notice.hidden = available && (local || !changedProvider);
  notice.textContent = !available ? '선택한 모델을 사용할 수 없습니다. 위에서 다른 모델을 선택하세요.' :
    '다음 메시지는 ' + providerName(modelChoice) + ' API로 전송됩니다. 이전 대화 내용도 함께 전달될 수 있습니다.';
  controls();
}

function chooseModel(value) {
  if (busy || queued || submitting || !models.includes(value)) return;
  submissionToken = undefined;
  modelChoice = value;
  localStorage.setItem(preference, modelChoice);
  if (current) localStorage.setItem(preference + '.' + current, modelChoice);
  error();
  updateModel({models, workspace:$('model').title});
  updateExecutionStatus();
  input.focus();
}
modelSelect.onchange = () => chooseModel(modelSelect.value);
reasoningSelect.onchange = () => {
  submissionToken = undefined;
  if (reasoningSelect.value) localStorage.setItem(reasoningKey, reasoningSelect.value);
  else localStorage.removeItem(reasoningKey);
  input.focus();
};

function select(id) {
  if (submitting) return;
  drafts.set(current, { text: input.value, attachment });
  pendingFile = null;
  generation++;
  current = id;
  modelChoice = '';
  $('modelNotice').hidden = true;
  localStorage.setItem(sessionKey, id);
  input.value = drafts.get(id)?.text || '';
  attachment = drafts.get(id)?.attachment || null;
  busy = false;
  showQueue();
  submissionToken = undefined;
  lastRequests = '';
  historyCache = { messages: [] };
  $('requests').replaceChildren();
  $('timeline').replaceChildren();
  $('markers').replaceChildren();
  $('cost').textContent = '';
  $('todo').hidden = true;
  $('empty').hidden = Boolean(id);
  $('progress').textContent = '';
  $('options').hidden = true;
  error();
  controls();
  if (innerWidth <= 560) fold(true);
  input.focus();
  schedule();
}

const sessionMenu = $('sessionMenu');
// Handle the row before older desktop shells show their delete-only document menu.
window.addEventListener('contextmenu', event => {
  const row = event.target.closest('#sessions .session-entry');
  if (!row) return;
  event.preventDefault();
  event.stopPropagation();
  sessionMenu.dataset.id = row.dataset.rowKey.slice('session:'.length);
  sessionMenu.showPopover();
  sessionMenu.style.left = Math.max(0, Math.min(event.clientX, innerWidth - sessionMenu.offsetWidth - 8)) + 'px';
  sessionMenu.style.top = Math.max(0, Math.min(event.clientY, innerHeight - sessionMenu.offsetHeight - 8)) + 'px';
  $('renameRow').focus();
}, true);
$('renameRow').onclick = () => {
  sessionMenu.hidePopover();
  renameSession(sessionMenu.dataset.id);
};
$('hideRow').onclick = () => {
  sessionMenu.hidePopover();
  const hidden = hiddenSessions();
  hidden.add(sessionMenu.dataset.id);
  localStorage.setItem(hiddenKey, JSON.stringify([...hidden]));
  schedule();
};

const renameDialog = $('renameDialog');
function renameSession(id = current) {
  const session = sessions.find(s => s.id === id);
  if (!session || renameDialog.open) return;
  renameDialog.dataset.id = id;
  $('sessionName').value = session.title;
  renameDialog.showModal();
  $('sessionName').select();
}
$('cancelRename').onclick = () => renameDialog.close();
$('renameForm').onsubmit = async event => {
  event.preventDefault();
  const id = renameDialog.dataset.id;
  const next = $('sessionName').value.trim();
  renameDialog.close();
  if (!next || next === sessions.find(s => s.id === id)?.title) return;
  try {
    await api('rename', { id, title: next });
    schedule();
  } catch (err) {
    error(err.message);
  }
};

function traceOf(parts) {
  const trace = el('details', null, 'trace');
  trace.dataset.key = parts[0].id;
  const tools = parts.filter(p => p.type === 'tool');
  const names = { read: '파일 읽기', grep: '검색', glob: '파일 찾기', bash: '셸', edit: '파일 수정', write: '파일 작성', todowrite: '할 일', question: '질문' };
  const title = tools.length ? [...new Set(tools.map(p => names[p.tool] || p.tool))].join(' · ') : '작업 과정';
  const list = el('div');
  trace.append(el('summary', title), list);
  for (const part of parts) {
    if (part.type === 'reasoning') { list.append(el('p', part.text)); continue; }
    const { input, status, title, output, error } = part.state;
    const item = el('details');
    item.dataset.key = part.id;
    const label = part.tool === 'todowrite' && input?.todos ? input.todos.length + '개 항목' : title || input?.description || input?.filePath || input?.pattern || input?.command || status;
    item.append(el('summary', (names[part.tool] || part.tool) + '  ·  ' + label));
    item.append(el('pre', [JSON.stringify(input, null, 2), error || output].filter(Boolean).join('\n\n')));
    list.append(item);
  }
  return trace;
}

function renderAnswer(text) {
  const answer = el('div', null, 'answer');
  answer.innerHTML = md.render(text);
  for (const code of answer.querySelectorAll('pre > code')) {
    const pre = code.parentElement;
    const block = el('div', null, 'code-block');
    let reset;
    const copy = button('', async () => {
      clearTimeout(reset);
      try {
        // Markdown adds one final newline; leave it out so pasting a command doesn't run it.
        await navigator.clipboard.writeText(code.textContent.replace(/\n$/, ''));
        copy.dataset.copied = 'true';
        label('복사 완료');
      } catch {
        delete copy.dataset.copied;
        label('복사 실패 · 다시 시도');
      }
      reset = setTimeout(() => {
        delete copy.dataset.copied;
        label('코드 복사');
      }, 1600);
    });
    function label(text) {
      copy.title = text;
      copy.setAttribute('aria-label', text);
    }
    copy.className = 'code-copy';
    copy.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/><path d="m5 12 4 4L19 6"/></svg>';
    label('코드 복사');
    pre.replaceWith(block);
    block.append(pre, copy);
  }
  return answer;
}

function timeline(messages) {
  const view = $('scroll');
  const follow = view.scrollHeight - view.scrollTop - view.clientHeight < 70 || !$('timeline').childElementCount;
  const open = new Set([...$('timeline').querySelectorAll('details[open]')].map(n => n.dataset.key));
  const nodes = [], markers = [];
  let group = [];
  const flush = () => {
    if (group.length) nodes.push(traceOf(group));
    group = [];
  };
  for (const { info, parts } of messages) {
    if (info.role === 'user') {
      flush();
      const text = parts.filter(p => p.type === 'text' && !p.synthetic).map(p => p.text).join('\n');
      const bubble = el('div', text, 'user');
      for (const p of parts) {
        if (p.type !== 'file') continue;
        if (p.mime === 'application/pdf') {
          bubble.append(el('span', 'PDF · ' + (p.filename || '문서.pdf'), 'pdf-attachment'));
          continue;
        }
        if (!/^data:image\/(png|jpeg|webp);base64,/.test(p.url)) continue;
        const img = el('img');
        img.src = p.url;
        img.alt = '첨부 이미지';
        bubble.append(img);
      }
      nodes.push(bubble);
      const mark = button('', () => bubble.scrollIntoView({ behavior: 'smooth' }));
      mark.title = text.slice(0, 100);
      mark.setAttribute('aria-label', mark.title || '첨부 파일');
      markers.push(mark);
      continue;
    }
    for (const part of parts) {
      if (part.type === 'tool' || (part.type === 'reasoning' && part.text)) group.push(part);
      if (part.type !== 'text' || !part.text) continue;
      flush();
      nodes.push(renderAnswer(part.text));
    }
    if (info.error) {
      flush();
      nodes.push(el('div', info.error.name === 'MessageAbortedError' ? '작업을 중지했습니다.' :
        '응답 오류 · ' + info.error.name + ' — 서버 설정과 모델 사용 권한을 확인하세요.', 'failure'));
    }
  }
  flush();
  $('timeline').replaceChildren(...nodes);
  $('markers').replaceChildren(...markers.slice(-24));
  $('timeline').querySelectorAll('details').forEach(n => { n.open = open.has(n.dataset.key); });
  $('empty').hidden = !!messages.length || busy;
  if (follow) view.scrollTop = view.scrollHeight;
}

function requests(data) {
  const signature = JSON.stringify([data.permissions, data.questions]);
  if (lastRequests === signature) return;
  lastRequests = signature;
  const box = $('requests');
  box.replaceChildren();
  const id = current;
  async function reply(action, item, extra) {
    try {
      await api(action, { id, requestID: item.id, ...extra });
      schedule();
    } catch (err) { if (id === current) error(err.message); }
  }
  for (const p of data.permissions) {
    box.append(el('strong', p.permission + ' 실행 승인'), el('pre', p.patterns.join('\n')),
      button('거절', () => reply('permission', p, { allow: false })),
      button('한 번 허용', () => reply('permission', p, { allow: true })));
  }
  for (const item of data.questions) {
    const fields = item.questions.map((q, index) => {
      const group = el('div');
      group.append(el('strong', q.question));
      for (const opt of q.options) {
        const label = el('label');
        const field = el('input');
        field.type = q.multiple ? 'checkbox' : 'radio';
        field.name = item.id + index;
        field.value = opt.label;
        label.append(field, opt.label + ' · ' + opt.description);
        group.append(label);
      }
      if (q.custom !== false) {
        const custom = el('input');
        custom.type = 'text';
        custom.placeholder = '직접 입력';
        group.append(custom);
      }
      box.append(group);
      return group;
    });
    box.append(button('건너뛰기', () => reply('question', item, {})), button('답변', () => {
      const answers = fields.map(f => {
        const custom = f.querySelector('[type=text]')?.value.trim();
        return custom ? [custom] : [...f.querySelectorAll(':checked')].map(n => n.value);
      });
      reply('question', item, { answers });
    }));
  }
}

function showQueue(queue = { items: [] }) {
  const signature = JSON.stringify(queue);
  if (signature === lastQueue) return;
  lastQueue = signature;
  queued = queue.items.length;
  $('queue').hidden = !queued;
  $('queueCount').textContent = (queue.paused ? '일시정지' : '대기 중') + ' · ' + queued;
  $('queueReason').textContent = queue.paused || '순서대로 자동 실행';
  $('resume').hidden = !queue.paused;
  $('waiting').replaceChildren(...queue.items.map((item, index) => {
    const row = el('li');
    const preview = el('span', (item.filename ? '[PDF · ' + item.filename + '] ' : item.image ? '[이미지] ' : '') + item.text);
    preview.title = modelLabel(item.model) + ' · ' + item.text;
    row.append(el('small', index + 1), preview);
    if (queue.turn && !queue.paused && item.model === queue.activeModel) {
      const steer = button('현재 작업에 반영', () => queueAction('queueSteer', item.key, queue.turn, steer));
      steer.className = 'steer';
      steer.title = '이 메시지를 지금 전달합니다. 모델이 현재 작업의 다음 단계에서 읽습니다.';
      steer.setAttribute('aria-label', (index + 1) + '번째 대기 메시지를 ' + steer.textContent);
      row.append(steer);
    }
    const cancel = button('×', () => queueAction('queueRemove', item.key));
    cancel.className = 'remove';
    cancel.title = '대기열에서 삭제';
    cancel.setAttribute('aria-label', (index + 1) + '번째 대기 메시지 삭제');
    row.append(cancel);
    return row;
  }));
}

async function queueAction(action, key, turn, trigger) {
  const id = current;
  const active = generation;
  const label = trigger?.textContent;
  if (trigger) {
    trigger.disabled = true;
    trigger.textContent = '반영 중…';
  }
  try {
    const queue = await api(action, {id, key, turn});
    if (active !== generation) return;
    showQueue(queue);
    controls();
    error();
  } catch (err) { if (active === generation) error(err.message); }
  finally {
    if (trigger) {
      trigger.disabled = false;
      trigger.textContent = label;
    }
    schedule();
  }
}
$('resume').onclick = () => queueAction('queueResume');

function render(data) {
  showQueue(data.queue);
  const wasBusy = busy;
  busy = Boolean(data.status && data.status.type !== 'idle');
  if (wasBusy && !busy && window.__setLane) window.__setLane('result');
  updateExecutionStatus();
  startedAt = data.queue?.startedAt || data.messages.findLast(m => m.info.role === 'user')?.info.time.created || Date.now();
  $('progress').textContent = busy ? '작업 중…' : '';
  $('cost').textContent = data.messages.length && Number.isFinite(data.cost) ? '$' + data.cost.toFixed(2) : '';
  $('cost').title = '이 세션의 OpenCode 누적 추정 비용';
  $('todo').hidden = !data.todos.length;
  const counts = ['in_progress', 'pending', 'completed'].map(status => {
    const n = data.todos.filter(t => t.status === status).length;
    return n ? n + ' ' + status.replace('_', ' ') : '';
  });
  $('todo').querySelector('summary').replaceChildren(el('strong', '☷  To-dos'), counts.filter(Boolean).join('  ·  '));
  $('todo').querySelector('div').replaceChildren(...data.todos.map(t =>
    el('div', ({ completed: '✓', in_progress: '◉', cancelled: '−' }[t.status] || '○') + '  ' + t.content)));
  requests(data);
  controls();
  timeline(data.messages);
}

// Actual execution comes from the selected model and the key proxy's last
// recorded attempt. A stale router plan never decides the visible lane.
function laneLabel(lane) {
  return {local:'로컬', gpu:'GPU큐', paid1:'유료1', paid2:'유료2'}[lane] || lane || '확인 중';
}
function formatExecutionTime(value) {
  if (!value) return '없음';
  const date = new Date(value), today = new Date();
  const time = date.toLocaleTimeString('ko-KR', {hour:'2-digit', minute:'2-digit', second:'2-digit', hour12:false});
  return date.toDateString() === today.toDateString() ? time :
    (date.getMonth() + 1) + '/' + date.getDate() + ' ' + time.slice(0, 5);
}
function actualLane() {
  if (busy || submitting) {
    if (modelChoice.startsWith('ollama/')) return 'local';
    if (/^(?:openai|openai-thecast)\//.test(modelChoice)) return execution?.lane || 'judge';
  }
  return window.__laneState;
}
function updateExecutionStatus() {
  const lane = actualLane();
  document.querySelectorAll('#statusBar .rg-node[data-lane]').forEach(node =>
    node.classList.toggle('active', node.dataset.lane === lane));
  const counts = $('taskCounts');
  const detail = execution ? laneLabel(execution.lane) + (execution.model ? ' · ' + execution.model : '') +
    ' · ' + formatExecutionTime(execution.lastAttemptAt) : '';
  if (activePlan) counts.textContent = '단위 ' + activePlan.done + '/' + activePlan.total + (detail ? ' · 실제 ' + detail : '');
  else if (execution) counts.textContent = ((busy || submitting) ? '실행 ' : '최근 ') + detail;
  else counts.textContent = (busy || submitting) ? '실행 경로 확인 중' : '실행 기록 없음';
  counts.title = execution ? '마지막 실제 API 시도 · 상태 ' + (execution.lastStatus ?? '네트워크 오류') : '키별 실행 기록이 아직 없습니다.';
}
function updateKeyUsage(list) {
  keyUsage = Array.isArray(list.keyUsage?.accounts) ? list.keyUsage.accounts : [];
  execution = list.execution || null;
  for (const item of keyUsage) {
    const node = document.querySelector('#statusBar .rg-node[data-lane="' + item.id + '"]');
    if (!node) continue;
    node.textContent = laneLabel(item.id) + ' ' + (item.successes || 0);
    node.title = laneLabel(item.id) + ' 실제 기록 · 시도 ' + (item.attempts || 0) +
      ' · 성공 ' + (item.successes || 0) + ' · 실패 ' + (item.failures || 0) +
      ' · 한도 실패 ' + (item.quotaFailures || 0) +
      ' · 마지막 성공 ' + formatExecutionTime(item.lastSuccessAt) +
      ' · 마지막 실패 ' + formatExecutionTime(item.lastFailureAt) +
      (item.lastModel ? ' · 모델 ' + item.lastModel : '') +
      (item.cooldownUntil > Date.now() ? ' · 재시도 ' + formatExecutionTime(item.cooldownUntil) : '');
  }
  updateExecutionStatus();
}

// Read-only host display: local model availability plus GPU/VRAM from /opencode/host-metrics.
const localModels = () => models.filter(value => value.startsWith('ollama/'));
async function updateHost() {
  const chip = text => {
    const item = el('span', text);
    item.title = '로컬 호스트 상태 · 읽기 전용';
    return item;
  };
  let text = '로컬 모델 ' + (localModels().length || '없음') + ' · GPU –';
  try {
    const response = await fetch('host-metrics', { cache: 'no-store', headers: { 'X-Thecast': '1' } });
    if (response.ok) {
      const m = await response.json();
      const vram = m.vram != null
        ? ' · VRAM ' + Math.round((m.vramUsedMiB || 0) / 1024) + '/' + Math.round((m.vramTotalMiB || 0) / 1024) + 'GiB (' + m.vram + '%)'
        : '';
      text = '로컬 모델 ' + (localModels().length || '없음') +
        ' · GPU ' + (m.gpu != null ? m.gpu + '%' : '–') + vram;
      drawGpuGraph(m.gpu, m.vram);
      activePlan = m.plan || null;
    } else activePlan = null;
  } catch { activePlan = null; /* A metric outage must not disturb the conversation. */ }
  updateExecutionStatus();
  $('hostStatus').replaceChildren(chip(text));
}

// Read-only sparkline: GPU in purple, VRAM in cyan, newest sample at the right edge.
const gpuHistory = [], vramHistory = [], HISTORY = 60;
function drawGpuGraph(gpu, vram) {
  gpuHistory.push(gpu); vramHistory.push(vram);
  if (gpuHistory.length > HISTORY) gpuHistory.shift();
  if (vramHistory.length > HISTORY) vramHistory.shift();
  const canvas = $('gpuGraph'), ctx = canvas.getContext('2d');
  const w = canvas.width, h = canvas.height, step = w / (HISTORY - 1);
  ctx.clearRect(0, 0, w, h);
  for (const [values, color] of [[vramHistory, '#8be9fd'], [gpuHistory, '#bd93f9']]) {
    ctx.strokeStyle = color;
    ctx.beginPath();
    let open = false;
    values.forEach((value, i) => {
      if (value == null) { open = false; return; }
      const x = (HISTORY - values.length + i) * step, y = h - 1 - (value / 100) * (h - 2);
      open ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
      open = true;
    });
    ctx.stroke();
  }
}

function schedule(delay = 0) {
  if (refreshing) { refreshPending = true; return; }
  if (poll && delay) return;
  clearTimeout(poll);
  poll = setTimeout(refresh, delay);
}

async function refresh() {
  poll = null;
  refreshing = true;
  const active = generation;
  try {
    const list = await api('list');
    if (active !== generation) return;
    sessions = list.sessions;
    pdfModels = Array.isArray(list.pdfModels) ? list.pdfModels : [];
    updateKeyUsage(list);
    updateModel(list);
    updateExecutionStatus();
    updateHost();
    if (current && !sessions.some(s => s.id === current)) { select(''); return; }
    sidebar(list.status);
    if (current) {
      const data = await api('read', { id: current, known: historyCache.known });
      if (active === generation) {
        data.messages = historyCache.messages.slice(0, data.offset).concat(data.messages);
        historyCache = { messages: data.messages, known: data.known };
        render(data);
      }
    } else $('empty').hidden = false;
  } catch (err) {
    if (active === generation) error(err.message);
  } finally {
    refreshing = false;
    if (refreshPending) { refreshPending = false; schedule(240); }
  }
}

function controls() {
  modelSelect.disabled = submitting || busy || !!queued || !modelChoice || !models.length;
  reasoningSelect.disabled = submitting || !models.includes(modelChoice) || !reasoning.models[modelChoice]?.length;
  const hasContent = !!input.value.trim() || !!attachment;
  const canSend = hasContent && !pendingFile && models.includes(modelChoice);
  $('enqueue').hidden = !busy || !hasContent;
  $('enqueue').disabled = submitting || !canSend;
  $('send').type = busy ? 'button' : 'submit';
  $('send').disabled = submitting || (!busy && !canSend);
  input.placeholder = busy ? 'Enter로 대기열에 추가 · Shift+Enter로 줄바꿈' : placeholder;
  $('send').classList.toggle('stop', busy);
  $('send').title = busy ? '현재 작업 중지 및 대기열 일시정지' : queued ? '대기열에 추가' : '보내기';
  $('send').setAttribute('aria-label', busy ? '중지' : $('send').title);
  input.readOnly = submitting;
  input.style.height = 'auto';
  input.style.height = Math.min(input.scrollHeight, innerHeight * .22) + 'px';
  $('attachment').hidden = !attachment;
  const image = attachment?.type === 'image' ? attachment.url : null;
  $('filename').textContent = attachment?.type === 'pdf' ? 'PDF · ' + attachment.name : attachment?.name || '';
  $('thumb').hidden = !image;
  if (!image) $('thumb').removeAttribute('src');
  else if ($('thumb').getAttribute('src') !== image) $('thumb').src = image;
}

$('send').onclick = async e => {
  if (!busy) return;
  e.preventDefault();
  if (submitting || !current) return;
  submitting = true;
  controls();
  error();
  try { await api('abort', { id:current }); }
  catch (err) { error(err.message); }
  finally { submitting = false; controls(); schedule(); input.focus(); }
};

$('composer').onsubmit = async e => {
  e.preventDefault();
  const text = input.value.trim() || (attachment ? '첨부한 파일을 확인해 주세요.' : '');
  if (submitting || pendingFile || !text) return;
  if (text === '/new') { input.value = ''; select(''); return; }
  if (!models.includes(modelChoice)) return error('사용 가능한 모델을 선택해 주세요.');
  const model = modelChoice;
  if (attachment?.type === 'pdf' && !pdfModels.includes(model)) {
    return error(model.startsWith('ollama/') ? 'PDF 첨부를 지원하는 OpenAI 모델을 선택하세요.'
      : '이 서버에서 아직 PDF 첨부를 사용할 수 없습니다. 잠시 후 새로고침하세요.');
  }
  const variant = reasoningSelect.disabled ? undefined : reasoningSelect.value || undefined;
  const wasBusy = busy;
  submitting = true;
  controls();
  error();
  try {
    if (!current) {
      current = await api('create', { model, hasImage: attachment?.type === 'image', title: text.split('\n')[0].slice(0, 60) });
      localStorage.setItem(sessionKey, current);
      drafts.delete('');
      generation++;
    }
    submissionToken ??= crypto.randomUUID();
    const files = attachment?.type === 'pdf' ? { pdf: { name:attachment.name, data:attachment.data } }
      : attachment?.type === 'image' ? { image:attachment.url } : {};
    const queue = await api('prompt', { id:current, model, variant, text, ...files, token:submissionToken });
    localStorage.removeItem(preference + '.' + current);
    submissionToken = undefined;
    input.value = '';
    attachment = null;
    showQueue(queue);
    if (!queue?.paused) busy = true;
    if (!wasBusy) startedAt = Date.now();
    $('options').hidden = true;
  } catch (err) { error(err.message); }
  finally {
    submitting = false;
    controls();
    schedule();
    input.focus();
  }
};

input.onkeydown = e => {
  if (e.key === 'Escape') $('options').hidden = true;
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
    e.preventDefault();
    if (!e.repeat && (input.value.trim() || attachment)) $('composer').requestSubmit();
  }
};

let suggest;
input.oninput = () => {
  submissionToken = undefined;
  controls();
  clearTimeout(suggest);
  const menu = $('options');
  menu.hidden = true;
  const original = input.value;
  if (original === '/') {
    menu.replaceChildren(button('/new  ·  새 세션', () => { input.value = ''; select(''); }));
    menu.hidden = false;
  }
  const match = original.match(/(?:^|\s)@([^\s@]{0,100})$/);
  if (!match) return;
  suggest = setTimeout(async () => {
    try {
      const files = await api('files', { query: match[1] });
      if (original !== input.value) return;
      menu.replaceChildren(...files.map(file => button(file, () => {
        submissionToken = undefined;
        input.value = original.slice(0, -1 - match[1].length) + file + ' ';
        menu.hidden = true;
        input.focus();
        controls();
      })));
      menu.hidden = !files.length;
    } catch (err) { error(err.message); }
  }, 250);
};

$('plus').onclick = () => $('file').click();
$('attachment').onclick = () => { if (!submitting) { submissionToken = undefined; pendingFile = null; attachment = null; controls(); input.focus(); } };
$('file').onchange = () => {
  attachFiles($('file').files);
  $('file').value = '';
};
document.addEventListener('paste', event => {
  if (document.querySelector('dialog[open]') || event.defaultPrevented || submitting) return;
  const data = event.clipboardData;
  const files = data?.files.length ? data.files : Array.from(data?.items || [])
    .filter(item => item.kind === 'file').map(item => item.getAsFile()).filter(Boolean);
  if (!files.length) {
    if (event.target === input && !data?.getData('text/plain')) {
      error('붙여넣을 파일을 찾지 못했습니다. +로 파일을 선택하거나 채팅창에 끌어다 놓으세요.');
    }
    return;
  }
  event.preventDefault();
  attachFiles(files);
});

$('thumb').onload = () => {
  if (attachment?.type === 'image') $('attachment').scrollIntoView({block:'nearest'});
};
document.addEventListener('dragover', event => {
  if (!event.dataTransfer.types.includes('Files')) return;
  event.preventDefault();
  $('composer').classList.add('dragging');
});
document.addEventListener('dragleave', event => {
  if (!event.relatedTarget) $('composer').classList.remove('dragging');
});
document.addEventListener('drop', event => {
  $('composer').classList.remove('dragging');
  if (!event.dataTransfer.types.includes('Files')) return;
  event.preventDefault();
  if (!document.querySelector('dialog[open]')) attachFiles(event.dataTransfer.files);
});

async function screenshotUrl(file) {
  if (file.size > 40000000) throw new Error('40MB 이하의 이미지를 선택하세요.');
  const bitmap = await createImageBitmap(file);
  try {
    if (file.size > 8000000) {
      const canvas = document.createElement('canvas');
      const scale = Math.min(1, 3200 / Math.max(bitmap.width, bitmap.height));
      canvas.width = Math.round(bitmap.width * scale);
      canvas.height = Math.round(bitmap.height * scale);
      canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      const url = canvas.toDataURL('image/webp', .9);
      if (!url.startsWith('data:image/webp;') || url.length > 10800000) throw new Error('캡처 영역을 줄여 다시 첨부하세요.');
      return url;
    }
  } finally { bitmap.close(); }
  return readDataUrl(file);
}

function readDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

async function attachFiles(files) {
  if (!files.length || submitting) return;
  if (files.length !== 1) return error('파일을 한 번에 하나씩 첨부하세요.');
  const file = files[0];
  const job = pendingFile = {};
  error();
  controls();
  input.focus();
  try {
    if (/^image\/(png|jpeg|webp)$/.test(file.type)) {
      const url = await screenshotUrl(file);
      if (job !== pendingFile) return;
      attachment = {type:'image', url, name:file.name || '화면 캡처'};
    } else if (file.type === 'application/pdf' || /\.pdf$/i.test(file.name)) {
      if (file.size > 8000000) return error('8MB 이하의 PDF를 선택하세요.');
      if (await file.slice(0, 5).text() !== '%PDF-') return error('올바른 PDF 파일을 선택하세요.');
      if (job !== pendingFile) return;
      const url = await readDataUrl(file);
      if (job !== pendingFile) return;
      const name = file.name.replace(/[\x00-\x1f\x7f/\\]/g, '_').slice(0, 255) || '문서.pdf';
      attachment = {type:'pdf', data:url.slice(url.indexOf(',') + 1), name};
      controls();
      $('attachment').scrollIntoView({block:'nearest'});
    } else {
      if (!/\.(md|txt|csv|json|js|py|log)$/i.test(file.name)) return error('PDF, PNG, JPEG, WebP 이미지 또는 텍스트 파일을 선택하세요.');
      if (file.size > 150000) return error('150KB 이하 텍스트 파일을 선택하세요.');
      const text = await file.text();
      if (job !== pendingFile) return;
      input.value += '\n[' + file.name + ']\n' + text;
    }
    submissionToken = undefined;
  } catch (err) {
    if (job === pendingFile) error(err instanceof DOMException ? '첨부 파일을 읽을 수 없습니다.' : err.message);
  } finally {
    if (job === pendingFile) { pendingFile = null; controls(); }
  }
}

const events = new EventSource('events');
events.onmessage = () => schedule(240);
events.onopen = () => schedule();
setInterval(() => {
  if (busy) {
    const seconds = Math.floor((Date.now() - startedAt) / 1000);
    $('progress').textContent = '⚑  작업 중  ' + Math.floor(seconds / 60) + 'm ' + seconds % 60 + 's …';
  }
}, 1000);
setInterval(() => { if (busy || queued || events.readyState !== EventSource.OPEN) schedule(); }, 10000);
window.addEventListener('focus', () => schedule());
schedule();

window.__laneState=null;const __setLane=l=>{window.__laneState=l;updateExecutionStatus()};document.getElementById('text').addEventListener('input',e=>__setLane(e.target.value.length?'receive':null));document.getElementById('composer').addEventListener('submit',()=>{__setLane('judge');window.__judgeAt=Date.now()},true);
window.__setLane=__setLane;setInterval(updateHost,1500);


async function refreshMemories() {
  const items = await api('memoryList');
  const list = $('memoryItems');
  list.replaceChildren();
  if (!items.length) { list.textContent = '저장된 기억이 없습니다.'; return; }
  for (const item of items) {
    const row = document.createElement('p');
    const text = document.createElement('span');
    text.textContent = (item.kind === 'preference' ? '선호: ' : '결정: ') + item.text + ' ';
    row.append(text, button('삭제', async () => {
      try { await api('memoryDelete', {memoryID:item.id}); await refreshMemories(); }
      catch { alert('기억을 삭제하지 못했습니다.'); }
    }));
    list.append(row);
  }
}
$('memoryOpen').addEventListener('click', async () => {
  try { await refreshMemories(); $('memoryDialog').showModal(); }
  catch { alert('기억을 불러오지 못했습니다.'); }
});
$('memoryClose').addEventListener('click', () => $('memoryDialog').close());
$('memoryClear').addEventListener('click', async () => {
  if (!confirm('저장된 기억을 모두 삭제할까요? 기존 대화 기록은 삭제되지 않습니다.')) return;
  try { await api('memoryClear'); await refreshMemories(); }
  catch { alert('기억을 삭제하지 못했습니다.'); }
});
