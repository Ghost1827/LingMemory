'use strict';

// P3: Local leave-safe scheduler, persistent idempotent review queue,
// crash-safe leasing, clock-rollback resilience, hibernation coalescing,
// host-activity fallback, and optional Windows Task Scheduler wrapper.
// Zero real network calls; reviewer is injected (mock/local in P3).

const { randomUUID, createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { transaction } = require('./store.cjs');
const buffer = require('./buffer.cjs');

const CHECK_INTERVAL_MS = 5 * 60 * 1000;
const SEGMENT_IDLE_MS = 15 * 60 * 1000;
const LIGHT_SLEEP_IDLE_MS = 45 * 60 * 1000;
const DEEP_SLEEP_IDLE_MS = 6 * 60 * 60 * 1000;
const LEASE_TTL_MS = 5 * 60 * 1000;
const DEFAULT_MAX_ATTEMPTS = 3;

const hash = value => createHash('sha256').update(String(value)).digest('hex');

function optionsOf(config) {
  const raw = config?.scheduler && typeof config.scheduler === 'object' ? config.scheduler : {};
  const bufOpts = buffer.optionsOf(config);
  return {
    checkIntervalMs: Number.isSafeInteger(raw.checkIntervalMs) && raw.checkIntervalMs > 0 ? raw.checkIntervalMs : CHECK_INTERVAL_MS,
    segmentIdleMs: Number.isSafeInteger(raw.segmentIdleMs) && raw.segmentIdleMs > 0 ? raw.segmentIdleMs : (bufOpts.segmentIdleMs ?? SEGMENT_IDLE_MS),
    lightSleepIdleMs: Number.isSafeInteger(raw.lightSleepIdleMs) && raw.lightSleepIdleMs > 0 ? raw.lightSleepIdleMs : LIGHT_SLEEP_IDLE_MS,
    deepSleepIdleMs: Number.isSafeInteger(raw.deepSleepIdleMs) && raw.deepSleepIdleMs > 0 ? raw.deepSleepIdleMs : DEEP_SLEEP_IDLE_MS,
    leaseTtlMs: Number.isSafeInteger(raw.leaseTtlMs) && raw.leaseTtlMs > 0 ? raw.leaseTtlMs : LEASE_TTL_MS,
    maxAttempts: Number.isSafeInteger(raw.maxAttempts) && raw.maxAttempts > 0 ? raw.maxAttempts : DEFAULT_MAX_ATTEMPTS,
    fallbackOnHostActivity: raw.fallbackOnHostActivity === true
  };
}

function hasTables(db) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='scheduler_state'").get());
}

