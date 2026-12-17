'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { handle, inspect } = require('../src/index.cjs');
const codex = require('../src/adapters/codex.cjs');
const agy = require('../src/adapters/agy.cjs');
const { transaction, databasePath } = require('../src/store.cjs');
const buffer = require('../src/buffer.cjs');
const management = require('../src/management.cjs');
const { main: manageCli } = require('../scripts/manage.cjs');

function setup(t, extra = {}) {
  const tmp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), 'ling-p2-'));
  t.after(() => tmp.remove());
  const cwd = path.join(tmp.path, 'work');
  fs.mkdirSync(cwd, { recursive: true });
  let now = Date.UTC(2026, 7, 1, 10, 0, 0);
  let seq = 0;
  const config = {
    enabled: true,
    directory: tmp.path,
    identity: 'shore',
    tools: false,
    initiative: false,
    daily: false,
    time: false,
    shortTermBuffer: { enabled: true },
    now: () => now,
    ...extra
  };
  function runTurn(text, { session = 's1', answered = true, finish = true, cancel = false, cfg = config } = {}) {
    const ids = { session, turn: String(++seq), cwd };
    const sub = handle(cfg, { ...ids, type: 'submit', text });
    let fin = null;
    if (cancel) fin = handle(cfg, { ...ids, type: 'cancel' });
    else if (finish) fin = handle(cfg, { ...ids, type: 'finish', answered });
    return { ids, sub, fin };
  }
  return { tmp, cwd, config, runTurn, advance: ms => { now += ms; }, getNow: () => now };
}

test('P2 默认关闭扩大采集：未开启 shortTermBuffer 时不建缓冲表，且不影响已有 30 天日常片段', t => {
  const { config, runTurn, advance, getNow } = setup(t, {
    tools: true, initiative: true, daily: true, shortTermBuffer: undefined
  });
  runTurn('今天我在河边看到了一只白鹭');
  const dbPath = databasePath(config);
  const seedDb = new DatabaseSync(dbPath);
  try {
    const slot = require('../src/daily.cjs').slotFor('白鹭');
    const now = getNow();
    seedDb.prepare("INSERT INTO memories VALUES ('chat',?,?,1,?,0)").run(
      slot,
      JSON.stringify({ kind: 'solo', action: '看到', cue: '白鹭', place: '河边', source: 'local', value: '用户曾提到在河边看到了白鹭', expires: now + 30 * 86400000 }),
      now
    );
  } finally { seedDb.close(); }
  assert.equal(inspect(config).length, 1);

  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='buffer_control'").get(), undefined);
  } finally { db.close(); }

  // 开启缓冲区后，已有日常条目仍按 30 天寿命保留，新缓冲区按 24 小时独立过期
  const enabledCfg = { ...config, shortTermBuffer: { enabled: true } };
  runTurn('今天傍晚我们在河边把新折的纸船放进了水里，它顺着水流飘了好远', { cfg: enabledCfg });
  assert.equal(management.inspectBuffer(enabledCfg).stats.completedTurns, 1);

  advance(buffer.DEFAULT_TTL_MS + 1000);
  assert.equal(management.inspectBuffer(enabledCfg).stats.completedTurns, 0);
  // 30 天日常片段不受 24 小时缓冲区过期影响
  assert.equal(inspect(enabledCfg).length, 1);
  assert.equal(inspect(enabledCfg)[0].cue, '白鹭');
});

