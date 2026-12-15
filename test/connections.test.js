'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { connectionStore, openCode, tabState, writeProfile } = require('../src/llm-connections');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

test('new and upgraded profiles always select just the canonical OpenCode LLM', () => {
  const entries = [{ id: 'local', kind: 'local' }, { id: 'harness' }, { id: 'deepseek' },
    { id: 'custom' }, { id: 'opencode', url: 'https://example.invalid' }];
  for (const version of [1, 2, 3]) {
    for (const { id } of entries) {
      const migrated = connectionStore({ version, items: entries, lastUsedId: id, autoConnect: false, theme: 'default' });
      assert.deepEqual(migrated.items, [{ id: 'opencode', kind: 'remote', name: 'LLM(더캐스트)', url: 'https://llm.blacksmithio.com/opencode/' }]);
      assert.equal(migrated.lastUsedId, openCode.id);
      assert.equal(migrated.autoConnect, false);
      assert.equal(migrated.theme, 'default');
      assert.deepEqual(connectionStore(migrated), migrated);
    }
  }
  assert.deepEqual(connectionStore().items, [openCode]);
  assert.equal(connectionStore().autoConnect, true);
  assert.deepEqual(tabState.tabs.map(t => t.connId), ['opencode']);
});

test('migration keeps a private local backup without duplicating it on restart', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'llm-profile-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'connections.json');
  const previous = JSON.stringify({ version: 2, items: [{ id: 'harness' }] });
  fs.writeFileSync(file, previous);
  writeProfile(file, connectionStore(), true);
  writeProfile(file, connectionStore(), true);
  assert.equal(fs.readdirSync(dir).length, 2);
  const backup = file + '.pre-2.0.1.bak';
  assert.equal(fs.readFileSync(backup, 'utf8'), previous);
  if (process.platform !== 'win32') assert.equal(fs.statSync(backup).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(fs.readFileSync(file)).items, [openCode]);
});

test('upgrades require an authenticated OpenCode marker, not a generic SSO page', async () => {
  const { openCodeStatus } = require('../src/llm-connections');
  const probe = (status, marker) => openCodeStatus({
    fetch: async () => new Response(null, { status, headers: { 'X-Thecast-OpenCode': marker } })
  });
  assert.equal(await probe(200, ''), 'unavailable');
  assert.equal(await probe(401, ''), 'unavailable');
  assert.equal(await probe(403, 'ready'), 'unavailable');
  assert.equal(await probe(401, 'login'), 'login');
  assert.equal(await probe(204, 'ready'), 'ready');
  assert.equal(await openCodeStatus({ fetch: async () => { throw new Error(); } }), 'unavailable');
});
