'use strict';

// Pass an absolute path to a native Codex executable or the npm CLI's codex.js.
// Both the local marketplace and the entire Codex home live inside a temporary directory.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { createInterface } = require('node:readline');
const { once } = require('node:events');
const assert = require('node:assert/strict');
const { stage } = require('../scripts/package.cjs');
const tools = !process.argv.includes('--lite');
const compact = process.argv.includes('--with-compact');
const story = '我们折的纸船又迷路了';
const reflection = { clause: '返程我总会绕去看那座旧桥', cue: '旧桥', note: '我想再听听那座桥的故事' };
const revised = { clause: '我绕去旧桥是为了看白鹭', cue: '旧桥', basis: '白鹭', note: '我想听听旧桥边的白鹭' };

const cli = process.argv[2];
assert.ok(cli && path.isAbsolute(cli) && fs.statSync(cli).isFile(), 'Expected an absolute Codex CLI path');
const [exe, ...prefix] = cli.endsWith('.js') ? [process.execPath, cli] : [cli];

async function discover(options) {
  const child = spawn(exe, [...prefix, 'app-server', '--stdio'], options);
  const closed = once(child, 'close');
  child.stderr.resume();
  const send = (method, id, params) => child.stdin.write(JSON.stringify({ method, id, params }) + '\n');
  const lines = createInterface({ input: child.stdout });
  let discovered;
  let threadId, recall, propose, moment, reflect;
  try {
    send('initialize', 1, { clientInfo: { name: 'lingmemory_test', version: '1' },
      capabilities: { experimentalApi: true } });
    for await (const line of lines) {
      const message = JSON.parse(line);
      if (message.error) throw new Error(message.error.message);
      if (message.id === 1) {
        send('initialized');
        send('hooks/list', 2, { cwds: [options.cwd] });
      }
      if (message.id === 2) {
        discovered = message.result.data[0];
        send('mcpServerStatus/list', 3, { detail: 'full' });
      }
      if (message.id === 3) {
        const server = message.result.data.find(item => item.name === 'lingmemory');
        if (!tools) {
          assert.equal(server, undefined);
          return discovered;
        }
        assert.deepEqual(Object.keys(server.tools).sort(), ['propose', 'recall']);
        send('thread/start', 4, { cwd: options.cwd, ephemeral: true });
      }
      if (message.id === 4) {
        threadId = message.result.thread.id;
        send('mcpServer/tool/call', 5, { threadId,
          server: 'lingmemory', tool: 'recall', arguments: { query: '贝壳' } });
      }
      if (message.id === 5) {
        recall = message.result;
        send('mcpServer/tool/call', 6, { threadId, server: 'lingmemory', tool: 'propose',
          arguments: { value: '收帆' } });
      }
      if (message.id === 6) {
        assert.ok(!recall.isError && !message.result.isError);
        propose = message.result;
        send('mcpServer/tool/call', 7, { threadId, server: 'lingmemory', tool: 'propose',
          arguments: { value: story } });
      }
      if (message.id === 7) {
        assert.ok(!message.result.isError);
        moment = message.result;
        return { ...discovered, recall, propose, moment };
      }
    }
    throw new Error('No hooks/list response');
  } finally {
    child.stdin.end();
    await closed;
  }
}

