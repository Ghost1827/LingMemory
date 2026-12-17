'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { handle, handleTool, lookup, inspect, forget } = require('../src/index.cjs');
const { runAll } = require('../examples/p0-replay.cjs');

function setup(t, extra = {}) {
  const tmp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), 'ling-p1-'));
  t.after(() => tmp.remove());
  const a = path.join(tmp.path, 'north');
  const b = path.join(tmp.path, 'south');
  const mail = path.join(tmp.path, 'mail');
  for (const d of [a, b, mail]) fs.mkdirSync(d, { recursive: true });
  let now = Date.UTC(2026, 6, 1, 9, 0, 0);
  let seq = 0;
  const config = {
    enabled: true,
    directory: tmp.path,
    identity: 'boat',
    tools: true,
    initiative: true,
    daily: true,
    scenes: true,
    consolidation: true,
    association: true,
    echoes: true,
    time: false,
    now: () => now,
    ...extra
  };
  function turn(text, { session = 's1', cwd = a, answered = true, cfg = config } = {}) {
    const ids = { session, turn: String(++seq), cwd };
    const sub = handle(cfg, { ...ids, type: 'submit', text });
    const fin = handle(cfg, { ...ids, type: answered ? 'finish' : 'cancel', answered });
    return { ids, sub, fin };
  }
  return { tmp, a, b, mail, config, turn, advance: ms => { now += ms; } };
}

test('P1 回归验证：P0 双端纸船故事与对照组、表情续讲全部通过', () => {
  const report = runAll();
  for (const id of ['paper_boat_with_launch', 'paper_boat_no_launch', 'emoji_only',
    'homonym_object', 'interrupted', 'topic_switch', 'explicit_refusal', 'expression_tracking']) {
    const pair = report.results.filter(r => r.id === id);
    assert.equal(pair.length, 2, id);
    for (const r of pair) {
      assert.equal(r.passed, true, `${r.host} ${id} failed at ${r.firstFailedStage}: ${JSON.stringify(r.detail)}`);
    }
  }
});

test('P1 多条同样可信的后续时询问不盲拼，无证据时不拼接，跨窗支持明确引用不继承代词游标', t => {
  const { turn } = setup(t);
  turn('记住这段回忆：纸船星帆，我们第一次给纸船起名叫星帆。');
  turn('记住这段回忆：海灯节，我们一起去海边看了灯会。');
  turn('记住这段回忆：星帆下水，我们把纸船放进了小溪。关联回忆：纸船星帆。');
  turn('记住这段回忆：星帆修补，我们给纸船贴了新船帆。关联回忆：纸船星帆。');

  // 同窗召回纸船星帆后追问「后来呢」：两条同等可信的后续 -> 必须询问而不是盲选
  assert.equal(turn('还记得纸船星帆吗？', { session: 'w1' }).sub.items[0].title, '纸船星帆');
  const branch = turn('后来呢？', { session: 'w1' }).sub;
  assert.deepEqual(branch.items, []);
  assert.deepEqual(branch.ambiguous.sort(), ['星帆下水', '星帆修补'].sort());
  assert.match(branch.context, /多条同样可能的后续/);

  // 跨新窗口直接用明确引用追问：也能发现多条后续并询问
  const explicit = turn('纸船星帆后来怎么样了？', { session: 'w2' }).sub;
  assert.deepEqual(explicit.items, []);
  assert.deepEqual(explicit.ambiguous.sort(), ['星帆下水', '星帆修补'].sort());

  // 跨新窗口单发裸代词「后来呢」不继承旧窗口游标
  const bareNewWin = turn('后来呢？', { session: 'w3' }).sub;
  assert.equal(bareNewWin.items, undefined);

  // 单独给海灯节追问明确引用：只找到海灯节本身，声明没有后续
  const noFollow = turn('海灯节后来怎么样了？', { session: 'w4' }).sub;
  assert.equal(noFollow.items[0].title, '海灯节');
  assert.match(noFollow.context, /没有记录到这件事的后续进展/);
});

