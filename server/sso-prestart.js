'use strict';
// Runs as the SSO service user before server.js starts; never logs cookies or secrets.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),crypto=require('node:crypto');
const {spawnSync}=require('node:child_process');
const hash=b=>crypto.createHash('sha256').update(b).digest('hex');
const oldLine='    const signed = verifyCookie(cookies[COOKIE], true);';
const newLine="    const signed = await require('./opencode-sso-rust').verify(cookies[COOKIE], SECRET, APP_IDLE_MS, OPENCODE_TTL_MS, v => verifyCookie(v, true));";
const marker="  if (p === '/opencode' || p.startsWith('/opencode/')) {";
const endMarker='    const member = isHttps(req) && castAdmin.validMember(signed?.member);';
const oldGateway='9eb7fdedb7b4b7d5512fd7d26c483f4fcaed120889f2dc132b72ead53e285b79';
function patch(bytes){
 const text=bytes.toString('utf8');if(!Buffer.from(text).equals(bytes))throw Error('invalid SSO encoding');
 for(const p of [/\b(?:const|let|var) SECRET\b/,/\b(?:const|let|var) APP_IDLE_MS\b/,/\b(?:const|let|var) OPENCODE_TTL_MS\b/,/\bfunction verifyCookie\s*\(/])if(!p.test(text))throw Error('unknown SSO layout');
 const a=text.indexOf(marker),b=text.indexOf(endMarker,a+marker.length);if(a<0||b<0||text.indexOf(marker,a+marker.length)>=0)throw Error('unknown SSO route');
 const part=text.slice(a,b),old=part.split(oldLine).length-1,now=part.split(newLine).length-1;
 if(!old&&now===1)return bytes;if(old!==1||now)throw Error('unknown SSO verification');
 return Buffer.from(text.slice(0,a)+part.replace(oldLine,newLine)+text.slice(b));
}
function read(file,optional=false){let st;try{st=fs.lstatSync(file);}catch(e){if(optional&&e.code==='ENOENT')return null;throw e;}
 if(!st.isFile()||st.isSymbolicLink()||st.uid!==process.getuid()||st.gid!==process.getgid()||st.size>5242880)throw Error('unexpected file ownership or type');
 const data=fs.readFileSync(file);return {data,digest:hash(data),mode:st.mode&0o777,dev:st.dev,ino:st.ino,mtime:st.mtimeMs};}
function same(a,b){return a===null?b===null:!!b&&a.digest===b.digest&&a.mode===b.mode&&a.dev===b.dev&&a.ino===b.ino&&a.mtime===b.mtime;}
function atomic(file,data,mode){const tmp=path.join(path.dirname(file),'.thecast-sso-'+crypto.randomBytes(12).toString('hex'));let fd;
 try{fd=fs.openSync(tmp,'wx',0o600);fs.fchmodSync(fd,mode);fs.writeFileSync(fd,data);fs.fsyncSync(fd);fs.closeSync(fd);fd=undefined;fs.renameSync(tmp,file);}
 finally{if(fd!==undefined)fs.closeSync(fd);try{fs.unlinkSync(tmp);}catch(e){if(e.code!=='ENOENT')throw e;}}}
function reconcile({ssoDir,appDir,stateDir}){
 fs.mkdirSync(stateDir,{recursive:true,mode:0o700});const st=fs.lstatSync(stateDir);
 if(!st.isDirectory()||st.isSymbolicLink()||st.uid!==process.getuid()||(st.mode&0o077))throw Error('state directory is not private');
 let state={};const sf=read(path.join(stateDir,'managed.json'),true);if(sf){state=JSON.parse(sf.data);if(!state||typeof state!=='object')throw Error('invalid state');}
 const server=read(path.join(ssoDir,'server.js')),gateway=read(path.join(ssoDir,'opencode-gateway.js'),true),helper=read(path.join(ssoDir,'opencode-sso-rust.js'),true);
 const cg=read(path.join(appDir,'gateway.js')),ch=read(path.join(appDir,'sso-rust.js'));
 if(gateway&&![oldGateway,cg.digest,state.gateway].includes(gateway.digest))throw Error('unrecognized gateway changes');
 if(helper&&![ch.digest,state.helper].includes(helper.digest))throw Error('unrecognized helper changes');
 const files=[['opencode-gateway.js',gateway,cg.data],['opencode-sso-rust.js',helper,ch.data],['server.js',server,patch(server.data)]];
 const plans=files.filter(([,before,after])=>!before||!before.data.equals(after));
 const check=fs.mkdtempSync(path.join(stateDir,'check-'));
 try{for(let i=0;i<plans.length;i++){const p=path.join(check,i+'.js');fs.writeFileSync(p,plans[i][2],{mode:0o600});const r=spawnSync(process.execPath,['--check',p],{stdio:'ignore',timeout:10000});if(r.status!==0)throw Error('SSO syntax check failed');}}
 finally{fs.rmSync(check,{recursive:true,force:true});}
 for(const [name,before] of plans)if(!same(before,read(path.join(ssoDir,name),true)))throw Error('SSO source changed during installation');
 const backup=plans.length?fs.mkdtempSync(path.join(stateDir,'backup-')):null;let written=[];
 try{for(const [name,before,after] of plans){const dest=path.join(ssoDir,name);if(!same(before,read(dest,true)))throw Error('SSO source changed during installation');if(before)fs.writeFileSync(path.join(backup,name),before.data,{mode:0o600,flag:'wx'});atomic(dest,after,before?.mode||0o600);written.push([name,before,hash(after)]);}}
 catch(err){for(const [name,before,digest] of written.reverse()){const dest=path.join(ssoDir,name),now=read(dest,true);if(!now||now.digest!==digest)throw Error('SSO recovery requires manual inspection');if(before)atomic(dest,before.data,before.mode);else fs.unlinkSync(dest);}throw err;}
 atomic(path.join(stateDir,'managed.json'),Buffer.from(JSON.stringify({gateway:cg.digest,helper:ch.digest})),0o600);
 return plans.length;
}
if(require.main===module){try{const home=os.homedir(),n=reconcile({ssoDir:path.join(home,'프로젝트/webui-sso'),appDir:__dirname,stateDir:path.join(home,'.local/state/thecast-sso-prestart')});console.log('THECAST SSO integration:',n?'updated':'current');}catch(e){console.error('THECAST SSO integration failed:',e.message);process.exitCode=1;}}
module.exports={patch,reconcile};
