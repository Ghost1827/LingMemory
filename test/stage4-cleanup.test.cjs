'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { stage, stageAgyMemory } = require('../scripts/package.cjs');
const { databasePath } = require('../src/store.cjs');
const scheduler = require('../src/scheduler.cjs');
const codex = require('../src/adapters/codex.cjs');
const agy = require('../src/adapters/agy.cjs');
const { respond, marker } = require('../src/adapters/tools.cjs');

function makeTemp(t, prefix = 'ling-stage4-') {
  const dir = fs.mkdtempDisposableSync(path.join(os.tmpdir(), prefix));
  t.after(() => dir.remove());
  return dir.path;
}

function listCjs(dir) {
  const out = [];
  const walk = cur => {
    for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.cjs')) out.push(path.relative(dir, full).replaceAll('\\', '/'));
    }
  };
  walk(dir);
  return out.sort();
}

test('第四阶段回归1：日常新库仅启 72h 缓冲、未配调度时，绝不初始化或写入 scheduler_state', t => {
  const root = makeTemp(t);
  let now = Date.UTC(2026, 11, 14, 12, 0, 0);
  const cfg = {
    directory: root,
    identity: 'fresh_daily',
    enabled: true,
    tools: true,
    time: true,
    shortTermBuffer: { enabled: true, ttlHours: 72, injectRecent: true, saveReply: true },
    now: () => now
  };
  const cwd = path.join(root, 'home');
  codex.onHook(cfg, 'UserPromptSubmit', {
    hook_event_name: 'UserPromptSubmit', session_id: 's1', turn_id: '1', cwd,
    prompt: '昨晚我在阳台上晒了一排橘子皮，闻起来特别香'
  });
  now += 2000;
  codex.onHook(cfg, 'Stop', {
    hook_event_name: 'Stop', session_id: 's1', turn_id: '1', cwd,
    last_assistant_message: '橘子皮晒干了泡茶可香啦。', stop_hook_active: false
  });

  const db = new DatabaseSync(databasePath(cfg));
  try {
    assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='scheduler_state'").get(), undefined);
    assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='review_jobs'").get(), undefined);
    const turns = db.prepare("SELECT COUNT(*) AS n FROM buffer_turns WHERE status='completed'").get().n;
    assert.equal(turns, 1);
  } finally {
    db.close();
  }
});

test('第四阶段回归2：精简打包后面对带旧调度表的旧库，仍延后未开始任务且不缺模块', t => {
  const root = makeTemp(t);
  const bundleRoot = path.join(root, 'bundle');
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  stage(bundleRoot, true);
  const pkgSrc = path.join(bundleRoot, 'plugins', 'lingmemory', 'src');
  assert.equal(fs.existsSync(path.join(pkgSrc, 'scheduler.cjs')), false);

  let now = Date.UTC(2026, 11, 14, 10, 0, 0);
  const seedCfg = {
    directory: dataDir,
    identity: 'legacy_sched',
    enabled: true,
    tools: true,
    shortTermBuffer: { enabled: true, ttlHours: 72, injectRecent: true },
    scheduler: { fallbackOnHostActivity: false },
    now: () => now
  };
  const cwd = path.join(root, 'work');
  const dbPath = databasePath(seedCfg);
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const seedDb = new DatabaseSync(dbPath);
  try {
    scheduler.ensureTables(seedDb, now);
    const beforeNotBefore = now + 5 * 60 * 1000;
    seedDb.prepare(`INSERT INTO review_jobs
      (job_key, job_type, status, input_range, input_version, auth_version, permission_digest, not_before, created_at, updated_at, progress)
      VALUES ('legacy-light-1', 'light_sleep', 'queued', '{"segmentIds":[1]}', 1, 1, 'd', ?, ?, ?, '{"trigger":"idle"}')`)
      .run(beforeNotBefore, now, now);
  } finally {
    seedDb.close();
  }

  const pkgCodex = require(path.join(pkgSrc, 'adapters', 'codex.cjs'));
  now += 10 * 60 * 1000;
  const runCfg = {
    directory: dataDir,
    identity: 'legacy_sched',
    enabled: true,
    tools: true,
    shortTermBuffer: { enabled: true, ttlHours: 72, injectRecent: true },
    now: () => now
  };
  pkgCodex.onHook(runCfg, 'UserPromptSubmit', {
    hook_event_name: 'UserPromptSubmit', session_id: 's-legacy', turn_id: '1', cwd,
    prompt: '刚泡了一杯热可可，暖洋洋的'
  });

  const checkDb = new DatabaseSync(dbPath);
  try {
    const state = checkDb.prepare('SELECT last_valid_activity_at FROM scheduler_state WHERE id=1').get();
    assert.equal(state.last_valid_activity_at, now);
    const job = checkDb.prepare("SELECT not_before, progress FROM review_jobs WHERE job_key='legacy-light-1'").get();
    assert.ok(job.not_before >= now + 45 * 60 * 1000, 'queued idle job should be deferred');
    assert.match(job.progress, /deferredAt/);
  } finally {
    checkDb.close();
  }
});

