'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { createMemory } = require('../memory');
const { startEngine } = require('../engine');
const { mockOpenAI } = require('./mock-openai');
const binary = path.resolve(__dirname, '../thecast-memory');

test('memory is isolated, bounded, persistent and deletable; no extra model calls', {timeout:60000, skip:!fs.existsSync(binary)}, async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'thecast-memory-test-'));
  const ws = path.join(tmp, 'workspace'); fs.mkdirSync(ws);
  const stateA = path.join(tmp, 'a'), stateB = path.join(tmp, 'b');
  fs.mkdirSync(stateA); fs.mkdirSync(stateB);
  const a = createMemory(stateA), b = createMemory(stateB);
  await a.capture('항상 API 키는 sk-secret으로 해줘');
  await a.capture('이거 어떻게 할까?');
  assert.equal((await a.list()).length, 0);
  assert.deepEqual(await b.list(), []);
  const mock = await mockOpenAI({captureRequest:true});
  const config = {...mock, binary:path.resolve(__dirname, '../node_modules/opencode-ai/bin/opencode.exe'), workspace:ws, state:stateA};
  let engine = await startEngine(config);
  t.after(async () => { if (engine.child.exitCode === null) { const done=once(engine.child,'exit'); engine.stop(); await Promise.race([done,delay(2000)]); } mock.close(); fs.rmSync(tmp,{recursive:true,force:true}); });
  await engine.ready;
  async function send(id, text) {
    const previous = (await engine.call('read',{id})).messages.length;
    await engine.call('prompt',{id,text});
    for (let i=0; i<100; i++) {
      const data = await engine.call('read',{id});
      if (data.messages.length >= previous + 2 && !data.status) return;
      await delay(100);
    }
    assert.fail('response timed out');
  }
  const first = await engine.call('create', {title:'첫 대화'});
  await send(first, '항상 한국어로 대답해줘');
  assert.equal((await a.list()).length, 1, 'accepted user prompt is captured');
  const id = await engine.call('create', {title:'새 대화'});
  await send(id, '안녕하세요');
  assert.equal(mock.calls.length, 2, 'memory must not make a separate API call');
  assert.ok(JSON.stringify(mock.calls[1].request).includes('항상 한국어로 대답해줘'), 'previous preference is sent in the next conversation');
  const item = (await engine.call('memoryList'))[0];
  await engine.call('memoryDelete',{memoryID:item.id});
  assert.deepEqual(await a.list(), []);
  const exit=once(engine.child,'exit'); engine.stop(); await exit;
  engine=await startEngine(config); await engine.ready;
  assert.deepEqual(await engine.call('memoryList'), []);
  const after = await engine.call('create', {title:'삭제 이후 대화'});
  await send(after, '다시 안녕하세요');
  assert.equal(mock.calls.length, 3);
  assert.ok(!JSON.stringify(mock.calls[2].request).includes('항상 한국어로 대답해줘'), 'deleted memory is not sent in a new conversation');
  await b.capture('항상 영어로 대답해줘');
  assert.equal((await b.list()).length, 1);
  assert.deepEqual(await a.list(), []);
});
