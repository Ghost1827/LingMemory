'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { withHostTransaction } = require('../index.cjs');
const { analyze } = require('../policy.cjs');
const { hash, projectScope } = require('../store.cjs');
const { validArgs, marker } = require('./tools.cjs');
const diagnostics = require('../diagnostics.cjs');

const natural = value => Number.isSafeInteger(value) && value >= 0;
const validId = id => typeof id === 'string' && id.length <= 220 && !!id.trim();
// The app qualifies plugin-local MCP server names with the plugin id.
const servers = new Set(['lingmemory', 'lingmemory_lingmemory']);

function matchesReceipt(value) {
  if (typeof value !== 'string' || value.length > 2048) return false;
  if (value.trim() === marker) return true;
  // Some lazy MCP calls serialize a single text block instead of its text.
  try {
    const parsed = JSON.parse(value);
    const blocks = Array.isArray(parsed) ? parsed : parsed?.content;
    return !parsed?.isError && Array.isArray(blocks) && blocks.length === 1 &&
      blocks[0]?.type === 'text' && blocks[0].text === marker;
  } catch { return false; }
}

function personal(text, project) {
  const plan = analyze(text, project);
  if (!plan || plan.scope === project || plan.requested || plan.choice || plan.phraseScene ||
      /^(name|style)\./.test(plan.candidate?.slot || plan.target || '')) return '';
  return text;
}

function renderSubmit(result) {
  // Antigravity keeps injected steps in history. Avoid a new clock or general
  // tool reminder on every model call, and never claim future permission.
  const parts = [result.time?.previous ? result.time.context : undefined,
    result.association === 'optional' || result.daily ? '这段联想可以自然提起，也可以完全略过。' : '',
    result.avoidRetelling ? '这段印象刚提过，不必重复。' : '', result.recentContext, result.context,
    result.canReflect && !result.daily ? '仅本轮允许灵忆 reflect。可选一个有意思的具体细节，核对本轮中文原句后只写自己的印象，跳过私密倾诉和人物判断。不播报。' +
      (result.canRevise ? '若有改变印象的新依据，沿用 cue，在 basis 和短评中写入同句新线索。' : '') : '',
    result.dialogue];
  return parts;
}
function context(result) {
  const message = result.hostContext;
  return message ? { injectSteps: [{ systemMessage: { systemMessage: message } }] } : {};
}

function identify(call) {
  const { id } = call || {};
  let { name, args } = call || {};
  if (name === 'call_mcp_tool' && servers.has(args?.ServerName) && typeof args.ToolName === 'string') {
    if (!['recall', 'reflect', 'letter'].includes(args.ToolName)) return;
    name = 'mcp_' + args.ServerName + '_' + args.ToolName;
    args = args.Arguments;
  }
  const match = typeof name === 'string' && name.match(/^mcp_lingmemory_(?:lingmemory_)?(recall|reflect|letter)$/);
  if (!match) return;
  return { id, name: match[1], args };
}

function pausedToolEnabled(settings, name) {
  if (name === 'letter') return settings.postbox?.enabled === true && settings.postbox?.dialogue === true;
  return true;
}

function toolResult(call, ids, fire, status, settings) {
  const track = diagnostics.enabled(settings);
  const { id, name } = call;
  let { args } = call;
  if (typeof args === 'string') {
    if (args.length > 1024) {
      if (track) diagnostics.emit(settings, { host: 'agy', event: 'PostToolUse', hostEvent: { status: 'skipped', reason: 'args_too_large' } });
      return status('invalid-args');
    }
    try { args = JSON.parse(args); } catch {
      if (track) diagnostics.emit(settings, { host: 'agy', event: 'PostToolUse', hostEvent: { status: 'skipped', reason: 'invalid_json_args' } });
      return status('invalid-args');
    }
  }
  const isPaused = name === 'letter';
  if (!validId(id) || !validArgs(name, args, { allowPaused: isPaused })) {
    if (track) diagnostics.emit(settings, { host: 'agy', event: 'PostToolUse', hostEvent: { status: 'skipped', reason: 'invalid_args' } });
    return status('invalid-args');
  }
  if (isPaused && !pausedToolEnabled(settings, name)) {
    return { overwriteResult: name === 'letter' ? '本轮未接收这句，不要重试。不要猜测冷却或其他原因，不必播报。' : '本轮未接收，不要重试。' };
  }
  const type = name === 'recall' ? 'search' : name;
  const result = fire({ ...args, ...ids, type }, id);
  const emitTool = (out) => {
    if (track && result.diagnostic) {
      diagnostics.emit(settings, {
        ...result.diagnostic,
        host: 'agy',
        event: 'PostToolUse',
        delivery: {
          status: out.overwriteResult ? 'provided' : 'empty',
          channel: 'overwriteResult',
          hasMemory: Boolean(result.items?.length),
          hasGuidance: Boolean(out.overwriteResult && !result.items?.length),
          reason: result.items?.length ? 'tool_memory_provided' : 'tool_notice_provided'
        }
      });
    }
    return out;
  };
  if (type === 'search') return emitTool({ overwriteResult: result.budgetExceeded ? '本轮记忆预算不足。' : result.context || '本轮没有匹配的个人资料。' });
  if (type === 'letter') status(result.accepted ? 'draft' : result.declined ?? 'declined');
  if (type === 'letter' && !result.accepted) {
    return emitTool({ overwriteResult: '本轮未接收这句，不要重试。不要猜测冷却或其他原因，不必播报。' });
  }
  return emitTool({ overwriteResult: result.accepted ? '候选等待本轮正常结束。无需播报。' : '本轮未接收，不要重试。' });
}

