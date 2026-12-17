'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const core = require('../src/index.cjs');
const store = require('../src/store.cjs');
const buffer = require('../src/buffer.cjs');
const management = require('../src/management.cjs');
const { onHook: codexHook } = require('../src/adapters/codex.cjs');
const { onHook: agyHook } = require('../src/adapters/agy.cjs');
const { marker: TOOL_MARKER } = require('../src/adapters/tools.cjs');
const { stage, stageAgyMemory } = require('../scripts/package.cjs');

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const REPO_ROOT = path.resolve(__dirname, '..');

function makeTempDir(prefix = 'lingmemory-s4fix-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function listCjsFiles(dir, base = dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listCjsFiles(full, base));
    else if (entry.name.endsWith('.cjs')) out.push(path.relative(base, full).replaceAll('\\', '/'));
  }
  return out.sort();
}

function createHostHarness(host, extraConfig = {}) {
  const root = makeTempDir(`lm-${host}-`);
  const dataDir = path.join(root, 'data');
  const cwd = path.join(root, 'work-a');
  const otherCwd = path.join(root, 'work-b');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(otherCwd, { recursive: true });

  // Stage real package copy so tests exercise the exact packaged modules.
  const pkgRoot = path.join(root, 'pkg');
  let adapterMod, coreMod, storeMod;
  if (host === 'agy') {
    const pluginDir = stageAgyMemory(pkgRoot, pkgRoot);
    adapterMod = require(path.join(pluginDir, 'src/adapters/agy.cjs'));
    coreMod = require(path.join(pluginDir, 'src/index.cjs'));
    storeMod = require(path.join(pluginDir, 'src/store.cjs'));
  } else {
    stage(pkgRoot, host === 'codex-tools');
    const pluginDir = path.join(pkgRoot, 'plugins', 'lingmemory');
    adapterMod = require(path.join(pluginDir, 'src/adapters/codex.cjs'));
    coreMod = require(path.join(pluginDir, 'src/index.cjs'));
    storeMod = require(path.join(pluginDir, 'src/store.cjs'));
  }

  let clock = Date.UTC(2026, 11, 15, 2, 0, 0);
  let seq = 0;

  const baseConfig = () => ({
    enabled: true,
    directory: dataDir,
    identity: 'test_s4fix',
    tools: host !== 'codex-lite',
    time: true,
    timeZone: 'Asia/Shanghai',
    shortTermBuffer: {
      enabled: true,
      ttlHours: 72,
      injectRecent: true,
      saveReply: host !== 'agy'
    },
    now: () => clock,
    ...extraConfig
  });

  function runTurn(text, opts = {}) {
    seq += 1;
    const cfg = { ...baseConfig(), ...(opts.config || {}) };
    const session = opts.session || 'win-a';
    const turnId = opts.turnId || `t-${seq}`;
    const dir = opts.cwd || cwd;
    const reply = opts.reply ?? '好的，我记下啦。';
    const cancel = opts.cancel === true;

    if (host === 'agy') {
      const pre = adapterMod.onHook(cfg, 'PreInvocation', {
        hookEventName: 'PreInvocation',
        conversationId: session,
        rootConversationId: session,
        cwd: dir,
        lastUserInput: text,
        invocationNum: 0,
        initialNumSteps: seq
      });
      const injected = pre?.injectSteps?.[0]?.systemMessage?.systemMessage || '';
      const stop = adapterMod.onHook(cfg, 'Stop', {
        hookEventName: 'Stop',
        conversationId: session,
        rootConversationId: session,
        cwd: dir,
        lastUserInput: text,
        terminationReason: cancel ? 'USER_CANCELLED' : 'NO_TOOL_CALL',
        executionNum: 0,
        continuationActive: false,
        fullyIdle: !cancel
      });
      clock += opts.stepMs ?? 3000;
      return { pre, stop, context: injected };
    }

    const sub = adapterMod.onHook(cfg, 'UserPromptSubmit', {
      hook_event_name: 'UserPromptSubmit',
      session_id: session,
      turn_id: turnId,
      cwd: dir,
      prompt: text
    });
    const ctx = sub?.hookSpecificOutput?.additionalContext || '';
    const toolResults = [];
    if (Array.isArray(opts.recalls)) {
      for (let i = 0; i < opts.recalls.length; i++) {
        const res = adapterMod.onHook(cfg, 'PostToolUse', {
          hook_event_name: 'PostToolUse',
          session_id: session,
          turn_id: turnId,
          cwd: dir,
          tool_name: 'mcp__lingmemory__recall',
          tool_use_id: `call-${seq}-${i}`,
          tool_input: opts.recalls[i],
          tool_response: { content: [{ type: 'text', text: TOOL_MARKER }] }
        });
        toolResults.push(res?.hookSpecificOutput?.additionalContext || '');
      }
    }
    const end = adapterMod.onHook(cfg, cancel ? 'SessionEnd' : 'Stop', cancel
      ? { hook_event_name: 'SessionEnd', session_id: session, cwd: dir }
      : { hook_event_name: 'Stop', session_id: session, turn_id: turnId, cwd: dir, stop_hook_active: false, last_assistant_message: reply });
    clock += opts.stepMs ?? 3000;
    return { sub, end, context: ctx, toolResults };
  }

  return {
    root,
    dataDir,
    cwd,
    otherCwd,
    coreMod,
    storeMod,
    adapterMod,
    config: baseConfig,
    runTurn,
    advance: ms => { clock += ms; },
    getNow: () => clock,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true })
  };
}

function callMcpToolsList(scriptPath, extraArgs = []) {
  const req = [
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } } }),
    JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })
  ].join('\n') + '\n';
  const out = execFileSync(process.execPath, [scriptPath, ...extraArgs], {
    input: req,
    encoding: 'utf8',
    timeout: 10000
  });
  const lines = out.trim().split(/\r?\n/).map(line => JSON.parse(line));
  const listRes = lines.find(m => m.id === 2);
  return listRes.result.tools.map(t => t.name);
}

// ============================================================================
// 问题 1：两步遗忘覆盖 buffer_turns（用户独有词 & 助手独有词）与 reviewed_events
// ============================================================================

test('问题1a：仅存于 72h 缓冲的用户独有词可通过两步对话遗忘，同段无关轮次保留且跨窗/重开库不再出现', () => {
  for (const host of ['codex-tools', 'codex-lite', 'agy']) {
    const env = createHostHarness(host);
    try {
      // 同一分段写入两条近期经历：目标「小帆船」+ 无关轮次「薄荷盆栽」
      env.runTurn('昨晚我在阳台上拼完了那艘木头小帆船，还差一面帆没粘上', { session: 'win-a' });
      env.runTurn('阳台上的薄荷盆栽今天长出了两片新芽', { session: 'win-a' });

      // 确认仅存于 buffer_turns，无同名长期记录
      assert.equal(env.coreMod.inspect(env.config()).length, 0);
      const before = env.coreMod.lookup(env.config(), { mode: 'clue', query: '小帆船' });
      assert.equal(before.items.length, 1, `${host}: 遗忘前应命中 1 条近期经历`);
      assert.equal(before.items[0].topic, '近期经历');

      // 第一步：发出遗忘请求 -> 必须给出核对提示，尚未删除
      const step1 = env.runTurn('忘掉小帆船那件事', { session: 'win-a' });
      assert.match(step1.context, /小帆船/, `${host}: 第一步应给出含目标的核对提示`);
      assert.match(step1.context, /尚未删除/, `${host}: 第一步应明确尚未删除`);
      assert.equal(env.coreMod.lookup(env.config(), { mode: 'clue', query: '小帆船' }).items.length, 1);

      // 第二步：确认遗忘 -> 正常结束后精准删除「小帆船」，保留同段「薄荷盆栽」
      env.runTurn('确认忘掉小帆船', { session: 'win-a' });
      assert.equal(env.coreMod.lookup(env.config(), { mode: 'clue', query: '小帆船' }).items.length, 0, `${host}: 确认后不应再命中`);
      assert.equal(env.coreMod.lookup(env.config(), { mode: 'clue', query: '薄荷盆栽' }).items.length, 1, `${host}: 同段无关轮次必须保留`);

      // 新窗口 B 问候 -> 近期背景中不再出现「小帆船」，但仍保留「薄荷盆栽」
      const winB = env.runTurn('星语', { session: 'win-b' });
      assert.doesNotMatch(winB.context, /小帆船/, `${host}: 新窗口近期背景不得再带出小帆船`);
      assert.match(winB.context, /薄荷盆栽/, `${host}: 新窗口仍保留同段未删除的近期经历`);

      // 重新打开 SQLite 文件核实底层持久化删除与 tombstone
      const dbPath = env.storeMod.databasePath(env.config());
      const reopen = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const left = reopen.prepare("SELECT content FROM buffer_turns WHERE status='completed'").all();
        assert.equal(left.some(r => r.content.includes('小帆船')), false);
        assert.equal(left.some(r => r.content.includes('薄荷盆栽')), true);
      } finally {
        reopen.close();
      }
    } finally {
      env.cleanup();
    }
  }
});

test('问题1b：Codex 助手回复独有词存于 buffer_turns 时也可通过两步对话精准遗忘', () => {
  for (const host of ['codex-tools', 'codex-lite']) {
    const env = createHostHarness(host);
    try {
      env.runTurn('今天逛夜市顺手买了个小挂件回来', {
        session: 'win-a',
        reply: '是那个紫铜罗盘挂件吗？听起来挺精致的。'
      });
      env.runTurn('顺便在路口买了两串糖葫芦', {
        session: 'win-a',
        reply: '冰糖葫芦配晚风很惬意呀。'
      });

      assert.equal(env.coreMod.lookup(env.config(), { mode: 'clue', query: '紫铜罗盘' }).items.length, 1);

      const step1 = env.runTurn('忘掉紫铜罗盘那件事', { session: 'win-a' });
      assert.match(step1.context, /紫铜罗盘/);
      assert.match(step1.context, /尚未删除/);

      env.runTurn('确认忘掉紫铜罗盘', { session: 'win-a' });
      assert.equal(env.coreMod.lookup(env.config(), { mode: 'clue', query: '紫铜罗盘' }).items.length, 0);
      assert.equal(env.coreMod.lookup(env.config(), { mode: 'clue', query: '糖葫芦' }).items.length, 1);

      const winB = env.runTurn('星语', { session: 'win-b' });
      assert.doesNotMatch(winB.context, /紫铜罗盘/);
    } finally {
      env.cleanup();
    }
  }
});

