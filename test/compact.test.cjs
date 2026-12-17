'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { onHook } = require('../src/adapters/codex.cjs');
const { databasePath } = require('../src/store.cjs');
const { lookup, clearActivity } = require('../src/index.cjs');
const { estimateTokens } = require('../src/buffer.cjs');
const management = require('../src/management.cjs');

const kite = '昨晚我在草地上放了一只蓝鲸风筝，尾巴缠到了树上';
const reply = '下回试试红丝带。';
const ship = '今天我折好了星光纸船，还差一面帆';
const lamp = '我在书桌前做了一盏月亮纸灯，灯芯还没装';
const work = '检查项目的脚本和数据库日志';

function fixture(t, tools = true) {
  const temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), 'lm-compact-'));
  t.after(() => temp.remove());
  let now = Date.UTC(2026, 11, 17), seq = 0;
  const settings = { enabled: true, saveReply: true, ttlHours: 72, injectRecent: true, recoverAfterCompact: true };
  const config = { directory: temp.path, identity: 'fiction', enabled: true, tools, time: false,
    shortTermBuffer: settings, now: () => now };
  const cwd = path.join(temp.path, 'first');
  function hook(name, args = {}) {
    return onHook(config, name, { hook_event_name: name, session_id: 's', turn_id: String(seq), cwd, ...args });
  }
  function send(prompt, args = {}) {
    now += 1;
    seq++;
    const res = hook('UserPromptSubmit', { prompt, ...args });
    return res.hookSpecificOutput?.additionalContext || '';
  }
  function stop(message = reply, args = {}) {
    hook('Stop', { stop_hook_active: false, last_assistant_message: message, ...args });
  }
  function say(prompt, args = {}, message = reply) {
    const context = send(prompt, args);
    stop(message, args);
    return context;
  }
  function compact(id = 'c', args = {}) {
    assert.deepEqual(hook('PostCompact', { trigger: 'manual', turn_id: id, ...args }), {});
  }
  function sql(query, ...args) {
    const db = new DatabaseSync(databasePath(config));
    try { return db.prepare(query).all(...args); } finally { db.close(); }
  }
  return { config, settings, cwd, hook, send, stop, say, compact, sql, advance: ms => { now += ms; } };
}

for (const tools of [true, false]) {
  test('同窗接续只给本窗、只给一次，工具开关 ' + tools, t => {
    const f = fixture(t, tools);
    f.say('以后叫你星语');
    f.say(ship, { session_id: 'other' });
    assert.match(f.say('星语'), /星光纸船/);
    f.say(kite);
    f.compact();
    f.say(lamp, { session_id: 'busy' });
    assert.doesNotMatch(f.say(work), /风筝|纸船|纸灯/);
    const context = f.say('星语');
    assert.match(context, /本窗压缩前.*蓝鲸风筝.*红丝带/s);
    assert.doesNotMatch(context, /星光纸船|月亮纸灯/);
    f.compact();
    assert.equal(f.say('喵'), '');
    assert.equal(f.sql('SELECT count(*) AS n FROM compact_recovery')[0].n, 1);
    assert.doesNotMatch(JSON.stringify(f.sql('SELECT * FROM compact_recovery')), /风筝|红丝带|纸船|纸灯/);
  });
}

test('自动压缩不抢工作轮，未结束轮次不能补入快照，重复和乱序事件不会反复投递', t => {
  const f = fixture(t);
  f.say(kite);
  f.send(lamp);
  f.compact('first', { trigger: 'auto' });
  f.compact('second', { trigger: 'auto' });
  f.stop();
  const context = f.say('刚才聊到哪儿了？');
  assert.match(context, /蓝鲸风筝/);
  assert.doesNotMatch(context, /月亮纸灯/);
  assert.equal(f.sql('SELECT count(*) AS n FROM buffer_turns')[0].n, 2);
  f.compact('first');
  assert.equal(f.say('喵'), '');
  f.compact('third');
  assert.match(f.say('喵'), /月亮纸灯/);
});

