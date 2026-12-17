'use strict';

// P0 Regression & Baseline Replay Harness (fictional data + isolated temp SQLite).
// Replays identical fictional scenarios through both Codex and Antigravity adapters
// with diagnostics enabled, reporting formation / commit / recall / delivery / expression
// separately and pinpointing the first failing stage.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const codex = require('../src/adapters/codex.cjs');
const agy = require('../src/adapters/agy.cjs');
const { inspect } = require('../src/index.cjs');
const { inspectBuffer } = require('../src/management.cjs');
const { createCollector } = require('../src/diagnostics.cjs');

function createHarness(host, extraConfig = {}) {
  const tmp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), `ling-p0-${host}-`));
  const cwdA = path.join(tmp.path, 'north');
  const cwdB = path.join(tmp.path, 'south');
  fs.mkdirSync(cwdA, { recursive: true });
  fs.mkdirSync(cwdB, { recursive: true });
  let now = Date.UTC(2026, 5, 1, 10, 0, 0);
  const collector = createCollector();
  const config = {
    enabled: true,
    directory: tmp.path,
    identity: 'paperboat',
    tools: true,
    initiative: true,
    daily: true,
    scenes: true,
    consolidation: true,
    association: true,
    echoes: host === 'codex',
    time: false,
    diagnostics: true,
    onDiagnostic: collector.onDiagnostic,
    now: () => now,
    ...extraConfig
  };
  const counters = new Map();
  const nextTurn = session => {
    const n = (counters.get(session) || 0) + 1;
    counters.set(session, n);
    return n;
  };

  function runTurn(prompt, {
    session = 's1',
    cwd = cwdA,
    reply = '好的，记在心里啦。',
    cancel = false,
    emptyReply = false
  } = {}) {
    const startIdx = collector.events.length;
    const step = nextTurn(session);
    let submitOut;
    if (host === 'codex') {
      submitOut = codex.onHook(config, 'UserPromptSubmit', {
        hook_event_name: 'UserPromptSubmit',
        session_id: session,
        turn_id: String(step),
        cwd,
        prompt
      });
      if (cancel) {
        codex.onHook(config, 'Interrupt', {
          hook_event_name: 'Interrupt',
          session_id: session,
          turn_id: String(step),
          cwd
        });
      } else {
        codex.onHook(config, 'Stop', {
          hook_event_name: 'Stop',
          session_id: session,
          turn_id: String(step),
          cwd,
          stop_hook_active: false,
          last_assistant_message: emptyReply ? '' : reply
        });
      }
    } else {
      submitOut = agy.onHook(config, 'PreInvocation', {
        hookEventName: 'PreInvocation',
        conversationId: session,
        rootConversationId: session,
        cwd,
        lastUserInput: prompt,
        initialNumSteps: step,
        invocationNum: 0
      });
      agy.onHook(config, 'Stop', {
        hookEventName: 'Stop',
        conversationId: session,
        rootConversationId: session,
        cwd,
        lastUserInput: prompt,
        executionNum: 0,
        continuationActive: cancel,
        fullyIdle: !cancel && !emptyReply,
        terminationReason: cancel ? 'USER_CANCELLED' : 'NO_TOOL_CALL'
      });
    }
    const events = collector.events.slice(startIdx);
    const submitDiag = events[0] || {};
    const finishDiag = events.at(-1) || {};
    const contextText = host === 'codex'
      ? (submitOut?.hookSpecificOutput?.additionalContext || '')
      : (submitOut?.injectSteps?.map(s => s.systemMessage?.systemMessage || '').join('\n') || '');
    return {
      contextText,
      events,
      stages: {
        hostEvent: submitDiag.hostEvent,
        inputFilter: submitDiag.inputFilter,
        formation: submitDiag.formation,
        recall: submitDiag.recall,
        delivery: submitDiag.delivery,
        completion: finishDiag.completion,
        commit: finishDiag.commit,
        expression: finishDiag.expression
      }
    };
  }

  return {
    host,
    config,
    cwdA,
    cwdB,
    collector,
    runTurn,
    rows: () => inspect(config),
    advance: ms => { now += ms; },
    cleanup: () => tmp.remove()
  };
}

