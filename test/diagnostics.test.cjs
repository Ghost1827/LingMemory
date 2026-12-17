'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { handle } = require('../src/index.cjs');
const codex = require('../src/adapters/codex.cjs');
const agy = require('../src/adapters/agy.cjs');
const { databasePath } = require('../src/store.cjs');
const { createCollector, firstFailure } = require('../src/diagnostics.cjs');
const { createHarness } = require('../examples/p0-replay.cjs');

test('P0 诊断默认关闭：不附加 diagnostic、不改动钩子输出、不建临时诊断表', t => {
  const tmp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), 'ling-p0-off-'));
  t.after(() => tmp.remove());
  const cwd = path.join(tmp.path, 'repo');
  fs.mkdirSync(cwd, { recursive: true });
  const cfg = { enabled: true, directory: tmp.path, identity: 'quiet', tools: true, time: false };

  const coreOut = handle(cfg, { session: 's1', turn: '1', cwd, type: 'submit', text: '记住这段回忆：纸船星帆，我们第一次给纸船起名。' });
  assert.equal(Object.hasOwn(coreOut, 'diagnostic'), false);
  handle(cfg, { session: 's1', turn: '1', cwd, type: 'finish', answered: true });

  const hookOut = codex.onHook(cfg, 'UserPromptSubmit', {
    hook_event_name: 'UserPromptSubmit', session_id: 's2', turn_id: '1', cwd, prompt: '还记得纸船星帆吗？'
  });
  assert.equal(Object.hasOwn(hookOut, 'diagnostic'), false);
  assert.match(hookOut.hookSpecificOutput.additionalContext, /纸船星帆/);

  const db = new DatabaseSync(databasePath(cfg), { readOnly: true });
  try {
    assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='diag_delivery'").get(), undefined);
  } finally { db.close(); }
});

test('P0 诊断开启时严守零明文：绝不包含用户输入、检索词、记忆正文或模型回复', t => {
  for (const host of ['codex', 'agy']) {
    const h = createHarness(host);
    t.after(() => h.cleanup());
    const secretMarker = '银河折纸船暗号测试';
    const replyMarker = '这是助手独一无二的测试回复文本';
    h.runTurn(`记住这段回忆：纸船星帆，我们把${secretMarker}写在了船帆上。`, { session: 's1', reply: replyMarker });
    h.runTurn('还记得纸船星帆吗？', { session: 's2', reply: `当然记得纸船星帆，${replyMarker}` });
    h.runTurn('今天我在河边看到了一只白鹭，别记这条', { session: 's3', reply: replyMarker });

    assert.ok(h.collector.events.length >= 6);
    const dumped = JSON.stringify(h.collector.events);
    for (const forbidden of [secretMarker, replyMarker, '纸船星帆', '白鹭', '别记这条', '还记得']) {
      assert.equal(dumped.includes(forbidden), false, `${host} diagnostic leaked: ${forbidden}`);
    }
  }
});

test('P0 阶段独立报告与双端表达核对差异（Codex 核对回复提及，Antigravity 标为 unknown）', t => {
  const cx = createHarness('codex');
  t.after(() => cx.cleanup());
  cx.runTurn('记住这段回忆：纸船星帆，我们第一次给折好的纸船起名叫星帆。', { session: 's1' });
  const cxMentioned = cx.runTurn('还记得纸船星帆吗？', { session: 's2', reply: '当然记得纸船星帆呀！' });
  const cxSkipped = cx.runTurn('还记得纸船星帆吗？', { session: 's3', reply: '今天风真不错，我们聊点新鲜事吧。' });

  assert.equal(cxMentioned.stages.delivery.hasMemory, true);
  assert.equal(cxMentioned.stages.delivery.channel, 'additionalContext');
  assert.equal(cxMentioned.stages.expression.status, 'mentioned');
  assert.equal(cxMentioned.stages.expression.source, 'codex_reply_check');

  assert.equal(cxSkipped.stages.delivery.hasMemory, true);
  assert.equal(cxSkipped.stages.expression.status, 'not_mentioned');
  assert.equal(cxSkipped.stages.expression.source, 'codex_reply_check');

  const ag = createHarness('agy');
  t.after(() => ag.cleanup());
  ag.runTurn('记住这段回忆：纸船星帆，我们第一次给折好的纸船起名叫星帆。', { session: 's1' });
  const agTurn = ag.runTurn('还记得纸船星帆吗？', { session: 's2' });
  assert.equal(agTurn.stages.delivery.hasMemory, true);
  assert.equal(agTurn.stages.delivery.channel, 'injectSteps');
  assert.equal(agTurn.stages.expression.status, 'unknown');
  assert.equal(agTurn.stages.expression.source, 'agy_user_only');
  assert.equal(agTurn.stages.expression.reason, 'no_assistant_reply_evidence');

  // Verify firstFailure pinpoints the exact first mismatched stage
  const fail = firstFailure(cxSkipped.stages, {
    delivery: { hasMemory: true },
    expression: { status: 'mentioned' }
  });
  assert.equal(fail.stage, 'expression');
  assert.equal(fail.actual, 'not_mentioned');
});

test('P0 宿主事件差异核对：Codex 子代理/中断 vs Antigravity 非首轮/非根会话/异常 Stop', t => {
  const tmp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), 'ling-p0-host-'));
  t.after(() => tmp.remove());
  const cwd = path.join(tmp.path, 'w');
  fs.mkdirSync(cwd, { recursive: true });
  const collector = createCollector();
  const cfg = {
    enabled: true, directory: tmp.path, identity: 'hostdiff', tools: true, time: false,
    diagnostics: true, onDiagnostic: collector.onDiagnostic
  };

  // Codex subagent skipped
  codex.onHook(cfg, 'UserPromptSubmit', {
    hook_event_name: 'UserPromptSubmit', session_id: 's1', turn_id: '1', cwd, agent_id: 'sub1', prompt: '你好'
  });
  assert.equal(collector.last().hostEvent.reason, 'subagent');

  // Antigravity non-root conversation & non-initial invocation skipped
  agy.onHook(cfg, 'PreInvocation', {
    hookEventName: 'PreInvocation', conversationId: 'child', rootConversationId: 'root',
    cwd, lastUserInput: '你好', initialNumSteps: 1, invocationNum: 0
  });
  assert.equal(collector.last().hostEvent.reason, 'non_root_conversation');

  agy.onHook(cfg, 'PreInvocation', {
    hookEventName: 'PreInvocation', conversationId: 'root', rootConversationId: 'root',
    cwd, lastUserInput: '你好', initialNumSteps: 1, invocationNum: 1
  });
  assert.equal(collector.last().hostEvent.reason, 'non_initial_invocation');
});
