'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');
const { createRustPromptQueue } = require('../prompt-queue-rust');
const hasRust = require('node:fs').existsSync(require('node:path').resolve(__dirname, '../thecast-memory'));

const id = 'ses_test';
const make = text => ({ model:{providerID:'ollama',modelID:'test:latest'}, parts:[{type:'text',text}] });

async function fixture(t) {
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
  f.queue = await createRustPromptQueue(request, () => { if (f.offline) throw Error('offline'); }, () => {});
  t.after(() => f.queue.close());
  return f;
}
test('steer only the same active model and keep the full message, attachment and turn clock', {skip:!hasRust}, async t => {
  const f = await fixture(t);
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
test('lost acknowledgement checks the exact user message and never replays an uncertain steer', {skip:!hasRust}, async t => {
  const f = await fixture(t);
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
test('pause on model error, check questions, preserve attachment and model through manual resume', {skip:!hasRust}, async t => {
  const f=await fixture(t);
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
  await f.queue.edit(id);
  await delay(820);
  assert.equal(f.sent.length,1);
  assert.equal(f.queue.snapshot(id).paused,'');
  f.offline=true;
  f.questions=[];
  await delay(800);
  assert.ok(f.queue.snapshot(id).paused);
  assert.equal(f.sent.length,1);
  f.offline=false;
  await f.queue.edit(id);
  await delay(800);
  assert.equal(f.sent.length,2);
  assert.deepEqual(f.sent[1].model, next.model);
  assert.deepEqual(f.sent[1].parts, next.parts);
});
test('limit pending items, pause on failed abort and remove without dispatch', {skip:!hasRust}, async t => {
  const f=await fixture(t);
  await f.queue.submit(id,make('first'));
  f.status='busy';
  for(let i=0;i<20;i++) await f.queue.submit(id,make('pending '+i));
  await assert.rejects(f.queue.submit(id,make('extra')),/가득/);
  await assert.rejects(f.queue.abort(id),/network/);
  assert.ok(f.queue.snapshot(id).paused);
  for(const item of f.queue.snapshot(id).items) await f.queue.edit(id,item.key);
  assert.deepEqual(f.queue.snapshot(id),{paused:'',items:[]});
  assert.equal(f.sent.length,1);
});

test('large queued attachments survive Rust round trip and are not exposed in snapshots', {timeout:15000,skip:!hasRust}, async t=>{
  const f=await fixture(t);await f.queue.submit(id,make('first'));
  const next=make('attachment');next.parts.push({type:'file',mime:'application/pdf',filename:'sample.pdf',url:'data:application/pdf;base64,'+'A'.repeat(8*1024*1024)});
  const snap=await f.queue.submit(id,next);assert.equal(snap.items[0].filename,'sample.pdf');assert.ok(!JSON.stringify(snap).includes('AAAA'));
  f.status='idle';await delay(1000);assert.equal(f.sent.length,2);assert.equal(f.sent[1].parts[1].url,next.parts[1].url);
});

test('queue worker failure after send stops the owner and does not replay', {timeout:10000}, async t=>{
  const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'queue-worker-fail-')),fake=path.join(dir,'worker');
  fs.writeFileSync(fake,`#!/usr/bin/env node
let n=0;require('node:readline').createInterface({input:process.stdin}).on('line',line=>{const r=JSON.parse(line);if(n++===0)process.stdout.write(JSON.stringify({id:r.id,result:true})+'\\n');else process.exit(1);});
`,{mode:0o700});
  let sent=0,fatal=0;
  const request=async route=>{if(route==='/session/status')return {};if(route.endsWith('/prompt_async')){sent++;return;}throw Error('unexpected');};
  const q=await createRustPromptQueue(request,()=>{},()=>{},undefined,undefined,undefined,()=>fatal++,fake);
  t.after(()=>{q.close();fs.rmSync(dir,{recursive:true,force:true});});
  await assert.rejects(q.submit(id,make('instruction')),/대기열/);
  assert.equal(sent,1);assert.equal(fatal,1);await delay(700);assert.equal(sent,1);
});

test('engine stops after its queue worker dies, without replaying an in-flight prompt', {timeout:30000,skip:process.platform!=='linux'||!hasRust}, async t=>{
  const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),{once}=require('node:events'),{execFileSync}=require('node:child_process');
  const {startEngine}=require('../engine'),{mockOpenAI}=require('./mock-openai');
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'queue-engine-fail-')), mock=await mockOpenAI();
  const engine=await startEngine({...mock,workspace:tmp,state:path.join(tmp,'state'),binary:path.resolve(__dirname,'../node_modules/opencode-ai/bin/opencode.exe')});
  t.after(async()=>{if(engine.child.exitCode===null){const done=once(engine.child,'exit');engine.stop();await Promise.race([done,delay(3000)]);}mock.close();fs.rmSync(tmp,{recursive:true,force:true});});
  await engine.ready;
  const session=await engine.call('create',{title:'isolated queue crash'});
  await engine.call('prompt',{id:session,text:'HOLD_FIXTURE'});
  for(let i=0;i<80&&!mock.calls.length;i++)await delay(50);
  assert.equal(mock.calls.length,1);
  const rows=execFileSync('ps',['-o','pid=,args=','--ppid',String(process.pid)],{encoding:'utf8'}).split('\n').filter(line=>line.includes('thecast-memory --queue'));
  assert.equal(rows.length,1,'engine must use a Rust queue worker');
  const pid=Number(rows[0].trim().split(/\s+/)[0]);const stopped=once(engine.child,'exit');process.kill(pid,'SIGKILL');
  await Promise.race([stopped,delay(5000).then(()=>{throw Error('engine did not stop');})]);
  await delay(300);assert.equal(mock.calls.length,1);
});

test('Rust queue keeps sessions and duplicate-submission receipts separate', {skip:!hasRust,timeout:10000},async t=>{
  const sent=[];const request=async(route,data)=>{if(route==='/session/status')return {};if(route.endsWith('/prompt_async')){sent.push({route,data});return;}throw Error('unexpected');};
  const queue=await createRustPromptQueue(request,()=>{},()=>{});t.after(()=>queue.close());
  const first='ses_first',second='ses_second',token='same-token';
  await queue.serial(first,()=>queue.submit(first,make('first-active'),token));
  await queue.serial(first,()=>queue.submit(first,make('duplicate'),token));
  await queue.serial(second,()=>queue.submit(second,make('second-active'),token));
  await queue.serial(first,()=>queue.submit(first,make('first-pending'),'next-token'));
  assert.equal(sent.length,2);assert.equal(queue.snapshot(first).items.length,1);assert.equal(queue.snapshot(second).items.length,0);
  assert.equal(queue.snapshot(first).items[0].text,'first-pending');
});

test('queue preserves UTF-16 edge cases in messages, snapshot and attachment filename', {skip:!hasRust,timeout:10000},async t=>{
  const f=await fixture(t);await f.queue.submit(id,make('first'));
  const text='a'.repeat(139)+'😀'+'\ud800 end',next=make(text);
  next.parts.push({type:'file',mime:'image/png',filename:'name-\ud800.png',url:'data:image/png;base64,YQ=='});
  const snap=await f.queue.submit(id,next);
  assert.equal(snap.items[0].text,text.slice(0,140));assert.equal(snap.items[0].filename,next.parts[1].filename);
  f.status='idle';await delay(1000);assert.equal(f.sent.length,2);assert.equal(f.sent[1].parts[0].text,text);assert.equal(f.sent[1].parts[1].filename,next.parts[1].filename);
});
