'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const http = require('node:http');
const gateway = require('../gateway');
const { createServer } = require('../index');

test('gateway enforces owner and origin, strips cookies and supports events over a Unix socket', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-'));
  const socket = path.join(tmp, 'api.sock');
  let owner = 'owner@example.test';
  let session = null;
  let receivedCookie;
  const backend = createServer({
    async call(action) { return action; },
    async watch(_signal, notify) { notify('ses_test'); }
  });
  backend.on('request', req => { receivedCookie = req.headers.cookie; });
  const helper = path.resolve(__dirname, '../thecast-memory');
  const proxy = http.createServer((req,res) => gateway(req, res, req.url, session, owner, socket, helper));
  t.after(() => {
    for (const server of [backend, proxy]) { server.close(); server.closeAllConnections(); }
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  backend.listen(socket);
  await once(backend, 'listening');
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  const base = 'http://127.0.0.1:' + proxy.address().port + '/opencode/';
  const get = path => fetch(base + path, { redirect: 'manual' });
  const post = origin => fetch(base + 'api', { method: 'POST', headers: {
    'content-type':'application/json', 'x-thecast':'1', origin, cookie:'test=private'
  }, body: JSON.stringify({ action:'list' }) });
  assert.equal((await get('')).headers.get('location'), '/__sso/login?next=%2Fopencode%2F');
  assert.equal((await get('events')).status, 401);
  assert.equal((await get('ready')).headers.get('x-thecast-opencode'), 'login');
  session = { e:'other@example.test' };
  assert.equal((await get('')).status, 403);
  session = { e: owner };
  owner = '';
  assert.equal((await get('')).status, 403);
  owner = session.e;
  assert.equal((await get('api')).status, 403);
  assert.equal((await post('https://example.test')).status, 403);
  assert.deepEqual(await (await post('https://llm.blacksmithio.com')).json(), {result:'list'});
  assert.equal(receivedCookie, undefined);
  const readiness = await get('ready');
  assert.equal(readiness.status, 204);
  assert.equal(readiness.headers.get('x-thecast-opencode'), 'ready');
  for (const asset of ['', 'app.css', 'app.js', 'markdown.js']) assert.equal((await get(asset)).status, 200);
  assert.equal((await get('engine.js')).status, 404);
  assert.match(await (await get('events')).text(), /data: ses_test/);
});

test('history transport resends changed prefixes after a tool update or compaction', () => {
  const { compactHistory } = require('../index');
  const a = { text:'message' }, b = { text:'reply' }, c = { text:'follow-up' };
  const first = compactHistory({ messages:[a,b] });
  assert.equal(first.offset, 0);
  const next = compactHistory({ messages:[a,b,c] }, first.known);
  assert.equal(next.offset, 1);
  assert.deepEqual(next.messages, [b,c]);
  const edit = compactHistory({ messages:[a,{ text:'edited' },c] }, next.known);
  assert.equal(edit.offset, 0);
  assert.equal(compactHistory({ messages:[c] }, edit.known).offset, 0);
});

test('Rust gateway policy matches the prior fallback for owner, origin and methods', {skip:!fs.existsSync(path.resolve(__dirname,'../thecast-memory')),timeout:15000}, async t=>{
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'tc-policy-'));
  const socket=path.join(tmp,'s.sock');let session=null,owner='owner@example.test';
  const backend=http.createServer((_q,res)=>res.end('ok'));
  backend.listen(socket);await once(backend,'listening');
  const serve=helper=>http.createServer((req,res)=>gateway(req,res,req.url,session,owner,socket,helper));
  const a=serve(path.resolve(__dirname,'../thecast-memory')),b=serve(path.join(tmp,'missing'));
  a.listen(0,'127.0.0.1');b.listen(0,'127.0.0.1');await Promise.all([once(a,'listening'),once(b,'listening')]);
  t.after(()=>{for(const s of [a,b,backend]){s.close();s.closeAllConnections();}fs.rmSync(tmp,{recursive:true,force:true});});
  const fixtures=[
    [null,owner,'GET','/opencode/'],[null,owner,'GET','/opencode/ready'],
    [{e:'other'},owner,'GET','/opencode/'],[{e:owner},'','GET','/opencode/'],
    [{e:owner},owner,'GET','/opencode'],[{e:owner},owner,'GET','/opencode/app.js'],
    [{e:owner},owner,'POST','/opencode/ready'],[{e:owner},owner,'POST','/opencode/api'],
    [{e:owner},owner,'GET','/opencode/api'],[{e:owner},owner,'POST','/opencode/api',true]
  ];
  for(const [s,o,method,route,valid] of fixtures){
    session=s;owner=o;
    const headers=valid?{origin:'https://llm.blacksmithio.com','content-type':'application/json','x-thecast':'1'}:{};
    const get=async server=>{const r=await fetch('http://127.0.0.1:'+server.address().port+route,{method,headers,redirect:'manual',...(method==='POST'?{body:'{}'}:{})});return {status:r.status,location:r.headers.get('location'),login:r.headers.get('x-thecast-opencode'),text:await r.text()};};
    assert.deepEqual(await get(a),await get(b),method+' '+route);
  }
});

test('Rust gateway keeps concurrent owner decisions isolated', {skip:!fs.existsSync(path.resolve(__dirname,'../thecast-memory')),timeout:10000},async t=>{
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'tc-policy-concurrent-')),socket=path.join(tmp,'s.sock');
  const backend=http.createServer((_req,res)=>res.writeHead(204).end());backend.listen(socket);await once(backend,'listening');
  const server=http.createServer((req,res)=>gateway(req,res,req.url,{e:req.headers['x-test-user']},'owner',socket,path.resolve(__dirname,'../thecast-memory')));
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(()=>{server.close();server.closeAllConnections();backend.close();backend.closeAllConnections();fs.rmSync(tmp,{recursive:true,force:true});});
  const base='http://127.0.0.1:'+server.address().port;
  const replies=await Promise.all(Array.from({length:80},(_,i)=>fetch(base+'/opencode/ready',{headers:{'x-test-user':i%2?'other':'owner'}})));
  for(let i=0;i<replies.length;i++)assert.equal(replies[i].status,i%2?403:204);
});