test('没有完整授权、来源不对、缺少轮次、子代理和普通启动均无标记', t => {
  const f = fixture(t);
  f.compact();
  assert.equal(fs.existsSync(databasePath(f.config)), false);
  f.say(kite);
  for (const key of ['enabled', 'injectRecent', 'recoverAfterCompact']) {
    f.settings[key] = false;
    f.compact(key);
    f.settings[key] = true;
  }
  for (const args of [{ trigger: 'other' }, { turn_id: '' }, { agent_id: 'child' },
    { agent_type: 'worker' }, { cwd: 'relative' }, { hook_event_name: 'Stop' }]) f.compact('bad', args);
  f.hook('SessionStart', { source: 'compact' });
  assert.deepEqual(f.sql("SELECT name FROM sqlite_master WHERE name='compact_recovery'"), []);
  assert.equal(f.say('星语'), '');
});

test('拒记、静默、换话题、无关短句、疑似指代工作和更正都不会唤起旧话', t => {
  const f = fixture(t);
  for (const msg of ['这段别记', '先别提了', '换个话题', '不要继续这个话题了', '我想静静', '不用了', '小心', '小程序',
    '刚才那个卡在哪儿了？', '更正这段回忆：旧灯，回家时看见了粉色的灯。']) {
    f.say(kite);
    f.compact(msg);
    assert.doesNotMatch(f.say(msg), /蓝鲸风筝/, msg);
    assert.doesNotMatch(f.say('喵'), /蓝鲸风筝/, msg);
  }
});

test('更换身份、项目、授权与会话范围均隔离', t => {
  const f = fixture(t);
  f.say(kite);
  f.compact();
  f.config.identity = 'other';
  assert.equal(f.say('喵'), '');
  f.config.identity = 'fiction';
  assert.equal(f.say('喵', { cwd: path.join(f.cwd, 'second') }), '');
  assert.equal(f.say('喵'), '');
  f.compact('new');
  f.sql('UPDATE buffer_control SET auth_version=auth_version+1');
  assert.equal(f.say('喵'), '');
});

test('时间过期、时钟回拨、暂停、清除、撤权和结束均清理标记', t => {
  const f = fixture(t);
  for (const reset of [
    () => f.advance(30 * 60000), () => f.advance(-2 * 86400000),
    () => { management.pauseBuffer(f.config); management.resumeBuffer(f.config); },
    () => clearActivity(f.config),
    () => { management.revokeBuffer(f.config); management.reauthorizeBuffer(f.config); },
    () => management.clearBuffer(f.config),
    () => f.hook('SessionEnd')
  ]) {
    f.say(kite);
    f.compact();
    assert.equal(f.sql('SELECT * FROM compact_recovery').length, 1);
    reset();
    management.purgeBuffer(f.config);
    assert.deepEqual(f.sql('SELECT * FROM compact_recovery'), []);
  }
});

test('本机删段、权限收紧都不回退到其他窗口或旧话题', t => {
  const f = fixture(t);
  f.say(kite);
  f.say(ship, { session_id: 'other' });
  f.compact();
  management.deleteBufferSegment(f.config, f.sql("SELECT segment_id FROM buffer_turns WHERE content LIKE '%蓝鲸风筝%'")[0].segment_id);
  assert.equal(f.say('喵'), '');
  f.say(kite);
  f.compact('muted');
  f.sql("UPDATE buffer_turns SET permissions=json_set(permissions,'$.proactiveMention',json('false'))");
  assert.equal(f.say('喵'), '');
});

test('完整背景超过宿主总预算后不再重复尝试', t => {
  const f = fixture(t);
  f.say(lamp);
  f.compact('tight');
  f.config.maxContextTokens = 1;
  assert.equal(f.say('喵'), '');
  f.config.maxContextTokens = 1500;
  assert.equal(f.say('喵'), '');
  f.compact('new');
  assert.match(f.say('喵'), /月亮纸灯/);
});

test('其他窗口两步忘掉最新一轮，不补回同段相邻事件', t => {
  const f = fixture(t);
  f.say(ship);
  f.say(kite);
  f.compact();
  const other = { session_id: 'review' };
  assert.match(f.say('忘掉蓝鲸风筝那件事', other), /蓝鲸风筝/);
  f.say('确认忘掉蓝鲸风筝', other);
  assert.equal(f.sql('SELECT count(*) AS n FROM buffer_turns')[0].n, 1);
  assert.equal(f.say('喵'), '');
  assert.deepEqual(lookup(f.config, { query: '蓝鲸风筝' }).items, []);
  assert.equal(lookup(f.config, { query: '星光纸船' }).items.length, 1);
});

