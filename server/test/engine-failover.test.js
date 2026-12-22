'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { once } = require('node:events');
const { startEngine, DEFAULT_MODEL } = require('../engine');
const { mockOpenAI } = require('./mock-openai');

test('real OpenCode alternates keys and keeps using the available one after quota exhaustion', { timeout:30000 }, async t => {
  const first = await mockOpenAI({models:[DEFAULT_MODEL, 'gpt-5.6-luna', 'gpt-5.4-mini', 'gpt-6.2-astra']});
  const second = await mockOpenAI({models:[DEFAULT_MODEL, 'gpt-5.6-luna', 'gpt-5.4-mini']});
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'thecast-failover-'));
  let engine;
  t.after(async () => {
    const exited = engine?.child.exitCode === null ? once(engine.child, 'exit') : Promise.resolve();
    engine?.stop(); first.close(); second.close(); await Promise.race([exited, delay(5000)]);
    fs.rmSync(tmp,{recursive:true,force:true,maxRetries:3});
  });
  engine = await startEngine({...first, secondApiKey:second.apiKey, secondTestEndpoint:second.testEndpoint,
    workspace:tmp, state:path.join(tmp,'state'), binary:path.resolve(__dirname,'../node_modules/opencode-ai/bin/opencode.exe')});
  await engine.ready;
  const list = await engine.call('list');
  assert.equal(list.model, 'gpt-6-luna');
  assert.ok(list.models.includes('openai/gpt-6-luna'));
  const id = await engine.call('create', {title:'test', model:'openai/gpt-6-luna'});
  // Two completed turns exercise the real OpenCode request format across both accounts.
  for (let turn=0;turn<2;turn++) {
    const before=(await engine.call('read',{id})).messages.length;
    await engine.call('prompt',{id,text:'healthy turn '+turn,model:'openai/gpt-6-luna'});
    let completed;
    for (let i=0;i<100;i++) {
      await delay(100);
      const state=await engine.call('read',{id});
      if (!state.status && state.messages.length>=before+2) { completed=state; break; }
    }
    assert.ok(completed); assert.ifError(completed.messages.at(-1).info.error);
  }
  assert.equal(first.calls.length,1); assert.equal(second.calls.length,1);
  // A model visible only on the first account must not be sent to the second.
  for (const model of ['gpt-6.2-astra','gpt-6-luna']) {
    const before=(await engine.call('read',{id})).messages.length;
    await engine.call('prompt',{id,text:'model access test',model:'openai/'+model});
    let completed;
    for (let i=0;i<100;i++) {
      await delay(100);
      const state=await engine.call('read',{id});
      if (!state.status && state.messages.length>=before+2) { completed=state; break; }
    }
    assert.ok(completed); assert.ifError(completed.messages.at(-1).info.error);
    if (model === 'gpt-6.2-astra') {
      assert.equal(first.calls.length,2); assert.equal(second.calls.length,1);
      assert.equal(first.calls.at(-1).model,model);
    }
  }
  assert.equal(first.calls.length,2); assert.equal(second.calls.length,2);
  first.setQuotaExceeded(true);
  const beforeQuota=(await engine.call('read',{id})).messages.length;
  await engine.call('prompt', {id, text:'test quota failover', model:'openai/gpt-6-luna'});
  let result;
  for (let i=0; i<100; i++) {
    await delay(100);
    const state = await engine.call('read',{id});
    if (!state.status && state.messages.length>=beforeQuota+2 && state.messages.at(-1)?.info.role === 'assistant') { result=state; break; }
  }
  assert.ok(result); assert.ifError(result.messages.at(-1).info.error);
  assert.equal(first.calls.length,3); assert.equal(second.calls.length,3);
  assert.equal(first.calls.at(-1).model,DEFAULT_MODEL); assert.equal(second.calls.at(-1).model,DEFAULT_MODEL);
  assert.ok(first.calls[0].authorized && second.calls[0].authorized);
  first.setQuotaExceeded(false);
  for (const model of ['gpt-5.6-luna', 'gpt-5.4-mini']) {
    const before=(await engine.call('read',{id})).messages.length;
    await engine.call('prompt',{id, text:'시스템 아키텍처 설계 검토', model:'openai/'+model});
    let completed;
    for (let i=0;i<100;i++) {
      await delay(100);
      const state=await engine.call('read',{id});
      if (!state.status && state.messages.length>=before+2) { completed=state; break; }
    }
    assert.ok(completed); assert.ifError(completed.messages.at(-1).info.error);
    assert.equal(second.calls.at(-1).model,model);
    assert.equal(first.calls.length,3);
    assert.equal((await engine.call('list')).sessions.find(session => session.id === id).model,'openai/'+model);
  }
  assert.ok([...first.requestShapes,...second.requestShapes].every(r=>!r.previousResponseId && !r.itemReference));
});
