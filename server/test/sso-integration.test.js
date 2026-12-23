'use strict';
// Optional staged test against the actual shared SSO source, using fixture keys
// and a local-only backend. It never starts a real member service.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),net=require('node:net'),http=require('node:http'),crypto=require('node:crypto');
const {spawn,execFileSync}=require('node:child_process');
const {once}=require('node:events');
const {setTimeout:delay}=require('node:timers/promises');
const source=process.env.THECAST_SSO_SOURCE_DIR, binary=path.resolve(__dirname,'../thecast-memory');

test('staged shared SSO uses Rust verification and policy for owner and member sessions', {skip:!source||!fs.existsSync(binary),timeout:20000}, async t=>{
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'thecast-sso-stage-')),socket=path.join(tmp,'engine.sock');
  const key='fixture-sso-secret',owner='owner@example.test',member='member@example.test';
  let s=fs.readFileSync(path.join(source,'server.js'),'utf8');
  function replaceExactly(from,to){assert.equal(s.split(from).length,2,'unexpected SSO source layout');s=s.replace(from,to);}
  replaceExactly('const signed = verifyCookie(cookies[COOKIE], true);',"const signed = await require('./opencode-sso-rust').verify(cookies[COOKIE], SECRET, APP_IDLE_MS, OPENCODE_TTL_MS, v => verifyCookie(v, true));");
  replaceExactly("let socket = '/run/user/' + process.getuid() + '/thecast-opencode/engine.sock';",'let socket = '+JSON.stringify(socket)+';');
  replaceExactly("server.listen(PORT, '0.0.0.0',", "server.listen(PORT, '127.0.0.1',");
  fs.writeFileSync(path.join(tmp,'server.js'),s);
  fs.copyFileSync(path.join(source,'inject-html.js'),path.join(tmp,'inject-html.js'));
  fs.symlinkSync(path.join(source,'node_modules'),path.join(tmp,'node_modules'),'dir');
  fs.writeFileSync(path.join(tmp,'sso.secret'),key,{mode:0o600});
  fs.writeFileSync(path.join(tmp,'admin.json'),JSON.stringify({email:owner}));
  fs.writeFileSync(path.join(tmp,'cast-admin.js'),`module.exports={validMember:v=>typeof v==='string'&&/^[a-f0-9]{32}$/.test(v),memberSocket:async()=>${JSON.stringify(socket)},verifyAdmin:async()=>null};`);
  for(const [src,dest] of [['gateway.js','opencode-gateway.js'],['sso-rust.js','opencode-sso-rust.js']]){
    let code=fs.readFileSync(path.resolve(__dirname,'..',src),'utf8');
    const expression=src==='gateway.js'?"path.join(os.homedir(), '.local/opt/thecast-opencode/thecast-memory')":"path.join(os.homedir(),'.local/opt/thecast-opencode/thecast-memory')";
    assert.ok(code.includes(expression));code=code.replace(expression,JSON.stringify(binary));fs.writeFileSync(path.join(tmp,dest),code);
  }
  let cookieForwarded=false;
  const backend=http.createServer((req,res)=>{if(req.headers.cookie)cookieForwarded=true;if(req.url==='/opencode/ready'){res.writeHead(204,{'X-Thecast-OpenCode':'ready'}).end();return;}res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({ok:true}));});
  backend.listen(socket);await once(backend,'listening');
  const reserve=net.createServer();reserve.listen(0,'127.0.0.1');await once(reserve,'listening');const port=reserve.address().port;await new Promise(r=>reserve.close(r));
  const child=spawn(process.execPath,[path.join(tmp,'server.js')],{cwd:tmp,env:{PATH:process.env.PATH||'',PORT:String(port),DEEPSEEK_API_KEY:'fixture'},stdio:['ignore','ignore','ignore']});
  t.after(async()=>{child.kill();if(child.exitCode===null)await Promise.race([once(child,'exit'),delay(2000)]);backend.close();backend.closeAllConnections();fs.rmSync(tmp,{recursive:true,force:true});});
  const base='http://127.0.0.1:'+port;
  for(let i=0;i<100;i++){try{await fetch(base+'/__sso/health');break;}catch{await delay(30);if(i===99)throw Error('fixture failed to start');}}
  function sign(data){const p=Buffer.from(JSON.stringify(data)).toString('base64url');return p+'.'+crypto.createHmac('sha256',key).update(p).digest('base64url');}
  const now=Date.now(),ownerCookie='tc_sso='+sign({e:owner,x:now+3600000,ox:now+604800000,activeAt:now});
  const memberCookie='tc_sso='+sign({e:member,x:0,ox:now+604800000,activeAt:now,member:'a'.repeat(32)});
  const headers=cookie=>({'x-forwarded-proto':'https',cookie});
  let r=await fetch(base+'/opencode/ready',{headers:headers(ownerCookie)});assert.equal(r.status,204);
  r=await fetch(base+'/opencode/ready',{headers:headers('tc_sso=invalid')});assert.equal(r.status,401);
  r=await fetch(base+'/opencode/api',{method:'POST',headers:{...headers(memberCookie),origin:'https://llm.blacksmithio.com','content-type':'application/json','x-thecast':'1'},body:'{}'});
  assert.equal(r.status,200);assert.deepEqual(await r.json(),{ok:true});assert.equal(cookieForwarded,false);
  const processes=execFileSync('ps',['-o','args=','--ppid',String(child.pid)],{encoding:'utf8'});
  assert.match(processes,/thecast-memory --sso-verify/);assert.match(processes,/thecast-memory --gateway-policy/);
});
