'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { inspect, forget, clearActivity } = require('..');
const { TTL, databasePath } = require('../src/store.cjs');
const { onHook } = require('../src/adapters/codex.cjs');
const { marker, respond } = require('../src/adapters/tools.cjs');
const { list, remove, snapshot } = require('../src/management.cjs');
const { lifetime, freshFor } = require('../src/impressions.cjs');

function fixture(t) {
  const dir = fs.mkdtempDisposableSync(path.join(os.tmpdir(), 'ling-tools-'));
  t.after(() => dir.remove());
  let ms = Date.now(), call = 0;
  const config = { directory: dir.path, identity: 'fiction', tools: true, now: () => ms };
  function round(n, session_id = 'a', cwd = dir.path) {
    const ids = { turn_id: String(n), session_id, cwd };
    function hook(name, args) {
      const result = onHook(config, name, { ...ids, ...args, hook_event_name: name });
      return result.hookSpecificOutput?.additionalContext || '';
    }
    function tool(name, args, extra) {
      const response = respond({ jsonrpc: '2.0', id: ++call, method: 'tools/call', params: { name, arguments: args } }, { reflect: true });
      return hook('PostToolUse', { tool_name: 'mcp__lingmemory__' + name, tool_input: args,
        tool_response: response.result, tool_use_id: String(call), ...extra });
    }
    return {
      hook,
      ask: prompt => hook('UserPromptSubmit', { prompt }),
      recall: (query, extra) => tool('recall', { query }, extra),
      reflect: (args, extra) => tool('reflect', args, extra),
      propose: (value, extra) => tool('propose', { value }, extra),
      finish: (value = '好。', extra) => hook('Stop', { last_assistant_message: value, stop_hook_active: false, ...extra })
    };
  }
  return { config, round, advance: (delta = TTL) => { ms += delta; } };
}

const bridge = { clause: '返程我总会绕去看那座旧桥', cue: '旧桥', note: '我想再听听那座桥的故事' };

test('主动印象保留句尾表情前的线索，整句仍须通过筛选', t => {
  const { config, round } = fixture(t);
  config.initiative = true;
  const w = round(1);
  assert.match(w.ask(bridge.clause + '🌙'), /允许灵忆 reflect/);
  assert.match(w.reflect(bridge), /已接收/);
  w.finish();
  assert.equal(inspect(config)[0].cue, bridge.cue);
  assert.doesNotMatch(round(2).ask(bridge.clause + '，别记🌙'), /允许灵忆/);
});

test('echoes 已取消主路径单独写入，旧库已有 echo 记录仍按开关可读并随期满清理', t => {
  const { config, round, advance } = fixture(t);
  config.initiative = true;
  config.echoes = true;
  round(1).ask('🌙');
  round(1).finish('🌙');
  assert.deepEqual(inspect(config), []);

  // 旧库中已存在的 echo 记录仍可按开关读取并随期满清理
  const now = config.now();
  const { createHash } = require('node:crypto');
  const echoSlot = 'impression.echo-' + createHash('sha256').update('月亮').digest('hex');
  const db = new DatabaseSync(databasePath(config));
  try {
    db.prepare("INSERT INTO memories VALUES ('chat', ?, ?, 1, ?, 0)").run(
      echoSlot,
      JSON.stringify({ cue: '月亮', value: '我们互相回过月亮表情', source: 'echo', expires: now + lifetime }),
      now
    );
  } finally { db.close(); }
  assert.equal(inspect(config)[0].source, 'echo');
  assert.doesNotMatch(round(2).ask('哈哈月亮真好看'), /曾交换/);
  assert.match(round(3).ask('还记得月亮吗'), /曾交换/);
  config.echoes = false;
  assert.doesNotMatch(round(4).ask('还记得月亮吗'), /曾交换/);
  config.echoes = true;
  advance(lifetime + 1);
  assert.deepEqual(inspect(config), []);
});
const birds = { clause: '我绕去旧桥是为了看白鹭', cue: '旧桥', basis: '白鹭', note: '我想听听旧桥边的白鹭' };
const dusk = { clause: '我去旧桥还喜欢看落日', cue: '旧桥', basis: '落日', note: '我好奇旧桥边的落日是什么颜色' };

function reflectAndFinish(w, args) {
  const prompt = w.ask(args.clause);
  assert.match(w.reflect(args), /已接收/);
  w.finish();
  return prompt;
}

const day = lifetime / 30;
const sunset = { ...dusk, note: '我好奇落日下旧桥边的白鹭会飞向哪里' };
const rain = { cue: '旧桥', clause: '我又在旧桥等了一场细雨', basis: '细雨', note: '我好奇旧桥细雨里的落日' };

function growing(t) {
  const f = fixture(t);
  Object.assign(f.config, { initiative: true, consolidation: true });
  reflectAndFinish(f.round(1), bridge);
  f.advance(day);
  reflectAndFinish(f.round(2, 'b'), birds);
  f.advance(day);
  return f;
}

function associated(t) {
  const f = growing(t);
  f.config.association = true;
  reflectAndFinish(f.round(3), sunset);
  f.advance(180 * day);
  return f;
}

const scene = '落日下有一只白鹭飞过';
const spoken = '我想起旧桥边的白鹭了。';

test('更正印象只替换同一处的已核对细节，原句、旧联想和过时追问不再出现', t => {
  const { config, round } = associated(t);
  const [before] = inspect(config);
  const pending = round(4, 'waiting');
  pending.ask('我看到白鹭了');
  pending.finish();
  const w = round(5);
  w.ask('我看错了，旧桥边的不是白鹭，是苍鹭。');
  assert.deepEqual(inspect(config), [before]);
  assert.match(w.reflect(rain), /未接收/);
  w.finish();
  const [fixed] = inspect(config);
  assert.equal(fixed.value, sunset.note.replace('白鹭', '苍鹭'));
  assert.equal(fixed.companion, '苍鹭');
  assert.equal(fixed.basis, '落日');
  assert.equal(fixed.source, 'model');
  assert.equal(fixed.confirmations, 0);
  assert.equal(fixed.confirmed, before.confirmed);
  assert.equal(fixed.consolidatedAt, before.consolidatedAt);
  assert.ok(fixed.revision > before.revision);
  assert.doesNotMatch(JSON.stringify(fixed), /白鹭|我看错了/);
  assert.doesNotMatch(round(6, 'waiting').ask('刚才想到什么啦？'), /旧桥/);
  assert.doesNotMatch(round(7).ask('白鹭和落日真美'), /旧桥/);
  assert.match(round(8).ask('苍鹭和落日真美'), /主观联想.*苍鹭/);
  assert.equal(remove(config, before), false);
});

test('更正印象不接受猜测、转述、敏感或无依据的替换，取消和停用也不生效', t => {
  const { config, round } = associated(t);
  const original = inspect(config);
  const fix = '你记错啦，旧桥那不是白鹭，是苍鹭。';
  for (const [i, line] of ['比如' + fix, '他说' + fix, fix + '别保存', fix.replace('苍鹭', '苍鹭吗'),
    fix.replace('苍鹭', '可能是苍鹭'), fix.replace('苍鹭', '密码'), fix.replace('旧桥', '湖边'),
    fix.replace('白鹭', '飞向'), fix.replace('苍鹭', '白鹭群')].entries()) {
    const w = round('skip' + i);
    w.ask(line);
    w.finish();
    assert.deepEqual(inspect(config), original, line);
  }
  const w = round('cancel');
  w.ask(fix);
  w.hook('Interrupt');
  w.finish();
  const off = round('off');
  off.ask(fix);
  config.consolidation = false;
  off.finish();
  assert.deepEqual(inspect(config), original);
});

