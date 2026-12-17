'use strict';

const path = require('node:path');
const { readFileSync } = require('node:fs');
const { handle, handleTool } = require('../index.cjs');
const { offer, phraseFingerprint, quotedChoice } = require('../formation.cjs');
const { clean, personalValue } = require('../policy.cjs');
const { titleFromReply, acknowledgment } = require('../moments.cjs');
const diagnostics = require('../diagnostics.cjs');

function optionalModule(specifier) {
  try {
    return require(specifier);
  } catch (err) {
    if (err && err.code === 'MODULE_NOT_FOUND' && typeof err.message === 'string' && err.message.includes(specifier)) {
      return null;
    }
    throw err;
  }
}

function pausedToolEnabled(config, type) {
  if (type === 'letter') return config.postbox?.enabled === true && config.postbox?.dialogue === true;
  return true;
}

function guidance(result) {
  if (result.daily) return '这段细节只供参考。不必说明如何想起或播报记忆状态。自然回应眼前的话，也可以完全略过。';
  if (result.association === 'optional') {
    return '下面仅是助手自己的联想。先回应眼前的话，是否提起由你判断，完全可以略过。不要把联想说成用户的事实或共同经历。';
  }
  const reflect = result.canRevise ?
    '本轮允许灵忆 reflect。仅在新细节改变了原印象时，沿用原 cue，另用 basis 写出同一原句中的新线索，并在新短评中包含它。没有新依据就跳过。请勿给用户下结论。' +
    (result.canConsolidate ? '若新旧细节自然相连，可把仍有意义的旧细节和新发现写进同一句短评。不要勉强拼凑或沿用已被纠正的内容。' : '') : result.canReflect ?
    '本轮允许灵忆 reflect。想一想有没有下次还想接着聊的小细节，随口的趣事也值得记，不必等用户提醒或打断聊天。用本轮用户的一小句原话核对线索，去掉句尾表情，只写自己的简短印象。略过私密倾诉、人物判断、偏好和关系，没合适的就跳过。除非用户在核对记忆，直接聊眼前的话，不用宣布记了什么。' : '';
  if (!result.toolScope) return reflect;
  const target = result.proposal?.target;
  if (target) {
    if (result.proposal.fromUser && target.startsWith('episode.')) {
      return '用户想记下刚才的一件共同趣事。仅在所指唯一时，用灵忆 propose 逐字提交上一轮用户描述事情的短句。' +
        '去掉开头的笑声、引号、句末标点和后面的取名请求。不要加上助手给的名字或改写内容。含糊时跳过，回答结束才会尝试保存。';
    }
    if (target.startsWith('style.')) {
      return '用户可能想延续刚才的说话方式。仅在前后文吻合且确实喜欢这种方式时，用灵忆 propose 提交风格词「' +
        target.slice('style.'.length) + '」。指代不明时跳过。';
    }
    const field = {
      name: '昵称（去掉引号）', phrase: '暗号的值（去掉外层引号或加粗标记，保留暗号本身的标点）',
      episode: '上一句共同玩笑的完整短句（去掉引号和句末标点）'
    }[target.split('.')[0]];
    return '本轮用户在确认上一轮的提议。仅在所指唯一且明确时，用灵忆 propose 补全' + field +
      '，逐字取自上一条回复。含糊时跳过，不要自行猜测。正常回答结束时才会尝试保存。';
  }
  const scope = result.toolScope === 'chat' ? '闲聊' : '当前项目';
  return '若理解本轮确实需要过去的' + scope + '背景且现有资料不足，可用灵忆 recall 查询短线索。没有依据时不要编造。' + reflect;
}

