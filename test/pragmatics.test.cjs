'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { DatabaseSync } = require('node:sqlite');
const pragmatics = require('../src/pragmatics.cjs');
const { evaluate, createEnv } = require('../examples/semantic-eval.cjs');
const { evaluateStress } = require('../examples/stress-eval.cjs');
const { clearActivity } = require('../src/index.cjs');
const { pauseFor } = require('../src/association.cjs');
const { projectScope, databasePath } = require('../src/store.cjs');
const { summary, formatSummary } = require('../src/management.cjs');
const { main: manageCli } = require('../scripts/manage.cjs');

test('语用预处理区分硬安全、拒记、保留、遗忘、禁分享、禁提起与含蓄否定', () => {
  const secret = pragmatics.assess('别忘了，我的密钥是 sk-abc123456789');
  assert.equal(secret.hardBlock, true);
  assert.deepEqual(secret.permissions, { store: false, autoRecall: false, proactiveMention: false, share: false });

  const caution = pragmatics.assess('我今天折了一只蓝色的纸船，别让它沉了');
  assert.equal(caution.speechAct, 'normal');
  assert.equal(caution.flags.playfulCaution, true);
  assert.deepEqual(caution.permissions, { store: true, autoRecall: true, proactiveMention: true, share: true });

  const happy = pragmatics.assess('今天特别开心！');
  assert.equal(happy.speechAct, 'normal');
  assert.equal(happy.permissions.share, true);

  const noStore = pragmatics.assess('我折了一只蓝色的纸船，不过别记');
  assert.equal(noStore.speechAct, 'no_store');
  assert.deepEqual(noStore.permissions, { store: false, autoRecall: false, proactiveMention: false, share: false });

  const conflict = pragmatics.assess('我们把水洼看成了天空，这个可别忘了，但不要记录');
  assert.equal(conflict.speechAct, 'no_store');
  assert.equal(conflict.permissions.store, false);

  const keep = pragmatics.assess('可别忘了风筝呀！');
  assert.equal(keep.speechAct, 'keep');
  assert.equal(keep.flags.forget, false);
  assert.equal(keep.permissions.autoRecall, true);

  const askForget = pragmatics.assess('把风筝那件事忘了吧');
  assert.equal(askForget.speechAct, 'forget');
  assert.equal(askForget.target, '风筝');
  assert.deepEqual(askForget.permissions, { store: false, autoRecall: false, proactiveMention: false, share: false });

  const noShare = pragmatics.assess('纸船的事别说出去');
  assert.equal(noShare.speechAct, 'no_share');
  assert.equal(noShare.target, '纸船');
  assert.deepEqual(noShare.permissions, { store: false, autoRecall: false, proactiveMention: false, share: false });

  const noMention = pragmatics.assess('暂时先别跟我提天台');
  assert.equal(noMention.speechAct, 'no_mention');
  assert.equal(noMention.target, '天台');
  assert.deepEqual(noMention.permissions, { store: false, autoRecall: false, proactiveMention: false, share: false });

  for (const line of ['才没有呢～', '才不是呢！', '哪有呀～', '并没有好吧', '才不要呢']) {
    const amb = pragmatics.assess(line);
    assert.equal(amb.speechAct, 'ambiguous_negation', line);
    assert.equal(amb.uncertain, true, line);
    assert.deepEqual(amb.permissions, { store: false, autoRecall: false, proactiveMention: false, share: false }, line);
  }

  for (const line of ['我写了一份周报', '我画了一张流程图', '我做了一份排班表格']) {
    assert.equal(pragmatics.assess(line).workDeliverable, true, line);
  }
});

