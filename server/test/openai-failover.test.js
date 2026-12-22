'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { startOpenAIFailover } = require('../openai-failover');

test('quota failure uses the second key; later requests retry the first', async t => {
  const calls = []; let primaryStatus = 'quota';
  const upstream = http.createServer(async (req, res) => {
    for await (const _ of req) { /* consume body */ }
    calls.push(req.headers.authorization);
    if (req.headers.authorization === 'Bearer first' && primaryStatus !== 'ok') {
      res.writeHead(429, {'content-type':'application/json'});
      res.end(JSON.stringify({error:{code:primaryStatus === 'quota' ? 'insufficient_quota' : 'rate_limit_exceeded'}}));
    } else { res.writeHead(200, {'content-type':'text/event-stream'}); res.end('data: done\n\n'); }
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => { upstream.close(); upstream.closeAllConnections(); });
  const endpoint = 'http://127.0.0.1:' + upstream.address().port + '/v1';
  const proxy = await startOpenAIFailover([{key:'first',endpoint},{key:'second',endpoint}]);
  t.after(() => proxy.close());
  const send = token => fetch(proxy.endpoint + '/responses', {method:'POST', headers:{authorization:'Bearer ' + token,'content-type':'application/json'}, body:'{}'});
  assert.equal((await send('wrong')).status, 401);
  let response = await send(proxy.token);
  assert.equal(response.status, 200); assert.equal(await response.text(), 'data: done\n\n');
  assert.deepEqual(calls, ['Bearer first', 'Bearer second']);
  primaryStatus = 'ok';
  response = await send(proxy.token); assert.equal(response.status, 200); await response.text();
  assert.deepEqual(calls, ['Bearer first', 'Bearer second', 'Bearer first']);
  primaryStatus = 'rate';
  response = await send(proxy.token); assert.equal(response.status, 429); await response.text();
  assert.deepEqual(calls, ['Bearer first', 'Bearer second', 'Bearer first', 'Bearer first']);
});

test('does not replay a network failure', async t => {
  let calls = 0;
  const upstream = http.createServer((req, res) => { calls++; req.socket.destroy(); });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => { upstream.close(); upstream.closeAllConnections(); });
  const endpoint = 'http://127.0.0.1:' + upstream.address().port + '/v1';
  const proxy = await startOpenAIFailover([{key:'first',endpoint},{key:'second',endpoint}]);
  t.after(() => proxy.close());
  const response = await fetch(proxy.endpoint + '/responses', {method:'POST',headers:{authorization:'Bearer ' + proxy.token},body:'{}'});
  assert.equal(response.status, 502); assert.equal(calls, 1);
});


test('all documented billing and spending limits fail over without treating rate limits as quota', async t => {
  let code = ''; const calls = [];
  const upstream = http.createServer(async (req,res) => {
    for await (const _ of req) {}
    calls.push(req.headers.authorization);
    if (req.headers.authorization === 'Bearer first') {
      res.writeHead(429, {'content-type':'application/json'});
      return res.end(JSON.stringify({error:{code,type:'insufficient_quota'}}));
    }
    res.writeHead(200).end('ok');
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => {upstream.close(); upstream.closeAllConnections();});
  const endpoint='http://127.0.0.1:'+upstream.address().port+'/v1';
  const proxy=await startOpenAIFailover([{key:'first',endpoint},{key:'second',endpoint}]);
  t.after(() => proxy.close());
  const send=()=>fetch(proxy.endpoint+'/responses',{method:'POST',headers:{authorization:'Bearer '+proxy.token},body:'{}'});
  for (code of ['insufficient_quota','credit_balance_exhausted','organization_spend_limit_exceeded','project_spend_limit_exceeded','api_key_spend_limit_exceeded','organization_usage_limit_exceeded']) {
    const before=calls.length, response=await send();
    assert.equal(response.status,200,code); await response.text();
    assert.deepEqual(calls.slice(before),['Bearer first','Bearer second'],code);
  }
  code='rate_limit_exceeded';
  const before=calls.length, response=await send();
  assert.equal(response.status,429); await response.text();
  assert.deepEqual(calls.slice(before),['Bearer first']);
});