test('P1 区分接着讲、换个故事与继续工作，普通工作追问绝不带出私事', t => {
  const { turn, a } = setup(t);
  turn('记住这段回忆：纸船星帆，我们第一次给纸船起名叫星帆。');
  turn('记住这段回忆：海灯节，我们一起去海边看了灯会。');
  turn('记住这段回忆：星帆下水，我们把纸船放进小溪。关联回忆：纸船星帆。');
  turn('本项目导航栏默认使用深海蓝', { cwd: a });

  // 开始浏览 -> 星帆；换个故事 -> 海灯节
  assert.equal(turn('讲讲我们的故事吧', { session: 's1' }).sub.items[0].title, '纸船星帆');
  const switched = turn('换个故事', { session: 's1' }).sub;
  assert.equal(switched.items[0].title, '海灯节');
  assert.match(switched.context, /不代表与上一件事存在因果关联/);

  // 裸「继续」或工作追问绝不触发私人故事续讲
  turn('还记得纸船星帆吗？', { session: 's2' });
  const bareContinue = turn('继续', { session: 's2' }).sub;
  assert.deepEqual(bareContinue.items || [], []);
  assert.equal(bareContinue.context || '', '');

  turn('还记得纸船星帆吗？', { session: 's3' });
  const workContinue = turn('继续修一下导航栏的代码报错', { session: 's3', cwd: a }).sub;
  assert.equal(workContinue.items.some(i => i.topic === '共同回忆'), false);
  assert.equal(workContinue.items[0]?.topic, '导航栏');
});

test('P1 主动检索核心接口（clue / timeline / followup）按需分页且复用统一权限过滤', t => {
  const { config, turn, a } = setup(t);
  // 写入 10 条回忆验证分页上限（禁止全库灌入，最多 8 条）
  const names = ['一月纸船', '二月风筝', '三月灯塔', '四月星海', '五月贝壳',
    '六月晚风', '七月银杏', '八月细雨', '九月渡口', '十月木舟'];
  for (const name of names) {
    turn(`记住这段回忆：${name}，我们一起去河边看了${name}。`);
  }
  turn('记住这段回忆：纸船续篇，我们把一月纸船放进了溪水。关联回忆：一月纸船。');

  // 静默「二月风筝」和「纸船续篇」；禁分享「一月纸船」
  turn('二月风筝的事先别提了');
  turn('纸船续篇的事先别提了');
  turn('一月纸船的事别说出去');

  // 1. timeline 分页：请求 limit: 50 仍被上限 8 钳制，跳过静默的二月风筝与纸船续篇，并保留一月纸船的 noShare 边界
  const page1 = lookup(config, { mode: 'timeline', limit: 50 });
  assert.equal(page1.status, 'hit');
  assert.equal(page1.items.length, 8);
  assert.equal(page1.hasMore, true);
  assert.equal(page1.noShare, true);
  assert.equal(page1.items[0].title, '一月纸船');
  assert.match(page1.items[0].边界, /禁止跨身份分享/);
  assert.equal(page1.items.some(i => i.title === '二月风筝' || i.title === '纸船续篇'), false);

  const page2 = lookup(config, { mode: 'timeline', afterEpisodeId: page1.nextCursor, limit: 8 });
  assert.equal(page2.items.length, 1);
  assert.equal(page2.items[0].title, '十月木舟');
  assert.equal(page2.hasMore, false);

  // 2. followup 模式：纸船续篇已被静默 -> 不经由关联泄漏
  const mutedFollow = lookup(config, { mode: 'followup', title: '一月纸船' });
  assert.equal(mutedFollow.status, 'none');
  assert.deepEqual(mutedFollow.items, []);

  // 解禁「纸船续篇」后，followup 模式准确命中
  turn('现在可以提纸船续篇了');
  const activeFollow = lookup(config, { mode: 'followup', title: '一月纸船' });
  assert.equal(activeFollow.status, 'hit');
  assert.equal(activeFollow.items.length, 1);
  assert.equal(activeFollow.items[0].title, '纸船续篇');

  // 3. clue 模式复用统一权限过滤：拒记/密钥查询被拦；关联展开跳过静默回忆
  assert.deepEqual(lookup(config, { mode: 'clue', query: 'sk-secretkey123456' }).items, []);
  turn('一月纸船的事先别提了');
  const expanded = lookup(config, { mode: 'clue', query: '纸船续篇' });
  assert.equal(expanded.items.length, 1);
  assert.equal(expanded.items[0].title, '纸船续篇');
  // 关联的「一月纸船」因静默不得经由关联展开偷渡出来
  assert.equal(expanded.items.some(i => i.title === '一月纸船'), false);

  // 4. 项目范围隔离：在项目目录查 timeline/followup 绝不带出个人回忆
  turn('本项目测试框架默认使用内置测试', { cwd: a });
  const projTimeline = lookup(config, { mode: 'timeline', cwd: a });
  assert.equal(projTimeline.items.every(i => i.scene === '当前项目'), true);
  const projFollow = lookup(config, { mode: 'followup', cwd: a, title: '纸船续篇' });
  assert.equal(projFollow.status, 'blocked');
  assert.deepEqual(projFollow.items, []);
});