test('遗忘请求两步核对：同名不误删、取消/换窗/换目录/改版/错名均不删、消歧确认后准确删除', () => {
  for (const host of ['codex', 'agy']) {
    const env = createEnv(host);
    try {
      fs.mkdirSync(env.otherDir, { recursive: true });
      env.seedKiteEpisode('海边风筝', '我们在海边放了蓝色的风筝');
      env.seedKiteEpisode('山坡风筝', '我们在山坡放了白色的风筝');

      // 1. 多条同名命中：列出候选，不绑定删除目标
      const multi = env.runTurn('忘掉风筝那件事');
      assert.match(multi.context, /海边风筝.*山坡风筝|山坡风筝.*海边风筝/);
      assert.match(multi.context, /不唯一/);
      env.runTurn('嗯，忘掉吧');
      assert.equal(env.rows().length, 2);

      // 2. 消歧指定海边风筝，但第一轮被取消 -> 下一轮确认不生效
      env.runTurn('忘掉海边风筝那件事', { cancel: true });
      env.runTurn('确认忘掉海边风筝');
      assert.equal(env.rows().length, 2);

      // 3. 唯一命中后：换窗口 / 换目录 / 超时 / 确认错名 / 取消确认 -> 均不删除
      env.runTurn('忘掉海边风筝那件事', { session: 's1' });
      env.runTurn('确认忘掉海边风筝', { session: 's2' });
      assert.equal(env.rows().length, 2);

      env.runTurn('忘掉海边风筝那件事', { session: 's1' });
      env.runTurn('确认忘掉海边风筝', { session: 's1', cwd: env.otherDir });
      assert.equal(env.rows().length, 2);

      env.runTurn('忘掉海边风筝那件事', { session: 's1' });
      env.advance(20 * 60 * 1000 + 1);
      env.runTurn('确认忘掉海边风筝', { session: 's1' });
      assert.equal(env.rows().length, 2);

      env.runTurn('忘掉海边风筝那件事', { session: 's1' });
      env.runTurn('确认忘掉山坡风筝', { session: 's1' });
      assert.equal(env.rows().length, 2);

      env.runTurn('忘掉海边风筝那件事', { session: 's1' });
      env.runTurn('确认忘掉海边风筝', { session: 's1', cancel: true });
      assert.equal(env.rows().length, 2);

      // 4. 唯一命中后另一窗口更正了原记录（版本变化）-> 旧确认不误删新版
      env.runTurn('忘掉海边风筝那件事', { session: 's1' });
      env.runTurn('更正这段回忆：海边风筝，我们在海边放了红色的风筝。', { session: 's3' });
      env.runTurn('确认忘掉海边风筝', { session: 's1' });
      assert.equal(env.rows().length, 2);

      // 5. 同窗同目录正常两步确认 -> 准确删除海边风筝，山坡风筝完好保留
      const check = env.runTurn('把海边风筝忘了吧', { session: 's4' });
      assert.match(check.context, /海边风筝/);
      assert.equal(env.rows().length, 2);
      env.runTurn('确认忘掉海边风筝', { session: 's4' });
      const remaining = env.rows();
      assert.equal(remaining.length, 1);
      assert.equal(remaining[0].slot, 'episode.山坡风筝');
    } finally {
      env.cleanup();
    }
  }
});

test('禁分享与暂不提起边界：仅更新已有记录、取消不生效、期满或清除活动后恢复主动提起、禁分享跨修订保留', () => {
  for (const host of ['codex', 'agy']) {
    const env = createEnv(host);
    try {
      // 无记录时说禁分享和暂不提起 -> 绝不新建
      env.runTurn('纸船的事别说出去');
      env.runTurn('风筝的事先别提了');
      assert.deepEqual(env.rows(), []);

      // 建立纸船与风筝共同回忆记录
      env.seedKiteEpisode('纸船', '我们今天折了一只蓝色的纸船');
      env.seedKiteEpisode('风筝', '我们今天折了一只白色的风筝');

      // 取消的禁分享/静默不生效
      env.runTurn('纸船的事别说出去', { cancel: true });
      env.runTurn('风筝的事先别提了', { cancel: true });
      assert.equal(env.rows().some(r => r.noShare || r.mutedUntil), false);

      // 正常完成后生效，且不新增记录
      env.runTurn('纸船的事别说出去');
      env.runTurn('风筝的事先别提了');
      assert.equal(env.rows().length, 2);
      const boat = env.rows().find(r => r.slot === 'episode.纸船');
      const kite = env.rows().find(r => r.slot === 'episode.风筝');
      assert.equal(boat.noShare, true);
      assert.ok(Number.isSafeInteger(kite.mutedUntil));

      // 风筝在静默期内不主动重提，但明确主动回想仍可查回
      assert.doesNotMatch(env.runTurn('那只风筝还在阳台上呢', { session: 'w1' }).context, /白色/);
      assert.match(env.runTurn('回想一下：风筝', { session: 'w2' }).context, /白色/);

      // 清除活动解除静默，但不解除用户明确的禁分享边界
      clearActivity(env.cfg);
      assert.equal(env.rows().find(r => r.slot === 'episode.纸船').noShare, true);
      assert.equal(env.rows().find(r => r.slot === 'episode.风筝').mutedUntil, undefined);

      // 再次静默后等待 7 天期满，自动清理静默标记
      env.runTurn('风筝的事先别提了', { session: 'w3' });
      assert.ok(env.rows().find(r => r.slot === 'episode.风筝').mutedUntil > 0);
      env.advance(pauseFor + 1000);
      assert.equal(env.rows().find(r => r.slot === 'episode.风筝').mutedUntil, undefined);
    } finally {
      env.cleanup();
    }
  }
});