test('已命中原有的待续约定时不重复注入，第二轮也不重试', t => {
  const f = fixture(t);
  f.say('明天继续聊海边日落');
  f.say(kite);
  f.compact();
  const context = f.say('上次聊到哪儿了？');
  assert.match(context, /海边日落/);
  assert.doesNotMatch(context, /蓝鲸风筝/);
  assert.equal(f.say('喵'), '');
});

test('临时关闭开关、损坏的段或轮权限不允许读取', t => {
  for (const field of ['enabled', 'injectRecent', 'recoverAfterCompact', 'buffer_segments', 'buffer_turns']) {
    const f = fixture(t);
    f.say(kite);
    f.compact();
    if (field.startsWith('buffer_')) f.sql("UPDATE " + field + " SET permissions='{}'");
    else f.settings[field] = false;
    assert.equal(f.say('喵'), '');
    if (!field.startsWith('buffer_')) f.settings[field] = true;
    assert.equal(f.say('喵'), '');
  }
});

test('严格整轮预算、最后两轮、禁分享和用户侧来源', t => {
  const f = fixture(t);
  for (const msg of [ship, kite, lamp]) f.say(msg);
  f.compact();
  f.settings.saveReply = false;
  f.sql("UPDATE buffer_turns SET permissions=json_set(permissions,'$.crossIdentityShare',json('false')) WHERE content LIKE '%蓝鲸风筝%'");
  const context = f.say('喵');
  assert.ok(estimateTokens(context) <= 240);
  assert.match(context, /仅用户侧.*蓝鲸风筝.*禁止跨身份分享.*月亮纸灯/);
  assert.doesNotMatch(context, /星光纸船|红丝带/);
  f.say('那天我在山谷里看到了' + '蓝色的风筝'.repeat(80));
  f.compact('long');
  assert.equal(f.say('喵'), '');
});

test('旧回复在关闭 saveReply 后不再进入自动和主动检索，重新启用不丢数据', t => {
  const f = fixture(t);
  f.say(kite);
  f.settings.saveReply = false;
  const other = f.say('星语', { session_id: 'new' });
  assert.match(other, /仅用户侧.*蓝鲸风筝/);
  assert.doesNotMatch(other, /红丝带/);
  assert.deepEqual(lookup(f.config, { query: '红丝带' }).items, []);
  assert.doesNotMatch(JSON.stringify(lookup(f.config, { query: '蓝鲸风筝' })), /红丝带/);
  assert.doesNotMatch(f.say('回想一下：红丝带'), /蓝鲸风筝|红丝带/);
  f.settings.saveReply = true;
  assert.match(JSON.stringify(lookup(f.config, { query: '红丝带' })), /蓝鲸风筝/);
});

test('主动清理返回本次事务真实过期数，后续访问不会再次计数', t => {
  const f = fixture(t);
  f.say(kite);
  f.compact();
  f.advance(73 * 3600000);
  const result = management.purgeBuffer(f.config);
  assert.equal(result.expiredCompleted, 1);
  assert.equal(result.expiredSegments, 1);
  assert.equal(management.purgeBuffer(f.config).expiredCompleted, 0);
  assert.equal(f.say('星语'), '');
});

test('长回复挤占预算时保留完整用户原句及禁分享边界', t => {
  const f = fixture(t);
  f.say(kite, {}, '风吹过树梢'.repeat(48));
  assert.equal(f.sql('SELECT length(assistant_reply) n FROM buffer_turns')[0].n, 240);
  f.sql("UPDATE buffer_turns SET permissions=json_set(permissions,'$.crossIdentityShare',json('false'))");
  f.compact();
  const text = f.say('喵');
  assert.match(text, /仅用户侧.*蓝鲸风筝.*尾巴缠到了树上.*禁止跨身份分享/);
  assert.doesNotMatch(text, /风吹过树梢/);
  assert.ok(estimateTokens(text) <= 240);
  assert.equal(f.say('喵'), '');
});

for (const reset of ['过期', '暂停再恢复']) {
  test('同窗已接续后' + reset + '不会再拿别窗旧话', t => {
    const f = fixture(t);
    f.say(ship, { session_id: 'other' });
    assert.doesNotMatch(f.say(kite), /星光纸船/);
    f.compact();
    assert.match(f.say('喵'), /蓝鲸风筝/);
    if (reset === '过期') f.advance(31 * 60000);
    else { management.pauseBuffer(f.config); management.resumeBuffer(f.config); }
    assert.equal(f.say('喵'), '');
    assert.match(f.say('喵', { session_id: 'fresh' }), /星光纸船/);
  });
}

