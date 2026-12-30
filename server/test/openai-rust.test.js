'use strict';
const { test }=require('node:test');
const assert=require('node:assert/strict');
const http=require('node:http');
const https=require('node:https');
const {once}=require('node:events');
const {execFileSync}=require('node:child_process');
const os=require('node:os');
const {setTimeout:delay}=require('node:timers/promises');
const fs=require('node:fs');
const path=require('node:path');
const {startOpenAIFailover}=require('../openai-failover');
const binary=path.resolve(__dirname,'../thecast-memory');

async function fixture(t,opts={}){
  const calls=[],mode={first:'ok',second:'ok'};let hold,release;let closed=0;
  const upstream=http.createServer(async(req,res)=>{
    for await(const _ of req){}
    const key=req.headers.authorization?.slice(7);calls.push(key);
    if(mode[key]==='disconnect'){req.socket.destroy();return;}
    if(mode[key]==='redirect'){res.writeHead(302,{location:'http://example.test/'}).end();return;}
    if(mode[key]==='hold-headers'){res.once('close',()=>closed++);await hold; if(!res.destroyed)res.end('late');return;}
    if(mode[key]==='hold-stream'){res.once('close',()=>closed++);res.writeHead(200,{'content-type':'text/event-stream'});res.write('data: first\n\n');await hold;if(!res.destroyed)res.end('data: last\n\n');return;}
    if(mode[key]?.startsWith('stream-')){res.writeHead(200,{'content-type':'text/event-stream'});res.end('data: '+JSON.stringify({type:'response.created',response:{}})+'\n\ndata: '+JSON.stringify({type:'error',error:{code:mode[key].slice(7)}})+'\n\n');return;}
    if(mode[key]==='quota-surrogate'){res.writeHead(429,{'content-type':'application/json'}).end(JSON.stringify({error:{code:'insufficient_quota',message:'\ud800'}}));return;}
    if(mode[key]!=='ok'){res.writeHead(429,{'content-type':'application/json','retry-after':'17','x-request-id':'fixture'});res.end(JSON.stringify({error:{code:mode[key]}}));return;}
    res.writeHead(200,{'content-type':'text/event-stream','x-request-id':'fixture'});res.end('data: done\n\n');
  });
  upstream.listen(0,'127.0.0.1');await once(upstream,'listening');
  let child;const endpoint='http://127.0.0.1:'+upstream.address().port+'/v1';
  const proxy=await startOpenAIFailover([{key:'first',endpoint,models:opts.first},{key:'second',endpoint,models:opts.second}],{cooldownMs:opts.cooldownMs??1000,onRustStart:p=>{child=p;}});
  assert.equal(proxy.implementation,'rust','Rust must be active, not the fallback');
  t.after(()=>{release?.();proxy.close();upstream.close();upstream.closeAllConnections();});
  const send=(model,extra={})=>fetch(proxy.endpoint+'/responses',{method:'POST',headers:{authorization:'Bearer '+proxy.token,'content-type':'application/json'},body:JSON.stringify(model?{model}:{}),...extra});
  return {calls,mode,send,proxy,child,closed:()=>closed,hold(){hold=new Promise(r=>{release=r;});},release(){release?.();hold=null;release=null;}};
}
test('Rust proxy rotates supported keys, handles confirmed quota and resumes after cooldown', {skip:!fs.existsSync(binary),timeout:15000},async t=>{
  const f=await fixture(t,{first:['shared','first-only'],second:['shared']});
  for(let i=0;i<4;i++){const r=await f.send('shared');assert.equal(r.status,200);assert.equal(r.headers.get('x-request-id'),'fixture');assert.equal(await r.text(),'data: done\n\n');}
  assert.deepEqual(f.calls,['first','second','first','second']);
  f.mode.first='insufficient_quota';let r=await f.send('shared');assert.equal(r.status,200);await r.text();
  r=await f.send('shared');assert.equal(r.status,200);await r.text();
  assert.deepEqual(f.calls.slice(-3),['first','second','second']);
  r=await f.send('first-only');assert.equal(r.status,429);await r.text();
  f.mode.first='ok';await delay(1100);r=await f.send('shared');assert.equal(r.status,200);await r.text();
  assert.equal(f.calls.at(-1),'first');
  const unauthorized=await fetch(f.proxy.endpoint+'/responses',{method:'POST',headers:{authorization:'Bearer wrong'},body:'{}'});assert.equal(unauthorized.status,401);
});
test('Rust proxy never replays transient errors or redirects and preserves SSE cancellation', {skip:!fs.existsSync(binary),timeout:15000},async t=>{
  const f=await fixture(t);f.mode.first='rate_limit_exceeded';let r=await f.send();assert.equal(r.status,429);assert.equal(r.headers.get('retry-after'),'17');await r.text();assert.deepEqual(f.calls,['first']);
  f.mode.second='redirect';r=await f.send();assert.equal(r.status,502);await r.text();assert.deepEqual(f.calls,['first','second']);
  f.mode.first='hold-stream';f.hold();const controller=new AbortController();r=await f.send(undefined,{signal:controller.signal});assert.equal(r.status,200);const reader=r.body.getReader();const chunk=await reader.read();assert.match(new TextDecoder().decode(chunk.value),/data: first/);controller.abort();
  for(let i=0;i<100&&!f.closed();i++)await delay(20);
  assert.ok(f.closed(),'upstream stream is cancelled when client disconnects');assert.deepEqual(f.calls,['first','second','first']);f.release();
});
test('Rust proxy cancels an upstream request before headers and never replays it', {skip:!fs.existsSync(binary),timeout:10000},async t=>{
  const f=await fixture(t);f.mode.first='hold-headers';f.hold();const controller=new AbortController();const pending=f.send(undefined,{signal:controller.signal}).catch(()=>null);
  for(let i=0;i<100&&!f.calls.length;i++)await delay(10);
  assert.deepEqual(f.calls,['first']);controller.abort();await pending;
  for(let i=0;i<100&&!f.closed();i++)await delay(20);
  assert.ok(f.closed(),'upstream request is cancelled even before response headers');assert.deepEqual(f.calls,['first']);f.release();
});
test('subsequent requests use the safe fallback after Rust exits without replay', {skip:!fs.existsSync(binary),timeout:10000},async t=>{
  const f=await fixture(t);f.child.kill();await once(f.child,'exit');
  const response=await f.send();assert.equal(response.status,200);await response.text();assert.deepEqual(f.calls,['first']);
});
test('Rust proxy distributes concurrent requests and allows only one recovery probe', {skip:!fs.existsSync(binary),timeout:15000},async t=>{
  const f=await fixture(t,{cooldownMs:1000});
  await Promise.all(Array.from({length:20},async()=>{const r=await f.send();assert.equal(r.status,200);await r.text();}));
  assert.equal(f.calls.filter(k=>k==='first').length,10);assert.equal(f.calls.filter(k=>k==='second').length,10);
  f.mode.first='insufficient_quota';let r=await f.send();assert.equal(r.status,200);await r.text();
  assert.deepEqual(f.calls.slice(-2),['first','second']);
  f.mode.first='hold-headers';f.hold();await delay(1100);
  const probing=f.send();for(let i=0;i<100&&f.calls.at(-1)!=='first';i++)await delay(10);
  r=await f.send();assert.equal(r.status,200);await r.text();assert.deepEqual(f.calls.slice(-2),['first','second']);
  f.release();r=await probing;assert.equal(r.status,200);await r.text();
});
test('both exhausted accounts return quota without extra retries; disconnect is never replayed', {skip:!fs.existsSync(binary),timeout:15000},async t=>{
  const f=await fixture(t,{cooldownMs:1000});f.mode.first='project_spend_limit_exceeded';f.mode.second='credit_balance_exhausted';
  let r=await f.send();assert.equal(r.status,429);assert.equal((await r.json()).error.code,'credit_balance_exhausted');
  r=await f.send();assert.equal(r.status,429);await r.text();assert.deepEqual(f.calls,['first','second']);
  await delay(1100);f.mode.first='disconnect';r=await f.send();assert.equal(r.status,502);await r.text();assert.deepEqual(f.calls,['first','second','first']);
});
test('Rust proxy validates HTTPS using the configured system trust store', {skip:!fs.existsSync(binary),timeout:15000},async t=>{
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'thecast-tls-fixture-'));
  const key=path.join(tmp,'key.pem'), cert=path.join(tmp,'cert.pem'), ca=path.join(tmp,'ca.pem'), caKey=path.join(tmp,'ca-key.pem'), csr=path.join(tmp,'req.pem'), ext=path.join(tmp,'ext.cnf');
  execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-keyout',caKey,'-out',ca,'-subj','/CN=Local Test CA','-days','1','-addext','basicConstraints=critical,CA:TRUE'],{stdio:'ignore'});
  execFileSync('openssl',['req','-newkey','rsa:2048','-nodes','-keyout',key,'-out',csr,'-subj','/CN=127.0.0.1'],{stdio:'ignore'});
  fs.writeFileSync(ext,'basicConstraints=critical,CA:FALSE\nsubjectAltName=IP:127.0.0.1\n');
  execFileSync('openssl',['x509','-req','-in',csr,'-CA',ca,'-CAkey',caKey,'-CAcreateserial','-out',cert,'-days','1','-extfile',ext],{stdio:'ignore'});
  const server=https.createServer({key:fs.readFileSync(key),cert:fs.readFileSync(cert)},async(req,res)=>{for await(const _ of req){}res.writeHead(200,{'content-type':'text/event-stream'});res.end('data: secure\n\n');});
  server.listen(0,'127.0.0.1');await once(server,'listening');
  const old=process.env.SSL_CERT_FILE;process.env.SSL_CERT_FILE=ca;
  let proxy;
  try {proxy=await startOpenAIFailover([{key:'fixture',endpoint:'https://127.0.0.1:'+server.address().port+'/v1'}]);}
  finally {if(old===undefined)delete process.env.SSL_CERT_FILE;else process.env.SSL_CERT_FILE=old;}
  t.after(()=>{proxy.close();server.close();server.closeAllConnections();fs.rmSync(tmp,{recursive:true,force:true});});
  assert.equal(proxy.implementation,'rust');
  const r=await fetch(proxy.endpoint+'/responses',{method:'POST',headers:{authorization:'Bearer '+proxy.token,'content-type':'application/json'},body:'{}'});
  assert.equal(r.status,200);assert.equal(await r.text(),'data: secure\n\n');
  // A separately launched worker without the test CA must reject this endpoint.
  const untrusted=await startOpenAIFailover([{key:'fixture',endpoint:'https://127.0.0.1:'+server.address().port+'/v1'}]);
  t.after(()=>untrusted.close());
  assert.equal(untrusted.implementation,'rust');
  const denied=await fetch(untrusted.endpoint+'/responses',{method:'POST',headers:{authorization:'Bearer '+untrusted.token,'content-type':'application/json'},body:'{}'});
  assert.equal(denied.status,502);await denied.text();
  const oldExtra=process.env.NODE_EXTRA_CA_CERTS;process.env.NODE_EXTRA_CA_CERTS=ca;
  let extra;
  try {extra=await startOpenAIFailover([{key:'fixture',endpoint:'https://127.0.0.1:'+server.address().port+'/v1'}]);}
  finally {if(oldExtra===undefined)delete process.env.NODE_EXTRA_CA_CERTS;else process.env.NODE_EXTRA_CA_CERTS=oldExtra;}
  t.after(()=>extra.close());assert.equal(extra.implementation,'rust');
  const accepted=await fetch(extra.endpoint+'/responses',{method:'POST',headers:{authorization:'Bearer '+extra.token,'content-type':'application/json'},body:'{}'});
  assert.equal(accepted.status,200);assert.equal(await accepted.text(),'data: secure\n\n');
});
test('cancelled recovery probe is released and the healthy account remains available', {skip:!fs.existsSync(binary),timeout:15000},async t=>{
  const f=await fixture(t,{cooldownMs:1000});f.mode.first='insufficient_quota';let r=await f.send();assert.equal(r.status,200);await r.text();
  await delay(1100);f.mode.first='hold-headers';f.hold();const controller=new AbortController();const pending=f.send(undefined,{signal:controller.signal}).catch(()=>null);
  for(let i=0;i<100&&f.calls.length<3;i++)await delay(10);assert.deepEqual(f.calls.slice(-1),['first']);
  controller.abort();await pending;for(let i=0;i<100&&!f.closed();i++)await delay(10);assert.ok(f.closed());
  f.mode.first='ok';r=await f.send();assert.equal(r.status,200);await r.text();assert.equal(f.calls.at(-1),'second');f.release();
  await delay(1100);r=await f.send();assert.equal(r.status,200);await r.text();assert.equal(f.calls.at(-1),'first');
});
test('Rust streaming proxy preserves a large attachment request', {skip:!fs.existsSync(binary),timeout:15000},async t=>{
  let received=0;const upstream=http.createServer(async(req,res)=>{for await(const chunk of req)received+=chunk.length;res.writeHead(200,{'content-type':'text/event-stream'}).end('data: done\n\n');});
  upstream.listen(0,'127.0.0.1');await once(upstream,'listening');
  const endpoint='http://127.0.0.1:'+upstream.address().port+'/v1';
  const proxy=await startOpenAIFailover([{key:'first',endpoint},{key:'second',endpoint}]);
  t.after(()=>{proxy.close();upstream.close();upstream.closeAllConnections();});assert.equal(proxy.implementation,'rust');
  const body=JSON.stringify({model:'fixture',input:'A'.repeat(8*1024*1024)});
  const r=await fetch(proxy.endpoint+'/responses',{method:'POST',headers:{authorization:'Bearer '+proxy.token,'content-type':'application/json'},body});
  assert.equal(r.status,200);assert.equal(await r.text(),'data: done\n\n');assert.equal(received,Buffer.byteLength(body));
});
test('Rust proxy preserves model eligibility and quota handling with unusual UTF-16 message data', {skip:!fs.existsSync(binary),timeout:10000},async t=>{
  const f=await fixture(t,{first:['first-only','shared'],second:['second-only','shared']});
  let r=await f.send('first-only');assert.equal(r.status,200);await r.text();
  r=await f.send(undefined,{body:JSON.stringify({model:'first-only',input:'\ud800'})});assert.equal(r.status,200);await r.text();
  assert.deepEqual(f.calls,['first','first']);
  f.mode.second='quota-surrogate';r=await f.send('shared');assert.equal(r.status,200);await r.text();
  assert.deepEqual(f.calls.slice(-2),['second','first']);
});

test('Rust proxy fails over when quota arrives inside an SSE stream', {skip:!fs.existsSync(binary),timeout:10000},async t=>{
  const f=await fixture(t);f.mode.first='stream-credit_balance_exhausted';
  const r=await f.send();assert.equal(r.status,200);assert.equal(await r.text(),'data: done\n\n');
  assert.deepEqual(f.calls,['first','second']);
  const next=await f.send();assert.equal(next.status,200);await next.text();
  assert.equal(f.calls.at(-1),'second');
});
