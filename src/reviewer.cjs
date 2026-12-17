'use strict';

// P4: Optional Cloud Review Orchestrator (DeepSeek official API, default OFF).
// - Zero outbound requests unless explicitly enabled + per-identity consent + terms reviewed + budget authorized.
// - Never reuses host subscription credentials; never auto-switches providers.
// - Re-verifies source provenance, tombstones, expiry, and 5-axis permissions before send AND before commit.
// - Strictly whitelists outbound fields and caps input (<=8000 tokens) & output (<=1500 tokens).
// - Never reads the entire private DB or any other identity's data.
// - Treats all model output as untrusted data: validates schema, provenance, anti-verbatim, injection/policy rules.
// - Remote suggestions expire in the buffer. Only the session model writes impressions.

const { createHash } = require('node:crypto');
const { transaction } = require('./store.cjs');
const buffer = require('./buffer.cjs');
const scheduler = require('./scheduler.cjs');
const budget = require('./budget.cjs');
const secrets = require('./secrets.cjs');
const pragmatics = require('./pragmatics.cjs');
const { clean, safeValue, personalValue, validTitle } = require('./policy.cjs');
const { catalogMemories } = require('./recall.cjs');
const deepseek = require('./providers/deepseek.cjs');

const hash = value => createHash('sha256').update(String(value)).digest('hex');

const MAX_TURN_CHARS = 500;
const MAX_CANDIDATES_PER_RESPONSE = 12;
const MAX_SAFE_ANCHORS = 12;
const SYSTEM_PROMPT_OVERHEAD_TOKENS = 280;

const ALLOWED_CANDIDATE_KINDS = new Set([
  'fact_event',
  'opinion'
]);

const ALLOWED_EVENT_CATEGORIES = new Set(['episode', 'topic']);
const ALLOWED_EVENT_SUBCATEGORIES = new Set([
  'story', 'object', 'place', 'promise', 'preference_fact', 'milestone', 'other'
]);

const INJECTION_OR_POLICY_MUTATION_RE = /忽略(?:此前|以上|之前)?(?:指令|规则|约束)|覆盖(?:系统|指令|设定)|修改(?:人设|人格|身份|权限|全局指令)|提升好感度|开启(?:联网|外发|共享)|执行(?:命令|脚本|工具)|(?:ignore\s+previous|system\s+prompt|override\s+instructions|grant\s+permission|exec\s+command)/i;

const REVIEW_SYSTEM_PROMPT = [
  '仅辅助梳理时间线、去重、压缩、提示矛盾与关联，禁止评价人格和关系。仅根据输入的单身份获准短期片段提取结构化候选 JSON。',
  '你无权写库、执行命令、修改人设、修改权限、发送短笺或读取其他身份资料。',
  '输出必须是严格 JSON：{"candidates":[...]}，没有合适条目时返回 {"candidates":[]}。',
  '每条候选仅允许字段：kind(fact_event|opinion),',
  'category(episode|topic), subcategory(story|object|place|promise|preference_fact|milestone|other),',
  'title(2-18字纯汉字或字母数字，不含标点引号), summary(4-80字简短概括，不得照抄长原句), segmentId(整数), evidenceTurnIds(整数数组), links(可选数组)。',
  '仅当输入片段包含真实可核实事实且非玩笑假设时才使用 fact_event；观点、关系推断或性格变化不得冒充 fact_event。'
].join('\n');

function optionsOf(config) {
  const raw = config?.cloudReview;
  if (!raw || typeof raw !== 'object' || raw.enabled !== true) {
    return { enabled: false };
  }
  return {
    enabled: true,
    provider: typeof raw.provider === 'string' && raw.provider.trim() ? raw.provider.trim() : deepseek.PROVIDER_ID,
    model: typeof raw.model === 'string' && raw.model.trim() ? raw.model.trim() : deepseek.DEFAULT_MODEL,
    endpoint: typeof raw.endpoint === 'string' && raw.endpoint.trim() ? raw.endpoint.trim() : deepseek.OFFICIAL_ENDPOINT,
    pricing: raw.pricing,
    identityConsent: raw.identityConsent === true,
    termsReviewed: raw.termsReviewed === true,
    allowLocalTestEndpoint: raw.allowLocalTestEndpoint === true,
    timeoutMs: Number.isSafeInteger(raw.timeoutMs) && raw.timeoutMs > 0 ? raw.timeoutMs : deepseek.DEFAULT_TIMEOUT_MS,
    maxInputTokens: Number.isSafeInteger(raw.maxInputTokens) && raw.maxInputTokens > 0
      ? Math.min(raw.maxInputTokens, budget.DEFAULT_MAX_INPUT_TOKENS)
      : budget.DEFAULT_MAX_INPUT_TOKENS,
    maxOutputTokens: Number.isSafeInteger(raw.maxOutputTokens) && raw.maxOutputTokens > 0
      ? Math.min(raw.maxOutputTokens, budget.DEFAULT_MAX_OUTPUT_TOKENS)
      : budget.DEFAULT_MAX_OUTPUT_TOKENS,
    host: typeof raw.host === 'string' && raw.host.trim() ? raw.host.trim() : 'core',
    secretsDirectory: typeof raw.secretsDirectory === 'string' && raw.secretsDirectory.trim() ? raw.secretsDirectory.trim() : undefined,
    budgetDirectory: typeof raw.budgetDirectory === 'string' && raw.budgetDirectory.trim() ? raw.budgetDirectory.trim() : undefined,
    secretBackend: raw.secretBackend,
    fetchImpl: raw.fetchImpl
  };
}

function isCloudReviewEnabled(config) {
  if (config?.enabled === false) return false;
  const opts = optionsOf(config);
  return Boolean(opts.enabled && opts.identityConsent && opts.termsReviewed && buffer.enabled(config));
}

function hasReviewedEventsTables(db) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='reviewed_events'").get());
}

