'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

test('startup builder caches, serializes, rebuilds changes and preserves last good binary on failure', {skip:process.platform !== 'linux', timeout:30000}, async t => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'thecast-build-test-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const root=path.join(dir,'server'), source=path.join(root,'memory'), fake=path.join(dir,'bin');
  fs.mkdirSync(path.join(source,'src'),{recursive:true}); fs.mkdirSync(fake);
  fs.copyFileSync(path.join(__dirname,'../prepare-memory.sh'),path.join(root,'prepare-memory.sh'));
  fs.chmodSync(path.join(root,'prepare-memory.sh'),0o700);
  fs.writeFileSync(path.join(source,'Cargo.toml'),'manifest'); fs.writeFileSync(path.join(source,'Cargo.lock'),'lock');
  const code=path.join(source,'src/main.rs'); fs.writeFileSync(code,'first');
  fs.writeFileSync(path.join(fake,'rustc'),'#!/bin/sh\necho fake-rustc-1\n',{mode:0o700});
  fs.writeFileSync(path.join(fake,'cargo'),`#!/bin/sh
if [ "$1" = "--version" ]; then echo fake-cargo-1; exit 0; fi
[ "$FAKE_CARGO_FAIL" != 1 ] || exit 1
while [ "$#" -gt 0 ]; do if [ "$1" = "--target-dir" ]; then shift; out="$1"; fi; shift; done
printf '%s\\n' "$out" >> "$FAKE_COUNT"
sleep 0.2
mkdir -p "$out/release"
printf 'fake executable\\n' > "$out/release/thecast-memory"
`,{mode:0o700});
  const count=path.join(dir,'count'), binary=path.join(root,'thecast-memory');
  const env={...process.env,PATH:fake+':'+process.env.PATH,THECAST_MEMORY_BUILD_CACHE:path.join(dir,'cache'),FAKE_COUNT:count,FAKE_CARGO_FAIL:'0'};
  function run(extra={}) { return new Promise(resolve=>{const p=spawn(path.join(root,'prepare-memory.sh'),[],{env:{...env,...extra},stdio:'ignore'}); p.on('error',()=>resolve(-1));p.on('close',resolve);}); }
  const builds=()=>fs.existsSync(count)?fs.readFileSync(count,'utf8').trim().split('\n').length:0;
  assert.equal(await run(),0); assert.equal(builds(),1); assert.ok(fs.statSync(binary).mode & 0o100);
  assert.equal(await run(),0); assert.equal(builds(),1,'unchanged files do not build again');
  fs.writeFileSync(code,'second');
  assert.deepEqual(await Promise.all([run(),run(),run()]),[0,0,0]);
  assert.equal(builds(),2,'concurrent starts share a single build');
  const targets=fs.readFileSync(count,'utf8').trim().split('\n');
  assert.notEqual(targets[0],targets[1],'changed source cannot reuse Cargo artifacts from a previous fingerprint');
  fs.writeFileSync(binary,'damaged'); assert.equal(await run(),0); assert.equal(builds(),3,'modified binary is repaired');
  const good=fs.readFileSync(binary,'utf8'); fs.writeFileSync(code,'third');
  assert.notEqual(await run({FAKE_CARGO_FAIL:'1'}),0); assert.equal(fs.readFileSync(binary,'utf8'),good,'failed build retains the installed binary');
  assert.equal(await run(),0); assert.equal(builds(),4,'next start retries a failed build');
});
