'use strict';

// P4: Cross-host shared local budget ledger & per-identity daily call quota.
// - Stored in <directory>/cloud-budget.sqlite using BEGIN IMMEDIATE serialization
//   so concurrent workers across Codex / Antigravity / identities never race past limits.
// - Trial suggestion defaults: ¥0.50/day, ¥10.00/month, 8 light_sleep & 1 deep_sleep
//   per identity per day, 8000 input / 1500 output tokens cap.
// - Default authorized = false (尚未授权). Calls are blocked until explicitly authorized.
// - Unknown model pricing immediately pauses and blocks calls.
// - Concurrent reserve -> settle / release / markUncertain accounting in integer micro-CNY.
// - Rate-limit exponential backoff; auth/balance error pauses & emits notice ONCE per incident.

const { DatabaseSync } = require('node:sqlite');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const MICRO_CNY = 1_000_000; // 1 CNY = 1,000,000 micro-CNY (zero floating-point drift)
const SUGGESTED_DAILY_LIMIT_MICRO_CNY = 500_000;    // ¥0.50
const SUGGESTED_MONTHLY_LIMIT_MICRO_CNY = 10_000_000; // ¥10.00
const DEFAULT_MAX_LIGHT_PER_DAY = 8;
const DEFAULT_MAX_DEEP_PER_DAY = 1;
const DEFAULT_MAX_INPUT_TOKENS = 8000;
const DEFAULT_MAX_OUTPUT_TOKENS = 1500;
const RESERVATION_TTL_MS = 10 * 60 * 1000;
const BASE_BACKOFF_MS = 60 * 1000;
const MAX_BACKOFF_MS = 30 * 60 * 1000;

function budgetDbPath(directory) {
  if (typeof directory !== 'string' || !path.isAbsolute(directory)) {
    throw new Error('预算目录必须为绝对路径');
  }
  return path.join(directory, 'cloud-budget.sqlite');
}

function cnyToMicro(cny) {
  if (typeof cny !== 'number' || !Number.isFinite(cny) || cny < 0) {
    throw new Error('无效的人民币金额');
  }
  return Math.round(cny * MICRO_CNY);
}

function microToCny(micro) {
  return Number(((Number(micro) || 0) / MICRO_CNY).toFixed(6));
}

function dateKeys(now, timeZone) {
  try {
    const fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone: timeZone || 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    });
    const parts = Object.fromEntries(fmt.formatToParts(new Date(now)).map(p => [p.type, p.value]));
    const dayKey = `${parts.year}-${parts.month}-${parts.day}`;
    return { dayKey, monthKey: `${parts.year}-${parts.month}` };
  } catch {
    const iso = new Date(now).toISOString();
    return { dayKey: iso.slice(0, 10), monthKey: iso.slice(0, 7) };
  }
}

// Compute cost in integer micro-CNY (rounded up conservatively).
// pricing: { inputPer1MCny, cacheHitInputPer1MCny?, outputPer1MCny, currency: 'CNY' }
function estimateCostMicroCny(pricing, { inputTokens = 0, cacheHitTokens = 0, outputTokens = 0 }) {
  if (!isValidPricing(pricing)) return null;
  const hit = Math.max(0, Math.min(Number(cacheHitTokens) || 0, Number(inputTokens) || 0));
  const miss = Math.max(0, (Number(inputTokens) || 0) - hit);
  const out = Math.max(0, Number(outputTokens) || 0);
  const hitRate = typeof pricing.cacheHitInputPer1MCny === 'number' ? pricing.cacheHitInputPer1MCny : pricing.inputPer1MCny;
  // micro-CNY per token == CNY per 1M tokens! (since 1 CNY / 1,000,000 = 1 micro-CNY)
  const total = miss * pricing.inputPer1MCny + hit * hitRate + out * pricing.outputPer1MCny;
  return Math.max(0, Math.ceil(total));
}

