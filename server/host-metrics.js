'use strict';

// The Rust process retains counter and GPU sample state. One child serves all
// requests for this engine; it never receives API credentials or conversation data.
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const path = require('node:path');

const unavailable = () => ({cpu:null, memory:null, disk:null, rx:null, tx:null, gpu:null, vram:null, vramUsedMiB:null, vramTotalMiB:null, plan:null});

function createHostMetrics({ binary = path.join(__dirname, 'thecast-memory') } = {}) {
  let worker, closed = false;
  function start() {
    const env = {};
    for (const key of ['HOME', 'PATH', 'LANG', 'TMPDIR']) if (process.env[key]) env[key] = process.env[key];
    const child = spawn(binary, ['--metrics'], { env, windowsHide:true, stdio:['pipe','pipe','ignore'] });
    const instance = { child, pending:[], alive:true };
    worker = instance;
    const lines = createInterface({ input:child.stdout, crlfDelay:Infinity });
    function fail() {
      if (!instance.alive) return;
      instance.alive = false;
      if (worker === instance) worker = undefined;
      lines.close();
      child.kill();
      for (const item of instance.pending.splice(0)) { clearTimeout(item.timer); item.resolve(unavailable()); }
    }
    lines.on('line', line => {
      const item = instance.pending.shift();
      if (!item || line.length > 65536) return fail();
      clearTimeout(item.timer);
      try {
        const value = JSON.parse(line);
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid metrics');
        item.resolve(value);
      } catch { item.resolve(unavailable()); fail(); }
    });
    child.once('error', fail);
    child.once('exit', fail);
    child.stdin.on('error', fail);
    instance.fail = fail;
    return instance;
  }
  const sample = () => {
    if (closed) return Promise.resolve(unavailable());
    const instance = worker || start();
    if (instance.pending.length >= 100) return Promise.resolve(unavailable());
    return new Promise(resolve => {
      const item = { resolve, timer:setTimeout(() => instance.fail(), 3000) };
      instance.pending.push(item);
      instance.child.stdin.write('\n');
    });
  };
  sample.close = () => { closed = true; worker?.fail(); };
  return sample;
}

module.exports = { createHostMetrics };