test('P2 无需模型调用工具即可在 Codex 与 Antigravity 形成合规片段，且不跨窗口合并分段', t => {
  const { tmp, cwd, config, advance } = setup(t, { tools: false, shortTermBuffer: { enabled: true } });

  // Codex 适配器无工具调用形成合规片段
  codex.onHook(config, 'UserPromptSubmit', {
    hook_event_name: 'UserPromptSubmit', session_id: 'win-a', turn_id: '1', cwd,
    prompt: '今天傍晚我们在河边把新折的纸船放进了水里，它顺着水流飘了好远'
  });
  codex.onHook(config, 'Stop', {
    hook_event_name: 'Stop', session_id: 'win-a', turn_id: '1', cwd,
    stop_hook_active: false, last_assistant_message: '听起来真惬意呀。'
  });

  // Antigravity 适配器无工具调用形成合规片段（不同窗口）
  const agyCfg = { ...config, identity: 'shore-agy' };
  agy.onHook(agyCfg, 'PreInvocation', {
    hookEventName: 'PreInvocation', conversationId: 'conv-1', rootConversationId: 'conv-1', cwd,
    lastUserInput: '刚才在旧书摊翻到一本泛黄的航海图册，夹着一张手绘明信片', initialNumSteps: 1, invocationNum: 0
  });
  agy.onHook(agyCfg, 'Stop', {
    hookEventName: 'Stop', conversationId: 'conv-1', rootConversationId: 'conv-1', cwd,
    lastUserInput: '刚才在旧书摊翻到一本泛黄的航海图册，夹着一张手绘明信片',
    executionNum: 0, continuationActive: false, fullyIdle: true, terminationReason: 'NO_TOOL_CALL'
  });

  // 同一身份第二个窗口发言，绝不拼入 win-a 的分段
  advance(60 * 1000);
  codex.onHook(config, 'UserPromptSubmit', {
    hook_event_name: 'UserPromptSubmit', session_id: 'win-b', turn_id: '1', cwd,
    prompt: '晚上散步的时候在桥头听见了悠扬的手风琴声'
  });
  codex.onHook(config, 'Stop', {
    hook_event_name: 'Stop', session_id: 'win-b', turn_id: '1', cwd,
    stop_hook_active: false, last_assistant_message: '晚风配手风琴好舒服。'
  });

  const cxState = management.inspectBuffer(config);
  assert.equal(cxState.stats.completedTurns, 2);
  assert.equal(cxState.stats.segments, 2);
  assert.notEqual(cxState.segments[0].session, cxState.segments[1].session);
  assert.equal(cxState.turns[0].source_type, 'observable');
  assert.ok(cxState.stats.indices > 0);

  const agyState = management.inspectBuffer(agyCfg);
  assert.equal(agyState.stats.completedTurns, 1);
  assert.equal(agyState.stats.segments, 1);
  assert.equal(agyState.turns[0].host, 'agy');

  // 确认长期快照不含短期缓冲数据
  const snap = management.snapshot(config, path.join(tmp.path, 'snaps'));
  const snapDb = new DatabaseSync(databasePath(snap), { readOnly: true });
  try {
    assert.equal(snapDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='buffer_turns'").get(), undefined);
  } finally { snapDb.close(); }
});

test('P2 缺少结束事件的轮次严格隔离并过期丢弃，绝不把超时视为正常结束', t => {
  const { config, runTurn, advance } = setup(t);

  // 未收到 finish 的轮次处于 open 隔离状态，不进入 segments
  runTurn('今天在河边捡到一块亮晶晶的鹅卵石', { session: 's1', finish: false });
  let state = management.inspectBuffer(config);
  assert.equal(state.stats.openTurns, 1);
  assert.equal(state.stats.completedTurns, 0);
  assert.equal(state.stats.segments, 0);

  // 超过 20 分钟未结束 -> 直接丢弃，绝不转正
  advance(buffer.OPEN_TURN_TTL_MS + 1000);
  state = management.inspectBuffer(config);
  assert.equal(state.stats.openTurns, 0);
  assert.equal(state.stats.completedTurns, 0);
  assert.equal(state.stats.segments, 0);
  assert.ok(state.events.some(e => e.reason === 'open_turn_timeout_discarded'));

  // cancel / answered=false 同样丢弃
  runTurn('今天在阳台看见一只橘猫打哈欠', { session: 's2', cancel: true });
  runTurn('今天在书店翻到一本老明信片集', { session: 's3', answered: false });
  state = management.inspectBuffer(config);
  assert.equal(state.stats.completedTurns, 0);
});

test('P2 24 小时到期清理与每身份字节上限：优先清过期项，仍超限则停止新增并记录原因', t => {
  const { config, runTurn, advance } = setup(t, {
    shortTermBuffer: { enabled: true, byteLimit: 80, ttlMs: buffer.DEFAULT_TTL_MS }
  });

  // 第一条约 48 字节 -> 成功进入
  const r1 = runTurn('今天在海边折了一只小小的蓝色纸船');
  assert.equal(r1.fin.buffered, true);
  assert.equal(management.inspectBuffer(config).stats.completedTurns, 1);

  // 第二条约 57 字节，合计 105 > 80 字节上限 -> 停止新增并记录原因，保留第一条未过期数据
  const r2 = runTurn('傍晚我们又去河边放了一盏暖黄色的孔明灯');
  assert.equal(r2.fin.buffered, undefined);
  let state = management.inspectBuffer(config);
  assert.equal(state.stats.completedTurns, 1);
  assert.equal(state.control.lastRejectReason, 'byte_limit_exceeded');
  assert.ok(state.events.some(e => e.reason === 'byte_limit_exceeded'));

  // 满 24 小时后第一条自动清理，腾出空间后新内容可以正常写入
  advance(buffer.DEFAULT_TTL_MS + 1000);
  const r3 = runTurn('清晨我们在湖边看到了两只白鹭');
  assert.equal(r3.fin.buffered, true);
  state = management.inspectBuffer(config);
  assert.equal(state.stats.completedTurns, 1);
  assert.match(state.turns[0].content, /白鹭/);
});

test('P2 拒记、凭据、工具输出、工作资料、无法拆开的混合片段及私人倾诉均不进入通用回顾缓冲', t => {
  const { config, runTurn } = setup(t);
  const blockedInputs = [
    '今天我在河边放了纸船，不过别记这条',
    '我的测试密钥是 sk-proj-abc1234567890xyz',
    '```js\nconsole.log("tool output")\n```',
    '{"status":"ok","items":[1,2,3]}',
    '帮我修复 src/index.cjs 里的构建报错',
    '我今天写了一份项目周报和排班表格',
    '今天在河边折了纸船。顺便帮我改一下仓库里的测试脚本。', // 无法可靠拆开的混合片段 -> 整段跳过
    '今天和家里吵架了心里好难过，整夜失眠内耗撑不住了'       // 私人倾诉 -> 不进入通用回顾流程
  ];
  for (const text of blockedInputs) {
    runTurn(text, { session: 'filter-test' });
  }
  const state = management.inspectBuffer(config);
  assert.equal(state.stats.completedTurns, 0);
  assert.equal(state.stats.segments, 0);
  const reasons = new Set(state.events.map(e => e.reason));
  assert.ok(reasons.has('mixed_unseparable'));
  assert.ok(reasons.has('private_confide_excluded'));
  assert.ok(reasons.has('tool_output_excluded'));
  assert.ok(reasons.has('work_excluded'));
});

test('P2 五维权限解耦、最严格继承与禁止分享绝不送云', t => {
  const { config, runTurn, getNow } = setup(t, {
    shortTermBuffer: { enabled: true, cloudReviewAuthorized: true }
  });

  // 第 1 轮普通合规片段：在显式开启 cloudReviewAuthorized 时允许 cloudReview
  runTurn('今天傍晚我们在河边把新折的纸船放进了水里', { session: 'p1' });
  let state = management.inspectBuffer(config);
  assert.equal(state.segments[0].permissions.localSave, true);
  assert.equal(state.segments[0].permissions.cloudReview, true);
  assert.equal(state.segments[0].permissions.crossIdentityShare, true);

  // 同会话第 2 轮普通话后，用户对「纸船」施加禁分享边界 -> 缓冲段及派生候选均收紧为 noShare + cloudReview=false
  runTurn('纸船的事别说出去', { session: 'p1' });
  state = management.inspectBuffer(config);
  const seg = state.segments[0];
  assert.equal(seg.permissions.localSave, true);
  assert.equal(seg.permissions.crossIdentityShare, false);
  assert.equal(seg.permissions.cloudReview, false);

  // 派生候选即使声称 cloudReview: true，也必须沿用来源最严格限制（crossIdentityShare=false, cloudReview=false）
  const candRes = transaction(config, (db, now) => buffer.saveCandidate(db, {
    segmentId: seg.segment_id,
    authVersion: state.control.authVersion,
    expectedRevision: seg.revision,
    kind: 'event',
    sourceType: 'inferred',
    title: '纸船下水',
    summary: '傍晚在河边将纸船放进水里漂走',
    evidenceTurnIds: [state.turns[0].turn_id],
    permissions: { localSave: true, proactiveMention: true, activeRecall: true, cloudReview: true, crossIdentityShare: true }
  }, now));
  assert.equal(candRes.saved, true);
  assert.equal(candRes.permissions.crossIdentityShare, false);
  assert.equal(candRes.permissions.cloudReview, false);

  // 确认超长摘要（试图还原整段聊天）被拒绝
  const tooLong = transaction(config, (db, now) => buffer.saveCandidate(db, {
    segmentId: seg.segment_id,
    authVersion: state.control.authVersion,
    kind: 'event',
    summary: '这是一段非常长而且试图把整段聊天原文都原封不动抄下来的超过八十字的摘要'.repeat(3),
    evidenceTurnIds: [state.turns[0].turn_id]
  }, now));
  assert.equal(tooLong.saved, false);
  assert.equal(tooLong.reason, 'invalid_summary_length');
  assert.ok(getNow() > 0);
});

test('P2 暂停、清空、删除与撤回授权级联清理索引和派生候选，重试绝不复活旧数据', t => {
  const { config, runTurn } = setup(t);

  // 写入并生成派生候选
  const first = runTurn('今天在河边把纸船放进了水里', { session: 'r1' });
  let state = management.inspectBuffer(config);
  const segId = state.segments[0].segment_id;
  const turnId = state.turns[0].turn_id;
  const oldAuthVersion = state.control.authVersion;

  const savedCand = transaction(config, (db, now) => buffer.saveCandidate(db, {
    segmentId: segId,
    authVersion: oldAuthVersion,
    kind: 'event',
    title: '纸船下水',
    summary: '在河边将纸船放进水里',
    evidenceTurnIds: [turnId]
  }, now));
  assert.equal(savedCand.saved, true);
  assert.equal(management.inspectBuffer(config).stats.candidates, 1);
  assert.ok(management.inspectBuffer(config).stats.indices > 0);

  // 1. 暂停采集：已有数据仍可查看，新轮次不再进入缓冲区
  assert.equal(management.pauseBuffer(config).paused, true);
  runTurn('下午在花园里看到一只彩色的蝴蝶', { session: 'r2' });
  assert.equal(management.inspectBuffer(config).stats.completedTurns, 1);
  assert.equal(management.resumeBuffer(config).paused, false);

  // 2. 单段删除级联清理轮次、索引和派生候选，迟到重试无法复活
  assert.equal(management.deleteBufferSegment(config, segId), true);
  state = management.inspectBuffer(config);
  assert.equal(state.stats.segments, 0);
  assert.equal(state.stats.completedTurns, 0);
  assert.equal(state.stats.indices, 0);
  assert.equal(state.stats.candidates, 0);

  const retryAfterDelete = transaction(config, (db, now) => buffer.saveCandidate(db, {
    segmentId: segId,
    authVersion: oldAuthVersion,
    kind: 'event',
    title: '纸船下水',
    summary: '迟到的重试结果',
    evidenceTurnIds: [turnId]
  }, now));
  assert.equal(retryAfterDelete.saved, false);
  assert.equal(retryAfterDelete.reason, 'source_deleted');

  // 同一已删轮次的重放 submit 也被 tombstone 挡住
  const replay = handle(config, { ...first.ids, type: 'submit', text: '今天在河边把纸船放进了水里' });
  assert.deepEqual(replay, {});

  // 3. 重新写入后执行撤回授权（CLI 命令也一并验证）：authVersion 递增、数据清空、旧版本重试被拒
  runTurn('傍晚在渡口听见了悠扬的手风琴声', { session: 'r3' });
  const beforeRevoke = management.inspectBuffer(config);
  assert.equal(beforeRevoke.stats.segments, 1);
  const r3Seg = beforeRevoke.segments[0].segment_id;
  const r3Turn = beforeRevoke.turns[0].turn_id;

  const cliRevoked = manageCli(['buffer-revoke', '--data', config.directory, '--identity', config.identity]);
  assert.equal(cliRevoked.revoked, true);
  assert.equal(cliRevoked.authVersion, oldAuthVersion + 1);

  const afterRevoke = management.inspectBuffer(config);
  assert.equal(afterRevoke.control.revoked, true);
  assert.equal(afterRevoke.stats.segments, 0);
  assert.equal(afterRevoke.stats.candidates, 0);

  // 撤回后无法再写入新缓冲，也无法让旧 authVersion 候选入库
  runTurn('晚上在窗边看星星真开心', { session: 'r4' });
  assert.equal(management.inspectBuffer(config).stats.completedTurns, 0);

  // 即使后续重新授权，旧 authVersion 的迟到重试仍不能复活旧数据
  management.reauthorizeBuffer(config);
  const retryOldAuth = transaction(config, (db, now) => buffer.saveCandidate(db, {
    segmentId: r3Seg,
    authVersion: oldAuthVersion,
    kind: 'event',
    summary: '撤回前的迟到结果',
    evidenceTurnIds: [r3Turn]
  }, now));
  assert.equal(retryOldAuth.saved, false);
  assert.equal(retryOldAuth.reason, 'auth_version_mismatch');
});

test('P2 对话内两步遗忘与候选防原话照抄：联动清理缓冲并拒绝照抄长原句和非法 links', t => {
  const { config, runTurn } = setup(t);
  runTurn('记住这段回忆：海边纸船，我们在海边折了蓝色纸船。', { session: 'f1' });
  const longLine = '今天傍晚我们在海边把海边纸船放进水里顺着潮水漂了好远好远';
  runTurn(longLine, { session: 'f1' });
  runTurn('晚上在窗边看星星觉得很安静', { session: 'f1' });

  let state = management.inspectBuffer(config);
  const seg = state.segments[0];
  const boatTurn = state.turns.find(item => item.content.includes('海边纸船'));
  assert.ok(boatTurn);

  // 照抄超过 24 字的长原句或传非法 links 类型均被拒收
  const verbatim = transaction(config, (db, now) => buffer.saveCandidate(db, {
    segmentId: seg.segment_id,
    authVersion: state.control.authVersion,
    summary: longLine,
    evidenceTurnIds: [boatTurn.turn_id]
  }, now));
  assert.equal(verbatim.saved, false);
  assert.equal(verbatim.reason, 'verbatim_transcript_rejected');

  const badLinks = transaction(config, (db, now) => buffer.saveCandidate(db, {
    segmentId: seg.segment_id,
    authVersion: state.control.authVersion,
    summary: '海边放纸船',
    evidenceTurnIds: [boatTurn.turn_id],
    links: [{ type: 'arbitrary_exec' }]
  }, now));
  assert.equal(badLinks.saved, false);
  assert.equal(badLinks.reason, 'invalid_links');

  // 合规候选先写入；记忆「海边纸船」与无来源关联的近期轮次同名时，先消歧不误删
  const okCand = transaction(config, (db, now) => buffer.saveCandidate(db, {
    segmentId: seg.segment_id,
    authVersion: state.control.authVersion,
    summary: '傍晚在海边放纸船',
    evidenceTurnIds: [boatTurn.turn_id]
  }, now));
  assert.equal(okCand.saved, true);

  const amb = runTurn('把海边纸船忘了吧', { session: 'f2' });
  assert.match(amb.sub.context || '', /不唯一/);
  runTurn('确认忘掉海边纸船', { session: 'f2' });
  assert.equal(inspect(config).length, 1);

  // 明确遗忘近期轮次（潮水漂）-> 仅删除该轮次及其来源派生候选，同段「看星星」与长期回忆均保留
  runTurn('把潮水漂忘了吧', { session: 'f2' });
  runTurn('确认忘掉潮水漂', { session: 'f2' });
  state = management.inspectBuffer(config);
  assert.equal(state.turns.some(item => item.content.includes('海边纸船')), false);
  assert.equal(state.turns.some(item => item.content.includes('看星星')), true);
  assert.equal(state.stats.candidates, 0);
  assert.equal(inspect(config).length, 1);

  // 随后再遗忘唯一剩余的长期回忆「海边纸船」-> 准确删除
  runTurn('把海边纸船忘了吧', { session: 'f2' });
  runTurn('确认忘掉海边纸船', { session: 'f2' });
  assert.equal(inspect(config).length, 0);
});