function isValidPricing(pricing) {
  return Boolean(
    pricing && typeof pricing === 'object' &&
    pricing.currency === 'CNY' &&
    typeof pricing.inputPer1MCny === 'number' && Number.isFinite(pricing.inputPer1MCny) && pricing.inputPer1MCny >= 0 &&
    typeof pricing.outputPer1MCny === 'number' && Number.isFinite(pricing.outputPer1MCny) && pricing.outputPer1MCny >= 0 &&
    (pricing.cacheHitInputPer1MCny == null ||
      (typeof pricing.cacheHitInputPer1MCny === 'number' && Number.isFinite(pricing.cacheHitInputPer1MCny) && pricing.cacheHitInputPer1MCny >= 0))
  );
}

function withBudgetDb(directory, nowFn, operation) {
  const file = budgetDbPath(directory);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA busy_timeout=2000; PRAGMA secure_delete=ON; BEGIN IMMEDIATE');
    const now = (nowFn ?? Date.now)();
    if (!Number.isSafeInteger(now)) throw new Error('Invalid clock');
    db.exec(`
      CREATE TABLE IF NOT EXISTS budget_policy (
        id INTEGER PRIMARY KEY CHECK(id=1),
        authorized INTEGER NOT NULL DEFAULT 0,
        daily_limit_micro_cny INTEGER NOT NULL DEFAULT ${SUGGESTED_DAILY_LIMIT_MICRO_CNY},
        monthly_limit_micro_cny INTEGER NOT NULL DEFAULT ${SUGGESTED_MONTHLY_LIMIT_MICRO_CNY},
        max_light_per_day INTEGER NOT NULL DEFAULT ${DEFAULT_MAX_LIGHT_PER_DAY},
        max_deep_per_day INTEGER NOT NULL DEFAULT ${DEFAULT_MAX_DEEP_PER_DAY},
        max_input_tokens INTEGER NOT NULL DEFAULT ${DEFAULT_MAX_INPUT_TOKENS},
        max_output_tokens INTEGER NOT NULL DEFAULT ${DEFAULT_MAX_OUTPUT_TOKENS},
        paused INTEGER NOT NULL DEFAULT 0,
        pause_reason TEXT,
        pause_notice_sent INTEGER NOT NULL DEFAULT 0,
        rate_limit_until INTEGER,
        rate_limit_streak INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS budget_reservations (
        reservation_id TEXT PRIMARY KEY,
        identity TEXT NOT NULL,
        host TEXT NOT NULL DEFAULT 'core',
        job_key TEXT NOT NULL,
        job_type TEXT NOT NULL,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        day_key TEXT NOT NULL,
        month_key TEXT NOT NULL,
        reserved_micro_cny INTEGER NOT NULL,
        settled_micro_cny INTEGER,
        input_tokens INTEGER,
        cache_hit_tokens INTEGER,
        output_tokens INTEGER,
        status TEXT NOT NULL,
        reason TEXT,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_budget_res_day ON budget_reservations(day_key, status);
      CREATE INDEX IF NOT EXISTS idx_budget_res_month ON budget_reservations(month_key, status);
      CREATE INDEX IF NOT EXISTS idx_budget_res_id ON budget_reservations(identity, day_key, job_type, status);
      CREATE TABLE IF NOT EXISTS budget_events (
        event_id INTEGER PRIMARY KEY AUTOINCREMENT,
        at INTEGER NOT NULL,
        kind TEXT NOT NULL,
        reason TEXT NOT NULL
      );
    `);
    db.prepare('INSERT OR IGNORE INTO budget_policy(id, updated_at) VALUES (1, ?)').run(now);
    // Any stale in-flight reservation past TTL is marked 'uncertain' (never released as free!).
    db.prepare(`UPDATE budget_reservations
      SET status='uncertain', reason='reservation_expired_uncertain', updated_at=?
      WHERE status='reserved' AND expires_at<=?`).run(now, now);
    const out = operation(db, now);
    db.exec('COMMIT');
    return out;
  } finally {
    db.close();
  }
}

function logEvent(db, now, kind, reason) {
  db.prepare('INSERT INTO budget_events(at, kind, reason) VALUES (?,?,?)').run(now, kind, reason);
  db.prepare(`DELETE FROM budget_events WHERE event_id NOT IN (
    SELECT event_id FROM budget_events ORDER BY event_id DESC LIMIT 200)`).run();
}