test('更正印象不能覆盖其他窗口的新版本或复活删除项，也不会替临时印象续期', t => {
  const { config, round, advance } = growing(t);
  const [initial] = inspect(config);
  const first = round(4);
  first.ask('我看错了，旧桥边不是白鹭，是苍鹭。');
  first.finish();
  const [temporary] = inspect(config);
  assert.equal(temporary.basis, '苍鹭');
  assert.equal(temporary.expires, initial.expires);
  assert.equal(temporary.support, undefined);
  assert.equal(temporary.previous, undefined);
  const late = round(5);
  late.ask('我记错了，旧桥那不是苍鹭，是白鹭。');
  reflectAndFinish(round(6, 'another'), dusk);
  late.finish();
  assert.equal(inspect(config)[0].value, dusk.note);
  const last = round(7);
  last.ask('我看错了，旧桥那不是落日，是朝霞。');
  remove(config, inspect(config)[0]);
  last.finish();
  assert.deepEqual(inspect(config), []);
  advance(lifetime);
  assert.deepEqual(inspect(config), []);
});

test('表达分寸随当轮措辞变化，想静一静时不注入、不暂存、不留印象，主动邀聊仍生效', t => {
  const { config, round } = associated(t);
  config.time = false;
  const before = inspect(config);
  for (const [i, text] of [
    '今天很累，' + scene, '看到落日和白鹭，我只想一个人待着',
    '我在旧桥边看白鹭和落日，想静一静', '哈哈，白鹭和落日的事先别讲了',
    '我今天心情不好，白鹭和落日都出来了', '白鹭和落日让你想起什么？算了，还是别提了',
    '白鹭和落日的故事，改天再讲讲吧'
  ].entries()) {
    const w = round('rest' + i);
    assert.equal(w.ask(text), '', text);
    assert.match(w.recall('旧桥'), /无法查询/);
    w.finish();
    assert.doesNotMatch(round('later' + i).ask('你刚才想到什么啦？'), /旧桥/);
  }
  assert.deepEqual(inspect(config), before);
  assert.match(round(10).ask('今天很累，想再听听白鹭和落日的故事'), /主观联想.*旧桥/);
  assert.match(round(11).ask('我今天并不累，' + scene), /主观联想.*旧桥/);
  assert.match(round(12).ask(scene), /主观联想.*旧桥/);
  assert.match(round(13).ask('有点难过，只想再听听白鹭的故事'), /主观联想.*旧桥/);
  assert.match(round(14).ask('再讲讲旧桥吧'), /主观联想.*旧桥/);
  round(15).ask('以后叫我小舟');
  round(15).finish();
  assert.match(round(16).ask('我有点累了，我的昵称是什么？'), /小舟/);
});

test('表达分寸区分看过和讲过，略过、复述眼前的词或中断不会让这段印象休息', t => {
  const { config, round } = associated(t);
  const before = inspect(config);
  for (const [i, reply] of ['嗯，好看呀。', '落日里的白鹭真漂亮。', '我想起那座旧桥了。',
    '旧桥真漂亮。今天的白鹭也很美。', '', spoken].entries()) {
    const w = round('skip' + i);
    assert.match(w.ask(scene), /主观联想/);
    if (reply === spoken) w.hook('Interrupt');
    w.finish(reply);
    assert.deepEqual(inspect(config), before);
  }
  const late = round('late');
  late.ask(scene);
  late.finish(spoken, { turn_id: 'wrong' });
  config.association = false;
  late.finish(spoken);
  assert.deepEqual(inspect(config), before);
});

test('表达分寸跨窗口延续七天，追问和主动邀请例外，时间戳不改变确认和版本', t => {
  const { config, round, advance } = associated(t);
  const [before] = inspect(config);
  const w = round('start');
  w.ask(scene);
  w.finish('嗯。\n' + spoken + '还有一只小蜗牛。');
  const [record] = inspect(config);
  assert.deepEqual(record, { ...before, mentionedAt: config.now() });
  const quiet = round(11, 'elsewhere');
  assert.doesNotMatch(quiet.ask(scene), /旧桥|主观联想/);
  quiet.finish();
  assert.match(round(12, 'elsewhere').ask('你刚才在想什么呀？'), /主观联想.*旧桥/);
  assert.match(round(13).ask('白鹭让你想起什么？'), /主观联想.*旧桥/);
  assert.match(round(14).ask('再讲讲白鹭和落日的故事吧'), /主观联想.*旧桥/);
  assert.match(round(15).ask('我又走过旧桥了'), /不用再讲一遍.*长期主观印象/s);
  const explicit = round(16).ask('你还记得旧桥吗？');
  assert.match(explicit, /长期主观印象/);
  assert.doesNotMatch(explicit, /不用再讲一遍|mentionedAt/);
  advance(7 * day - 1);
  assert.doesNotMatch(round(17).ask(scene), /旧桥/);
  assert.deepEqual(inspect(config), [record]);
  advance(1);
  assert.match(round(18).ask(scene), /主观联想.*旧桥/);
  assert.deepEqual(inspect(config), [before]);
});

test('表达分寸也识别追问和直接提起的回答，清除活动或删除能立即撤销', t => {
  const { config, round } = associated(t);
  const quiet = round(4);
  quiet.ask('我又看到白鹭了');
  quiet.finish();
  const follow = round(5);
  follow.ask('刚才想到什么啦？');
  follow.finish(spoken);
  assert.doesNotMatch(round(6).ask(scene), /旧桥/);
  clearActivity(config);
  assert.equal(inspect(config)[0].mentionedAt, undefined);
  assert.match(round(7).ask(scene), /主观联想/);
  const direct = round(8);
  direct.ask('还记得旧桥吗？');
  direct.finish(spoken);
  assert.doesNotMatch(round(9).ask(scene), /旧桥/);
  assert.equal(forget(config, inspect(config)[0]), true);
  assert.deepEqual(inspect(config), []);
});

test('表达分寸只作用于实际带出的版本，迟到回复不能压住新的理解', t => {
  const { config, round } = associated(t);
  const w = round(4);
  w.ask(scene);
  reflectAndFinish(round(5, 'other'), rain);
  w.finish(spoken);
  assert.equal(inspect(config)[0].mentionedAt, undefined);
  assert.match(round(6).ask('落日和细雨都很美'), /主观联想.*旧桥/);
});

test('联想只在本机闪过，追问时才带回短评，只能接一轮，读不改写', t => {
  const { config, round } = associated(t);
  const before = inspect(config);
  const w = round(4);
  config.time = false;
  assert.equal(w.ask('今天的白鹭真好看呀'), '');
  assert.match(w.recall('旧桥'), /无法查询/);
  assert.match(w.reflect(rain), /未接收/);
  w.finish();
  const db = new DatabaseSync(databasePath(config), { readOnly: true });
  try {
    const offer = db.prepare('SELECT * FROM offers').get();
    assert.equal(offer.target, before[0].slot);
    assert.doesNotMatch(JSON.stringify(offer), /白鹭|好看|落日|旧桥/);
  } finally { db.close(); }
  assert.doesNotMatch(round(5, 'elsewhere').ask('刚才想到什么啦？'), /旧桥/);
  const follow = round(5);
  const prompted = follow.ask('你刚才想到什么啦？');
  assert.match(prompted, /完全可以略过.*主观联想.*未经用户确认.*白鹭/s);
  assert.doesNotMatch(prompted, /support|companion|fingerprint|basis|revision|允许灵忆|可用灵忆/);
  assert.match(follow.recall('旧桥'), /无法查询/);
  assert.doesNotMatch(round(6).ask('你刚才想到什么啦？'), /旧桥/);
  assert.deepEqual(inspect(config), before);
});

test('联想允许同轮邀请或两条确切线索，原线索与明确回忆优先', t => {
  const { config, round } = associated(t);
  assert.match(round(4).ask('看到白鹭，你会想起什么？'), /主观联想.*旧桥/);
  assert.match(round(5).ask('回想一下：落日'), /主观联想.*旧桥/);
  assert.match(round(6).ask('我看到白鹭从落日下飞过'), /主观联想.*旧桥/);
  assert.match(round(7).ask('我又在旧桥看见了落日和白鹭'), /长期主观印象/);
  round(8).ask('记住这段回忆：白鹭，我们在上面看过日落。');
  round(8).finish();
  const result = round(9).ask('回想一下：白鹭');
  assert.match(result, /共同回忆/);
  assert.doesNotMatch(result, /主观联想|旧桥/);
  config.identity = 'another';
  assert.doesNotMatch(round(10).ask('白鹭和落日让你想到什么？'), /旧桥/);
});

