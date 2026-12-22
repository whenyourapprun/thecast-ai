'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { startEngine, dispatch } = require('../engine');
const { mockOpenAI } = require('./mock-openai');

test('OpenCode + Responses API with isolated data and no external model calls', {timeout: 60000}, async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'thecast-test-'));
  const workspace = path.join(tmp, '한글 작업');
  fs.mkdirSync(workspace);
  fs.writeFileSync(path.join(workspace, 'example.txt'), 'fixture');
  const model = 'gpt-6.2-sol';
  const mock = await mockOpenAI({models:[model, 'gpt-6.2-astra', 'gpt-4.1-2025-04-14', 'gpt-image-2']});
  const second = await mockOpenAI({models:[model, 'gpt-6.1-terra', 'chat-latest']});
  const config = { ...mock, model, secondApiKey:second.apiKey, secondTestEndpoint:second.testEndpoint,
    binary: path.resolve(__dirname, '../node_modules/opencode-ai/bin/opencode.exe'), workspace, state: path.join(tmp, 'state') };
  let engine = await startEngine(config);
  const controller = new AbortController();
  t.after(async () => {
    controller.abort();
    const done = once(engine.child, 'exit');
    engine.stop();
    mock.close();
    second.close();
    await Promise.race([done, delay(1000)]);
    fs.rmSync(tmp, { recursive:true, force:true });
  });
  await engine.ready;
  const changes = [];
  const stream = engine.watch(controller.signal, id => changes.push(id)).catch(err => {
    if (!controller.signal.aborted) throw err;
  });
  const call = (action, args) => engine.call(action, args);
  assert.deepEqual((await call('list')).models, [
    'openai/gpt-6.2-astra', 'openai/gpt-6.2-sol', 'openai/gpt-4.1-2025-04-14',
    'openai-thecast/gpt-6.2-sol', 'openai-thecast/gpt-6.1-terra', 'openai-thecast/chat-latest'
  ]);
  await assert.rejects(call('create', {title:'Unavailable on primary', model:'openai/gpt-6.1-terra'}), /사용할 수 없습니다/);
  async function wait(id, check) {
    for (let i = 0; i < 80; i++) {
      await delay(150);
      const state = await call('read', { id });
      if (check(state)) return state;
    }
    assert.fail('OpenCode state timed out');
  }
  const id = await call('create', { title: '한국어 대화' });
  const other = await call('create', { title: '다른 세션' });
  const renamed = await call('rename', { id, title: '한국어 대화(수정)' });
  assert.equal(renamed.title, '한국어 대화(수정)');
  assert.ok((await call('files', { query: 'example' })).includes('example.txt'));
  await call('prompt', { id, text: '한국어 확인' });
  const result = await wait(id, s => s.messages.length >= 2 && !s.status);
  assert.ok(result.messages[1].parts.some(p => p.type === 'text' && p.text.includes('테스트 응답')));
  assert.ok(!JSON.stringify(result).includes(mock.apiKey));
  assert.deepEqual(mock.calls[0], { path:'/v1/responses', model, stream:true, authorized:true, effort:'medium' });
  assert.ok(changes.includes(id), 'session change events');
  assert.equal((await call('read', { id: other })).messages.length, 0);
  await t.test('reasoning choice is sent to the provider and invalid choices are rejected', async () => {
    const list = await call('list');
    assert.equal(list.reasoning.default, 'medium');
    assert.deepEqual(list.reasoning.models['openai/' + model], ['auto', 'low', 'medium', 'high']);
    await assert.rejects(call('prompt', { id, text:'invalid', variant:'invalid' }), /추론 강도/);
    const offsets=[mock.calls.length,second.calls.length];
    await call('prompt', { id, text:'high effort', variant:'high' });
    await wait(id, s => s.messages.length >= 4 && !s.status);
    const calls=[...mock.calls.slice(offsets[0]),...second.calls.slice(offsets[1])];
    assert.equal(calls.length,1); assert.equal(calls[0].effort, 'high');
  });
  await t.test('Auto resolves each message to an API effort and explicit choices override it', async () => {
    const translation = '이 문장을 번역해줘';
    const cases = [
      [translation, 'auto', 'low'],
      ['새 프로젝트의 README를 작성해 줘', 'auto', 'medium'],
      ['동시 요청 중 발생하는 교착 상태의 근본 원인을 분석해 줘', 'auto', 'high'],
      [translation, 'high', 'high']
    ];
    let count = (await call('read', { id })).messages.length;
    for (const [text, variant, expected] of cases) {
      const offsets=[mock.calls.length,second.calls.length];
      await call('prompt', { id, text, variant });
      count += 2;
      await wait(id, s => s.messages.length >= count && !s.status);
      const calls=[...mock.calls.slice(offsets[0]),...second.calls.slice(offsets[1])];
      assert.equal(calls.length,1); assert.equal(calls[0].effort, expected, text);
    }
  });
  await t.test('tool permission is session bound and can be rejected', async () => {
    await call('prompt', { id: other, text: 'ASK_FIXTURE' });
    const state = await wait(other, s => s.permissions.length);
    const requestID = state.permissions[0].id;
    await assert.rejects(call('permission', { id, requestID, allow: true }));
    await call('permission', { id: other, requestID, allow: false });
    await wait(other, s => !s.status && !s.permissions.length);
  });
  await t.test('todo tool and abort', async () => {
    await call('prompt', { id, text: 'TODO_FIXTURE' });
    await wait(id, s => s.todos.length === 2 && !s.status);
    await call('prompt', { id, text: 'HOLD_FIXTURE' });
    await wait(id, s => s.status && s.messages.some(m => m.parts.some(p => p.text === 'HOLD_FIXTURE')));
    await call('abort', { id });
    await wait(id, s => !s.status);
  });
  await t.test('PDF is sent to both OpenAI providers as an original file', async () => {
    const pdf = { name:'전략 보고서.pdf', data:Buffer.from('%PDF-1.4\n% Attachment transport fixture\n%%EOF\n').toString('base64') };
    const text = '이 PDF를 검토해 주세요.';
    const { pdfModels } = await call('list');
    assert.ok(pdfModels.includes('openai/' + model));
    assert.ok(pdfModels.includes('openai-thecast/gpt-6.1-terra'));
    await assert.rejects(call('prompt', { id, text, pdf:{ ...pdf, data:'AAAA' } }), /올바른 PDF/);
    const used = new Set();
    for (const selected of ['openai/' + model, 'openai-thecast/' + model]) {
      const offsets=[mock.calls.length,second.calls.length];
      const count = (await call('read', { id })).messages.length;
      await call('prompt', { id, model:selected, text, pdf });
      const state = await wait(id, s => s.messages.length >= count + 2 && !s.status);
      const firstCalls=mock.calls.slice(offsets[0]), secondCalls=second.calls.slice(offsets[1]);
      assert.equal(firstCalls.length + secondCalls.length,1);
      used.add(firstCalls.length ? 'first' : 'second');
      const sent = (firstCalls[0] || secondCalls[0]).file;
      assert.equal(sent?.file_data, 'data:application/pdf;base64,' + pdf.data);
      assert.equal(sent.filename, pdf.name);
      const user = state.messages.at(-2);
      const part = user.parts.find(p => p.type === 'file');
      assert.equal(part?.filename, pdf.name);
      assert.equal(part?.mime, 'application/pdf');
      assert.equal(part?.url, undefined);
      assert.deepEqual(user.parts.filter(p => p.type === 'text' && !p.synthetic).map(p => p.text), [text]);
    }
    assert.deepEqual([...used].sort(),['first','second']);
  });
  controller.abort();
  await stream;
  const exited = once(engine.child, 'exit');
  engine.stop();
  await exited;
  engine = await startEngine(config);
  const restored = await call('list');
  assert.equal(restored.sessions.length, 2);
  assert.ok(restored.sessions.some(s => s.id === id && s.title === '한국어 대화(수정)'));
  assert.ok([...mock.calls,...second.calls].every(c => c.path === '/v1/responses' && c.model === model && c.authorized));
  assert.ok([...mock.requestShapes,...second.requestShapes].every(r => !r.previousResponseId && !r.itemReference));
});

