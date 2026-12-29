'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

test('desktop and server package versions stay aligned', () => {
  assert.equal(require('../package.json').version, require('../../package.json').version);
});