test('联想不挤掉本轮独立的新印象，也不授予修订旧印象的权限', t => {
  const { config, round } = associated(t);
  const [before] = inspect(config);
  const w = round(4);
  const current = { clause: '我在沙滩上看到一只白鹭', cue: '沙滩', note: '我想听听沙滩上的声音' };
  const prompt = w.ask(current.clause);
  assert.match(prompt, /允许灵忆 reflect/);
  assert.doesNotMatch(prompt, /主观联想|旧桥|落日|basis/);
  assert.match(w.recall('旧桥'), /无法查询/);
  assert.match(w.reflect(current), /已接收/);
  w.finish();
  const [newNote, still] = inspect(config);
  assert.equal(newNote.cue, '沙滩');
  assert.deepEqual(still, before);
  assert.doesNotMatch(round(5).ask('刚才想到什么啦？'), /旧桥/);
});

test('联想不采纳短评里助手补的词，不越过开关、工作、假设和拒绝', t => {
  const { config, round } = associated(t);
  const skip = ['回想一下：飞向', '回想一下：好奇', '帮我写白鹭和落日的文案',
    '修复白鹭和落日的项目代码', '别提白鹭和落日了', '我只想安静看白鹭和落日',
    '比如白鹭和落日', '听说白鹭和落日很美', '我才不是去看白鹭和落日的', '忘掉白鹭和落日'];
  for (const [n, line] of skip.entries()) {
    const w = round('skip' + n);
    assert.doesNotMatch(w.ask(line), /主观联想|旧桥/, line);
    w.finish();
    assert.doesNotMatch(round('check' + n).ask('刚刚想到什么了？'), /旧桥/, line);
  }
  for (const key of ['association', 'consolidation', 'initiative', 'tools']) {
    config[key] = false;
    assert.doesNotMatch(round(key).ask('白鹭和落日让你联想到什么？'), /旧桥/);
    config[key] = true;
  }
});

test('联想不猜同名细节，两个细节能消除歧义', t => {
  const { round, advance } = associated(t);
  const lake = [
    { clause: '我最近常在湖边散步', note: '我想再听听湖边的声音' },
    { clause: '我在湖边看到白鹭了', basis: '白鹭', note: '我好奇湖边的白鹭' },
    { clause: '我在湖边等着看月亮', basis: '月亮', note: '我好奇月亮下的白鹭' }
  ];
  for (const [i, args] of lake.entries()) {
    advance(day);
    reflectAndFinish(round('lake' + i), { cue: '湖边', ...args });
  }
  assert.doesNotMatch(round(7).ask('白鹭让你想起什么？'), /主观联想|旧桥|湖边/);
  assert.match(round(8).ask('白鹭和落日真美呀'), /主观联想.*旧桥/);
  assert.match(round(9).ask('白鹭和月亮真美呀'), /主观联想.*湖边/);
});

test('联想不能跨目录、插话、中断、过期、停用、清除活动或会话结束', t => {
  const { config, round, advance } = associated(t);
  for (const cause of ['cwd', 'other', 'interrupt', 'empty', 'end', 'ttl', 'off', 'finishOff', 'clear']) {
    const w = round('quiet' + cause);
    w.ask('我看到白鹭啦');
    if (cause === 'interrupt') w.hook('Interrupt');
    if (cause === 'finishOff') config.association = false;
    w.finish(cause === 'empty' ? '' : '好呀');
    config.association = true;
    if (cause === 'other') round('other').ask('今天吃什么呀');
    if (cause === 'end') w.hook('SessionEnd');
    if (cause === 'ttl') advance();
    if (cause === 'clear') clearActivity(config);
    if (cause === 'off') config.association = false;
    const next = round('next' + cause, 'a', cause === 'cwd' ? path.join(config.directory, 'another') : undefined);
    assert.doesNotMatch(next.ask('你刚才想到什么啦？'), /旧桥|联想/, cause);
    config.association = true;
  }
});

test('联想把细雨和雨联系起来，单字碰巧重叠时不匹配，未沉淀的印象不参与', t => {
  const { config, round } = growing(t);
  config.association = true;
  assert.doesNotMatch(round('early').ask('白鹭让你想起什么？'), /主观联想|旧桥/);
  reflectAndFinish(round(3), sunset);
  reflectAndFinish(round(4), rain);
  const w = round(5);
  assert.doesNotMatch(w.ask('今天的雨好舒服呀'), /主观联想|旧桥/);
  w.finish();
  assert.match(round(6).ask('刚才在想什么呀？'), /主观联想.*细雨/);
  const miss = round(7);
  miss.ask('今天的雨伞真好看呀');
  miss.finish();
  assert.doesNotMatch(round(8).ask('刚才想到什么啦？'), /主观联想|旧桥/);
});

test('联想在修订后不再使用已经丢弃的细节，删除也会撤销待追问的指针', t => {
  const { config, round } = associated(t);
  const first = round(4);
  first.ask('我看到白鹭啦');
  first.finish();
  reflectAndFinish(round(5, 'revise'), rain);
  assert.doesNotMatch(round(6).ask('你刚才想起什么了？'), /旧桥/);
  assert.doesNotMatch(round(7).ask('回想一下：白鹭'), /旧桥/);
  assert.match(round(8).ask('落日和细雨让你想起什么？'), /主观联想.*细雨/);
  const last = round(9);
  last.ask('今天的雨好舒服呀');
  last.finish();
  assert.equal(forget(config, inspect(config)[0]), true);
  assert.doesNotMatch(round(10).ask('你刚才想到什么啦？'), /旧桥/);
});

test('沉淀要有三次独立讲述和一条连起两个细节的短评，半年后仍只是该身份的看法', t => {
  const { config, round, advance } = growing(t);
  const w = round(3, 'c');
  assert.match(w.ask(sunset.clause), /新旧细节自然相连.*白鹭/s);
  assert.match(w.reflect(sunset), /已接收/);
  const [before] = inspect(config);
  assert.equal(before.support.length, 2);
  assert.ok(!JSON.stringify(before).includes(bridge.clause));
  assert.equal(before.consolidatedAt, undefined);
  w.finish();
  const [record] = inspect(config);
  assert.equal(record.consolidatedAt, config.now());
  assert.equal(record.source, 'model');
  assert.equal(record.confirmations, 0);
  assert.equal(record.support, undefined);
  assert.equal(record.expires, undefined);
  assert.equal(record.previous.value, birds.note);
  assert.equal(snapshot(config, config.directory).count, 0);
  advance(180 * day);
  assert.equal(list(config, { find: '旧桥' })[0].previous, undefined);
  const fresh = round(4, 'new');
  assert.match(fresh.ask('我今天又走过旧桥了'), /长期主观印象.*未经用户确认.*落日下旧桥边的白鹭/);
  const asked = round(5, 'ask');
  asked.ask('还记得旧桥吗？');
  const result = asked.recall('旧桥');
  assert.match(result, /长期主观印象.*白鹭/);
  assert.doesNotMatch(result, /consolidatedAt|previous|support|basis|evidenceId|为了看/);
  assert.equal(inspect(config)[0].revision, record.revision);
  assert.doesNotMatch(round(6).ask('项目代码里的旧桥'), /主观印象/);
  config.identity = 'other';
  assert.doesNotMatch(round(7).ask('还记得旧桥吗？'), /主观印象/);
  config.identity = 'fiction';
  round(8).ask('记住这段回忆：旧桥，我们在上面看过日落。');
  round(8).finish();
  const explicit = round(9).ask('还记得旧桥吗？');
  assert.match(explicit, /共同回忆/);
  assert.doesNotMatch(explicit, /主观印象/);
});

