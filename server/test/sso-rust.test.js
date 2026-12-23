'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const crypto=require('node:crypto');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {createVerifier}=require('../sso-rust');
const binary=path.resolve(__dirname,'../thecast-memory');

function sign(data,secret){const payload=Buffer.from(JSON.stringify(data)).toString('base64url');return payload+'.'+crypto.createHmac('sha256',secret).update(payload).digest('base64url');}
function reference(cookie,secret,idle,ttl){
  if(!cookie)return null;const pos=cookie.lastIndexOf('.');if(pos<0)return null;
  const payload=cookie.slice(0,pos),mac=cookie.slice(pos+1),expected=crypto.createHmac('sha256',secret).update(payload).digest('base64url');
  if(mac.length!==expected.length||!crypto.timingSafeEqual(Buffer.from(mac),Buffer.from(expected)))return null;
  try {const d=JSON.parse(Buffer.from(payload,'base64url').toString()), expiry=d.ox?Math.min(d.ox,(d.activeAt??(d.ox-ttl))+idle):d.x;
    return Number.isFinite(expiry)&&expiry>Date.now()&&d.e?d:null;}catch{return null;}
}
test('Rust verifies existing owner and member sessions with matching expiry behavior', {skip:!fs.existsSync(binary),timeout:10000},async()=>{
  const secret='unit-test-key',idle=86400000,ttl=604800000,now=Date.now();let fallback=0;
  const verify=createVerifier(secret,idle,ttl,()=>{fallback++;return null;},binary);
  const cases=[
    {e:'owner@example.test',x:now+3600000},
    {e:'owner@example.test',x:now+3600000,n:'name-\ud800'},
    {e:'member@example.test',x:0,ox:now+ttl,activeAt:now,member:{id:'sample'}},
    {e:'owner@example.test',x:now+3600000,ox:now+ttl},
    {e:'owner@example.test',x:now-1000},
    {e:'owner@example.test',x:now+3600000,ox:now+ttl,activeAt:now-idle-1000},
  ];
  for(const item of cases){const cookie=sign(item,secret);assert.deepEqual(await verify(cookie),reference(cookie,secret,idle,ttl));}
  assert.equal(await verify('not-a-session'),null);assert.equal(await verify(sign(cases[0],'different')),null);
  assert.equal(fallback,0,'valid Rust helper must handle each request');
});
test('missing Rust verifier uses the existing SSO verifier safely', {timeout:10000},async()=>{
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'sso-fallback-'));let calls=0;
  try {const verify=createVerifier('fixture',1,1,()=>{calls++;return {e:'owner'};},path.join(tmp,'missing'));
    assert.deepEqual(await verify('session'),{e:'owner'});assert.equal(calls,1);
  } finally {fs.rmSync(tmp,{recursive:true,force:true});}
});
