'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {patch,reconcile}=require('../sso-prestart');
const original=`const SECRET='test'; const APP_IDLE_MS=1; const OPENCODE_TTL_MS=1;
function verifyCookie(){}
async function route(p,cookies,COOKIE,isHttps,req,castAdmin){
  if (p === '/opencode' || p.startsWith('/opencode/')) {
    const signed = verifyCookie(cookies[COOKIE], true);
    const member = isHttps(req) && castAdmin.validMember(signed?.member);
    return member;
  }
}
`;
function setup(t){const root=fs.mkdtempSync(path.join(os.tmpdir(),'sso-prestart-')),ssoDir=path.join(root,'sso'),appDir=path.join(root,'app'),stateDir=path.join(root,'state');fs.mkdirSync(ssoDir);fs.mkdirSync(appDir);fs.writeFileSync(path.join(ssoDir,'server.js'),original);fs.writeFileSync(path.join(appDir,'gateway.js'),'module.exports = 1;');fs.writeFileSync(path.join(appDir,'sso-rust.js'),'module.exports = 2;');t.after(()=>fs.rmSync(root,{recursive:true,force:true}));return{ssoDir,appDir,stateDir};}
test('prestart patches known source and is idempotent on redeployment',t=>{const f=setup(t);assert.equal(reconcile(f),3);assert.match(fs.readFileSync(path.join(f.ssoDir,'server.js'),'utf8'),/opencode-sso-rust/);assert.equal(reconcile(f),0);fs.writeFileSync(path.join(f.ssoDir,'server.js'),original+'\n// another app\n');assert.equal(reconcile(f),1);assert.match(fs.readFileSync(path.join(f.ssoDir,'server.js'),'utf8'),/another app/);});
test('unrecognized changes and invalid syntax are left untouched',t=>{const f=setup(t);reconcile(f);const gateway=path.join(f.ssoDir,'opencode-gateway.js'),server=path.join(f.ssoDir,'server.js');fs.writeFileSync(gateway,'// custom');fs.writeFileSync(server,original);assert.throws(()=>reconcile(f),/unrecognized/);assert.equal(fs.readFileSync(server,'utf8'),original);fs.copyFileSync(path.join(f.appDir,'gateway.js'),gateway);fs.writeFileSync(server,original+'\n}');assert.throws(()=>reconcile(f),/syntax/);assert.equal(fs.readFileSync(server,'utf8'),original+'\n}');});
test('only known route is patched',()=>{assert.deepEqual(patch(patch(Buffer.from(original))),patch(Buffer.from(original)));assert.throws(()=>patch(Buffer.from(original.replace('verifyCookie(cookies[COOKIE], true)','verifyOther()'))),/unknown/);});
