'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { dispatch, DEFAULT_MODEL } = require('../engine');
const { discoverOllama } = require('../ollama');
const { mockOllama } = require('./mock-ollama');

test('selected model reaches the queue unchanged, including design requests and local choices', async t => {
  const local = await mockOllama();
  t.after(() => local.close());
  const ollama = await discoverOllama(local.origin);
  const realFetch = globalThis.fetch;
  let routerCalls = 0;
  t.mock.method(globalThis, 'fetch', (url, options) => {
    if (String(url).startsWith('http://127.0.0.1:11436/')) {
      routerCalls++;
      return Promise.resolve(Response.json({lane:'paid2', model:'qwen4:thecast-64k',
        plan:{units:[{kind:'local',lane:'local',model:'test:latest'},{kind:'합치기'}]}}));
    }
    return realFetch(url, options);
  });
  let sessionModel, submitted;
  const request = async route => {
    assert.equal(route, '/session/ses_test');
    return {directory:'/workspace', model:sessionModel};
  };
  const settings = {model:DEFAULT_MODEL, configured:true, workspace:'/workspace', ollama,
    paidModels:['openai/gpt-6-luna','openai/gpt-5.6-luna','openai/gpt-5.4-mini',
      'openai/gpt-6.2-sol','openai-thecast/gpt-5.6-luna'],
    failoverEnabled:true, reasoningModels:{},
    queue:{submit:async (id,payload) => { submitted=payload; return {}; }}};
  const cases = [
    ['openai/gpt-6-luna','이 시스템 아키텍처를 설계해 줘'],
    ['openai/gpt-5.6-luna','architecture design decision'],
    ['openai/gpt-5.4-mini','설계 검토'],
    ['openai/gpt-6.2-sol','선택한 모델 테스트'],
    ['openai-thecast/gpt-5.6-luna','설계'],
    ['ollama/test:thecast-64k','설계']
  ];
  for (const [chosen,text] of cases) {
    await dispatch(request,settings,'prompt',{id:'ses_test',model:chosen,text});
    assert.equal(submitted.model.providerID+'/'+submitted.model.modelID,chosen);
    assert.equal(submitted.parts[0].text,text);
  }
  sessionModel={providerID:'openai',id:'gpt-5.6-luna'};
  await dispatch(request,settings,'prompt',{id:'ses_test',text:'기존 모델'});
  assert.equal(submitted.model.modelID,'gpt-5.6-luna');
  sessionModel=undefined;
  await dispatch(request,settings,'prompt',{id:'ses_test',text:'기본 모델'});
  assert.equal(submitted.model.providerID+'/'+submitted.model.modelID,'openai/gpt-6-luna');
  await assert.rejects(dispatch(request,settings,'prompt',{id:'ses_test',model:'openai/unknown',text:'invalid'}),/모델/);
  assert.equal(routerCalls,0);
});
