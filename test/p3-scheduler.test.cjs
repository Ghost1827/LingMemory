'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { handle } = require('../src/index.cjs');
const management = require('../src/management.cjs');
const scheduler = require('../src/scheduler.cjs');
const scheduleCli = require('../scripts/schedule.cjs');

function setup(t, extra = {}) {
  const tmp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), 'ling-p3-'));
  t.after(() => tmp.remove());
  const cwd = path.join(tmp.path, 'repo');
  fs.mkdirSync(cwd, { recursive: true });
  let now = Date.UTC(2026, 8, 1, 10, 0, 0);
  let seq = 0;
  const config = {
    enabled: true,
    directory: tmp.path,
    identity: 'harbor',
    tools: false,
    initiative: false,
    daily: false,
    time: false,
    shortTermBuffer: { enabled: true },
    scheduler: { fallbackOnHostActivity: false },
    now: () => now,
    ...extra
  };

  function chat(text, { session = 's1', answered = true, finish = true, cancel = false, cfg = config } = {}) {
    const ids = { session, turn: String(++seq), cwd };
    const sub = handle(cfg, { ...ids, type: 'submit', text });
    let fin = null;
    if (cancel) fin = handle(cfg, { ...ids, type: 'cancel' });
    else if (finish) fin = handle(cfg, { ...ids, type: 'finish', answered });
    return { ids, sub, fin };
  }

  function mockReviewer(log) {
    return async payload => {
      log.push({ jobType: payload.jobType, segIds: payload.segments.map(s => s.segment_id), candCount: payload.candidates.length });
      if (payload.jobType === 'light_sleep') {
        return {
          candidates: payload.segments.map(seg => ({
            segmentId: seg.segment_id,
            expectedRevision: seg.revision,
            kind: 'event',
            sourceType: 'inferred',
            title: `片段${seg.segment_id}`,
            summary: `整理自${seg.turns.length}轮闲聊的事件摘要`,
            evidenceTurnIds: seg.turns.map(turn => turn.turn_id)
          }))
        };
      }
      // deep_sleep: cross-segment organization candidate anchored on latest reviewed segment
      const lastSeg = payload.segments.at(-1);
      if (!lastSeg) return { candidates: [] };
      return {
        candidates: [{
          segmentId: lastSeg.segment_id,
          kind: 'link_summary',
          sourceType: 'inferred',
          title: `深睡关联${lastSeg.segment_id}`,
          summary: `深睡整理${payload.segments.length}段经历之间的线索`,
          evidenceTurnIds: lastSeg.turns.map(turn => turn.turn_id),
          links: payload.segments.slice(0, -1).map(s => ({ type: 'related', segmentId: s.segment_id }))
        }]
      };
    };
  }

  return {
    tmp, cwd, config, chat, mockReviewer,
    advance: ms => { now += ms; },
    setNow: ts => { now = ts; },
    getNow: () => now
  };
}

test('P3 无告别离开全周期：5m空退出 -> 15m本地分段 -> 45m浅睡 -> 6h深睡 -> 无新增不再调用', async t => {
  const { config, chat, mockReviewer, advance } = setup(t);
  const calls = [];
  const reviewer = mockReviewer(calls);

  // 无新增材料：立即退出，0 次回顾调用
  const emptyCheck = await scheduler.runCheck(config, { reviewer });
  assert.equal(emptyCheck.action, 'noop');
  assert.equal(calls.length, 0);

  // 用户聊完两句直接离开，没有说再见
  chat('今天傍晚我们在河边给新折的纸船起名叫星帆');
  advance(60 * 1000);
  chat('后来顺着小溪把纸船放进水里漂了好远');

  // 5 分钟检查：未满 15m，不封存也不调用
  advance(5 * 60 * 1000);
  const t5 = await scheduler.runCheck(config, { reviewer });
  assert.equal(t5.action, 'noop');
  assert.equal(calls.length, 0);
  assert.equal(management.inspectBuffer(config).segments[0].status, 'open');

  // 满 15 分钟：仅本地分段，仍不触发浅睡回顾
  advance(10 * 60 * 1000);
  const t15 = await scheduler.runCheck(config, { reviewer });
  assert.equal(t15.sealedSegments.length, 1);
  assert.equal(calls.length, 0);
  assert.equal(management.inspectBuffer(config).segments[0].status, 'sealed');

  // 满 45 分钟：触发浅睡，生成事件候选并标记分段 reviewed
  advance(30 * 60 * 1000);
  const t45 = await scheduler.runCheck(config, { reviewer });
  assert.equal(t45.executed.length, 1);
  assert.equal(t45.executed[0].jobType, 'light_sleep');
  assert.equal(t45.executed[0].status, 'succeeded');
  assert.equal(calls.length, 1);
  assert.equal(management.inspectBuffer(config).segments[0].status, 'reviewed');
  assert.equal(management.inspectBuffer(config).stats.candidates, 1);

  // 再次检查：相同输入只提交一次，无重复入库
  advance(5 * 60 * 1000);
  const repeat = await scheduler.runCheck(config, { reviewer });
  assert.equal(repeat.action, 'noop');
  assert.equal(calls.length, 1);

  // 满 6 小时：触发一次深睡，整理新增事件与关联
  advance(6 * 60 * 60 * 1000);
  const t6h = await scheduler.runCheck(config, { reviewer });
  assert.equal(t6h.executed.length, 1);
  assert.equal(t6h.executed[0].jobType, 'deep_sleep');
  assert.equal(calls.length, 2);

  // 再过 6 小时且无新增材料：深睡不调用！
  advance(6 * 60 * 60 * 1000);
  const noNew = await scheduler.runCheck(config, { reviewer });
  assert.equal(noNew.action, 'noop');
  assert.equal(calls.length, 2);
});