test('P1 静默、禁分享经由工具路径与表情路径依然生效，且工具读到禁分享记录时撤销本轮发信邀请', t => {
  const { config, mail, a, turn } = setup(t);
  const pairedCfg = {
    ...config,
    postbox: { enabled: true, dialogue: true, directory: mail, self: '纸船', peer: '灯塔', identity: config.identity }
  };
  turn('记住这段回忆：月亮，我们在湖边画了月亮。', { cfg: pairedCfg });
  turn('月亮的事别说出去', { cfg: pairedCfg });

  // 1. 表情路径保留 noShare 边界并阻止发信
  const sym = handle(pairedCfg, { session: 'sym1', turn: '1', cwd: a, type: 'submit', text: '🌙' });
  assert.equal(sym.items[0].title, '月亮');
  assert.equal(sym.noShare, true);
  assert.equal(sym.dialogue, undefined);
  handle(pairedCfg, { session: 'sym1', turn: '1', cwd: a, type: 'finish', answered: true });

  // 2. 工具路径：先通过普通早安拿到写信邀请，再通过 recall 工具查到禁分享的「月亮」-> 立即撤销本轮写信资格
  const ids = { session: 'tool1', turn: '1', cwd: a };
  const sub = handle(pairedCfg, { ...ids, type: 'submit', text: '早安呀' });
  assert.match(sub.dialogue || '', /letter/);
  const searched = handleTool(pairedCfg, { ...ids, type: 'search', query: '月亮' }, 'call-1');
  assert.equal(searched.items[0].title, '月亮');
  assert.equal(searched.noShare, true);
  const letterRes = handleTool(pairedCfg, { ...ids, type: 'letter', body: '今晚河边的微风好舒服呀！' }, 'call-2');
  assert.equal(letterRes.accepted, undefined);
  assert.equal(letterRes.declined, 'declined-turn');
  handle(pairedCfg, { ...ids, type: 'finish', answered: true });

  // 3. 静默后表情路径不再召回
  turn('月亮的事先别提了', { cfg: pairedCfg });
  const mutedSym = handle(pairedCfg, { session: 'sym2', turn: '1', cwd: a, type: 'submit', text: '🌙' });
  assert.equal(mutedSym.items, undefined);
});

test('P1 游标按身份隔离，原故事被修订或删除后立即失效', t => {
  const { config, turn } = setup(t);
  turn('记住这段回忆：纸船星帆，我们第一次给纸船起名叫星帆。');
  turn('记住这段回忆：星帆下水，我们把纸船放进小溪。关联回忆：纸船星帆。');

  // 另一身份不能复用游标或回忆
  turn('还记得纸船星帆吗？', { session: 'shared-id' });
  const otherId = { ...config, identity: 'other' };
  assert.equal(turn('后来呢？', { session: 'shared-id', cfg: otherId }).sub.items, undefined);

  // 修订原故事 -> 旧游标因版本号不匹配立即失效
  turn('还记得纸船星帆吗？', { session: 'rev-test' });
  turn('更正这段回忆：纸船星帆，我们第一次给折好的纸船起名叫星帆。', { session: 'editor' });
  assert.deepEqual(turn('后来呢？', { session: 'rev-test' }).sub.items, []);

  // 删除原故事 -> 旧游标自动清理失效
  turn('还记得纸船星帆吗？', { session: 'del-test' });
  const row = inspect(config).find(r => r.slot === 'episode.纸船星帆');
  assert.equal(forget(config, { slot: row.slot, revision: row.revision }), true);
  assert.equal(turn('后来呢？', { session: 'del-test' }).sub.items, undefined);
});