function spendSummary(db, dayKey, monthKey) {
  const sumFor = (col, key) => db.prepare(`SELECT
      COALESCE(SUM(CASE WHEN status='settled' THEN settled_micro_cny ELSE 0 END), 0) AS settled,
      COALESCE(SUM(CASE WHEN status='reserved' THEN reserved_micro_cny ELSE 0 END), 0) AS reserved,
      COALESCE(SUM(CASE WHEN status='uncertain' THEN reserved_micro_cny ELSE 0 END), 0) AS uncertain
    FROM budget_reservations WHERE ${col}=? AND status IN ('settled','reserved','uncertain')`).get(key);
  const d = sumFor('day_key', dayKey);
  const m = sumFor('month_key', monthKey);
  return {
    dayKey,
    monthKey,
    daily: { ...d, total: d.settled + d.reserved + d.uncertain },
    monthly: { ...m, total: m.settled + m.reserved + m.uncertain }
  };
}

function configurePolicy(directory, patch = {}, { now } = {}) {
  return withBudgetDb(directory, now, (db, ts) => {
    const cur = db.prepare('SELECT * FROM budget_policy WHERE id=1').get();
    const authorized = patch.authorized !== undefined ? (patch.authorized ? 1 : 0) : cur.authorized;
    const dailyLimit = patch.dailyLimitCny !== undefined ? cnyToMicro(patch.dailyLimitCny) : cur.daily_limit_micro_cny;
    const monthlyLimit = patch.monthlyLimitCny !== undefined ? cnyToMicro(patch.monthlyLimitCny) : cur.monthly_limit_micro_cny;
    const maxLight = Number.isSafeInteger(patch.maxLightPerDay) && patch.maxLightPerDay >= 0 ? patch.maxLightPerDay : cur.max_light_per_day;
    const maxDeep = Number.isSafeInteger(patch.maxDeepPerDay) && patch.maxDeepPerDay >= 0 ? patch.maxDeepPerDay : cur.max_deep_per_day;
    const maxIn = Number.isSafeInteger(patch.maxInputTokens) && patch.maxInputTokens > 0 ? Math.min(patch.maxInputTokens, 16000) : cur.max_input_tokens;
    const maxOut = Number.isSafeInteger(patch.maxOutputTokens) && patch.maxOutputTokens > 0 ? Math.min(patch.maxOutputTokens, 4000) : cur.max_output_tokens;
    let paused = patch.paused !== undefined ? (patch.paused ? 1 : 0) : cur.paused;
    let pauseReason = patch.paused === false ? null : (patch.pauseReason !== undefined ? patch.pauseReason : cur.pause_reason);
    let pauseNoticeSent = patch.paused === false ? 0 : cur.pause_notice_sent;
    const rateLimitUntil = patch.clearRateLimit ? null : cur.rate_limit_until;
    const rateLimitStreak = patch.clearRateLimit ? 0 : cur.rate_limit_streak;
    if (patch.authorized === true && cur.pause_reason === 'budget_not_authorized') {
      paused = 0;
      pauseReason = null;
      pauseNoticeSent = 0;
    }
    db.prepare(`UPDATE budget_policy
      SET authorized=?, daily_limit_micro_cny=?, monthly_limit_micro_cny=?,
          max_light_per_day=?, max_deep_per_day=?, max_input_tokens=?, max_output_tokens=?,
          paused=?, pause_reason=?, pause_notice_sent=?, rate_limit_until=?, rate_limit_streak=?, updated_at=?
      WHERE id=1`)
      .run(authorized, dailyLimit, monthlyLimit, maxLight, maxDeep, maxIn, maxOut,
        paused, pauseReason, pauseNoticeSent, rateLimitUntil, rateLimitStreak, ts);
    logEvent(db, ts, 'policy', authorized ? 'updated_authorized' : 'updated_unauthorized');
    return formatStatus(db, ts);
  });
}

