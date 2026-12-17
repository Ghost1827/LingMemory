'use strict';

// A real Codex app-server with an in-process, scripted Responses endpoint.
// Only run against a dedicated, manually reviewed test profile. No model keys.
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { DatabaseSync } = require('node:sqlite');
const { createInterface } = require('node:readline');
const assert = require('node:assert/strict');

const [, , cli, root] = process.argv;
assert.ok(cli && root && path.isAbsolute(cli) && path.isAbsolute(root));
const home = path.join(root, 'home');
const cwd = path.join(root, 'sandbox');
const config = fs.readFileSync(path.join(home, 'config.toml'), 'utf8');
assert.match(config, /^model_provider = "lingcheck"/m);
assert.match(config, /^base_url = "http:\/\/127\.0\.0\.1:1\/v1"/m);
assert.ok(!fs.existsSync(path.join(home, 'auth.json')));
const parent = path.join(home, 'plugins/data/agent-plugins');
const entries = fs.readdirSync(parent);
assert.equal(entries.length, 1);
const settings = JSON.parse(fs.readFileSync(path.join(parent, entries[0], 'settings.json'), 'utf8').replace(/^\uFEFF/, ''));
const compact = settings.shortTermBuffer?.recoverAfterCompact === true;
assert.equal(settings.identity, 'fiction');
assert.ok(settings.enabled === true && settings.tools === true);
function hasPendingName() {
  const file = path.join(parent, entries[0], 'identities/id-fiction/memory.sqlite');
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const hit = db.prepare("SELECT 1 FROM turns WHERE target='name.user' AND json_extract(candidate,'$.value')=?")
      .get('白帆');
    return Boolean(hit);
  } finally {
    db.close();
  }
}
const env = { ...process.env };
for (const key of Object.keys(env)) if (/^(OPENAI|CODEX)_|API_KEY|AUTH_TOKEN/i.test(key)) delete env[key];
Object.assign(env, { CODEX_HOME: home, HOME: home, USERPROFILE: home, HTTP_PROXY: 'http://127.0.0.1:1',
  HTTPS_PROXY: 'http://127.0.0.1:1', NO_PROXY: '127.0.0.1,localhost' });

let seq = 0;
let inputs = [], replies = [];
function tool(name, args) {
  const id = ++seq;
  return { type: 'function_call', namespace: 'mcp__lingmemory', name, id: 'fc_' + id,
    call_id: 'call_' + id, arguments: JSON.stringify(args) };
}

const server = http.createServer(async (req, res) => {
  if (req.url !== '/v1/responses' || req.method !== 'POST') return res.writeHead(404).end();
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const response = replies.shift();
  if (!response) return res.writeHead(400).end();
  if (response === 'wait-for-interrupt') return; // The client cancels this request.
  let data;
  try {
    data = JSON.parse(Buffer.concat(chunks).toString());
  } catch {
    return res.writeHead(400).end();
  }
  inputs.push(data.input.filter(i => i.role === 'developer').map(i => i.content.map(c => c.text).join('')).join('\n'));
  const id = 'resp_' + ++seq;
  const text = typeof response === 'string';
  const item = text ? { type: 'message', id: 'msg_' + seq, role: 'assistant', status: 'completed',
    content: [{ type: 'output_text', text: response, annotations: [] }] } : response;
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  function emit(type, fields) {
    res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...fields }) + '\n\n');
  }
  emit('response.created', { response: { id, status: 'in_progress', output: [] } });
  emit('response.output_item.added', { output_index: 0, item: { ...item, ...(text ? { content: [] } : { arguments: '' }) } });
  if (text) emit('response.output_text.delta', { output_index: 0, content_index: 0, item_id: item.id, delta: response });
  else emit('response.function_call_arguments.delta', { output_index: 0, item_id: item.id, delta: item.arguments });
  emit('response.output_item.done', { output_index: 0, item });
  emit('response.completed', { response: { id, status: 'completed', output: [item],
    usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110 } } });
  res.end();
});