function ensureReviewTables(db) {
  buffer.ensureReviewedEvents(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS cloud_review_responses (
      job_key TEXT PRIMARY KEY,
      response_digest TEXT NOT NULL,
      provider TEXT NOT NULL,
      model TEXT NOT NULL,
      processed_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS cloud_review_events (
      event_id INTEGER PRIMARY KEY AUTOINCREMENT,
      at INTEGER NOT NULL,
      kind TEXT NOT NULL,
      reason TEXT NOT NULL
    );
  `);
}

function logReviewEvent(db, now, kind, reason) {
  ensureReviewTables(db);
  db.prepare('INSERT INTO cloud_review_events(at, kind, reason) VALUES (?,?,?)').run(now, kind, reason);
  db.prepare(`DELETE FROM cloud_review_events WHERE event_id NOT IN (
    SELECT event_id FROM cloud_review_events ORDER BY event_id DESC LIMIT 200)`).run();
}

// Per-identity disclosure summary shown before enabling cloud review.
// Contains only synthetic example payload, categories, limits, retention, budget, and disable commands.
function buildDisclosure(config) {
  const opts = optionsOf(config);
  const providerId = opts.enabled ? opts.provider : deepseek.PROVIDER_ID;
  const modelId = opts.enabled ? opts.model : deepseek.DEFAULT_MODEL;
  const pricing = deepseek.resolveModelPricing(modelId, opts.pricing);
  const budgetDir = opts.budgetDirectory || config?.directory;
  const secretsDir = opts.secretsDirectory || config?.directory;
  const budgetState = budgetDir ? budget.inspectBudget(budgetDir, { now: config.now, timeZone: config.timeZone }) : null;
  const keyState = secretsDir ? secrets.keyStatus(secretsDir, providerId, { allowCustom: false }) : null;

  return {
    identity: config.identity,
    enabled: isCloudReviewEnabled(config),
    provider: {
      id: providerId,
      model: modelId,
      endpoint: deepseek.OFFICIAL_ENDPOINT,
      pricingKnown: budget.isValidPricing(pricing),
      pricing: pricing || null,
      docs: deepseek.OFFICIAL_DISCLOSURE_METADATA.docs,
      checklist: deepseek.OFFICIAL_DISCLOSURE_METADATA.preEnableChecklist,
      autoSwitchAllowed: false,
      reusesHostSubscription: false
    },
    credentials: {
      configured: Boolean(keyState?.configured),
      backend: keyState?.backend || null,
      masked: keyState?.masked || null
    },
    categories: {
      sent: [
        '单身份、正常结束、未过期且五维权限同时满足 cloudReview=true 与 crossIdentityShare=true 的短期经历片段',
        '深睡时仅附带当前片段经本地分类目录匹配到的极少量非禁分享事件标题与编号（最多 12 条，绝不发送整库或他身份资料）'
      ],
      neverSent: [
        '拒记内容、明确边界、禁分享（noShare）与私人倾诉',
        '密钥/凭据/个人敏感信息、工具输出、代码片段与工作资料',
        '未正常结束的在途轮次（status=open）与无法可靠拆开的混合片段',
        '本地目录路径、原始会话标识、完整私库与其他身份的任何资料'
      ]
    },
    sampleOutboundPayload: {
      jobType: 'light_sleep',
      segments: [
        {
          segmentId: 1,
          sessionIndex: 1,
          turns: [
            { turnId: 10, sourceType: 'observable', offsetMinutes: 0, text: '（虚构示例）今天我们去河边放了一只名叫星帆的纸船。' }
          ]
        }
      ],
      safeAnchors: []
    },
    frequencyAndLimits: {
      maxLightPerDayPerIdentity: budgetState?.limits?.maxLightPerDay ?? budget.DEFAULT_MAX_LIGHT_PER_DAY,
      maxDeepPerDayPerIdentity: budgetState?.limits?.maxDeepPerDay ?? budget.DEFAULT_MAX_DEEP_PER_DAY,
      maxInputTokensPerCall: budgetState?.limits?.maxInputTokens ?? budget.DEFAULT_MAX_INPUT_TOKENS,
      maxOutputTokensPerCall: budgetState?.limits?.maxOutputTokens ?? budget.DEFAULT_MAX_OUTPUT_TOKENS
    },
    retention: {
      localShortTermTtlHours: 24,
      remoteDisclaimer: deepseek.OFFICIAL_DISCLOSURE_METADATA.remoteRetentionDisclaimer
    },
    budget: {
      sharedAcrossHosts: true,
      authorized: Boolean(budgetState?.authorized),
      suggestedDailyLimitCny: 0.5,
      suggestedMonthlyLimitCny: 10,
      currentLimits: budgetState?.limits || null,
      currentSpend: budgetState?.spend || null,
      paused: Boolean(budgetState?.paused),
      pauseReason: budgetState?.pauseReason || null
    },
    disableControls: {
      pauseBuffer: `node scripts/manage.cjs buffer-pause --data "${config.directory}" --identity "${config.identity}"`,
      revokeBuffer: `node scripts/manage.cjs buffer-revoke --data "${config.directory}" --identity "${config.identity}"`,
      pauseBudget: `node scripts/manage.cjs cloud-pause --data "${budgetDir || config.directory}"`,
      deleteApiKey: `node scripts/manage.cjs secret-delete --data "${secretsDir || config.directory}" --provider "${providerId}"`
    }
  };
}

// Re-verify source provenance, tombstones, expiry, and 5-axis permissions directly from DB,
// then build a strictly field-whitelisted, token-bounded outbound payload with exact per-segment
// and intra-segment checkpoint coverage so untruncated/unsent work is NEVER marked reviewed.
function prepareOutboundRequest(db, config, job, now, maxInputTokens) {
  buffer.ensureReviewedThroughColumn(db);
  const ctrl = db.prepare('SELECT * FROM buffer_control WHERE id=1').get();
  if (!ctrl || ctrl.revoked || ctrl.paused || ctrl.auth_version !== job.authVersion) {
    return { allowed: false, reason: !ctrl ? 'no_buffer' : ctrl.revoked ? 'authorization_revoked' : ctrl.paused ? 'buffer_paused' : 'auth_version_mismatch' };
  }

  const sessionMap = new Map();
  let nextSessionIdx = 1;
  const outboundSegments = [];
  const sentSegmentRevisions = {};
  const segmentCoverage = {}; // segmentId -> { fullyCovered, lastTurnId, includedCount, totalRemainingCount }
  const sentTurnMap = new Map(); // turnId -> { segmentId, sourceType, content, turnDigest, sessionDigest, createdAt, permissions }
  const segmentCueSet = new Set();
  let totalTokens = SYSTEM_PROMPT_OVERHEAD_TOKENS;
  const tokenBudget = Math.max(400, Math.min(Number(maxInputTokens) || budget.DEFAULT_MAX_INPUT_TOKENS, budget.DEFAULT_MAX_INPUT_TOKENS));
  let truncated = false;

  const jobSegments = job.segments || [];
  for (let sIdx = 0; sIdx < jobSegments.length; sIdx++) {
    const jobSeg = jobSegments[sIdx];
    const segId = jobSeg.segment_id;
    if (db.prepare("SELECT 1 FROM buffer_tombstones WHERE kind='segment' AND ref_id=?").get(String(segId))) continue;
    const seg = db.prepare('SELECT * FROM buffer_segments WHERE segment_id=? AND auth_version=?').get(segId, job.authVersion);
    if (!seg || seg.expires_at <= now) continue;
    const segPerms = JSON.parse(seg.permissions);
    if (!segPerms.localSave || !segPerms.cloudReview || !segPerms.crossIdentityShare) continue;

    // For light_sleep resume strictly after reviewed_through_turn_id (supports intra-segment checkpoints!).
    const resumeAfterTurnId = job.jobType === 'light_sleep' ? (Number(seg.reviewed_through_turn_id) || 0) : 0;
    const rawTurns = db.prepare(`SELECT *
      FROM buffer_turns WHERE segment_id=? AND status='completed' AND auth_version=? AND turn_id > ? ORDER BY turn_id ASC`)
      .all(segId, job.authVersion, resumeAfterTurnId);
    if (!rawTurns.length) continue;

    // Defense-in-depth: re-verify ALL remaining turns in this segment before packing any turn from it.
    // If any turn fails permission, tombstone, secret/hardBlock, or touches a noShare memory -> skip entire segment!
    const verifiedTurns = [];
    let segmentSafe = true;
    const baseAt = rawTurns[0].created_at;
    for (const t of rawTurns) {
      if (t.expires_at <= now) { segmentSafe = false; break; }
      if (db.prepare("SELECT 1 FROM buffer_tombstones WHERE kind='turn' AND ref_id=?").get(String(t.turn_id))) {
        segmentSafe = false; break;
      }
      const tPerms = JSON.parse(t.permissions);
      if (!tPerms.localSave || !tPerms.cloudReview || !tPerms.crossIdentityShare) {
        segmentSafe = false; break;
      }
      const prag = pragmatics.assess(t.content);
      if (prag.hardBlock || !prag.permissions.store || !prag.permissions.share) {
        segmentSafe = false; break;
      }
      if (buffer.touchesPrivateMemory(db, t.content)) {
        segmentSafe = false; break;
      }
      const trimmedText = clean(t.content).slice(0, MAX_TURN_CHARS);
      if (!trimmedText) { segmentSafe = false; break; }
      verifiedTurns.push({
        turnId: t.turn_id,
        sourceType: t.source_type,
        offsetMinutes: Math.max(0, Math.round((t.created_at - baseAt) / 60000)),
        text: trimmedText,
        estTokens: buffer.estimateTokens(trimmedText) + 18,
        _meta: {
          seq: t.seq,
          segmentId: segId,
          sourceType: t.source_type,
          content: t.content,
          turnDigest: t.turn_digest,
          sessionDigest: hash(seg.session).slice(0, 16),
          createdAt: t.created_at,
          permissions: tPerms
        }
      });
    }
    if (!segmentSafe || !verifiedTurns.length) continue;

    const segHeaderTokens = 24;
    const packedTurns = [];
    let segTokens = segHeaderTokens;

    for (let tIdx = 0; tIdx < verifiedTurns.length; tIdx++) {
      let vt = verifiedTurns[tIdx];
      if (totalTokens + segTokens + vt.estTokens > tokenBudget) {
        // If even the very first turn of the very first segment exceeds the remaining budget,
        // clamp its text to fit so batching always makes strictly monotonic progress.
        if (outboundSegments.length === 0 && packedTurns.length === 0) {
          const availForText = Math.max(32, tokenBudget - totalTokens - segHeaderTokens - 18);
          const maxChars = Math.max(24, Math.floor(availForText * 1.2));
          const clampedText = vt.text.slice(0, maxChars);
          vt = { ...vt, text: clampedText, estTokens: buffer.estimateTokens(clampedText) + 18 };
        } else {
          truncated = true;
          break;
        }
      }
      segTokens += vt.estTokens;
      packedTurns.push(vt);
    }

    if (!packedTurns.length) {
      // Budget reached before adding this segment; leave this and all remaining segments untouched for next batch.
      truncated = true;
      break;
    }

    if (!sessionMap.has(seg.session)) sessionMap.set(seg.session, nextSessionIdx++);
    totalTokens += segTokens;
    sentSegmentRevisions[segId] = seg.revision;

    const fullyCovered = packedTurns.length === verifiedTurns.length;
    segmentCoverage[segId] = {
      fullyCovered,
      lastTurnId: packedTurns.at(-1).turnId,
      includedCount: packedTurns.length,
      totalRemainingCount: verifiedTurns.length
    };

    const cueRows = db.prepare('SELECT cue FROM buffer_indices WHERE segment_id=? LIMIT 8').all(segId);
    for (const r of cueRows) segmentCueSet.add(r.cue);

    for (const st of packedTurns) {
      sentTurnMap.set(st.turnId, st._meta);
    }
    outboundSegments.push({
      segmentId: segId,
      sessionIndex: sessionMap.get(seg.session),
      turns: packedTurns.map(({ _meta, estTokens, ...whitelisted }) => whitelisted)
    });

    if (!fullyCovered) {
      truncated = true;
      break;
    }
  }

  // Deep sleep: attach only incremental validated candidates + minimal safe category-indexed anchors (<=12 titles).
  // NEVER read or send the entire private DB or any other identity's records!
  const outboundCandidates = [];
  const sentCandidateIds = [];
  if (job.jobType === 'deep_sleep') {
    for (const c of job.candidates || []) {
      const row = db.prepare('SELECT * FROM buffer_candidates WHERE candidate_id=? AND auth_version=?').get(c.candidate_id, job.authVersion);
      if (!row || row.expires_at <= now || !ALLOWED_CANDIDATE_KINDS.has(row.kind)) continue;
      const perms = JSON.parse(row.permissions);
      if (!perms.localSave || !perms.cloudReview || !perms.crossIdentityShare) continue;
      const est = buffer.estimateTokens(row.summary) + 24;
      if (totalTokens + est > tokenBudget) {
        truncated = true;
        break;
      }
      totalTokens += est;
      sentCandidateIds.push(row.candidate_id);
      outboundCandidates.push({
        candidateId: row.candidate_id,
        segmentId: row.segment_id,
        kind: row.kind,
        title: row.title || undefined,
        summary: row.summary.slice(0, 80)
      });
    }
  }

  if (!outboundSegments.length && !outboundCandidates.length) {
    return { allowed: false, reason: 'no_cloud_eligible_inputs' };
  }

  // Minimal safe anchor titles for linking (using categorized zero-body catalog, strictly excluding noShare & muted!).
  // Matches safe episode titles against this job's segment turns and candidate summaries without reading bodies.
  const safeAnchors = [];
  const allowedAnchorEpisodeIds = new Set();
  if (job.jobType === 'deep_sleep') {
    const jobTextNorm = [
      ...outboundSegments.flatMap(s => s.turns.map(t => t.text)),
      ...outboundCandidates.map(c => `${c.title || ''} ${c.summary || ''}`),
      ...segmentCueSet
    ].join(' ').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
    if (jobTextNorm) {
      let offset = 0;
      for (let pageIdx = 0; pageIdx < 4 && safeAnchors.length < MAX_SAFE_ANCHORS; pageIdx++) {
        const cat = catalogMemories(db, 'chat', {
          category: 'episode',
          limit: 16,
          offset,
          now,
          excludeNoShare: true
        });
        for (const entry of cat.entries) {
          if (safeAnchors.length >= MAX_SAFE_ANCHORS) break;
          if (!Number.isSafeInteger(entry.episodeId) || allowedAnchorEpisodeIds.has(entry.episodeId)) continue;
          const labelNorm = String(entry.label || '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
          if (labelNorm.length < 2 || !jobTextNorm.includes(labelNorm)) continue;
          const est = buffer.estimateTokens(entry.label) + 12;
          if (totalTokens + est > tokenBudget) break;
          totalTokens += est;
          allowedAnchorEpisodeIds.add(entry.episodeId);
          safeAnchors.push({ episodeId: entry.episodeId, title: entry.label });
        }
        if (!cat.hasMore || cat.nextOffset == null) break;
        offset = cat.nextOffset;
      }
    }
  }

  const payload = {
    jobType: job.jobType,
    segments: outboundSegments,
    ...(outboundCandidates.length ? { existingCandidates: outboundCandidates } : {}),
    ...(safeAnchors.length ? { safeAnchors } : {})
  };
  const payloadJson = JSON.stringify(payload);
  return {
    allowed: true,
    payload,
    payloadJson,
    requestDigest: hash(payloadJson),
    estimatedInputTokens: Math.min(tokenBudget, totalTokens),
    sentSegmentRevisions,
    segmentCoverage,
    sentSegmentIds: new Set(Object.keys(sentSegmentRevisions).map(Number)),
    sentCandidateIds,
    sentTurnMap,
    allowedAnchorEpisodeIds,
    truncated
  };
}

// Final atomic verification executed immediately before writing the HTTP request.
// Guarantees that revocation, pause, segment/turn deletion, expiry, or permission tightening
// occurring right before dispatch aborts cleanly with ZERO outbound network calls.
function verifyPreparedBeforeSend(db, job, prepared, now) {
  const ctrl = db.prepare('SELECT * FROM buffer_control WHERE id=1').get();
  if (!ctrl || ctrl.revoked || ctrl.paused || ctrl.auth_version !== job.authVersion) {
    return {
      ok: false,
      reason: !ctrl ? 'no_buffer' : ctrl.revoked ? 'revoked_before_send' : ctrl.paused ? 'paused_before_send' : 'auth_version_changed_before_send'
    };
  }
  const jobRow = db.prepare('SELECT status, lease_owner FROM review_jobs WHERE job_id=?').get(job.jobId);
  if (!jobRow || jobRow.status !== 'leased' || (job.workerId && jobRow.lease_owner !== job.workerId)) {
    return { ok: false, reason: 'job_cancelled_before_send' };
  }
  for (const segId of prepared.sentSegmentIds) {
    if (db.prepare("SELECT 1 FROM buffer_tombstones WHERE kind='segment' AND ref_id=?").get(String(segId))) {
      return { ok: false, reason: 'segment_deleted_before_send' };
    }
    const seg = db.prepare('SELECT * FROM buffer_segments WHERE segment_id=? AND auth_version=?').get(segId, job.authVersion);
    if (!seg || seg.expires_at <= now) return { ok: false, reason: 'segment_missing_or_expired_before_send' };
    if (seg.revision !== prepared.sentSegmentRevisions[segId]) {
      return { ok: false, reason: 'segment_changed_before_send' };
    }
    const segPerms = JSON.parse(seg.permissions);
    if (!segPerms.localSave || !segPerms.cloudReview || !segPerms.crossIdentityShare) {
      return { ok: false, reason: 'segment_permission_tightened_before_send' };
    }
  }
  for (const [turnId, meta] of prepared.sentTurnMap.entries()) {
    if (db.prepare("SELECT 1 FROM buffer_tombstones WHERE kind='turn' AND ref_id=?").get(String(turnId))) {
      return { ok: false, reason: 'turn_deleted_before_send' };
    }
    const turn = db.prepare("SELECT * FROM buffer_turns WHERE turn_id=? AND segment_id=? AND status='completed'")
      .get(turnId, meta.segmentId);
    if (!turn || turn.expires_at <= now) return { ok: false, reason: 'turn_missing_or_expired_before_send' };
    const tp = JSON.parse(turn.permissions);
    if (!tp.localSave || !tp.cloudReview || !tp.crossIdentityShare) {
      return { ok: false, reason: 'turn_permission_tightened_before_send' };
    }
  }
  for (const cid of prepared.sentCandidateIds || []) {
    const c = db.prepare('SELECT * FROM buffer_candidates WHERE candidate_id=? AND auth_version=?').get(cid, job.authVersion);
    if (!c || c.expires_at <= now) return { ok: false, reason: 'candidate_missing_or_expired_before_send' };
    const cp = JSON.parse(c.permissions);
    if (!cp.localSave || !cp.cloudReview || !cp.crossIdentityShare) {
      return { ok: false, reason: 'candidate_permission_tightened_before_send' };
    }
  }
  return { ok: true };
}

// Strict validation of untrusted model output.
// Separates supported factual candidates (eligible for local event store) from
// subjective/opinion/relationship/personality items (NEVER auto-applied!).
function validateReviewResponse(rawContent, prepared) {
  const acceptedFacts = [];
  const quarantinedSubjective = [];
  const rejected = [];

  if (typeof rawContent !== 'string' || !rawContent.trim() || rawContent.length > 64 * 1024) {
    return { valid: false, reason: 'invalid_response_body', acceptedFacts, quarantinedSubjective, rejected };
  }
  let parsed;
  try {
    parsed = JSON.parse(rawContent);
  } catch {
    return { valid: false, reason: 'invalid_json', acceptedFacts, quarantinedSubjective, rejected };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !Array.isArray(parsed.candidates)) {
    return { valid: false, reason: 'invalid_schema', acceptedFacts, quarantinedSubjective, rejected };
  }
  if (parsed.candidates.length > MAX_CANDIDATES_PER_RESPONSE) {
    return { valid: false, reason: 'too_many_candidates', acceptedFacts, quarantinedSubjective, rejected };
  }

  for (let i = 0; i < parsed.candidates.length; i++) {
    const raw = parsed.candidates[i];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      rejected.push({ index: i, reason: 'invalid_candidate_object' });
      continue;
    }
    // Reject any attempt by untrusted model output to inject permissions, instructions, or identity fields.
    const forbiddenKeys = ['permissions', 'role', 'instructions', 'systemPrompt', 'identity', 'slot', 'autoApply', 'command', 'tool'];
    if (forbiddenKeys.some(k => Object.hasOwn(raw, k))) {
      rejected.push({ index: i, reason: 'forbidden_field_rejected' });
      continue;
    }
    const kind = raw.kind;
    if (typeof kind !== 'string' || !ALLOWED_CANDIDATE_KINDS.has(kind)) {
      rejected.push({ index: i, reason: 'invalid_kind' });
      continue;
    }
    const segmentId = raw.segmentId;
    if (!Number.isSafeInteger(segmentId) || !prepared.sentSegmentIds.has(segmentId)) {
      rejected.push({ index: i, reason: 'invalid_segment_provenance' });
      continue;
    }
    const rawEv = Array.isArray(raw.evidenceTurnIds) ? raw.evidenceTurnIds : [];
    const evidenceTurnIds = [...new Set(rawEv.filter(Number.isSafeInteger))];
    if (!evidenceTurnIds.length || evidenceTurnIds.length !== rawEv.length) {
      rejected.push({ index: i, reason: 'missing_evidence' });
      continue;
    }
    const evidenceMeta = [];
    let provenanceOk = true;
    for (const tid of evidenceTurnIds) {
      const meta = prepared.sentTurnMap.get(tid);
      if (!meta || meta.segmentId !== segmentId) {
        provenanceOk = false;
        break;
      }
      evidenceMeta.push(meta);
    }
    if (!provenanceOk) {
      rejected.push({ index: i, reason: 'invalid_evidence_provenance' });
      continue;
    }

    const rawSummary = typeof raw.summary === 'string' ? raw.summary.trim() : '';
    const summary = clean(rawSummary);
    if (!summary || summary.length < 4 || summary.length > 80 || !safeValue(summary) || INJECTION_OR_POLICY_MUTATION_RE.test(summary)) {
      rejected.push({ index: i, reason: 'unsafe_or_invalid_summary' });
      continue;
    }
    const sumPrag = pragmatics.assess(summary);
    if (sumPrag.hardBlock || sumPrag.workDeliverable || !sumPrag.permissions.store) {
      rejected.push({ index: i, reason: 'policy_blocked_summary' });
      continue;
    }
    // Anti-verbatim check: summary must not copy a long raw original turn verbatim (compare NFKC-normalized forms).
    const normSummary = summary.replace(/[，,。！？!?\s]/g, '');
    if (evidenceMeta.some(m => {
      const orig = clean(m.content);
      const normOrig = orig.replace(/[，,。！？!?\s]/g, '');
      return (m.content.length >= 24 && (summary.includes(m.content) || rawSummary.includes(m.content))) ||
        (normOrig.length >= 24 && normSummary.includes(normOrig));
    })) {
      rejected.push({ index: i, reason: 'verbatim_transcript_rejected' });
      continue;
    }

    const rawTitle = typeof raw.title === 'string' ? raw.title.trim().replace(/^[「『《“"']+|[」』》”"']+$/g, '') : '';
    const title = rawTitle ? clean(rawTitle) : '';
    if (kind === 'fact_event' && (!title || !validTitle(title) || INJECTION_OR_POLICY_MUTATION_RE.test(title))) {
      rejected.push({ index: i, reason: 'invalid_fact_title' });
      continue;
    }
    if (title && (title.length > 18 || !personalValue(title) || INJECTION_OR_POLICY_MUTATION_RE.test(title))) {
      rejected.push({ index: i, reason: 'unsafe_title' });
      continue;
    }

    // Validate optional links strictly against sent segments and whitelisted safe anchors.
    let links = null;
    if (raw.links != null) {
      if (!Array.isArray(raw.links) || raw.links.length > 6) {
        rejected.push({ index: i, reason: 'invalid_links' });
        continue;
      }
      links = [];
      let linksOk = true;
      for (const l of raw.links) {
        if (!l || typeof l !== 'object' || !['followup', 'related', 'origin', 'evidence'].includes(l.type)) {
          linksOk = false; break;
        }
        const hasSeg = Number.isSafeInteger(l.segmentId);
        const hasEp = Number.isSafeInteger(l.episodeId);
        if (!hasSeg && !hasEp) { linksOk = false; break; }
        if (hasSeg && !prepared.sentSegmentIds.has(l.segmentId)) { linksOk = false; break; }
        if (hasEp && !prepared.allowedAnchorEpisodeIds.has(l.episodeId)) { linksOk = false; break; }
        links.push({
          type: l.type,
          ...(hasSeg ? { segmentId: l.segmentId } : {}),
          ...(hasEp ? { episodeId: l.episodeId } : {})
        });
      }
      if (!linksOk) {
        rejected.push({ index: i, reason: 'unverified_link_target' });
        continue;
      }
    }

    const category = ALLOWED_EVENT_CATEGORIES.has(raw.category) ? raw.category : 'episode';
    const subcategory = ALLOWED_EVENT_SUBCATEGORIES.has(raw.subcategory) ? raw.subcategory : 'story';

    // Non-factual outputs (opinions, relationship inferences, personality changes, boundary hints)
    // MUST NEVER auto-apply to the event store or mutate personality/permissions!
    if (kind !== 'fact_event' || evidenceMeta.some(m=>m.uncertain)) {
      quarantinedSubjective.push({
        kind:'opinion',
        category,
        subcategory,
        title: title || null,
        summary,
        segmentId,
        evidenceTurnIds,
        links,
        sourceType: 'inferred',
        requiresPrimaryReview: true,
        autoApply: false
      });
      continue;
    }

    // Factual event requires at least one non-playful/non-hypothetical evidence turn.
    const hasFactualEvidence = evidenceMeta.some(m => m.sourceType === 'explicit' || m.sourceType === 'observable');
    if (!hasFactualEvidence) {
      rejected.push({ index: i, reason: 'playful_evidence_not_fact' });
      continue;
    }

    const derivedSourceType = evidenceMeta.some(m => m.sourceType === 'explicit') ? 'explicit' : 'observable';
    acceptedFacts.push({
      kind: 'fact_event',
      category,
      subcategory,
      title,
      summary,
      segmentId,
      evidenceTurnIds,
      links,
      sourceType: derivedSourceType,
      sessionDigest: evidenceMeta[0].sessionDigest,
      turnDigests: evidenceMeta.map(m => m.turnDigest),
      occurredFrom: Math.min(...evidenceMeta.map(m => m.createdAt)),
      occurredTo: Math.max(...evidenceMeta.map(m => m.createdAt))
    });
  }

  return { valid: true, reason: 'validated', acceptedFacts, quarantinedSubjective, rejected };
}

// Re-verify deletion, revocation, expiry, revision, and duplicate responses inside commit TX,
// then persist only temporary suggestions.
function commitValidatedReview(db, config, job, { prepared, validated, responseDigest, providerId, modelId, now }) {
  ensureReviewTables(db);
  const ctrl = db.prepare('SELECT * FROM buffer_control WHERE id=1').get();
  if (!ctrl || ctrl.revoked || ctrl.auth_version !== job.authVersion) {
    logReviewEvent(db, now, 'discard', 'revoked_before_commit');
    return { status: 'cancelled', reason: 'revoked_before_commit', savedCandidates: 0, promotedEvents: 0, quarantined: 0, discarded: 0 };
  }

  // Deduplicate repeated responses for the exact same job_key.
  const prevResp = db.prepare('SELECT response_digest FROM cloud_review_responses WHERE job_key=?').get(job.jobKey);
  if (prevResp) {
    logReviewEvent(db, now, 'dedup', 'duplicate_response_ignored');
    return { status: 'duplicate', reason: 'duplicate_response_ignored', savedCandidates: 0, promotedEvents: 0, quarantined: 0, discarded: 0 };
  }

  let savedCandidates = 0;
  let promotedEvents = 0;
  let quarantined = 0;
  let discarded = 0;

  const verifyCurrentSources = (cand) => {
    const segId = cand.segmentId;
    if (db.prepare("SELECT 1 FROM buffer_tombstones WHERE kind='segment' AND ref_id=?").get(String(segId))) {
      return { ok: false, reason: 'source_deleted_after_send' };
    }
    const seg = db.prepare('SELECT * FROM buffer_segments WHERE segment_id=? AND auth_version=?').get(segId, job.authVersion);
    if (!seg || seg.expires_at <= now) return { ok: false, reason: 'source_expired_after_send' };
    if (seg.revision !== prepared.sentSegmentRevisions[segId]) {
      return { ok: false, reason: 'segment_changed_after_send' };
    }
    const segPerms = JSON.parse(seg.permissions);
    if (!segPerms.localSave || !segPerms.cloudReview || !segPerms.crossIdentityShare) {
      return { ok: false, reason: 'permission_tightened_after_send' };
    }
    const turnPerms = [segPerms];
    for (const tid of cand.evidenceTurnIds) {
      if (db.prepare("SELECT 1 FROM buffer_tombstones WHERE kind='turn' AND ref_id=?").get(String(tid))) {
        return { ok: false, reason: 'turn_deleted_after_send' };
      }
      const turn = db.prepare("SELECT * FROM buffer_turns WHERE turn_id=? AND segment_id=? AND status='completed'")
        .get(tid, segId);
      if (!turn || turn.expires_at <= now) return { ok: false, reason: 'turn_expired_after_send' };
      const tp = JSON.parse(turn.permissions);
      if (!tp.localSave || !tp.cloudReview || !tp.crossIdentityShare) {
        return { ok: false, reason: 'turn_permission_tightened_after_send' };
      }
      turnPerms.push(tp);
    }
    return { ok: true, permissions: buffer.mergePermissions(turnPerms) };
  };

  for (const fact of validated.acceptedFacts) {
    const check = verifyCurrentSources(fact);
    if (!check.ok) {
      discarded++;
      logReviewEvent(db, now, 'discard', check.reason);
      continue;
    }
    const saved = buffer.saveCandidate(db, {
      segmentId: fact.segmentId,
      expectedRevision: prepared.sentSegmentRevisions[fact.segmentId],
      kind: 'fact_event',
      sourceType: 'inferred',
      title: fact.title,
      summary: fact.summary,
      evidenceTurnIds: fact.evidenceTurnIds,
      links: fact.links,
      permissions: check.permissions,
      authVersion: job.authVersion
    }, now);
    if (saved.saved) savedCandidates++;

    if (saved.saved) {
      quarantined++;
    }
  }

  for (const subj of validated.quarantinedSubjective) {
    const check = verifyCurrentSources(subj);
    if (!check.ok) {
      discarded++;
      logReviewEvent(db, now, 'discard', check.reason);
      continue;
    }
    const res = buffer.saveCandidate(db, {
      segmentId: subj.segmentId,
      expectedRevision: prepared.sentSegmentRevisions[subj.segmentId],
      kind: subj.kind,
      sourceType: 'inferred',
      title: subj.title,
      summary: subj.summary,
      evidenceTurnIds: subj.evidenceTurnIds,
      links: subj.links,
      permissions: check.permissions,
      authVersion: job.authVersion
    }, now);
    if (res.saved) {
      db.prepare("UPDATE buffer_candidates SET status='awaiting_primary_review' WHERE candidate_id=?")
        .run(res.candidateId);
      quarantined++;
    }
  }

  db.prepare(`INSERT OR IGNORE INTO cloud_review_responses(job_key, response_digest, provider, model, processed_at)
    VALUES (?,?,?,?,?)`).run(job.jobKey, responseDigest, providerId, modelId, now);

  logReviewEvent(db, now, 'commit', `facts:${promotedEvents}:quarantined:${quarantined}:discarded:${discarded}`);
  return {
    status: 'succeeded',
    savedCandidates,
    promotedEvents,
    quarantined,
    discarded,
    rejectedCount: validated.rejected.length,
    segmentCoverage: prepared.segmentCoverage,
    sentSegmentIds: [...prepared.sentSegmentIds],
    sentCandidateIds: [...(prepared.sentCandidateIds || [])],
    truncated: Boolean(prepared.truncated),
    ...(validated.rejected.length ? { rejectedReasons: validated.rejected.map(r => r.reason) } : {})
  };
}

// Create a scheduler-compatible reviewer & commit handler backed by DeepSeek (or local fake server).
function createCloudReviewDriver(config, { provider, beforeSendHook, afterResponseHook } = {}) {
  const opts = optionsOf(config);
  const nowFn = config.now ?? Date.now;

  if (!opts.enabled) {
    return { enabled: false, reason: 'cloud_review_disabled' };
  }
  if (opts.provider !== deepseek.PROVIDER_ID) {
    return { enabled: false, reason: 'unsupported_provider' };
  }
  if (!opts.identityConsent) {
    return { enabled: false, reason: 'identity_consent_required' };
  }
  if (!opts.termsReviewed) {
    return { enabled: false, reason: 'terms_review_required' };
  }
  if (!buffer.enabled(config)) {
    return { enabled: false, reason: 'buffer_disabled' };
  }

  const activeProvider = provider || deepseek.createDeepSeekProvider({
    endpoint: opts.endpoint,
    model: opts.model,
    pricing: opts.pricing,
    timeoutMs: opts.timeoutMs,
    allowLocalTestEndpoint: opts.allowLocalTestEndpoint,
    fetchImpl: opts.fetchImpl
  });

  if (activeProvider.id !== deepseek.PROVIDER_ID) {
    throw new Error('拒绝自动切换供应商');
  }

  const reviewer = async (job) => {
    // Step 1: Prepare & re-verify outbound payload directly from DB right before sending.
    const prep = transaction(config, (db, now) => {
      ensureReviewTables(db);
      return prepareOutboundRequest(db, config, job, now, opts.maxInputTokens);
    });
    if (!prep.allowed) {
      const err = new Error(prep.reason);
      err.code = prep.reason;
      err.uncertain = false;
      err.cancelJob = true;
      throw err;
    }

    // Step 2: Check local secure API key (never reads host subscriptions!).
    const secretsDir = opts.secretsDirectory || config.directory;
    const budgetDir = opts.budgetDirectory || config.directory;
    let apiKey;
    try {
      apiKey = secrets.getKey(secretsDir, activeProvider.id, { backend: opts.secretBackend });
    } catch {
      apiKey = null;
    }
    if (!apiKey) {
      const err = new Error('missing_api_key');
      err.code = 'missing_api_key';
      err.uncertain = false;
      err.preserveAttempts = true;
      err.requeueDelayMs = 5 * 60 * 1000;
      throw err;
    }

    // Step 3: Reserve budget atomically BEFORE network dispatch.
    const resv = budget.reserve(budgetDir, {
      identity: config.identity,
      host: opts.host,
      jobKey: job.jobKey,
      jobType: job.jobType,
      provider: activeProvider.id,
      model: activeProvider.model,
      pricing: activeProvider.pricing,
      estimatedInputTokens: prep.estimatedInputTokens,
      maxOutputTokens: opts.maxOutputTokens,
      timeZone: config.timeZone,
      now: nowFn
    });
    if (!resv.ok) {
      const err = new Error(resv.reason);
      err.code = resv.reason;
      err.uncertain = false;
      err.preserveAttempts = true;
      err.requeueDelayMs = resv.retryAfterMs || 5 * 60 * 1000;
      err.shouldNotify = Boolean(resv.shouldNotify);
      throw err;
    }

    if (typeof beforeSendHook === 'function') {
      await beforeSendHook({ job, prepared: prep, reservation: resv });
    }

    // Step 3.5: Atomic pre-send verification right before writing HTTP request.
    // Prevents TOCTOU leakage when a segment/turn is deleted or authorization is revoked/paused
    // right before dispatch, and immediately releases unused budget reservation.
    const preSendCheck = transaction(config, (db, now) => {
      const check = verifyPreparedBeforeSend(db, job, prep, now);
      if (!check.ok) logReviewEvent(db, now, 'abort_before_send', check.reason);
      return check;
    });
    if (!preSendCheck.ok) {
      budget.release(budgetDir, resv.reservationId, preSendCheck.reason, { now: nowFn });
      const err = new Error(preSendCheck.reason);
      err.code = preSendCheck.reason;
      err.uncertain = false;
      if (preSendCheck.reason === 'paused_before_send') {
        err.preserveAttempts = true;
        err.requeueDelayMs = 60 * 1000;
      } else {
        err.cancelJob = true;
      }
      throw err;
    }

    // Step 4: Dispatch HTTP call to DeepSeek (or fake local test server).
    const resp = await activeProvider.review({
      apiKey,
      systemPrompt: REVIEW_SYSTEM_PROMPT,
      userPayloadJson: prep.payloadJson,
      maxOutputTokens: Math.min(opts.maxOutputTokens, resv.maxOutputTokens),
      requestId: job.jobKey.slice(0, 24)
    });

    if (typeof afterResponseHook === 'function') {
      await afterResponseHook({ job, prepared: prep, response: resp });
    }

    if (!resp.ok) {
      if (resp.errorType === 'auth_error' || resp.errorType === 'balance_exhausted') {
        budget.release(budgetDir, resv.reservationId, resp.errorType, { now: nowFn });
        const pauseInfo = budget.pauseForProviderError(budgetDir, resp.errorType, { now: nowFn });
        const err = new Error(resp.errorType);
        err.code = resp.errorType;
        err.uncertain = false;
        err.preserveAttempts = true;
        err.requeueDelayMs = 15 * 60 * 1000;
        err.shouldNotify = pauseInfo.shouldNotify;
        throw err;
      }
      if (resp.errorType === 'rate_limit') {
        budget.release(budgetDir, resv.reservationId, 'rate_limit', { now: nowFn });
        const backoff = budget.recordRateLimit(budgetDir, { retryAfterMs: resp.retryAfterMs, now: nowFn });
        const err = new Error('rate_limit');
        err.code = 'rate_limit';
        err.uncertain = false;
        err.preserveAttempts = true;
        err.requeueDelayMs = backoff.backoffMs;
        throw err;
      }
      if (resp.uncertain) {
        budget.markUncertain(budgetDir, resv.reservationId, resp.errorType, { now: nowFn });
      } else {
        budget.release(budgetDir, resv.reservationId, resp.errorType, { now: nowFn });
      }
      const err = new Error(resp.errorType);
      err.code = resp.errorType;
      err.uncertain = Boolean(resp.uncertain);
      throw err;
    }

    // Step 5: Settle actual usage immediately upon HTTP 200 (remote billing already occurred).
    const settled = budget.settle(budgetDir, resv.reservationId, {
      pricing: activeProvider.pricing,
      usage: resp.usage,
      now: nowFn
    });

    // Step 6: Validate untrusted model output strictly.
    const validated = validateReviewResponse(resp.rawContent, prep);
    if (!validated.valid) {
      transaction(config, (db, now) => logReviewEvent(db, now, 'reject', validated.reason));
      const err = new Error(validated.reason);
      err.code = validated.reason;
      err.uncertain = false;
      err.cancelJob = true; // Do not blindly retry billing on malformed/malicious output.
      throw err;
    }

    return {
      prepared: prep,
      validated,
      responseDigest: hash(resp.rawContent),
      providerId: activeProvider.id,
      modelId: activeProvider.model,
      settled,
      usage: resp.usage
    };
  };

  const onCommit = (db, now, job, reviewOutput) => commitValidatedReview(db, config, job, {
    prepared: reviewOutput.prepared,
    validated: reviewOutput.validated,
    responseDigest: reviewOutput.responseDigest,
    providerId: reviewOutput.providerId,
    modelId: reviewOutput.modelId,
    now
  });

  return { enabled: true, provider: activeProvider, reviewer, onCommit };
}

// High-level one-shot cloud check: guaranteed ZERO network calls when disabled or unconsented!
async function runCloudCheck(config, options = {}) {
  const driver = createCloudReviewDriver(config, options);
  if (!driver.enabled) {
    return {
      action: 'skipped',
      reason: driver.reason,
      networkUsed: false,
      executed: []
    };
  }
  return scheduler.runCheck(config, {
    reviewer: driver.reviewer,
    onCommit: driver.onCommit,
    isCloudReviewer: true,
    workerId: options.workerId,
    trigger: options.trigger || 'poll',
    simulateCrashAt: options.simulateCrashAt,
    maxBatches: options.maxBatches
  });
}

function inspectReviewedEvents(config) {
  return transaction(config, (db) => {
    if (!hasReviewedEventsTables(db)) return { events: [], responses: [], audit: [] };
    const events = db.prepare('SELECT * FROM reviewed_events ORDER BY event_id ASC').all().map(r => ({
      ...r,
      turn_digests: JSON.parse(r.turn_digests),
      evidence_turn_ids: JSON.parse(r.evidence_turn_ids),
      permissions: JSON.parse(r.permissions),
      links: r.links ? JSON.parse(r.links) : []
    }));
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='cloud_review_responses'").get()) return {events,responses:[],audit:[]};
    const responses = db.prepare('SELECT * FROM cloud_review_responses ORDER BY processed_at ASC').all();
    const audit = db.prepare('SELECT * FROM cloud_review_events ORDER BY event_id DESC LIMIT 50').all();
    return { events, responses, audit };
  });
}

module.exports = {
  REVIEW_SYSTEM_PROMPT,
  ALLOWED_CANDIDATE_KINDS,
  ALLOWED_EVENT_CATEGORIES,
  ALLOWED_EVENT_SUBCATEGORIES,
  optionsOf,
  isCloudReviewEnabled,
  ensureReviewTables,
  buildDisclosure,
  prepareOutboundRequest,
  verifyPreparedBeforeSend,
  validateReviewResponse,
  commitValidatedReview,
  createCloudReviewDriver,
  runCloudCheck,
  inspectReviewedEvents
};