function onHook(settings, name, input) {
  const track = diagnostics.enabled(settings);
  const emitSkip = reason => {
    if (track) diagnostics.emit(settings, { host: 'agy', event: name || 'unknown', hostEvent: { status: 'skipped', reason } });
    return {};
  };
  if (settings?.enabled !== true || !settings.identity || !path.isAbsolute(settings.directory) ||
      !['PreInvocation','PostToolUse','Stop'].includes(name) || name !== input?.hookEventName ||
      !validId(input.conversationId) || input.rootConversationId !== input.conversationId ||
      typeof input.cwd !== 'string' || (input.cwd && !path.isAbsolute(input.cwd))) {
    const reason = settings?.enabled !== true ? 'disabled'
      : !settings?.identity || !path.isAbsolute(settings?.directory || '') ? 'invalid_config'
      : !['PreInvocation','PostToolUse','Stop'].includes(name) || name !== input?.hookEventName ? 'invalid_event'
      : !validId(input?.conversationId) ? 'invalid_conversation'
      : input?.rootConversationId !== input?.conversationId ? 'non_root_conversation' : 'invalid_cwd';
    return emitSkip(reason);
  }
  if (name === 'PreInvocation' && (input.invocationNum !== 0 || !natural(input.initialNumSteps))) {
    return emitSkip(input.invocationNum !== 0 ? 'non_initial_invocation' : 'invalid_step');
  }
  const call = name === 'PostToolUse' && identify(input.toolCall);
  if (name === 'PostToolUse' && !call) return emitSkip('non_memory_tool');
  const config = { ...settings, renderSubmit, echoes: false, onDiagnostic: undefined };
  const cwd = input.cwd || path.join(config.directory, 'no-workspace');
  const session = 'agy:' + input.conversationId;
  const key = hash(session), project = projectScope(cwd);
  const text = personal(input.lastUserInput, project);
  const fingerprint = text ? hash(text) : '';
  return withHostTransaction(config, (db, fire) => {
    db.exec(`CREATE TABLE IF NOT EXISTS agy_binding (
      session TEXT PRIMARY KEY, seq INTEGER UNIQUE REFERENCES receipts(seq) ON DELETE CASCADE,
      step INTEGER, project TEXT, fingerprint TEXT, closed INTEGER);
      CREATE TABLE IF NOT EXISTS agy_mail_status (
        seq INTEGER REFERENCES receipts(seq) ON DELETE CASCADE,
        code TEXT NOT NULL, PRIMARY KEY(seq,code))`);
    const last = db.prepare('SELECT * FROM agy_binding WHERE session=?').get(key);
    if (name === 'PreInvocation') {
      const step = input.initialNumSteps;
      if (last && step <= last.step) return emitSkip('stale_step');
      const turn = String(step);
      const digest = hash(JSON.stringify([session,turn]));
      if (db.prepare('SELECT 1 FROM receipts WHERE digest=?').get(digest)) return emitSkip('duplicate_receipt');
      // Stop carries no turn ID. Never resolve overlapping identical prompts
      // by guessing which one a completion belonged to.
      const ambiguous = last && !last.closed && last.fingerprint === fingerprint;
      const result = fire({ session, turn, cwd, type: 'submit', text: ambiguous ? '' : text });
      db.prepare(`INSERT OR REPLACE INTO agy_binding
        SELECT ?, seq, ?, ?, ?, ? FROM receipts WHERE digest=?`)
        .run(key, step, project, fingerprint, Number(Boolean(ambiguous || !text)), digest);
      if (result.dialogue) {
        db.prepare(`INSERT OR IGNORE INTO agy_mail_status
          SELECT seq, 'invited' FROM dialogue_turns WHERE session=? AND draft IS NULL
          UNION ALL SELECT seq, 'received' FROM dialogue_turns WHERE session=? AND incoming IS NOT NULL`).run(key,key);
      }
      const out = context(result);
      if (track && result.diagnostic) {
        const rawPlan = typeof input.lastUserInput === 'string' && input.lastUserInput.trim() && !text
          ? analyze(input.lastUserInput, project) : null;
        const rawPrag = typeof input.lastUserInput === 'string' && input.lastUserInput.trim() && !text
          ? require('../pragmatics.cjs').assess(input.lastUserInput) : null;
        const agyFilterReason = rawPrag && (rawPrag.hardBlock || rawPrag.speechAct === 'no_store')
          ? (rawPrag.hardBlock ? 'hard_block' : 'no_store')
          : rawPlan ? 'agy_filtered_non_personal' : 'policy_rejected';
        diagnostics.emit(settings, {
          ...result.diagnostic,
          host: 'agy',
          event: name,
          ...(ambiguous ? { inputFilter: { ...result.diagnostic.inputFilter, status: 'blocked', reason: 'ambiguous_overlap' } }
            : (rawPrag ? { inputFilter: { status: 'blocked', scope: 'none', speechAct: rawPrag.speechAct, reason: agyFilterReason, permissions: rawPrag.permissions } } : {})),
          delivery: {
            status: out.injectSteps ? 'provided' : 'empty',
            channel: 'injectSteps',
            hasMemory: Boolean(result.items?.length),
            hasGuidance: Boolean(out.injectSteps && !result.items?.length),
            reason: result.items?.length ? 'memory_provided' : out.injectSteps ? 'context_only' : 'no_delivery'
          }
        });
      }
      return out;
    }
    if (!last || last.closed || last.project !== project) {
      return emitSkip(!last ? 'no_binding' : last.closed ? 'binding_closed' : 'project_mismatch');
    }
    const ids = { session, turn: String(last.step), cwd };
    // Fixed status codes share the receipt's expiry. No tool arguments,
    // responses or chat text are copied into diagnostics.
    const status = code => {
      if (name === 'Stop' || call?.name === 'letter') {
        db.prepare('INSERT OR IGNORE INTO agy_mail_status(seq,code) VALUES (?,?)')
          .run(last.seq,code);
      }
      return {};
    };
    if (name === 'PostToolUse') {
      if (!natural(input.stepIdx) || input.stepIdx < last.step || !fingerprint ||
          last.fingerprint !== fingerprint) {
        return emitSkip(!natural(input.stepIdx) || input.stepIdx < last.step ? 'step_mismatch' : 'fingerprint_mismatch');
      }
      if (input.error || !matchesReceipt(input.result)) {
        if (track) emitSkip(input.error ? 'tool_error' : 'invalid_receipt');
        return status('invalid-receipt');
      }
      return toolResult(call, ids, fire, status, settings);
    }
    if (fingerprint && last.fingerprint !== fingerprint) return emitSkip('fingerprint_mismatch');
    const answered = !!fingerprint && !input.error && input.terminationReason === 'NO_TOOL_CALL' &&
      input.executionNum === 0 && input.continuationActive === false && input.fullyIdle === true;
    if (db.prepare('SELECT 1 FROM agy_mail_status WHERE seq=?').get(last.seq)) {
      status(answered ? 'normal-stop' : 'cancel-stop');
    }
    const res = fire({ ...ids, type: answered ? 'finish' : 'cancel', answered, userOnly:true });
    db.prepare('UPDATE agy_binding SET closed=1 WHERE session=?').run(key);
    if (track && res.diagnostic) {
      const stopReason = answered ? 'normal_stop'
        : !fingerprint ? 'empty_fingerprint'
        : input.error ? 'stop_error'
        : input.terminationReason !== 'NO_TOOL_CALL' ? 'termination_not_no_tool_call'
        : input.executionNum !== 0 ? 'execution_nonzero'
        : input.continuationActive !== false ? 'continuation_active' : 'not_fully_idle';
      diagnostics.emit(settings, {
        ...res.diagnostic,
        host: 'agy',
        event: name,
        completion: { status: answered ? 'normal' : 'cancelled', reason: stopReason }
      });
    }
    return {};
  });
}

if (require.main === module) {
  let result = {};
  try {
    const settings = path.resolve(__dirname, '../../settings.json');
    const rawConfig = JSON.parse(fs.readFileSync(settings, 'utf8').replace(/^\uFEFF/, ''));
    const { diagnostics: _d, onDiagnostic: _o, shortTermBuffer: _b, scheduler: _s, cloudReview: _c,
      personalityEvolution: _pe, contextReview: _cr, postbox: _pb, ...config } = rawConfig || {};
    if (_b?.enabled === true) config.shortTermBuffer = _b;
    result = onHook(config, process.argv[2], JSON.parse(fs.readFileSync(0, 'utf8')));
  } catch {
    // Degrade silently. Never log prompt text, hook payloads or tool results.
  }
  process.stdout.write(JSON.stringify(result) + '\n');
}

module.exports = { onHook };