async function run() {
  const url = 'http://127.0.0.1:' + server.address().port + '/v1';
  const child = spawn(cli, ['app-server', '--stdio', '-c', 'model_providers.lingcheck.base_url="' + url + '"'],
    { env, cwd, windowsHide: true, timeout: 60000 });
  const closed = once(child, 'close');
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  child.stderr.resume();
  const write = m => child.stdin.write(JSON.stringify(m) + '\n');
  const send = (method, id, params) => write({ method, id, params });
  let threadId, expectedTool, hooks;
  async function waitFor(match) {
    while (true) {
      const line = await lines.next();
      assert.ok(!line.done, 'Codex stopped before completing the test');
      const m = JSON.parse(line.value);
      if (m.error) throw Error(m.error.message);
      if (m.method && m.id != null) {
        const p = m.params;
        // Act only as the client for the exact, scripted fictional tool call.
        if (expectedTool && m.method === 'mcpServer/elicitation/request' && p.threadId === threadId &&
            p.serverName === 'lingmemory' && p._meta?.codex_approval_kind === 'mcp_tool_call' &&
            p._meta.tool_name === expectedTool.name && JSON.stringify(p._meta.tool_params) === expectedTool.arguments) {
          write({ id: m.id, result: { action: 'accept', content: {}, _meta: null } });
        } else {
          write({ id: m.id, error: { code: -32601, message: 'Unexpected client request' } });
        }
        continue;
      }
      if (m.method === 'hook/completed' && m.params.threadId === threadId) {
        assert.equal(m.params.run.status, 'completed', m.params.run.eventName);
        hooks.add(m.params.run.eventName);
      }
      if (match(m)) return m;
    }
  }
  async function rpc(method, params) {
    const id = ++seq;
    send(method, id, params);
    return (await waitFor(m => m.id === id)).result;
  }
  async function fresh() {
    threadId = (await rpc('thread/start', { cwd, ephemeral: true, sandbox: 'read-only' })).thread.id;
  }
  async function turn(text, ...responses) {
    inputs = [];
    replies = responses.slice();
    expectedTool = responses.find(r => r.type === 'function_call');
    hooks = new Set();
    const { turn } = await rpc('turn/start', { threadId, input: [{ type: 'text', text }] });
    const cancel = responses.includes('wait-for-interrupt');
    let interrupted = false;
    const final = await waitFor(m => {
      if (cancel && !interrupted && hooks.has('postToolUse')) {
        assert.ok(hasPendingName(), 'Expected a staged nickname before the interrupt');
        interrupted = true;
        send('turn/interrupt', ++seq, { threadId, turnId: turn.id });
      }
      return m.method === 'turn/completed' && m.params.turn.id === turn.id;
    });
    if (cancel) {
      assert.equal(final.params.turn.status, 'interrupted');
      if (!hooks.has('interrupt')) await waitFor(() => hooks.has('interrupt'));
      assert.ok(!hasPendingName(), 'Interrupt did not revoke the nickname');
      return;
    }
    assert.equal(final.params.turn.status, 'completed');
    assert.equal(replies.length, 0);
    assert.ok(hooks.has('userPromptSubmit') && hooks.has('stop'));
    if (expectedTool) assert.ok(hooks.has('postToolUse'));
    return inputs;
  }
  try {
    await rpc('initialize', { clientInfo: { name: 'lingcheck', version: '1' }, capabilities: { experimentalApi: true } });
    send('initialized');
    const review = (await rpc('hooks/list', { cwds: [cwd] })).data[0];
    assert.deepEqual(review.errors, []);
    assert.ok(review.hooks.length === (compact ? 6 : 5) && review.hooks.every(h =>
      h.pluginId === 'lingmemory@lingmemory-tools' && h.trustStatus === 'trusted'), 'Review test hooks in /hooks first');
    await fresh();
    if (compact) {
      assert.ok(review.hooks.some(h => h.eventName === 'postCompact'));
      await turn('昨天我在草地上放了一只蓝鲸风筝', '下次试试红丝带。');
      replies = ['临时摘要，聊过户外活动。'];
      hooks.clear();
      await rpc('thread/compact/start', { threadId });
      const completed = await waitFor(m => m.method === 'turn/completed' && m.params.threadId === threadId);
      assert.equal(completed.params.turn.status, 'completed');
      assert.ok(hooks.has('postCompact'), 'Expected a real PostCompact callback');
      const [workContext] = await turn('看看项目的测试日志', '检查完了。');
      assert.doesNotMatch(workContext, /本窗压缩前|蓝鲸风筝|红丝带/);
      const [hello] = await turn('喵', '嗯？');
      assert.match(hello, /本窗压缩前.*蓝鲸风筝.*红丝带/s);
      const [again] = await turn('喵', '嗨。');
      // Earlier developer messages may remain in the real host transcript.
      assert.ok(again.split('本窗压缩前').length - 1 <= 1);
      console.log('真实手动压缩、延迟接续与单次注入通过。回答由本机脚本提供。');
      return;
    }
    await turn('记住这段回忆：小港湾，我们用贝壳拼出船名。', '好。');
    await fresh();
    const [before, after] = await turn('以前我们说过贝壳的事，你还记得吗？', tool('recall', { query: '贝壳' }), '收到。');
    assert.ok(!before.includes('小港湾') && after.includes('小港湾') && after.includes('我们用贝壳拼出船名'));
    console.log('跨线程检索通过。首次请求没有片段，工具返回后出现片段。');
    await fresh();
    await turn('一起定个晚安暗号吧', '那晚安暗号就用「收帆」，好不好？');
    const [hint, accepted] = await turn('就这么说定啦', tool('propose', { value: '收帆' }), '说定了。');
    assert.ok(hint.includes('propose') && accepted.includes('已接收本轮候选'));
    await fresh();
    const [saved] = await turn('我们的晚安暗号是什么？', '收到。');
    assert.ok(saved.includes('收帆'));
    console.log('相邻轮次确认、工具补全、Stop 落库和新窗口召回通过。');
    await fresh();
    const [request] = await turn('我们定个观星暗号吧，你来想一个，简短的一句话就好。', '今晚，去捡星星吗？');
    assert.ok(!request.includes('收帆'));
    const [phraseHint, proposed] = await turn('就这么说定啦', tool('propose', { value: '今晚，去捡星星吗？' }), '说定了。');
    assert.ok(phraseHint.includes('propose') && proposed.includes('已接收本轮候选'));
    await fresh();
    const [stars] = await turn('你还记得我们的观星暗号吗？', '收到。');
    assert.ok(stars.includes('今晚,去捡星星吗?') && !stars.includes('收帆'));
    console.log('单句观星暗号重放通过，未混入晚安暗号。');
    await fresh();
    const [work, queried] = await turn('本项目有哪些约定？', tool('recall', { query: '贝壳' }), '收到。');
    assert.ok(!work.includes('小港湾') && !queried.includes('小港湾') && queried.includes('未找到相关资料'));
    console.log('工作线程无法读到同一身份的闲聊片段。');
    await fresh();
    await turn('给我想个昵称吧', '那我叫你白帆吧。');
    await turn('就这么叫我', tool('propose', { value: '白帆' }), 'wait-for-interrupt');
    await fresh();
    const [cancelled] = await turn('我的昵称是什么？', '收到。');
    assert.ok(!cancelled.includes('白帆'));
    console.log('候选提交后中断，后续线程没有收到该昵称。');
  } finally {
    child.stdin.end();
    await closed;
  }
}

server.listen(0, '127.0.0.1', () => {
  run().finally(() => { server.close(); server.closeAllConnections(); });
});
