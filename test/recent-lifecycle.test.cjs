'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const codex = require('../src/adapters/codex.cjs');
const agy = require('../src/adapters/agy.cjs');
const { respond, marker } = require('../src/adapters/tools.cjs');
const { handle, lookup } = require('../src/index.cjs');
const buffer = require('../src/buffer.cjs');

function makeTemp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lingmemory-recent-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function seedReviewedEvent(dbPath, { eventKey, title, summary, permissions, status = 'active', expiresAt = null, now }) {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE IF NOT EXISTS reviewed_events (
      event_id INTEGER PRIMARY KEY AUTOINCREMENT,
      event_key TEXT UNIQUE NOT NULL,
      category TEXT NOT NULL DEFAULT 'episode',
      subcategory TEXT NOT NULL DEFAULT 'story',
      title TEXT NOT NULL,
      summary TEXT NOT NULL,
      source_type TEXT NOT NULL,
      session_digest TEXT NOT NULL,
      turn_digests TEXT NOT NULL,
      segment_id INTEGER,
      evidence_turn_ids TEXT NOT NULL,
      occurred_from INTEGER,
      occurred_to INTEGER,
      written_at INTEGER NOT NULL,
      revision INTEGER NOT NULL DEFAULT 1,
      permissions TEXT NOT NULL,
      auth_version INTEGER NOT NULL,
      links TEXT,
      provider TEXT NOT NULL,
      model TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active',
      expires_at INTEGER
    );
  `);
  db.prepare(`INSERT INTO reviewed_events(
      event_key, category, subcategory, title, summary, source_type, session_digest, turn_digests,
      segment_id, evidence_turn_ids, occurred_from, occurred_to, written_at, revision, permissions,
      auth_version, links, provider, model, status, expires_at
    ) VALUES (?, 'episode', 'story', ?, ?, 'observable', 'sess-1', '["td-1"]', 1, '[1]', ?, ?, ?, 1, ?, 1, '[]', 'local', 'test', ?, ?)`)
    .run(eventKey, title, summary, now, now, now, JSON.stringify(permissions), status, expiresAt);
  db.close();
}

test('Codex 72h 近期经历：跨目录新会话首次按需注入、纯工作不注入、含双方来源标注、超期自动失效', t => {
  const root = makeTemp(t);
  let now = Date.UTC(2026, 11, 14, 10, 0, 0);
  const config = {
    directory: root,
    identity: 'alpha_test',
    enabled: true,
    tools: true,
    time: true,
    timeZone: 'Asia/Shanghai',
    shortTermBuffer: { enabled: true, ttlHours: 72, injectRecent: true, saveReply: true },
    contextReview: { enabled: false },
    personalityEvolution: { enabled: false },
    now: () => now
  };
  const dirA = path.join(root, 'workspace-a');
  const dirB = path.join(root, 'workspace-b');

  const subA = codex.onHook(config, 'UserPromptSubmit', {
    hook_event_name: 'UserPromptSubmit', session_id: 's-a', turn_id: '1', cwd: dirA,
    prompt: '昨晚我在阳台上拼完了那艘木头小帆船，还差一面帆没粘上'
  });
  assert.doesNotMatch(subA.hookSpecificOutput?.additionalContext || '', /interpret|observe|review 自主审阅/);
  codex.onHook(config, 'Stop', {
    hook_event_name: 'Stop', session_id: 's-a', turn_id: '1', cwd: dirA,
    stop_hook_active: false,
    last_assistant_message: '等帆粘上去肯定很帅，明天记得给我看看成品呀。'
  });

  // 50 小时后（超过 24h，在 72h 滚动窗口内），换目录 dirB 开新会话 B
  now += 50 * 60 * 60 * 1000;

  // 先发纯工作消息：不得注入近期闲聊，也不应消耗本会话的首次注入机会
  const workB = codex.onHook(config, 'UserPromptSubmit', {
    hook_event_name: 'UserPromptSubmit', session_id: 's-b', turn_id: '1', cwd: dirB,
    prompt: '帮我修复这个项目的数据库构建脚本报错'
  });
  assert.doesNotMatch(workB.hookSpecificOutput?.additionalContext || '', /木头小帆船/);
  codex.onHook(config, 'Stop', {
    hook_event_name: 'Stop', session_id: 's-b', turn_id: '1', cwd: dirB,
    stop_hook_active: false, last_assistant_message: '好的，我来看看。'
  });

  // 紧接着在会话 B 轻轻叫一声「星语」：首次按需注入，含双方来源标注
  const greetB = codex.onHook(config, 'UserPromptSubmit', {
    hook_event_name: 'UserPromptSubmit', session_id: 's-b', turn_id: '2', cwd: dirB,
    prompt: '星语'
  });
  const ctxB = greetB.hookSpecificOutput?.additionalContext || '';
  assert.match(ctxB, /近期跨窗口闲聊背景（全部含双方简略内容/);
  assert.match(ctxB, /"来源":"双方简略记录"/);
  assert.match(ctxB, /木头小帆船/);
  assert.match(ctxB, /等帆粘上去肯定很帅/);

  // 同一会话 B 第二次闲聊不再重复刷屏注入
  const secondB = codex.onHook(config, 'UserPromptSubmit', {
    hook_event_name: 'UserPromptSubmit', session_id: 's-b', turn_id: '3', cwd: dirB,
    prompt: '今天天气不错呀'
  });
  assert.doesNotMatch(secondB.hookSpecificOutput?.additionalContext || '', /近期跨窗口闲聊背景/);

  // 再过 25 小时（累计 75 小时 > 72h），新会话 C 不再注入已过期的帆船记录
  now += 25 * 60 * 60 * 1000;
  const greetC = codex.onHook(config, 'UserPromptSubmit', {
    hook_event_name: 'UserPromptSubmit', session_id: 's-c', turn_id: '1', cwd: dirB,
    prompt: '星语'
  });
  assert.doesNotMatch(greetC.hookSpecificOutput?.additionalContext || '', /木头小帆船/);
});

test('Antigravity 72h 近期经历：仅用户侧来源标注、不编造助手回复、与 contextReview 解耦', t => {
  const root = makeTemp(t);
  let now = Date.UTC(2026, 11, 14, 10, 0, 0);
  const settings = {
    directory: root,
    identity: 'beta_test',
    enabled: true,
    tools: true,
    time: true,
    timeZone: 'Asia/Shanghai',
    shortTermBuffer: { enabled: true, ttlMs: buffer.RECENT_TTL_MS, injectRecent: true },
    contextReview: { enabled: false },
    personalityEvolution: { enabled: false },
    now: () => now
  };
  const dirA = path.join(root, 'agy-a');
  const dirB = path.join(root, 'agy-b');

  const preA = agy.onHook(settings, 'PreInvocation', {
    hookEventName: 'PreInvocation', conversationId: 'conv-a', rootConversationId: 'conv-a',
    invocationNum: 0, initialNumSteps: 1, cwd: dirA,
    lastUserInput: '我刚在楼下便利店买了一盒抹茶布丁准备当夜宵'
  });
  const msgA = preA.injectSteps?.[0]?.systemMessage?.systemMessage || '';
  assert.doesNotMatch(msgA, /interpret|observe|review 自主审阅/);

  agy.onHook(settings, 'Stop', {
    hookEventName: 'Stop', conversationId: 'conv-a', rootConversationId: 'conv-a',
    cwd: dirA, lastUserInput: '我刚在楼下便利店买了一盒抹茶布丁准备当夜宵',
    terminationReason: 'NO_TOOL_CALL', executionNum: 0, continuationActive: false, fullyIdle: true
  });

  now += 36 * 60 * 60 * 1000;
  const preB = agy.onHook(settings, 'PreInvocation', {
    hookEventName: 'PreInvocation', conversationId: 'conv-b', rootConversationId: 'conv-b',
    invocationNum: 0, initialNumSteps: 1, cwd: dirB,
    lastUserInput: '清岚'
  });
  const msgB = preB.injectSteps?.[0]?.systemMessage?.systemMessage || '';
  assert.match(msgB, /全部仅含用户侧表达，不含助手当时回复/);
  assert.match(msgB, /"来源":"仅用户侧"/);
  assert.match(msgB, /抹茶布丁/);
  assert.doesNotMatch(msgB, /"助手":/);
});

test('问候轮次仅开放只读检索（catalog/timeline/clue），严格拒绝一切写入类工具', t => {
  const root = makeTemp(t);
  const now = Date.UTC(2026, 11, 14, 12, 0, 0);
  const config = {
    directory: root,
    identity: 'greet_test',
    enabled: true,
    tools: true,
    time: true,
    timeZone: 'Asia/Shanghai',
    shortTermBuffer: { enabled: true, ttlHours: 72, injectRecent: true },
    now: () => now
  };
  const cwd = path.join(root, 'home');

  codex.onHook(config, 'UserPromptSubmit', {
    hook_event_name: 'UserPromptSubmit', session_id: 'seed', turn_id: '1', cwd,
    prompt: '记住这段回忆：夏夜纸灯，我们在湖边点了两盏纸灯。'
  });
  codex.onHook(config, 'Stop', {
    hook_event_name: 'Stop', session_id: 'seed', turn_id: '1', cwd,
    stop_hook_active: false, last_assistant_message: '记下了。'
  });

  assert.ok(respond({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'recall', arguments: { mode: 'catalog' } } }).result);
  assert.ok(respond({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'recall', arguments: { mode: 'timeline', limit: 5, offset: 0 } } }).result);
  assert.ok(respond({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'recall', arguments: { mode: 'clue' } } }).error);
  assert.ok(respond({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'recall', arguments: { mode: 'catalog', scope: 'chat' } } }).error);

  codex.onHook(config, 'UserPromptSubmit', {
    hook_event_name: 'UserPromptSubmit', session_id: 'g1', turn_id: '1', cwd,
    prompt: '星语'
  });

  const catOut = codex.onHook(config, 'PostToolUse', {
    hook_event_name: 'PostToolUse', session_id: 'g1', turn_id: '1', cwd,
    tool_name: 'mcp__lingmemory__recall', tool_use_id: 'call-cat',
    tool_input: { mode: 'catalog' },
    tool_response: { content: [{ type: 'text', text: marker }] }
  });
  const catText = catOut.hookSpecificOutput?.additionalContext || '';
  assert.match(catText, /历史记忆目录/);
  assert.match(catText, /夏夜纸灯/);
  assert.doesNotMatch(catText, /湖边点了两盏纸灯/);

  const tlOut = codex.onHook(config, 'PostToolUse', {
    hook_event_name: 'PostToolUse', session_id: 'g1', turn_id: '1', cwd,
    tool_name: 'mcp__lingmemory__recall', tool_use_id: 'call-tl',
    tool_input: { mode: 'timeline', limit: 4 },
    tool_response: { content: [{ type: 'text', text: marker }] }
  });
  assert.match(tlOut.hookSpecificOutput?.additionalContext || '', /湖边点了两盏纸灯/);

  for (const [toolName, args] of [
    ['mcp__lingmemory__propose', { value: '星帆' }],
    ['mcp__lingmemory__reflect', { clause: '今天晚风很轻柔', cue: '晚风', note: '我想记下今天轻柔的晚风' }]
  ]) {
    const blocked = codex.onHook(config, 'PostToolUse', {
      hook_event_name: 'PostToolUse', session_id: 'g1', turn_id: '1', cwd,
      tool_name: toolName, tool_use_id: 'call-block-' + toolName,
      tool_input: args,
      tool_response: { content: [{ type: 'text', text: marker }] }
    });
    assert.match(blocked.hookSpecificOutput?.additionalContext || '', /未接收/);
  }
  for (const [toolName, args] of [
    ['mcp__lingmemory__review', { decision: 'adopt_trial' }],
    ['mcp__lingmemory__interpret', { action: 'observe', note: '我注意到今天刚打招呼' }]
  ]) {
    const ignored = codex.onHook(config, 'PostToolUse', {
      hook_event_name: 'PostToolUse', session_id: 'g1', turn_id: '1', cwd,
      tool_name: toolName, tool_use_id: 'call-gone-' + toolName,
      tool_input: args,
      tool_response: { content: [{ type: 'text', text: marker }] }
    });
    assert.deepEqual(ignored, {});
  }
});

test('复审阻断1：助手侧独有内容支持按主题静默、禁分享与彻底遗忘，且兼容无新列的旧库', t => {
  function setupReplyCase(suffix) {
    const root = makeTemp(t);
    let now = Date.UTC(2026, 11, 14, 10, 0, 0);
    const config = {
      directory: root,
      identity: 'reply_guard_' + suffix,
      enabled: true,
      tools: true,
      time: true,
      shortTermBuffer: { enabled: true, ttlHours: 72, injectRecent: true, saveReply: true },
      contextReview: { enabled: false },
      now: () => now
    };
    const cwd = path.join(root, 'home');
    codex.onHook(config, 'UserPromptSubmit', {
      hook_event_name: 'UserPromptSubmit', session_id: 's1', turn_id: '1', cwd,
      prompt: '昨晚我在阳台上拼完了那艘木头小帆船，还差一面帆没粘上'
    });
    codex.onHook(config, 'Stop', {
      hook_event_name: 'Stop', session_id: 's1', turn_id: '1', cwd,
      stop_hook_active: false,
      last_assistant_message: '等帆粘好了我请你吃蓝莓松饼庆祝一下呀。'
    });
    const dbPath = path.join(root, 'identities', 'id-reply_guard_' + suffix, 'memory.sqlite');
    return { root, config, cwd, dbPath, advance: ms => { now += ms; }, getNow: () => now };
  }

  // 1a. 静默（mute）：命中助手侧独有词「蓝莓松饼」，新会话不再自动提供
  {
    const env = setupReplyCase('mute');
    const db = new DatabaseSync(env.dbPath);
    assert.equal(buffer.applyBoundaryToBuffer(db, '蓝莓松饼', 'mute', env.getNow()), 1);
    db.close();
    env.advance(60 * 60 * 1000);
    const greet = codex.onHook(env.config, 'UserPromptSubmit', {
      hook_event_name: 'UserPromptSubmit', session_id: 's2', turn_id: '1', cwd: env.cwd, prompt: '星语'
    });
    assert.doesNotMatch(greet.hookSpecificOutput?.additionalContext || '', /蓝莓松饼|木头小帆船/);
  }

  // 1b. 禁分享（noShare）：命中助手侧独有词「蓝莓松饼」，权限收紧并透传 noShare=true
  {
    const env = setupReplyCase('noshare');
    const db = new DatabaseSync(env.dbPath);
    assert.equal(buffer.applyBoundaryToBuffer(db, '蓝莓松饼', 'noShare', env.getNow()), 1);
    const recent = buffer.getRecentContext(db, env.config, { session: 'other-sess', now: env.getNow() });
    assert.equal(recent.noShare, true);
    const row = db.prepare("SELECT permissions FROM buffer_turns WHERE status='completed'").get();
    const perms = JSON.parse(row.permissions);
    assert.equal(perms.crossIdentityShare, false);
    assert.equal(perms.cloudReview, false);
    db.close();
  }

  // 1c. 遗忘（deleteMatchingTarget）：彻底清除关联轮次、分段并写入 tombstone
  {
    const env = setupReplyCase('delete');
    const db = new DatabaseSync(env.dbPath);
    assert.equal(buffer.deleteMatchingTarget(db, '蓝莓松饼', env.getNow()), 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM buffer_turns').get().c, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM buffer_segments').get().c, 0);
    assert.ok(db.prepare('SELECT COUNT(*) AS c FROM buffer_tombstones').get().c >= 2);
    db.close();
    env.advance(60 * 60 * 1000);
    const greet = codex.onHook(env.config, 'UserPromptSubmit', {
      hook_event_name: 'UserPromptSubmit', session_id: 's2', turn_id: '1', cwd: env.cwd, prompt: '星语'
    });
    assert.doesNotMatch(greet.hookSpecificOutput?.additionalContext || '', /蓝莓松饼|木头小帆船/);
  }

  // 1d. 兼容无 assistant_reply 列的旧库
  {
    const root = makeTemp(t);
    const db = new DatabaseSync(path.join(root, 'legacy.sqlite'));
    db.exec(`
      CREATE TABLE buffer_control (id INTEGER PRIMARY KEY, paused INTEGER, revoked INTEGER, auth_version INTEGER, byte_limit INTEGER, ttl_ms INTEGER, last_reject_reason TEXT, updated_at INTEGER);
      CREATE TABLE buffer_segments (segment_id INTEGER PRIMARY KEY, session TEXT, project TEXT, status TEXT, turn_count INTEGER, approx_tokens INTEGER, byte_size INTEGER, start_turn_id INTEGER, end_turn_id INTEGER, first_at INTEGER, last_at INTEGER, sealed_at INTEGER, seal_reason TEXT, permissions TEXT, auth_version INTEGER, revision INTEGER, expires_at INTEGER);
      CREATE TABLE buffer_turns (turn_id INTEGER PRIMARY KEY, seq INTEGER, receipt_digest TEXT, session TEXT, project TEXT, host TEXT, status TEXT, segment_id INTEGER, source_type TEXT, content TEXT, content_bytes INTEGER, approx_tokens INTEGER, turn_digest TEXT, permissions TEXT, auth_version INTEGER, created_at INTEGER, completed_at INTEGER, expires_at INTEGER);
      CREATE TABLE buffer_candidates (candidate_id INTEGER PRIMARY KEY, segment_id INTEGER, evidence_turn_ids TEXT, permissions TEXT);
      CREATE TABLE buffer_tombstones (kind TEXT, ref_id TEXT, deleted_at INTEGER, PRIMARY KEY(kind, ref_id));
      CREATE TABLE buffer_events (event_id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER, kind TEXT, reason TEXT);
    `);
    const perms = JSON.stringify({ localSave: true, proactiveMention: true, activeRecall: true, cloudReview: false, crossIdentityShare: true });
    db.prepare('INSERT INTO buffer_control VALUES (1,0,0,1,65536,86400000,NULL,1000)').run();
    db.prepare("INSERT INTO buffer_segments VALUES (1,'s1','p1','open',1,10,30,1,1,1000,1000,NULL,NULL,?,1,1,9999999)").run(perms);
    db.prepare("INSERT INTO buffer_turns VALUES (1,1,'d1','s1','p1','codex','completed',1,'observable','昨晚去看了海边烟花',30,10,'td1',?,1,1000,1000,9999999)").run(perms);
    assert.equal(buffer.applyBoundaryToBuffer(db, '海边烟花', 'mute', 2000), 1);
    assert.equal(buffer.deleteMatchingTarget(db, '海边烟花', 2000), 1);
    db.close();
  }
});

test('复审阻断2：工作/混合/超长含工作词回复被完整拦截，旧配置默认不隐式开启 saveReply/injectRecent', t => {
  const root = makeTemp(t);
  let now = Date.UTC(2026, 11, 14, 10, 0, 0);
  const cwd = path.join(root, 'home');

  // 2a. 工作回复与 240 字之后的混合工作回复均不得落盘
  const cfg = {
    directory: root,
    identity: 'work_reply_filter',
    enabled: true,
    tools: true,
    shortTermBuffer: { enabled: true, ttlHours: 72, injectRecent: true, saveReply: true },
    contextReview: { enabled: false },
    now: () => now
  };
  codex.onHook(cfg, 'UserPromptSubmit', {
    hook_event_name: 'UserPromptSubmit', session_id: 's1', turn_id: '1', cwd,
    prompt: '昨晚我在阳台上拼完了那艘木头小帆船'
  });
  codex.onHook(cfg, 'Stop', {
    hook_event_name: 'Stop', session_id: 's1', turn_id: '1', cwd,
    stop_hook_active: false,
    last_assistant_message: '项目数据库部署进度已更新，代号蓝莓松饼。'
  });
  const longMixed = '今天晚风很舒服呀，'.repeat(35) + '顺便项目接口重构和数据库脚本已经修好了。';
  codex.onHook(cfg, 'UserPromptSubmit', {
    hook_event_name: 'UserPromptSubmit', session_id: 's1', turn_id: '2', cwd,
    prompt: '今天在窗边吹了会儿晚风感觉挺放松的'
  });
  codex.onHook(cfg, 'Stop', {
    hook_event_name: 'Stop', session_id: 's1', turn_id: '2', cwd,
    stop_hook_active: false,
    last_assistant_message: longMixed
  });
  now += 60 * 60 * 1000;
  const greet = codex.onHook(cfg, 'UserPromptSubmit', {
    hook_event_name: 'UserPromptSubmit', session_id: 's2', turn_id: '1', cwd, prompt: '星语'
  });
  const ctx = greet.hookSpecificOutput?.additionalContext || '';
  assert.doesNotMatch(ctx, /蓝莓松饼|数据库|部署|接口重构/);
  assert.match(ctx, /全部仅含用户侧表达/);

  // 2b. 旧配置仅设置 shortTermBuffer: { enabled: true } 时，默认不保存助手回复也不注入近期背景
  const legacyCfg = {
    directory: root,
    identity: 'legacy_optin',
    enabled: true,
    tools: true,
    shortTermBuffer: { enabled: true },
    contextReview: { enabled: false },
    now: () => now
  };
  codex.onHook(legacyCfg, 'UserPromptSubmit', {
    hook_event_name: 'UserPromptSubmit', session_id: 'ls1', turn_id: '1', cwd,
    prompt: '今天买了一束向日葵插在桌边'
  });
  codex.onHook(legacyCfg, 'Stop', {
    hook_event_name: 'Stop', session_id: 'ls1', turn_id: '1', cwd,
    stop_hook_active: false,
    last_assistant_message: '向日葵摆在桌边肯定很有精神呀。'
  });
  const legacyDb = new DatabaseSync(path.join(root, 'identities', 'id-legacy_optin', 'memory.sqlite'));
  const savedRow = legacyDb.prepare('SELECT assistant_reply FROM buffer_turns').get();
  assert.equal(savedRow.assistant_reply, null);
  legacyDb.close();
  now += 60 * 60 * 1000;
  const legacyGreet = codex.onHook(legacyCfg, 'UserPromptSubmit', {
    hook_event_name: 'UserPromptSubmit', session_id: 'ls2', turn_id: '1', cwd, prompt: '星语'
  });
  assert.doesNotMatch(legacyGreet.hookSpecificOutput?.additionalContext || '', /向日葵/);
});

test('复审发现：时间线统一交错排序分页、部分回复逐条来源标注、零正文目录与预算容量降级', t => {
  const root = makeTemp(t);
  let now = Date.UTC(2026, 11, 14, 14, 0, 0);
  const cwd = path.join(root, 'home');
  const config = {
    directory: root,
    identity: 'unified_review',
    enabled: true,
    tools: true,
    time: true,
    shortTermBuffer: { enabled: true, ttlHours: 72, injectRecent: true, saveReply: true },
    contextReview: { enabled: false },
    now: () => now
  };

  // 1. 交错写入 memories 与 reviewed_events，验证 limit=1 统一时间排序与无重复无遗漏续页
  handle(config, { session: 'codex:s1', turn: '1', cwd, type: 'submit', text: '记住这段回忆：旧回忆甲，我们在溪边捡了第一颗白石子。' });
  handle(config, { session: 'codex:s1', turn: '1', cwd, type: 'finish', answered: true });
  const dbPath = path.join(root, 'identities', 'id-unified_review', 'memory.sqlite');
  now += 10_000;
  seedReviewedEvent(dbPath, {
    eventKey: 'ev-mid', title: '整理事件乙', summary: '我们在河岸放了纸灯',
    permissions: { localSave: true, proactiveMention: true, activeRecall: true, cloudReview: false, crossIdentityShare: true }, now
  });
  now += 10_000;
  handle(config, { session: 'codex:s1', turn: '2', cwd, type: 'submit', text: '记住这段回忆：旧回忆丙，我们在桥头看了落日。' });
  handle(config, { session: 'codex:s1', turn: '2', cwd, type: 'finish', answered: true });
  now += 10_000;
  seedReviewedEvent(dbPath, {
    eventKey: 'ev-newest', title: '最新整理事件丁', summary: '我们约好明天去看风车',
    permissions: { localSave: true, proactiveMention: true, activeRecall: true, cloudReview: false, crossIdentityShare: true }, now
  });
  // 同时写入 name 与 style 验证零正文目录不泄露 data.value
  now += 10_000;
  handle(config, { session: 'codex:s1', turn: '3', cwd, type: 'submit', text: '以后叫我小舟就好' });
  handle(config, { session: 'codex:s1', turn: '3', cwd, type: 'finish', answered: true });
  now += 10_000;
  handle(config, { session: 'codex:s1', turn: '4', cwd, type: 'submit', text: '我喜欢你聊天时语气自然' });
  handle(config, { session: 'codex:s1', turn: '4', cwd, type: 'finish', answered: true });

  const seenTitles = [];
  let offset = 0;
  for (let i = 0; i < 4; i++) {
    const page = lookup(config, { mode: 'timeline', limit: 1, offset });
    assert.equal(page.items.length, 1);
    seenTitles.push(page.items[0].title);
    assert.equal(page.hasMore, i < 3);
    if (i < 3) offset = page.nextOffset;
  }
  assert.deepEqual(seenTitles, ['最新整理事件丁', '旧回忆丙', '整理事件乙', '旧回忆甲']);

  // 验证双端工具返回时间线时包含下一页 offset 提示，末页无提示
  codex.onHook(config, 'UserPromptSubmit', {
    hook_event_name: 'UserPromptSubmit', session_id: 'tl-hint', turn_id: '1', cwd, prompt: '星语'
  });
  const tlFirst = codex.onHook(config, 'PostToolUse', {
    hook_event_name: 'PostToolUse', session_id: 'tl-hint', turn_id: '1', cwd,
    tool_name: 'mcp__lingmemory__recall', tool_use_id: 'call-tl-hint-1',
    tool_input: { mode: 'timeline', limit: 1, offset: 0 },
    tool_response: { content: [{ type: 'text', text: marker }] }
  });
  assert.match(tlFirst.hookSpecificOutput?.additionalContext || '', /offset=1/);
  const tlLast = codex.onHook(config, 'PostToolUse', {
    hook_event_name: 'PostToolUse', session_id: 'tl-hint', turn_id: '1', cwd,
    tool_name: 'mcp__lingmemory__recall', tool_use_id: 'call-tl-hint-2',
    tool_input: { mode: 'timeline', limit: 1, offset: 3 },
    tool_response: { content: [{ type: 'text', text: marker }] }
  });
  assert.doesNotMatch(tlLast.hookSpecificOutput?.additionalContext || '', /继续翻页/);

  // 2. 零正文目录：name 与 style 必须输出类别标签，绝不泄露「小舟」「自然」
  codex.onHook(config, 'UserPromptSubmit', {
    hook_event_name: 'UserPromptSubmit', session_id: 'cat-s', turn_id: '1', cwd, prompt: '星语'
  });
  const catOut = codex.onHook(config, 'PostToolUse', {
    hook_event_name: 'PostToolUse', session_id: 'cat-s', turn_id: '1', cwd,
    tool_name: 'mcp__lingmemory__recall', tool_use_id: 'call-cat-zero',
    tool_input: { mode: 'catalog' },
    tool_response: { content: [{ type: 'text', text: marker }] }
  });
  const catText = catOut.hookSpecificOutput?.additionalContext || '';
  assert.match(catText, /用户称呼/);
  assert.match(catText, /表达风格/);
  assert.doesNotMatch(catText, /小舟|自然/);

  // 3. 部分回复来源标注：一条有正常闲聊回复，一条代码块回复被过滤
  codex.onHook(config, 'UserPromptSubmit', {
    hook_event_name: 'UserPromptSubmit', session_id: 'mix-s', turn_id: '1', cwd,
    prompt: '下午在咖啡馆点了杯热拿铁听雨声'
  });
  codex.onHook(config, 'Stop', {
    hook_event_name: 'Stop', session_id: 'mix-s', turn_id: '1', cwd,
    stop_hook_active: false, last_assistant_message: '下雨天配热拿铁太舒服啦。'
  });
  now += 60_000;
  codex.onHook(config, 'UserPromptSubmit', {
    hook_event_name: 'UserPromptSubmit', session_id: 'mix-s', turn_id: '2', cwd,
    prompt: '刚顺手拍了张窗外雨滴的照片'
  });
  codex.onHook(config, 'Stop', {
    hook_event_name: 'Stop', session_id: 'mix-s', turn_id: '2', cwd,
    stop_hook_active: false, last_assistant_message: '```js\nconsole.log("filtered");\n```'
  });
  now += 60 * 60 * 1000;
  const mixGreet = codex.onHook(config, 'UserPromptSubmit', {
    hook_event_name: 'UserPromptSubmit', session_id: 'mix-s2', turn_id: '1', cwd, prompt: '星语'
  });
  const mixText = mixGreet.hookSpecificOutput?.additionalContext || '';
  assert.match(mixText, /部分轮次仅含用户侧表达、不含助手回复/);
  assert.match(mixText, /"来源":"双方简略记录"/);
  assert.match(mixText, /"来源":"仅用户侧"/);
  assert.match(mixText, /热拿铁太舒服啦/);
  assert.doesNotMatch(mixText, /console\.log/);

  // 4. 预算降级与满容量过期恢复
  const capRoot = makeTemp(t);
  let capNow = Date.UTC(2026, 11, 14, 15, 0, 0);
  const capCfg = {
    directory: capRoot,
    identity: 'cap_test',
    enabled: true,
    shortTermBuffer: { enabled: true, ttlHours: 2, byteLimit: 600, injectRecent: true, saveReply: true },
    now: () => capNow
  };
  const longChat = '今天下午在河堤边散步看到了成群白鹭飞过水面，'.repeat(8);
  handle(capCfg, { session: 'codex:c1', turn: '1', cwd, type: 'submit', text: longChat });
  handle(capCfg, { session: 'codex:c1', turn: '1', cwd, type: 'finish', answered: true, publicReply: '听起来画面好安静呀。' });
  const capDb = new DatabaseSync(path.join(capRoot, 'identities', 'id-cap_test', 'memory.sqlite'));
  // 单轮超限时应降级截断而非静默丢弃
  const degraded = buffer.getRecentContext(capDb, capCfg, { session: 'other', now: capNow, maxTokens: 140 });
  assert.ok(degraded);
  assert.equal(degraded.truncated, true);
  assert.match(degraded.text, /…/);
  // 容量满时拒绝新轮次
  const rejected = buffer.beginTurn(capDb, capCfg, {
    seq: 99, digest: 'dig-99', session: 'c2', project: 'p1', host: 'codex',
    raw: '今天晚上又在阳台上看到了好亮的月亮挂在树梢', plan: null, now: capNow
  });
  assert.equal(rejected.status, 'rejected');
  assert.equal(rejected.reason, 'byte_limit_exceeded');
  // 过期后自动清理并恢复写入
  capNow += 3 * 60 * 60 * 1000;
  const recovered = buffer.beginTurn(capDb, capCfg, {
    seq: 100, digest: 'dig-100', session: 'c2', project: 'p1', host: 'codex',
    raw: '今天晚上又在阳台上看到了好亮的月亮挂在树梢', plan: null, now: capNow
  });
  assert.equal(recovered.status, 'open');
  capDb.close();
});

test('Codex 真机故障回归：多行闲聊不误拦截、SessionEnd 同 session 复用可注入、recall 主动/自动检索近期经历', t => {
  const root = makeTemp(t);
  let now = Date.UTC(2026, 11, 14, 18, 0, 0);
  const cwd = path.join(root, 'home');
  const config = {
    directory: root,
    identity: 'codex_real_fixes',
    enabled: true,
    tools: true,
    time: true,
    shortTermBuffer: { enabled: true, ttlHours: 72, injectRecent: true, saveReply: true },
    contextReview: { enabled: false },
    personalityEvolution: { enabled: false },
    now: () => now
  };

  // 1. 多行闲聊（含 \n）及复制文本自带的零宽字符（\u200B/\uFEFF）不得被误判为 secret_or_unsafe_excluded
  codex.onHook(config, 'UserPromptSubmit', {
    hook_event_name: 'UserPromptSubmit', session_id: 'reused-sess', turn_id: '1', cwd,
    prompt: '\uFEFF昨晚我在阳台上拼了一艘木头小帆船\u200B\n还差一面帆没粘上'
  });
  codex.onHook(config, 'Stop', {
    hook_event_name: 'Stop', session_id: 'reused-sess', turn_id: '1', cwd,
    stop_hook_active: false, last_assistant_message: '等最后一面帆粘上肯定特别好看。'
  });
  // 触发 SessionEnd 封存分段并清理 recent_injections
  codex.onHook(config, 'SessionEnd', {
    hook_event_name: 'SessionEnd', session_id: 'reused-sess', cwd
  });

  // 2. 即使宿主复用同一 session_id，新开一轮叫「星语~」仍能收到刚才封存的近期背景
  now += 60_000;
  const greetAgain = codex.onHook(config, 'UserPromptSubmit', {
    hook_event_name: 'UserPromptSubmit', session_id: 'reused-sess', turn_id: '2', cwd,
    prompt: '星语~'
  });
  const greetCtx = greetAgain.hookSpecificOutput?.additionalContext || '';
  assert.match(greetCtx, /木头小帆船/);
  assert.match(greetCtx, /等最后一面帆粘上/);

  // 3. 主动调用 recall(query: '小帆船') 与自然追问「还记得我那艘小帆船吗」均可命中 72h 近期经历
  const toolHit = codex.onHook(config, 'PostToolUse', {
    hook_event_name: 'PostToolUse', session_id: 'reused-sess', turn_id: '2', cwd,
    tool_name: 'mcp__lingmemory__recall', tool_use_id: 'call-buf-clue',
    tool_input: { query: '小帆船' },
    tool_response: { content: [{ type: 'text', text: marker }] }
  });
  assert.match(toolHit.hookSpecificOutput?.additionalContext || '', /近期经历.*木头小帆船/s);

  now += 60_000;
  const autoFollow = codex.onHook(config, 'UserPromptSubmit', {
    hook_event_name: 'UserPromptSubmit', session_id: 'reused-sess', turn_id: '3', cwd,
    prompt: '还记得我那艘小帆船吗'
  });
  assert.match(autoFollow.hookSpecificOutput?.additionalContext || '', /近期经历.*木头小帆船/s);
});