test('问题1c：仅存于 reviewed_events 的旧整理事件可通过两步对话遗忘，并级联清理旧库派生记录', () => {
  for (const host of ['codex-tools', 'codex-lite', 'agy']) {
    const env = createHostHarness(host);
    try {
      const now = env.getNow();
      env.storeMod.transaction(env.config(), db => {
        buffer.ensureReviewedEvents(db);
        const ins = db.prepare(`INSERT INTO reviewed_events(
          event_key, category, subcategory, title, summary, source_type,
          session_digest, turn_digests, segment_id, evidence_turn_ids,
          occurred_from, occurred_to, written_at, revision, permissions,
          auth_version, links, provider, model, status, expires_at
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,1,?,?,NULL,'local','local','active',NULL)`)
          .run('ev-bronze-chime', 'episode', 'story', '青铜风铃', '在廊下挂起一只青铜风铃', 'user_stated',
            'sess-old', '["td-1"]', null, '[]', now - HOUR, now - HOUR, now - HOUR,
            JSON.stringify({ localSave: true, proactiveMention: true, activeRecall: true, crossIdentityShare: true }), 1);
        const evId = ins.lastInsertRowid;

        // 构造旧库遗留的 journal_entries 与 trait_profiles/trait_evidence
        db.exec(`
          CREATE TABLE IF NOT EXISTS journal_entries (
            journal_id INTEGER PRIMARY KEY AUTOINCREMENT,
            status TEXT NOT NULL,
            evidence_ids TEXT,
            links TEXT
          );
          CREATE TABLE IF NOT EXISTS trait_profiles (
            trait_id INTEGER PRIMARY KEY AUTOINCREMENT,
            status TEXT NOT NULL,
            version INTEGER NOT NULL DEFAULT 1,
            change_reason TEXT,
            updated_at INTEGER
          );
          CREATE TABLE IF NOT EXISTS trait_evidence (
            evidence_row_id INTEGER PRIMARY KEY AUTOINCREMENT,
            trait_id INTEGER NOT NULL,
            event_id INTEGER,
            segment_id INTEGER,
            turn_digest TEXT,
            canonical_key TEXT,
            session_digest TEXT,
            polarity TEXT NOT NULL DEFAULT 'support',
            active INTEGER NOT NULL DEFAULT 1,
            detail TEXT
          );
        `);
        db.prepare("INSERT INTO journal_entries(status, evidence_ids, links) VALUES ('active', ?, '[]')")
          .run(JSON.stringify([{ eventId: evId }]));
        const tp = db.prepare("INSERT INTO trait_profiles(status, version, updated_at) VALUES ('stable', 1, ?)").run(now);
        db.prepare("INSERT INTO trait_evidence(trait_id, event_id, canonical_key, session_digest, polarity, active, detail) VALUES (?,?,?,?, 'support', 1, '青铜风铃')")
          .run(tp.lastInsertRowid, evId, 'k1', 's1');
      });

      assert.equal(env.coreMod.lookup(env.config(), { mode: 'clue', query: '青铜风铃' }).items.length, 1);

      const step1 = env.runTurn('忘掉青铜风铃那件事', { session: 'win-a' });
      assert.match(step1.context, /青铜风铃/);
      assert.match(step1.context, /尚未删除/);
      assert.equal(env.coreMod.lookup(env.config(), { mode: 'clue', query: '青铜风铃' }).items.length, 1);

      env.runTurn('确认忘掉青铜风铃', { session: 'win-a' });
      assert.equal(env.coreMod.lookup(env.config(), { mode: 'clue', query: '青铜风铃' }).items.length, 0);

      env.storeMod.transaction(env.config(), db => {
        assert.equal(db.prepare('SELECT count(*) n FROM reviewed_events').get().n, 0);
        assert.equal(db.prepare('SELECT count(*) n FROM journal_entries').get().n, 0);
        assert.equal(db.prepare('SELECT active FROM trait_evidence').get().active, 0);
        assert.equal(db.prepare('SELECT status FROM trait_profiles').get().status, 'deactivated');
      });
    } finally {
      env.cleanup();
    }
  }
});