async function check(root) {
  const home = path.join(root, 'home');
  const market = path.join(root, 'market');
  const data = path.join(root, 'data');
  for (const dir of [home, data]) fs.mkdirSync(dir, { recursive: true });
  const name = stage(market, tools, { compact });
  const env = { ...process.env, CODEX_HOME: home, HOME: home, USERPROFILE: home };
  for (const k of Object.keys(env)) if (/API_KEY|AUTH_TOKEN/i.test(k)) delete env[k];
  const options = { env, cwd: root, windowsHide: true, timeout: 12000 };
  function install(...args) {
    const r = spawnSync(exe, [...prefix, 'plugin', ...args, '--json'], { ...options, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  }
  assert.equal(install('marketplace', 'add', market).marketplaceName, name);
  const { installedPath, pluginId } = install('add', 'lingmemory@' + name);
  assert.ok(installedPath.startsWith(home + path.sep));
  const { hooks, errors, recall, propose, moment } = await discover(options);
  assert.deepEqual(errors, []);
  const found = hooks.filter(h => h.pluginId === pluginId);
  const expected = ['interrupt', 'sessionEnd', 'stop', 'userPromptSubmit'];
  if (compact) {
    expected.push('postCompact');
    assert.equal(found.find(h => h.eventName === 'postCompact')?.matcher, '^(manual|auto)$');
  }
  if (tools) {
    expected.push('postToolUse');
    const matcher = new RegExp(found.find(h => h.eventName === 'postToolUse').matcher);
    assert.ok(matcher.test('mcp__lingmemory__recall') && matcher.test('mcp__lingmemory__propose') &&
      matcher.test('mcp__lingmemory__reflect') && !matcher.test('mcp__lingmemory__letter') &&
      !matcher.test('mcp__lingmemory__review') && !matcher.test('mcp__lingmemory__interpret') && !matcher.test('Bash'));
  }
  assert.deepEqual(found.map(h => h.eventName).sort(), expected.sort());
  assert.ok(found.every(h => h.trustStatus === 'untrusted'));
  console.log(`发现 ${found.length} 个未授信钩子。` + (tools ? '空白会话调通 recall 和 propose。' : '轻量版未注册 MCP 工具。'));

  fs.writeFileSync(path.join(data, 'settings.json'), JSON.stringify({
    enabled: true, identity: 'fiction', timeZone: 'Asia/Shanghai', tools
  }));
  const entry = path.join(installedPath, 'src', 'adapters', 'codex.cjs');
  function hook(event, session, args) {
    const input = { hook_event_name: event, session_id: session, cwd: path.join(root, session),
      turn_id: '1', ...args };
    const r = spawnSync(process.execPath, ['--permission', '--allow-fs-read=' + installedPath,
      '--allow-fs-read=' + data, '--allow-fs-write=' + data, entry, event], {
      ...options, env: { ...env, PLUGIN_DATA: data, PLUGIN_ROOT: installedPath },
      timeout: 3000, encoding: 'utf8', input: JSON.stringify(input)
    });
    assert.equal(r.status, 0);
    assert.equal(r.stderr, '');
    return JSON.parse(r.stdout);
  }
  if (compact) {
    const file = path.join(data, 'settings.json');
    const before = fs.readFileSync(file);
    fs.writeFileSync(file, JSON.stringify({ enabled: true, identity: 'compact_check', tools, time: false,
      shortTermBuffer: { enabled: true, injectRecent: true, recoverAfterCompact: true, saveReply: true } }));
    hook('UserPromptSubmit', 'window', { prompt: '昨晚我在草地上放了一只蓝鲸风筝' });
    hook('Stop', 'window', { last_assistant_message: '下回试试红丝带。', stop_hook_active: false });
    assert.deepEqual(hook('PostCompact', 'window', { trigger: 'auto' }), {});
    const work = hook('UserPromptSubmit', 'window', { turn_id: '2', prompt: '检查项目的测试日志' });
    const workText = work.hookSpecificOutput?.additionalContext || '';
    assert.doesNotMatch(workText, /蓝鲸风筝|红丝带|本窗压缩前/);
    if (tools) assert.match(workText, /当前项目/);
    else assert.equal(workText, '');
    const hello = hook('UserPromptSubmit', 'window', { turn_id: '3', prompt: '喵' });
    assert.match(hello.hookSpecificOutput.additionalContext, /本窗压缩前.*蓝鲸风筝.*红丝带/s);
    assert.deepEqual(hook('UserPromptSubmit', 'window', { turn_id: '4', prompt: '喵' }), {});
    hook('UserPromptSubmit', 'work', { prompt: '检查项目的测试日志' });
    hook('PostCompact', 'work', { trigger: 'auto' });
    const firstChat = hook('UserPromptSubmit', 'work', { turn_id: '2', prompt: '早安' });
    assert.match(firstChat.hookSpecificOutput.additionalContext, /近期跨窗口.*蓝鲸风筝/s);
    hook('UserPromptSubmit', 'window', { turn_id: '5', prompt: '以后叫你星帆' });
    hook('Stop', 'window', { turn_id: '5', last_assistant_message: '好呀。', stop_hook_active: false });
    hook('UserPromptSubmit', 'window', { turn_id: '6', prompt: '今天我折好了星光纸船，还差一面帆' });
    hook('Stop', 'window', { turn_id: '6', last_assistant_message: '风吹过树梢'.repeat(48), stop_hook_active: false });
    hook('PostCompact', 'window', { turn_id: '6', trigger: 'manual' });
    const named = hook('UserPromptSubmit', 'window', { turn_id: '7', prompt: '星帆，早安' });
    assert.match(named.hookSpecificOutput.additionalContext, /本窗压缩前.*仅用户侧.*星光纸船.*还差一面帆/s);
    assert.doesNotMatch(named.hookSpecificOutput.additionalContext, /风吹过树梢|蓝鲸风筝/);
    fs.writeFileSync(file, before);
    console.log('安装副本模拟自动与手动压缩、工作隔离、首次闲聊、带称呼问候和长回复降级通过。');
  }
  const first = hook('UserPromptSubmit', 'a', { prompt: '以后叫我星帆' });
  assert.match(first.hookSpecificOutput.additionalContext, /Asia\/Shanghai/);
  hook('Stop', 'a', { last_assistant_message: '好', stop_hook_active: false });
  const next = hook('UserPromptSubmit', 'b', { prompt: '我的昵称是什么？' });
  assert.match(next.hookSpecificOutput.additionalContext, /相隔.*星帆/s);
  hook('Interrupt', 'b');
  hook('SessionEnd', 'b');
  for (const [turn_id, prompt] of [
    ['2', '记住这段回忆：海灯节，我们给小船挂了彩灯。'],
    ['3', '记住这段回忆：小港湾，我们用贝壳拼出船名。关联回忆：海灯节。']
  ]) {
    hook('UserPromptSubmit', 'a', { turn_id, prompt });
    hook('Stop', 'a', { turn_id, last_assistant_message: '好', stop_hook_active: false });
  }
  const recalled = hook('UserPromptSubmit', 'c', { prompt: '回想一下：贝壳' });
  assert.match(recalled.hookSpecificOutput.additionalContext, /小港湾.*关联回忆.*海灯节/);
  console.log('已直接运行安装副本，模拟跨窗口昵称、线索检索和一层关联通过。');
  hook('UserPromptSubmit', 'boat', { prompt: story + '，给它取个名字吧' });
  hook('Stop', 'boat', { last_assistant_message: '那就叫它「离家出走」吧。', stop_hook_active: false });
  const remember = hook('UserPromptSubmit', 'boat', { turn_id: '2', prompt: '哈哈哈，这个以后可别忘了' });
  if (tools) {
    assert.match(remember.hookSpecificOutput.additionalContext, /propose.*上一轮用户/);
    const pending = hook('PostToolUse', 'boat', { turn_id: '2', tool_name: 'mcp__lingmemory__propose',
      tool_input: { value: story }, tool_use_id: 'moment', tool_response: moment });
    assert.match(pending.hookSpecificOutput.additionalContext, /已接收/);
  } else assert.doesNotMatch(remember.hookSpecificOutput.additionalContext, /propose/);
  hook('Stop', 'boat', { turn_id: '2', last_assistant_message: '好呀。', stop_hook_active: false });
  const boat = hook('UserPromptSubmit', 'another', { prompt: '你还记得那只纸船吗？' });
  assert.equal(boat.hookSpecificOutput.additionalContext.includes('离家出走'), tools);
  assert.equal(boat.hookSpecificOutput.additionalContext.includes(story), tools);
  console.log(tools ? '新线程按纸船找回名字和来历。' : '轻量版没有触发工具版的共同回忆写入。');
  hook('UserPromptSubmit', 'rain', { prompt: '咱们刚才把水洼看成了另一片天空，这个可别忘了' });
  hook('Stop', 'rain', { last_assistant_message: '好呀。', stop_hook_active: false });
  const rain = hook('UserPromptSubmit', 'rain-again', { prompt: '还记得那个水洼吗？' });
  assert.match(rain.hookSpecificOutput.additionalContext, /另一片天空.*咱们刚才把水洼看成了另一片天空/);
  console.log('同一句里讲述和确认的趣事已在新线程召回。');
  if (!tools) return;
  const ask = hook('UserPromptSubmit', 'd', { prompt: '那次的事我想不起来了。' });
  assert.doesNotMatch(ask.hookSpecificOutput.additionalContext, /小港湾|海灯节/);
  const lookup = hook('PostToolUse', 'd', { tool_name: 'mcp__lingmemory__recall',
    tool_use_id: 'lookup', tool_input: { query: '贝壳' }, tool_response: recall });
  assert.match(lookup.hookSpecificOutput.additionalContext, /小港湾.*海灯节/);
  hook('UserPromptSubmit', 'e', { prompt: '想个晚安暗号吧' });
  hook('Stop', 'e', { last_assistant_message: '那晚安暗号就用「收帆」，好不好？', stop_hook_active: false });
  const consent = hook('UserPromptSubmit', 'e', { turn_id: '2', prompt: '就这么说定啦' });
  assert.match(consent.hookSpecificOutput.additionalContext, /propose/);
  const submitted = hook('PostToolUse', 'e', { turn_id: '2', tool_name: 'mcp__lingmemory__propose',
    tool_use_id: 'submit', tool_input: { value: '收帆' }, tool_response: propose });
  assert.match(submitted.hookSpecificOutput.additionalContext, /已接收/);
  hook('Stop', 'e', { turn_id: '2', last_assistant_message: '好', stop_hook_active: false });
  const result = hook('UserPromptSubmit', 'f', { prompt: '晚安暗号是什么？' });
  assert.match(result.hookSpecificOutput.additionalContext, /收帆/);
  console.log('将实际 MCP 响应交给模拟 PostToolUse，主动查找和确认暗号均通过。');
  for (const [session, decision, save] of [
    ['praise', '好喜欢这句', false], ['echo', '好喜欢这句，就用「月亮醒了吗？」吧', true]
  ]) {
    hook('UserPromptSubmit', session, { prompt: '帮我想个观星暗号吧' });
    hook('Stop', session, { last_assistant_message: '「月亮醒了吗？」怎么样？', stop_hook_active: false });
    const decisionHook = hook('UserPromptSubmit', session, { turn_id: '2', prompt: decision });
    assert.doesNotMatch(decisionHook.hookSpecificOutput.additionalContext, /propose/);
    hook('Stop', session, { turn_id: '2', last_assistant_message: '好呀。', stop_hook_active: false });
    const fresh = hook('UserPromptSubmit', 'check-' + session, { prompt: '观星暗号是什么' });
    const content = fresh.hookSpecificOutput.additionalContext;
    assert.equal(content.includes('月亮醒了吗?'), save);
    assert.doesNotMatch(content, /收帆/);
  }
  console.log('仅夸赞未写入，明确复述后无需模型补全，新会话可取回观星暗号。');
  const disabled = hook('UserPromptSubmit', 'disabled', { prompt: reflection.clause });
  assert.doesNotMatch(disabled.hookSpecificOutput.additionalContext, /reflect/);
  fs.writeFileSync(path.join(data, 'settings.json'), JSON.stringify({
    enabled: true, identity: 'fiction', tools: true, initiative: true, consolidation: true, timeZone: 'Asia/Shanghai'
  }));
  const toolsServer = path.join(installedPath, 'src', 'adapters', 'tools.cjs');
  const callReflectTool = (args) => {
    const r = spawnSync(process.execPath, [toolsServer], {
      ...options, env: { ...env, PLUGIN_DATA: data },
      timeout: 3000, encoding: 'utf8',
      input: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'reflect', arguments: args } }) + '\n'
    });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout).result;
  };
  const room = hook('UserPromptSubmit', 'bridge', { prompt: reflection.clause });
  assert.match(room.hookSpecificOutput.additionalContext, /允许灵忆 reflect/);
  const resultNote = hook('PostToolUse', 'bridge', { tool_name: 'mcp__lingmemory__reflect',
    tool_input: reflection, tool_use_id: 'bridge', tool_response: callReflectTool(reflection) });
  assert.match(resultNote.hookSpecificOutput.additionalContext, /已接收/);
  hook('Stop', 'bridge', { last_assistant_message: '听起来这趟路挺有意思。', stop_hook_active: false });
  const nextNote = hook('UserPromptSubmit', 'bridge-next', { prompt: '我今天又走过旧桥了' });
  assert.match(nextNote.hookSpecificOutput.additionalContext, /主观印象.*我想再听听那座桥的故事/);
  assert.doesNotMatch(nextNote.hookSpecificOutput.additionalContext, /返程我总会/);
  assert.match(nextNote.hookSpecificOutput.additionalContext, /新旧细节自然相连/);
  console.log('开启主动印象和沉淀后，新线程收到当前短评及可选的修订提示。');
  const revisit = hook('UserPromptSubmit', 'bird', { prompt: revised.clause });
  assert.match(revisit.hookSpecificOutput.additionalContext, /basis.*桥的故事/s);
  const update = hook('PostToolUse', 'bird', { tool_name: 'mcp__lingmemory__reflect',
    tool_input: revised, tool_use_id: 'bird', tool_response: callReflectTool(revised) });
  assert.match(update.hookSpecificOutput.additionalContext, /已接收/);
  hook('Stop', 'bird', { last_assistant_message: '原来是去看白鹭呀。', stop_hook_active: false });
  const after = hook('UserPromptSubmit', 'bird-next', { prompt: '还记得那座旧桥吗？' });
  assert.match(after.hookSpecificOutput.additionalContext, /主观印象.*白鹭/);
  assert.doesNotMatch(after.hookSpecificOutput.additionalContext, /桥的故事|previous|evidenceId|长期主观印象|support/);
  console.log('根据新依据修订印象后，新线程只收到当前短评。');

  // Seed a separate fictional identity through the installed core with
  // a virtual clock, then run the installed adapter with its real clock.
  const engine = require(path.join(installedPath, 'src', 'index.cjs'));
  const settings = { enabled: true, identity: 'breeze', tools: true, initiative: true,
    consolidation: true, association: true, time: false };
  fs.writeFileSync(path.join(data, 'settings.json'), JSON.stringify(settings));
  const start = Date.now() - 180 * 86400000;
  const rooftop = [
    { clause: '我傍晚又溜去天台了', note: '我好奇天台有什么特别的' },
    { clause: '我在天台吹了一会儿口琴', note: '我想听听天台上的口琴声', basis: '口琴' },
    { clause: '我今天在天台等晚风', note: '我好奇天台的晚风会把口琴声送到多远', basis: '晚风' }
  ];
  for (const [i, args] of rooftop.entries()) {
    const config = { ...settings, directory: data, now: () => start + i * 86400000 };
    const ids = { session: 'seed', turn: String(i), cwd: root };
    engine.handle(config, { ...ids, type: 'submit', text: args.clause });
    assert.ok(engine.handleTool(config, { ...ids, type: 'reflect', cue: '天台', ...args }, '1').accepted);
    assert.ok(engine.handle(config, { ...ids, type: 'finish', answered: true }).saved);
  }
  assert.deepEqual(hook('UserPromptSubmit', 'breeze', { prompt: '今天的风好舒服呀' }), {});
  hook('Stop', 'breeze', { last_assistant_message: '嗯，吹一会儿吧。', stop_hook_active: false });
  const thought = hook('UserPromptSubmit', 'breeze', { turn_id: '2', prompt: '刚才想到什么啦？' });
  assert.match(thought.hookSpecificOutput.additionalContext, /完全可以略过.*主观联想.*口琴声/s);
  assert.deepEqual(hook('UserPromptSubmit', 'breeze', { turn_id: '3', prompt: '刚才想到什么啦？' }), {});
  console.log('模拟半年后的闲聊，单独提风没有注入，紧邻追问可取回一次天台短评。');
  const prompt = '晚风里传来了口琴声';
  assert.deepEqual(hook('UserPromptSubmit', 'rest', { prompt: '我好累，' + prompt }), {});
  const offered = hook('UserPromptSubmit', 'skip', { prompt });
  assert.match(offered.hookSpecificOutput.additionalContext, /主观联想.*天台/);
  hook('Stop', 'skip', { last_assistant_message: '好听呀。', stop_hook_active: false });
  const again = hook('UserPromptSubmit', 'mention', { prompt });
  assert.match(again.hookSpecificOutput.additionalContext, /主观联想.*天台/);
  hook('Stop', 'mention', { last_assistant_message: '想起天台上的口琴了。', stop_hook_active: false });
  assert.deepEqual(hook('UserPromptSubmit', 'different', { prompt }), {});
  const invited = hook('UserPromptSubmit', 'invite', { prompt: '今天很累，想再听听口琴的故事。' });
  assert.match(invited.hookSpecificOutput.additionalContext, /主观联想.*天台/);
  console.log('略过和提起分别处理，换窗口不会主动重复，明确邀聊仍能带出天台。');
  hook('UserPromptSubmit', 'correct', { prompt: '我听错了，天台那不是口琴，是手风琴。' });
  hook('Stop', 'correct', { last_assistant_message: '原来是手风琴。', stop_hook_active: false });
  const fixed = hook('UserPromptSubmit', 'fixed', { prompt: '还记得天台吗？' });
  assert.match(fixed.hookSpecificOutput.additionalContext, /长期主观印象.*手风琴/);
  assert.doesNotMatch(fixed.hookSpecificOutput.additionalContext, /口琴/);
  assert.deepEqual(hook('UserPromptSubmit', 'no-old', { prompt: '口琴让你想起什么？' }), {});
  console.log('更正乐器后，换窗口按原场景取回新细节，旧词不再引出这段联想。');
  assert.equal(engine.buildTurnContext, undefined);
  fs.writeFileSync(path.join(data, 'settings.json'), JSON.stringify({
    enabled: true, identity: 'recent_codex', tools: true, time: true,
    shortTermBuffer: { enabled: true, ttlHours: 72, injectRecent: true, saveReply: true }
  }));
  hook('UserPromptSubmit', 'recent-a', { prompt: '今晚我在书桌前泡了一杯热可可，准备明天继续写故事' });
  hook('Stop', 'recent-a', { last_assistant_message: '热可可配故事真惬意呀。', stop_hook_active: false });
  const recentNext = hook('UserPromptSubmit', 'recent-b', { prompt: '早安呀' });
  assert.match(recentNext.hookSpecificOutput.additionalContext, /热可可/);
  assert.match(recentNext.hookSpecificOutput.additionalContext, /双方简略记录/);
  console.log('72h 近期经历跨窗口自然衔接，且未导出失效的 buildTurnContext。');
}

const temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), 'ling-cli-'));
check(temp.path).finally(() => temp.remove());
