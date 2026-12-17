'use strict';

// Scripted dialogue, virtual time and a disposable identity. No model call.
const assert = require('node:assert/strict');
const { mkdtempDisposableSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { handle, handleTool, inspect, forget } = require('..');
const { onHook } = require('../src/adapters/codex.cjs');

const room = mkdtempDisposableSync(join(tmpdir(), 'ling-rooftop-'));
try {
  let day = 0;
  const config = { directory: room.path, identity: 'fiction', tools: true, initiative: true,
    consolidation: true, association: true, now: () => Date.UTC(2026, 0, 1) + day * 86400000 };
  const window = () => ({ session: 'window-' + day, turn: '1', cwd: room.path });
  const cue = '天台';
  function visit(offset, clause, note, basis) {
    day = offset;
    const ids = window();
    const prompt = handle(config, { ...ids, type: 'submit', text: clause });
    assert.equal(prompt.canReflect, true);
    if (basis) assert.equal(prompt.canRevise, true);
    assert.equal(handleTool(config, { ...ids, type: 'reflect', clause, cue, note, basis }, '1').accepted, true);
    assert.equal(handle(config, { ...ids, type: 'finish', answered: true }).saved, true);
    const [row] = inspect(config);
    console.log('第' + (day + 1) + '天', clause);
    console.log(row.consolidatedAt == null ? '  暂留' : '  沉淀', row.value);
  }
  visit(0, '我傍晚又溜去天台了', '我好奇天台有什么特别的');
  visit(4, '我在天台吹了一会儿口琴', '我想听听天台上的口琴声', '口琴');
  visit(15, '我今天在天台等晚风', '我好奇天台的晚风会把口琴声送到多远', '晚风');
  day += 180;
  const ask = () => handle(config, { ...window(), type: 'submit', text: '我又爬上天台啦' }).items;
  const [impression] = ask();
  assert.match(impression.topic, /长期主观印象.*未经用户确认/);
  assert.equal(impression.note, '我好奇天台的晚风会把口琴声送到多远');
  console.log('半年后换个窗口，说「我又爬上天台啦」', impression);
  day++;
  const ids = window();
  const quiet = handle(config, { ...ids, type: 'submit', text: '今天的风好舒服呀' });
  assert.equal(quiet.association, 'quiet');
  assert.deepEqual(quiet.items, []);
  assert.equal(quiet.context, '');
  console.log('只说「今天的风好舒服呀」，联想留在本机，模型收到的记忆', quiet.items);
  handle(config, { ...ids, type: 'finish', answered: true });
  const next = handle(config, { ...ids, turn: '2', type: 'submit', text: '刚才想到什么啦？' });
  assert.equal(next.association, 'optional');
  assert.equal(next.items[0].note, impression.note);
  console.log('紧接着问「刚才想到什么啦？」，模型可以参考', next.items[0]);
  const both = handle(config, { ...ids, turn: '3', type: 'submit', text: '晚风里传来了口琴声' });
  assert.equal(both.association, 'optional');
  console.log('晚风和口琴同时出现，也可以自然地提起。');
  function chat(session_id, prompt, reply) {
    const ids = { session_id, turn_id: '1', cwd: room.path };
    const output = onHook(config, 'UserPromptSubmit', { ...ids, hook_event_name: 'UserPromptSubmit', prompt });
    const offered = output.hookSpecificOutput?.additionalContext?.includes('主观联想') ?? false;
    console.log('「' + prompt + '」', offered ? '可以提起天台' : '没有带出天台');
    onHook(config, 'Stop', { ...ids, hook_event_name: 'Stop', last_assistant_message: reply, stop_hook_active: false });
    return offered;
  }
  const scene = '晚风里传来了口琴声';
  assert.equal(chat('rest', '我有点累，' + scene, '陪你听一会儿。'), false);
  assert.equal(chat('listen', scene, '听起来很悠扬呢。'), true);
  assert.equal(chat('talk', scene, '我想起天台上的口琴了。'), true);
  assert.equal(chat('elsewhere', scene, '嗯，听见了。'), false);
  assert.equal(chat('invite', '今天很累，想再听听口琴的故事。', '好呀。'), true);
  day += 7;
  assert.equal(chat('later', scene, '好听呀。'), true);
  assert.equal(forget(config, inspect(config)[0]), true);
  day++;
  assert.deepEqual(ask(), []);
  console.log('本机删除后再聊起天台，没有带回旧短评。');
} finally {
  room.remove();
}
