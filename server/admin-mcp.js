'use strict';

const path = require('node:path');

// Clear inherited provider and OpenCode credentials before starting any MCP.
// The operating-system account itself remains trusted, including shell tools.
function attachAdminMcp(config, root, env, node = process.execPath) {
  if (!path.isAbsolute(root)) throw new Error('MCP 설치 경로가 올바르지 않습니다.');
  const base = ['/usr/bin/env', '-i'];
  for (const key of ['HOME', 'USER', 'LANG', 'PATH', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS',
    'DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY']) {
    if (env[key]) base.push(key + '=' + env[key]);
  }
  const local = (...args) => ({ type: 'local', command: [...base, ...args], enabled: true, timeout: 60000 });
  const browser = (name, port) => local(
    node, path.join(root, 'node_modules/@playwright/mcp/cli.js'),
    '--cdp-endpoint', 'http://127.0.0.1:' + port, '--no-webmcp', '--no-tab-group',
    '--caps', 'vision,pdf', '--output-dir', path.join(root, 'output', name)
  );
  config.mcp = {
    chrome: browser('chrome', 9222),
    workchrome: browser('workchrome', 9224),
    linux: local(path.join(root, '.venv/bin/python'), '-I', path.join(root, 'linux.py'))
  };
  for (const key of Object.keys(config.mcp)) config.permission[key + '_*'] = 'allow';
  config.instructions = [path.join(root, 'tools.md')];
}

module.exports = { attachAdminMcp };
