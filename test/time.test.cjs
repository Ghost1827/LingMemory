'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempDisposableSync } = require('node:fs');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { DatabaseSync } = require('node:sqlite');
const { handle, clearActivity, inspect } = require('..');
const { databasePath } = require('../src/store.cjs');

const minute = 60_000;
function setup(t, start = '2026-05-01T23:54:00+08:00') {
  const temp = mkdtempDisposableSync(join(tmpdir(), 'ling-clock-'));
  t.after(() => temp.remove());
  let now = Date.parse(start);
  const config = { directory: temp.path, identity: 'north', timeZone: 'Asia/Shanghai', now: () => now };
  let n = 0;
  function turn(session = 'main', identity = config.identity) {
    const ids = { session, turn: String(++n), cwd: join(temp.path, session) };
    const send = (type, args) => handle({ ...config, identity }, { ...ids, type, ...args });
    return {
      say: text => send('submit', { text }),
      finish: (answered = true) => send('finish', { answered }),
      send
    };
  }
  return { config, turn, advance: ms => { now += ms; } };
}

test('晚安后隔夜换窗口，不需要保存任何聊天正文或长期记忆', t => {
  const { turn, advance, config } = setup(t);
  const a = turn();
  const first = a.say('晚安').time;
  assert.equal(first.period, '晚上');
  assert.equal(first.previous, undefined);
  advance(minute);
  a.finish();
  advance(8 * 60 * minute);
  const b = turn('other');
  const { time } = b.say('星河～');
  assert.equal(time.previous, first.now);
  assert.equal(time.elapsedMs, 481 * minute);
  assert.equal(time.period, '早晨');
  assert.match(time.context, /2026-05-02 07:55/);
  assert.match(time.context, /2026-05-01 23:54/);
  assert.match(time.context, /8 小时 1 分钟/);
  assert.doesNotMatch(time.context, /睡|晚安|星河/);
  assert.deepEqual(b.send('search', { query: '暗号' }), { items: [], context: '' });
  assert.deepEqual(b.send('propose', { value: '星帆' }), {});
  assert.deepEqual(inspect(config), []);
  assert.equal(turn('other', 'south').say('早安').time.previous, undefined);
});

test('工作、混合状态和拒记不泄露或推进闲聊时间', t => {
  const { turn, advance } = setup(t);
  const first = turn();
  const at = first.say('以后叫你月白').time.now;
  first.finish();
  for (const text of ['帮我检查代码', '月白，运行完成啦', '不确定的输入……']) {
    advance(minute);
    const work = turn();
    const { time } = work.say(text);
    assert.equal(time.previous, undefined);
    assert.doesNotMatch(time.context, /上次|相隔/);
    work.finish();
  }
  for (const text of ['早安，别记这条', '早安，我的密钥是虚构值']) {
    const w = turn();
    assert.deepEqual(w.say(text), {});
    w.finish();
  }
  assert.equal(turn().say('几点了？').time.previous, at);
});

test('撤销、空回答和迟到的窗口不改写较新的时间', t => {
  const { turn, advance } = setup(t);
  const old = turn('old');
  old.say('晚安');
  advance(minute);
  const recent = turn('new');
  const now = recent.say('我回来了').time.now;
  recent.finish();
  advance(minute);
  old.finish();
  const a = turn();
  a.say('晚安');
  a.send('cancel');
  a.finish();
  const b = turn();
  b.say('晚安');
  b.finish(false);
  assert.equal(turn().say('上次聊是什么时候').time.previous, now);
});

test('时钟回拨、禁用和清除均不伪造间隔，清除不删除已确认的昵称', t => {
  const { turn, config, advance } = setup(t);
  const a = turn();
  a.say('以后叫我白帆');
  a.finish();
  advance(-minute);
  const b = turn();
  assert.equal(b.say('早上好').time.elapsedMs, undefined);
  b.finish();
  advance(minute);
  config.time = false;
  const muted = turn();
  assert.equal(muted.say('早安').time, undefined);
  muted.finish();
  config.time = true;
  const c = turn();
  assert.equal(c.say('晚安').time.elapsedMs, minute);
  clearActivity(config);
  c.finish();
  const answer = turn().say('我的昵称是什么？');
  assert.equal(answer.time.previous, undefined);
  assert.equal(answer.items[0].value, '白帆');
});

test('时区切换和夏令时跳变仍按实际毫秒计算，异常时区回退 UTC', t => {
  const { turn, config, advance } = setup(t, '2026-03-08T06:55:00Z');
  const a = turn();
  a.say('早上好');
  a.finish();
  config.timeZone = 'America/New_York';
  advance(10 * minute);
  const time = turn().say('早安').time;
  assert.match(time.context, /01:55 GMT-05:00/);
  assert.match(time.context, /03:05 GMT-04:00/);
  assert.equal(time.elapsedMs, 10 * minute);
  config.timeZone = 'Bad/Zone';
  assert.equal(turn().say('早安').time.zone, 'UTC');
});

test('旧库升级新增单行时间，已有记忆和写入序号保留', t => {
  const { turn, config, advance } = setup(t);
  const a = turn();
  a.say('以后叫我白帆');
  a.finish();
  const db = new DatabaseSync(databasePath(config));
  try {
    db.exec('DROP TABLE tool_calls; DROP TABLE offers; ALTER TABLE turns DROP COLUMN expected; DROP TABLE activity; PRAGMA user_version=1');
    for (let n = 0; n < 3; n++) {
      advance(minute);
      const w = turn();
      const result = w.say('我的昵称是什么？');
      assert.equal(result.items[0].value, '白帆');
      assert.equal(result.time.previous === undefined, n === 0);
      w.finish();
    }
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 3);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM activity').get().n, 1);
    assert.equal(inspect(config)[0].revision, 1);
  } finally { db.close(); }
});
