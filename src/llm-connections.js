'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const openCode = Object.freeze({ id: 'opencode', kind: 'remote', name: 'LLM(더캐스트)', url: 'https://llm.blacksmithio.com/opencode/' });

// A saved URL, connection name or last tab must never override the LLM endpoint.
function connectionStore(saved) {
  return {
    version: 3, seeded: true, autoConnect: saved?.autoConnect !== false,
    theme: saved?.theme === 'default' ? 'default' : 'dracula',
    lastUsedId: openCode.id, items: [openCode]
  };
}

const llmTab = Object.freeze({ id: 'dsh', kind: 'dsh', title: openCode.name, connId: openCode.id });
const tabState = Object.freeze({ tabs: Object.freeze([llmTab]), activeId: llmTab.id });

// Save the previous profile locally before replacing obsolete connections or
// tabs. URLs can contain credentials. Never overwrite an earlier backup.
function writeProfile(file, value, backup = false) {
  const body = JSON.stringify(value, null, 2);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (backup && fs.existsSync(file)) {
    const prior = fs.readFileSync(file);
    if (prior.toString() === body) return;
    const original = file + '.pre-2.0.1.bak';
    const dest = fs.existsSync(original) ? original + '.' + randomUUID() : original;
    fs.writeFileSync(dest, prior, { mode: 0o600, flag: 'wx' });
  }
  const temp = file + '.' + randomUUID() + '.tmp';
  fs.writeFileSync(temp, body, { mode: 0o600, flag: 'wx' });
  fs.renameSync(temp, file);
}

// An older SSO gateway can also return 200 (generic HTML) or 401. Only a
// response from our OpenCode route is evidence that this account can switch.
async function openCodeStatus(client) {
  try {
    const res = await client.fetch(openCode.url + 'ready', {
      redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(4500)
    });
    const marker = res.headers.get('x-thecast-opencode');
    await res.body?.cancel();
    if (res.status === 204 && marker === 'ready') return 'ready';
    if (res.status === 401 && marker === 'login') return 'login';
  } catch { /* unavailable or redirected to the old gateway */ }
  return 'unavailable';
}

module.exports = { openCode, connectionStore, tabState, writeProfile, openCodeStatus };