test('P3 关闭客户端与休眠 12 小时恢复：错过多个周期只合并补查一次浅睡加一次深睡', async t => {
  const { config, cwd, chat, mockReviewer, advance } = setup(t);
  const calls = [];
  const reviewer = mockReviewer(calls);

  // 窗口 1 聊了一句正常结束，另有一句未结束就被关闭客户端
  chat('今天在渡口听见有人吹手风琴', { session: 'close-win' });
  chat('半句话还没说完客户端就关了', { session: 'close-win', finish: false });
  handle(config, { session: 'close-win', cwd, type: 'end' });

  let buf = management.inspectBuffer(config);
  assert.equal(buf.stats.openTurns, 0);
  assert.equal(buf.stats.completedTurns, 1);
  assert.equal(buf.segments[0].status, 'sealed');
  assert.equal(buf.segments[0].seal_reason, 'session_end');

  // 电脑休眠 12 小时（错过 144 个 5 分钟检查周期）后开机补查
  advance(12 * 60 * 60 * 1000);
  const wake = await scheduler.runCheck(config, { reviewer, trigger: 'startup' });
  assert.equal(wake.executed.length, 2);
  assert.deepEqual(wake.executed.map(e => e.jobType), ['light_sleep', 'deep_sleep']);
  assert.equal(calls.length, 2);

  // 随后 5 分钟检查：无重复处理、无重复入库
  advance(5 * 60 * 1000);
  const afterWake = await scheduler.runCheck(config, { reviewer });
  assert.equal(afterWake.action, 'noop');
  assert.equal(calls.length, 2);
});

test('P3 两窗口并发与持续聊天：正在生成时不封存当前轮，他窗已完成段可独立处理，连聊 20 轮提前封存', async t => {
  const { config, chat, mockReviewer, advance } = setup(t);
  const calls = [];
  const reviewer = mockReviewer(calls);

  // 窗口 B 正常完成，窗口 A 先聊一句后正在生成第 2 轮（open 未结束）
  chat('我们在花园里看见一只彩色的蝴蝶', { session: 'win-B' });
  chat('今天在窗边看云朵飘过山头', { session: 'win-A' });
  chat('这会儿正在生成还没结束的这一轮消息', { session: 'win-A', finish: false });

  // 经过 16 分钟：窗口 B 的已完成段被封存，而窗口 A 因有在途 open 轮次不被封存
  advance(16 * 60 * 1000);
  const mid = await scheduler.runCheck(config, { reviewer });
  const segs = management.inspectBuffer(config).segments;
  const segB = segs.find(s => s.segment_id === 1);
  const segA = segs.find(s => s.segment_id === 2);
  assert.equal(mid.sealedSegments.includes(segB.segment_id), true);
  assert.equal(segB.status, 'sealed');
  assert.equal(segA.status, 'open');

  // 持续聊天连聊 20 轮：不等用户离开即自动提前封存已结束部分，且话题切换提示分段
  for (let i = 1; i <= 20; i++) {
    advance(10 * 1000);
    chat(`第${i}轮一起在海边捡贝壳看浪花真有趣`, { session: 'marathon' });
  }
  const marathonSeg = management.inspectBuffer(config).segments.find(s => s.turn_count === 20);
  assert.equal(marathonSeg.status, 'sealed');
  assert.equal(marathonSeg.seal_reason, 'turn_limit');

  // 即使刚刚还在活跃聊天，提前封存的 20 轮段也能立刻被后台回顾处理
  const proactive = await scheduler.runCheck(config, { reviewer });
  assert.equal(proactive.executed.length, 1);
  assert.equal(proactive.executed[0].jobType, 'light_sleep');
  assert.equal(calls.length, 1);

  // 话题切换提示分段：前一段被封存，新话题开启独立分段
  chat('今天在旧书摊淘到一本泛黄的画册', { session: 'topic-win' });
  chat('对了，刚才在路口看见一只橘猫打盹', { session: 'topic-win' });
  const topicSegs = management.inspectBuffer(config).segments.filter(s => s.segment_id >= 4);
  assert.equal(topicSegs.length, 2);
  assert.equal(topicSegs[0].status, 'sealed');
  assert.equal(topicSegs[0].seal_reason, 'topic_hint');
  assert.equal(topicSegs[1].status, 'open');
});

