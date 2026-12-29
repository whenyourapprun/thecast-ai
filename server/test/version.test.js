'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');

test('desktop and server package versions stay aligned', () => {
  assert.equal(require('../package.json').version, require('../../package.json').version);
});

test('updater reads releases from the download repository', () => {
  const updater = fs.readFileSync(path.join(__dirname, '../../src/updater.js'), 'utf8');
  assert.match(updater, /whenyourapprun\/thecast-ai-download/);
  assert.doesNotMatch(updater, /whenyourapprun\/thecast-ai(?!-download)/);
  assert.equal(require('../../package.json').build.publish[0].repo, 'thecast-ai-download');
});
