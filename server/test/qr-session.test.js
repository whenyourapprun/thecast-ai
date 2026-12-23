'use strict';

// THECAST_SSO_SOURCE points at the staged gateway with both patches applied.
// Evaluate only the QR/login handlers, using a fresh test secret and no network.
const test = require('node:test');
const fs = require('node:fs');
const vm = require('node:vm');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');

test('QR lifetime is scoped to HTTPS OpenCode and the approved owner', {
  skip:process.env.THECAST_SSO_SOURCE ? false : 'run with staged SSO source on the gateway'
}, async () => {
  const src = fs.readFileSync(process.env.THECAST_SSO_SOURCE, 'utf8');
  const read = (from,to) => {
    const start = src.indexOf(from);
    const end = src.indexOf(to, start + 1);
    assert.ok(start >= 0 && end > start, 'unexpected SSO source layout: ' + from);
    return src.slice(start,end);
  };
  const constants = ['COOKIE','TTL_MS','OPENCODE_TTL_MS','APP_IDLE_MS'].map(name => read('const ' + name + ' = ', '\n')).join('\n');
  const owner = 'owner@example.test';
  let now = Date.now(), email = owner;
  const run = vm.runInNewContext([
    constants,
    read('const b64url = ', '\n'),
    read('function sign(email,', 'const parseCookies = '),
    read('const parseCookies = ', 'const setCookie = '),
    read('const setCookie = ', '\n'),
    '(async (p, req, res, u) => {',
    read("  if (p === '/__sso/login')", "  if (p === '/__sso/password')"),
    read("  if (p === '/__sso/logout')", "  // 브라우저 캡처"),
    'return sess;',
    '})'
  ].join('\n'), {
    Date:{now:()=>now,parse:Date.parse}, Buffer,crypto, SECRET:crypto.randomBytes(32).toString('hex'),
    loadAdmin:()=>({email:owner}), isHttps:req=>req.secure, isLan:()=>false,clientIp:()=>'',LOGIN_PAGE:()=>'',sessions:new Map(),
    readBody:async()=>JSON.stringify({sessionId:'test'}),identity:()=>({email,name:'Test'}),
    castPost:async()=>({status:200,json:{sessionId:'test',qrImageDataUrl:'mock',status:'approved'}}),
    process:{getuid:()=>1}, castAdmin:{validMember:()=>false,verifyAdmin:async()=>null},
    require:name=>{
      if(name==='./opencode-sso-rust')return {verify:(cookie,_secret,_idle,_ttl,fallback)=>fallback(cookie)};
      assert.equal(name,'./opencode-gateway');return (_req,_res,_path,s)=>s;
    }
  });
  const call = async (path, cookie='', next='/opencode/', secure=true, method='POST') => {
    let header,status;
    const result = await run(path, {method,secure,headers:{cookie}},
      {setHeader:(n,v)=>{if(n==='Set-Cookie')header=v;}, writeHead:s=>{status=s;}, end:()=>{}},
      {searchParams:new URLSearchParams({next})});
    return {result,header,status};
  };
  const login = async (target,secure=true) => {
    await call('/__sso/login','',target,secure);
    return (await call('/__sso/qr/poll','',target,secure)).header;
  };
  const full = await login('/opencode/');
  assert.match(full,/HttpOnly; SameSite=Lax; Secure; Max-Age=604800$/);
  let cookie = full.split(';')[0];
  const ordinary = await login('/');
  assert.match(ordinary,/Max-Age=43200$/);
  assert.match(await login('/opencode/',false),/Max-Age=43200$/);
  email = 'other@example.test';
  assert.equal(await login('/opencode/'),undefined);
  assert.equal((await call('/opencode/ready',cookie)).result.e,owner);
  assert.equal((await call('/opencode/',cookie+'x')).result,null);
  assert.match((await call('/__sso/logout',cookie)).header,/Max-Age=0$/);
  const beforeIdleCheck=now;now+=24*3600*1000;
  assert.equal((await call('/opencode/ready',cookie)).result,null);
  now=beforeIdleCheck;
  now += 12*3600*1000;
  assert.equal((await call('/other',cookie)).result,null);
  assert.equal((await call('/opencode/',ordinary.split(';')[0])).result,null);
  // A page visit refreshes the 24-hour idle limit without extending seven days.
  let visit=await call('/opencode/',cookie,'/opencode/',true,'GET');
  assert.equal(visit.result.e,owner);cookie=visit.header.split(';')[0];
  for(let i=0;i<12;i++){
    now+=12*3600*1000;
    visit=await call('/opencode/',cookie,'/opencode/',true,'GET');
    assert.equal(visit.result.e,owner);cookie=visit.header.split(';')[0];
  }
  now+=12*3600*1000;
  assert.equal((await call('/opencode/ready',cookie)).result,null);
});
