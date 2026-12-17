'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { run } = require('../examples/reunion.cjs');

test('擅自靠岸 · 让整段虚构对话走过真实钩子入口，核对发布的回放', () => {
  const published = fs.readFileSync(path.join(__dirname, '..', 'docs', 'reunion.md'), 'utf8');
  assert.equal(run(), published.replaceAll('\r\n', '\n'));
});