function ensureTables(db, now) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS scheduler_state (
      id INTEGER PRIMARY KEY CHECK(id=1),
      last_valid_activity_at INTEGER,
      last_observed_now INTEGER,
      last_check_at INTEGER,
      last_light_sleep_at INTEGER,
      last_deep_sleep_at INTEGER,
      deep_watermark_segment INTEGER NOT NULL DEFAULT 0,
      deep_watermark_candidate INTEGER NOT NULL DEFAULT 0,
      clock_rollback_count INTEGER NOT NULL DEFAULT 0,
      uncertain_billing_count INTEGER NOT NULL DEFAULT 0,
      scheduler_mode TEXT NOT NULL DEFAULT 'fallback_host_activity',
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS review_jobs (
      job_id INTEGER PRIMARY KEY AUTOINCREMENT,
      job_key TEXT UNIQUE NOT NULL,
      job_type TEXT NOT NULL,
      input_range TEXT NOT NULL,
      input_version INTEGER NOT NULL,
      auth_version INTEGER NOT NULL,
      permission_digest TEXT NOT NULL,
      status TEXT NOT NULL,
      lease_owner TEXT,
      lease_expires_at INTEGER,
      attempts INTEGER NOT NULL DEFAULT 0,
      max_attempts INTEGER NOT NULL DEFAULT 3,
      billing_uncertain INTEGER NOT NULL DEFAULT 0,
      progress TEXT NOT NULL DEFAULT '{}',
      not_before INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_review_jobs_status ON review_jobs(status, not_before);
    CREATE TABLE IF NOT EXISTS scheduler_events (
      event_id INTEGER PRIMARY KEY AUTOINCREMENT,
      at INTEGER NOT NULL,
      kind TEXT NOT NULL,
      reason TEXT NOT NULL
    );
  `);
  db.prepare(`INSERT OR IGNORE INTO scheduler_state(id, last_observed_now, updated_at) VALUES (1, ?, ?)`)
    .run(now, now);
}

function logEvent(db, now, kind, reason) {
  db.prepare('INSERT INTO scheduler_events(at, kind, reason) VALUES (?,?,?)').run(now, kind, reason);
  db.prepare(`DELETE FROM scheduler_events WHERE event_id NOT IN (
    SELECT event_id FROM scheduler_events ORDER BY event_id DESC LIMIT 200)`).run();
}

// Rebase clocks safely when system clock moves backward.
// Never deletes valid buffered segments, never falsely fires idle timers,
// and never steals active leases early.
function handleClockRollback(db, now) {
  const state = db.prepare('SELECT * FROM scheduler_state WHERE id=1').get();
  if (!state || state.last_observed_now == null || now >= state.last_observed_now) return false;
  const delta = now - state.last_observed_now; // negative
  const nextActivity = state.last_valid_activity_at != null
    ? Math.min(state.last_valid_activity_at, now) : null;
  db.prepare(`UPDATE scheduler_state
    SET last_observed_now=?, last_valid_activity_at=?, clock_rollback_count=clock_rollback_count+1, updated_at=?
    WHERE id=1`).run(now, nextActivity, now);
  // Shift active leases & queued schedules proportionally so they neither steal early nor stall forever.
  const leased = db.prepare("SELECT job_id, lease_expires_at FROM review_jobs WHERE status='leased' AND lease_expires_at IS NOT NULL").all();
  for (const job of leased) {
    const shifted = Math.max(now + 1000, job.lease_expires_at + delta);
    db.prepare('UPDATE review_jobs SET lease_expires_at=?, updated_at=? WHERE job_id=?').run(shifted, now, job.job_id);
  }
  const queued = db.prepare("SELECT job_id, not_before FROM review_jobs WHERE status='queued'").all();
  for (const job of queued) {
    const shifted = Math.max(now, job.not_before + delta);
    db.prepare('UPDATE review_jobs SET not_before=?, updated_at=? WHERE job_id=?').run(shifted, now, job.job_id);
  }
  // Clamp open segments' timestamps so they don't get stuck in the future after a clock rollback.
  if (buffer.hasTables(db)) {
    db.prepare("UPDATE buffer_segments SET first_at=MIN(first_at, ?), last_at=? WHERE status='open' AND last_at>?").run(now, now, now);
  }
  logEvent(db, now, 'clock', 'clock_rollback_detected');
  return true;
}

// Track per-identity valid host activity and defer any UNSTARTED idle jobs.
// Running (leased) jobs are never blocked or cancelled by returning user activity.
function recordActivity(db, config, now) {
  const configured = Boolean((config?.scheduler && typeof config.scheduler === 'object') || config?.cloudReview?.enabled === true);
  if (!hasTables(db) && !(configured && buffer.enabled(config))) return;
  ensureTables(db, now);
  handleClockRollback(db, now);
  const opts = optionsOf(config);
  db.prepare(`UPDATE scheduler_state
    SET last_valid_activity_at=?, last_observed_now=CASE WHEN last_observed_now IS NULL OR ? > last_observed_now THEN ? ELSE last_observed_now END,
        updated_at=?
    WHERE id=1`).run(now, now, now, now);
  // Defer only UNSTARTED ('queued') idle-triggered jobs when the user returns.
  // Proactive continuous-chat jobs (trigger='proactive') keep their schedule.
  const queued = db.prepare("SELECT job_id, job_type, progress, not_before FROM review_jobs WHERE status='queued'").all();
  for (const job of queued) {
    let progress = {};
    try { progress = JSON.parse(job.progress || '{}'); } catch { /* ignore */ }
    if (progress.trigger === 'proactive') continue;
    const delay = job.job_type === 'deep_sleep' ? opts.deepSleepIdleMs : opts.lightSleepIdleMs;
    const deferredUntil = Math.max(job.not_before, now + delay);
    db.prepare(`UPDATE review_jobs SET not_before=?, progress=json_set(COALESCE(progress,'{}'),'$.deferredAt',?), updated_at=?
      WHERE job_id=?`).run(deferredUntil, now, now, job.job_id);
  }
}

// Reclaim expired leases after a worker crash.
// Distinguishes local pre-dispatch crashes (safe clean retry) from mid-dispatch crashes
// (remote request outcome unknown -> billing_uncertain=1, never falsely assumed unbilled!).
function reclaimExpiredLeases(db, now) {
  const expired = db.prepare("SELECT * FROM review_jobs WHERE status='leased' AND lease_expires_at<=?").all(now);
  let reclaimed = 0;
  let uncertain = 0;
  for (const job of expired) {
    let progress = {};
    try { progress = JSON.parse(job.progress || '{}'); } catch { /* ignore */ }
    if (progress.stage === 'dispatched') {
      progress.stage = 'uncertain_after_crash';
      progress.recoveredAt = now;
      db.prepare(`UPDATE review_jobs
        SET status='uncertain_remote', billing_uncertain=1, lease_owner=NULL, lease_expires_at=NULL,
            progress=?, updated_at=?
        WHERE job_id=?`).run(JSON.stringify(progress), now, job.job_id);
      db.prepare('UPDATE scheduler_state SET uncertain_billing_count=uncertain_billing_count+1, updated_at=? WHERE id=1')
        .run(now);
      logEvent(db, now, 'lease', 'expired_lease_uncertain_remote');
      uncertain++;
    } else {
      const nextStatus = job.attempts < job.max_attempts ? 'queued' : 'failed';
      progress.stage = nextStatus === 'queued' ? 'reclaimed_retry' : 'exhausted';
      progress.recoveredAt = now;
      db.prepare(`UPDATE review_jobs
        SET status=?, lease_owner=NULL, lease_expires_at=NULL, progress=?, updated_at=?
        WHERE job_id=?`).run(nextStatus, JSON.stringify(progress), now, job.job_id);
      logEvent(db, now, 'lease', 'expired_lease_reclaimed');
      reclaimed++;
    }
  }
  return { reclaimed, uncertain };
}

function enqueueJob(db, { jobType, segmentIds, candidateIds = [], inputVersion, authVersion, permissionDigest, notBefore, trigger, maxAttempts, now }) {
  const range = {
    segmentIds: [...segmentIds].sort((a, b) => a - b),
    ...(candidateIds.length ? { candidateIds: [...candidateIds].sort((a, b) => a - b) } : {})
  };
  const jobKey = hash(JSON.stringify([jobType, range, inputVersion, authVersion]));
  const res = db.prepare(`INSERT OR IGNORE INTO review_jobs(
      job_key, job_type, input_range, input_version, auth_version, permission_digest,
      status, attempts, max_attempts, billing_uncertain, progress, not_before, created_at, updated_at
    ) VALUES (?,?,?,?,?,?,'queued',0,?,0,?,?,?,?)`)
    .run(jobKey, jobType, JSON.stringify(range), inputVersion, authVersion, permissionDigest,
      maxAttempts, JSON.stringify({ stage: 'queued', trigger }), notBefore, now, now);
  return { inserted: res.changes === 1, jobKey, jobId: res.changes === 1 ? res.lastInsertRowid : undefined };
}

// Plan local segmentation and idempotent coalesced job enqueueing inside a single TX.
function planAndEnqueue(db, config, now, { trigger = 'poll', isCloudReviewer = false } = {}) {
  ensureTables(db, now);
  const opts = optionsOf(config);
  if (buffer.hasTables(db)) buffer.purgeExpired(db, now);

  const rolledBack = handleClockRollback(db, now);
  if (rolledBack) {
    return { action: 'clock_rollback_deferred', clockRollback: true, sealedSegments: [], enqueued: [] };
  }

  const leaseRecovery = reclaimExpiredLeases(db, now);
  db.prepare('UPDATE scheduler_state SET last_check_at=?, last_observed_now=?, updated_at=? WHERE id=1')
    .run(now, now, now);

  if (!buffer.hasTables(db)) {
    return { action: 'noop', reason: 'no_buffer', leaseRecovery, sealedSegments: [], enqueued: [] };
  }
  const ctrl = db.prepare('SELECT * FROM buffer_control WHERE id=1').get();
  if (!ctrl || ctrl.revoked || ctrl.paused) {
    if (ctrl?.revoked) {
      db.prepare("UPDATE review_jobs SET status='cancelled', updated_at=? WHERE status IN ('queued','leased','uncertain_remote')")
        .run(now);
    }
    return {
      action: 'noop',
      reason: ctrl?.revoked ? 'authorization_revoked' : ctrl?.paused ? 'buffer_paused' : 'no_buffer',
      leaseRecovery,
      sealedSegments: [],
      enqueued: []
    };
  }

  // 1. Seal idle completed segments (>= 15m idle, never touching sessions with in-flight open turns).
  const sealedSegments = buffer.sealIdleSegments(db, now, opts.segmentIdleMs);

  const state = db.prepare('SELECT * FROM scheduler_state WHERE id=1').get();
  const idleMs = state.last_valid_activity_at != null ? Math.max(0, now - state.last_valid_activity_at) : 0;
  const lightSleepDue = state.last_valid_activity_at != null && idleMs >= opts.lightSleepIdleMs;
  const deepSleepDue = state.last_valid_activity_at != null && idleMs >= opts.deepSleepIdleMs;

  const enqueued = [];

  // 2. Check all unreviewed sealed segments (coalesce into ONE single light_sleep job!).
  const allUnreviewed = db.prepare("SELECT * FROM buffer_segments WHERE status='sealed' AND auth_version=? ORDER BY segment_id ASC")
    .all(ctrl.auth_version);
  const unreviewed = isCloudReviewer
    ? allUnreviewed.filter(s => {
      try {
        const p = JSON.parse(s.permissions);
        return Boolean(p.localSave && p.cloudReview && p.crossIdentityShare);
      } catch { return false; }
    })
    : allUnreviewed;

  const proactiveUnreviewed = unreviewed.filter(s => ['turn_limit', 'token_limit', 'topic_hint', 'session_end'].includes(s.seal_reason));
  const eligibleLight = (lightSleepDue || deepSleepDue) ? unreviewed : proactiveUnreviewed;

  if (eligibleLight.length) {
    // Avoid overlapping light_sleep jobs: if one is already leased, wait for it;
    // if an unstarted queued job covers a subset, supersede it with one coalesced job.
    const activeLeased = db.prepare("SELECT 1 FROM review_jobs WHERE job_type='light_sleep' AND status='leased'").get();
    if (!activeLeased) {
      const segIds = eligibleLight.map(s => s.segment_id);
      const inputVersion = eligibleLight.reduce((acc, s) => acc + s.revision + (Number(s.reviewed_through_turn_id) || 0), 0);
      const mergedPerms = buffer.mergePermissions(eligibleLight.map(s => JSON.parse(s.permissions)));
      const jobTrigger = (lightSleepDue || deepSleepDue) ? (deepSleepDue ? 'deep_catchup' : 'idle_45m') : 'proactive';
      const candidateKey = hash(JSON.stringify(['light_sleep', { segmentIds: [...segIds].sort((a, b) => a - b) }, inputVersion, ctrl.auth_version]));
      const existingQueued = db.prepare("SELECT job_id, job_key, not_before FROM review_jobs WHERE job_type='light_sleep' AND status='queued'").all();
      let deferNotBefore = now;
      let alreadyExact = false;
      for (const q of existingQueued) {
        if (q.job_key === candidateKey) {
          alreadyExact = true;
        } else {
          deferNotBefore = Math.max(deferNotBefore, q.not_before);
          db.prepare("UPDATE review_jobs SET status='superseded', updated_at=? WHERE job_id=?").run(now, q.job_id);
        }
      }
      if (!alreadyExact) {
        const res = enqueueJob(db, {
          jobType: 'light_sleep',
          segmentIds: segIds,
          inputVersion,
          authVersion: ctrl.auth_version,
          permissionDigest: hash(JSON.stringify(mergedPerms)),
          notBefore: deferNotBefore,
          trigger: jobTrigger,
          maxAttempts: opts.maxAttempts,
          now
        });
        if (res.inserted) {
          logEvent(db, now, 'enqueue', 'light_sleep:' + jobTrigger);
          enqueued.push({ jobType: 'light_sleep', jobId: res.jobId, segmentIds: segIds, trigger: jobTrigger });
        }
      }
    }
  } else if (deepSleepDue) {
    // 3. Deep sleep: ONLY after all unreviewed segments have caught up light_sleep,
    //    AND ONLY if there is new reviewed material above deep_watermark ("无新增不调用").
    const pendingLight = db.prepare("SELECT 1 FROM review_jobs WHERE job_type='light_sleep' AND status IN ('queued','leased')").get();
    if (!pendingLight) {
      const newReviewed = db.prepare("SELECT * FROM buffer_segments WHERE status='reviewed' AND auth_version=? AND segment_id > ? ORDER BY segment_id ASC")
        .all(ctrl.auth_version, state.deep_watermark_segment)
        .filter(s => {
          if (!isCloudReviewer) return true;
          try { const p = JSON.parse(s.permissions); return Boolean(p.localSave && p.cloudReview && p.crossIdentityShare); }
          catch { return false; }
        });
      const newCands = db.prepare('SELECT candidate_id, segment_id, permissions FROM buffer_candidates WHERE auth_version=? AND candidate_id > ? ORDER BY candidate_id ASC')
        .all(ctrl.auth_version, state.deep_watermark_candidate)
        .filter(c => {
          if (!isCloudReviewer) return true;
          try { const p = JSON.parse(c.permissions); return Boolean(p.localSave && p.cloudReview && p.crossIdentityShare); }
          catch { return false; }
        });
      if (newReviewed.length || newCands.length) {
        const segIds = [...new Set([...newReviewed.map(s => s.segment_id), ...newCands.map(c => c.segment_id)])];
        const candIds = newCands.map(c => c.candidate_id);
        const inputVersion = newReviewed.reduce((a, s) => a + s.revision, 0) + candIds.length;
        const permList = [
          ...newReviewed.map(s => JSON.parse(s.permissions)),
          ...newCands.map(c => JSON.parse(c.permissions))
        ];
        const mergedPerms = buffer.mergePermissions(permList);
        const res = enqueueJob(db, {
          jobType: 'deep_sleep',
          segmentIds: segIds,
          candidateIds: candIds,
          inputVersion,
          authVersion: ctrl.auth_version,
          permissionDigest: hash(JSON.stringify(mergedPerms)),
          notBefore: now,
          trigger: 'idle_6h',
          maxAttempts: opts.maxAttempts,
          now
        });
        if (res.inserted) {
          logEvent(db, now, 'enqueue', 'deep_sleep:idle_6h');
          enqueued.push({ jobType: 'deep_sleep', jobId: res.jobId, segmentIds: segIds, candidateIds: candIds, trigger: 'idle_6h' });
        }
      }
    }
  }

  const dueQueued = db.prepare("SELECT count(*) n FROM review_jobs WHERE status='queued' AND not_before<=?").get(now).n;
  const action = (sealedSegments.length || enqueued.length || dueQueued > 0 || leaseRecovery.reclaimed > 0)
    ? 'work_planned' : 'noop';
  return {
    action,
    reason: action === 'noop' ? 'no_new_material' : 'planned',
    trigger,
    idleMs,
    leaseRecovery,
    sealedSegments,
    enqueued,
    dueQueued
  };
}

function claimNextJob(db, config, now, workerId, { isCloudReviewer = false } = {}) {
  const opts = optionsOf(config);
  const ctrl = db.prepare('SELECT * FROM buffer_control WHERE id=1').get();
  if (!ctrl || ctrl.revoked || ctrl.paused) return null;
  // Serialize review execution per identity to prevent overlapping double-reviews or race conditions.
  if (db.prepare("SELECT 1 FROM review_jobs WHERE status='leased'").get()) return null;
  const job = db.prepare(`SELECT * FROM review_jobs
    WHERE status='queued' AND not_before<=? AND auth_version=?
    ORDER BY CASE job_type WHEN 'light_sleep' THEN 0 ELSE 1 END, job_id ASC LIMIT 1`)
    .get(now, ctrl.auth_version);
  if (!job) return null;

  buffer.ensureReviewedThroughColumn(db);
  const range = JSON.parse(job.input_range);
  const segments = [];
  for (const segId of range.segmentIds || []) {
    const seg = db.prepare('SELECT * FROM buffer_segments WHERE segment_id=? AND auth_version=?').get(segId, ctrl.auth_version);
    if (!seg || seg.expires_at <= now) continue;
    const segPerms = JSON.parse(seg.permissions);
    // Never send unauthorized or noShare segments to a cloud reviewer.
    if (isCloudReviewer && (!segPerms.cloudReview || !segPerms.crossIdentityShare)) continue;
    const afterTurnId = job.job_type === 'light_sleep' ? (Number(seg.reviewed_through_turn_id) || 0) : 0;
    const turns = db.prepare("SELECT turn_id, session, source_type, content, created_at, completed_at, permissions FROM buffer_turns WHERE segment_id=? AND status='completed' AND turn_id>? ORDER BY turn_id ASC")
      .all(segId, afterTurnId).map(t => ({ ...t, permissions: JSON.parse(t.permissions) }));
    if (!turns.length) continue;
    if (isCloudReviewer && turns.some(t => !t.permissions.cloudReview || !t.permissions.crossIdentityShare)) continue;
    segments.push({ ...seg, permissions: segPerms, turns });
  }
  const candidates = [];
  for (const cid of range.candidateIds || []) {
    const c = db.prepare('SELECT * FROM buffer_candidates WHERE candidate_id=? AND auth_version=?').get(cid, ctrl.auth_version);
    if (!c || c.expires_at <= now) continue;
    const cPerms = JSON.parse(c.permissions);
    if (isCloudReviewer && (!cPerms.cloudReview || !cPerms.crossIdentityShare)) continue;
    candidates.push({
      ...c,
      evidence_turn_ids: JSON.parse(c.evidence_turn_ids),
      links: c.links ? JSON.parse(c.links) : [],
      permissions: cPerms
    });
  }
  if (!segments.length && !candidates.length) {
    const cancelReason = isCloudReviewer ? 'cloud_review_not_permitted' : 'inputs_expired';
    db.prepare("UPDATE review_jobs SET status='cancelled', progress=json_set(COALESCE(progress,'{}'),'$.cancelReason',?), updated_at=? WHERE job_id=?")
      .run(cancelReason, now, job.job_id);
    return null;
  }

  let progress = {};
  try { progress = JSON.parse(job.progress || '{}'); } catch { /* ignore */ }
  progress.stage = 'claimed';
  progress.claimedAt = now;
  db.prepare(`UPDATE review_jobs
    SET status='leased', lease_owner=?, lease_expires_at=?, attempts=attempts+1, progress=?, updated_at=?
    WHERE job_id=? AND status='queued'`)
    .run(workerId, now + opts.leaseTtlMs, JSON.stringify(progress), now, job.job_id);

  const mergedPerms = buffer.mergePermissions([
    ...segments.map(s => s.permissions),
    ...candidates.map(c => c.permissions)
  ]);

  return {
    jobId: job.job_id,
    jobKey: job.job_key,
    jobType: job.job_type,
    authVersion: job.auth_version,
    inputVersion: job.input_version,
    attempts: job.attempts + 1,
    maxAttempts: job.max_attempts,
    eligibleForCloud: Boolean(mergedPerms.cloudReview && mergedPerms.crossIdentityShare),
    permissions: mergedPerms,
    segments,
    candidates
  };
}

// One-shot check entry point. Uses short SQLite transactions so the reviewer
// runs completely outside any DB lock (zero foreground blocking).
// Supports multi-segment batching and intra-segment checkpoint resumption via maxBatches.
async function runCheck(config, { reviewer = null, onCommit = null, workerId = 'worker-' + randomUUID().slice(0, 8),
  trigger = 'poll', simulateCrashAt = null, isCloudReviewer = false, maxBatches = 1 } = {}) {
  const executed = [];
  let planSummary = null;
  const batchCap = Number.isSafeInteger(maxBatches) && maxBatches > 0 ? maxBatches : 1;
  let lightBatchesRun = 0;
  let deepBatchesRun = 0;
  let remainingSealedSegments = 0;
  let hasMoreWork = false;

  const maxLoops = Math.min(batchCap + 2, 64);
  for (let pass = 0; pass < maxLoops; pass++) {
    const step1 = transaction(config, (db, now) => {
      const plan = planAndEnqueue(db, config, now, { trigger, isCloudReviewer });
      if (pass === 0) planSummary = plan;
      if (plan.clockRollback || plan.action === 'noop' || typeof reviewer !== 'function') {
        return { plan, claimed: null, now };
      }
      const claimed = claimNextJob(db, config, now, workerId, { isCloudReviewer });
      return { plan, claimed, now };
    });

    if (step1.plan.clockRollback) {
      return { ...step1.plan, executed, hasMoreWork: false, remainingSealedSegments: 0 };
    }
    if (!step1.claimed) break;

    const job = step1.claimed;
    if (simulateCrashAt === 'claimed') {
      executed.push({ jobId: job.jobId, jobType: job.jobType, status: 'crashed_before_dispatch' });
      break;
    }

    // Mark dispatched BEFORE invoking reviewer so mid-call crash marks billing_uncertain=1!
    const dispatched = transaction(config, (db, now) => {
      const row = db.prepare("SELECT progress FROM review_jobs WHERE job_id=? AND status='leased' AND lease_owner=?")
        .get(job.jobId, workerId);
      if (!row) return false;
      let progress = {};
      try { progress = JSON.parse(row.progress || '{}'); } catch { /* ignore */ }
      progress.stage = 'dispatched';
      progress.dispatchedAt = now;
      return db.prepare("UPDATE review_jobs SET progress=?, updated_at=? WHERE job_id=? AND lease_owner=?")
        .run(JSON.stringify(progress), now, job.jobId, workerId).changes === 1;
    });
    if (!dispatched) break;

    if (simulateCrashAt === 'dispatched') {
      executed.push({ jobId: job.jobId, jobType: job.jobType, status: 'crashed_during_dispatch' });
      break;
    }

    let reviewOutput;
    try {
      reviewOutput = await reviewer({
        identity: config.identity,
        jobId: job.jobId,
        jobKey: job.jobKey,
        workerId,
        jobType: job.jobType,
        authVersion: job.authVersion,
        segments: job.segments,
        candidates: job.candidates
      });
    } catch (err) {
      const isUncertain = err?.uncertain !== false;
      const cancelJob = err?.cancelJob === true;
      const preserveAttempts = err?.preserveAttempts === true;
      const requeueDelayMs = Number.isSafeInteger(err?.requeueDelayMs) && err.requeueDelayMs >= 0 ? err.requeueDelayMs : 60000;
      const errorCode = typeof err?.code === 'string' ? err.code : 'reviewer_error';
      const shouldNotify = Boolean(err?.shouldNotify);
      transaction(config, (db, now) => {
        const row = db.prepare("SELECT attempts, max_attempts, progress FROM review_jobs WHERE job_id=? AND lease_owner=?")
          .get(job.jobId, workerId);
        if (!row) return;
        let progress = {};
        try { progress = JSON.parse(row.progress || '{}'); } catch { /* ignore */ }
        progress.lastErrorCode = errorCode;
        if (cancelJob) {
          progress.stage = 'cancelled_by_reviewer';
          db.prepare(`UPDATE review_jobs
            SET status='cancelled', lease_owner=NULL, lease_expires_at=NULL, progress=?, updated_at=?
            WHERE job_id=?`).run(JSON.stringify(progress), now, job.jobId);
          logEvent(db, now, 'cancel', errorCode);
        } else if (isUncertain) {
          progress.stage = 'uncertain_remote_error';
          db.prepare(`UPDATE review_jobs
            SET status='uncertain_remote', billing_uncertain=1, lease_owner=NULL, lease_expires_at=NULL,
                progress=?, updated_at=?
            WHERE job_id=?`).run(JSON.stringify(progress), now, job.jobId);
          db.prepare('UPDATE scheduler_state SET uncertain_billing_count=uncertain_billing_count+1, updated_at=? WHERE id=1')
            .run(now);
          logEvent(db, now, 'error', 'reviewer_uncertain_remote');
        } else {
          const effectiveAttempts = preserveAttempts ? Math.max(0, row.attempts - 1) : row.attempts;
          const retry = preserveAttempts || row.attempts < row.max_attempts;
          progress.stage = retry ? 'requeued_after_local_error' : 'failed';
          db.prepare(`UPDATE review_jobs
            SET status=?, attempts=?, lease_owner=NULL, lease_expires_at=NULL, progress=?, not_before=?, updated_at=?
            WHERE job_id=?`).run(retry ? 'queued' : 'failed', effectiveAttempts, JSON.stringify(progress), now + requeueDelayMs, now, job.jobId);
          logEvent(db, now, 'error', retry ? 'reviewer_local_retry:' + errorCode : 'reviewer_failed:' + errorCode);
        }
      });
      executed.push({
        jobId: job.jobId,
        jobType: job.jobType,
        status: cancelJob ? 'cancelled' : isUncertain ? 'uncertain_remote' : (preserveAttempts ? 'deferred' : 'failed'),
        reason: errorCode,
        billingUncertain: !cancelJob && isUncertain,
        ...(shouldNotify ? { shouldNotify: true } : {})
      });
      break;
    }

    // Commit validated reviewer output in short TX #3 (re-checks auth_version, revocation, tombstones!).
    const committed = transaction(config, (db, now) => {
      buffer.ensureReviewedThroughColumn(db);
      const ctrl = db.prepare('SELECT * FROM buffer_control WHERE id=1').get();
      const row = db.prepare("SELECT * FROM review_jobs WHERE job_id=? AND status='leased' AND lease_owner=?")
        .get(job.jobId, workerId);
      if (!row || !ctrl || ctrl.revoked || ctrl.auth_version !== job.authVersion) {
        if (row) {
          db.prepare("UPDATE review_jobs SET status='cancelled', lease_owner=NULL, lease_expires_at=NULL, progress=json_set(COALESCE(progress,'{}'),'$.cancelReason','revoked_during_run'), updated_at=? WHERE job_id=?")
            .run(now, job.jobId);
        }
        return { status: 'cancelled', savedCandidates: 0 };
      }

      let savedCandidates = 0;
      let commitMeta = {};
      if (typeof onCommit === 'function') {
        const custom = onCommit(db, now, job, reviewOutput) || {};
        if (custom.status === 'cancelled') {
          db.prepare("UPDATE review_jobs SET status='cancelled', lease_owner=NULL, lease_expires_at=NULL, progress=json_set(COALESCE(progress,'{}'),'$.cancelReason',?), updated_at=? WHERE job_id=?")
            .run(custom.reason || 'cancelled_by_commit', now, job.jobId);
          return { status: 'cancelled', savedCandidates: 0, ...custom };
        }
        savedCandidates = Number(custom.savedCandidates) || 0;
        commitMeta = custom;
      } else {
        const outCandidates = Array.isArray(reviewOutput?.candidates) ? reviewOutput.candidates : [];
        for (const cand of outCandidates) {
          const res = buffer.saveCandidate(db, {
            ...cand,
            authVersion: job.authVersion
          }, now);
          if (res.saved) savedCandidates++;
        }
      }

      let remainingSealed = 0;
      const reviewedSegments = [];
      const partialSegments = [];
      if (job.jobType === 'light_sleep') {
        if (commitMeta.segmentCoverage && typeof commitMeta.segmentCoverage === 'object') {
          const markReviewed = db.prepare("UPDATE buffer_segments SET status='reviewed', reviewed_through_turn_id=MAX(reviewed_through_turn_id, ?), revision=revision+1 WHERE segment_id=? AND status='sealed' AND auth_version=?");
          const markPartial = db.prepare("UPDATE buffer_segments SET reviewed_through_turn_id=MAX(reviewed_through_turn_id, ?), revision=revision+1 WHERE segment_id=? AND status='sealed' AND auth_version=?");
          for (const [segIdStr, cov] of Object.entries(commitMeta.segmentCoverage)) {
            const segId = Number(segIdStr);
            if (!Number.isSafeInteger(segId) || !cov) continue;
            if (cov.fullyCovered) {
              if (markReviewed.run(cov.lastTurnId || 0, segId, job.authVersion).changes === 1) reviewedSegments.push(segId);
            } else {
              if (markPartial.run(cov.lastTurnId || 0, segId, job.authVersion).changes === 1) {
                partialSegments.push({ segmentId: segId, reviewedThroughTurnId: cov.lastTurnId || 0 });
              }
            }
          }
        } else {
          const markSeg = db.prepare("UPDATE buffer_segments SET status='reviewed', reviewed_through_turn_id=COALESCE(end_turn_id, reviewed_through_turn_id), revision=revision+1 WHERE segment_id=? AND status='sealed' AND auth_version=?");
          for (const seg of job.segments) {
            if (markSeg.run(seg.segment_id, job.authVersion).changes === 1) reviewedSegments.push(seg.segment_id);
          }
        }
        db.prepare('UPDATE scheduler_state SET last_light_sleep_at=?, updated_at=? WHERE id=1').run(now, now);
        const left = db.prepare("SELECT permissions FROM buffer_segments WHERE status='sealed' AND auth_version=?").all(job.authVersion);
        remainingSealed = isCloudReviewer
          ? left.filter(s => { try { const p = JSON.parse(s.permissions); return Boolean(p.localSave && p.cloudReview && p.crossIdentityShare); } catch { return false; } }).length
          : left.length;
      } else if (job.jobType === 'deep_sleep') {
        const coveredSegs = Array.isArray(commitMeta.sentSegmentIds) ? commitMeta.sentSegmentIds : job.segments.map(s => s.segment_id);
        const maxSeg = coveredSegs.reduce((m, id) => Math.max(m, id), 0);
        let maxCand = 0;
        if (commitMeta.truncated && Array.isArray(commitMeta.sentCandidateIds)) {
          maxCand = commitMeta.sentCandidateIds.reduce((m, id) => Math.max(m, id), 0);
        } else {
          maxCand = db.prepare('SELECT COALESCE(MAX(candidate_id), 0) AS m FROM buffer_candidates WHERE auth_version=?')
            .get(job.authVersion).m;
        }
        db.prepare(`UPDATE scheduler_state
          SET last_deep_sleep_at=?,
              deep_watermark_segment=MAX(deep_watermark_segment, ?),
              deep_watermark_candidate=MAX(deep_watermark_candidate, ?),
              updated_at=?
          WHERE id=1`).run(now, maxSeg, maxCand, now);
      }

      db.prepare(`UPDATE review_jobs
        SET status='succeeded', lease_owner=NULL, lease_expires_at=NULL,
            progress=json_set(COALESCE(progress,'{}'),'$.stage','succeeded','$.savedCandidates',?),
            updated_at=?
        WHERE job_id=?`).run(savedCandidates, now, job.jobId);
      logEvent(db, now, 'complete', job.jobType + ':succeeded');
      return {
        ...commitMeta,
        status: commitMeta.status === 'duplicate' ? 'duplicate' : 'succeeded',
        savedCandidates,
        ...(job.jobType === 'light_sleep' ? { reviewedSegments, partialSegments, remainingSealed } : {})
      };
    });

    executed.push({ jobId: job.jobId, jobType: job.jobType, ...committed });
    if (committed.status === 'cancelled') break;
    if (job.jobType === 'light_sleep') {
      lightBatchesRun++;
      remainingSealedSegments = committed.remainingSealed || 0;
      if (remainingSealedSegments > 0) {
        hasMoreWork = true;
        if (lightBatchesRun >= batchCap) break;
        continue;
      }
      hasMoreWork = false;
      // All light_sleep segments are now reviewed; continue loop so deep_sleep can follow up if idle >= 6h!
      continue;
    }
    if (job.jobType === 'deep_sleep') {
      deepBatchesRun++;
      if (committed.truncated) {
        hasMoreWork = true;
        if (deepBatchesRun < batchCap) continue;
      }
      break;
    }
    break;
  }

  return {
    ...(planSummary || { action: 'noop', reason: 'no_new_material' }),
    action: executed.length ? 'executed' : (planSummary?.action || 'noop'),
    executed,
    hasMoreWork,
    remainingSealedSegments
  };
}

// Synchronous, purely local, non-network fallback when no OS scheduler is installed.
function hostActivityCatchup(config) {
  return transaction(config, (db, now) => {
    const plan = planAndEnqueue(db, config, now, { trigger: 'host_activity_fallback' });
    const state = db.prepare('SELECT scheduler_mode FROM scheduler_state WHERE id=1').get();
    return {
      ...plan,
      mode: state?.scheduler_mode || 'fallback_host_activity',
      networkUsed: false
    };
  });
}

function inspectScheduler(config) {
  return transaction(config, (db, now) => {
    if (!hasTables(db)) {
      return { initialized: false, state: null, jobs: [], events: [] };
    }
    const state = db.prepare('SELECT * FROM scheduler_state WHERE id=1').get();
    const jobs = db.prepare('SELECT * FROM review_jobs ORDER BY job_id ASC').all().map(j => ({
      ...j,
      input_range: JSON.parse(j.input_range),
      progress: JSON.parse(j.progress || '{}'),
      billing_uncertain: Boolean(j.billing_uncertain)
    }));
    const events = db.prepare('SELECT * FROM scheduler_events ORDER BY event_id DESC LIMIT 50').all();
    return { initialized: true, now, state, jobs, events };
  });
}

// --- Per-identity opt-in review configuration (strictly separate from daily settings.json; default OFF) ---

function reviewConfigPath(directory, identity) {
  if (typeof directory !== 'string' || !path.isAbsolute(directory)) {
    throw new Error('需要绝对路径 --data');
  }
  if (typeof identity !== 'string' || !/^[a-z][a-z0-9_-]{0,47}$/.test(identity)) {
    throw new Error('无效的身份标识');
  }
  return path.join(directory, 'identities', 'id-' + identity, 'review-config.json');
}

function sanitizeReviewConfig(raw, directory, identity) {
  const src = raw && typeof raw === 'object' ? raw : {};
  if (src.identity != null && src.identity !== identity) {
    throw new Error('回顾配置中的身份标识与参数不匹配');
  }
  const sb = src.shortTermBuffer && typeof src.shortTermBuffer === 'object' ? src.shortTermBuffer : {};
  const sc = src.scheduler && typeof src.scheduler === 'object' ? src.scheduler : {};
  const cr = src.cloudReview && typeof src.cloudReview === 'object' ? src.cloudReview : {};
  for (const forbidden of ['apiKey', 'secret', 'token', 'authorization']) {
    if (Object.hasOwn(src, forbidden) || Object.hasOwn(cr, forbidden)) {
      throw new Error('回顾配置文件禁止存放明文密钥或令牌');
    }
  }
  return {
    directory,
    identity,
    ...(typeof src.timeZone === 'string' && src.timeZone.trim() ? { timeZone: src.timeZone.trim() } : {}),
    contextReview: { enabled: src.contextReview?.enabled === true, shareExtra: src.contextReview?.shareExtra === true },
    personalityEvolution: { enabled: src.personalityEvolution?.enabled === true },
    shortTermBuffer: {
      enabled: sb.enabled === true,
      ...(Number.isSafeInteger(sb.ttlMs) ? { ttlMs: sb.ttlMs } : {}),
      ...(Number.isSafeInteger(sb.byteLimit) ? { byteLimit: sb.byteLimit } : {}),
      ...(Number.isSafeInteger(sb.segmentIdleMs) ? { segmentIdleMs: sb.segmentIdleMs } : {}),
      ...(Number.isSafeInteger(sb.maxTurnsPerSegment) ? { maxTurnsPerSegment: sb.maxTurnsPerSegment } : {}),
      ...(Number.isSafeInteger(sb.maxTokensPerSegment) ? { maxTokensPerSegment: sb.maxTokensPerSegment } : {}),
      cloudReviewAuthorized: sb.cloudReviewAuthorized === true
    },
    scheduler: {
      ...(Number.isSafeInteger(sc.checkIntervalMs) ? { checkIntervalMs: sc.checkIntervalMs } : {}),
      ...(Number.isSafeInteger(sc.segmentIdleMs) ? { segmentIdleMs: sc.segmentIdleMs } : {}),
      ...(Number.isSafeInteger(sc.lightSleepIdleMs) ? { lightSleepIdleMs: sc.lightSleepIdleMs } : {}),
      ...(Number.isSafeInteger(sc.deepSleepIdleMs) ? { deepSleepIdleMs: sc.deepSleepIdleMs } : {}),
      ...(Number.isSafeInteger(sc.leaseTtlMs) ? { leaseTtlMs: sc.leaseTtlMs } : {}),
      ...(Number.isSafeInteger(sc.maxAttempts) ? { maxAttempts: sc.maxAttempts } : {}),
      ...(Number.isSafeInteger(sc.maxBatches) && sc.maxBatches > 0 ? { maxBatches: sc.maxBatches } : {})
    },
    cloudReview: {
      enabled: cr.enabled === true,
      provider: typeof cr.provider === 'string' && cr.provider.trim() ? cr.provider.trim() : 'deepseek',
      ...(typeof cr.model === 'string' && cr.model.trim() ? { model: cr.model.trim() } : {}),
      ...(typeof cr.endpoint === 'string' && cr.endpoint.trim() ? { endpoint: cr.endpoint.trim() } : {}),
      ...(cr.pricing !== undefined ? { pricing: cr.pricing } : {}),
      identityConsent: cr.identityConsent === true,
      termsReviewed: cr.termsReviewed === true,
      allowLocalTestEndpoint: cr.allowLocalTestEndpoint === true,
      ...(Number.isSafeInteger(cr.timeoutMs) ? { timeoutMs: cr.timeoutMs } : {}),
      ...(Number.isSafeInteger(cr.maxInputTokens) ? { maxInputTokens: cr.maxInputTokens } : {}),
      ...(Number.isSafeInteger(cr.maxOutputTokens) ? { maxOutputTokens: cr.maxOutputTokens } : {}),
      ...(typeof cr.host === 'string' && cr.host.trim() ? { host: cr.host.trim() } : {}),
      ...(typeof cr.secretsDirectory === 'string' && path.isAbsolute(cr.secretsDirectory) ? { secretsDirectory: cr.secretsDirectory } : {}),
      ...(typeof cr.budgetDirectory === 'string' && path.isAbsolute(cr.budgetDirectory) ? { budgetDirectory: cr.budgetDirectory } : {})
    }
  };
}

function loadReviewConfig(directory, identity, { configPath } = {}) {
  const file = configPath ? (path.isAbsolute(configPath) ? configPath : (() => { throw new Error('配置路径必须为绝对路径'); })())
    : reviewConfigPath(directory, identity);
  if (!fs.existsSync(file)) {
    return { exists: false, path: file, config: sanitizeReviewConfig({}, directory, identity) };
  }
  const raw = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  return { exists: true, path: file, config: sanitizeReviewConfig(raw, directory, identity) };
}

function saveReviewConfig(directory, identity, patch = {}, { configPath } = {}) {
  const file = configPath ? (path.isAbsolute(configPath) ? configPath : (() => { throw new Error('配置路径必须为绝对路径'); })())
    : reviewConfigPath(directory, identity);
  const sanitized = sanitizeReviewConfig(patch, directory, identity);
  const stored = {
    version: 1,
    identity,
    ...(sanitized.timeZone ? { timeZone: sanitized.timeZone } : {}),
    contextReview: sanitized.contextReview,
    personalityEvolution: sanitized.personalityEvolution,
    shortTermBuffer: sanitized.shortTermBuffer,
    scheduler: sanitized.scheduler,
    cloudReview: sanitized.cloudReview
  };
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = file + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(stored, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
  return { saved: true, path: file, config: sanitized };
}

// --- Optional Windows Task Scheduler wrapper (injectable runner, never auto-run in tests) ---

function taskNames(identity) {
  if (typeof identity !== 'string' || !/^[a-z][a-z0-9_-]{0,47}$/.test(identity)) {
    throw new Error('无效的身份标识');
  }
  const base = 'LingMemory-Check-' + identity;
  return { periodic: base, logon: base + '-OnLogon' };
}

function defaultRunner(cmd, args) {
  const res = spawnSync(cmd, args, { encoding: 'utf8', windowsHide: true, timeout: 8000 });
  return { status: res.status ?? 1, stdout: res.stdout || '', stderr: res.stderr || '' };
}

function buildCheckCommand(config, scriptPath, trigger = 'poll', { configPath } = {}) {
  const nodeExe = process.execPath;
  const script = scriptPath || path.resolve(__dirname, '../scripts/schedule.cjs');
  const checkStr = nodeExe + script + config.directory + (configPath || '');
  if (/["$`!\r\n]/.test(checkStr)) {
    throw new Error('调度路径包含不安全字符');
  }
  if (configPath && !path.isAbsolute(configPath)) {
    throw new Error('需要绝对路径 --config');
  }
  const cfgPart = configPath ? ` --config "${configPath}"` : '';
  return `"${nodeExe}" "${script}" check --data "${config.directory}" --identity "${config.identity}" --trigger ${trigger}${cfgPart}`;
}

