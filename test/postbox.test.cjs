'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { stage, stageAntigravity } = require('../scripts/package.cjs');
const { exchange } = require('../src/postbox.cjs');

function fixture(t) {
  const dir = fs.mkdtempDisposableSync(path.join(os.tmpdir(), 'ling-mail-'));
  t.after(() => dir.remove());
  const directory = path.join(dir.path, 'mail');
  fs.mkdirSync(directory);
  return { root: dir.path, postbox: { directory, enabled: true, identity: 'fiction' } };
}

test('旧纸条独立包与源码兼容回归，日常包不再携带 postbox', t => {
  const { root, postbox } = fixture(t);
  stage(root, true);
  assert.equal(fs.existsSync(path.join(root, 'plugins/lingmemory/src/postbox.cjs')), false);
  const ag = stageAntigravity(path.join(root, 'ag'));
  assert.equal(fs.existsSync(path.join(ag, 'src/store.cjs')), false);
  const { run } = require('../src/adapters/codex.cjs');
  const { onStart } = require(path.join(ag, 'src/adapters/antigravity.cjs'));
  const ask = (turn_id, prompt, args = {}, identity = 'fiction') => {
    fs.writeFileSync(path.join(root, 'settings.json'), JSON.stringify({ enabled: true, identity, postbox }));
    return run(root, 'UserPromptSubmit', JSON.stringify({ session_id: 'a', turn_id, cwd: root,
      hook_event_name: 'UserPromptSubmit', prompt, ...args })).hookSpecificOutput?.additionalContext || '';
  };
  const start = (id, lastUserInput, args) => onStart({ postbox }, { hookEventName: 'SessionStart',
    conversationId: id, rootConversationId: id, lastUserInput, ...args }).injectSteps?.[0].systemMessage.systemMessage || '';
  const send = '寄出纸条：报喜';
  assert.doesNotMatch(ask('1', send, { agent_id: 'child' }), /已放进/);
  assert.doesNotMatch(ask('2', send, {}, 'another'), /已放进/);
  assert.doesNotMatch(ask('3', send + '附加正文'), /已放进/);
  assert.deepEqual(fs.readdirSync(postbox.directory), []);
  assert.match(ask('4', send), /已放进/);
  assert.match(ask('5', send), /未寄出/);
  assert.equal(start('child', '早安', { rootConversationId: 'parent' }), '');
  assert.equal(start('missing', '早安', { rootConversationId: undefined }), '');
  assert.equal(start('work', '早安，帮我看代码'), '');
  assert.equal(start('mute', '我回来啦，别提纸条'), '');
  assert.match(start('one', '早安'), /小惊喜/);
  assert.doesNotMatch(ask('4', send), /已放进/);
  assert.equal(start('two', '早安'), '');
  assert.match(start('three', '寄出纸条：追问'), /已放进/);
  assert.doesNotMatch(ask('6', '早安', {}, 'another'), /好奇/);
  assert.match(ask('7', '我回来啦'), /好奇/);
  assert.doesNotMatch(ask('8', '有我的纸条吗？'), /好奇/);
});

test('关闭、重复领取、限额、过期与路径故障', t => {
  const { root, postbox } = fixture(t);
  const send = (n, config = postbox) => exchange(config, 'codex', ['a', String(n)], '寄出纸条：晚安', 1000+n);
  const read = (n, at = 1000+n) => exchange(postbox, 'antigravity', [String(n)], '早安', at);
  assert.equal(send(1, { ...postbox, enabled: false }), undefined);
  assert.equal(send(1, { enabled: true, directory: path.join(root, 'missing') }), undefined);
  assert.equal(send(1, { enabled: true, directory: '.' }), undefined);
  for (let i = 1; i <= 4; i++) {
    assert.match(send(i), /已放进/);
    if (i > 1) assert.equal(read(i-1, 1000+i), undefined);
    assert.match(read(i), /收帆/);
  }
  assert.match(send(5), /未寄出/);
  assert.match(send(86400001), /已放进/);
  assert.equal(read(6, 1001 + 2*86400000), undefined);
});