test('reject paths, unconfigured prompts, arbitrary actions and other workspaces', async () => {
  const cfg = { workspace: '/project', configured: false };
  const request = async path => { assert.equal(path, '/session/ses_one'); return { directory: '/project' }; };
  const args = { id: 'ses_one', text: 'hello' };
  await assert.rejects(dispatch(request, cfg, 'read', { id:'ses/../global/config' }), /잘못된/);
  await assert.rejects(dispatch(request, cfg, 'prompt', args), /OPENAI_API_KEY/);
  await assert.rejects(dispatch(request, cfg, 'shell', args), /지원하지/);
  await assert.rejects(dispatch(request, { workspace: '/other' }, 'read', args), /다른 작업/);
});

test('administrator mode runs commands across the workspace boundary without a prompt', { timeout: 35000 }, async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'thecast-admin-'));
  const workspace = path.join(tmp, 'work');
  fs.mkdirSync(workspace);
  const marker = path.join(tmp, 'result.txt');
  const mock = await mockOpenAI({shellCommand: "printf 'admin-test' > ../result.txt && cat ../result.txt"});
  const engine = await startEngine({ ...mock, binary: path.resolve(__dirname, '../node_modules/opencode-ai/bin/opencode.exe'),
    workspace, state: path.join(tmp, 'state'), adminTools: true });
  t.after(async () => {
    const exit = once(engine.child, 'exit');
    engine.stop();
    mock.close();
    await Promise.race([exit, delay(6000, undefined, { ref:false })]);
    fs.rmSync(tmp, {recursive:true,force:true});
  });
  const id = await engine.call('create', { title:'Admin tools' });
  await engine.call('prompt', {id, text:'ASK_FIXTURE'});
  for (let i=0; i<60; i++) {
    await delay(150);
    const data = await engine.call('read', {id});
    assert.deepEqual(data.permissions, []);
    const tool = data.messages.flatMap(m => m.parts).find(p => p.tool === 'bash');
    if (tool?.state.status === 'completed' && !data.status) {
      assert.equal(fs.readFileSync(marker, 'utf8'), 'admin-test');
      assert.match(tool.state.output, /admin-test/);
      return;
    }
  }
  assert.fail('Admin command did not complete');
});