function installTask(config, { intervalMinutes = 5, includeOnLogon = true, dryRun = false, scriptPath, configPath, runner = defaultRunner } = {}) {
  const names = taskNames(config.identity);
  if (!path.isAbsolute(config.directory)) throw new Error('需要绝对路径 --data');
  const mins = Math.max(1, Math.min(Number(intervalMinutes) || 5, 1440));
  const periodicCmd = buildCheckCommand(config, scriptPath, 'poll', { configPath });
  const commands = [
    { exe: 'schtasks.exe', args: ['/Create', '/F', '/TN', names.periodic, '/SC', 'MINUTE', '/MO', String(mins), '/TR', periodicCmd] }
  ];
  if (includeOnLogon) {
    const logonCmd = buildCheckCommand(config, scriptPath, 'startup', { configPath });
    commands.push({ exe: 'schtasks.exe', args: ['/Create', '/F', '/TN', names.logon, '/SC', 'ONLOGON', '/TR', logonCmd] });
  }
  if (dryRun) return { installed: false, dryRun: true, taskNames: names, commands };
  for (const c of commands) {
    const out = runner(c.exe, c.args);
    if (out.status !== 0) throw new Error('计划任务安装失败: ' + (out.stderr || out.stdout || out.status));
  }
  transaction(config, (db, now) => {
    ensureTables(db, now);
    db.prepare("UPDATE scheduler_state SET scheduler_mode='installed', updated_at=? WHERE id=1").run(now);
    logEvent(db, now, 'task', 'task_installed');
  });
  return { installed: true, dryRun: false, taskNames: names, commands };
}