function postTool(config, ids, input) {
  const track = diagnostics.enabled(config);
  const toolsMod = optionalModule('./tools.cjs');
  if (!toolsMod) return {};
  const { marker, validArgs } = toolsMod;
  const type = input.tool_name === 'mcp__lingmemory__recall' ? 'search' :
    input.tool_name === 'mcp__lingmemory__letter' ? 'letter' :
    input.tool_name === 'mcp__lingmemory__propose' ? 'propose' :
    input.tool_name === 'mcp__lingmemory__reflect' ? 'reflect' : null;
  const response = input.tool_response;
  if (!type || config.tools !== true || !input.tool_use_id || response?.isError ||
      response?.content?.length !== 1 || response.content[0]?.type !== 'text' ||
      response.content[0].text !== marker) {
    if (track) {
      const reason = !type ? 'non_memory_tool' : config.tools !== true ? 'tools_disabled'
        : !input.tool_use_id ? 'missing_tool_use_id' : response?.isError ? 'tool_error' : 'invalid_receipt';
      diagnostics.emit(config, { host: 'codex', event: 'PostToolUse', hostEvent: { status: 'skipped', reason } });
    }
    return {};
  }
  const isPaused = type === 'letter';
  const args = input.tool_input;
  if (!validArgs(type === 'search' ? 'recall' : type, args, { allowPaused: isPaused })) {
    if (track) {
      diagnostics.emit(config, { host: 'codex', event: 'PostToolUse', hostEvent: { status: 'skipped', reason: 'invalid_args' } });
    }
    return {};
  }
  if (isPaused && !pausedToolEnabled(config, type)) {
    return { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: '本轮未接收这句，不要重试。' } };
  }
  const payload = type === 'letter' ? { body: args.body } : type === 'search' ? { mode: args.mode, query: args.query, category: args.category, limit: args.limit, offset: args.offset } : type === 'reflect' ?
    { clause: args.clause, cue: args.cue, note: args.note, basis: args.basis } : { value: args.value };
  const coreCfg = track ? { ...config, onDiagnostic: undefined } : config;
  const result = handleTool(coreCfg, { ...ids, type, ...payload }, input.tool_use_id);
  let additionalContext;
  if (type === 'letter') {
    additionalContext = result.accepted ? '已暂存本轮短笺。正常结束才会尝试投递，不要播报。' : '本轮未接收这句，不要重试。';
  } else if (type === 'search') {
    additionalContext = result.budgetExceeded ? '本轮记忆预算不足。' : result.context || (result.items || result.entries ? '灵忆未找到相关资料。' : '本轮无法查询灵忆。');
  } else {
    additionalContext = result.accepted ? '已接收本轮候选，尚未写入。除非用户在核对记忆，请继续自然聊天，不播报保存过程。' : '未接收候选，请勿声称已记住。';
  }
  if (track && result.diagnostic) {
    diagnostics.emit(config, {
      ...result.diagnostic,
      host: 'codex',
      event: 'PostToolUse',
      delivery: {
        status: additionalContext ? 'provided' : 'empty',
        channel: 'PostToolUse',
        hasMemory: Boolean(result.items?.length),
        hasGuidance: Boolean(additionalContext && !result.items?.length),
        reason: result.items?.length ? 'tool_memory_provided' : 'tool_notice_provided'
      }
    });
  }
  return { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext } };
}

