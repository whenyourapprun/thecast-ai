'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(require.resolve('../public/app.js'),'utf8');
const functions = source.slice(source.indexOf('function isVisibleModel('),source.indexOf('function chooseModel('));

function page(saved = null, current = '', sessions = []) {
  class Element {
    constructor() { this.children=[]; this.classList={toggle(){}}; }
    append(...children) { this.children.push(...children); }
    replaceChildren(...children) { this.children=children; }
    setAttribute() {}
    querySelectorAll() { return []; }
  }
  class Option extends Element { constructor(label,value) { super(); this.label=label; this.value=value; } }
  const elements = new Map();
  const $ = id => { if (!elements.has(id)) elements.set(id,new Element()); return elements.get(id); };
  const context = {
    sessions,current,submitting:false,models:[],modelChoice:'',modelMenu:'',reasoningMenu:'',
    defaultModel:'openai/gpt-6-luna',preference:'model',reasoningKey:'reasoning',
    reasoning:{models:{}}, modelSelect:new Element(), reasoningSelect:new Element(),
    localStorage:{getItem:key => key === 'model' || key === 'model.' + current ? saved : null},
    Option,$,el:()=>new Element(),button:()=>new Element(),modelLabel:value=>value,
    modelName:value=>value,providerName:()=> 'OpenAI',updateUsage(){},controls(){}
  };
  vm.createContext(context); vm.runInContext(functions,context);
  return {context,elements};
}

test('model picker defaults to Luna and offers GPT-5.6 Luna', () => {
  const {context,elements}=page();
  context.updateModel({models:['openai/gpt-6.2-sol','openai/gpt-5.6-luna','openai/gpt-6-luna']});
  assert.equal(context.modelSelect.value,'openai/gpt-6-luna');
  const returning=page('openai/gpt-6.2-sol');
  returning.context.updateModel({models:['openai/gpt-6.2-sol','openai/gpt-6-luna']});
  assert.equal(returning.context.modelSelect.value,'openai/gpt-6-luna');
  const existing=page('openai/gpt-5.6-luna','ses_1',[{id:'ses_1'}]);
  existing.context.updateModel({models:['openai/gpt-5.6-luna','openai/gpt-6-luna']});
  assert.equal(existing.context.modelSelect.value,'openai/gpt-5.6-luna');
  assert.ok(context.models.includes('openai/gpt-5.6-luna'));
  assert.equal(elements.get('modelNotice').hidden,true);
});

test('unavailable selections and unavailable default never silently choose a paid model', () => {
  const a=page(); a.context.updateModel({models:['openai/gpt-6.2-sol']});
  assert.equal(a.context.modelSelect.value,'');
  assert.equal(a.elements.get('modelNotice').hidden,false);
  const b=page('openai/gpt-5.4-mini','ses_1',[{id:'ses_1'}]); b.context.updateModel({models:['openai/gpt-6.2-sol','openai/gpt-6-luna']});
  assert.equal(b.context.modelSelect.value,'openai/gpt-5.4-mini');
  assert.equal(b.elements.get('modelNotice').hidden,false);
  const c=page(); c.context.updateModel({models:['ollama/test:latest']});
  assert.equal(c.context.modelSelect.value,'ollama/test:latest');
});