function formatStatus(db, ts, timeZone) {
  const p = db.prepare('SELECT * FROM budget_policy WHERE id=1').get();
  const { dayKey, monthKey } = dateKeys(ts, timeZone);
  const spend = spendSummary(db, dayKey, monthKey);
  const perIdentityToday = db.prepare(`SELECT identity, job_type, count(*) AS n
    FROM budget_reservations
    WHERE day_key=? AND status IN ('settled','reserved','uncertain')
    GROUP BY identity, job_type`).all(dayKey);
  const recentEvents = db.prepare('SELECT * FROM budget_events ORDER BY event_id DESC LIMIT 30').all();
  return {
    authorized: Boolean(p.authorized),
    paused: Boolean(p.paused),
    pauseReason: p.pause_reason || null,
    pauseNoticeSent: Boolean(p.pause_notice_sent),
    rateLimitUntil: p.rate_limit_until || null,
    rateLimitStreak: p.rate_limit_streak,
    limits: {
      dailyLimitCny: microToCny(p.daily_limit_micro_cny),
      monthlyLimitCny: microToCny(p.monthly_limit_micro_cny),
      dailyLimitMicroCny: p.daily_limit_micro_cny,
      monthlyLimitMicroCny: p.monthly_limit_micro_cny,
      maxLightPerDay: p.max_light_per_day,
      maxDeepPerDay: p.max_deep_per_day,
      maxInputTokens: p.max_input_tokens,
      maxOutputTokens: p.max_output_tokens
    },
    spend: {
      dayKey,
      monthKey,
      dailyCny: microToCny(spend.daily.total),
      dailySettledCny: microToCny(spend.daily.settled),
      dailyReservedCny: microToCny(spend.daily.reserved),
      dailyUncertainCny: microToCny(spend.daily.uncertain),
      monthlyCny: microToCny(spend.monthly.total),
      monthlySettledCny: microToCny(spend.monthly.settled),
      monthlyReservedCny: microToCny(spend.monthly.reserved),
      monthlyUncertainCny: microToCny(spend.monthly.uncertain)
    },
    perIdentityToday,
    recentEvents
  };
}

function inspectBudget(directory, { now, timeZone } = {}) {
  return withBudgetDb(directory, now, (db, ts) => formatStatus(db, ts, timeZone));
}