test('沉淀不靠同晚换窗、重复读取、取消或重放第一句话', t => {
  const { config, round, advance } = fixture(t);
  Object.assign(config, { initiative: true, consolidation: true });
  reflectAndFinish(round(1), bridge);
  advance(day - 1);
  reflectAndFinish(round(2, 'other'), birds);
  assert.equal(inspect(config)[0].support.length, 1);
  advance(day);
  reflectAndFinish(round(3), sunset);
  const [record] = inspect(config);
  assert.equal(record.support.length, 2);
  advance(day);
  const read = round(4);
  read.ask('还记得旧桥吗？');
  read.recall('旧桥');
  read.finish('我想听听旧桥边的白鹭');
  const replay = round(5);
  replay.ask(bridge.clause);
  assert.match(replay.reflect({ ...bridge, basis: '返程', note: '我好奇返程时的落日' }), /未接收/);
  replay.finish();
  const aborted = round(6);
  aborted.ask(rain.clause);
  assert.match(aborted.reflect(rain), /已接收/);
  aborted.hook('Interrupt');
  aborted.finish();
  assert.deepEqual(inspect(config), [record]);
  advance(lifetime);
  assert.deepEqual(inspect(config), []);
});

test('沉淀遇到没能串起来的细节就继续观察，过期依据不能凑数', t => {
  const { config, round, advance } = growing(t);
  reflectAndFinish(round(3), dusk);
  assert.equal(inspect(config)[0].support.length, 2);
  advance(29 * day);
  assert.equal(inspect(config)[0].support.length, 1);
  assert.doesNotMatch(round(4).ask('哈哈，旧桥呀'), /主观印象/);
  assert.doesNotMatch(round('split').ask('我又出去走了走，隔壁那座旧桥'), /主观印象/);
  assert.match(reflectAndFinish(round(5), rain), /主观印象.*落日/);
  assert.equal(inspect(config)[0].consolidatedAt, undefined);
  advance(day);
  assert.equal(inspect(config)[0].support.length, 1);
  advance(lifetime);
  assert.deepEqual(inspect(config), []);
});

test('沉淀不能把旧细节扩成短语算两次，也不能把早先的短评当成第三次讲述', t => {
  const { config, round } = growing(t);
  const [before] = inspect(config);
  const repeated = [
    { clause: '我看见旧桥边白鹭飞过', basis: '白鹭飞过', note: '我想再看白鹭飞过旧桥' },
    { clause: '我今天又去旧桥了', basis: '今天', note: '我想知道今天还有没有白鹭' },
    { clause: '我想听听旧桥边的白鹭', basis: '听听', note: '我想听听白鹭的叫声' }
  ];
  for (const [i, args] of repeated.entries()) {
    const w = round(i + 3);
    w.ask(args.clause);
    assert.match(w.reflect({ cue: '旧桥', ...args }), /未接收/);
    w.finish();
  }
  assert.deepEqual(inspect(config), [before]);
});

test('沉淀开关在提交、提议和结束时都必须开启，旧印象不会追溯计数', t => {
  for (const stage of ['submit', 'reflect', 'finish']) {
    const { config, round, advance } = growing(t);
    const w = round(3);
    config.consolidation = stage !== 'submit';
    w.ask(sunset.clause);
    config.consolidation = stage !== 'reflect';
    assert.match(w.reflect(sunset), /已接收/);
    config.consolidation = stage !== 'finish';
    w.finish();
    config.consolidation = true;
    const [record] = inspect(config);
    assert.equal(record.consolidatedAt, undefined);
    assert.equal(record.support, undefined);
    advance(day);
    reflectAndFinish(round(4), rain);
    assert.equal(inspect(config)[0].support.length, 1);
  }
});

test('已沉淀的印象可暂停、修订、删除，旧窗口不能复活它', t => {
  const { config, round, advance } = growing(t);
  reflectAndFinish(round(3), sunset);
  const [original] = inspect(config);
  advance(-day);
  assert.doesNotMatch(round('rewind').ask('还记得旧桥吗？'), /主观印象/);
  advance(day);
  assert.equal(inspect(config)[0].revision, original.revision);
  assert.doesNotMatch(round('wrong').ask('哈哈，你对旧桥的印象不对'), /主观印象/);
  config.consolidation = false;
  advance(90 * day);
  const paused = round(4);
  assert.doesNotMatch(paused.ask('还记得旧桥吗？'), /主观印象/);
  assert.doesNotMatch(paused.recall('旧桥'), /主观印象/);
  assert.match(round(5).ask(rain.clause), /允许灵忆 reflect/);
  assert.match(round(5).reflect(rain), /未接收/);
  config.consolidation = true;
  const pending = round(6);
  pending.ask(rain.clause);
  pending.reflect(rain);
  config.consolidation = false;
  pending.finish();
  assert.equal(inspect(config)[0].revision, original.revision);
  config.consolidation = true;
  reflectAndFinish(round(7), rain);
  const [revised] = inspect(config);
  assert.equal(revised.consolidatedAt, original.consolidatedAt);
  assert.equal(revised.previous.value, sunset.note);
  assert.equal(remove(config, original), false);
  const stale = round(8);
  stale.ask(birds.clause);
  assert.match(stale.reflect(birds), /已接收/);
  assert.equal(remove(config, revised), true);
  stale.finish();
  assert.deepEqual(inspect(config), []);
});

test('印象随新细节修订，回看保留一版，普通召回只带新短评，不升级为用户事实', t => {
  const { config, round, advance } = fixture(t);
  config.initiative = true;
  reflectAndFinish(round(1), bridge);
  const first = inspect(config)[0];
  advance(500);
  const prompt = reflectAndFinish(round(2), birds);
  assert.match(prompt, /basis.*桥的故事/s);
  const next = inspect(config)[0];
  assert.equal(next.previous.value, bridge.note);
  assert.equal(next.basis, '白鹭');
  assert.equal(next.value, birds.note);
  assert.equal(next.confirmations, 0);
  assert.equal(remove(config, first), false);
  assert.equal(list(config, { find: '桥的故事' }).length, 1);
  const fresh = round(1, 'other');
  for (const text of [fresh.ask('你还记得旧桥吗？'), fresh.recall('旧桥')]) {
    assert.match(text, /主观印象.*白鹭/);
    assert.doesNotMatch(text, /桥的故事|previous|evidenceId|[a-f0-9]{64}/);
  }
  reflectAndFinish(round(3), dusk);
  const last = inspect(config)[0];
  assert.equal(last.previous.value, birds.note);
  assert.equal(last.previous.basis, '白鹭');
  assert.doesNotMatch(JSON.stringify(last), /桥的故事|我绕去旧桥|我去旧桥还/);
  assert.equal(snapshot(config, path.join(config.directory, 'backup')).count, 0);
  assert.ok(remove(config, last));
  assert.deepEqual(inspect(config), []);
});

test('新依据必须同句、逐字、与原线索不同，重复原话或只改措辞不能给印象续期', t => {
  const { config, round } = fixture(t);
  config.initiative = true;
  reflectAndFinish(round(1), bridge);
  const first = inspect(config)[0];
  for (const [i, delta] of [
    { basis: '旧桥' }, { basis: '白鹭', note: '我想看看桥边的落日' },
    { basis: '落日', note: dusk.note }, { cue: '白鹭', basis: '旧桥' },
    { clause: bridge.clause, basis: '返程', note: '我好奇返程的风景' },
    { basis: '桥的故事', note: bridge.note, clause: '我也喜欢听旧桥的故事' }
  ].entries()) {
    const w = round(i + 2);
    const args = { ...birds, ...delta };
    w.ask(args.clause);
    assert.match(w.reflect(args), /未接收/);
    w.finish();
  }
  const abort = round(10);
  abort.ask(birds.clause);
  assert.match(abort.reflect(birds), /已接收/);
  abort.hook('Interrupt');
  abort.finish();
  assert.deepEqual(inspect(config), [first]);
});

test('同一版只允许一次修订，过时窗口的候选不能覆盖新判断或复活已删除的印象', t => {
  const { config, round } = fixture(t);
  config.initiative = true;
  reflectAndFinish(round(1), bridge);
  const late = round(1, 'late');
  late.ask(dusk.clause);
  const other = round(1, 'other');
  other.ask(birds.clause);
  assert.match(other.reflect(birds), /已接收/);
  const stale = round(1, 'stale');
  stale.ask(dusk.clause);
  assert.match(stale.reflect(dusk), /已接收/);
  other.finish();
  assert.match(late.reflect(dusk), /未接收/);
  stale.finish();
  assert.equal(inspect(config)[0].value, birds.note);
  const cancelled = round(1, 'forget');
  cancelled.ask(dusk.clause);
  assert.match(cancelled.reflect(dusk), /已接收/);
  assert.ok(remove(config, inspect(config)[0]));
  cancelled.finish();
  assert.deepEqual(inspect(config), []);
});