test('P3 处理中回来（无前台等待）与回来推迟未开始闲置任务，并发竞态不重复执行', async t => {
  const { config, chat, advance } = setup(t);
  chat('今天傍晚我们在河边把纸船放进水里', { session: 's1' });

  // 1. 满 45m 后仅入队（不传 reviewer，保持 queued 未开始状态），用户突然回来 -> 推迟未开始闲置任务
  advance(46 * 60 * 1000);
  const queued = await scheduler.runCheck(config, { reviewer: null });
  assert.equal(queued.enqueued.length, 1);
  const beforeDefer = scheduler.inspectScheduler(config).jobs[0].not_before;

  advance(60 * 1000);
  chat('我回来啦，顺便把船帆重新叠了一下', { session: 's2' });
  const afterDefer = scheduler.inspectScheduler(config).jobs[0].not_before;
  assert.ok(afterDefer > beforeDefer, 'returning user must defer unstarted idle job');

  // 2. 再次满 45m 后进入处理中（reviewer 挂起模拟耗时操作），用户在处理中回来发消息 -> 前台立即返回不阻塞，后台完成不冲突
  advance(46 * 60 * 1000);
  let releaseReviewer;
  let reviewerCalls = 0;
  const slowReviewer = async payload => {
    reviewerCalls++;
    await new Promise(resolve => { releaseReviewer = resolve; });
    return {
      candidates: payload.segments.map(seg => ({
        segmentId: seg.segment_id,
        kind: 'event',
        sourceType: 'inferred',
        title: '纸船试航',
        summary: '河边放纸船并整理船帆',
        evidenceTurnIds: seg.turns.map(turn => turn.turn_id)
      }))
    };
  };

  const bgPromise = scheduler.runCheck(config, { reviewer: slowReviewer, workerId: 'w-main' });
  // 等待 slowReviewer 被触发
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reviewerCalls, 1);

  // 并发第二个 worker 同时检查 -> 租约已被占用，不重复调用 reviewer
  const race = await scheduler.runCheck(config, { reviewer: slowReviewer, workerId: 'w-second' });
  assert.equal(race.executed.length, 0);
  assert.equal(reviewerCalls, 1);

  // 处理中用户前台继续聊天 -> 同步立即完成，无网络等待，进入新分段
  const fg = chat('刚又在树下捡到一片银杏叶', { session: 's3' });
  assert.equal(fg.fin.buffered, true);

  // 释放后台回顾 -> 安全提交旧分段候选，不影响新分段
  releaseReviewer();
  const bgDone = await bgPromise;
  assert.equal(bgDone.executed[0].status, 'succeeded');
  assert.equal(reviewerCalls, 1);
  assert.ok(management.inspectBuffer(config).stats.candidates >= 1);
});

