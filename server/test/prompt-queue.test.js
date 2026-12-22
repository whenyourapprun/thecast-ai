'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');
const { createPromptQueue } = require('../prompt-queue');

const id = 'ses_test';
const make = text => ({ model:{providerID:'ollama',modelID:'test:latest'}, parts:[{type:'text',text}] });

function fixture(t) {
  const f = {sent:[], status:'busy', questions:[]};
  const request = async (route, data) => {
    if (route.endsWith('/prompt_async')) {
      if (f.transport !== 'missing') f.sent.push(data);
      if (f.transport) throw Error('network');
    }
    else if (route.startsWith('/session/' + id + '/message/')) {
      const saved = f.sent.find(item => route.endsWith('/' + item.messageID));
      if (!saved) throw Error('not found');
      return {info:{id:saved.messageID,role:'user'}};
    }
    else if (route === '/session/status') return {[id]:{type:f.status}};
    else if (route.endsWith('/message?limit=1')) return [{info:{
      role:'assistant',parentID:f.sent.at(-1).messageID,time:{completed:123},error:f.error
    }}];
    else if (route === '/question') return f.questions;
    else if (route === '/permission') return [];
    else if (route.endsWith('/abort')) throw Error('network');
    else assert.fail(route);
  };
  f.status = 'idle';
  f.queue = createPromptQueue(request, () => { if (f.offline) throw Error('offline'); }, () => {});
  t.after(() => f.queue.close());
  return f;
}
test('steer only the same active model and keep the full message, attachment and turn clock', async t => {
  const f = fixture(t);
  await f.queue.submit(id, make('working'));
  f.status = 'busy';
  const other = make('wait for another model');
  other.model.modelID = 'another';
  await f.queue.submit(id, other);
  const next = make('추가 지시 '.repeat(80));
  next.parts.push({type:'file',mime:'image/png',url:'data:image/png;base64,YQ=='});
  const before = await f.queue.submit(id, next);
  const steer = i => f.queue.steer(id, before.items[i].key, before.turn);
  assert.ok(before.turn && before.startedAt);
  assert.equal(before.activeModel, before.items[1].model);
  assert.equal(before.items[1].text.length, 140);
  await assert.rejects(steer(0), /같은 모델/);
  f.status = 'idle';
  await assert.rejects(steer(1), /진행 중/);
  f.status = 'busy';
  f.offline = true;
  await assert.rejects(steer(1), /offline/);
  assert.deepEqual(f.queue.snapshot(id), before);
  assert.equal(f.sent.length, 1);
  f.offline = false;
  const after = await steer(1);
  assert.deepEqual(after.items, [before.items[0]]);
  assert.equal(after.startedAt, before.startedAt);
  assert.notEqual(after.turn, before.turn);
  assert.deepEqual(f.sent[1], {...next, messageID:after.turn});
});
test('lost acknowledgement checks the exact user message and never replays an uncertain steer', async t => {
  const f = fixture(t);
  await f.queue.submit(id, make('working'));
  f.status = 'busy';
  await f.queue.submit(id, make('uncertain'));
  const state = await f.queue.submit(id, make('saved'));
  f.transport = 'saved';
  const after = await f.queue.steer(id, state.items[1].key, state.turn);
  assert.deepEqual(after.items, [state.items[0]]);
  assert.equal(after.turn, f.sent[1].messageID);
  f.transport = 'missing';
  const steer = () => f.queue.steer(id, state.items[0].key, after.turn);
  await assert.rejects(steer(), /지시 전달/);
  const paused = f.queue.snapshot(id);
  assert.ok(paused.paused);
  assert.equal(paused.turn, undefined);
  assert.deepEqual(paused.items, after.items);
  await assert.rejects(steer(), /멈췄/);
  f.status = 'idle';
  f.transport = '';
  await delay(760);
  assert.equal(f.sent.length, 2);
  assert.deepEqual(f.queue.snapshot(id), paused);
});
test('pause on model error, check questions, preserve attachment and model through manual resume', async t => {
  const f=fixture(t);
  await f.queue.submit(id,make('first'));
  const next=make('second');
  next.parts.push({type:'file', url:'data:image/png;base64,YQ=='});
  const state=await f.queue.submit(id,next);
  assert.equal(state.items[0].image,true);
  assert.ok(!JSON.stringify(state).includes('base64'));
  f.error={name:'APIError'};
  await delay(870);
  assert.ok(f.queue.snapshot(id).paused);
  assert.equal(f.sent.length,1);
  f.questions=[{sessionID:id}];
  f.error=null;
  f.queue.edit(id);
  await delay(820);
  assert.equal(f.sent.length,1);
  assert.equal(f.queue.snapshot(id).paused,'');
  f.offline=true;
  f.questions=[];
  await delay(800);
  assert.ok(f.queue.snapshot(id).paused);
  assert.equal(f.sent.length,1);
  f.offline=false;
  f.queue.edit(id);
  await delay(800);
  assert.equal(f.sent.length,2);
  assert.deepEqual(f.sent[1].model, next.model);
  assert.deepEqual(f.sent[1].parts, next.parts);
});
test('limit pending items, pause on failed abort and remove without dispatch', async t => {
  const f=fixture(t);
  await f.queue.submit(id,make('first'));
  f.status='busy';
  for(let i=0;i<20;i++) await f.queue.submit(id,make('pending '+i));
  await assert.rejects(f.queue.submit(id,make('extra')),/가득/);
  await assert.rejects(f.queue.abort(id),/network/);
  assert.ok(f.queue.snapshot(id).paused);
  for(const item of f.queue.snapshot(id).items) f.queue.edit(id,item.key);
  assert.deepEqual(f.queue.snapshot(id),{paused:'',items:[]});
  assert.equal(f.sent.length,1);
});