test('语义判断对照评测全量通过且零隐私越界', () => {
  const stats = evaluate();
  assert.equal(stats.privacyViolations, 0, JSON.stringify(stats.failures, null, 2));
  assert.equal(stats.failed, 0, JSON.stringify(stats.failures, null, 2));
  assert.equal(stats.passed, stats.total);
});

test('口语反话与跨轮指代压力评测全量通过且零隐私越界', () => {
  const stats = evaluateStress();
  assert.equal(stats.privacyViolations, 0, JSON.stringify(stats.failures, null, 2));
  assert.equal(stats.failed, 0, JSON.stringify(stats.failures, null, 2));
  assert.equal(stats.passed, stats.total);
});

test('noShare 联动拦截发信草稿，并发后置禁分享亦阻止入队，不波及无关闲聊', () => {
  for (const host of ['codex', 'agy']) {
    const env = createEnv(host);
    try {
      env.seedKiteEpisode('纸船', '我们今天折了一只蓝色的纸船');
      env.runTurn('纸船的事别说出去');
      env.seedKiteEpisode('海边风筝', '我们在海边放了蓝色的风筝');
      env.runTurn('海边风筝的事别说出去');

      // 另一轮普通早安获写信邀请，但草稿提到已标 noShare 的纸船或风筝 -> 必须拒收
      const leakedBoat = env.runTurn('早安', { session: 'mail1', letterBody: '听说有人折了一只蓝色纸船呢！' });
      assert.equal(leakedBoat.letterAccepted, false);
      assert.equal(env.readMailQueue(), null);

      const leakedKite = env.runTurn('早安', { session: 'mail2', letterBody: '海边风筝今天飞得好高呀！' });
      assert.equal(leakedKite.letterAccepted, false);
      assert.equal(env.readMailQueue(), null);

      if (host === 'agy') {
        const db = new DatabaseSync(databasePath(env.cfg), { readOnly: true });
        try {
          const codes = db.prepare('SELECT DISTINCT code FROM agy_mail_status').all().map(r => r.code);
          assert.ok(codes.includes('declined-private'), JSON.stringify(codes));
        } finally { db.close(); }
      }

      // 无关轻松玩笑仍可正常投递
      const okMail = env.runTurn('早安', { session: 'mail3', letterBody: '今晚海面上的星星好亮呀！' });
      assert.equal(okMail.letterAccepted, true);
      assert.match(env.readMailQueue().body, /星星/);
    } finally {
      env.cleanup();
    }
  }
});

test('Antigravity userOnly 长期联想正常结束后 7 天不重复刷屏，取消不消耗冷却，主动邀请仍可取回', () => {
  const env = createEnv('agy');
  try {
    env.seedRooftopAssociation();
    // 取消的一轮不触发冷却
    const cancelled = env.runTurn('口琴声和落日真好看', { session: 'c1', cancel: true });
    assert.match(cancelled.context, /天台/);
    // 正常结束后记录 offeredAt 冷却
    const first = env.runTurn('口琴声和落日真好看', { session: 'w1' });
    assert.match(first.context, /天台/);
    const row = env.rows().find(r => r.cue === '天台');
    assert.ok(Number.isSafeInteger(row.offeredAt));
    assert.equal(row.mentionedAt, undefined);
    // 7 天内换窗口不再自动刷屏
    const second = env.runTurn('口琴声和落日真好看', { session: 'w2' });
    assert.doesNotMatch(second.context, /天台/);
    // 明确邀请仍可取回
    const invited = env.runTurn('口琴让你想起什么？', { session: 'w3' });
    assert.match(invited.context, /天台/);
    // 满 7 天后自动恢复
    env.advance(pauseFor + 1000);
    const recovered = env.runTurn('口琴声和落日真好看', { session: 'w4' });
    assert.match(recovered.context, /天台/);
  } finally {
    env.cleanup();
  }
});