test('第四阶段回归3：精简打包后面对带旧 journal_entries 与 trait_profiles 的旧库，删除与撤权正常级联且不复活', t => {
  const root = makeTemp(t);
  const bundleRoot = path.join(root, 'bundle');
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  stage(bundleRoot, true);
  const pkgSrc = path.join(bundleRoot, 'plugins', 'lingmemory', 'src');
  assert.equal(fs.existsSync(path.join(pkgSrc, 'journal.cjs')), false);
  assert.equal(fs.existsSync(path.join(pkgSrc, 'traits.cjs')), false);

  let now = Date.UTC(2026, 11, 14, 10, 0, 0);
  const cfg = {
    directory: dataDir,
    identity: 'legacy_p5',
    enabled: true,
    tools: true,
    shortTermBuffer: { enabled: true, ttlHours: 72, injectRecent: true },
    now: () => now
  };
  const cwd = path.join(root, 'home');
  const pkgIndex = require(path.join(pkgSrc, 'index.cjs'));
  const pkgBuffer = require(path.join(pkgSrc, 'buffer.cjs'));
  for (const [idx, text] of [
    ['1', '昨晚在湖边看见一只银色纸鸢在风里打转'],
    ['2', '今天去老街买了两块桂花米糕']
  ]) {
    pkgIndex.handle(cfg, { session: 'seed-' + idx, turn: '1', cwd, type: 'submit', text });
    pkgIndex.handle(cfg, { session: 'seed-' + idx, turn: '1', cwd, type: 'finish', answered: true });
    now += 60000;
  }

  // Inject legacy P4/P5 tables directly in SQL (no deleted journal.cjs/traits.cjs needed)
  const dbPath = databasePath(cfg);
  const db = new DatabaseSync(dbPath);
  let kiteSegId, kiteTurnId, kiteTurnDigest, cakeSegId;
  try {
    const turns = db.prepare('SELECT turn_id, segment_id, turn_digest, content FROM buffer_turns ORDER BY turn_id').all();
    assert.equal(turns.length, 2);
    kiteTurnId = turns[0].turn_id;
    kiteSegId = turns[0].segment_id;
    kiteTurnDigest = turns[0].turn_digest;
    cakeSegId = turns[1].segment_id;

    pkgBuffer.ensureReviewedEvents(db);
    const perms = JSON.stringify({ localSave: true, proactiveMention: true, activeRecall: true, cloudReview: false, crossIdentityShare: true });
    db.prepare(`INSERT INTO reviewed_events (event_key, category, subcategory, title, summary, source_type, session_digest, turn_digests, segment_id, evidence_turn_ids, occurred_from, occurred_to, written_at, permissions, auth_version, provider, model, links)
      VALUES ('ev:kite', 'episode', 'story', '湖边纸鸢', '在湖边看见银色纸鸢打转', 'inferred', 's1', '["d1"]', ?, ?, ?, ?, ?, ?, 1, 'deepseek', 'deepseek-chat', '[]')`)
      .run(kiteSegId, JSON.stringify([kiteTurnId]), now, now, now, perms);
    db.prepare(`INSERT INTO reviewed_events (event_key, category, subcategory, title, summary, source_type, session_digest, turn_digests, segment_id, evidence_turn_ids, occurred_from, occurred_to, written_at, permissions, auth_version, provider, model, links)
      VALUES ('ev:cake', 'episode', 'story', '老街米糕', '在老街买了桂花米糕', 'inferred', 's2', '["d2"]', ?, ?, ?, ?, ?, ?, 1, 'deepseek', 'deepseek-chat', '[]')`)
      .run(cakeSegId, JSON.stringify([turns[1].turn_id]), now, now, now, perms);

    db.exec(`
      CREATE TABLE IF NOT EXISTS journal_entries (
        journal_id INTEGER PRIMARY KEY AUTOINCREMENT,
        journal_key TEXT UNIQUE NOT NULL,
        layer TEXT NOT NULL,
        topic_key TEXT NOT NULL,
        title TEXT NOT NULL,
        summary TEXT NOT NULL,
        evidence_ids TEXT NOT NULL DEFAULT '[]',
        links TEXT NOT NULL DEFAULT '[]',
        permissions TEXT NOT NULL,
        uncertainty TEXT NOT NULL DEFAULT 'medium',
        status TEXT NOT NULL DEFAULT 'active',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS trait_profiles (
        trait_id INTEGER PRIMARY KEY AUTOINCREMENT,
        trait_key TEXT UNIQUE NOT NULL,
        domain TEXT NOT NULL,
        summary TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'candidate',
        version INTEGER NOT NULL DEFAULT 1,
        change_reason TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS trait_evidence (
        evidence_row_id INTEGER PRIMARY KEY AUTOINCREMENT,
        trait_id INTEGER NOT NULL,
        canonical_key TEXT NOT NULL,
        event_id INTEGER,
        segment_id INTEGER,
        session_digest TEXT NOT NULL,
        turn_digest TEXT,
        source_type TEXT NOT NULL,
        polarity TEXT NOT NULL DEFAULT 'support',
        detail TEXT NOT NULL DEFAULT '',
        occurred_at INTEGER NOT NULL,
        active INTEGER NOT NULL DEFAULT 1
      );
    `);
    db.prepare(`INSERT INTO journal_entries (journal_key, layer, topic_key, title, summary, evidence_ids, links, permissions, uncertainty, status, created_at, updated_at)
      VALUES ('jk:kite', 'stable_experience', 'kite', '湖边纸鸢', '银色纸鸢在湖边打转', ?, '[]', ?, 'certain', 'active', ?, ?)`)
      .run(JSON.stringify([{ eventId: 1, segmentId: kiteSegId, canonicalKey: 'k-kite' }]), perms, now, now);
    db.prepare(`INSERT INTO journal_entries (journal_key, layer, topic_key, title, summary, evidence_ids, links, permissions, uncertainty, status, created_at, updated_at)
      VALUES ('jk:cake', 'stable_experience', 'cake', '老街米糕', '老街桂花米糕', ?, '[]', ?, 'certain', 'active', ?, ?)`)
      .run(JSON.stringify([{ eventId: 2, segmentId: cakeSegId, canonicalKey: 'k-cake' }]), perms, now, now);

    db.prepare(`INSERT INTO trait_profiles (trait_key, domain, summary, status, version, change_reason, created_at, updated_at)
      VALUES ('topic_affinity:kite', 'topic_affinity', '喜欢聊风筝和湖边', 'stable', 1, 'seed', ?, ?)`).run(now, now);
    const tid = db.prepare("SELECT trait_id FROM trait_profiles WHERE trait_key='topic_affinity:kite'").get().trait_id;
    db.prepare(`INSERT INTO trait_evidence (trait_id, canonical_key, event_id, segment_id, session_digest, turn_digest, source_type, polarity, detail, occurred_at, active)
      VALUES (?, 'k1', 1, ?, 'sess-a', ?, 'explicit', 'support', '银色纸鸢', ?, 1)`).run(tid, kiteSegId, kiteTurnDigest, now);
    db.prepare(`INSERT INTO trait_evidence (trait_id, canonical_key, event_id, segment_id, session_digest, turn_digest, source_type, polarity, detail, occurred_at, active)
      VALUES (?, 'k2', 2, ?, 'sess-b', 'other-digest', 'explicit', 'support', '桂花米糕', ?, 1)`).run(tid, cakeSegId, now);
  } finally {
    db.close();
  }

  // 1) Topic delete through PACKAGED buffer.cjs
  const delDb = new DatabaseSync(dbPath);
  let delRes;
  try {
    delRes = pkgBuffer.deleteMatchingTarget(delDb, '纸鸢', now + 1000);
  } finally {
    delDb.close();
  }
  assert.ok(delRes >= 1);

  const afterDel = new DatabaseSync(dbPath);
  try {
    assert.equal(afterDel.prepare("SELECT COUNT(*) AS n FROM reviewed_events WHERE title='湖边纸鸢'").get().n, 0);
    assert.equal(afterDel.prepare("SELECT COUNT(*) AS n FROM journal_entries WHERE topic_key='kite'").get().n, 0);
    assert.equal(afterDel.prepare("SELECT COUNT(*) AS n FROM journal_entries WHERE topic_key='cake'").get().n, 1);
    const ev = afterDel.prepare("SELECT active, detail FROM trait_evidence WHERE canonical_key='k1'").get();
    assert.equal(ev.active, 0);
    assert.equal(ev.detail, '');
    const tp = afterDel.prepare("SELECT status FROM trait_profiles WHERE trait_key='topic_affinity:kite'").get();
    assert.equal(tp.status, 'deactivated');
  } finally {
    afterDel.close();
  }

  // 2) Full revoke through PACKAGED buffer.cjs
  const revokeDb = new DatabaseSync(dbPath);
  try {
    pkgBuffer.clearAll(revokeDb, now + 2000, {}, { revoke: true });
  } finally {
    revokeDb.close();
  }
  const afterRevoke = new DatabaseSync(dbPath);
  try {
    assert.equal(afterRevoke.prepare('SELECT COUNT(*) AS n FROM buffer_turns').get().n, 0);
    assert.equal(afterRevoke.prepare('SELECT COUNT(*) AS n FROM reviewed_events').get().n, 0);
    assert.equal(afterRevoke.prepare('SELECT COUNT(*) AS n FROM journal_entries').get().n, 0);
    assert.equal(afterRevoke.prepare('SELECT COUNT(*) AS n FROM trait_evidence WHERE active=1').get().n, 0);
    assert.equal(afterRevoke.prepare("SELECT COUNT(*) AS n FROM trait_profiles WHERE status IN ('candidate','awaiting_primary_review','trial','stable')").get().n, 0);
  } finally {
    afterRevoke.close();
  }
});

