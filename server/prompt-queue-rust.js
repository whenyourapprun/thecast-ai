'use strict';

const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const { randomBytes, randomUUID } = require('node:crypto');
const path = require('node:path');

// Queue payloads and decisions live in the Rust worker. Only small snapshots,
// timers and the OpenCode transport remain in this adapter.
async function createRustPromptQueue(request, checkModel, notify, onProviderError, onProviderSuccess, memory, onFatal, binary=path.join(__dirname,'thecast-memory')) {
  const child=spawn(binary,['--queue'],{stdio:['pipe','pipe','ignore'],env:{PATH:process.env.PATH || ''},windowsHide:true});
  const lines=createInterface({input:child.stdout,crlfDelay:Infinity});
  const pending=new Map(), views=new Map(), locks=new Map(), timers=new Map();
  let next=0, closed=false, ready=false, dead=false;
  function fail() {
    if(dead)return;dead=true;
    lines.close();child.kill();
    for(const item of pending.values()){clearTimeout(item.timer);item.reject(new Error('대기열 상태를 확인하지 못했습니다.'));}pending.clear();
    if(ready && !closed) onFatal?.();
  }
  child.once('error',fail);child.once('exit',fail);child.stdin.on('error',fail);
  lines.on('line',line=>{
    try {
      if(line.length>75*1024*1024)throw Error('oversized');
      const msg=JSON.parse(line),item=pending.get(msg.id);if(!item)throw Error('unknown reply');
      pending.delete(msg.id);clearTimeout(item.timer);
      if(msg.error) item.reject(new Error(msg.error==='full'?'대기열이 가득 찼습니다. 대기 메시지를 정리한 뒤 다시 보내세요.':msg.error==='missing'?'이미 처리된 요청입니다.':'대기열 요청을 처리하지 못했습니다.'));
      else item.resolve(msg.result);
    }catch{fail();}
  });
  function rpc(op,session,extra={}) {
    if(dead||closed)return Promise.reject(new Error('대기열 상태를 확인하지 못했습니다.'));
    return new Promise((resolve,reject)=>{
      const id=next=(next+1)%1_000_000_000;
      const timer=setTimeout(fail,10000);pending.set(id,{resolve,reject,timer});
      child.stdin.write(JSON.stringify({id,op,session,...extra})+'\n');
    });
  }
  try { await rpc('ping',''); ready=true; }
  catch(err) {closed=true;fail();throw err;}
  function serial(id,work) {
    const run=(locks.get(id)||Promise.resolve()).then(work),tail=run.catch(()=>{});
    locks.set(id,tail);tail.then(()=>{if(locks.get(id)===tail)locks.delete(id);});return run;
  }
  const empty=()=>({snapshot:{paused:'',items:[]},active:null,itemCount:0,failures:0});
  function put(id,view,changed=false) {
    for(const item of view.snapshot.items){
      item.text=JSON.parse(item.textJson);delete item.textJson;
      if(item.filenameJson!==undefined){item.filename=JSON.parse(item.filenameJson);delete item.filenameJson;}
    }
    if(!view.active&&!view.itemCount) views.delete(id);else views.set(id,view);
    if(changed)notify(id);
    return view;
  }
  async function mutate(id,op,extra={},changed=false) {return put(id,await rpc(op,id,extra),changed);}
  function snapshot(id) {return views.get(id)?.snapshot || {paused:'',items:[]};}
  function modelKey(payload) {return payload.model.providerID+'/'+payload.model.modelID;}
  function itemSummary(payload){
    const second=payload.parts[1];
    return {textJson:JSON.stringify(payload.parts[0].text.slice(0,140)),model:modelKey(payload),
      image:Boolean(second?.mime?.startsWith('image/')||second?.url?.startsWith('data:image/')),
      ...(second?.filename!==undefined?{filenameJson:JSON.stringify(second.filename)}:{})};
  }
  function newMessageID(){return 'msg_'+(BigInt(Date.now())<<12n).toString(16)+randomBytes(7).toString('hex');}
  async function send(id,payload,messageID=newMessageID()) {
    let submitted=payload;
    if(memory){try{submitted=await memory.prepare(payload);}catch{}}
    await request('/session/'+id+'/prompt_async',{...submitted,messageID});
    if(memory){try{await memory.capture(payload.parts[0].text);}catch{}}
    return {messageID,model:modelKey(payload),startedAt:Date.now()};
  }
  function schedule(id) {
    const state=views.get(id);
    if(closed||dead||timers.has(id)||!state||state.snapshot.paused)return;
    const timer=setTimeout(()=>{
      timers.delete(id);
      serial(id,async()=>{
        if(closed||dead||!views.has(id)||views.get(id).snapshot.paused)return;
        try{await advance(id);}catch{
          if(!dead&&!closed){try{await mutate(id,'failures',{},true);}catch{fail();}}
        }
        schedule(id);
      });
    },state.failures?2500:600);
    timer.unref();timers.set(id,timer);
  }
  async function advance(id) {
    let state=views.get(id)||empty();
    const status=(await request('/session/status'))[id];
    if(status&&status.type!=='idle'){if(state.failures)await mutate(id,'failures',{reset:true});return;}
    if(state.active){
      const [last]=await request('/session/'+id+'/message?limit=1'), info=last?.info;
      if(info?.role!=='assistant'||info.parentID!==state.active.messageID||!info.time.completed)throw new Error('아직 응답 완료를 확인할 수 없습니다.');
      const full=(onProviderSuccess||onProviderError)?await rpc('active',id):null;
      state=await mutate(id,'complete',{error:false});
      const previous=full?.payloadJson?JSON.parse(full.payloadJson):null;
      if(!info.error && onProviderSuccess && previous){try{onProviderSuccess(previous);}catch{}}
      if(info.error && onProviderError && !full?.retried && previous){
        const alternate=await onProviderError(previous,info.error).catch(()=>null);
        if(alternate){await checkModel(alternate.model);const active={...(await send(id,alternate)),payloadJson:JSON.stringify(alternate),retried:true};await mutate(id,'activate',{active},true);return;}
      }
      if(info.error)state=await mutate(id,'pause',{reason:'이전 작업이 중지되었거나 실패했습니다.'});
    }
    if(state.failures)state=await mutate(id,'failures',{reset:true});
    if(!state.snapshot.paused && state.itemCount){
      const [permissions,questions]=await Promise.all([request('/permission'),request('/question')]);
      if([...permissions,...questions].some(item=>item.sessionID===id))return;
      const nextItem=await rpc('item',id);
      const payload=JSON.parse(nextItem.payloadJson);
      try{
        await checkModel(payload.model);if(closed)return;
        const active={...(await send(id,payload)),payloadJson:nextItem.payloadJson};
        await mutate(id,'sent',{key:nextItem.key,active});
      }catch{
        if(dead)throw new Error('대기열 상태를 확인하지 못했습니다.');
        await mutate(id,'pause',{reason:'전송을 확인하지 못했습니다. 대화와 모델 상태를 확인한 뒤 재개하세요.'});
      }
    }
    notify(id);
  }
  async function submit(id,payload,token){
    if(token&&await rpc('seen',id,{token}))return snapshot(id);
    const state=views.get(id)||empty();
    if(state.active||state.itemCount){
      const bytes=Buffer.byteLength(payload.parts[0].text)+(payload.parts[1]?.url.length||0);
      await mutate(id,'enqueue',{key:randomUUID(),payloadJson:JSON.stringify(payload),summary:itemSummary(payload),bytes,token},true);
    }else{
      const status=(await request('/session/status'))[id];
      if(status&&status.type!=='idle')throw new Error('이 세션에서 다른 작업이 진행 중입니다. 잠시 후 다시 보내세요.');
      const active={...(await send(id,payload)),payloadJson:JSON.stringify(payload)};
      await mutate(id,'activate',{active,token},true);
    }
    schedule(id);return snapshot(id);
  }
  async function steer(id,key,turn){
    const state=views.get(id)||empty();
    if(!state.snapshot.items.some(item=>item.key===key))throw new Error('이미 처리된 요청입니다.');
    if(!state.active||state.active.messageID!==turn||state.snapshot.paused)throw new Error('현재 작업이 변경되었거나 멈췄습니다. 대기열을 다시 확인하세요.');
    const item=await rpc('item',id,{key}),payload=JSON.parse(item.payloadJson);
    if(state.active.model!==modelKey(payload))throw new Error('현재 작업과 같은 모델의 메시지만 바로 지시할 수 있습니다.');
    await checkModel(payload.model);
    const status=(await request('/session/status'))[id];
    if(closed||!status||status.type==='idle')throw new Error('진행 중인 작업이 없습니다. 대기열을 다시 확인하세요.');
    const messageID=newMessageID();
    try{await send(id,payload,messageID);}catch{
      const saved=await request('/session/'+id+'/message/'+messageID).catch(()=>null);
      if(saved?.info?.id!==messageID||saved.info.role!=='user'){
        await mutate(id,'pause',{clear:true,reason:'지시 전달을 확인하지 못했습니다. 대화에 등록됐는지 확인한 뒤 재개하세요.'},true);
        throw new Error('지시 전달을 확인하지 못했습니다. 대화에 등록됐는지 확인한 뒤 재개하세요.');
      }
    }
    await mutate(id,'steered',{key,messageID},true);return snapshot(id);
  }
  async function abort(id){
    if(views.has(id))await mutate(id,'pause',{clear:true,reason:'작업을 중지했습니다.'},true);
    await request('/session/'+id+'/abort',{});
  }
  async function edit(id,key){
    const state=views.get(id);
    if(!state?.itemCount)throw new Error('이미 처리된 요청입니다.');
    if(key)await mutate(id,'remove',{key},true);
    else {await mutate(id,'resume',{},true);schedule(id);}
    return snapshot(id);
  }
  function close(){closed=true;for(const timer of timers.values())clearTimeout(timer);timers.clear();fail();}
  return {serial,submit,snapshot,abort,edit,steer,close,active:id=>!!views.get(id)?.active,implementation:'rust'};
}
module.exports={createRustPromptQueue};