// Atomically verify authorization, pricing, rate-limit backoff, per-identity daily quota,
// and shared daily/monthly budget, then reserve worst-case cost before dispatching HTTP.
function reserve(directory, {
  identity, host = 'core', jobKey, jobType, provider, model, pricing,
  estimatedInputTokens, maxOutputTokens, timeZone, now
}) {
  return withBudgetDb(directory, now, (db, ts) => {
    const p = db.prepare('SELECT * FROM budget_policy WHERE id=1').get();
    if (!p.authorized) {
      logEvent(db, ts, 'block', 'budget_not_authorized');
      return { ok: false, reason: 'budget_not_authorized', paused: false, shouldNotify: false };
    }
    if (p.paused) {
      const shouldNotify = (p.pause_reason === 'auth_error' || p.pause_reason === 'balance_exhausted') && !p.pause_notice_sent;
      if (shouldNotify) {
        db.prepare('UPDATE budget_policy SET pause_notice_sent=1, updated_at=? WHERE id=1').run(ts);
      }
      return { ok: false, reason: p.pause_reason || 'budget_paused', paused: true, shouldNotify };
    }
    if (p.rate_limit_until != null && p.rate_limit_until > ts) {
      return { ok: false, reason: 'rate_limit_backoff', retryAfterMs: p.rate_limit_until - ts, paused: false, shouldNotify: false };
    }
    if (!isValidPricing(pricing)) {
      db.prepare("UPDATE budget_policy SET paused=1, pause_reason='pricing_unknown', pause_notice_sent=0, updated_at=? WHERE id=1").run(ts);
      logEvent(db, ts, 'pause', 'pricing_unknown');
      return { ok: false, reason: 'pricing_unknown', paused: true, shouldNotify: true };
    }

    const cappedIn = Math.min(Math.max(1, Number(estimatedInputTokens) || p.max_input_tokens), p.max_input_tokens);
    const cappedOut = Math.min(Math.max(1, Number(maxOutputTokens) || p.max_output_tokens), p.max_output_tokens);
    const reserveMicro = estimateCostMicroCny(pricing, { inputTokens: cappedIn, cacheHitTokens: 0, outputTokens: cappedOut });
    if (reserveMicro == null) {
      db.prepare("UPDATE budget_policy SET paused=1, pause_reason='pricing_unknown', pause_notice_sent=0, updated_at=? WHERE id=1").run(ts);
      return { ok: false, reason: 'pricing_unknown', paused: true, shouldNotify: true };
    }

    const { dayKey, monthKey } = dateKeys(ts, timeZone);
    const countRow = db.prepare(`SELECT count(*) AS n FROM budget_reservations
      WHERE identity=? AND day_key=? AND job_type=? AND status IN ('settled','reserved','uncertain')`)
      .get(identity, dayKey, jobType);
    const quota = jobType === 'deep_sleep' ? p.max_deep_per_day : p.max_light_per_day;
    if (countRow.n >= quota) {
      logEvent(db, ts, 'quota', `daily_${jobType}_quota_reached`);
      return { ok: false, reason: `daily_${jobType}_quota_reached`, paused: false, shouldNotify: false };
    }

    const spend = spendSummary(db, dayKey, monthKey);
    if (spend.daily.total + reserveMicro > p.daily_limit_micro_cny) {
      db.prepare("UPDATE budget_policy SET paused=1, pause_reason='daily_budget_insufficient', pause_notice_sent=0, updated_at=? WHERE id=1").run(ts);
      logEvent(db, ts, 'pause', 'daily_budget_insufficient');
      return { ok: false, reason: 'daily_budget_insufficient', paused: true, shouldNotify: false };
    }
    if (spend.monthly.total + reserveMicro > p.monthly_limit_micro_cny) {
      db.prepare("UPDATE budget_policy SET paused=1, pause_reason='monthly_budget_insufficient', pause_notice_sent=0, updated_at=? WHERE id=1").run(ts);
      logEvent(db, ts, 'pause', 'monthly_budget_insufficient');
      return { ok: false, reason: 'monthly_budget_insufficient', paused: true, shouldNotify: false };
    }

    const reservationId = 'res-' + randomUUID();
    db.prepare(`INSERT INTO budget_reservations(
        reservation_id, identity, host, job_key, job_type, provider, model, day_key, month_key,
        reserved_micro_cny, status, created_at, expires_at, updated_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,'reserved',?,?,?)`)
      .run(reservationId, identity, host, jobKey, jobType, provider, model, dayKey, monthKey,
        reserveMicro, ts, ts + RESERVATION_TTL_MS, ts);
    logEvent(db, ts, 'reserve', `${jobType}:${provider}`);
    return {
      ok: true,
      reservationId,
      reservedMicroCny: reserveMicro,
      reservedCny: microToCny(reserveMicro),
      maxInputTokens: p.max_input_tokens,
      maxOutputTokens: p.max_output_tokens
    };
  });
}

function settle(directory, reservationId, { pricing, usage = {}, now } = {}) {
  return withBudgetDb(directory, now, (db, ts) => {
    const row = db.prepare('SELECT * FROM budget_reservations WHERE reservation_id=?').get(reservationId);
    if (!row || row.status !== 'reserved') return { settled: false };
    const inputTokens = Math.max(0, Number(usage.promptTokens ?? usage.inputTokens ?? 0));
    const cacheHitTokens = Math.max(0, Number(usage.cacheHitTokens ?? 0));
    const outputTokens = Math.max(0, Number(usage.completionTokens ?? usage.outputTokens ?? 0));
    const actualMicro = (inputTokens > 0 || outputTokens > 0) && isValidPricing(pricing)
      ? estimateCostMicroCny(pricing, { inputTokens, cacheHitTokens, outputTokens })
      : row.reserved_micro_cny;
    db.prepare(`UPDATE budget_reservations
      SET status='settled', settled_micro_cny=?, input_tokens=?, cache_hit_tokens=?, output_tokens=?,
          reason='settled', updated_at=?
      WHERE reservation_id=? AND status='reserved'`)
      .run(actualMicro, inputTokens, cacheHitTokens, outputTokens, ts, reservationId);
    // Clear any prior rate-limit streak after a clean success.
    db.prepare('UPDATE budget_policy SET rate_limit_streak=0, rate_limit_until=NULL, updated_at=? WHERE id=1').run(ts);
    logEvent(db, ts, 'settle', 'settled');
    return { settled: true, settledMicroCny: actualMicro, settledCny: microToCny(actualMicro) };
  });
}