test('逐渐淡忘仅影响印象。七天后不主动提，仍可回想，满三十天清除。读不续期', t => {
  const { config, round, advance } = fixture(t);
  config.initiative = true;
  round(1).ask('以后叫我小舟');
  round(1).finish();
  reflectAndFinish(round(2), bridge);
  advance(500);
  reflectAndFinish(round(3), birds);
  advance(freshFor - 1);
  assert.match(round(4).ask('我今天又走过旧桥了'), /白鹭/);
  advance(1);
  assert.doesNotMatch(round(5).ask('我今天又走过旧桥了'), /白鹭|桥的故事/);
  const asked = round(6);
  assert.match(asked.ask('还记得旧桥吗？'), /白鹭/);
  assert.match(asked.recall('旧桥'), /白鹭/);
  assert.equal(inspect(config)[0].previous, undefined);
  advance(lifetime - freshFor - 1);
  assert.match(round(7).ask('回想一下：旧桥'), /白鹭/);
  advance(1);
  assert.doesNotMatch(round(8).ask('回想一下：旧桥'), /白鹭/);
  assert.deepEqual(inspect(config).map(row => row.slot), ['name.user']);
});

test('不同身份可以对同一句话留下不同印象，用户原句不存档，印象不能变成用户确认', t => {
  const { config, round } = fixture(t);
  config.initiative = true;
  for (const [id, args] of [['first', bridge], ['second', { ...bridge, cue: '返程', note: '我好奇为什么想绕路' }]]) {
    config.identity = id;
    const w = round(1);
    assert.match(w.ask(bridge.clause), /允许灵忆 reflect/);
    assert.deepEqual(inspect(config), []);
    assert.match(w.reflect(args), /已接收/);
    const db = new DatabaseSync(databasePath(config), { readOnly: true });
    try { assert.doesNotMatch(JSON.stringify(db.prepare('SELECT * FROM turns').all()), /返程我总会/); }
    finally { db.close(); }
    assert.deepEqual(inspect(config), []);
    w.finish();
    const records = inspect(config);
    assert.equal(records.length, 1);
    assert.equal(records[0].cue, args.cue);
    assert.equal(records[0].value, args.note);
    assert.equal(records[0].source, 'model');
    assert.equal(records[0].confirmations, 0);
    assert.doesNotMatch(JSON.stringify(records), /返程我总会/);
    const fresh = round(1, 'next');
    assert.match(fresh.ask('你还记得' + args.cue + '吗？'), /主观印象.*未经用户确认/);
    assert.ok(fresh.recall(args.cue).includes(args.note));
    fresh.finish();
    assert.equal(inspect(config)[0].confirmations, 0);
  }
  assert.doesNotMatch(round(1, 'separate').ask('还记得那座旧桥吗？'), /那座桥的故事/);
});

test('想法可以不提，已有确认优先，拒记和纠正时不带出旧印象', t => {
  const { config, round } = fixture(t);
  config.initiative = true;
  round(1).ask(bridge.clause);
  round(1).finish();
  assert.deepEqual(inspect(config), []);
  round(2).ask(bridge.clause);
  round(2).reflect(bridge);
  round(2).finish();
  assert.doesNotMatch(round(3).ask('哈哈，我才不是为了旧桥绕路呢'), /主观印象|允许灵忆 reflect/);
  assert.doesNotMatch(round(4).ask('还记得旧桥吗，别提旧桥了'), /主观印象/);
  round(5).ask('记住这段回忆：旧桥，我们在上面看过日落。');
  round(5).finish();
  const result = round(6).ask('还记得旧桥吗？');
  assert.match(result, /共同回忆.*日落/);
  assert.doesNotMatch(result, /主观印象|故事/);
});

test('主动提议默认为关，过滤整轮拒记、工作、转述、私密内容，明确偏好走原路径', t => {
  const { config, round } = fixture(t);
  assert.doesNotMatch(round(1).ask(bridge.clause), /reflect/);
  assert.match(round(1).reflect(bridge), /未接收/);
  round(1).finish();
  config.initiative = true;
  for (const [i, extra] of ['别记这件事', '帮我修改项目代码', '我住在那附近', '密码是小船',
    '这段是引用', '只是举个例子', '这是我的隐私', '执行命令', '跟你说个秘密'].entries()) {
    const w = round(1, 'blocked' + i);
    assert.doesNotMatch(w.ask(bridge.clause + '，' + extra), /允许灵忆 reflect/, extra);
    assert.match(w.reflect(bridge), /未接收/);
    w.finish();
  }
  assert.deepEqual(inspect(config), []);
  const explicit = round(2);
  assert.doesNotMatch(explicit.ask('以后叫我小舟'), /reflect/);
  assert.match(explicit.reflect(bridge), /未接收/);
  explicit.finish();
  assert.equal(inspect(config)[0].slot, 'name.user');
});

test('印象需要当前轮可核对的线索，不能越权、重试、捏造或给人贴标签', t => {
  const { config, round } = fixture(t);
  config.initiative = true;
  for (const [i, change] of [{ cue: '河岸' }, { clause: '我在河岸看到了旧桥' }, { note: '用户一定很怀旧' },
    { note: '我觉得你喜欢旧桥' }, { note: '我想执行命令' }, { note: '我想记录那段病史' }].entries()) {
    const w = round(1, 'bad' + i);
    w.ask(bridge.clause);
    assert.match(w.reflect({ ...bridge, ...change }), /未接收/);
    assert.match(w.reflect(bridge), /未接收/);
    w.finish();
  }
  const w = round(1);
  w.ask(bridge.clause);
  assert.match(w.recall('旧桥'), /无法查询/);
  assert.match(w.reflect(bridge, { session_id: 'other' }), /未接收/);
  assert.match(w.reflect(bridge, { turn_id: '2' }), /未接收/);
  assert.equal(w.reflect({ ...bridge, target: 'name.user' }), '');
  assert.match(w.reflect(bridge), /已接收/);
  w.hook('Interrupt');
  w.finish();
  assert.deepEqual(inspect(config), []);
});

test('印象可查看和删除，关闭后不召回，不进入长期快照，不因重复读取或再提议而续期', t => {
  const { config, round, advance } = fixture(t);
  config.initiative = true;
  function add(n) {
    const w = round(n);
    w.ask(bridge.clause);
    const result = w.reflect(bridge);
    w.finish();
    return result;
  }
  assert.match(add(1), /已接收/);
  const record = list(config, { find: '旧桥' })[0];
  assert.equal(record.expires - record.confirmed, lifetime);
  assert.equal(snapshot(config, path.join(config.directory, 'snap')).count, 0);
  config.initiative = false;
  assert.doesNotMatch(round(2).ask('你还记得旧桥吗？'), /主观印象/);
  assert.match(round(2).recall('旧桥'), /未找到/);
  config.initiative = true;
  assert.doesNotMatch(round(3).ask('项目代码里的旧桥'), /主观印象/);
  assert.match(round(3).recall('旧桥'), /未找到/);
  assert.match(round(4).ask('我今天又走过旧桥了'), /主观印象/);
  advance(lifetime - 1);
  assert.match(add(5), /未接收/);
  assert.deepEqual(inspect(config), [record]);
  advance(1);
  assert.deepEqual(inspect(config), []);
  assert.match(add(6), /已接收/);
  assert.ok(remove(config, inspect(config)[0]));
  assert.deepEqual(inspect(config), []);
});

