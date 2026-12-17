'use strict';

// Simulated host events with real packaged hook and MCP processes.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { stageAgyMemory, stage } = require('../scripts/package.cjs');

function check(root) {
  const plugin = stageAgyMemory(root);
  stage(root, true);
  const cx = path.join(root, 'plugins/lingmemory');
  // Verify paused/removed modules are excluded from daily packaged bundles.
  for (const absent of ['scheduler', 'journal', 'traits', 'evolution', 'interpretation', 'context-budget', 'dialogue', 'postbox', 'scenes']) {
    assert.equal(fs.existsSync(path.join(plugin, 'src', absent + '.cjs')), false, `agy bundle should exclude ${absent}`);
    assert.equal(fs.existsSync(path.join(cx, 'src', absent + '.cjs')), false, `codex bundle should exclude ${absent}`);
  }
  // Verify buildTurnContext is not exported in packaged bundles.
  assert.equal(require(path.join(plugin, 'src/index.cjs')).buildTurnContext, undefined);
  assert.equal(require(path.join(cx, 'src/index.cjs')).buildTurnContext, undefined);

  const data = path.join(root, 'fiction');
  fs.mkdirSync(data);
  // Daily minimal config: initiative OFF, no optional add-ons!
  const east = {
    enabled: true, identity: 'east', tools: true, initiative: false,
    shortTermBuffer: { enabled: true, ttlHours: 72, injectRecent: true },
    directory: data
  };
  const west = {
    enabled: true, identity: 'west', tools: true, initiative: false,
    shortTermBuffer: { enabled: true, ttlHours: 72, injectRecent: true, saveReply: true },
    directory: data
  };
  fs.writeFileSync(path.join(plugin, 'settings.json'), JSON.stringify(east));
  fs.writeFileSync(path.join(data, 'settings.json'), JSON.stringify(west));
  const hooks = require(path.join(plugin, 'hooks.json')).lingmemory;
  const server = require(path.join(plugin, 'mcp_config.json')).mcpServers.lingmemory;
  const node = (args, input) => {
    const result = spawnSync(process.execPath, ['--permission', '--allow-fs-read=' + root, '--allow-fs-write=' + root, ...args], {
      cwd: root, input: JSON.stringify(input) + '\n', encoding: 'utf8', timeout: 4000, windowsHide: true,
      env: { ...process.env, PLUGIN_DATA: data, HOME: root, USERPROFILE: root }
    });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const rpcRaw = (method, params) => node(server.args, { jsonrpc: '2.0', id: 1, method, params });
  const rpc = (method, params) => rpcRaw(method, params).result;
  assert.ok(server.eager);
  // With initiative OFF, Antigravity tools/list advertises ONLY ['recall'] (no reflect/review/interpret/letter/propose)!
  assert.deepEqual(rpc('tools/list').tools.map(t => t.name).sort(), ['recall']);
  for (const blocked of [
    { name: 'reflect', arguments: { clause: '今天风很轻柔呀', cue: '今天', note: '我想记下今天轻柔的风' } },
    { name: 'review', arguments: { decision: 'adopt_trial' } },
    { name: 'interpret', arguments: { action: 'observe', note: '我注意到今天风很轻' } },
    { name: 'letter', arguments: { body: '别偷吃松鼠留给晚霞的栗子呀！' } }
  ]) {
    assert.ok(rpcRaw('tools/call', blocked).error, `tool ${blocked.name} must be rejected when disabled`);
  }
  const postMatcher = new RegExp(hooks.PostToolUse[0].matcher);
  assert.ok(postMatcher.test('call_mcp_tool') && postMatcher.test('mcp_lingmemory_lingmemory_recall'));
  assert.equal(postMatcher.test('mcp_lingmemory_lingmemory_letter'), false);
  assert.equal(postMatcher.test('mcp_lingmemory_lingmemory_review'), false);
  assert.equal(postMatcher.test('mcp_lingmemory_lingmemory_interpret'), false);

  const hook = (event, conversationId, lastUserInput, extra = {}) => {
    const entry = hooks[event][0];
    const cmd = (entry.hooks?.[0] || entry).command.match(/^"([^"]+)" "([^"]+)" (\w+)$/);
    assert.equal(path.resolve(cmd[1]), process.execPath);
    assert.equal(cmd[3], event);
    return node([cmd[2], event], {
      hookEventName: event, conversationId, rootConversationId: conversationId,
      lastUserInput, cwd: '', initialNumSteps: 1, invocationNum: 0, ...extra
    });
  };
  const stop = (id, prompt) => hook('Stop', id, prompt, {
    executionNum: 0, fullyIdle: true, continuationActive: false, terminationReason: 'NO_TOOL_CALL'
  });
  const codex = (event, id, extra) => node([path.join(cx, 'src/adapters/codex.cjs'), event],
    { hook_event_name: event, session_id: id, turn_id: '1', cwd: root, ...extra });

  // 1. Cross-window recent context (72h buffer) + identity isolation + zero scheduler_state (no optional add-ons!)
  const recentPrompt = '昨晚我在露台上泡了一杯热桂花茶，打算明天再接着喝';
  hook('PreInvocation', 'recent-a', recentPrompt);
  stop('recent-a', recentPrompt);
  const agyNext = JSON.stringify(hook('PreInvocation', 'recent-b', '早安呀'));
  assert.match(agyNext, /热桂花茶/);
  assert.match(agyNext, /仅用户侧/);
  assert.doesNotMatch(JSON.stringify(codex('UserPromptSubmit', 'west-check', { prompt: '早安呀' })), /热桂花茶/);

  const eastDb = new DatabaseSync(path.join(data, 'identities', 'id-east', 'memory.sqlite'));
  try {
    assert.equal(eastDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='scheduler_state'").get(), undefined);
  } finally {
    eastDb.close();
  }

  // 2. Long-term memory + greeting read-only recall (catalog & timeline)
  const memPrompt = '记住这段回忆：纸灯渡口，我们在岸边放了三盏纸灯。';
  hook('PreInvocation', 'mem-a', memPrompt);
  stop('mem-a', memPrompt);

  hook('PreInvocation', 'greet', '你好');
  const catArgs = { mode: 'catalog' };
  const catReceipt = rpc('tools/call', { name: 'recall', arguments: catArgs }).content[0].text;
  const catRes = hook('PostToolUse', 'greet', '你好', {
    stepIdx: 2,
    toolCall: { id: 'cat-1', name: 'call_mcp_tool', args: { ServerName: 'lingmemory_lingmemory', ToolName: 'recall', Arguments: JSON.stringify(catArgs) } },
    result: catReceipt
  });
  assert.match(catRes.overwriteResult, /纸灯渡口/);
  assert.doesNotMatch(catRes.overwriteResult, /三盏纸灯/);
  stop('greet', '你好');

  // 3. Mute, noShare, and two-step forget
  const noSharePrompt = '别把纸灯渡口的事说出去';
  hook('PreInvocation', 'ns-1', noSharePrompt);
  stop('ns-1', noSharePrompt);
  assert.match(JSON.stringify(hook('PreInvocation', 'ns-2', '回想一下：纸灯渡口')), /禁止跨身份分享/);

  const mutePrompt = '先别提纸灯渡口了';
  hook('PreInvocation', 'mute-1', mutePrompt);
  stop('mute-1', mutePrompt);
  assert.doesNotMatch(JSON.stringify(hook('PreInvocation', 'mute-2', '又想到纸灯渡口了')), /三盏纸灯/);

  const forget1 = '忘掉纸灯渡口那件事';
  hook('PreInvocation', 'fg-1', forget1, { initialNumSteps: 1 });
  stop('fg-1', forget1);
  const forget2 = '确认忘掉纸灯渡口';
  hook('PreInvocation', 'fg-1', forget2, { initialNumSteps: 2 });
  stop('fg-1', forget2);
  assert.doesNotMatch(JSON.stringify(hook('PreInvocation', 'fg-2', '回想一下：纸灯渡口')), /三盏纸灯/);

  console.log('隔离打包副本和 MCP 进程通过。已验证无附加功能独立运行、关闭主动印象零 reflect 暴露、零空写调度表、无失效导出、问候只读、跨窗近期衔接、身份隔离、静默、禁分享与遗忘。');
}

const tmp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), 'ling-agy-'));
try { check(tmp.path); } finally { tmp.remove(); }
