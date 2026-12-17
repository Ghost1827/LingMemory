'use strict';

// This example owns a disposable directory. It needs no host, hooks or network.
const { mkdtempDisposableSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const assert = require('node:assert/strict');
const { handle } = require('..');

const dir = mkdtempDisposableSync(join(tmpdir(), 'ling-demo-'));
try {
  const a = { session: 'a', turn: '1', cwd: join(dir.path, 'north') };
  const b = { session: 'b', turn: '1', cwd: join(dir.path, 'south') };
  const config = { directory: dir.path, identity: 'fictional-1' };
  const ask = { ...b, type: 'submit', text: '我平常怎么称呼你？' };

  handle(config, { ...a, type: 'submit', text: '以后我叫你月白，因为那天看到了白色的月晕。' });
  assert.equal(handle(config, { ...a, type: 'finish', answered: true }).saved, true);
  const passive = handle(config, ask);
  assert.equal(passive.items[0].value, '月白');
  assert.equal(passive.items[0].origin, undefined);
  console.log('窗口 B 自动想起', passive.items[0]);

  const lookup = handle(config, { ...b, type: 'search', query: '月晕' });
  assert.equal(lookup.items[0].origin, '那天看到了白色的月晕');
  console.log('主动查找「月晕」', lookup.items[0]);

  const other = handle({ ...config, identity: 'fictional-2' }, ask);
  assert.deepEqual(other.items, []);
  console.log('换到另一个身份', other.items);
} finally {
  dir.remove();
}