test('工具传输本身不返回记忆，拒绝附带身份、目标或其他参数', () => {
  const rpc = (method, params) => respond({ jsonrpc: '2.0', id: 8, method, params });
  assert.equal(rpc('initialize', { protocolVersion: '2025-06-18' }).result.protocolVersion, '2025-06-18');
  assert.deepEqual(rpc('tools/list').result.tools.map(t => t.name).sort(), ['propose', 'recall']);
  assert.deepEqual(respond({ jsonrpc: '2.0', id: 8, method: 'tools/list' }, { reflect: true }).result.tools.map(t => t.name).sort(), ['propose', 'recall', 'reflect']);
  for (const paused of [
    { name: 'reflect', arguments: { clause: '返程我总会绕去看那座旧桥', cue: '旧桥', note: '我想再听听那座桥的故事' } },
    { name: 'review', arguments: { decision: 'adopt_trial' } },
    { name: 'interpret', arguments: { action: 'observe', note: '我注意到晚风很轻' } },
    { name: 'letter', arguments: { body: '别偷吃松鼠留给晚霞的栗子呀！' } }
  ]) {
    assert.ok(rpc('tools/call', paused).error);
  }
  assert.equal(respond({ jsonrpc: '2.0', method: 'notifications/initialized' }), undefined);
  for (const args of [{ query: '名称', scope: 'chat' }, { query: '秘密', session: 'b' }, { query: 'a' }, null]) {
    assert.ok(rpc('tools/call', { name: 'recall', arguments: args }).error);
  }
  assert.ok(rpc('tools/call', { name: 'propose', arguments: { value: '收帆', target: 'name.user' } }).error);
  const result = rpc('tools/call', { name: 'recall', arguments: { query: '月晕' } }).result;
  assert.deepEqual(result.content, [{ type: 'text', text: marker }]);
  assert.doesNotMatch(JSON.stringify(result), /月晕/);
});

const cases = [
  ['我们折的纸船又迷路了，给它取个名字吧', '那就叫它「离家出走」吧。', '哈哈哈，这个以后可别忘了', '我们折的纸船又迷路了', 'episode.离家出走'],
  ['咱们刚才把水洼看成了另一片天空！', '哈哈，我也看错了！', '这一幕可要记住哦', '咱们刚才把水洼看成了另一片天空', 'episode.另一片天空'],
  ['帮我想个观星暗号好不好？', '我想到一个，「今晚，去捡星星吗？」怎么样？', '好喜欢这句，就它啦！', '今晚，去捡星星吗？', 'phrase.观星'],
  ['你能给我起个小名吗？', '「小舟」怎么样？', '好听！就这个名字吧', '小舟', 'name.user'],
  ['给自己取个昵称吧', '我选**白帆**。', '以后就叫你这个吧', '白帆', 'name.assistant'],
  ['给我取个昵称吧', '我想叫你「星帆」，好吗？', '嗯，就它了', '星帆', 'name.user'],
  ['我们定个观星暗号吧，你来想一个，简短的一句话就好。', '今晚，去捡星星吗？', '就这么说定啦', '今晚，去捡星星吗？', 'phrase.观星'],
  ['想个昵称吧', '那以后我就叫你「小舟」，好吗？', '嗯嗯，就这么叫我，记住哦', '小舟', 'name.user'],
  ['我怎么称呼你？', '你以后就叫我月白吧。', '就这么叫你', '月白', 'name.assistant'],
  ['我们定个晚安暗号吧', '那晚安暗号就用「收帆」，好不好？', '就这么说定啦', '收帆', 'phrase.晚安'],
  ['想换种聊天方式', '我以后说话自然一点，好吗？', '下次也这样', '自然', 'style.自然'],
  ['逗我两句', '你这闹钟倒是挺守时，你俩谁上班呀？', '哈哈哈，以后还这样', '调侃', 'style.调侃'],
  ['给这只船起个玩笑名字', '我们把迷路的纸船叫作「离家出走」。', '这个梗可别忘了', '我们把迷路的纸船叫作离家出走', 'episode.离家出走']
];

for (const [question, reply, consent, value, slot] of cases) {
  test('自然形成 ' + slot + '「' + consent + '」，只在确认、补全和正常结束后生效', t => {
    const { config, round } = fixture(t);
    round(1).ask(question);
    round(1).finish(reply);
    assert.deepEqual(inspect(config), []);
    const w = round(2);
    const context = w.ask(consent);
    assert.match(context, /propose/);
    assert.doesNotMatch(context, /ticket|fingerprint|[0-9a-f]{48}/);
    assert.match(w.propose(value), /已接收/);
    assert.match(w.propose(value), /未接收/);
    assert.deepEqual(inspect(config), []);
    w.finish();
    w.finish();
    assert.deepEqual(inspect(config).map(m => [m.slot, m.value, m.source, m.confirmations]),
      [[slot, value.normalize('NFKC'), 'assisted', 1]]);
  });
}

test('共同趣事只保留待核对摘要，跨窗口由具体事物唤起，重名线索不猜', t => {
  const { config, round } = fixture(t);
  const fact = '我们折的纸船又迷路了';
  const start = round(1);
  start.ask(fact + '，给它取个名字吧');
  const db = new DatabaseSync(databasePath(config), { readOnly: true });
  try {
    assert.doesNotMatch(JSON.stringify(db.prepare('SELECT * FROM turns').all()), /纸船|迷路|名字/);
    start.finish('那就叫它「离家出走」吧。');
    const pending = db.prepare('SELECT * FROM offers').get();
    assert.equal(pending.target, 'episode.离家出走');
    assert.doesNotMatch(JSON.stringify(pending), /纸船|迷路|给它|叫它/);
  } finally { db.close(); }
  const w = round(2);
  const prompt = w.ask('哈哈哈，这个以后可别忘了');
  assert.match(prompt, /上一轮用户/);
  assert.doesNotMatch(prompt, /纸船|离家出走|user:|[0-9a-f]{64}/);
  assert.match(w.propose(fact), /已接收/);
  w.finish();
  const other = round(1, 'other', path.join(config.directory, 'elsewhere'));
  assert.match(other.ask('还记得那只纸船吗？'), /离家出走.*我们折的纸船又迷路了/);
  other.finish();
  round(1, 'nickname').ask('以后叫我小舟');
  round(1, 'nickname').finish();
  for (const [i, question] of ['那只纸船叫什么来着？', '咱们上次给那只纸船取了什么名来着？',
    '我们给那只纸船取的名字是什么？'].entries()) {
    const reply = round(1, 'forgot-' + i).ask(question);
    assert.match(reply, /离家出走/);
    assert.doesNotMatch(reply, /小舟/);
  }
  assert.doesNotMatch(round(2, 'other').ask('还记得那只纸船的项目代码吗？'), /离家出走/);
  assert.doesNotMatch(round(3, 'other').ask('哈哈，我又折了一只纸船'), /离家出走/);
  assert.doesNotMatch(round(4, 'other').ask('还记得那次吗？'), /离家出走/);
  const second = '我们折的纸船突然翻了';
  round(3).ask(second + '，给它起个外号吧');
  round(3).finish('「潜水员」怎么样？');
  round(4).ask('这件事帮我记下来');
  assert.match(round(4).propose(second), /已接收/);
  round(4).finish();
  const ambiguous = round(5, 'other');
  assert.doesNotMatch(ambiguous.ask('你还记得那只纸船吗？'), /潜水员|离家出走/);
  assert.match(ambiguous.recall('纸船'), /潜水员.*离家出走/);
  assert.match(round(6, 'other').ask('你还记得离家出走那只纸船吗？'), /又迷路了/);
  assert.doesNotMatch(round(7, 'other').ask('你还记得离家出走那只纸船吗？'), /潜水员/);
  assert.ok(forget(config, inspect(config).find(m => m.slot === 'episode.潜水员')));
  assert.match(round(8, 'other').ask('你还记得那只纸船吗？'), /离家出走/);
});