test('第四阶段回归4：关闭主动印象时隐藏 reflect、问候只读、清理失效导出 buildTurnContext 且验证打包接口全可用', t => {
  // 1) Default tools/list hides reflect when initiative is off; shows reflect only when opted in
  assert.deepEqual(respond({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, false).result.tools.map(x => x.name).sort(), ['propose', 'recall']);
  assert.deepEqual(respond({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, true).result.tools.map(x => x.name).sort(), ['recall']);
  assert.deepEqual(respond({ jsonrpc: '2.0', id: 3, method: 'tools/list' }, { personal: false, reflect: true }).result.tools.map(x => x.name).sort(), ['propose', 'recall', 'reflect']);
  assert.deepEqual(respond({ jsonrpc: '2.0', id: 4, method: 'tools/list' }, { personal: true, reflect: true }).result.tools.map(x => x.name).sort(), ['recall', 'reflect']);

  for (const personal of [false, true]) {
    for (const call of [
      { name: 'reflect', arguments: { clause: '今天风很轻柔呀', cue: '今天', note: '我想记下今天轻柔的风' } },
      { name: 'review', arguments: { decision: 'adopt_trial' } },
      { name: 'interpret', arguments: { action: 'observe', note: '我注意到今天风很轻' } },
      { name: 'letter', arguments: { body: '别偷吃松鼠留给晚霞的栗子呀！' } }
    ]) {
      assert.ok(respond({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: call }, personal).error);
    }
  }

  // 2) Real dispatch on Antigravity greeting turn (read-only recall allowed, write/deleted tools blocked)
  const root = makeTemp(t);
  const cfg = {
    directory: root,
    identity: 'agy_perm',
    enabled: true,
    tools: true,
    initiative: false,
    shortTermBuffer: { enabled: true, ttlHours: 72, injectRecent: true }
  };
  const cwd = path.join(root, 'home');
  const seed = '记住这段回忆：灯塔茶会，我们在二楼泡了柑橘红茶。';
  agy.onHook(cfg, 'PreInvocation', {
    hookEventName: 'PreInvocation', conversationId: 'c1', rootConversationId: 'c1',
    lastUserInput: seed, cwd, initialNumSteps: 1, invocationNum: 0
  });
  agy.onHook(cfg, 'Stop', {
    hookEventName: 'Stop', conversationId: 'c1', rootConversationId: 'c1',
    lastUserInput: seed, cwd, executionNum: 0, fullyIdle: true, continuationActive: false, terminationReason: 'NO_TOOL_CALL'
  });

  agy.onHook(cfg, 'PreInvocation', {
    hookEventName: 'PreInvocation', conversationId: 'c2', rootConversationId: 'c2',
    lastUserInput: '你好', cwd, initialNumSteps: 1, invocationNum: 0
  });
  const recallRes = agy.onHook(cfg, 'PostToolUse', {
    hookEventName: 'PostToolUse', conversationId: 'c2', rootConversationId: 'c2',
    lastUserInput: '你好', cwd, stepIdx: 2, result: marker,
    toolCall: { id: 'r1', name: 'mcp_lingmemory_recall', args: { mode: 'catalog' } }
  });
  assert.match(recallRes.overwriteResult, /灯塔茶会/);
  const blockedReflect = agy.onHook(cfg, 'PostToolUse', {
    hookEventName: 'PostToolUse', conversationId: 'c2', rootConversationId: 'c2',
    lastUserInput: '你好', cwd, stepIdx: 2, result: marker,
    toolCall: { id: 'b-ref', name: 'mcp_lingmemory_reflect', args: { clause: '你好呀今天风很大', cue: '今天', note: '我想记下今天很大的风' } }
  });
  assert.match(blockedReflect.overwriteResult, /未接收/);
  for (const [name, args] of [
    ['review', { decision: 'adopt_trial' }],
    ['interpret', { action: 'observe', note: '我注意到今天刚打招呼' }]
  ]) {
    const ignored = agy.onHook(cfg, 'PostToolUse', {
      hookEventName: 'PostToolUse', conversationId: 'c2', rootConversationId: 'c2',
      lastUserInput: '你好', cwd, stepIdx: 2, result: marker,
      toolCall: { id: 'b-' + name, name: 'mcp_lingmemory_' + name, args }
    });
    assert.deepEqual(ignored, {});
  }

  // 3) Daily bundle inventory & exported API health (no broken buildTurnContext!)
  const packRoot = makeTemp(t, 'ling-pack-');
  stage(path.join(packRoot, 'tools'), true);
  stage(path.join(packRoot, 'lite'), false);
  const agyPkg = stageAgyMemory(path.join(packRoot, 'agy'));
  const toolsFiles = listCjs(path.join(packRoot, 'tools', 'plugins', 'lingmemory', 'src'));
  const liteFiles = listCjs(path.join(packRoot, 'lite', 'plugins', 'lingmemory', 'src'));
  const agyFiles = listCjs(path.join(agyPkg, 'src'));
  assert.equal(toolsFiles.length, 15);
  assert.equal(liteFiles.length, 14);
  assert.equal(agyFiles.length, 15);
  for (const excluded of ['scheduler.cjs', 'journal.cjs', 'traits.cjs', 'evolution.cjs', 'interpretation.cjs', 'context-budget.cjs', 'dialogue.cjs', 'postbox.cjs', 'scenes.cjs']) {
    assert.equal(toolsFiles.includes(excluded), false);
    assert.equal(liteFiles.includes(excluded), false);
    assert.equal(agyFiles.includes(excluded), false);
  }
  assert.equal(liteFiles.includes('adapters/tools.cjs'), false);

  for (const idxPath of [
    path.join(packRoot, 'tools', 'plugins', 'lingmemory', 'src', 'index.cjs'),
    path.join(packRoot, 'lite', 'plugins', 'lingmemory', 'src', 'index.cjs'),
    path.join(agyPkg, 'src', 'index.cjs')
  ]) {
    const mod = require(idxPath);
    assert.equal(mod.buildTurnContext, undefined, 'buildTurnContext must not be exported');
    assert.deepEqual(Object.keys(mod).sort(), ['clearActivity', 'forget', 'handle', 'handleTool', 'inspect', 'lookup', 'withHostTransaction']);
    // Call every exported surface with disabled/minimal config to ensure zero MODULE_NOT_FOUND
    const probeCfg = { enabled: false, directory: root, identity: 'probe' };
    assert.deepEqual(mod.handle(probeCfg, { session: 'p', turn: '1', cwd, type: 'submit', text: '你好' }), {});
    assert.deepEqual(mod.handleTool(probeCfg, { session: 'p', turn: '1', cwd, type: 'search', query: '茶会' }, 'c1'), {});
    assert.equal(mod.lookup(probeCfg, { mode: 'catalog' }).status, 'skipped');
  }

  // 4) Default package.cjs CLI build does not generate legacy lingmemory-postbox unless --with-postbox is passed
  const pkgRun = spawnSync(process.execPath, [path.resolve(__dirname, '../scripts/package.cjs')], { encoding: 'utf8', windowsHide: true });
  assert.equal(pkgRun.status, 0, pkgRun.stderr);
  const builtDir = pkgRun.stdout.trim();
  t.after(() => fs.rmSync(builtDir, { recursive: true, force: true }));
  assert.equal(fs.existsSync(path.join(builtDir, 'antigravity', 'lingmemory')), true);
  assert.equal(fs.existsSync(path.join(builtDir, 'antigravity', 'lingmemory-postbox')), false);
});