test('P3 崩溃恢复释放过期租约：发送前崩溃安全重试，发送中结果不明绝不假定未计费', async t => {
  const { config, chat, mockReviewer, advance } = setup(t);
  const calls = [];
  const reviewer = mockReviewer(calls);

  // 场景 A：claimed 阶段（未发出远程请求）崩溃 -> 租约过期后安全回收重试，billing_uncertain=false
  chat('今天在湖边看见两只白鹭飞过水面', { session: 'crash-a' });
  advance(46 * 60 * 1000);
  const crashedBefore = await scheduler.runCheck(config, { reviewer, workerId: 'dead-1', simulateCrashAt: 'claimed' });
  assert.equal(crashedBefore.executed[0].status, 'crashed_before_dispatch');
  assert.equal(calls.length, 0);

  // 租约过期（> 5 分钟）后由新 worker 回收并重试成功
  advance(scheduler.LEASE_TTL_MS + 1000);
  const recoveredA = await scheduler.runCheck(config, { reviewer, workerId: 'alive-1' });
  assert.equal(recoveredA.leaseRecovery.reclaimed, 1);
  assert.equal(recoveredA.leaseRecovery.uncertain, 0);
  assert.equal(recoveredA.executed[0].status, 'succeeded');
  assert.equal(calls.length, 1);
  assert.equal(scheduler.inspectScheduler(config).state.uncertain_billing_count, 0);

  // 场景 B：dispatched 阶段（已发出远程请求但崩溃/超时）-> 租约过期后标记 uncertain_remote 与 billing_uncertain=true，不盲目重扣费
  chat('晚上在阳台数着星星吹晚风', { session: 'crash-b' });
  advance(46 * 60 * 1000);
  const crashedMid = await scheduler.runCheck(config, { reviewer, workerId: 'dead-2', simulateCrashAt: 'dispatched' });
  assert.equal(crashedMid.executed[0].status, 'crashed_during_dispatch');

  advance(scheduler.LEASE_TTL_MS + 1000);
  const recoveredB = await scheduler.runCheck(config, { reviewer, workerId: 'alive-2' });
  assert.equal(recoveredB.leaseRecovery.uncertain, 1);
  assert.equal(calls.length, 1); // 绝不盲目二次计费！
  const sched = scheduler.inspectScheduler(config);
  assert.equal(sched.state.uncertain_billing_count, 1);
  const uncertainJob = sched.jobs.find(j => j.status === 'uncertain_remote');
  assert.ok(uncertainJob);
  assert.equal(uncertainJob.billing_uncertain, true);
});

test('P3 系统时间回拨：不丢失缓冲、不提前抢占租约、不误触休眠，时钟推进后恢复正常', async t => {
  const { config, chat, mockReviewer, advance, getNow, setNow } = setup(t);
  const calls = [];
  const reviewer = mockReviewer(calls);

  chat('今天在河边给纸船画了小小的星星', { session: 'clock-1' });
  advance(10 * 60 * 1000);
  await scheduler.runCheck(config, { reviewer });

  // 系统时间突然回拨 2 小时！
  const beforeRollback = getNow();
  setNow(beforeRollback - 2 * 60 * 60 * 1000);

  const onRollback = await scheduler.runCheck(config, { reviewer });
  assert.equal(onRollback.clockRollback, true);
  assert.equal(onRollback.action, 'clock_rollback_deferred');
  assert.equal(calls.length, 0);
  // 缓冲数据完整保留，未被误判过期删除
  assert.equal(management.inspectBuffer(config).stats.completedTurns, 1);
  assert.equal(scheduler.inspectScheduler(config).state.clock_rollback_count, 1);

  // 回拨后的新时钟正常向前推进 46 分钟 -> 恢复正常分段与浅睡
  advance(46 * 60 * 1000);
  const resumed = await scheduler.runCheck(config, { reviewer });
  assert.equal(resumed.executed.length, 1);
  assert.equal(resumed.executed[0].jobType, 'light_sleep');
  assert.equal(calls.length, 1);
});

test('P3 未安装调度器降级为宿主活动本地补查，且 Windows 计划任务 CLI 命令可用模拟执行器安全验证', async t => {
  const { config, chat, advance } = setup(t, {
    scheduler: { fallbackOnHostActivity: true }
  });

  // 未安装计划任务时，闲置 20 分钟后下次宿主活动自动本地补查封存旧段，零网络调用
  chat('上午在公园看见一只胖胖的橘猫晒太阳', { session: 'fb-1' });
  advance(20 * 60 * 1000);
  const catchup = scheduler.hostActivityCatchup(config);
  assert.equal(catchup.mode, 'fallback_host_activity');
  assert.equal(catchup.networkUsed, false);
  assert.equal(catchup.sealedSegments.length, 1);

  // 验证 CLI 一次性 check、dry-run 与模拟 runner 的安装/状态/暂停/卸载（绝不触碰真实系统计划任务）
  const recorded = [];
  const mockRunner = (exe, args) => {
    recorded.push({ exe, args });
    if (args.includes('/Query')) return { status: 0, stdout: 'Status: Ready\n', stderr: '' };
    return { status: 0, stdout: 'SUCCESS\n', stderr: '' };
  };

  const dry = await scheduleCli.main(['task-install', '--data', config.directory, '--identity', config.identity, '--dry-run']);
  assert.equal(dry.dryRun, true);
  assert.equal(dry.commands.length, 2);
  assert.ok(dry.commands[0].args.includes('/SC') && dry.commands[0].args.includes('MINUTE'));
  assert.ok(dry.commands[1].args.includes('ONLOGON'));

  const installed = await scheduleCli.main(['task-install', '--data', config.directory, '--identity', config.identity, '--interval', '5'], { runner: mockRunner });
  assert.equal(installed.installed, true);
  const st = await scheduleCli.main(['task-status', '--data', config.directory, '--identity', config.identity], { runner: mockRunner });
  assert.equal(st.installed, true);
  assert.equal(st.mode, 'installed');

  const paused = await scheduleCli.main(['task-pause', '--data', config.directory, '--identity', config.identity], { runner: mockRunner });
  assert.equal(paused.paused, true);
  const uninstalled = await scheduleCli.main(['task-uninstall', '--data', config.directory, '--identity', config.identity], { runner: mockRunner });
  assert.equal(uninstalled.uninstalled, true);
  assert.equal(uninstalled.mode, 'fallback_host_activity');
  assert.ok(recorded.length >= 6);
});

