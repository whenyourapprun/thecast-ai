'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { once } = require('node:events');
const { createHostMetrics } = require('../host-metrics');
const { createServer } = require('../index');

const binary = path.resolve(__dirname, '../thecast-memory');
const keys = ['cpu','disk','gpu','memory','plan','rx','tx','vram','vramTotalMiB','vramUsedMiB'].sort();

test('Rust collector retains the existing endpoint shape and can be closed', {skip:!fs.existsSync(binary), timeout:10000}, async t => {
  const sample=createHostMetrics({binary});
  const server=createServer({},sample);
  server.listen(0,'127.0.0.1'); await once(server,'listening');
  t.after(()=>{server.closeAllConnections();server.close();sample.close();});
  async function get() {
    return new Promise((resolve,reject)=>http.get(`http://127.0.0.1:${server.address().port}/opencode/host-metrics`,res=>{
      let data='';res.on('data',chunk=>data+=chunk);res.on('end',()=>{try { resolve(JSON.parse(data)); } catch (err) { reject(err); }});
    }).on('error',reject));
  }
  const first=await get();
  assert.deepEqual(Object.keys(first).sort(),keys);
  assert.equal(first.cpu,null); assert.equal(first.rx,null); assert.equal(first.tx,null);
  await delay(1050);
  const second=await get();
  for (const key of ['cpu','memory','disk','gpu','vram']) assert.ok(second[key]===null || Number.isFinite(second[key]) && second[key]>=0 && second[key]<=100,key);
  for (const key of ['rx','tx','vramUsedMiB','vramTotalMiB']) assert.ok(second[key]===null || Number.isFinite(second[key]) && second[key]>=0,key);
  if (process.platform==='linux') { assert.ok(second.cpu!==null); assert.ok(second.memory!==null); assert.ok(second.disk!==null); }
});

test('collector failure degrades to null metrics and retries on next request', {timeout:10000}, async t => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'thecast-metrics-'));
  const missing=path.join(dir,'collector');
  const sample=createHostMetrics({binary:missing});
  t.after(()=>{sample.close();fs.rmSync(dir,{recursive:true,force:true});});
  const first=await sample();
  assert.deepEqual(Object.keys(first).sort(),keys);
  assert.ok(Object.values(first).every(v=>v===null));
  fs.writeFileSync(missing, '#!/bin/sh\nwhile IFS= read -r line; do printf \'{"cpu":42}\\n\'; done\n', {mode:0o700});
  assert.equal((await sample()).cpu,42);
  assert.equal((await Promise.all([sample(),sample()])).length,2);
});
