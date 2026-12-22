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
