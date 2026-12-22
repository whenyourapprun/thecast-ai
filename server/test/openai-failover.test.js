'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { startOpenAIFailover } = require('../openai-failover');

async function fixture(t) {
  const calls = [], status = {first:'ok', second:'ok'};
  let clock = 1_000_000;
  let holdFirst, releaseFirst;
  const upstream = http.createServer(async (req,res) => {
    for await (const _ of req) { /* consume */ }
    const key = req.headers.authorization?.replace(/^Bearer /,'');
    calls.push(key);
    if (key === 'first' && holdFirst) await holdFirst;
    if (status[key] === 'disconnect') { req.socket.destroy(); return; }
    if (status[key] !== 'ok') {
      res.writeHead(429, {'content-type':'application/json', 'retry-after':'17'});
      res.end(JSON.stringify({error:{code:status[key],type:'insufficient_quota'}})); return;
    }
    res.writeHead(200, {'content-type':'text/event-stream'}); res.end('data: done\n\n');
  });
  await new Promise(resolve => upstream.listen(0,'127.0.0.1',resolve));
  t.after(() => { releaseFirst?.(); upstream.close(); upstream.closeAllConnections(); });
  const endpoint='http://127.0.0.1:'+upstream.address().port+'/v1';
  const proxy=await startOpenAIFailover([{key:'first',endpoint},{key:'second',endpoint}],
    {cooldownMs:300_000,now:()=>clock});
  t.after(() => proxy.close());
  async function send(token=proxy.token) {
    return fetch(proxy.endpoint+'/responses',{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:'{}'});
  }
  async function success() { const response=await send(); assert.equal(response.status,200); assert.equal(await response.text(),'data: done\n\n'); }
  return {calls,status,send,success,advance:ms=>{clock+=ms;},
    hold() { holdFirst=new Promise(resolve=>{releaseFirst=resolve;}); },
    release() { releaseFirst?.(); holdFirst=null; releaseFirst=null; }};
}

test('healthy keys alternate and concurrent requests are distributed evenly', async t => {
  const f=await fixture(t);
  assert.equal((await f.send('wrong')).status,401);
  for (let i=0;i<4;i++) await f.success();
  assert.deepEqual(f.calls,['first','second','first','second']);
  await Promise.all(Array.from({length:20},()=>f.success()));
  assert.equal(f.calls.filter(key=>key==='first').length,12);
  assert.equal(f.calls.filter(key=>key==='second').length,12);
});

test('an exhausted first key is skipped until a successful recovery trial', async t => {
  const f=await fixture(t); f.status.first='insufficient_quota';
  await f.success(); await f.success(); await f.success();
  assert.deepEqual(f.calls,['first','second','second','second']);
  f.status.first='ok'; f.advance(300_000);
  await f.success(); await f.success(); await f.success();
  assert.deepEqual(f.calls,['first','second','second','second','first','second','first']);
});

test('an exhausted second key is skipped and returns after recovery', async t => {
  const f=await fixture(t); f.status.second='credit_balance_exhausted';
  await f.success(); await f.success(); await f.success();
  assert.deepEqual(f.calls,['first','second','first','first']);
  f.status.second='ok'; f.advance(300_000);
  await f.success(); await f.success();
  assert.deepEqual(f.calls,['first','second','first','first','second','first']);
});

test('both exhausted keys return quota errors without repeated requests during cooldown', async t => {
  const f=await fixture(t);
  f.status.first='project_spend_limit_exceeded'; f.status.second='credit_balance_exhausted';
  let response=await f.send(); assert.equal(response.status,429); assert.equal((await response.json()).error.code,'credit_balance_exhausted');
  response=await f.send(); assert.equal(response.status,429); assert.equal(response.headers.get('retry-after'),'300'); await response.text();
  assert.deepEqual(f.calls,['first','second']);
  f.advance(300_000); f.status.first='ok';
  await f.success(); assert.deepEqual(f.calls,['first','second','first']);
});

test('only one concurrent recovery trial is sent to an exhausted key', async t => {
  const f=await fixture(t); f.status.first='insufficient_quota'; await f.success();
  f.status.first='ok'; f.advance(300_000); f.hold();
  const trial=f.success();
  for(let i=0;i<100 && f.calls.length<3;i++) await new Promise(resolve=>setTimeout(resolve,5));
  assert.equal(f.calls[2],'first');
  await Promise.all([f.success(),f.success(),f.success()]);
  assert.deepEqual(f.calls.slice(2),['first','second','second','second']);
  f.release(); await trial;
});

test('rate limits and ambiguous network failures are not replayed on the other key', async t => {
  const f=await fixture(t); f.status.first='rate_limit_exceeded';
  let response=await f.send(); assert.equal(response.status,429); assert.equal(response.headers.get('retry-after'),'17'); await response.text();
  assert.deepEqual(f.calls,['first']);
  f.status.second='disconnect'; response=await f.send(); assert.equal(response.status,502);
  assert.deepEqual(f.calls,['first','second']);
});

test('all documented credit and spend errors trigger fallback', async t => {
  for (const code of ['insufficient_quota','credit_balance_exhausted','organization_spend_limit_exceeded','project_spend_limit_exceeded','api_key_spend_limit_exceeded','organization_usage_limit_exceeded']) {
    const f=await fixture(t); f.status.first=code;
    await f.success(); assert.deepEqual(f.calls,['first','second'],code);
  }
});
