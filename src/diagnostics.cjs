'use strict';

// Isolated-test-only diagnostic stage recorder.
// Disabled by default. Never stores raw prompts, queries, memory bodies, titles,
// tool arguments, or model outputs — only fixed stage statuses, counts, enums,
// and reason codes.

const ALLOWED_TOPICS = new Set([
  '共同回忆', '关联回忆', '近期事件', '称呼', '暗号', '表达', '待续', '当前项目',
  '主观印象', '长期印象', '主观联想', '日常片段', '闲聊情境', '互回表情', '其他'
]);

function normalizeTopic(raw) {
  if (typeof raw !== 'string') return '其他';
  if (ALLOWED_TOPICS.has(raw)) return raw;
  if (raw.includes('联想')) return '主观联想';
  if (raw.includes('长期') && raw.includes('印象')) return '长期印象';
  if (raw.includes('主观印象')) return '主观印象';
  if (raw.includes('情境')) return '闲聊情境';
  if (raw.includes('片段')) return '日常片段';
  if (raw.includes('表情')) return '互回表情';
  return '其他';
}

function enabled(config) {
  return Boolean(config && config.diagnostics === true);
}

function safeEnum(value, fallback = 'unknown') {
  return typeof value === 'string' && /^[a-z0-9_:-]{1,64}$/i.test(value) ? value : fallback;
}

function safeCount(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function sanitizePermissions(perms) {
  if (!perms || typeof perms !== 'object') return undefined;
  return {
    store: Boolean(perms.store),
    autoRecall: Boolean(perms.autoRecall),
    proactiveMention: Boolean(perms.proactiveMention),
    share: Boolean(perms.share),
    ...(Object.hasOwn(perms, 'localSave') ? { localSave: Boolean(perms.localSave) } : {}),
    ...(Object.hasOwn(perms, 'activeRecall') ? { activeRecall: Boolean(perms.activeRecall) } : {}),
    ...(Object.hasOwn(perms, 'cloudReview') ? { cloudReview: Boolean(perms.cloudReview) } : {}),
    ...(Object.hasOwn(perms, 'crossIdentityShare') ? { crossIdentityShare: Boolean(perms.crossIdentityShare) } : {})
  };
}

function sanitizeRecord(record) {
  if (!record || typeof record !== 'object') return null;
  const out = {
    host: safeEnum(record.host, 'core'),
    event: safeEnum(record.event, 'unknown')
  };
  if (Number.isSafeInteger(record.at)) out.at = record.at;
  if (record.hostEvent) {
    out.hostEvent = {
      status: safeEnum(record.hostEvent.status),
      reason: safeEnum(record.hostEvent.reason, 'none')
    };
  }
  if (record.inputFilter) {
    out.inputFilter = {
      status: safeEnum(record.inputFilter.status),
      scope: safeEnum(record.inputFilter.scope, 'none'),
      speechAct: safeEnum(record.inputFilter.speechAct, 'none'),
      reason: safeEnum(record.inputFilter.reason, 'none'),
      ...(record.inputFilter.permissions ? { permissions: sanitizePermissions(record.inputFilter.permissions) } : {})
    };
  }
  if (record.formation) {
    out.formation = {
      status: safeEnum(record.formation.status, 'none'),
      kind: safeEnum(record.formation.kind, 'none'),
      reason: safeEnum(record.formation.reason, 'none')
    };
  }
  if (record.completion) {
    out.completion = {
      status: safeEnum(record.completion.status, 'none'),
      reason: safeEnum(record.completion.reason, 'none')
    };
  }
  if (record.commit) {
    out.commit = {
      status: safeEnum(record.commit.status, 'none'),
      kind: safeEnum(record.commit.kind, 'none'),
      reason: safeEnum(record.commit.reason, 'none')
    };
  }
  if (record.recall) {
    out.recall = {
      status: safeEnum(record.recall.status, 'skipped'),
      mode: safeEnum(record.recall.mode, 'none'),
      count: safeCount(record.recall.count),
      ambiguousCount: safeCount(record.recall.ambiguousCount),
      topics: Array.isArray(record.recall.topics) ? [...new Set(record.recall.topics.map(normalizeTopic))] : [],
      reason: safeEnum(record.recall.reason, 'none')
    };
  }
  if (record.delivery) {
    out.delivery = {
      status: safeEnum(record.delivery.status, 'empty'),
      channel: safeEnum(record.delivery.channel, 'none'),
      hasMemory: Boolean(record.delivery.hasMemory),
      hasGuidance: Boolean(record.delivery.hasGuidance),
      reason: safeEnum(record.delivery.reason, 'none')
    };
  }
  if (record.expression) {
    out.expression = {
      status: safeEnum(record.expression.status, 'not_applicable'),
      source: safeEnum(record.expression.source, 'none'),
      reason: safeEnum(record.expression.reason, 'none')
    };
  }
  if (record.buffer) {
    out.buffer = {
      status: safeEnum(record.buffer.status, 'disabled'),
      reason: safeEnum(record.buffer.reason, 'none')
    };
  }
  return out;
}

function emit(config, record) {
  if (!enabled(config)) return null;
  const clean = sanitizeRecord(record);
  if (clean && typeof config.onDiagnostic === 'function') {
    try { config.onDiagnostic(clean); } catch { /* never break core/adapter */ }
  }
  return clean;
}

function createCollector() {
  const events = [];
  return {
    events,
    onDiagnostic(record) {
      const clean = sanitizeRecord(record);
      if (clean) events.push(clean);
    },
    clear() {
      events.length = 0;
    },
    last() {
      return events.at(-1);
    }
  };
}

// Identify the first failing stage in a structured expectation check.
function firstFailure(stages, expectations) {
  const order = ['hostEvent', 'inputFilter', 'formation', 'completion', 'commit', 'recall', 'delivery', 'expression'];
  for (const stage of order) {
    if (!Object.hasOwn(expectations, stage)) continue;
    const expected = expectations[stage];
    const actual = stages[stage];
    if (!actual) return { stage, expected, actual: null };
    for (const [k, v] of Object.entries(expected)) {
      if (actual[k] !== v) return { stage, field: k, expected: v, actual: actual[k], reason: actual.reason };
    }
  }
  return null;
}

module.exports = {
  enabled,
  emit,
  sanitizeRecord,
  normalizeTopic,
  createCollector,
  firstFailure
};