test('显式解除静默仅移除 mutedUntil、绝不解除 noShare，且不新建记录；本机 summary 输出体检报告', () => {
  const env = createEnv('codex');
  try {
    // 无记录时说可以提了 -> 零写入
    env.runTurn('现在可以提风筝了');
    assert.deepEqual(env.rows(), []);

    // 建立风筝共同回忆 + 禁分享 + 静默 + 一条待沉淀印象
    env.seedKiteEpisode('风筝', '我们今天折了一只蓝色的风筝');
    env.runTurn('风筝的事别说出去');
    env.runTurn('风筝的事先别提了');
    env.runTurn('返程我总会绕去看那座旧桥', {
      session: 'imp1',
      reflectArgs: { clause: '返程我总会绕去看那座旧桥', cue: '旧桥', note: '我想再听听旧桥边的故事' }
    });

    // 静默期间不主动提起
    assert.doesNotMatch(env.runTurn('那只风筝还在阳台上呢', { session: 'm1' }).context, /蓝色/);

    // 体检报告准确统计边界与待沉淀进度
    const report = summary(env.cfg);
    assert.equal(report.total, 2);
    assert.equal(report.counts.episodes, 1);
    assert.equal(report.counts.impressions, 1);
    assert.deepEqual(report.boundaries.noShare.map(x => x.label), ['风筝']);
    assert.deepEqual(report.boundaries.muted.map(x => x.label), ['风筝']);
    assert.equal(report.lifecycle.consolidating[0].label, '旧桥');
    assert.equal(report.lifecycle.consolidating[0].observations, 1);
    const text = formatSummary(report);
    assert.match(text, /禁止分享 1 条 \[风筝\]/);
    assert.match(text, /静默中 1 条 \[风筝\]/);
    assert.match(text, /旧桥\(1\/3\)/);
    const cliText = manageCli(['summary', '--data', env.cfg.directory, '--identity', env.cfg.identity, '--text']);
    assert.match(cliText, /灵忆体检/);

    // 冲突句「风筝的事现在可以提了，但还是别说出去」单调收紧，不解禁
    env.runTurn('风筝的事现在可以提了，但还是别说出去', { session: 'u0' });
    assert.ok(env.rows().find(r => r.slot === 'episode.风筝').mutedUntil > 0);

    // 显式解除静默：恢复重提，但 noShare 保持为 true，且仍不触发分享
    env.runTurn('现在可以提风筝了', { session: 'u1' });
    const kite = env.rows().find(r => r.slot === 'episode.风筝');
    assert.equal(kite.mutedUntil, undefined);
    assert.equal(kite.noShare, true);
    env.seedIncomingLetter();
    const afterUnmute = env.runTurn('回想一下：风筝', { session: 'u2' });
    assert.match(afterUnmute.context, /蓝色.*禁止跨身份分享/s);
    assert.doesNotMatch(afterUnmute.context, /letter/);
  } finally {
    env.cleanup();
  }
});

test('Git 根目录项目对齐：同仓库子目录共享项目约定，独立目录与嵌套仓库保持隔离', t => {
  const tmp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), 'ling-git-scope-'));
  t.after(() => tmp.remove());
  const repo = path.join(tmp.path, 'alpha');
  const nested = path.join(repo, 'src', 'deep');
  const submodule = path.join(repo, 'vendor', 'sub');
  const outside = path.join(tmp.path, 'plain');
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
  fs.mkdirSync(nested, { recursive: true });
  fs.mkdirSync(path.join(submodule, '.git'), { recursive: true });
  fs.mkdirSync(outside, { recursive: true });

  assert.equal(projectScope(repo), projectScope(nested));
  assert.notEqual(projectScope(repo), projectScope(submodule));
  assert.notEqual(projectScope(repo), projectScope(outside));

  const env = createEnv('codex');
  try {
    env.runTurn('本项目约定导航栏配色统一用靛蓝色', { session: 'g1', cwd: repo });
    const recalled = env.runTurn('这个项目的导航栏配色是什么', { session: 'g2', cwd: nested });
    assert.match(recalled.context, /靛蓝色/);
    const subRecalled = env.runTurn('这个项目的导航栏配色是什么', { session: 'g3', cwd: submodule });
    assert.doesNotMatch(subRecalled.context, /靛蓝色/);
  } finally {
    env.cleanup();
  }
});