test('P3 回顾执行期间撤回授权丢弃迟到结果，且连聊触发 token 阈值自动提前封存', async t => {
  const { config, chat, advance } = setup(t, {
    shortTermBuffer: { enabled: true, maxTokensPerSegment: 80, maxTurnsPerSegment: 20 }
  });

  // 1. 触发 token 上限（未满 20 轮，仅 4 轮较长闲聊即超过 80 估算 token）提前封存
  for (let i = 1; i <= 4; i++) {
    chat(`今天下午我们在渡口散步的时候看见水面飘来第${i}只纸船，晚风吹得铃铛叮当作响真舒服`, { session: 'tok-win' });
  }
  const tokSeg = management.inspectBuffer(config).segments[0];
  assert.equal(tokSeg.status, 'sealed');
  assert.equal(tokSeg.seal_reason, 'token_limit');

  // 2. 回顾执行中途撤回授权 -> 迟到回包被丢弃且零候选落库
  let release;
  const slow = async payload => {
    await new Promise(resolve => { release = resolve; });
    return {
      candidates: [{
        segmentId: payload.segments[0].segment_id,
        kind: 'event',
        sourceType: 'inferred',
        title: '迟到的纸船',
        summary: '撤回后不应复活的迟到摘要',
        evidenceTurnIds: payload.segments[0].turns.map(turn => turn.turn_id)
      }]
    };
  };
  const running = scheduler.runCheck(config, { reviewer: slow, workerId: 'w-rev' });
  await new Promise(resolve => setImmediate(resolve));
  // 回顾仍在进行时用户撤回授权
  management.revokeBuffer(config);
  release();
  const res = await running;
  assert.equal(res.executed[0].status, 'cancelled');
  assert.equal(res.executed[0].savedCandidates, 0);
  assert.equal(management.inspectBuffer(config).stats.candidates, 0);
  advance(5 * 60 * 1000);
});

test('P3 云端回顾器硬门禁：未授权送云或禁分享分段绝不交付给 cloud reviewer', async t => {
  const { config, chat, advance } = setup(t, {
    shortTermBuffer: { enabled: true, cloudReviewAuthorized: true }
  });
  let cloudCalls = 0;
  const cloudReviewer = async () => { cloudCalls++; return { candidates: [] }; };

  chat('今天傍晚我们在河边把纸船放进了水里', { session: 'cloud-1' });
  chat('纸船的事别说出去', { session: 'cloud-1' });
  advance(46 * 60 * 1000);

  // 第一层：云端规划直接跳过禁分享分段，既不发请求也不阻塞后续深睡
  const res = await scheduler.runCheck(config, { reviewer: cloudReviewer, isCloudReviewer: true });
  assert.equal(cloudCalls, 0);
  assert.equal(res.executed.length, 0);

  // 第二层：即使本地降级补查提前排入了普通队列，云端认领时也必须硬拦并标记 cloud_review_not_permitted
  scheduler.hostActivityCatchup(config);
  const res2 = await scheduler.runCheck(config, { reviewer: cloudReviewer, isCloudReviewer: true });
  assert.equal(cloudCalls, 0);
  assert.equal(res2.executed.length, 0);
  const job = scheduler.inspectScheduler(config).jobs[0];
  assert.equal(job.status, 'cancelled');
  assert.equal(job.progress.cancelReason, 'cloud_review_not_permitted');
});
