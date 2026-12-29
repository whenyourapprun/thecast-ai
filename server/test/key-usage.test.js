'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { startEngine } = require('../engine');
const { mockOpenAI } = require('./mock-openai');

test('OpenAI key usage records the actual paid key and survives restart', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'thecast-key-usage-'));
  const workspace = path.join(tmp, 'workspace');
  fs.mkdirSync(workspace);
  const first = await mockOpenAI({ models:['gpt-6.2-sol'] });
  const second = await mockOpenAI({ models:['gpt-6.2-sol', 'gpt-6.1-terra'] });
  let engine;
  t.after(async () => {
    if (engine) { const exited = once(engine.child, 'exit'); engine.stop(); await Promise.race([exited, delay(1000)]); }
    first.close(); second.close(); fs.rmSync(tmp, { recursive:true, force:true });
  });

  async function start() {
    const engine = await startEngine({
      ...first,
      model:'gpt-6.2-sol',
      secondApiKey:second.apiKey,
      secondTestEndpoint:second.testEndpoint,
      binary:path.resolve(__dirname, '../node_modules/opencode-ai/bin/opencode.exe'),
      workspace,
      state:path.join(tmp, 'state')
    });
    await engine.ready;
    return engine;
  }
  async function prompt(engine, model, existingID) {
    const id = existingID || await engine.call('create', { title:'Key usage test', model });
    const before = existingID ? (await engine.call('read', { id })).messages.length : 0;
    await engine.call('prompt', { id, text:'key usage test', model });
    for (let i = 0; i < 80; i++) {
      const state = await engine.call('read', { id });
      if (state.messages.length >= before + 2 && !state.status) return id;
      await delay(150);
    }
    assert.fail('OpenCode state timed out');
  }

  engine = await start();
  const stickyID = await prompt(engine, 'openai/gpt-6.2-sol');
  const stickyLane = (await engine.call('list')).execution.lane;
  await prompt(engine, 'openai/gpt-6.2-sol', stickyID);
  const sticky = await engine.call('list');
  assert.equal(sticky.execution.lane, stickyLane);
  assert.equal(sticky.keyUsage.accounts.find(item => item.id === stickyLane).successes, 2);
  await prompt(engine, 'openai-thecast/gpt-6.1-terra');
  const before = await engine.call('list');
  assert.equal(before.keyUsage.accounts.reduce((sum, item) => sum + item.attempts, 0), 3);
  assert.equal(before.keyUsage.accounts.reduce((sum, item) => sum + item.successes, 0), 3);
  assert.ok(before.keyUsage.accounts.every(item => item.failures === 0));
  assert.equal(before.execution.lane, 'paid2');
  assert.equal(before.execution.model, 'gpt-6.1-terra');
  assert.ok(!JSON.stringify(before.keyUsage).includes(first.apiKey));
  assert.ok(!JSON.stringify(before.keyUsage).includes(second.apiKey));

  let exited = once(engine.child, 'exit');
  engine.stop();
  await exited;
  engine = await start();
  const after = await engine.call('list');
  assert.deepEqual(after.keyUsage.accounts.map(item => item.successes),
    before.keyUsage.accounts.map(item => item.successes));
  exited = once(engine.child, 'exit');
  engine.stop();
  await exited;
});
