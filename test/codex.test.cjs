'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { onHook, run } = require('../src/adapters/codex.cjs');
const { inspect } = require('..');

function fixture(t) {
  const temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), 'ling-hook-'));
  t.after(() => temp.remove());
  const config = { directory: temp.path, identity: 'fiction', timeZone: 'Asia/Shanghai' };
  const event = { session_id: 'first', turn_id: '1', cwd: temp.path };
  const hook = (name, args = {}) => onHook(config, name, { ...event, hook_event_name: name, ...args });
  const stop = args => hook('Stop', { last_assistant_message: '虚构回答', stop_hook_active: false, ...args });
  return { config, hook, event, stop };
}

test('Codex 提交时合并时间和资料，输出中没有用户原文、助手原文或凭证', t => {
  const { hook, stop, config } = fixture(t);
  const first = hook('UserPromptSubmit', { prompt: '以后叫我小舟' });
  assert.doesNotMatch(JSON.stringify(first), /小舟|以后叫/);
  assert.deepEqual(stop(), {});
  const other = hook('UserPromptSubmit', { session_id: 'other', prompt: '我的昵称是什么？' });
  const { hookEventName, additionalContext } = other.hookSpecificOutput;
  assert.equal(hookEventName, 'UserPromptSubmit');
  assert.match(additionalContext, /上次已完成闲聊.*\n.*历史资料/s);
  assert.match(additionalContext, /小舟/);
  assert.doesNotMatch(additionalContext, /虚构回答|我的昵称/);
  assert.deepEqual(Object.keys(other), ['hookSpecificOutput']);
  const assisted = hook('UserPromptSubmit', { turn_id: '2', prompt: '就这么叫我' });
  assert.doesNotMatch(JSON.stringify(assisted), /ticket|proposal|小舟/);
  stop({ turn_id: '2' });
  assert.equal(inspect(config).length, 1);
});

test('中断、会话结束、继续执行标记和空回答撤销候选', t => {
  const { hook, stop, config } = fixture(t);
  for (const [i, action] of [
    () => hook('Interrupt', { turn_id: '0' }),
    () => hook('SessionEnd', { turn_id: undefined, cwd: undefined }),
    () => stop({ turn_id: '2', stop_hook_active: true }),
    () => stop({ turn_id: '3', last_assistant_message: '  ' }),
    () => stop({ turn_id: '4', stop_hook_active: undefined })
  ].entries()) {
    const turn_id = String(i);
    const output = hook('UserPromptSubmit', { turn_id, prompt: '以后叫我小舟' });
    assert.doesNotMatch(output.hookSpecificOutput.additionalContext, /上次/);
    assert.deepEqual(action(), {});
    assert.deepEqual(stop({ turn_id }), {});
  }
  assert.deepEqual(inspect(config), []);
});

test('钩子拒绝事件错配、无轮次和子代理，禁用配置与无效输入不创建库', t => {
  const { config, event, hook } = fixture(t);
  const prompt = '以后叫我小舟';
  const name = 'UserPromptSubmit';
  for (const fields of [{ agent_id: 'child' }, { agent_type: 'subagent' }, { session_id: '' },
    { turn_id: undefined }, { hook_event_name: 'Stop' }]) {
    assert.deepEqual(hook(name, { prompt, ...fields }), {});
  }
  const raw = JSON.stringify({ ...event, hook_event_name: name, prompt });
  const settings = path.join(config.directory, 'settings.json');
  assert.deepEqual(run(config.directory, name, raw), {});
  fs.writeFileSync(settings, JSON.stringify({ identity: config.identity, enabled: false }));
  assert.deepEqual(run(config.directory, name, raw), {});
  fs.writeFileSync(settings, JSON.stringify({ identity: config.identity, enabled: true }));
  assert.deepEqual(run(config.directory, name, '{'), {});
  assert.deepEqual(fs.readdirSync(config.directory), ['settings.json']);
  assert.match(run(config.directory, name, raw).hookSpecificOutput.additionalContext, /本轮本地时间/);
});