function taskStatus(config, { dryRun = false, runner = defaultRunner } = {}) {
  const names = taskNames(config.identity);
  const queryArgs = ['/Query', '/TN', names.periodic, '/FO', 'LIST'];
  const dbState = inspectScheduler(config);
  if (dryRun) return { dryRun: true, taskNames: names, command: { exe: 'schtasks.exe', args: queryArgs }, scheduler: dbState.state };
  const res = runner('schtasks.exe', queryArgs);
  const exists = res.status === 0;
  const paused = exists && /Disabled|已禁用/i.test(res.stdout);
  return {
    installed: exists,
    paused,
    mode: exists ? (paused ? 'paused' : 'installed') : 'fallback_host_activity',
    taskNames: names,
    scheduler: dbState.state
  };
}

function pauseTask(config, { dryRun = false, runner = defaultRunner } = {}) {
  const names = taskNames(config.identity);
  const commands = [
    { exe: 'schtasks.exe', args: ['/Change', '/TN', names.periodic, '/DISABLE'] },
    { exe: 'schtasks.exe', args: ['/Change', '/TN', names.logon, '/DISABLE'] }
  ];
  if (dryRun) return { paused: false, dryRun: true, taskNames: names, commands };
  const first = runner(commands[0].exe, commands[0].args);
  if (first.status !== 0) throw new Error('暂停计划任务失败: ' + (first.stderr || first.stdout || first.status));
  runner(commands[1].exe, commands[1].args); // optional logon task
  transaction(config, (db, now) => {
    ensureTables(db, now);
    db.prepare("UPDATE scheduler_state SET scheduler_mode='paused', updated_at=? WHERE id=1").run(now);
    logEvent(db, now, 'task', 'task_paused');
  });
  return { paused: true, dryRun: false, taskNames: names };
}

