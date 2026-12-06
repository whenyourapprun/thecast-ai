'use strict';

/**
 * Linux only: Chromium's SUID sandbox helper cannot be set up from an
 * unprivileged install, and Ubuntu 23.10+ confines unprivileged user
 * namespaces with AppArmor, so Electron aborts before main.js runs.
 *
 * We keep the stock binary as "thecast-ai-bin" and expose a tiny launcher as
 * the executable everyone calls (AppRun, .desktop, /usr/bin symlink, direct
 * run), which appends --no-sandbox.
 */

const fs = require('node:fs');
const path = require('node:path');

exports.default = async function afterPack(context) {
  /* macOS: ad-hoc sign so Apple Silicon can launch the unsigned build. */
  if (context.electronPlatformName === 'darwin') {
    const appName = context.packager.appInfo.productFilename + '.app';
    const appPath = path.join(context.appOutDir, appName);
    try {
      require('node:child_process').execFileSync('codesign', ['--force', '--deep', '--sign', '-', appPath], { stdio: 'inherit' });
      console.log('  • ad-hoc signed ' + appPath);
    } catch (err) {
      console.warn('  • ad-hoc signing failed: ' + err.message);
    }
    return;
  }

  if (context.electronPlatformName !== 'linux') return;

  const appOutDir = context.appOutDir;
  const executableName = context.packager.executableName || 'thecast-ai';
  const target = path.join(appOutDir, executableName);
  const renamed = target + '-bin';

  if (!fs.existsSync(target)) return;
  if (fs.existsSync(renamed)) fs.rmSync(renamed, { force: true });
  fs.renameSync(target, renamed);

  const launcher = [
    '#!/bin/sh',
    '# THECAST-AI launcher',
    '# Chromium cannot use its SUID/user-namespace sandbox here, so start unsandboxed.',
    '# fcitx5 Korean input (only when the environment does not set it)',
    '[ -z "$GTK_IM_MODULE" ] && GTK_IM_MODULE=fcitx',
    '[ -z "$QT_IM_MODULE" ] && QT_IM_MODULE=fcitx',
    '[ -z "$XMODIFIERS" ] && XMODIFIERS=@im=fcitx',
    'export GTK_IM_MODULE QT_IM_MODULE XMODIFIERS',
    'SELF=$(readlink -f "$0")',
    'DIR=$(dirname "$SELF")',
    'exec "$DIR/' + executableName + '-bin" --no-sandbox "$@"',
    ''
  ].join('\n');

  fs.writeFileSync(target, launcher, { mode: 0o755 });
  fs.chmodSync(renamed, 0o755);
  console.log('  • thecast-ai launcher written (no-sandbox wrapper)');
};
