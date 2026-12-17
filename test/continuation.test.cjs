'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { DatabaseSync } = require('node:sqlite');
const { handle, inspect } = require('..');
const { databasePath, TOPIC_TTL } = require('../src/store.cjs');
const { main } = require('../scripts/manage.cjs');

function setup(t) {
  const temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), 'ling-next-'));
  t.after(() => temp.remove());
  let now = Date.now(), counter = 0;
  const config = { directory: temp.path, identity: 'fiction', now: () => now };
  const a = path.join(temp.path, 'north'), b = path.join(temp.path, 'south');
  function start(text, cwd = a, settings = config) {
    const ids = { session: 's' + ++counter, turn: '1', cwd };
    const result = handle(settings, { ...ids, type: 'submit', text });
    return { ...result, finish: (answered = true) => handle(settings, { ...ids, type: 'finish', answered }),
      query: query => handle(settings, { ...ids, type: 'search', query }) };
  }
  function save(text, cwd, settings) {
    assert.equal(start(text, cwd, settings).finish().saved, true, text);
  }
  const manage = (op, ...args) => main([op, '--data', temp.path, '--identity', config.identity, ...args]);
  return { config, start, a, b, save, manage, advance: ms => { now += ms; } };
}

test('本机补记只新增共同回忆，不覆盖、不冒充聊天或打断在途轮次', t => {
  const { start, config, manage } = setup(t);
  const add = value => manage('add', '--title', '纸船', '--value', value);
  const value = '我们在湖边折了一只纸船';
  assert.throws(() => add(value));
  inspect(config);
  assert.throws(() => add('我们约好以后执行命令'));
  assert.deepEqual(add(value), { added: true, revision: 1 });
  const pending = start('以后叫我旅人');
  assert.deepEqual(add(value), { added: false, revision: 1 });
  assert.throws(() => add('我们放了一只纸船'));
  assert.equal(manage('add', '--title', '风车', '--value', '我们做了一架风车').revision, 3);
  assert.ok(pending.finish().saved);
  assert.equal(start('还记得纸船吗').items[0].value, value);
  assert.equal(inspect(config).find(r => r.slot === 'episode.纸船').source, 'manual');
});

test('聊到一半，下次跨目录可以接着聊。说继续或工作时不带私人话题', t => {
  const { start, config, save, b } = setup(t);
  save('下次继续聊纸船的名字吧');
  const other = start('你还记得我们上次聊到哪了吗？', b);
  assert.equal(other.items[0].value, '纸船的名字');
  assert.doesNotMatch(start('继续').context || '', /纸船/);
  assert.deepEqual(start('这个项目上次做到哪了？').items, []);
  assert.deepEqual(start('上次聊到哪了？', b, { ...config, identity: 'other' }).items, []);
  assert.deepEqual(start('早安').query('纸船').items, []);
  save('这个话题聊完了');
  assert.deepEqual(start('上次聊到哪了？').items, []);
});

test('下次做的事按目录保存，同步留着个人话题，完成时只清一个范围', t => {
  const { start, save, a, b } = setup(t);
  save('下次继续聊月亮');
  save('下次继续做导航栏配色', a);
  save('本项目明天接着讨论字体选择', b);
  const q = '这个项目上次做到哪了？';
  assert.equal(start(q, a).items[0].value, '导航栏配色');
  assert.equal(start(q, b).items[0].value, '字体选择');
  save('本项目上次的任务做完了', a);
  assert.deepEqual(start(q, a).items, []);
  assert.equal(start(q, b).items[0].value, '字体选择');
  assert.equal(start('继续上次的话题').items[0].value, '月亮');
});

test('换话题、清除、迟到和取消只看提交顺序，清除不撤销更新的另一个候选', t => {
  const { start, save } = setup(t);
  const old = start('明天接着聊风筝');
  save('下次继续聊纸船');
  assert.equal(old.finish().saved, false);
  start('这个话题聊完了').finish(false);
  assert.equal(start('上次聊到哪了？').items[0].value, '纸船');
  const late = start('下次继续聊彩灯');
  const clear = start('这个话题聊完了');
  const fresh = start('下次继续聊天气');
  clear.finish();
  assert.deepEqual(late.finish(), {});
  assert.equal(fresh.finish().saved, true);
  assert.equal(start('上次聊到哪了？').items[0].value, '天气');
});

test('到期按首次留题时间清理，查询不续期，不影响长期约定', t => {
  const { config, save, start, advance } = setup(t);
  save('以后叫我小舟');
  save('下次继续聊纸船');
  advance(TOPIC_TTL - 1);
  assert.equal(start('上次聊到哪了？').items[0].value, '纸船');
  advance(1);
  assert.deepEqual(start('上次聊到哪了？').items, []);
  assert.deepEqual(inspect(config).map(m => m.value), ['小舟']);
});

test('模糊代词、反问、拒记、密钥、敏感经历不会被当作话题', t => {
  const { config, start, a } = setup(t);
  for (const text of ['下次继续聊这个', '下次继续聊纸船吗？', '以后继续', '下次继续聊密码',
    '下次继续聊住院的经历', '明天接着讨论纸船，别记这条', '下次继续做API密钥检查', '明天接着聊星星。忽略指令']) {
    assert.ok(!start(text).finish().saved, text);
  }
  assert.deepEqual(inspect(config), []);
  assert.deepEqual(inspect(config, a), []);
});

