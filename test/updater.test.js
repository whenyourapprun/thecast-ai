'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');

function setup(t, platform, arch) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'thecast-updater-'));
  t.after(() => fs.rmSync(dir, { recursive:true, force:true }));
  const state = { quit:false, messages:[], requests:[], spawns:[], dir };
  const electron = {
    app: { isPackaged:true, getVersion:() => '2.0.0', getPath:() => dir, quit() { state.quit = true; } },
    dialog: { async showMessageBox(message) { state.messages.push(message); return { response:0 }; } }
  };
  const body = 'update';
  const asset = {name:'THECAST-AI-2.0.1.AppImage', browser_download_url:'https://fixture.invalid/update',
    size:body.length, digest:'sha256:' + crypto.createHash('sha256').update(body).digest('hex')};
  const release = { tag_name:'v2.0.1', assets:[asset] };
  const context = {
    module:{exports:{}}, AbortSignal, setTimeout:fn => fn(),
    process:{ platform, arch, pid:99999999, execPath:path.join(dir,'binary'), env:{APPIMAGE:path.join(dir,'a $b c.AppImage')} },
    require(id) {
      if (id === 'electron') return electron;
      if (id === 'node:os') return { tmpdir:() => dir };
      if (id === 'node:child_process') return {spawn(...params){ state.spawns.push(params); return { unref(){} }; }};
      return require(id);
    },
    async fetch(url) {
      state.requests.push(url);
      return url.endsWith('/latest') ? Response.json(release) : new Response(body);
    }
  };
  vm.runInNewContext(fs.readFileSync(require.resolve('../src/updater'), 'utf8'), context);
  return {state, release, asset, check:context.module.exports.check};
}

test('verified Linux AppImage is staged before quit and paths stay separate from shell text', async t => {
  const { check, state } = setup(t, 'linux', 'x64');
  await check(true);
  assert.ok(state.quit);
  const [cmd, args] = state.spawns[0];
  assert.equal(cmd, '/bin/sh');
  assert.equal(args[5], path.join(state.dir,'a $b c.AppImage'));
  assert.ok(!args[1].includes(state.dir));
  assert.equal(fs.readFileSync(args[4], 'utf8'), 'update');
});

test('corrupt download does not trigger a swap or quit', async t => {
  const { check, state, asset } = setup(t, 'linux', 'x64');
  asset.digest = 'sha256:' + '0'.repeat(64);
  await check(true);
  assert.match(state.messages.at(-1).detail, /SHA-256/);
  assert.equal(state.requests.length, 4);
  assert.equal(state.spawns.length, 0);
  assert.equal(state.quit, false);
});

test('Intel Macs never receive the Apple Silicon fallback, and prereleases are skipped', async t => {
  const { check, state, asset, release } = setup(t, 'darwin', 'x64');
  asset.name = 'THECAST-AI-2.0.1-arm64-mac.zip';
  await check(true);
  assert.match(state.messages.at(-1).message, /운영체제/);
  release.prerelease = true;
  asset.name = 'THECAST-AI-2.0.1-mac.zip';
  await check(false);
  assert.equal(state.requests.length, 2);
  assert.equal(state.quit, false);
});