test('只做过工作的窗口压缩不消耗首次跨窗闲聊，重放空事件也不获取后来记录', t => {
  const f = fixture(t);
  f.say(ship, { session_id: 'other' });
  f.say(work);
  f.compact('empty', { trigger: 'auto' });
  assert.match(f.say('早安'), /星光纸船/);
  f.say(kite);
  f.compact('empty', { trigger: 'auto' });
  assert.equal(f.say('喵'), '');
  f.advance(31 * 60000);
  assert.equal(f.say('喵'), '');
});

for (const prompt of ['星语，早安', '早安，星语', '星语，刚才聊到哪儿了？', '星语，上次聊到哪儿了？',
  '星语？', '接着上次聊', '继续上次的话题']) {
  test('已确认称呼与续问可接续一次 ' + prompt, t => {
    const f = fixture(t);
    f.say('以后叫你星语');
    f.say(kite);
    f.compact();
    assert.match(f.say(prompt), /本窗压缩前.*蓝鲸风筝/s);
    assert.equal(f.say('喵'), '');
  });
}

test('回拨时取消待投递但保留已消费和未消费的事件摘要', t => {
  for (const used of [true, false]) {
    const f = fixture(t);
    f.say(kite);
    f.advance(10000);
    f.compact();
    if (used) assert.match(f.say('喵'), /蓝鲸风筝/);
    f.advance(-2000);
    f.compact();
    f.advance(3000);
    assert.equal(f.say('喵'), '');
    f.advance(31 * 60000);
    management.purgeBuffer(f.config);
    assert.deepEqual(f.sql('SELECT * FROM compact_recovery'), []);
  }
});

test('停用助手回复后仍可按旧回复遗忘，仅显示用户侧核对标签', t => {
  const f = fixture(t);
  f.say(kite);
  f.settings.saveReply = false;
  const check = f.say('忘掉红丝带那件事');
  assert.doesNotMatch(check, /下回试试/);
  assert.match(check, /唯一匹配.*蓝鲸风筝/);
  f.say('确认忘掉红丝带');
  assert.deepEqual(f.sql('SELECT * FROM buffer_turns'), []);
});

test('同窗问候只匹配该身份已确认的称呼，不把其他名字当成默认别名', t => {
  const f = fixture(t);
  f.say('以后叫你星帆');
  f.say(kite);
  f.compact('wrong');
  assert.doesNotMatch(f.say('星语，早安'), /蓝鲸风筝/);
  assert.doesNotMatch(f.say('喵'), /蓝鲸风筝/);
  f.compact('right');
  assert.match(f.say('星帆，早安'), /蓝鲸风筝/);
});

test('本窗压缩后的问候不会因同词被其他窗口的短期线索抢占', t => {
  const f = fixture(t);
  f.say('以后叫你星帆');
  f.say(kite);
  f.compact();
  f.say('星帆，早安，今天我折好了星光纸船', { session_id: 'other' });
  const context = f.say('星帆，早安');
  assert.match(context, /本窗压缩前.*蓝鲸风筝/s);
  assert.doesNotMatch(context, /星光纸船/);
});

test('带称呼的续问优先接上已约定的话题，不混入压缩前的闲聊', t => {
  const f = fixture(t);
  f.say('以后叫你星语');
  f.say('明天继续聊海边日落');
  f.say(kite);
  f.compact();
  const context = f.say('星语，上次聊到哪儿了？');
  assert.match(context, /海边日落/);
  assert.doesNotMatch(context, /蓝鲸风筝/);
  assert.equal(f.say('喵'), '');
});

test('多条旧回复命中遗忘时只列出用户侧标签，不能误删任一条', t => {
  const f = fixture(t);
  f.say(kite);
  f.say(ship, {}, '也可以系一条红丝带装饰。');
  f.settings.saveReply = false;
  const context = f.say('忘掉红丝带那件事');
  assert.match(context, /多条/);
  assert.match(context, /蓝鲸风筝/);
  assert.match(context, /星光纸船/);
  assert.doesNotMatch(context, /下回试试|也可以系/);
  f.say('确认忘掉红丝带');
  assert.equal(f.sql('SELECT * FROM buffer_turns').length, 2);
});