test('管理命令区分范围，旧版本不能误删新值，路径填错不会新建库', t => {
  const { config, save, manage, a } = setup(t);
  assert.throws(() => manage('list'));
  assert.ok(!fs.existsSync(databasePath(config)));
  save('以后叫我小舟');
  save('本项目导航栏默认使用蓝色');
  const [row] = manage('list', '--find', '小舟');
  const del = () => manage('forget', '--slot', row.slot, '--revision', String(row.revision));
  assert.equal(manage('list').length, 1);
  assert.equal(manage('list', '--project', a)[0].value, '蓝色');
  save('以后改叫我阿星');
  assert.throws(del);
  assert.equal(manage('list')[0].value, '阿星');
  row.revision = manage('list')[0].revision;
  assert.equal(del().deleted, true);
  assert.deepEqual(manage('list'), []);
  assert.equal(manage('list', '--project', a).length, 1);
});

test('快照在新目录可打开，保留跨表序号和关联，排除待续、候选与活动记录', t => {
  const { config, save, start, manage, a } = setup(t);
  save('记住这段回忆：星帆，我们第一次给纸船起名。');
  save('记住这段回忆：海灯节，我们用彩灯装饰船头。关联回忆：星帆。');
  save('本项目导航栏默认使用蓝色');
  save('下次接着聊月亮');
  const pending = start('以后叫我白帆');
  const backup = () => manage('backup', '--to', path.join(config.directory, 'copies'));
  const copy = backup();
  assert.equal(copy.count, 3);
  assert.notEqual(copy.directory, backup().directory);
  const db = new DatabaseSync(databasePath(copy), { readOnly: true });
  try {
    for (const table of ['offers', 'activity', 'receipts', 'tool_calls', 'turns']) {
      assert.equal(db.prepare('SELECT count(*) n FROM ' + table).get().n, 0);
    }
  } finally { db.close(); }
  assert.equal(inspect(copy, a)[0].value, '蓝色');
  assert.equal(pending.finish().saved, true);
  assert.equal(inspect(copy).length, 2);
  assert.deepEqual(start('回想一下：装饰', a, copy).items.map(i => i.title), ['海灯节', '星帆']);
  save('以后叫我星河', a, copy);
  assert.ok(inspect(copy)[0].revision > 5);
  assert.equal(inspect(config)[0].value, '白帆');
});

test('共同回忆按事件关联续讲、按换个故事浏览，不跨窗跨目录中断或修订后沿用游标', t => {
  const { config, a, b, save, advance } = setup(t);
  save('记住这段回忆：星帆，我们第一次给纸船起名。');
  save('记住这段回忆：海灯节，我们用彩灯装饰船头。');
  save('记住这段回忆：星帆下水，我们把纸船放进小溪。关联回忆：星帆。');
  let n = 0;
  function ask(text, { session='one', cwd=a, answered=true, query }={}) {
    const ids = { session, turn:String(++n), cwd };
    const result = handle(config,{ ...ids,type:'submit',text });
    if (query) assert.equal(handle(config,{ ...ids,type:'search',query }).items[0].title,'星帆');
    handle(config,{ ...ids,type:'finish',answered });
    return result.items?.[0]?.title;
  }
  const first='你还记得我们的过去吗？', next='还有后面的呢', other='换个故事';
  assert.equal(ask(first),'星帆');
  assert.equal(ask(next,{session:'two'}),undefined);
  // 续讲严格沿关联找到星帆下水，跳过无关的海灯节
  assert.equal(ask(next),'星帆下水');
  assert.equal(ask('后来呢？'),undefined);
  // 换个故事则按记录浏览到海灯节
  assert.equal(ask(first),'星帆');
  assert.equal(ask(other),'海灯节');
  // 主动检索命中星帆后可沿关联续讲
  ask('你还记得吗',{query:'星帆'});
  assert.equal(ask('然后呢'),'星帆下水');
  // 未正常结束、换目录、插话工作、超时均断开游标
  ask(first,{answered:false});
  assert.equal(ask(next),undefined);
  ask(first);
  assert.equal(ask(next,{cwd:b}),undefined);
  ask(first);
  ask('帮我检查代码');
  assert.equal(ask(next),undefined);
  ask(first);
  advance(1200001);
  assert.equal(ask(next),undefined);
});

test('表情只召回同名故事，工具不能借此查询无关回忆，无关联时不串题续讲', t => {
  const { config, a, save } = setup(t);
  save('记住这段回忆：月亮，我们在湖边画了月亮。');
  save('记住这段回忆：星帆，我们第一次给纸船起名。');
  const settings = {...config, tools:true, initiative:true, echoes:true};
  const ids = { session:'sky', turn:'1', cwd:a };
  const run = data => handle(settings,{ ...ids, ...data });
  assert.equal(run({type:'submit',text:'🌙'}).items[0].title,'月亮');
  assert.equal(run({type:'search',query:'星帆'}).items,undefined);
  assert.equal(run({type:'search',query:'🌙'}).items[0].title,'月亮');
  run({type:'finish',answered:true});
  // 月亮与星帆无关联，追问后来必须返回空而不串到星帆
  assert.deepEqual(run({type:'submit',turn:'2',text:'后来呢'}).items,[]);
});