function release(directory, reservationId, reason = 'not_dispatched', { now } = {}) {
  return withBudgetDb(directory, now, (db, ts) => {
    const res = db.prepare(`UPDATE budget_reservations
      SET status='released', settled_micro_cny=0, reason=?, updated_at=?
      WHERE reservation_id=? AND status='reserved'`)
      .run(reason, ts, reservationId);
    if (res.changes === 1) logEvent(db, ts, 'release', reason);
    return { released: res.changes === 1 };
  });
}

function markUncertain(directory, reservationId, reason = 'remote_uncertain', { now } = {}) {
  return withBudgetDb(directory, now, (db, ts) => {
    const res = db.prepare(`UPDATE budget_reservations
      SET status='uncertain', reason=?, updated_at=?
      WHERE reservation_id=? AND status='reserved'`)
      .run(reason, ts, reservationId);
    if (res.changes === 1) logEvent(db, ts, 'uncertain', reason);
    return { uncertain: res.changes === 1 };
  });
}

function recordRateLimit(directory, { retryAfterMs = 0, now } = {}) {
  return withBudgetDb(directory, now, (db, ts) => {
    const p = db.prepare('SELECT rate_limit_streak FROM budget_policy WHERE id=1').get();
    const streak = (p?.rate_limit_streak || 0) + 1;
    const exp = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * Math.pow(2, Math.min(streak - 1, 6)));
    const delay = Math.min(MAX_BACKOFF_MS, Math.max(exp, Number(retryAfterMs) || 0));
    const until = ts + delay;
    db.prepare('UPDATE budget_policy SET rate_limit_streak=?, rate_limit_until=?, updated_at=? WHERE id=1')
      .run(streak, until, ts);
    logEvent(db, ts, 'rate_limit', 'backoff_' + streak);
    return { streak, backoffMs: delay, rateLimitUntil: until };
  });
}

// Pause provider on auth (401/403) or balance (402) error and emit notice ONCE per incident.
function pauseForProviderError(directory, kind, { now } = {}) {
  const safeKind = ['auth_error', 'balance_exhausted', 'pricing_unknown'].includes(kind) ? kind : 'provider_error';
  return withBudgetDb(directory, now, (db, ts) => {
    const p = db.prepare('SELECT paused, pause_reason, pause_notice_sent FROM budget_policy WHERE id=1').get();
    const sameIncident = p.paused === 1 && p.pause_reason === safeKind;
    const shouldNotify = !(sameIncident && p.pause_notice_sent === 1);
    db.prepare('UPDATE budget_policy SET paused=1, pause_reason=?, pause_notice_sent=1, updated_at=? WHERE id=1')
      .run(safeKind, ts);
    logEvent(db, ts, 'pause', safeKind);
    return { paused: true, reason: safeKind, shouldNotify };
  });
}

module.exports = {
  MICRO_CNY,
  SUGGESTED_DAILY_LIMIT_MICRO_CNY,
  SUGGESTED_MONTHLY_LIMIT_MICRO_CNY,
  DEFAULT_MAX_LIGHT_PER_DAY,
  DEFAULT_MAX_DEEP_PER_DAY,
  DEFAULT_MAX_INPUT_TOKENS,
  DEFAULT_MAX_OUTPUT_TOKENS,
  budgetDbPath,
  cnyToMicro,
  microToCny,
  isValidPricing,
  estimateCostMicroCny,
  configurePolicy,
  inspectBudget,
  reserve,
  settle,
  release,
  markUncertain,
  recordRateLimit,
  pauseForProviderError
};
