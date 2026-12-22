'use strict';

// Run from a staged service copy with THECAST_ADMIN_MCP_DIR set. Never send the
// user's live browser/session data to an external model during verification.
const fs = require('node:fs');
const path = require('node:path');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const assert = require('node:assert/strict');
const { startEngine } = require('../engine');
const { mockOpenAI } = require('../test/mock-openai');
const root = process.env.THECAST_ADMIN_MCP_DIR;

async function main() {
  const tmp = fs.mkdtempSync(path.join(root, 'check-'));
  const workspace = path.join(tmp, 'work');
  fs.mkdirSync(workspace);
  const fixtureTool = { name: 'linux_service', args: { unit: 'thecast-opencode.service' } };
  const mock = await mockOpenAI({ fixtureTool });
  const engine = startEngine({ ...mock, workspace, state: path.join(tmp, 'state'),
    binary: path.resolve(__dirname, '../node_modules/opencode-ai/bin/opencode.exe'),
    adminTools: true, adminMcpDir: root });
  try {
    const status = await engine.mcpStatus();
    console.log(status);
    assert.deepEqual(status, { chrome: 'connected', workchrome: 'connected', linux: 'connected' });
    const id = await engine.call('create', { title: 'Isolated MCP test' });
    for (const [name, args] of [
      ['linux_service', { unit: 'thecast-opencode.service' }],
      ['linux_desktop_apps', {}],
      ['chrome_browser_tabs', { action: 'list' }],
      ['workchrome_browser_tabs', { action: 'list' }]
    ]) {
      fixtureTool.name = name;
      fixtureTool.args = args;
      await engine.call('prompt', { id, text: 'ASK_FIXTURE ' + name });
      let done = false;
      for (let n = 0; n < 270 && !done; n++) {
        await delay(250);
        const data = await engine.call('read', { id });
        if (data.permissions.length) throw Error('Unexpected approval: ' + data.permissions.map(x => x.permission));
        const tool = data.messages.flatMap(m => m.parts).find(p => p.tool === name);
        if (!data.status && tool) {
          console.log(name,tool.state.status,'approval count',data.permissions.length);
          assert.equal(tool.state.status, 'completed');
          if (name === 'linux_service') assert.ok(tool.state.output.includes('ActiveState=active'));
          if (name === 'linux_desktop_apps') assert.ok(tool.state.output.includes('pid'));
          if (name.endsWith('_tabs')) assert.ok(/Open tabs|current|No open tabs/i.test(tool.state.output));
          done = true;
        }
      }
      const tools = mock.calls.at(-1)?.tools || [];
      console.log('Model tool counts:', ['linux_', 'chrome_', 'workchrome_'].map(p => tools.filter(t => t?.startsWith(p)).length));
      assert.ok(tools.includes(name) && done);
      assert.ok(tools.includes('linux_admin_request') && tools.includes('linux_admin_status'));
    }
  } finally {
    const exit = once(engine.child, 'exit');
    engine.stop();
    mock.close();
    await Promise.race([exit, delay(6500, undefined, {ref:false})]);
    fs.rmSync(tmp,{recursive:true,force:true,maxRetries:3});
  }
}

main().catch(e => { console.error(e.message.slice(0,150)); process.exitCode=1; });
