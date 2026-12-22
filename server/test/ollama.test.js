'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {once} = require('node:events');
const {setTimeout:delay} = require('node:timers/promises');
const {startEngine, DEFAULT_MODEL, GPT_MODELS} = require('../engine');
const {discoverOllama} = require('../ollama');
const {mockOllama} = require('./mock-ollama');
const {mockOpenAI} = require('./mock-openai');

test('Offer installed local chat models and never fall back to GPT on failure', {timeout:45000}, async t => {
  const gate = Promise.withResolvers();
  const local = await mockOllama({holdStream:gate.promise});
  const gpt = await mockOpenAI();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'thecast-models-'));
  const ollama = await discoverOllama(local.origin);
  const engine = await startEngine({...gpt, ollama, workspace:tmp, state:path.join(tmp,'state'),
    binary:path.resolve(__dirname, '../node_modules/opencode-ai/bin/opencode.exe')});
  t.after(async () => {
    gate.resolve();
    const exit = once(engine.child,'exit');
    engine.stop(); local.close(); gpt.close();
    await Promise.race([exit,delay(6000,undefined,{ref:false})]);
    fs.rmSync(tmp,{recursive:true,force:true,maxRetries:3});
  });
  const model = 'ollama/test:thecast-64k';
  const cloud = 'openai/' + DEFAULT_MODEL;
  const list = await engine.call('list');
  assert.deepEqual(list.models, ['openai/gpt-6.2-sol','openai/gpt-6-luna','openai/gpt-5.4-mini','ollama/team/text:8b','ollama/test:latest',model]);
  assert.ok(!JSON.stringify(list).includes('127.0.0.1'));
  for (const value of ['openai/fake','ollama/other','ollama/__proto__', {}, null]) {
    await assert.rejects(engine.call('create',{title:'invalid',model:value}), /모델/);
  }
  const id = await engine.call('create',{title:'Local',model});
  const stored = async () => (await engine.call('list')).sessions.find(s=>s.id === id).model;
  assert.equal(await stored(), model);
  const send = async (value, turns) => {
    await engine.call('prompt',{id,model:value,text:'hello'});
    for (let i=0;i<90;i++) {
      await delay(100);
      const data=await engine.call('read',{id});
      if (!data.status && data.messages.length>=turns*2) {
        const last = data.messages.at(-1);
        assert.ifError(last.info.error);
        return last.parts.find(p=>p.type==='text')?.text;
      }
    }
    assert.fail('timeout');
  };
  assert.match(await send(undefined,1),/로컬 모델/);
  assert.equal(gpt.calls.length,0);
  assert.equal(local.calls[0].model,'test:thecast-64k');
  assert.equal(local.calls[0].auth,false);
  await assert.rejects(engine.call('prompt',{id,model:'ollama/team/text:8b',image:'data:image/png;base64,YQ==',text:'image'}),/이미지/);
  assert.match(await send(cloud,2),/테스트 응답/);
  assert.equal(await stored(),cloud);
  const cloudCalls = gpt.calls.length;
  assert.match(await send(model,3),/로컬 모델/);
  assert.equal(await stored(),model);
  await t.test('steer a streaming Ollama turn without a concurrent generation or cloud fallback', async () => {
    const count = local.calls.length;
    const wait = async predicate => {
      for (let i=0; i<90; i++) {
        await delay(100);
        const data = await engine.call('read',{id});
        if (predicate(data)) return data;
      }
      assert.fail('Ollama steering timed out');
    };
    await engine.call('prompt',{id, model, text:'STREAM_FIXTURE'});
    await wait(s => s.status && local.calls.length === count + 1);
    const pending = await engine.call('prompt',{id, model, text:'STEER_LOCAL'});
    await engine.call('queueSteer',{id, key:pending.items[0].key, turn:pending.turn});
    const active = await wait(s => s.messages.at(-1)?.parts.some(p => p.text === 'STEER_LOCAL'));
    assert.equal(active.queue.items.length, 0);
    assert.equal(local.calls.length, count + 1);
    gate.resolve();
    const done = await wait(s => !s.status);
    assert.ok(done.messages.at(-1).parts.some(p => p.text === '로컬 추가 지시 수신'));
    assert.equal(local.calls.length, count + 2);
    assert.equal(gpt.calls.length, cloudCalls);
  });
  local.tags.length=0;
  await assert.rejects(engine.call('prompt',{id,text:'do not send'}),/로컬 Ollama/);
  await assert.rejects(engine.call('prompt',{id,model:'ollama/other',text:'do not send'}),/모델/);
  assert.equal(gpt.calls.length,cloudCalls);
  await assert.rejects(discoverOllama('http://example.com:11434'),/Invalid/);
});
