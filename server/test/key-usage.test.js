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
  const second = await mockOpenAI({ models:['gpt-6.1-terra'] });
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
  async function prompt(engine, model) {
    const id = await engine.call('create', { title:'Key usage test', model });
    await engine.call('prompt', { id, text:'key usage test', model });
    for (let i = 0; i < 80; i++) {
      const state = await engine.call('read', { id });
      if (state.messages.length >= 2 && !state.status) return;
      await delay(150);
    }
    assert.fail('OpenCode state timed out');
  }

  engine = await start();
  await prompt(engine, 'openai/gpt-6.2-sol');
  await prompt(engine, 'openai-thecast/gpt-6.1-terra');
  const before = await engine.call('list');
  assert.deepEqual(before.keyUsage.accounts.map(item => [item.id, item.attempts, item.successes, item.failures]),
    [['paid1', 1, 1, 0], ['paid2', 1, 1, 0]]);
  assert.equal(before.execution.lane, 'paid2');
  assert.equal(before.execution.model, 'gpt-6.1-terra');
  assert.ok(!JSON.stringify(before.keyUsage).includes(first.apiKey));
  assert.ok(!JSON.stringify(before.keyUsage).includes(second.apiKey));

  let exited = once(engine.child, 'exit');
  engine.stop();
  await exited;
  engine = await start();
  const after = await engine.call('list');
  assert.deepEqual(after.keyUsage.accounts.map(item => item.successes), [1, 1]);
  exited = once(engine.child, 'exit');
  engine.stop();
  await exited;
});
