'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { discoverOllama, ensureAvailable } = require('../ollama');
const binary=path.resolve(__dirname,'../thecast-memory');

function rust(request) {
  return new Promise((resolve,reject)=>{
    const p=spawn(binary,['--ollama'],{stdio:['pipe','pipe','ignore']});let out='';
    p.stdout.on('data',c=>out+=c);p.once('error',reject);
    p.once('close',code=>{try {if(code)throw new Error('rust failed');resolve(JSON.parse(out).result);}catch(e){reject(e);}});
    p.stdin.end(JSON.stringify(request));
  });
}
test('Rust discovers only local permitted models with the same capabilities', {skip:!fs.existsSync(binary),timeout:20000}, async t=>{
  const requests=[];
  const server=http.createServer(async(req,res)=>{
    let body='';for await(const c of req)body+=c;
    requests.push({url:req.url,auth:!!req.headers.authorization,agent:req.headers['user-agent']});
    if(req.url==='/api/tags') return res.end(JSON.stringify({models:[
      {name:'team/text:8b'}, {name:'test:latest'}, {name:'remote:cloud'}, {name:'bad/name:cloud'},
      {name:'remote:latest',remote_host:'remote'}, {name:'vector:latest'}, {name:'../bad'}, {name:'__proto__'}
    ]}));
    if(req.url==='/api/show') {
      const name=JSON.parse(body).model;
      return res.end(JSON.stringify({capabilities:name==='vector:latest'?['embedding']:name==='test:latest'?['completion','tools','vision']:['completion'],parameters:'num_ctx 32768'}));
    }
    res.writeHead(404).end();
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(()=>{server.close();server.closeAllConnections();});
  const origin='http://127.0.0.1:'+server.address().port;
  const data=await rust({action:'discover',origin});
  assert.deepEqual(Object.keys(data.models).sort(),['team/text:8b','test:latest']);
  assert.deepEqual(data.models['test:latest'].modalities.input,['text','image']);
  assert.equal(data.models['test:latest'].tool_call,true);
  assert.deepEqual(data.models['team/text:8b'].limit,{context:32768,output:8192});
  assert.equal(await rust({action:'available',origin,id:'test:latest'}),true);
  assert.equal(await rust({action:'available',origin,id:'remote:cloud'}),false);
  await assert.rejects(rust({action:'discover',origin:'http://example.com:11434'}));
  const start=requests.length;
  const actual=await discoverOllama(origin);
  assert.deepEqual(actual,data);
  assert.ok(requests.slice(start).every(r=>!r.auth && r.agent!=='node'),'actual discovery uses the credential-free Rust path');
  await ensureAvailable(actual,'test:latest');
  await assert.rejects(ensureAvailable(actual,'remote:cloud'),/로컬 Ollama/);
});

test('Rust discovery never follows redirects to another endpoint', {skip:!fs.existsSync(binary),timeout:10000}, async t=>{
  let redirected=0;
  const target=http.createServer((_req,res)=>{redirected++;res.end('{}');});
  target.listen(0,'127.0.0.1');await once(target,'listening');
  const redirect=http.createServer((_req,res)=>{res.writeHead(302,{location:'http://127.0.0.1:'+target.address().port+'/'}).end();});
  redirect.listen(0,'127.0.0.1');await once(redirect,'listening');
  t.after(()=>{redirect.close();redirect.closeAllConnections();target.close();target.closeAllConnections();});
  const result=await rust({action:'discover',origin:'http://127.0.0.1:'+redirect.address().port});
  assert.deepEqual(result.models,{}); assert.equal(redirected,0);
});

test('missing Rust binary retains the existing local discovery fallback', {timeout:10000}, async t=>{
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'thecast-ollama-fallback-'));
  fs.copyFileSync(path.join(__dirname,'../ollama.js'),path.join(directory,'ollama.js'));
  const fallback=require(path.join(directory,'ollama.js'));
  const server=http.createServer(async(req,res)=>{
    for await(const _ of req) { /* drain */ }
    if(req.url==='/api/tags') return res.end(JSON.stringify({models:[{name:'local:latest'}]}));
    if(req.url==='/api/show') return res.end(JSON.stringify({capabilities:['completion'],parameters:'num_ctx 4096'}));
    res.writeHead(404).end();
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(()=>{server.close();server.closeAllConnections();fs.rmSync(directory,{recursive:true,force:true});});
  const origin='http://127.0.0.1:'+server.address().port;
  const result=await fallback.discoverOllama(origin);
  assert.equal(result.models['local:latest'].limit.context,4096);
  await fallback.ensureAvailable(result,'local:latest');
});
