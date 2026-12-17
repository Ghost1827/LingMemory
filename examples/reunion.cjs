'use strict';

// One continuous, fictional conversation. Only the dialogue and the model's
// tool choices are scripted. All memory annotations come from hooks or SQLite.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { inspect } = require('..');
const { onHook } = require('../src/adapters/codex.cjs');
const { respond } = require('../src/adapters/tools.cjs');

function replay(directory) {
  const start = Date.UTC(2026, 0, 1, 10);
  let now = start, turn = 0, call = 0, session, cwd;
  const config = { directory, identity: 'lantern', tools: true, initiative: true,
    consolidation: true, association: true, timeZone: 'Asia/Shanghai', now: () => now };
  const log = [];
  const records = () => inspect(config);
  const find = key => records().find(row => row.slot === key || row.cue === key);
  const boat = '我们折的纸船又迷路了';
  const corrected = '我好奇渡口的晚风会把手风琴声送到多远';
  const sessionIds = new Set();
  function chapter(day, title, identity = 'lantern') {
    now = start + (day - 1) * 86400000;
    session = 'room-' + day;
    sessionIds.add(session);
    cwd = path.join(directory, session);
    config.identity = identity;
    log.push('## 第 ' + day + ' 天 · ' + title, '');
  }
  function chat(prompt, reply, action = {}) {
    const ids = { session_id: session, turn_id: String(++turn), cwd };
    function hook(name, fields) {
      return onHook(config, name, { ...ids, hook_event_name: name, ...fields })
        .hookSpecificOutput?.additionalContext ?? '';
    }
    const before = records();
    const input = hook('UserPromptSubmit', { prompt });
    let output = '';
    if (action.name) {
      const { name, args } = action;
      const response = respond({ jsonrpc: '2.0', id: ++call, method: 'tools/call', params: { name, arguments: args } }, { reflect: config.initiative === true });
      assert.ok(response.result, prompt);
      output = hook('PostToolUse', { tool_name: 'mcp__lingmemory__' + name, tool_input: args,
        tool_response: response.result, tool_use_id: String(call) });
      if (name !== 'recall') {
        assert.match(input, new RegExp(name), prompt);
        assert.match(output, /已接收/, prompt);
      }
    }
    assert.deepEqual(records(), before, '回答完成前写入了记忆 · ' + prompt);
    if (action.interrupt) hook('Interrupt');
    else hook('Stop', { last_assistant_message: reply, stop_hook_active: false });
    const after = records();
    const unpack = text => text.split('\n').filter(line => line.startsWith('[{')).flatMap(line => JSON.parse(line));
    const auto = unpack(input), searched = unpack(output);
    const items = [...auto, ...searched];
    const changes = after.filter(row => !before.some(old => old.slot === row.slot && old.revision === row.revision));
    const notes = [];
    const describe = list => list.map(item => [item.title, item.note ?? item.value, item.origin].filter(Boolean).join(' / ')).join('、');
    if (auto.length) notes.push('取回 · ' + describe(auto));
    if (action.name === 'recall') notes.push(searched.length ? '主动找到 · ' + describe(searched) : '主动查找没有命中');
    if (input.includes('相隔 180 天。')) notes.push('上次闲聊距今 180 天');
    for (const row of changes) {
      const kind = row.corrected ? '更正细节' : row.consolidatedAt ? '沉淀为主观印象' :
        row.cue ? '暂留印象' : row.expires ? '暂留话题' : '记下';
      notes.push(kind + ' · ' + [row.slot.startsWith('episode.') && row.slot.slice(8), row.value].filter(Boolean).join(' / '));
    }
    if (action.interrupt) notes.push('中途打断，候选已撤销');
    const speaker = config.identity === 'lantern' ? '灯灯' : '另一位助手';
    log.push('**旅人**　' + prompt, '', '**' + speaker + '**　' + (reply || '……'), '');
    if (notes.length) log.push('> ' + notes.join('　·　'), '');
    now += 60000;
    return { input, output, items, changes };
  }
  const propose = value => ({ name: 'propose', args: { value } });
  const recall = query => ({ name: 'recall', args: { query } });
  const reflect = (clause, cue, note, basis) => ({ name: 'reflect', args: {
    clause, cue, note, ...(basis && { basis }) } });
  const notice = (clause, reply, cue, note, basis) => chat(clause, reply, reflect(clause, cue, note, basis));

  chapter(1, '河边捡来两个名字');
  chat('以后叫你灯灯，因为河面上有两盏灯。', '好，一盏照路，一盏看鱼。');
  assert.deepEqual(chat('给我起个小名吧', '「阿沫」怎么样？').items, []);
  assert.deepEqual(chat('好听！就这个名字吧', '阿沫，往岸边站站，鞋尖都湿了。', propose('阿沫')).items, []);
  assert.equal(find('name.user').value, '阿沫');
  const joke = chat('哈哈哈，以后叫我船长，开玩笑的。', '船长，咱们连条船都还没有呢。');
  assert.deepEqual(joke.changes, []);
  notice('我傍晚常绕道去渡口', '绕这么远，看来河边有点好东西。', '渡口', '我好奇渡口有什么值得绕路');
  notice('我在路边看到一架风车', '转得快不快？', '风车', '我好奇风车是什么颜色');
  chat('下次继续聊纸船的航线吧', '明天给船长补条船。');

  chapter(3, '刚下水就靠岸');
  assert.equal(chat('我们上次聊到哪了？', '纸船的航线。船折好了吗？').items[0]?.value, '纸船的航线');
  assert.deepEqual(chat(boat + '，给它取个名字吧', '那就叫它「擅自靠岸」吧。').items, []);
  chat('哈哈哈，这个以后可别忘了', '航线还没定好，船自己下班了。', propose(boat));
  assert.equal(find('episode.擅自靠岸').value, boat);
  notice('我在渡口听到的好像是口琴', '隔着水听，声音会有点飘。', '渡口', '我想听听渡口的口琴声', '口琴');
  const aborted = '我还捡到了一枚蓝纽扣';
  chat(aborted, '', { ...reflect(aborted, '纽扣', '我好奇纽扣原来缝在哪儿'), interrupt: true });
  assert.equal(find('纽扣'), undefined);

  chapter(5, '一阵晚风');
  notice('我今天在渡口等晚风', '等到了吗？', '渡口', '我好奇渡口的晚风会把口琴声送到多远', '晚风');
  assert.ok(find('渡口').consolidatedAt);
  assert.deepEqual(chat('我有点累，晚风里又有口琴声了。', '嗯，坐一会儿吧。').items, []);
  chat('今天的风好舒服呀', '头发都吹乱了。');
  const thought = chat('刚才想到什么啦？', '在想渡口的口琴声。风再大一点，会不会把曲子吹到对岸去？');
  assert.match(thought.input, /主观联想.*渡口.*口琴/);
  assert.ok(find('渡口').mentionedAt);

  chapter(6, '听岔了');
  assert.deepEqual(chat('晚风里又传来了口琴声。', '这回听清曲子了吗？').items, []);
  const fix = chat('我听错了，渡口那不是口琴，是手风琴。', '原来是手风琴。隔着一条河，耳朵也跟着拐了个弯。');
  assert.deepEqual(fix.items, []);
  assert.equal(find('渡口').value, corrected);
  assert.equal(find('渡口').confirmations, 0);
  assert.deepEqual(chat('那口琴让你想到什么？', '光凭口琴，我想不到哪段往事。').items, []);
  assert.match(chat('那手风琴呢，想起什么了？', '渡口。还在想那阵风能把曲子送多远。').input, /主观联想.*手风琴/);
  chat('给我想个晚安暗号', '「靠岸熄灯」怎么样？');
  chat('好喜欢这句，就它啦', '好，今晚就用它。', propose('靠岸熄灯'));
  assert.equal(find('phrase.晚安').value, '靠岸熄灯');

  chapter(7, '另一个身份的空白对照', 'other');
  const other = chat('还记得那只纸船吗？', '我这里没有这段往事。', recall('渡口'));
  assert.deepEqual(other.items, []);
  assert.match(other.output, /未找到/);
  assert.deepEqual(records(), []);

  chapter(8, '换到工作窗口');
  const work = chat('帮我检查渡口项目里纸船的代码。', '先看看纸船这段代码。', recall('渡口'));
  assert.deepEqual(work.items, []);
  assert.match(work.output, /未找到/);
  assert.doesNotMatch(work.input, /上次已完成闲聊/);
  assert.deepEqual(inspect(config, cwd), []);

  chapter(9, '临走前');
  assert.equal(chat('还记得那只纸船吗？', '擅自靠岸。到现在还没开出去呢。').items[0]?.title, '擅自靠岸');
  assert.match(chat('我平常怎么称呼你？', '灯灯。这个名字是从河面上那两盏灯来的。', recall('河面')).output, /河面上有两盏灯/);
  assert.equal(chat('晚安暗号是什么？', '靠岸熄灯。').items[0]?.value, '靠岸熄灯');
  assert.equal(find('resume.topic'), undefined);
  assert.ok(find('风车'));
  const left = now - 60000;

  chapter(189, '半年前那条船');
  now = left + 180 * 86400000;
  const greeting = chat('我回来啦！', '回来啦。隔了好久。');
  assert.match(greeting.input, /相隔 180 天。/);
  assert.deepEqual(greeting.items, []);
  assert.equal(chat('还记得我的小名吗？', '阿沫。').items[0]?.value, '阿沫');
  assert.equal(chat('那只纸船叫什么来着？', '擅自靠岸。那只刚折好就迷路的纸船。').items[0]?.title, '擅自靠岸');
  assert.deepEqual(chat('还记得风车吗？', '这个我想不起来了。').items, []);
  assert.deepEqual(chat('还记得渡口的事吗？', '记得手风琴和晚风。那支曲子，后来听清了吗？').items.map(x => x.note), [corrected]);
  assert.deepEqual(chat('回想一下：口琴', '没找到能和它对上的往事。').items, []);
  assert.equal(chat('晚风和手风琴让你想到什么？', '渡口。还有一件一直没弄明白的事，风到底把琴声送到了哪里？').items[0]?.note, corrected);
  chat('送到对岸去了。这次我坐船过去听的。', '这回坐的船，总算没擅自靠岸。');
  assert.equal(chat('晚安暗号是什么？', '靠岸熄灯。').items[0]?.value, '靠岸熄灯');

  const final = records();
  assert.deepEqual(final.map(row => row.cue || row.slot).sort(),
    ['name.assistant', 'name.user', 'episode.擅自靠岸', 'phrase.晚安', '渡口'].sort());
  assert.doesNotMatch(JSON.stringify(final), /船长|风车|纽扣|口琴|话题|航线/);
  const intro = ['# 擅自靠岸', '', '一只纸船，一场听错的音乐会，和半年后的一次重逢。', '',
    '虚构对话 · ' + turn + ' 轮 · ' + sessionIds.size + ' 个窗口 · 两个隔离身份', '',
    '对白和工具选择由脚本编写。引用行来自实际钩子返回和临时数据库的变化。虚拟时钟只用于本次演练。', ''];
  log.push('## 重逢后还留着什么', '');
  const labels = { 'name.user': '旅人的小名', 'name.assistant': '助手的名字', 'phrase.晚安': '晚安暗号' };
  for (const row of final) {
    const label = row.cue ? '助手的主观印象' : labels[row.slot] ?? row.slot.slice(8);
    log.push('- ' + label + ' · ' + row.value + (row.origin ? '（' + row.origin + '）' : ''));
  }
  log.push('', '船长的玩笑和中断的纽扣没有写入。纸船航线作为待续话题已过期，风车的短暂印象也淡去了。渡口的乐器已经更正，助手对这阵风的好奇仍属于助手。', '');
  return [...intro, ...log].join('\n');
}

function run() {
  const temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), 'ling-reunion-'));
  try { return replay(temp.path); } finally { temp.remove(); }
}

if (require.main === module) process.stdout.write(run());
module.exports = { run };
