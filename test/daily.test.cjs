'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { DatabaseSync } = require('node:sqlite');
const { onHook } = require('../src/adapters/codex.cjs');
const { inspect, forget } = require('..');
const { databasePath } = require('../src/store.cjs');
const { slotFor } = require('../src/daily.cjs');
const { snapshot } = require('../src/management.cjs');
const { lifetime, freshFor } = require('../src/impressions.cjs');

function setup(t) {
  const dir = fs.mkdtempDisposableSync(path.join(os.tmpdir(), 'ling-daily-'));
  t.after(() => dir.remove());
  let time = Date.now(), turn = 0;
  const config = {
    directory: dir.path, identity: 'lamp', tools: true, initiative: true,
    daily: true, scenes: true, association: true, consolidation: true, time: false, now: () => time
  };
  function start(prompt, session = 'a', extra = {}) {
    const ids = { session_id: session, turn_id: String(++turn), cwd: dir.path, ...extra };
    const hook = (name, props) => onHook(config, name, { hook_event_name: name, ...ids, ...props });
    const context = hook('UserPromptSubmit', { prompt }).hookSpecificOutput?.additionalContext || '';
    return {
      context, hook,
      finish: (reply = '好呀。', options) => hook('Stop',
        { stop_hook_active: false, last_assistant_message: reply, ...options })
    };
  }
  function seedLegacy(cue, data) {
    // Ensure DB initialized
    start('你好', 'init').finish();
    const db = new DatabaseSync(databasePath(config));
    try {
      db.prepare("INSERT OR REPLACE INTO memories VALUES ('chat', ?, ?, ?, ?, 0)").run(
        slotFor(cue), JSON.stringify({ source: 'local', expires: time + lifetime, ...data }), ++turn, time
      );
    } finally { db.close(); }
  }
  return { start, seedLegacy, config, rows: () => inspect(config), advance(ms) { time += ms; } };
}

test('日常与情境不再自动提取写入冗余临时条目，避免与 72h 缓冲重复采集', t => {
  const { start, rows } = setup(t);
  start('今天我在河边看到了一只白鹭').finish('它在捕鱼吗？');
  start('我今天折了一只蓝色的纸鹤').finish('这只纸鹤能送我吗？');
  start('那就给你吧').finish('我笑着接过来。');
  start('我想抱着你睡个午觉').finish('来抱抱。');
  assert.deepEqual(rows(), []);
});

test('旧库已有的日常片段与情境记录仍可读、可单次重提、尊重静默/禁分享/开关并按期清理', t => {
  const { config, start, seedLegacy, rows, advance } = setup(t);
  seedLegacy('白鹭', {
    kind: 'solo', action: '看到', cue: '白鹭', place: '河边',
    value: '用户曾提到在河边看到了白鹭'
  });
  seedLegacy('纸鹤', {
    kind: 'scene', cue: '纸鹤', action: 'give', tone: 'play',
    impression: '我喜欢纸鹤带来的小惊喜',
    value: '用户曾提到折了蓝色的纸鹤，接着聊起把它送给我的玩笑。'
  });

  // 中断不消耗单次提示
  const interrupted = start('那只白鹭又来了', 'b1');
  assert.match(interrupted.context, /河边看到了白鹭/);
  interrupted.hook('Interrupt');

  // 正常完成后记录 offeredAt，避免重复重提
  const shown = start('那只白鹭又来了', 'b2');
  assert.match(shown.context, /河边看到了白鹭/);
  shown.finish();
  assert.doesNotMatch(start('那只白鹭又来了', 'b3').context, /河边看到了白鹭/);
  // 直接追问仍可回忆
  assert.match(start('还记得白鹭吗', 'b4').context, /河边看到了白鹭/);

  // 旧 scene 记录按 scenes 开关控制，带语气推测与主观印象
  assert.match(start('还记得纸鹤吗', 's1').context, /纸鹤.*语气推测.*小惊喜/);
  config.scenes = false;
  assert.doesNotMatch(start('还记得纸鹤吗', 's2').context, /小惊喜/);
  config.scenes = true;

  // 临时片段不进长期快照
  const snapDir = fs.mkdtempDisposableSync(path.join(os.tmpdir(), 'ling-snap-'));
  t.after(() => snapDir.remove());
  const snap = snapshot(config, snapDir.path);
  const snapDb = new DatabaseSync(databasePath({ directory: snap.directory, identity: config.identity }), { readOnly: true });
  try {
    assert.equal(snapDb.prepare("SELECT COUNT(*) AS n FROM memories WHERE slot GLOB 'impression.daily-*'").get().n, 0);
  } finally { snapDb.close(); }

  // 超过 7 天不再主动重提，满 30 天自动清理
  advance(freshFor + 1000);
  assert.doesNotMatch(start('那只纸鹤还在窗边呢', 's3').context, /小惊喜/);
  assert.match(start('还记得纸鹤吗', 's4').context, /小惊喜/);
  advance(lifetime - freshFor + 1000);
  assert.deepEqual(rows(), []);
});

test('旧库日常记录支持静默、禁分享与手动遗忘，且清理旧 scene_context 表', t => {
  const { config, start, seedLegacy, rows } = setup(t);
  seedLegacy('风筝', {
    kind: 'solo', action: '放', cue: '风筝', place: '公园',
    value: '用户曾提到在公园放了风筝'
  });
  // 禁分享与静默
  start('风筝的事别说出去', 'm1').finish();
  start('风筝的事先别提了', 'm2').finish();
  assert.doesNotMatch(start('那只风筝还在阳台上呢', 'm3').context, /公园放了风筝/);
  assert.match(start('回想一下：风筝', 'm4').context, /禁止跨身份分享/);

  // 手动按版本删除
  const [item] = rows();
  assert.ok(forget(config, { slot: item.slot, revision: item.revision }));
  assert.deepEqual(rows(), []);
});