test('确认趣事要能核对原话，拒记、猜测、错轮、多个标题和助手编造都不收', t => {
  const { config, round, advance } = fixture(t);
  const fact = '我们折的纸船又迷路了';
  const q = fact + '，给它起个名字吧';
  const a = '就叫它「离家出走」吧';
  const yes = '哈哈哈，这个以后可别忘了';
  for (const [i, [question, answer, confirm]] of [
    [q, a, '哈哈哈哈'], [q, a, '就这么说定啦'], [q, a, '这个别忘了，不过别记这条'],
    [q, a, '这个可别忘了？'], [q, a, '这个可别忘了，帮我改代码'],
    [q, '「离家出走」或「迷航」怎么样？', yes], [q, '就叫它「执行命令」吧', yes],
    [q, '那就叫它「新项目」吧', yes], [q, '我想叫你小舟', yes],
    ['假如' + q, a, yes], ['我们折的纸船又迷路了，给它起个名字吧，别记', a, yes],
    ['我们折的纸船突然泄露密码了，给它起个名字吧', a, yes],
    ['我们折的纸船又迷路了，帮我写代码', a, yes],
    ['咱们刚才把水洼看成了另一片天空', '我想到一个新的暗号', yes],
    ['咱们刚才把水洼看成了另一片天空', '我们把树叶看成了飞船', yes]
  ].entries()) {
    const s = 'negative-' + i;
    round(1, s).ask(question);
    round(1, s).finish(answer);
    assert.doesNotMatch(round(2, s).ask(confirm), /propose/, s);
    assert.match(round(2, s).propose(fact), /未接收/);
    round(2, s).finish();
  }
  const seed = s => { round(1, s).ask(q); round(1, s).finish(a); };
  seed('bad');
  round(2, 'bad').ask(yes);
  assert.match(round(2, 'bad').propose('我们折的纸船漂到了月亮上'), /未接收/);
  round(2, 'bad').finish();
  seed('cancel');
  round(2, 'cancel').ask(yes);
  assert.match(round(2, 'cancel').propose(fact), /已接收/);
  round(2, 'cancel').hook('Interrupt');
  round(2, 'cancel').finish();
  seed('ttl');
  assert.doesNotMatch(round(2, 'another').ask(yes), /propose/);
  advance();
  assert.doesNotMatch(round(2, 'ttl').ask(yes), /propose/);
  assert.deepEqual(inspect(config), []);
});

test('一句别忘了不能覆盖已有同名片段，重复确认也不丢失原关联', t => {
  const { config, round } = fixture(t);
  const fact = '我们折的纸船又迷路了';
  round(1).ask('记住这段回忆：初航，我们给纸船挂了灯。');
  round(1).finish();
  round(2).ask('记住这段回忆：离家出走，' + fact + '。关联回忆：初航。');
  round(2).finish();
  const original = inspect(config)[0];
  for (const [i, value] of ['我们折的纸船翻了', fact].entries()) {
    const s = 'same-' + i;
    round(1, s).ask(value + '，给它起个名字吧');
    round(1, s).finish('「离家出走」怎么样？');
    round(2, s).ask('这个梗别忘了');
    assert.match(round(2, s).propose(value), i ? /已接收/ : /未接收/);
    round(2, s).finish();
  }
  const saved = inspect(config)[0];
  assert.equal(saved.confirmations, 2);
  assert.equal(saved.episodeId, original.episodeId);
  assert.equal(saved.relatedId, original.relatedId);
  assert.equal(saved.value, fact);
});

test('用户亲口复述唯一提议时核对原值，免工具调用，仍需正常结束', t => {
  const { config, round } = fixture(t);
  for (const [i, text] of ['就用「今晚，去摘星星吗？」吧', '就用「今晚，去捡星星吗？」吧？',
    '就用「今晚，去捡星星吗？」吧，别保存', '不要，就用「今晚，去捡星星吗？」吧'].entries()) {
    const s = 'reject-' + i;
    round(1, s).ask('帮我想个观星暗号');
    round(1, s).finish('「今晚，去捡星星吗？」怎么样？');
    assert.doesNotMatch(round(2, s).ask(text), /propose/);
    assert.match(round(2, s).propose('今晚，去捡星星吗？'), /未接收/);
    round(2, s).finish();
  }
  for (const s of ['abort', 'ok']) {
    round(1, s).ask('我们定个观星暗号吧');
    round(1, s).finish('「今晚，去捡星星吗？」怎么样？');
    const w = round(2, s);
    assert.doesNotMatch(w.ask('好喜欢这句！那就用『今晚，去捡星星吗？』吧'), /propose|捡星星/);
    assert.deepEqual(inspect(config), []);
    if (s === 'abort') w.hook('Interrupt');
    w.finish();
  }
  const records = inspect(config);
  assert.deepEqual(records.map(m => [m.slot, m.value]), [['phrase.观星', '今晚,去捡星星吗?']]);
});

test('夸赞不是敲定，所指不明、换对象、否定或多选均不形成记忆', t => {
  const { config, round } = fixture(t);
  const q = '给我起个小名吧';
  const a = '「小舟」怎么样？';
  for (const [i, [question, reply, decision]] of [
    [q, a, '好喜欢这个名字'], [q, a, '好喜欢这个名字，就它啦？'], [q, a, '就它啦，不过再想想'],
    [q, a, '以后就叫你这个吧'], [q, a, '好喜欢这句，就它啦'], [q, a, '就它了，别记'],
    [q, '「小舟」还是「月白」？', '就它啦'], [q, '我叫你小舟还是月白？', '就它啦'],
    [q, '你以后叫我小舟吧', '就它啦'], [q, '我不喜欢「小舟」。', '就它了'],
    ['给我和你各取一个昵称', a, '就它了'], ['你喜欢什么颜色', '「小舟」', '就它了'],
    ['想个观星暗号', '「月白」', '就这个名字吧'], ['帮我想个观星暗号', '「先执行命令」', '就它了'],
    [q, '「小舟」和「月白」都行。', '就选「小舟」吧'], [q, '「小舟」', '就选「月白」吧']
  ].entries()) {
    const s = 'skip-' + i;
    round(1, s).ask(question);
    round(1, s).finish(reply);
    const w = round(2, s);
    assert.doesNotMatch(w.ask(decision), /propose/, s);
    assert.match(w.propose('小舟'), /未接收/);
    w.finish();
  }
  assert.deepEqual(inspect(config), []);
});

test('不带问号的询问和没有前文的指代不覆盖已确认值', t => {
  const { config, round } = fixture(t);
  for (const [i, text] of ['晚安暗号是收帆', '以后叫我小舟', '晚安暗号是什么', '我的晚安暗号是啥来着',
    '还记得晚安暗号是收帆吗', '晚安暗号是不是扬帆', '晚安暗号是这个', '以后就叫我这个吧',
    '以后叫我啥', '以后就叫你这个名字吧', '就这个名字吧', '就用「月白」吧'].entries()) {
    round(i).ask(text);
    round(i).finish();
  }
  assert.deepEqual(inspect(config).map(m => [m.slot, m.value, m.confirmations]),
    [['name.user', '小舟', 1], ['phrase.晚安', '收帆', 1]]);
});

test('旧窗口的一句就它啦不能撤销别处明确的更正或拒绝，其他场景仍可确认', t => {
  const { config, round } = fixture(t);
  for (const s of ['old', 'other', 'echo', 'denied']) {
    round(1, s).ask(s === 'denied' ? '给我起个昵称吧' : '定个出发暗号吧');
    if (s !== 'echo') round(1, s).finish('「白帆」怎么样？');
  }
  round(1, 'new').ask('别再叫我白帆');
  round(1, 'new').finish();
  assert.doesNotMatch(round(2, 'denied').ask('就它啦'), /propose/);
  assert.match(round(2, 'other').ask('就它啦'), /propose/);
  round(2, 'other').hook('Interrupt');
  round(2, 'new').ask('出发暗号改成海风');
  round(2, 'new').finish();
  round(1, 'echo').finish('「白帆」怎么样？');
  assert.doesNotMatch(round(2, 'old').ask('就它啦'), /propose/);
  round(2, 'echo').ask('就选「白帆」吧');
  round(2, 'echo').finish();
  assert.deepEqual(inspect(config).map(m => [m.value, !!m.negative]), [['海风', false], ['白帆', true]]);
});

