'use strict';

// Mounted by the existing SSO gateway AFTER verifyCookie. One owner per workspace.
// Never forward SSO cookies, API keys, arbitrary paths or client-supplied identity.
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const defaultSocket = '/run/thecast-opencode/engine.sock';
const defaultHelper = path.join(os.homedir(), '.local/opt/thecast-opencode/thecast-memory');
const policies = new Map();

// This is the previous policy, retained only for safe startup and helper failure.
function existingPolicy(input) {
  const {method,path:pathname,sessionEmail,owner,origin,contentType,thecast} = input;
  const page = pathname === '/opencode' || pathname === '/opencode/';
  if (!sessionEmail) return {status:page && method === 'GET' ? 302 : 401,
    ...(owner && pathname === '/opencode/ready' ? {login:true} : {}),
    ...(page && method === 'GET' ? {location:'/__sso/login?next=%2Fopencode%2F'} : {})};
  if (!owner || sessionEmail !== owner) return {status:403,ownerDenied:true};
  if (pathname === '/opencode') return {status:302,location:'/opencode/'};
  const api = pathname === '/opencode/api';
  if (api && (origin !== 'https://llm.blacksmithio.com' || contentType !== 'application/json' || thecast !== '1')) return {status:403};
  if (method !== (api ? 'POST' : 'GET')) return {status:405};
  return {status:0};
}

function createPolicy(helper) {
  let worker, next=0, retryAfter=0;
  function start() {
    const child=spawn(helper,['--gateway-policy'], {stdio:['pipe','pipe','ignore'],env:{PATH:process.env.PATH || ''}});
    child.unref(); child.stdin.unref?.(); child.stdout.unref?.();
    const state={child,pending:new Map(),alive:true}; worker=state;
    const lines=createInterface({input:child.stdout,crlfDelay:Infinity});
    function fail() {
      if (!state.alive) return;
      state.alive=false; if(worker===state)worker=undefined; retryAfter=Date.now()+5000;
      lines.close();child.kill();
      for(const item of state.pending.values()){clearTimeout(item.timer);item.resolve(null);}
      state.pending.clear();
    }
    lines.on('line',line=>{
      try {
        if(line.length>65536) throw Error('oversized');
        const result=JSON.parse(line), item=state.pending.get(result.id);
        if(!item || ![0,302,401,403,405].includes(result.status) ||
          result.status===302 && !['/opencode/','/__sso/login?next=%2Fopencode%2F'].includes(result.location) ||
          result.ownerDenied && result.status!==403 || result.login && result.status!==401) throw Error('invalid');
        state.pending.delete(result.id);clearTimeout(item.timer);item.resolve(result);
      } catch { fail(); }
    });
    child.once('error',fail);child.once('exit',fail);child.stdin.on('error',fail);
    state.fail=fail;return state;
  }
  return input => {
    if(Date.now()<retryAfter) return Promise.resolve(null);
    const state=worker || start();
    if(state.pending.size>=200) return Promise.resolve(null);
    return new Promise(resolve=>{
      const id=next=(next+1)%1_000_000_000;
      const timer=setTimeout(()=>state.fail(),1000);
      state.pending.set(id,{resolve,timer});
      state.child.stdin.write(JSON.stringify({...input,id})+'\n');
    });
  };
}
async function decide(input,helper) {
  if (![input.method,input.path,input.sessionEmail,input.owner,input.origin,input.contentType,input.thecast].every(v=>v==null||typeof v==='string')) return existingPolicy(input);
  if (!policies.has(helper)) policies.set(helper,createPolicy(helper));
  return await policies.get(helper)(input) || existingPolicy(input);
}

async function gateway(req, res, pathname, session, owner, socketPath = defaultSocket, helper = defaultHelper) {
  res.setHeader('Cache-Control', 'no-store');
  const policy=await decide({method:req.method,path:pathname,sessionEmail:session?.e,owner,
    origin:req.headers.origin,contentType:req.headers['content-type'],thecast:req.headers['x-thecast']},helper);
  if (res.destroyed) return;
  if (policy.login) res.setHeader('X-Thecast-OpenCode','login');
  if (policy.status === 302) { res.writeHead(302,{Location:policy.location});return res.end(); }
  if (policy.status) {
    if(policy.ownerDenied) { res.writeHead(403,{'Content-Type':'text/plain; charset=utf-8'});return res.end('OpenCode 접근 권한이 없습니다.'); }
    res.writeHead(policy.status);return res.end();
  }
  const api=pathname==='/opencode/api';
  const upstream = http.request({
    socketPath, method:req.method, path:pathname,
    headers:api ? {'content-type':'application/json'} : {}, timeout:45000
  }, response => {
    res.writeHead(response.statusCode, response.headers);
    response.on('error', () => res.destroy());
    response.pipe(res);
  });
  res.once('close', () => upstream.destroy());
  upstream.on('timeout', () => upstream.destroy());
  upstream.on('error', () => {
    if (!res.headersSent) res.writeHead(503);
    res.end('OpenCode 서버에 연결할 수 없습니다.');
  });
  req.pipe(upstream);
}

module.exports = gateway;