test('问题1d：两步遗忘严格校验消歧、取消、插话、换窗、换目录、超时、版本/授权变化，且绝不按关键词扫掉新增同名记录', () => {
  const root = makeTempDir('lm-forget-guard-');
  const dataDir = path.join(root, 'data');
  const cwdA = path.join(root, 'dir-a');
  const cwdB = path.join(root, 'dir-b');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(cwdA, { recursive: true });
  fs.mkdirSync(cwdB, { recursive: true });
  let clock = Date.UTC(2026, 11, 15, 3, 0, 0);
  let seq = 0;

  const cfg = () => ({
    directory: dataDir,
    identity: 'guard_test',
    tools: true,
    shortTermBuffer: { enabled: true, ttlHours: 72, injectRecent: true },
    now: () => clock
  });

  const turn = (text, { session = 's1', cwd = cwdA, cancel = false } = {}) => {
    seq += 1;
    const tId = `t-${seq}`;
    const sub = core.handle(cfg(), { type: 'submit', session, turn: tId, cwd, text });
    const fin = core.handle(cfg(), cancel
      ? { type: 'cancel', session, turn: tId, cwd }
      : { type: 'finish', session, turn: tId, cwd, answered: true });
    clock += 2000;
    return { sub, fin };
  };

  try {
    // 1. 同名歧义（两条 buffer_turns 含「木雕猫头鹰」）-> 先消歧，模糊确认不删
    turn('我在书架上摆了一只木雕猫头鹰', { session: 's0' });
    turn('我在窗台上摆了一只木雕猫头鹰', { session: 's0' });
    const amb = turn('忘掉木雕猫头鹰那件事', { session: 's1' });
    assert.match(amb.sub.context || '', /不唯一/);
    const ambConfirm = turn('嗯，忘掉吧', { session: 's1' });
    assert.notEqual(ambConfirm.fin.saved, true);
    assert.equal(core.lookup(cfg(), { mode: 'clue', query: '木雕猫头鹰' }).items.length, 2);

    // 2. 唯一目标「琥珀怀表」：取消、插话、换会话、换目录、超时均不删除
    turn('抽屉里藏着一块老式琥珀怀表', { session: 's-seed' });
    assert.equal(core.lookup(cfg(), { mode: 'clue', query: '琥珀怀表' }).items.length, 1);

    // 第一步取消
    turn('忘掉琥珀怀表那件事', { session: 's1', cancel: true });
    assert.notEqual(turn('确认忘掉琥珀怀表', { session: 's1' }).fin.saved, true);
    assert.equal(core.lookup(cfg(), { mode: 'clue', query: '琥珀怀表' }).items.length, 1);

    // 第二步取消
    turn('忘掉琥珀怀表那件事', { session: 's1' });
    assert.notEqual(turn('确认忘掉琥珀怀表', { session: 's1', cancel: true }).fin.saved, true);
    assert.equal(core.lookup(cfg(), { mode: 'clue', query: '琥珀怀表' }).items.length, 1);

    // 插话打断
    turn('忘掉琥珀怀表那件事', { session: 's1' });
    turn('今天天气真不错呀', { session: 's1' });
    assert.notEqual(turn('确认忘掉琥珀怀表', { session: 's1' }).fin.saved, true);
    assert.equal(core.lookup(cfg(), { mode: 'clue', query: '琥珀怀表' }).items.length, 1);

    // 换会话
    turn('忘掉琥珀怀表那件事', { session: 's1' });
    assert.notEqual(turn('确认忘掉琥珀怀表', { session: 's2' }).fin.saved, true);
    assert.equal(core.lookup(cfg(), { mode: 'clue', query: '琥珀怀表' }).items.length, 1);

    // 换目录
    turn('忘掉琥珀怀表那件事', { session: 's1', cwd: cwdA });
    assert.notEqual(turn('确认忘掉琥珀怀表', { session: 's1', cwd: cwdB }).fin.saved, true);
    assert.equal(core.lookup(cfg(), { mode: 'clue', query: '琥珀怀表' }).items.length, 1);

    // 超时 (> 20 min)
    turn('忘掉琥珀怀表那件事', { session: 's1' });
    clock += 20 * 60 * 1000 + 1000;
    assert.notEqual(turn('确认忘掉琥珀怀表', { session: 's1' }).fin.saved, true);
    assert.equal(core.lookup(cfg(), { mode: 'clue', query: '琥珀怀表' }).items.length, 1);

    // 3. 记录变化（权限收紧）-> 旧核对拒绝删除
    turn('忘掉琥珀怀表那件事', { session: 's1' });
    turn('琥珀怀表的事别说出去', { session: 's-other' });
    const afterChange = turn('确认忘掉琥珀怀表', { session: 's1' });
    assert.notEqual(afterChange.fin.saved, true);
    assert.equal(core.lookup(cfg(), { mode: 'clue', query: '琥珀怀表' }).items.length, 1);

    // 4. 确认后绝不按关键词扫掉核对之后新增的同名记录！
    const offerRes = turn('忘掉琥珀怀表那件事', { session: 's1' });
    assert.match(offerRes.sub.context || '', /琥珀怀表/);
    // 另一窗口在核对之后新增了一条也含「琥珀怀表」的新经历
    turn('朋友又送了我一块全新琥珀怀表', { session: 's-new' });
    assert.equal(core.lookup(cfg(), { mode: 'clue', query: '琥珀怀表' }).items.length, 2);

    // 原窗口确认 -> 仅删除核对时绑定的旧那一条，新增那一条完整保留！
    const confirmed = turn('确认忘掉琥珀怀表', { session: 's1' });
    assert.equal(confirmed.fin.saved, true);
    const afterLookup = core.lookup(cfg(), { mode: 'clue', query: '琥珀怀表' });
    assert.equal(afterLookup.items.length, 1);
    assert.match(afterLookup.items[0].用户, /全新琥珀怀表/);

    // 5. 授权代次变化（auth_version 递增）-> 旧核对失效
    turn('忘掉全新琥珀怀表那件事', { session: 's1' });
    store.transaction(cfg(), db => {
      db.prepare('UPDATE buffer_control SET auth_version = auth_version + 1 WHERE id=1').run();
    });
    const afterAuth = turn('确认忘掉全新琥珀怀表', { session: 's1' });
    assert.notEqual(afterAuth.fin.saved, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ============================================================================
// 问题 2：禁分享标记在称呼、暗号、旧印象与共同回忆中逐条保留并汇总到整轮
// ============================================================================

test('问题2：称呼、暗号、旧印象与共同回忆的禁分享标记在自动召回、clue、catalog、timeline、混合分页与 PostToolUse 中均完整保留', () => {
  const env = createHostHarness('codex-tools', {
    initiative: true,
    consolidation: true,
    shortTermBuffer: { enabled: false }
  });
  try {
    // 1. 通过真实对话写入称呼并标记禁分享
    env.runTurn('以后叫我小青柠吧', { session: 's1' });
    env.runTurn('小青柠的事别说出去', { session: 's1' });

    // 2. 写入暗号（禁分享）、共同回忆（一条禁分享、一条可分享）与旧印象（禁分享）
    env.runTurn('我们约好，观星暗号是星河闪烁。', { session: 's1' });
    env.runTurn('观星的事别说出去', { session: 's1' });
    env.runTurn('记住这段回忆：旧槐树洞，我们在老槐树下埋了愿望瓶。', { session: 's1' });
    env.runTurn('旧槐树洞的事别说出去', { session: 's1' });
    env.runTurn('记住这段回忆：海港灯塔，我们在灯塔边看了落日。', { session: 's1' });

    const now = env.getNow();
    const impSlot = 'impression.' + createHash('sha256').update('雨后茶香').digest('hex');
    env.storeMod.transaction(env.config(), db => {
      db.prepare("INSERT INTO memories(scope,slot,data,revision,confirmed,confirmations) VALUES ('chat',?,?,99,?,0)")
        .run(impSlot, JSON.stringify({
          source: 'model',
          cue: '雨后茶香',
          value: '我觉得雨后茶香很安心',
          consolidatedAt: now - DAY,
          noShare: true
        }), now - DAY);
    });

    // A. inspect 确认底层标记
    const rows = env.coreMod.inspect(env.config());
    const bySlot = Object.fromEntries(rows.map(r => [r.slot, r]));
    assert.equal(bySlot['name.user'].noShare, true);
    assert.equal(bySlot['phrase.观星'].noShare, true);
    assert.equal(bySlot['episode.旧槐树洞'].noShare, true);
    assert.equal(bySlot[impSlot].noShare, true);
    assert.notEqual(bySlot['episode.海港灯塔'].noShare, true);

    // B. catalog（零正文目录，逐条带 noShare 且汇总到整轮）
    const catName = env.coreMod.lookup(env.config(), { mode: 'catalog', category: 'name' });
    assert.equal(catName.noShare, true);
    assert.equal(catName.entries.length, 1);
    assert.equal(catName.entries[0].noShare, true);
    assert.doesNotMatch(JSON.stringify(catName.entries), /小青柠/);

    // C. clue 模式：称呼、暗号、旧印象、禁分享回忆与可分享回忆
    const clueName = env.coreMod.lookup(env.config(), { mode: 'clue', category: 'name', query: '称呼' });
    assert.equal(clueName.items.length, 1);
    assert.equal(clueName.items[0].value, '小青柠');
    assert.ok(clueName.items[0].边界, '称呼 clue 必须保留逐条边界');
    assert.equal(clueName.noShare, true, '称呼 clue 整轮 noShare 必须为真');

    const cluePhrase = env.coreMod.lookup(env.config(), { mode: 'clue', category: 'phrase', query: '暗号' });
    assert.equal(cluePhrase.items.length, 1);
    assert.ok(cluePhrase.items[0].边界, '暗号 clue 必须保留逐条边界');
    assert.equal(cluePhrase.noShare, true);

    const clueImp = env.coreMod.lookup(env.config(), { mode: 'clue', category: 'impression', query: '雨后茶香' });
    assert.equal(clueImp.items.length, 1);
    assert.ok(clueImp.items[0].边界, '旧印象 clue 必须保留逐条边界');
    assert.equal(clueImp.noShare, true);

    const clueOpen = env.coreMod.lookup(env.config(), { mode: 'clue', category: 'episode', query: '海港灯塔' });
    assert.equal(clueOpen.items.length, 1);
    assert.equal(clueOpen.items[0].边界, undefined, '未设禁分享的条目不误标');
    assert.equal(clueOpen.noShare, false);

    // D. timeline 模式：单分类称呼 + 混合多分类分页
    const tlName = env.coreMod.lookup(env.config(), { mode: 'timeline', category: 'name' });
    assert.equal(tlName.items.length, 1);
    assert.equal(tlName.items[0].value, '小青柠');
    assert.ok(tlName.items[0].边界, '称呼 timeline 必须保留逐条边界');
    assert.equal(tlName.noShare, true);

    const page1 = env.coreMod.lookup(env.config(), {
      mode: 'timeline',
      categories: ['name', 'phrase', 'impression', 'episode'],
      limit: 2,
      offset: 0
    });
    const page2 = env.coreMod.lookup(env.config(), {
      mode: 'timeline',
      categories: ['name', 'phrase', 'impression', 'episode'],
      limit: 3,
      offset: 2
    });
    const allTl = [...page1.items, ...page2.items];
    assert.equal(allTl.length, 5);
    assert.equal(page1.noShare, page1.items.some(i => Boolean(i.边界)));
    assert.equal(page2.noShare, page2.items.some(i => Boolean(i.边界)));
    for (const item of allTl) {
      if (item.title === '海港灯塔') assert.equal(item.边界, undefined);
      else assert.ok(item.边界, `混合分页中 ${item.topic} 应保留禁分享边界`);
    }

    // E. 自动召回 + 模拟 PostToolUse 返回的上下文都必须包含禁分享边界
    const autoAsk = env.runTurn('以后怎么称呼我呀？', {
      session: 's2',
      recalls: [
        { mode: 'clue', category: 'name', query: '称呼' },
        { mode: 'timeline', category: 'name' }
      ]
    });
    assert.match(autoAsk.context, /小青柠/);
    assert.match(autoAsk.context, /用户要求禁止跨身份分享/);
    assert.match(autoAsk.toolResults[0], /小青柠/);
    assert.match(autoAsk.toolResults[0], /用户要求禁止跨身份分享/);
    assert.match(autoAsk.toolResults[1], /小青柠/);
    assert.match(autoAsk.toolResults[1], /用户要求禁止跨身份分享/);
  } finally {
    env.cleanup();
  }
});

// ============================================================================
// 问题 3：关闭缓冲后主动检索不再取回旧内容，区分 injectRecent 与本机管理能力
// ============================================================================

test('问题3：停用或省略 shortTermBuffer 后不读写近期经历；仅关 injectRecent 允许按需查；暂停/撤权/过期/长期记忆互不干扰', () => {
  for (const host of ['codex-tools', 'codex-lite', 'agy']) {
    const env = createHostHarness(host);
    try {
      // 写入一条 72h 近期经历 + 一条长期共同回忆
      env.runTurn('昨晚我在阳台上拼完了那艘木头小帆船，还差一面帆没粘上', { session: 'win-a' });
      env.runTurn('记住这段回忆：海港灯塔，我们在灯塔边看了落日。', { session: 'win-a' });

      assert.equal(env.coreMod.lookup(env.config(), { mode: 'clue', query: '小帆船' }).items.length, 1);

      // 1. 显式关闭 shortTermBuffer.enabled 与完全省略 shortTermBuffer
      for (const disabledBuf of [{ enabled: false }, undefined]) {
        const disabledCfg = { ...env.config(), shortTermBuffer: disabledBuf };
        assert.equal(env.coreMod.lookup(disabledCfg, { mode: 'clue', query: '小帆船' }).items.length, 0,
          `${host}: 停用缓冲后核心 lookup 不得命中近期经历`);
        // 长期回忆完全不受影响
        assert.equal(env.coreMod.lookup(disabledCfg, { mode: 'clue', query: '海港灯塔' }).items.length, 1);

        // 宿主新窗问候与 PostToolUse recall 均不得返回旧近期原文
        const winOff = env.runTurn('星语', {
          session: `win-off-${disabledBuf ? 'false' : 'omit'}`,
          config: { shortTermBuffer: disabledBuf },
          recalls: host === 'codex-tools' ? [{ mode: 'clue', query: '小帆船' }] : []
        });
        assert.doesNotMatch(winOff.context, /小帆船/);
        if (host === 'codex-tools') {
          assert.doesNotMatch(winOff.toolResults[0], /小帆船/);
        }
      }

      // 停用缓冲不能靠清库实现：本机管理仍可查看完整旧记录
      const inspected = management.inspectBuffer(env.config());
      assert.equal(inspected.stats.completedTurns, 1);

      // 2. 启用缓冲但单独关闭 injectRecent：不自动注入，但允许按需主动查找
      const noInjectCfg = { ...env.config(), shortTermBuffer: { enabled: true, ttlHours: 72, injectRecent: false } };
      const winNoInject = env.runTurn('星语', {
        session: 'win-no-inject',
        config: { shortTermBuffer: { enabled: true, ttlHours: 72, injectRecent: false } },
        recalls: host === 'codex-tools' ? [{ mode: 'clue', query: '小帆船' }] : []
      });
      assert.doesNotMatch(winNoInject.context, /小帆船/, `${host}: 关闭 injectRecent 后问候不得自动注入`);
      assert.equal(env.coreMod.lookup(noInjectCfg, { mode: 'clue', query: '小帆船' }).items.length, 1,
        `${host}: 启用缓冲但关闭 injectRecent 时允许按需主动查找`);
      if (host === 'codex-tools') {
        assert.match(winNoInject.toolResults[0], /小帆船/);
      }

      // 3. 重新开启、暂停、恢复、过期与撤权互不干扰长期回忆
      management.pauseBuffer(env.config());
      assert.equal(env.coreMod.lookup(env.config(), { mode: 'clue', query: '小帆船' }).items.length, 0);
      assert.equal(env.coreMod.lookup(env.config(), { mode: 'clue', query: '海港灯塔' }).items.length, 1);

      management.resumeBuffer(env.config());
      assert.equal(env.coreMod.lookup(env.config(), { mode: 'clue', query: '小帆船' }).items.length, 1);

      // 超过 72h 自然过期，长期回忆仍可读
      env.advance(72 * HOUR + 60 * 1000);
      assert.equal(env.coreMod.lookup(env.config(), { mode: 'clue', query: '小帆船' }).items.length, 0);
      assert.equal(env.coreMod.lookup(env.config(), { mode: 'clue', query: '海港灯塔' }).items.length, 1);

      // 撤权后不再写入或召回，长期回忆仍可读
      management.revokeBuffer(env.config());
      env.runTurn('重新写一条新经历：今晚去看了流星雨', { session: 'win-revoked' });
      assert.equal(env.coreMod.lookup(env.config(), { mode: 'clue', query: '流星雨' }).items.length, 0);
      assert.equal(env.coreMod.lookup(env.config(), { mode: 'clue', query: '海港灯塔' }).items.length, 1);
    } finally {
      env.cleanup();
    }
  }
});

// ============================================================================
// 问题 4：旧目录残留模块对照 + 完整新包干净替换升级与回退演练
// ============================================================================

test('问题4：旧包升级演练（残留 dialogue.cjs 风险对照、完整新包干净替换、清单/路径/工具/旧配置兼容与回退）', () => {
  const root = makeTempDir('lm-upgrade-drill-');
  try {
    const legacyFiles = [
      'src/dialogue.cjs', 'src/postbox.cjs', 'src/scenes.cjs',
      'src/traits.cjs', 'src/journal.cjs', 'src/evolution.cjs',
      'src/interpretation.cjs', 'src/context-budget.cjs'
    ];

    // --- A. 对照验证：旧目录残留 src/dialogue.cjs 时，旧 postbox 配置确实会触发短笺邀请 ---
    const pollutedStage = path.join(root, 'polluted');
    stage(pollutedStage, true);
    const pollutedPlugin = path.join(pollutedStage, 'plugins', 'lingmemory');
    fs.copyFileSync(path.join(REPO_ROOT, 'src/dialogue.cjs'), path.join(pollutedPlugin, 'src/dialogue.cjs'));
    const pollutedData = path.join(root, 'polluted-data');
    const pollutedPostbox = path.join(root, 'polluted-postbox');
    fs.mkdirSync(pollutedData, { recursive: true });
    fs.mkdirSync(pollutedPostbox, { recursive: true });
    const pollutedCore = require(path.join(pollutedPlugin, 'src/index.cjs'));
    const pollutedRes = pollutedCore.handle({
      directory: pollutedData,
      identity: 'drill_user',
      tools: true,
      postbox: { enabled: true, dialogue: true, identity: 'drill_user', directory: pollutedPostbox, self: '清岚', peer: '星语' },
      now: () => Date.UTC(2026, 11, 15, 8, 0, 0)
    }, {
      type: 'submit',
      session: 'polluted-s1',
      turn: 't1',
      cwd: root,
      text: '早安'
    });
    assert.ok(pollutedRes.dialogue, '对照：残留 src/dialogue.cjs 时旧配置确实会触发短笺邀请');
    assert.equal(fs.existsSync(path.join(pollutedPostbox, 'dialogue.sqlite')), true);

    // --- B. Codex 工具版 + 轻量版：完整新包干净替换升级演练 ---
    for (const isTools of [true, false]) {
      const label = isTools ? 'codex-tools' : 'codex-lite';
      const installRoot = path.join(root, `install-${label}`);
      const pluginDir = path.join(installRoot, 'plugins', 'lingmemory');
      const dataDir = path.join(root, `data-${label}`);
      const postboxDir = path.join(root, `postbox-${label}`);
      const backupDir = path.join(root, `backup-${label}`);
      fs.mkdirSync(dataDir, { recursive: true });
      fs.mkdirSync(postboxDir, { recursive: true });
      fs.mkdirSync(backupDir, { recursive: true });

      // 1. 构造含旧残留文件的旧安装目录 + 独立数据目录（含旧 postbox 配置和既有记忆）
      stage(installRoot, isTools);
      fs.copyFileSync(path.join(REPO_ROOT, 'src/dialogue.cjs'), path.join(pluginDir, 'src/dialogue.cjs'));
      fs.writeFileSync(path.join(pluginDir, 'src/scenes.cjs'), '// legacy stub\n');
      const oldSettings = {
        enabled: true,
        identity: 'drill_user',
        tools: isTools,
        initiative: false,
        shortTermBuffer: { enabled: true, ttlHours: 72, injectRecent: true },
        postbox: { enabled: true, dialogue: true, identity: 'drill_user', directory: postboxDir, self: '清岚', peer: '星语' }
      };
      fs.writeFileSync(path.join(dataDir, 'settings.json'), JSON.stringify(oldSettings, null, 2));
      const seedNow = Date.now() - 10000;
      const seedRes = core.handle({ directory: dataDir, identity: 'drill_user', now: () => seedNow }, {
        type: 'submit', session: 'seed', turn: 'seed-1', cwd: root,
        text: '记住这段回忆：灯塔旧约，我们升级前已经保存好的记忆。'
      });
      assert.ok(seedRes);
      core.handle({ directory: dataDir, identity: 'drill_user', now: () => seedNow + 1000 }, {
        type: 'finish', session: 'seed', turn: 'seed-1', cwd: root, answered: true
      });

      // 2. 切换前备份：程序目录 + settings.json + SQLite 一致快照（VACUUM INTO）
      const dbFile = store.databasePath({ directory: dataDir, identity: 'drill_user' });
      const dbBackup = path.join(backupDir, 'memory.backup.sqlite');
      const srcDb = new DatabaseSync(dbFile, { readOnly: true });
      try {
        srcDb.exec(`VACUUM INTO '${dbBackup.replaceAll("'", "''")}'`);
      } finally {
        srcDb.close();
      }
      fs.copyFileSync(path.join(dataDir, 'settings.json'), path.join(backupDir, 'settings.json'));

      // 3. 临时 staging 生成完整新包 -> 移走旧程序目录至备份 -> 干净替换为新程序目录（绝不覆盖复制）
      const staging = path.join(root, `stage-${label}`);
      stage(staging, isTools);
      const oldProgramBackup = path.join(backupDir, 'old-install');
      fs.renameSync(installRoot, oldProgramBackup);
      fs.renameSync(staging, installRoot);

      // 4. 核对最终文件清单、加载路径、工具列表、旧配置兼容（无短笺邀请、无信箱写入）与旧数据完好
      const cjsList = listCjsFiles(path.join(pluginDir, 'src'), pluginDir);
      assert.equal(cjsList.length, isTools ? 15 : 14);
      for (const forbidden of legacyFiles) {
        assert.equal(cjsList.includes(forbidden), false, `${label}: 不得残留 ${forbidden}`);
      }
      assert.equal(require.resolve(path.join(pluginDir, 'src/index.cjs')), path.join(pluginDir, 'src/index.cjs'));

      if (isTools) {
        const tools = callMcpToolsList(path.join(pluginDir, 'src/adapters/tools.cjs'), []);
        assert.deepEqual([...tools].sort(), ['propose', 'recall']);
      }

      const upgradedAdapter = require(path.join(pluginDir, 'src/adapters/codex.cjs'));
      const morning = upgradedAdapter.run(dataDir, 'UserPromptSubmit', JSON.stringify({
        hook_event_name: 'UserPromptSubmit',
        session_id: 'after-upgrade-1',
        turn_id: 'tu-1',
        cwd: root,
        prompt: '早安'
      }));
      const ctx = morning?.hookSpecificOutput?.additionalContext || '';
      assert.doesNotMatch(ctx, /短笺|letter|来信/);
      assert.deepEqual(fs.readdirSync(postboxDir), [], `${label}: 临时信箱必须保持为空`);

      const upgradedCore = require(path.join(pluginDir, 'src/index.cjs'));
      assert.equal(upgradedCore.lookup({ directory: dataDir, identity: 'drill_user' }, { mode: 'clue', query: '灯塔旧约' }).items.length, 1);

      // 5. 回退演练：写入切换后新记录 -> 回退程序目录与配置，保留切换后新记录，同时校验备份库可读
      const postNow = Date.now() + 1000;
      upgradedCore.handle({ directory: dataDir, identity: 'drill_user', now: () => postNow }, {
        type: 'submit', session: 'post-up', turn: 'pu-1', cwd: root,
        text: '记住这段回忆：灯塔新约，我们在海边又看到了晚霞。'
      });
      upgradedCore.handle({ directory: dataDir, identity: 'drill_user', now: () => postNow + 1000 }, {
        type: 'finish', session: 'post-up', turn: 'pu-1', cwd: root, answered: true
      });
      const failedInstall = path.join(backupDir, 'failed-install');
      fs.renameSync(installRoot, failedInstall);
      fs.renameSync(oldProgramBackup, installRoot);
      assert.equal(fs.existsSync(path.join(pluginDir, 'src/dialogue.cjs')), true, '回退后旧程序目录完整恢复');
      // 切换后新记录未被盲目覆盖
      assert.equal(core.lookup({ directory: dataDir, identity: 'drill_user' }, { mode: 'clue', query: '灯塔新约' }).items.length, 1);
      // 备份库可独立打开且包含升级前快照
      const checkBackupDb = new DatabaseSync(dbBackup, { readOnly: true });
      try {
        const count = checkBackupDb.prepare("SELECT count(*) n FROM memories WHERE slot='episode.灯塔旧约'").get().n;
        assert.equal(count, 1);
      } finally {
        checkBackupDb.close();
      }
    }

    // --- C. Antigravity 个人记忆包：干净替换 + 绝对路径指向最终安装目录 + 旧配置兼容 ---
    const agyParent = path.join(root, 'agy-plugins');
    const agyFinal = path.join(agyParent, 'lingmemory');
    const agyData = path.join(root, 'agy-data');
    const agyPostbox = path.join(root, 'agy-postbox');
    const agyBackup = path.join(root, 'agy-backup');
    fs.mkdirSync(agyParent, { recursive: true });
    fs.mkdirSync(agyData, { recursive: true });
    fs.mkdirSync(agyPostbox, { recursive: true });
    fs.mkdirSync(agyBackup, { recursive: true });

    // 旧目录含残留 src/dialogue.cjs 与 settings.json（含旧 postbox 配置）
    stageAgyMemory(agyParent, agyParent);
    fs.copyFileSync(path.join(REPO_ROOT, 'src/dialogue.cjs'), path.join(agyFinal, 'src/dialogue.cjs'));
    const agySettings = {
      enabled: true,
      directory: agyData,
      identity: 'drill_agy',
      tools: true,
      initiative: false,
      shortTermBuffer: { enabled: true, ttlHours: 72, injectRecent: true },
      postbox: { enabled: true, dialogue: true, identity: 'drill_agy', directory: agyPostbox, self: '清岚', peer: '星语' }
    };
    fs.writeFileSync(path.join(agyFinal, 'settings.json'), JSON.stringify(agySettings, null, 2));

    // staging 目录打包时将 destination 设为最终安装父目录 agyParent
    const agyStage = path.join(root, 'agy-stage');
    fs.mkdirSync(agyStage, { recursive: true });
    stageAgyMemory(agyStage, agyParent);

    // 干净替换：移走旧目录 -> 移入新目录 -> 还原单独保留的 settings.json
    fs.renameSync(agyFinal, path.join(agyBackup, 'old-lingmemory'));
    fs.renameSync(path.join(agyStage, 'lingmemory'), agyFinal);
    fs.copyFileSync(path.join(agyBackup, 'old-lingmemory', 'settings.json'), path.join(agyFinal, 'settings.json'));

    const agyCjs = listCjsFiles(path.join(agyFinal, 'src'), agyFinal);
    assert.equal(agyCjs.length, 15);
    for (const forbidden of legacyFiles) {
      assert.equal(agyCjs.includes(forbidden), false, `agy: 不得残留 ${forbidden}`);
    }

    // 校验 Antigravity hooks.json 与 mcp_config.json 中的绝对路径全部指向最终安装位置（而非 staging）
    const hooksJson = JSON.parse(fs.readFileSync(path.join(agyFinal, 'hooks.json'), 'utf8'));
    const mcpJson = JSON.parse(fs.readFileSync(path.join(agyFinal, 'mcp_config.json'), 'utf8'));
    const finalForward = agyFinal.replaceAll('\\', '/');
    const stageForward = agyStage.replaceAll('\\', '/');
    assert.ok(hooksJson.lingmemory.PreInvocation[0].command.includes(finalForward + '/src/adapters/agy.cjs'));
    assert.ok(!hooksJson.lingmemory.PreInvocation[0].command.includes(stageForward));
    assert.equal(mcpJson.mcpServers.lingmemory.args[0], finalForward + '/src/adapters/tools.cjs');

    const agyTools = callMcpToolsList(path.join(agyFinal, 'src/adapters/tools.cjs'), ['--personal']);
    assert.deepEqual(agyTools, ['recall']);

    // 通过真实子进程执行打包后的 agy.cjs（读取最终目录的旧 settings.json），确认无短笺邀请、无信箱写入
    const agyOut = execFileSync(process.execPath, [path.join(agyFinal, 'src/adapters/agy.cjs'), 'PreInvocation'], {
      input: JSON.stringify({
        hookEventName: 'PreInvocation',
        conversationId: 'agy-up-1',
        rootConversationId: 'agy-up-1',
        cwd: root,
        lastUserInput: '早安',
        invocationNum: 0,
        initialNumSteps: 1
      }),
      encoding: 'utf8',
      timeout: 10000
    });
    assert.doesNotMatch(agyOut, /短笺|letter|来信/);
    assert.deepEqual(fs.readdirSync(agyPostbox), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ============================================================================
// 第二轮复审回归：核对范围防误删、确认内容与目录、权限与无原文凭据、新窗近期禁分享
// ============================================================================

test('第二轮-问题1：核对范围严防连带误删（核对后新增同名、核对前多源消歧、停用缓冲、本机 forget 与称呼隔离）', () => {
  for (const host of ['codex-tools', 'codex-lite', 'agy']) {
    const env = createHostHarness(host);
    try {
      // 1. 核对一条长期共同回忆「海港灯塔」，核对后另一窗 B 写入同名拼图与薄荷盆栽 -> A 确认仅删共同回忆，拼图与薄荷盆栽完好保留
      env.runTurn('记住这段回忆：海港灯塔，我们在灯塔边看了落日。', { session: 'win-a' });
      const check1 = env.runTurn('忘掉海港灯塔那件事', { session: 'win-a' });
      assert.match(check1.context, /海港灯塔/);
      assert.match(check1.context, /尚未删除/);

      env.runTurn('我今天新买的拼图叫海港灯塔，里面有海鸥', { session: 'win-b' });
      env.runTurn('阳台上的薄荷盆栽长出了新芽', { session: 'win-b' });

      env.runTurn('确认忘掉海港灯塔', { session: 'win-a' });
      assert.equal(env.coreMod.inspect(env.config()).length, 0, `${host}: 长期回忆应已删除`);

      // 重开库确认拼图和薄荷盆栽都在
      const dbPath = env.storeMod.databasePath(env.config());
      const reopen1 = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const turns = reopen1.prepare("SELECT content FROM buffer_turns WHERE status='completed'").all();
        assert.equal(turns.some(r => r.content.includes('拼图叫海港灯塔')), true, `${host}: 核对后新增的同名拼图必须保留`);
        assert.equal(turns.some(r => r.content.includes('薄荷盆栽')), true, `${host}: 薄荷盆栽必须保留`);
      } finally {
        reopen1.close();
      }
      const winC = env.runTurn('星语', { session: 'win-c' });
      assert.match(winC.context, /拼图叫海港灯塔/, `${host}: 新窗仍可召回保留的同名拼图`);

      // 2. 核对前同时存在长期回忆 + 近期拼图 + 无来源关联旧事件（「午后集市」摘要提海港灯塔）-> 必须消歧，不得只展示一条或连删三条
      env.runTurn('记住这段回忆：海港灯塔，我们在灯塔边看了落日。', { session: 'win-a2' });
      const now = env.getNow();
      env.storeMod.transaction(env.config(), db => {
        buffer.ensureReviewedEvents(db);
        db.prepare(`INSERT INTO reviewed_events(
          event_key, category, subcategory, title, summary, source_type,
          session_digest, turn_digests, segment_id, evidence_turn_ids,
          occurred_from, occurred_to, written_at, revision, permissions,
          auth_version, links, provider, model, status, expires_at
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,1,?,?,NULL,'local','local','active',NULL)`)
          .run('ev-market-lighthouse', 'episode', 'story', '午后集市', '在午后集市买了一张海港灯塔明信片', 'user_stated',
            'sess-old', '["td-m"]', null, '[]', now - HOUR, now - HOUR, now - HOUR,
            JSON.stringify({ localSave: true, proactiveMention: true, activeRecall: true, crossIdentityShare: true }), 1);
      });

      const amb = env.runTurn('忘掉海港灯塔那件事', { session: 'win-a2' });
      assert.match(amb.context, /不唯一/, `${host}: 三条独立同名记录必须先消歧`);
      env.runTurn('确认忘掉海港灯塔', { session: 'win-a2' });
      assert.equal(env.coreMod.inspect(env.config()).length, 1, `${host}: 消歧阶段不得删长期回忆`);
      assert.equal(env.coreMod.lookup(env.config(), { mode: 'clue', query: '海港灯塔' }).items.length, 3, `${host}: 三条记录全部保留`);

      // 3. 停用宿主缓冲后遗忘长期回忆「海港灯塔」-> 绝不连带删旧缓冲里的拼图
      // 先清掉旧事件，让停用缓冲时只剩长期回忆「海港灯塔」唯一命中
      env.storeMod.transaction(env.config(), db => {
        db.prepare("DELETE FROM reviewed_events WHERE event_key='ev-market-lighthouse'").run();
      });
      const offCfg = { shortTermBuffer: undefined };
      const offCheck = env.runTurn('忘掉海港灯塔那件事', { session: 'win-off', config: offCfg });
      assert.match(offCheck.context, /海港灯塔/);
      env.runTurn('确认忘掉海港灯塔', { session: 'win-off', config: offCfg });
      assert.equal(env.coreMod.inspect(env.config()).length, 0);
      assert.equal(management.inspectBuffer(env.config()).turns.some(t => t.content.includes('拼图叫海港灯塔')), true,
        `${host}: 停用缓冲后遗忘长期回忆不得连带删缓冲拼图`);

      // 4. 本机 forget(config, { slot, revision }) 删除长期回忆也不得连带删缓冲拼图
      env.runTurn('记住这段回忆：海港灯塔，我们在灯塔边看了落日。', { session: 'win-f' });
      const ep = env.coreMod.inspect(env.config()).find(r => r.slot === 'episode.海港灯塔');
      assert.ok(ep);
      assert.equal(env.coreMod.forget(env.config(), { slot: ep.slot, revision: ep.revision }), true);
      assert.equal(management.inspectBuffer(env.config()).turns.some(t => t.content.includes('拼图叫海港灯塔')), true,
        `${host}: 本机 forget 不得连带删缓冲拼图`);

      // 5. Codex 下删除称呼「小青柠」绝不连带删「小青柠汽水」近期经历
      if (host !== 'agy') {
        env.runTurn('以后叫我小青柠吧', { session: 'win-name' });
        env.runTurn('今天买了一瓶冰镇小青柠汽水', { session: 'win-drink' });
        const ambName = env.runTurn('忘掉小青柠那件事', { session: 'win-name' });
        assert.match(ambName.context, /不唯一/, `${host}: 称呼与同名饮品记录必须消歧`);
        env.runTurn('确认忘掉小青柠', { session: 'win-name' });
        assert.equal(management.inspectBuffer(env.config()).turns.some(t => t.content.includes('小青柠汽水')), true);
      }
    } finally {
      env.cleanup();
    }
  }
});

test('第二轮-问题2：拒绝无关子串、具名解析失败确认，以及同一 Git 仓库内换子目录后的确认', () => {
  for (const host of ['codex-tools', 'codex-lite', 'agy']) {
    const env = createHostHarness(host);
    try {
      // 在临时目录建立一个带 .git 的模拟仓库与两个子目录 a、b
      const repoRoot = path.join(env.root, 'mock-repo');
      const subA = path.join(repoRoot, 'a');
      const subB = path.join(repoRoot, 'b');
      fs.mkdirSync(path.join(repoRoot, '.git'), { recursive: true });
      fs.mkdirSync(subA, { recursive: true });
      fs.mkdirSync(subB, { recursive: true });

      env.runTurn('昨晚我在阳台上拼完了那艘木头小帆船，还差一面帆没粘上', { session: 's-seed', cwd: subA });
      assert.equal(env.coreMod.lookup(env.config(), { mode: 'clue', query: '小帆船' }).items.length, 1);

      // 1. 分别测试改口/无关子串/具名解析失败：「确认忘掉阳台」「确认忘掉小帆船模型」「确认忘掉Blue」均不得删除
      for (const badConfirm of ['确认忘掉阳台', '确认忘掉小帆船模型', '确认忘掉Blue']) {
        const ask = env.runTurn('忘掉小帆船那件事', { session: 's-bad', cwd: subA });
        assert.match(ask.context, /小帆船/);
        env.runTurn(badConfirm, { session: 's-bad', cwd: subA });
        assert.equal(env.coreMod.lookup(env.config(), { mode: 'clue', query: '小帆船' }).items.length, 1,
          `${host}: 「${badConfirm}」不得删除小帆船`);
      }

      // 2. 同一 Git 根下 a 子目录核对，b 子目录确认原词 -> 换目录即失效，不得删除
      const askA = env.runTurn('忘掉小帆船那件事', { session: 's-dir', cwd: subA });
      assert.match(askA.context, /小帆船/);
      env.runTurn('确认忘掉小帆船', { session: 's-dir', cwd: subB });
      assert.equal(env.coreMod.lookup(env.config(), { mode: 'clue', query: '小帆船' }).items.length, 1,
        `${host}: 同仓库换子目录后确认必须失效`);

      // 3. 原目录同词确认 -> 正常删除
      const askOk = env.runTurn('忘掉小帆船那件事', { session: 's-ok', cwd: subA });
      assert.match(askOk.context, /小帆船/);
      env.runTurn('确认忘掉小帆船', { session: 's-ok', cwd: subA });
      assert.equal(env.coreMod.lookup(env.config(), { mode: 'clue', query: '小帆船' }).items.length, 0,
        `${host}: 原目录原词确认应正常删除`);
    } finally {
      env.cleanup();
    }
  }
});

test('第二轮-问题3：暂停/无权限时绝不带出原文或执行删除，且凭据无原文、删/清/撤权/过期后清理他窗 offers 与 turns', () => {
  const root = makeTempDir('lm-s4r2-perm-');
  const dataDir = path.join(root, 'data');
  const cwd = path.join(root, 'work');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  let clock = Date.UTC(2026, 11, 15, 5, 0, 0);
  let seq = 0;

  const cfg = () => ({
    directory: dataDir,
    identity: 'perm_test',
    tools: true,
    shortTermBuffer: { enabled: true, ttlHours: 72, injectRecent: true },
    now: () => clock
  });

  const turn = (text, { session = 's1', finish = true } = {}) => {
    seq += 1;
    const tId = `t-${seq}`;
    const sub = core.handle(cfg(), { type: 'submit', session, turn: tId, cwd, text });
    const fin = finish ? core.handle(cfg(), { type: 'finish', session, turn: tId, cwd, answered: true }) : null;
    clock += 2000;
    return { sub, fin, tId };
  };

  try {
    // 1. 写入小帆船 -> 暂停后核对不得带出「阳台」原文
    turn('昨晚我在阳台上拼完了那艘木头小帆船，还差一面帆没粘上', { session: 's-seed' });
    management.pauseBuffer(cfg());
    const pausedAsk = turn('忘掉小帆船那件事', { session: 's-p1' });
    assert.doesNotMatch(pausedAsk.sub.context || '', /阳台|小帆船/);

    // 恢复 -> 核对后暂停 -> 再确认不得删除
    management.resumeBuffer(cfg());
    const askBeforePause = turn('忘掉小帆船那件事', { session: 's-p2' });
    assert.match(askBeforePause.sub.context || '', /小帆船/);
    management.pauseBuffer(cfg());
    const confirmAfterPause = turn('确认忘掉小帆船', { session: 's-p2' });
    assert.notEqual(confirmAfterPause.fin.saved, true);

    // 恢复 -> 核对 -> 提交确认（尚未 Stop）-> Stop 前暂停 -> 再正常 Stop 不得删除
    management.resumeBuffer(cfg());
    turn('忘掉小帆船那件事', { session: 's-p3' });
    const halfConfirm = turn('确认忘掉小帆船', { session: 's-p3', finish: false });
    management.pauseBuffer(cfg());
    const stopAfterPause = core.handle(cfg(), { type: 'finish', session: 's-p3', turn: halfConfirm.tId, cwd, answered: true });
    assert.notEqual(stopAfterPause.saved, true);
    management.resumeBuffer(cfg());
    assert.equal(core.lookup(cfg(), { mode: 'clue', query: '小帆船' }).items.length, 1);

    // 2. activeRecall: false 的近期记录与旧整理事件：检索与核对均不可见
    store.transaction(cfg(), db => {
      db.prepare("UPDATE buffer_turns SET permissions = json_set(permissions, '$.activeRecall', json('false'))").run();
      buffer.ensureReviewedEvents(db);
      db.prepare(`INSERT INTO reviewed_events(
        event_key, category, subcategory, title, summary, source_type,
        session_digest, turn_digests, segment_id, evidence_turn_ids,
        occurred_from, occurred_to, written_at, revision, permissions,
        auth_version, links, provider, model, status, expires_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,1,?,?,NULL,'local','local','active',NULL)`)
        .run('ev-hidden', 'episode', 'story', '隐秘木匣', '一只不允许主动召回的隐秘木匣', 'user_stated',
          'sess-h', '["td-h"]', null, '[]', clock - HOUR, clock - HOUR, clock - HOUR,
          JSON.stringify({ localSave: true, proactiveMention: false, activeRecall: false, crossIdentityShare: false }), 1);
    });
    assert.equal(core.lookup(cfg(), { mode: 'clue', query: '小帆船' }).items.length, 0);
    assert.doesNotMatch(turn('忘掉小帆船那件事', { session: 's-h1' }).sub.context || '', /阳台|小帆船/);
    assert.equal(core.lookup(cfg(), { mode: 'clue', query: '隐秘木匣' }).items.length, 0);
    assert.doesNotMatch(turn('忘掉隐秘木匣那件事', { session: 's-h2' }).sub.context || '', /隐秘木匣/);

    // 恢复小帆船 activeRecall: true，验证 B、C 两窗同时核对后：凭据无原文 + 删除后 C 的 offers 立即失效清空
    store.transaction(cfg(), db => {
      db.prepare("UPDATE buffer_turns SET permissions = json_set(permissions, '$.activeRecall', json('true'))").run();
    });
    turn('忘掉小帆船那件事', { session: 'win-b' });
    turn('忘掉小帆船那件事', { session: 'win-c' });

    const dbPath = store.databasePath(cfg());
    const checkOffers = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const offers = checkOffers.prepare('SELECT fingerprint FROM offers').all();
      assert.equal(offers.length, 2);
      for (const o of offers) {
        assert.doesNotMatch(o.fingerprint, /阳台|小帆船/, 'offers.fingerprint 不得持久化展示原文');
      }
    } finally {
      checkOffers.close();
    }

    // B 确认删除 -> 重开库核实 C 的 offers 已被清空
    const bConfirm = turn('确认忘掉小帆船', { session: 'win-b' });
    assert.equal(bConfirm.fin.saved, true);
    const afterB = new DatabaseSync(dbPath, { readOnly: true });
    try {
      assert.equal(afterB.prepare("SELECT count(*) n FROM offers WHERE target GLOB 'forget:buffer.*'").get().n, 0,
        '删除后其他窗口的 offers 必须立即清理');
    } finally {
      afterB.close();
    }

    // 3. 写入新记录 -> 挂起核对 -> revokeBuffer 后 offers 与 turns 立即清空且无原文残留
    turn('今晚在露台听见远处的轮渡汽笛声', { session: 's-ferry' });
    turn('忘掉轮渡汽笛那件事', { session: 'win-d' });
    management.revokeBuffer(cfg());
    const afterRevoke = new DatabaseSync(dbPath, { readOnly: true });
    try {
      assert.equal(afterRevoke.prepare("SELECT count(*) n FROM offers WHERE target GLOB 'forget:buffer.*'").get().n, 0);
      assert.equal(afterRevoke.prepare("SELECT count(*) n FROM turns WHERE target GLOB 'forget:buffer.*'").get().n, 0);
    } finally {
      afterRevoke.close();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('第二轮-问题4：新窗口近期背景逐条标注禁分享边界，不污染他段权限，预算裁剪后与整轮标记一致', () => {
  const root = makeTempDir('lm-s4r2-recent-noshare-');
  const dataDir = path.join(root, 'data');
  const cwd = path.join(root, 'work');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  let clock = Date.UTC(2026, 11, 15, 6, 0, 0);
  let seq = 0;

  const cfg = (extra = {}) => ({
    directory: dataDir,
    identity: 'recent_ns',
    tools: true,
    shortTermBuffer: { enabled: true, ttlHours: 72, injectRecent: true },
    now: () => clock,
    ...extra
  });

  const turn = (text, session) => {
    seq += 1;
    const tId = `t-${seq}`;
    const sub = core.handle(cfg(), { type: 'submit', session, turn: tId, cwd, text });
    core.handle(cfg(), { type: 'finish', session, turn: tId, cwd, answered: true });
    clock += 5000;
    return sub;
  };

  try {
    // A 聊小帆船并标记禁分享；B 另聊薄荷盆栽（可分享）
    turn('昨晚我在阳台上拼完了那艘木头小帆船，还差一面帆没粘上', 'win-a');
    turn('小帆船的事别说出去', 'win-a');
    turn('阳台上的薄荷盆栽今天长出了两片新芽', 'win-b');

    // C 首次问候：两段都出现，小帆船条目带逐条边界，薄荷盆栽不带边界，整轮 noShare 为真
    const cGreet = turn('星语', 'win-c');
    assert.equal(cGreet.noShare, true);
    assert.ok(cGreet.recentContext);
    const jsonLine = cGreet.recentContext.split('\n').slice(1).join('\n');
    const items = JSON.parse(jsonLine);
    assert.equal(items.length, 2);
    const boat = items.find(i => i.用户.includes('小帆船'));
    const mint = items.find(i => i.用户.includes('薄荷盆栽'));
    assert.equal(boat.边界, '用户要求禁止跨身份分享');
    assert.equal(mint.边界, undefined, '其他独立分段不得被误标禁分享');

    // 预算裁剪测试：较小 maxTokens 裁掉较早的受限小帆船，仅剩薄荷盆栽 -> 剩余无边界且整轮 noShare 为假
    const tight = store.transaction(cfg(), (db, now) =>
      buffer.getRecentContext(db, cfg(), { session: 'win-tight', now, maxTokens: 115 })
    );
    assert.ok(tight);
    assert.equal(tight.turnCount, 1);
    assert.equal(tight.noShare, false, '受限条目被预算裁掉后，整轮 noShare 应为假');
    const tightItems = JSON.parse(tight.text.split('\n').slice(1).join('\n'));
    assert.equal(tightItems[0].用户.includes('薄荷盆栽'), true);
    assert.equal(tightItems[0].边界, undefined);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ============================================================================
// 第三轮复审回归：单轮删空段不误删旧事件、核对提示被预算裁掉时不生成确认凭据
// ============================================================================

test('第三轮-问题1：同段 A 自然过期后忘掉仅剩的 B 回收空段时，保留只引用 A 的旧事件与旧日记；保留删段/撤权原有行为', () => {
  const MINUTE = 60 * 1000;
  function seedSegmentWithThreeEvents(env) {
    // 同一窗口、同一目录先后写入 A（小帆船）和 4 分钟后的 B（薄荷盆栽），同属一个分段
    env.runTurn('昨晚我在阳台上拼完了那艘木头小帆船，还差一面帆没粘上', { session: 'win-a', stepMs: 4 * MINUTE });
    env.runTurn('阳台上的薄荷盆栽今天长出了两片新芽', { session: 'win-a', stepMs: 3000 });

    const state = management.inspectBuffer(env.config());
    assert.equal(state.segments.length, 1);
    const seg = state.segments[0];
    const turnA = state.turns.find(t => t.content.includes('小帆船'));
    const turnB = state.turns.find(t => t.content.includes('薄荷盆栽'));
    assert.ok(turnA && turnB && turnA.segment_id === seg.segment_id && turnB.segment_id === seg.segment_id);

    const now = env.getNow();
    const perms = JSON.stringify({ localSave: true, proactiveMention: true, activeRecall: true, crossIdentityShare: true });
    let evAId, evBId, evABId;
    env.storeMod.transaction(env.config(), db => {
      buffer.ensureReviewedEvents(db);
      const ins = db.prepare(`INSERT INTO reviewed_events(
        event_key, category, subcategory, title, summary, source_type,
        session_digest, turn_digests, segment_id, evidence_turn_ids,
        occurred_from, occurred_to, written_at, revision, permissions,
        auth_version, links, provider, model, status, expires_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,1,?,?,NULL,'local','local','active',NULL)`);
      evAId = ins.run('ev-only-a', 'episode', 'story', '木工日记', '在阳台上拼木头小帆船的记录', 'user_stated',
        seg.session, JSON.stringify([turnA.turn_digest]), seg.segment_id, JSON.stringify([turnA.turn_id]),
        turnA.created_at, turnA.created_at, now, perms, 1).lastInsertRowid;
      evBId = ins.run('ev-only-b', 'episode', 'story', '盆栽日记', '薄荷盆栽冒出新芽的记录', 'user_stated',
        seg.session, JSON.stringify([turnB.turn_digest]), seg.segment_id, JSON.stringify([turnB.turn_id]),
        turnB.created_at, turnB.created_at, now, perms, 1).lastInsertRowid;
      evABId = ins.run('ev-both-ab', 'episode', 'story', '阳台合集', '同时记下小帆船与薄荷盆栽', 'user_stated',
        seg.session, JSON.stringify([turnA.turn_digest, turnB.turn_digest]), seg.segment_id, JSON.stringify([turnA.turn_id, turnB.turn_id]),
        turnA.created_at, turnB.created_at, now, perms, 1).lastInsertRowid;

      // 预置旧库派生表（journal_entries / trait_profiles / trait_evidence）验证按证据精准级联
      db.exec(`
        CREATE TABLE IF NOT EXISTS journal_entries (
          journal_id INTEGER PRIMARY KEY AUTOINCREMENT,
          status TEXT NOT NULL,
          evidence_ids TEXT,
          links TEXT
        );
        CREATE TABLE IF NOT EXISTS trait_profiles (
          trait_id INTEGER PRIMARY KEY AUTOINCREMENT,
          status TEXT NOT NULL,
          version INTEGER NOT NULL DEFAULT 1,
          change_reason TEXT,
          updated_at INTEGER
        );
        CREATE TABLE IF NOT EXISTS trait_evidence (
          evidence_row_id INTEGER PRIMARY KEY AUTOINCREMENT,
          trait_id INTEGER NOT NULL,
          event_id INTEGER,
          segment_id INTEGER,
          turn_digest TEXT,
          canonical_key TEXT,
          session_digest TEXT,
          polarity TEXT NOT NULL DEFAULT 'support',
          active INTEGER NOT NULL DEFAULT 1,
          detail TEXT
        );
      `);
      db.prepare("INSERT INTO journal_entries(status, evidence_ids, links) VALUES ('active', ?, '[]')")
        .run(JSON.stringify([{ eventId: evAId }]));
      db.prepare("INSERT INTO journal_entries(status, evidence_ids, links) VALUES ('active', ?, '[]')")
        .run(JSON.stringify([{ eventId: evBId }]));
      const tpA = db.prepare("INSERT INTO trait_profiles(status, version, updated_at) VALUES ('stable', 1, ?)").run(now).lastInsertRowid;
      db.prepare("INSERT INTO trait_evidence(trait_id, event_id, segment_id, turn_digest, canonical_key, session_digest, polarity, active, detail) VALUES (?,?,?,?, 'kA', 'sA', 'support', 1, '木工')")
        .run(tpA, evAId, seg.segment_id, turnA.turn_digest);
      const tpB = db.prepare("INSERT INTO trait_profiles(status, version, updated_at) VALUES ('stable', 1, ?)").run(now).lastInsertRowid;
      db.prepare("INSERT INTO trait_evidence(trait_id, event_id, segment_id, turn_digest, canonical_key, session_digest, polarity, active, detail) VALUES (?,?,?,?, 'kB', 'sB', 'support', 1, '盆栽')")
        .run(tpB, evBId, seg.segment_id, turnB.turn_digest);
    });
    return { seg, turnA, turnB, evAId, evBId, evABId };
  }

  for (const host of ['codex-tools', 'codex-lite', 'agy']) {
    // 对照 1：两轮均有效时，对话忘掉 B -> 仅保留只引用 A 的「木工日记」
    {
      const env = createHostHarness(host);
      try {
        seedSegmentWithThreeEvents(env);
        const ask = env.runTurn('忘掉薄荷盆栽那件事', { session: 'win-check' });
        assert.match(ask.context, /薄荷盆栽/);
        env.runTurn('确认忘掉薄荷盆栽', { session: 'win-check' });

        const reopen = new DatabaseSync(env.storeMod.databasePath(env.config()), { readOnly: true });
        try {
          const keys = reopen.prepare('SELECT event_key FROM reviewed_events ORDER BY event_key').all().map(r => r.event_key);
          assert.deepEqual(keys, ['ev-only-a'], `${host} 对照1: 应仅保留只引用 A 的旧事件`);
        } finally {
          reopen.close();
        }
      } finally {
        env.cleanup();
      }
    }

    // 对照 2（核心复现）：仅 A 自然过期后，对话忘掉仅剩的 B 回收空段 -> 必须保留只引用 A 的「木工日记」及对应旧日记/特质证据
    {
      const env = createHostHarness(host);
      try {
        const { turnA } = seedSegmentWithThreeEvents(env);
        // 推进时钟至 A 过期后 1 秒，B 仍有效
        const delta = (turnA.expires_at + 1000) - env.getNow();
        env.advance(delta);

        const ask = env.runTurn('忘掉薄荷盆栽那件事', { session: 'win-check' });
        assert.match(ask.context, /薄荷盆栽/);
        assert.match(ask.context, /尚未删除/);

        // 核对后、确认前检查：近期只剩 B，按「木工日记」能查到 1 条旧事件
        assert.equal(env.coreMod.lookup(env.config(), { mode: 'clue', query: '木工日记' }).items.length, 1);

        env.runTurn('确认忘掉薄荷盆栽', { session: 'win-check' });

        // 重开库检查：B 和空段已清，但「木工日记」以及只引用 A 的旧日记、旧特质证据必须完整保留！
        const reopen = new DatabaseSync(env.storeMod.databasePath(env.config()), { readOnly: true });
        try {
          assert.equal(reopen.prepare("SELECT count(*) n FROM buffer_turns WHERE status='completed'").get().n, 0);
          assert.equal(reopen.prepare('SELECT count(*) n FROM buffer_segments').get().n, 0);
          const keys = reopen.prepare('SELECT event_key FROM reviewed_events ORDER BY event_key').all().map(r => r.event_key);
          assert.deepEqual(keys, ['ev-only-a'], `${host} 对照2: 回收空段绝不能误删只引用 A 的旧事件`);
          assert.equal(reopen.prepare('SELECT count(*) n FROM journal_entries').get().n, 1, `${host}: 应保留引用 evA 的旧日记并删掉 evB 的`);
          const activeTraits = reopen.prepare("SELECT detail FROM trait_evidence WHERE active=1").all().map(r => r.detail);
          assert.deepEqual(activeTraits, ['木工'], `${host}: 应保留 A 的旧特质证据并停用 B 的`);
        } finally {
          reopen.close();
        }
        assert.equal(env.coreMod.lookup(env.config(), { mode: 'clue', query: '木工日记' }).items.length, 1);
        assert.equal(env.coreMod.lookup(env.config(), { mode: 'clue', query: '盆栽日记' }).items.length, 0);
      } finally {
        env.cleanup();
      }
    }

    // 对照 3：A 和 B 均自然过期、未请求删除 -> 全部三条旧事件保留
    {
      const env = createHostHarness(host);
      try {
        const { turnB } = seedSegmentWithThreeEvents(env);
        env.advance((turnB.expires_at + 1000) - env.getNow());
        management.inspectBuffer(env.config());
        const reopen = new DatabaseSync(env.storeMod.databasePath(env.config()), { readOnly: true });
        try {
          assert.equal(reopen.prepare('SELECT count(*) n FROM reviewed_events').get().n, 3, `${host} 对照3: 自然过期不删旧事件`);
        } finally {
          reopen.close();
        }
      } finally {
        env.cleanup();
      }
    }

    // 对照 4：本机明确删除整段 -> 全部三条旧事件均清理
    {
      const env = createHostHarness(host);
      try {
        const { seg } = seedSegmentWithThreeEvents(env);
        assert.equal(management.deleteBufferSegment(env.config(), seg.segment_id), true);
        const reopen = new DatabaseSync(env.storeMod.databasePath(env.config()), { readOnly: true });
        try {
          assert.equal(reopen.prepare('SELECT count(*) n FROM reviewed_events').get().n, 0, `${host} 对照4: 明确删段应清理整段派生旧事件`);
        } finally {
          reopen.close();
        }
      } finally {
        env.cleanup();
      }
    }
  }
});

test('第三轮-问题2：核对提示因 maxContextTokens 预算不足被裁掉时不生成 offers，省略/具名确认均不删，正常预算后可正常删除', () => {
  const cases = [
    {
      kind: 'buffer',
      query: '小帆船',
      forgetText: '忘掉小帆船那件事',
      confirmText: '确认忘掉小帆船',
      tightBudget: 64,
      seed: env => {
        env.runTurn('昨晚我在阳台上拼完了那艘木头小帆船，还差一面帆没粘上', { session: 's-seed' });
      }
    },
    {
      kind: 'memory',
      query: '海港灯塔',
      forgetText: '忘掉海港灯塔那件事',
      confirmText: '确认忘掉海港灯塔',
      tightBudget: 32,
      seed: env => {
        env.runTurn('记住这段回忆：海港灯塔，我们在灯塔边看了落日。', { session: 's-seed' });
      }
    },
    {
      kind: 'reviewed_event',
      query: '青铜风铃',
      forgetText: '忘掉青铜风铃那件事',
      confirmText: '确认忘掉青铜风铃',
      tightBudget: 32,
      seed: env => {
        const now = env.getNow();
        env.storeMod.transaction(env.config(), db => {
          buffer.ensureReviewedEvents(db);
          db.prepare(`INSERT INTO reviewed_events(
            event_key, category, subcategory, title, summary, source_type,
            session_digest, turn_digests, segment_id, evidence_turn_ids,
            occurred_from, occurred_to, written_at, revision, permissions,
            auth_version, links, provider, model, status, expires_at
          ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,1,?,?,NULL,'local','local','active',NULL)`)
            .run('ev-chime-budget', 'episode', 'story', '青铜风铃', '在廊下挂起一只青铜风铃', 'user_stated',
              'sess-old', '["td-c"]', null, '[]', now - HOUR, now - HOUR, now - HOUR,
              JSON.stringify({ localSave: true, proactiveMention: true, activeRecall: true, crossIdentityShare: true }), 1);
        });
      }
    }
  ];

  for (const host of ['codex-tools', 'codex-lite', 'agy']) {
    for (const tc of cases) {
      const env = createHostHarness(host);
      try {
        tc.seed(env);
        assert.equal(env.coreMod.lookup(env.config(), { mode: 'clue', query: tc.query }).items.length, 1);

        // 1. 低预算裁掉核对块 -> 返回空提示、库中不生成 offers、下一轮省略目标确认不得删除
        const tight1 = env.runTurn(tc.forgetText, { session: 's-b1', config: { maxContextTokens: tc.tightBudget } });
        assert.equal(tight1.context, '', `${host}/${tc.kind}: 低预算下核对块应被裁掉`);
        const dbPath = env.storeMod.databasePath(env.config());
        const check1 = new DatabaseSync(dbPath, { readOnly: true });
        try {
          assert.equal(check1.prepare("SELECT count(*) n FROM offers WHERE target GLOB 'forget:*'").get().n, 0,
            `${host}/${tc.kind}: 核对块被裁掉后 Stop 不得写入 offers`);
        } finally {
          check1.close();
        }
        env.runTurn('嗯，忘掉吧', { session: 's-b1' });
        assert.equal(env.coreMod.lookup(env.config(), { mode: 'clue', query: tc.query }).items.length, 1,
          `${host}/${tc.kind}: 核对块被裁掉后省略目标确认不得删除`);

        // 2. 低预算裁掉核对块 -> 下一轮具名确认同样不得删除
        const tight2 = env.runTurn(tc.forgetText, { session: 's-b2', config: { maxContextTokens: 32 } });
        assert.equal(tight2.context, '');
        env.runTurn(tc.confirmText, { session: 's-b2' });
        assert.equal(env.coreMod.lookup(env.config(), { mode: 'clue', query: tc.query }).items.length, 1,
          `${host}/${tc.kind}: 核对块被裁掉后具名确认不得删除`);

        // 3. 恢复默认预算重新核对 -> 核对块完整送出，确认后正常删除
        const okAsk = env.runTurn(tc.forgetText, { session: 's-ok' });
        assert.match(okAsk.context, new RegExp(tc.query));
        assert.match(okAsk.context, /尚未删除/);
        env.runTurn(tc.confirmText, { session: 's-ok' });
        assert.equal(env.coreMod.lookup(env.config(), { mode: 'clue', query: tc.query }).items.length, 0,
          `${host}/${tc.kind}: 正常预算重新核对确认后应正常删除`);
      } finally {
        env.cleanup();
      }
    }
  }
});

// ============================================================================
// 第四轮复审回归：不同经历出现相同文本时，单轮遗忘与明确删段绝不凭 turn_digest 误删另一经历
// ============================================================================

test('第四轮-问题1：雪山拼图与灯塔拼图含相同句子时，跨段/同段遗忘或本机删段均保留雪山事件、旧日记与有效证据', () => {
  const DUP_LINE = '我终于把拼图拼完啦，今天还特地配了白色画框';
  const MINUTE = 60 * 1000;

  function seedLegacyEventAndDerived(env, { key, title, summary, seg, turns, detail, canonKey, sessKey }) {
    const now = env.getNow();
    const perms = JSON.stringify({ localSave: true, proactiveMention: true, activeRecall: true, crossIdentityShare: true });
    let evId;
    env.storeMod.transaction(env.config(), db => {
      buffer.ensureReviewedEvents(db);
      evId = db.prepare(`INSERT INTO reviewed_events(
        event_key, category, subcategory, title, summary, source_type,
        session_digest, turn_digests, segment_id, evidence_turn_ids,
        occurred_from, occurred_to, written_at, revision, permissions,
        auth_version, links, provider, model, status, expires_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,1,?,?,NULL,'local','local','active',NULL)`).run(
        key, 'episode', 'story', title, summary, 'user_stated',
        seg.session, JSON.stringify(turns.map(t => t.turn_digest)), seg.segment_id, JSON.stringify(turns.map(t => t.turn_id)),
        turns[0].created_at, turns.at(-1).created_at, now, perms, 1
      ).lastInsertRowid;

      db.exec(`
        CREATE TABLE IF NOT EXISTS journal_entries (
          journal_id INTEGER PRIMARY KEY AUTOINCREMENT,
          status TEXT NOT NULL,
          evidence_ids TEXT,
          links TEXT
        );
        CREATE TABLE IF NOT EXISTS trait_profiles (
          trait_id INTEGER PRIMARY KEY AUTOINCREMENT,
          status TEXT NOT NULL,
          version INTEGER NOT NULL DEFAULT 1,
          change_reason TEXT,
          updated_at INTEGER
        );
        CREATE TABLE IF NOT EXISTS trait_evidence (
          evidence_row_id INTEGER PRIMARY KEY AUTOINCREMENT,
          trait_id INTEGER NOT NULL,
          event_id INTEGER,
          segment_id INTEGER,
          turn_digest TEXT,
          canonical_key TEXT,
          session_digest TEXT,
          polarity TEXT NOT NULL DEFAULT 'support',
          active INTEGER NOT NULL DEFAULT 1,
          detail TEXT
        );
      `);
      db.prepare("INSERT INTO journal_entries(status, evidence_ids, links) VALUES ('active', ?, '[]')")
        .run(JSON.stringify([{ eventId: evId }]));
      const tp = db.prepare("INSERT INTO trait_profiles(status, version, updated_at) VALUES ('stable', 1, ?)").run(now).lastInsertRowid;
      db.prepare("INSERT INTO trait_evidence(trait_id, event_id, segment_id, turn_digest, canonical_key, session_digest, polarity, active, detail) VALUES (?,?,?,?,?,?, 'support', 1, ?)")
        .run(tp, evId, seg.segment_id, turns.at(-1).turn_digest, canonKey, sessKey, detail);
    });
    return evId;
  }

  for (const host of ['codex-tools', 'codex-lite', 'agy']) {
    // 场景 1 & 2：跨段重复句（A 过期 96h 后 B 说了完全相同的话）-> 分别测「对话忘掉 B 第二轮」与「本机明确删 B 段」
    for (const mode of ['forget_turn', 'delete_segment']) {
      const env = createHostHarness(host);
      try {
        // 窗口 A 聊雪山拼图 + 重复句
        env.runTurn('我买了一幅雪山日出的拼图，画面很漂亮', { session: 'win-a' });
        env.runTurn(DUP_LINE, { session: 'win-a' });
        const stateA = management.inspectBuffer(env.config());
        const segA = stateA.segments[0];
        const turnsA = stateA.turns.filter(t => t.segment_id === segA.segment_id);
        assert.equal(turnsA.length, 2);
        seedLegacyEventAndDerived(env, {
          key: 'ev-snow', title: '雪山日记', summary: '雪山日出拼图完成并装框了',
          seg: segA, turns: turnsA, detail: '雪山证据', canonKey: 'kSnow', sessKey: 'sSnow'
        });

        // 推进 96 小时，A 过期；窗口 B 聊灯塔拼图 + 完全相同的第二句
        env.advance(96 * HOUR);
        env.runTurn('我新买了海港灯塔的拼图，画面上还有海鸥', { session: 'win-b' });
        env.runTurn(DUP_LINE, { session: 'win-b' });
        const stateB = management.inspectBuffer(env.config());
        assert.equal(stateB.segments.length, 1);
        const segB = stateB.segments[0];
        const turnsB = stateB.turns.filter(t => t.segment_id === segB.segment_id);
        assert.equal(turnsB.length, 2);
        // 确认两轮确实拥有相同的 turn_digest
        assert.equal(turnsA[1].turn_digest, turnsB[1].turn_digest);
        seedLegacyEventAndDerived(env, {
          key: 'ev-tower', title: '灯塔日记', summary: '海港灯塔拼图完成并装框了',
          seg: segB, turns: turnsB, detail: '灯塔证据', canonKey: 'kTower', sessKey: 'sTower'
        });

        if (mode === 'forget_turn') {
          const ask = env.runTurn('忘掉白色画框那件事', { session: 'win-c' });
          assert.match(ask.context, /白色画框/);
          assert.match(ask.context, /尚未删除/);
          env.runTurn('确认忘掉白色画框', { session: 'win-c' });
        } else {
          assert.equal(management.deleteBufferSegment(env.config(), segB.segment_id), true);
        }

        // 重开库核对：雪山事件、旧日记、有效证据全部完整保留；灯塔事件、旧日记、证据全部清理
        const reopen = new DatabaseSync(env.storeMod.databasePath(env.config()), { readOnly: true });
        try {
          const evKeys = reopen.prepare('SELECT event_key FROM reviewed_events ORDER BY event_key').all().map(r => r.event_key);
          assert.deepEqual(evKeys, ['ev-snow'], `${host}/${mode}: 雪山日记必须保留，灯塔日记应清理`);
          assert.equal(reopen.prepare('SELECT count(*) n FROM journal_entries').get().n, 1, `${host}/${mode}: 雪山旧日记必须保留`);
          const activeTraits = reopen.prepare('SELECT detail FROM trait_evidence WHERE active=1').all().map(r => r.detail);
          assert.deepEqual(activeTraits, ['雪山证据'], `${host}/${mode}: 雪山有效证据必须保留，灯塔证据应停用`);
          if (mode === 'forget_turn') {
            const leftTurns = reopen.prepare("SELECT content FROM buffer_turns WHERE status='completed'").all();
            assert.equal(leftTurns.length, 1);
            assert.match(leftTurns[0].content, /海港灯塔/);
          }
        } finally {
          reopen.close();
        }
        assert.equal(env.coreMod.lookup(env.config(), { mode: 'clue', query: '雪山日记' }).items.length, 1);
        assert.equal(env.coreMod.lookup(env.config(), { mode: 'clue', query: '灯塔日记' }).items.length, 0);
      } finally {
        env.cleanup();
      }
    }

    // 场景 3：同段重复句，雪山组刚过期后对话遗忘灯塔组重复句 -> 雪山侧三项同样完整保留
    {
      const env = createHostHarness(host);
      try {
        env.runTurn('我买了一幅雪山日出的拼图，画面很漂亮', { session: 'win-same', stepMs: 1000 });
        env.runTurn(DUP_LINE, { session: 'win-same', stepMs: 4 * MINUTE });
        const afterA = management.inspectBuffer(env.config());
        assert.equal(afterA.segments.length, 1);
        const segSame = afterA.segments[0];
        const turnsA = afterA.turns.slice();
        seedLegacyEventAndDerived(env, {
          key: 'ev-snow-same', title: '雪山日记', summary: '雪山日出拼图完成并装框了',
          seg: segSame, turns: turnsA, detail: '雪山同段证据', canonKey: 'kSnowS', sessKey: 'sSnowS'
        });

        env.runTurn('我新买了海港灯塔的拼图，画面上还有海鸥', { session: 'win-same', stepMs: 1000 });
        env.runTurn(DUP_LINE, { session: 'win-same', stepMs: 1000 });
        const afterB = management.inspectBuffer(env.config());
        assert.equal(afterB.segments.length, 1, `${host}: 两组应同属一个分段`);
        const turnsB = afterB.turns.filter(t => !turnsA.some(a => a.turn_id === t.turn_id));
        assert.equal(turnsB.length, 2);
        seedLegacyEventAndDerived(env, {
          key: 'ev-tower-same', title: '灯塔日记', summary: '海港灯塔拼图完成并装框了',
          seg: afterB.segments[0], turns: turnsB, detail: '灯塔同段证据', canonKey: 'kTowerS', sessKey: 'sTowerS'
        });

        // 推进时钟至雪山组第二轮刚过期 1 秒，灯塔组仍有效
        env.advance((turnsA[1].expires_at + 1000) - env.getNow());

        const ask = env.runTurn('忘掉白色画框那件事', { session: 'win-c' });
        assert.match(ask.context, /白色画框/);
        env.runTurn('确认忘掉白色画框', { session: 'win-c' });

        const reopen = new DatabaseSync(env.storeMod.databasePath(env.config()), { readOnly: true });
        try {
          const evKeys = reopen.prepare('SELECT event_key FROM reviewed_events ORDER BY event_key').all().map(r => r.event_key);
          assert.deepEqual(evKeys, ['ev-snow-same'], `${host} 同段: 雪山日记必须保留，灯塔日记应清理`);
          assert.equal(reopen.prepare('SELECT count(*) n FROM journal_entries').get().n, 1);
          const activeTraits = reopen.prepare('SELECT detail FROM trait_evidence WHERE active=1').all().map(r => r.detail);
          assert.deepEqual(activeTraits, ['雪山同段证据']);
        } finally {
          reopen.close();
        }
        assert.equal(env.coreMod.lookup(env.config(), { mode: 'clue', query: '雪山日记' }).items.length, 1);
        assert.equal(env.coreMod.lookup(env.config(), { mode: 'clue', query: '灯塔日记' }).items.length, 0);
      } finally {
        env.cleanup();
      }
    }
  }
});
