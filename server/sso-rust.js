'use strict';

// The existing SSO process supplies its signing key through a private pipe.
// Cookies and keys never appear in arguments, environment variables or logs.
const os=require('node:os');
const path=require('node:path');
const {spawn}=require('node:child_process');
const {createInterface}=require('node:readline');
const defaultHelper=path.join(os.homedir(),'.local/opt/thecast-opencode/thecast-memory');

function createVerifier(secret,idleMs,ttlMs,fallback,helper=defaultHelper) {
  let worker, retryAfter=0, next=0;
  function start(){
    const child=spawn(helper,['--sso-verify'],{stdio:['pipe','pipe','ignore'],env:{PATH:process.env.PATH||''},windowsHide:true});
    child.unref();child.stdin.unref?.();child.stdout.unref?.();
    const state={child,pending:new Map(),alive:true,ready:false};worker=state;
    const lines=createInterface({input:child.stdout,crlfDelay:Infinity});
    function fail(){
      if(!state.alive)return;state.alive=false;if(worker===state)worker=undefined;retryAfter=Date.now()+5000;
      lines.close();child.kill();for(const item of state.pending.values()){clearTimeout(item.timer);item.resolve({failed:true});}state.pending.clear();
    }
    lines.on('line',line=>{
      try{
        if(line.length>65536)throw Error('oversized');
        const msg=JSON.parse(line);
        if(!state.ready){if(msg.ready!==true)throw Error('invalid');state.ready=true;return;}
        const item=state.pending.get(msg.id);if(!item||!(msg.sessionJson===null||typeof msg.sessionJson==='string'))throw Error('invalid');
        const session=msg.sessionJson===null?null:JSON.parse(msg.sessionJson);
        if(session!==null&&(typeof session!=='object'||Array.isArray(session)))throw Error('invalid');
        state.pending.delete(msg.id);clearTimeout(item.timer);item.resolve({session});
      }catch{fail();}
    });
    child.once('error',fail);child.once('exit',fail);child.stdin.on('error',fail);state.fail=fail;
    child.stdin.write(JSON.stringify({secret,idleMs,ttlMs})+'\n');return state;
  }
  return async cookie=>{
    if(!cookie)return null;
    if(typeof cookie!=='string'||cookie.length>50000||Date.now()<retryAfter)return fallback(cookie);
    const state=worker||start();
    if(state.pending.size>=200)return fallback(cookie);
    const result=await new Promise(resolve=>{
      const id=next=(next+1)%1_000_000_000,timer=setTimeout(state.fail,2000);
      state.pending.set(id,{resolve,timer});state.child.stdin.write(JSON.stringify({id,cookie})+'\n');
    });
    return result.failed?fallback(cookie):result.session;
  };
}
module.exports={createVerifier};

let shared;
module.exports.verify=(cookie,secret,idleMs,ttlMs,fallback)=>{
  shared ||= createVerifier(secret,idleMs,ttlMs,fallback);
  return shared(cookie);
};
