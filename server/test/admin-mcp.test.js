'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const { attachAdminMcp } = require('../admin-mcp');
const path = require('node:path');

test('MCP launchers use fixed loopback profiles and discard inherited credentials', () => {
  const root = path.resolve('server/mcp');
  const config = { permission: { '*': 'ask' } };
  attachAdminMcp(config, root, { PATH: '/bin', DISPLAY: ':0', OPENAI_API_KEY: 'fixture',
    OPENCODE_SERVER_PASSWORD: 'fixture', UNUSED: 'fixture' });
  for (const [name, server] of Object.entries(config.mcp)) {
    assert.equal(server.type, 'local');
    assert.deepEqual(server.command.slice(0, 2), ['/usr/bin/env', '-i']);
    assert.ok(server.command.includes('DISPLAY=:0'));
    assert.ok(!server.command.join(' ').includes('fixture'));
    assert.equal(config.permission[name + '_*'], 'allow');
  }
  assert.equal(config.permission['*'], 'ask');
  assert.ok(config.mcp.chrome.command.includes('http://127.0.0.1:9222'));
  assert.ok(config.mcp.workchrome.command.includes('http://127.0.0.1:9224'));
  assert.throws(() => attachAdminMcp(config, './relative', {}));
});