function uninstallTask(config, { dryRun = false, runner = defaultRunner } = {}) {
  const names = taskNames(config.identity);
  const commands = [
    { exe: 'schtasks.exe', args: ['/Delete', '/TN', names.periodic, '/F'] },
    { exe: 'schtasks.exe', args: ['/Delete', '/TN', names.logon, '/F'] }
  ];
  if (dryRun) return { uninstalled: false, dryRun: true, taskNames: names, commands };
  const first = runner(commands[0].exe, commands[0].args);
  if (first.status !== 0 && !/找不到|cannot find/i.test(first.stderr + first.stdout)) {
    throw new Error('卸载计划任务失败: ' + (first.stderr || first.stdout || first.status));
  }
  runner(commands[1].exe, commands[1].args);
  transaction(config, (db, now) => {
    ensureTables(db, now);
    db.prepare("UPDATE scheduler_state SET scheduler_mode='fallback_host_activity', updated_at=? WHERE id=1").run(now);
    logEvent(db, now, 'task', 'task_uninstalled');
  });
  return { uninstalled: true, mode: 'fallback_host_activity', dryRun: false, taskNames: names };
}

module.exports = {
  CHECK_INTERVAL_MS,
  SEGMENT_IDLE_MS,
  LIGHT_SLEEP_IDLE_MS,
  DEEP_SLEEP_IDLE_MS,
  LEASE_TTL_MS,
  DEFAULT_MAX_ATTEMPTS,
  optionsOf,
  hasTables,
  ensureTables,
  recordActivity,
  reclaimExpiredLeases,
  runCheck,
  hostActivityCatchup,
  inspectScheduler,
  reviewConfigPath,
  loadReviewConfig,
  saveReviewConfig,
  taskNames,
  installTask,
  taskStatus,
  pauseTask,
  uninstallTask
};