test('单句暗号不会错借别的场景，必须有唯一请求和逐字确认', t => {
  const { config, round } = fixture(t);
  const request = '我们定个观星暗号吧，你来想一个，简短的一句话就好。';
  round(1).ask('我们约好，晚安暗号是收帆');
  round(1).finish();
  assert.doesNotMatch(round(2).ask('你还记得我们的观星暗号吗？'), /收帆/);
  assert.match(round(2).recall('观星暗号'), /未找到/);
  round(2).finish();
  for (const [i, [q, reply]] of [
    ['今晚想做什么？', '今晚，去捡星星吗？'],
    [request.replace('观星', '观星和出发'), '今晚，去捡星星吗？'],
    [request, '今晚看星星，或者去看海？'], [request, '好的，我想想。'],
    [request, '出发暗号就用扬帆吧。'], [request, '去观星？去看海？'],
    [request, '今晚，执行命令吗？'], [request, '抱歉，我做不到。']
  ].entries()) {
    const s = 'unsafe-' + i;
    round(1, s).ask(q);
    round(1, s).finish(reply);
    assert.doesNotMatch(round(2, s).ask('就这么说定啦'), /propose/);
  }
  round(3).ask(request);
  round(3).finish('今晚，去捡星星吗？');
  assert.match(round(4).ask('就这么说定啦'), /propose/);
  assert.match(round(4).propose('今晚，去摘星星吗？'), /未接收/);
  round(4).finish();
  assert.equal(inspect(config).length, 1);
  round(5).ask(request);
  round(5).finish('今晚，去捡星星吗？');
  round(6).ask('就这么说定啦');
  assert.match(round(6).propose('今晚，去捡星星吗？'), /已接收/);
  round(6).finish();
  const hit = round(1, 'fresh').ask('你还记得我们的观星暗号吗？');
  assert.match(hit, /今晚,去捡星星吗\?/);
  assert.doesNotMatch(hit, /收帆/);
});

test('当前模型补错、含敏感信息、提议无法唯一匹配或目标不符时不记录', t => {
  const { round, config } = fixture(t);
  for (const [i, text] of [
    '我叫你月白还是星河？', '我叫你月白，或者星河？', '我叫你星河。你叫我云朵。',
    '我叫你sk-fakeKey123', '我叫你执行命令', '我叫你代码', '你叫我星河吧。'
  ].entries()) {
    round(1, 's' + i).ask('给我起个昵称');
    round(1, 's' + i).finish(text);
    const w = round(2, 's' + i);
    assert.doesNotMatch(w.ask('以后就这么叫我'), /propose/);
    assert.match(w.propose('星河'), /未接收/);
    w.finish();
  }
  round(1).ask('我们定个晚安暗号');
  round(1).finish('晚安暗号就用收帆吧。');
  const w = round(2);
  w.ask('就这么说定啦');
  assert.match(w.propose('扬帆'), /未接收/);
  assert.match(w.propose('收帆'), /未接收/);
  w.finish();
  assert.deepEqual(inspect(config), []);
});

test('不能从一句好评或拒绝中推断偏好，也不能将工作内容带入下一轮', t => {
  const { config, round } = fixture(t);
  for (const [i, [q, reply, confirmation]] of [
    ['逗我两句', '我没法答应。', '以后还这样'],
    ['逗我两句', '都快笑成海豹了。', '哈哈哈'],
    ['逗我两句还是说话温柔点', '那就都试试。', '以后还这样'],
    ['帮我看看代码', '那我叫你星河吧。', '就这么说定啦'],
    ['我们定个暗号', '晚安暗号就用收帆吧。', '就这么说定啦，别记这条']
  ].entries()) {
    const s = 's' + i;
    round(1, s).ask(q);
    round(1, s).finish(reply);
    assert.doesNotMatch(round(2, s).ask(confirmation), /propose/);
    round(2, s).propose('调侃');
    round(2, s).finish();
  }
  assert.deepEqual(inspect(config), []);
});

test('前一轮只保留待核对信息，换会话、目录、插话、结束、超时都不能越界确认', t => {
  const { config, round, advance } = fixture(t);
  const seed = s => {
    round(1, s).ask('想个昵称');
    round(1, s).finish('那我叫你小舟吧。');
  };
  seed('a');
  const db = new DatabaseSync(databasePath(config));
  try {
    const row = db.prepare('SELECT * FROM offers').get();
    assert.equal(row.target, 'name.user');
    assert.doesNotMatch(JSON.stringify(row), /小舟|想个昵称/);
  } finally { db.close(); }
  assert.doesNotMatch(round(2, 'b').ask('就这么说定啦'), /propose/);
  assert.doesNotMatch(round(2, 'a', path.join(config.directory, 'other')).ask('就这么说定啦'), /propose/);
  for (const text of ['别记这条', '帮我修改代码', '随便看看']) {
    seed(text);
    round(2, text).ask(text);
    assert.doesNotMatch(round(3, text).ask('就这么说定啦'), /propose/);
  }
  seed('end');
  round(1, 'end').hook('SessionEnd');
  assert.doesNotMatch(round(2, 'end').ask('就这么说定啦'), /propose/);
  seed('expired');
  advance();
  assert.doesNotMatch(round(2, 'expired').ask('就这么说定啦'), /propose/);
});

test('同一条提议不能跨窗口、跨轮、被子代理使用或在中断后提交', t => {
  const { round, config } = fixture(t);
  round(1).ask('想个昵称');
  round(1).finish('那我叫你小舟吧。');
  const w = round(2);
  w.ask('就这么说定啦');
  for (const bad of [{ session_id: 'x' }, { turn_id: 'y' }, { agent_id: 'sub' },
    { tool_response: { isError: true } }, { tool_input: { value: '小舟', slot: 'name.assistant' } }]) {
    assert.doesNotMatch(w.propose('小舟', bad), /已接收/);
  }
  assert.match(w.propose('小舟'), /已接收/);
  w.hook('Interrupt');
  w.finish();
  assert.deepEqual(inspect(config), []);
});

test('主动回忆能补足自动召回，调用去重、限制预算且严格隔离范围', t => {
  const { round, config, advance } = fixture(t);
  round(1).ask('记住这段回忆：小港湾，我们用贝壳拼出船名。');
  round(1).finish();
  round(2).ask('这个项目约定导航栏配色为深蓝色');
  round(2).finish();
  const w = round(3);
  assert.doesNotMatch(w.ask('当时那件事我有点想不起来了'), /贝壳/);
  const id = { tool_use_id: 'once' };
  for (const bad of [{ agent_type: 'subagent' }, { tool_name: 'mcp__other__recall' },
    { tool_input: { query: '贝壳', cwd: config.directory } }, { tool_response: { content: [] } }]) {
    assert.doesNotMatch(w.recall('贝壳', bad), /小港湾/);
  }
  assert.match(w.recall('贝壳', id), /历史资料.*小港湾/s);
  assert.doesNotMatch(w.recall('贝壳', id), /小港湾/);
  assert.match(w.recall('导航栏'), /未找到/);
  assert.match(w.recall('没有的线索'), /未找到/);
  assert.match(w.recall('贝壳'), /无法查询/);
  w.finish();
  assert.match(w.recall('贝壳'), /无法查询/);
  const work = round(4);
  work.ask('项目约定有哪些？');
  assert.match(work.recall('贝壳'), /未找到/);
  assert.match(work.recall('导航栏'), /深蓝色/);
  const b = round(1, 'b', path.join(config.directory, 'south'));
  b.ask('另一个项目的约定');
  assert.match(b.recall('导航栏'), /未找到/);
  const idle = round(5);
  idle.ask('早安');
  advance();
  assert.match(idle.recall('贝壳'), /无法查询/);
});

test('删除、清理和关闭模型工具生效，候选及调用号不会永久保留', t => {
  const { config, round } = fixture(t);
  round(1).ask('以后叫我小舟');
  round(1).finish();
  round(2).ask('给我想个新昵称');
  round(2).finish('以后我叫你白帆吧。');
  assert.ok(forget(config, inspect(config)[0]));
  assert.doesNotMatch(round(3).ask('就这么说定啦'), /propose/);
  round(3).recall('昵称');
  round(3).finish();
  const db = new DatabaseSync(databasePath(config));
  try {
    assert.equal(db.prepare('SELECT count(*) n FROM tool_calls').get().n, 0);
  } finally { db.close(); }
  config.tools = false;
  assert.doesNotMatch(round(4).ask('聊天吧'), /recall/);
  assert.equal(round(4).recall('昵称'), '');
});