// Only an explicit opt-in permits a final public reply. Never read transcript paths.
function onHook(config, name, input) {
  const track = diagnostics.enabled(config);
  if (name !== input?.hook_event_name || input.agent_id || input.agent_type ||
      typeof input.session_id !== 'string' || !input.session_id.trim()) {
    if (track) {
      const reason = name !== input?.hook_event_name ? 'event_mismatch'
        : (input?.agent_id || input?.agent_type) ? 'subagent' : 'invalid_session';
      diagnostics.emit(config, { host: 'codex', event: name || 'unknown', hostEvent: { status: 'skipped', reason } });
    }
    return {};
  }
  const coreCfg = track ? { ...config, onDiagnostic: undefined } : config;
  const ids = { session: 'codex:' + input.session_id, cwd: input.cwd, turn: input.turn_id };
  switch (name) {
    case 'PostCompact':
      if (input.trigger === 'manual' || input.trigger === 'auto') {
        handle(coreCfg, { ...ids, type: 'compact' });
      }
      break;
    case 'UserPromptSubmit': {
      const box = config.postbox;
      const postboxMod = box?.enabled === true && !box.dialogue ? optionalModule('../postbox.cjs') : null;
      const paired = Boolean(postboxMod) && config.enabled !== false && box?.enabled === true && box.identity === config.identity &&
        typeof config.identity === 'string' && /^[a-z][a-z0-9_-]{0,47}$/.test(config.identity) &&
        typeof ids.cwd === 'string' && path.isAbsolute(ids.cwd);
      const sending = paired && typeof input.prompt === 'string' && /^寄出纸条[：:]/.test(input.prompt);
      const renderSubmit = result => {
        const message = paired ? postboxMod.exchange(box, 'codex', [input.session_id, input.turn_id], input.prompt) : result.dialogue;
        const restraint = result.avoidRetelling ? '这段印象最近已经提过。接着聊眼前的新内容，不用再讲一遍旧事。' : '';
        return [result.time?.context, guidance(result), restraint, result.recentContext, result.context,
          message || (sending ? '本轮未确认寄出纸条。' : '')];
      };
      const result = handle({ ...coreCfg, renderSubmit }, { ...ids, type: 'submit', text: sending ? '' : input.prompt });
      const additionalContext = result.hostContext;
      if (track && result.diagnostic) {
        diagnostics.emit(config, {
          ...result.diagnostic,
          host: 'codex',
          event: name,
          delivery: {
            status: additionalContext ? 'provided' : 'empty',
            channel: 'additionalContext',
            hasMemory: Boolean(result.items?.length),
            hasGuidance: Boolean(guidance(result) || result.avoidRetelling || result.dialogue),
            reason: result.items?.length ? 'memory_provided' : additionalContext ? 'context_only' : 'no_delivery'
          }
        });
      }
      if (additionalContext) return { hookSpecificOutput: { hookEventName: name, additionalContext } };
      break;
    }
    case 'Stop': {
      const answered = input.stop_hook_active === false &&
        typeof input.last_assistant_message === 'string' && !!input.last_assistant_message.trim();
      const suggestion = answered && config.tools === true ? offer(input.last_assistant_message) : undefined;
      const reply = answered && config.tools === true ? clean(input.last_assistant_message) : '';
      const casualReply = personalValue(reply) && !/抱歉|做不到|无法|不能|没法|拒绝|我不|不了|或者|还是/.test(reply);
      const phraseHash = casualReply && !suggestion ? phraseFingerprint(reply) : undefined;
      const quoted = casualReply && !suggestion ? quotedChoice(reply) : undefined;
      const momentTitle = casualReply && !suggestion ? titleFromReply(reply) : undefined;
      const acknowledged = casualReply && acknowledgment(reply);
      // Merely echoing the user's two details does not mention the older
      // scene. Run the comparison locally, never store the reply.
      const mentions = answered && config.association === true ? (cue, details) => {
        const text = clean(input.last_assistant_message.replace(/[\r\n]+/g, '。'));
        return text.split(/[。!?;]/).some(sentence => sentence.includes(cue) &&
          details.some(word => sentence.includes(word)));
      } : undefined;
      const checkReply = answered && track ? terms => {
        const text = input.last_assistant_message.normalize('NFKC');
        return Array.isArray(terms) && terms.some(term => typeof term === 'string' && term.length >= 2 && text.includes(term));
      } : undefined;
      const saveReply = config.shortTermBuffer?.enabled === true && config.shortTermBuffer.saveReply === true;
      const res = handle(coreCfg, { ...ids, type: 'finish', answered, publicReply: saveReply ? input.last_assistant_message : undefined, offer: suggestion, casualReply,
        phraseHash, quoted, momentTitle, acknowledged, mentions, checkReply });
      if (track && res.diagnostic) {
        const compReason = answered ? 'normal_stop'
          : input.stop_hook_active !== false ? 'stop_hook_active' : 'empty_assistant_message';
        diagnostics.emit(config, {
          ...res.diagnostic,
          host: 'codex',
          event: name,
          completion: { status: answered ? 'normal' : 'empty_reply', reason: compReason }
        });
      }
      break;
    }
    case 'PostToolUse':
      return postTool(config, ids, input);
    case 'Interrupt': {
      const res = handle(coreCfg, { ...ids, type: 'cancel' });
      if (track && res.diagnostic) {
        diagnostics.emit(config, { ...res.diagnostic, host: 'codex', event: name,
          completion: { status: 'interrupted', reason: 'host_interrupt' } });
      }
      break;
    }
    case 'SessionEnd': {
      const res = handle(coreCfg, { ...ids, type: 'end' });
      if (track && res.diagnostic) {
        diagnostics.emit(config, { ...res.diagnostic, host: 'codex', event: name });
      }
      break;
    }
  }
  return {};
}

// Only a host-owned settings file can enable this entry point. Never use cwd
// or prompt fields to choose the identity or storage directory.
function run(directory, name, raw) {
  try {
    if (!path.isAbsolute(directory)) return {};
    const file = path.join(directory, 'settings.json');
    const settings = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    if (settings.enabled !== true || !settings.identity) return {};
    const { identity, time, timeZone, tools, initiative, consolidation, association, daily, scenes, postbox, maxContextTokens } = settings;
    const shortTermBuffer = settings.shortTermBuffer?.enabled === true ? settings.shortTermBuffer : undefined;
    return onHook({ directory, identity, time, timeZone, tools, initiative, consolidation, association, daily, scenes, postbox, maxContextTokens, shortTermBuffer }, name, JSON.parse(raw));
  } catch {
    return {};
  }
}

if (require.main === module) {
  let result = {};
  try {
    result = run(process.env.PLUGIN_DATA, process.argv[2], readFileSync(0, 'utf8'));
  } catch {
    // Avoid logging any part of an unreadable hook payload.
  }
  process.stdout.write(JSON.stringify(result) + '\n');
}

module.exports = { onHook, run };