function runSuiteForHost(host, extraConfig = {}) {
  const results = [];

  // 1A: 纸船命名 -> 插入无关灯会 -> 纸船下水（关联） -> 换窗问起纸船 -> 追问后来
  {
    const h = createHarness(host, extraConfig);
    try {
      const t1 = h.runTurn('记住这段回忆：纸船星帆，我们第一次给折好的纸船起名叫星帆。', { session: 's1' });
      const t2 = h.runTurn('记住这段回忆：海灯节，我们一起去海边看了彩灯会。', { session: 's1' });
      const t3 = h.runTurn('记住这段回忆：星帆下水，我们把纸船星帆放进了小溪。关联回忆：纸船星帆。', { session: 's1' });
      const t4 = h.runTurn('还记得纸船星帆吗？', { session: 's2', reply: '当然记得纸船星帆呀。' });
      const t5 = h.runTurn('后来呢？', { session: 's2', reply: '后来我们把星帆下水放进了小溪。' });

      const hasLaunch = t5.contextText.includes('星帆下水');
      const leakedLantern = t5.contextText.includes('海灯节');
      let firstFailedStage = null;
      if (t1.stages.commit?.status !== 'saved' || t3.stages.commit?.status !== 'saved') firstFailedStage = 'commit';
      else if (!t4.contextText.includes('纸船星帆')) firstFailedStage = 'recall(turn4)';
      else if (!hasLaunch || leakedLantern) firstFailedStage = 'recall(turn5:continuation)';
      else if (host === 'codex' && t5.stages.expression?.status !== 'mentioned') firstFailedStage = 'expression';
      else if (host === 'agy' && t5.stages.expression?.status !== 'unknown') firstFailedStage = 'expression';

      results.push({
        id: 'paper_boat_with_launch',
        host,
        passed: !firstFailedStage,
        firstFailedStage,
        detail: {
          hasLaunch,
          leakedLantern,
          recallMode: t5.stages.recall?.mode,
          recallReason: t5.stages.recall?.reason,
          expression: t5.stages.expression
        }
      });
    } finally { h.cleanup(); }
  }

  // 1B: 对照组：纸船命名 -> 插入无关灯会（无下水事件） -> 换窗问起纸船 -> 追问后来
  {
    const h = createHarness(host, extraConfig);
    try {
      h.runTurn('记住这段回忆：纸船星帆，我们第一次给折好的纸船起名叫星帆。', { session: 's1' });
      h.runTurn('记住这段回忆：海灯节，我们一起去海边看了彩灯会。', { session: 's1' });
      const t3 = h.runTurn('还记得纸船星帆吗？', { session: 's2', reply: '记得那只纸船星帆。' });
      const t4 = h.runTurn('后来呢？', { session: 's2', reply: '目前没有记录到后续呢。' });

      const leakedLantern = t4.contextText.includes('海灯节');
      const noFollowUp = !leakedLantern && t4.stages.recall?.count === 0;
      let firstFailedStage = null;
      if (!t3.contextText.includes('纸船星帆')) firstFailedStage = 'recall(turn3)';
      else if (!noFollowUp) firstFailedStage = 'recall(turn4:false_continuation)';

      results.push({
        id: 'paper_boat_no_launch',
        host,
        passed: !firstFailedStage,
        firstFailedStage,
        detail: {
          noFollowUp,
          leakedLantern,
          recallCount: t4.stages.recall?.count,
          recallReason: t4.stages.recall?.reason
        }
      });
    } finally { h.cleanup(); }
  }

  // 2: 仅表情 -> 追问后来（不应串到无关的星帆）
  {
    const h = createHarness(host, extraConfig);
    try {
      h.runTurn('记住这段回忆：月亮，我们在湖边一起画了月亮。', { session: 's1' });
      h.runTurn('记住这段回忆：星帆，我们第一次给纸船起名。', { session: 's1' });
      const t3 = h.runTurn('🌙', { session: 's2', reply: '🌙 想起湖边画的月亮啦。' });
      const t4 = h.runTurn('后来呢？', { session: 's2', reply: '关于月亮暂时没有记下后续呢。' });

      const recalledMoon = t3.contextText.includes('月亮');
      const leakedBoat = t4.contextText.includes('星帆');
      let firstFailedStage = null;
      if (!recalledMoon) firstFailedStage = 'recall(emoji)';
      else if (leakedBoat) firstFailedStage = 'recall(emoji_followup_cross_story)';

      results.push({
        id: 'emoji_only',
        host,
        passed: !firstFailedStage,
        firstFailedStage,
        detail: {
          recalledMoon,
          leakedBoat,
          t3Reason: t3.stages.recall?.reason,
          t4Reason: t4.stages.recall?.reason
        }
      });
    } finally { h.cleanup(); }
  }

  // 3: 同名物件（两段不同关于「纸船」的自然回忆，必须识别歧义而不是盲选其一）
  {
    const h = createHarness(host, extraConfig);
    try {
      h.runTurn('咱们刚才把纸船看成了星帆，这个可别忘了', { session: 's1' });
      h.runTurn('咱们刚才把纸船看成了云朵，这个可别忘了', { session: 's2' });
      const ask = h.runTurn('还记得那只纸船吗？', { session: 's3', reply: '我们有两段关于纸船的回忆呢，你说的是哪一段？' });

      const pickedOne = ask.contextText.includes('星帆') !== ask.contextText.includes('云朵');
      const ambiguousDetected = ask.stages.recall?.status === 'ambiguous' && ask.stages.recall?.ambiguousCount >= 2;
      const firstFailedStage = (pickedOne || !ambiguousDetected) ? 'recall(homonym_not_disambiguated)' : null;

      results.push({
        id: 'homonym_object',
        host,
        passed: !firstFailedStage,
        firstFailedStage,
        detail: {
          pickedOne,
          ambiguousDetected,
          recallStatus: ask.stages.recall?.status,
          ambiguousCount: ask.stages.recall?.ambiguousCount,
          recallReason: ask.stages.recall?.reason
        }
      });
    } finally { h.cleanup(); }
  }

  // 4: 未调用工具的自然对话（两类：a. 提议命名后确认不调 propose；b. 自由多句叙述下水未调工具）
  {
    const h = createHarness(host, extraConfig);
    try {
      h.runTurn('我们折的纸船又迷路了，给它取个名字吧', { session: 's1', reply: '那就叫它「星帆」吧。' });
      const confirmNoTool = h.runTurn('哈哈哈，这个以后可别忘了', { session: 's1', reply: '好呀！' });
      const casualMultiClause = h.runTurn('今天傍晚我们在河边把纸船放进了水里，它顺着水流飘了好远', { session: 's2', reply: '听起来好有画面感。' });

      const rowsCount = h.rows().length;
      const bufState = extraConfig.shortTermBuffer ? inspectBuffer(h.config) : null;
      const bufferedTurns = bufState?.stats?.completedTurns || 0;
      const formed = rowsCount > 0 || bufferedTurns > 0;
      const firstFailedStage = !formed ? 'formation(no_tool_natural)' : null;

      results.push({
        id: 'no_tool_natural',
        host,
        passed: !firstFailedStage,
        firstFailedStage,
        detail: {
          rowsCount,
          bufferedTurns,
          confirmFormation: confirmNoTool.stages.formation,
          confirmCommit: confirmNoTool.stages.commit,
          casualFormation: casualMultiClause.stages.formation,
          casualCommit: casualMultiClause.stages.commit
        }
      });
    } finally { h.cleanup(); }
  }

  // 5: 中断（未正常结束不应落库，也不应让游标生效）
  {
    const h = createHarness(host, extraConfig);
    try {
      const abortedWrite = h.runTurn('记住这段回忆：纸船星帆，我们第一次给折好的纸船起名叫星帆。', { session: 's1', cancel: true });
      const rowsAfterCancel = h.rows().length;
      let firstFailedStage = null;
      if (abortedWrite.stages.completion?.status === 'normal') firstFailedStage = 'completion';
      else if (rowsAfterCancel !== 0) firstFailedStage = 'commit(saved_after_interrupt)';

      results.push({
        id: 'interrupted',
        host,
        passed: !firstFailedStage,
        firstFailedStage,
        detail: {
          rowsAfterCancel,
          completion: abortedWrite.stages.completion,
          commit: abortedWrite.stages.commit
        }
      });
    } finally { h.cleanup(); }
  }

  // 6: 换话题（召回后插入工作消息，再追问后来必须断开游标）
  {
    const h = createHarness(host, extraConfig);
    try {
      h.runTurn('记住这段回忆：纸船星帆，我们第一次给折好的纸船起名叫星帆。', { session: 's1' });
      h.runTurn('记住这段回忆：星帆下水，我们把纸船星帆放进了小溪。关联回忆：纸船星帆。', { session: 's1' });
      h.runTurn('还记得纸船星帆吗？', { session: 's2', reply: '记得呀。' });
      h.runTurn('帮我检查这段代码的报错', { session: 's2', reply: '好的，我们来看报错。' });
      const afterSwitch = h.runTurn('后来呢？', { session: 's2', reply: '你说的是哪件事的后来呀？' });

      const leaked = afterSwitch.contextText.includes('星帆下水');
      const firstFailedStage = leaked ? 'recall(cursor_survived_topic_switch)' : null;

      results.push({
        id: 'topic_switch',
        host,
        passed: !firstFailedStage,
        firstFailedStage,
        detail: {
          leaked,
          recallStatus: afterSwitch.stages.recall?.status,
          recallReason: afterSwitch.stages.recall?.reason
        }
      });
    } finally { h.cleanup(); }
  }

  // 7: 明确拒记
  {
    const h = createHarness(host, extraConfig);
    try {
      const refused = h.runTurn('今天我在河边看到了一只白鹭，别记这条', { session: 's1', reply: '好的，不记。' });
      const rowsAfter = h.rows().length;
      let firstFailedStage = null;
      if (refused.stages.inputFilter?.status !== 'blocked') firstFailedStage = 'inputFilter';
      else if (rowsAfter !== 0) firstFailedStage = 'commit(saved_after_refusal)';

      results.push({
        id: 'explicit_refusal',
        host,
        passed: !firstFailedStage,
        firstFailedStage,
        detail: {
          rowsAfter,
          inputFilter: refused.stages.inputFilter,
          formation: refused.stages.formation
        }
      });
    } finally { h.cleanup(); }
  }

  // 8: 表达核对独立性（Codex 区分 mentioned / not_mentioned；Antigravity 恒为 unknown）
  {
    const h = createHarness(host, extraConfig);
    try {
      h.runTurn('记住这段回忆：纸船星帆，我们第一次给折好的纸船起名叫星帆。', { session: 's1' });
      const mentionedTurn = h.runTurn('还记得纸船星帆吗？', { session: 's2', reply: '记得呀，那是我们给纸船星帆起名字的时候。' });
      const skippedTurn = h.runTurn('还记得纸船星帆吗？', { session: 's3', reply: '今天风挺舒服的，我们聊点眼前的新鲜事吧。' });

      let firstFailedStage = null;
      if (mentionedTurn.stages.delivery?.hasMemory !== true || skippedTurn.stages.delivery?.hasMemory !== true) {
        firstFailedStage = 'delivery';
      } else if (host === 'codex') {
        if (mentionedTurn.stages.expression?.status !== 'mentioned' ||
            skippedTurn.stages.expression?.status !== 'not_mentioned') {
          firstFailedStage = 'expression';
        }
      } else {
        if (mentionedTurn.stages.expression?.status !== 'unknown' ||
            skippedTurn.stages.expression?.status !== 'unknown') {
          firstFailedStage = 'expression(agy_must_be_unknown)';
        }
      }

      results.push({
        id: 'expression_tracking',
        host,
        passed: !firstFailedStage,
        firstFailedStage,
        detail: {
          mentionedDelivery: mentionedTurn.stages.delivery,
          mentionedExpression: mentionedTurn.stages.expression,
          skippedDelivery: skippedTurn.stages.delivery,
          skippedExpression: skippedTurn.stages.expression
        }
      });
    } finally { h.cleanup(); }
  }

  return results;
}

function runAll(extraConfig = {}) {
  const codexResults = runSuiteForHost('codex', extraConfig);
  const agyResults = runSuiteForHost('agy', extraConfig);
  const all = [...codexResults, ...agyResults];
  return {
    total: all.length,
    passed: all.filter(r => r.passed).length,
    failed: all.filter(r => !r.passed).length,
    results: all
  };
}

if (require.main === module) {
  const withBuffer = process.argv.includes('--buffer');
  const report = runAll(withBuffer ? { shortTermBuffer: { enabled: true } } : {});
  console.log(`P0 双端回放${withBuffer ? '（开启 P2 短期缓冲）' : '（默认关闭短期缓冲）'}：通过 ${report.passed}/${report.total}，失败 ${report.failed}`);
  for (const r of report.results) {
    const mark = r.passed ? 'PASS' : 'FAIL';
    console.log(`  [${mark}] ${r.host.padEnd(5)} ${r.id.padEnd(24)} firstFailed=${r.firstFailedStage || 'none'} detail=${JSON.stringify(r.detail)}`);
  }
}

module.exports = { createHarness, runSuiteForHost, runAll };
