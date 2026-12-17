'use strict';

const { randomBytes } = require('node:crypto');
const { existsSync } = require('node:fs');
const path = require('node:path');
const { transaction, databasePath, hash, projectScope, commit, inspect, forget, noteChat, clearActivity } = require('./store.cjs');
const { timeInfo } = require('./time.cjs');
const { analyze, safeValue, chatContinuation } = require('./policy.cjs');
const { assisted, accepts, resolveOffer } = require('./formation.cjs');
const { recall, context, catalogContext, symbolStory, followStory, browseStories, resolveEpisodeReference, queryMemories } = require('./recall.cjs');
const impressions = require('./impressions.cjs');
const association = require('./association.cjs');
const daily = require('./daily.cjs');
const diagnostics = require('./diagnostics.cjs');
const buffer = require('./buffer.cjs');

const DEFAULT_MAX_CONTEXT_TOKENS = 1500;
const DEFAULT_SEGMENT_IDLE_MS = 15 * 60 * 1000;
const DEFAULT_LIGHT_SLEEP_IDLE_MS = 45 * 60 * 1000;
const DEFAULT_DEEP_SLEEP_IDLE_MS = 6 * 60 * 60 * 1000;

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

function contextCap(config) {
  const n = config.maxContextTokens;
  return Number.isSafeInteger(n) && n > 0 ? Math.min(n, DEFAULT_MAX_CONTEXT_TOKENS) : DEFAULT_MAX_CONTEXT_TOKENS;
}

// Keep complete blocks only. Never clip a JSON object or its trust notice.
function fitContextBlocks(parts, limit) {
  let text = '';
  for (const part of parts.filter(Boolean)) {
    const next = text ? text + '\n' + part : part;
    if (buffer.estimateTokens(next) <= limit) text = next;
  }
  return text;
}

function renderSubmitContext(db, config, seq, out) {
  const limit = contextCap(config);
  const text = fitContextBlocks(config.renderSubmit(out), limit);
  if (out.context && !text.includes(out.context)) {
    out.items = [];
    out.context = '';
    if (seq) db.prepare("DELETE FROM turns WHERE seq=? AND scope='forget_check'").run(seq);
  }
  out.hostContext = text;
  if (!seq) return;
  if (config.tools === true) {
    db.exec(`CREATE TABLE IF NOT EXISTS context_remaining(seq INTEGER PRIMARY KEY REFERENCES turns(seq) ON DELETE CASCADE,
      remaining INTEGER NOT NULL)`);
    db.prepare('INSERT INTO context_remaining SELECT seq,? FROM turns WHERE seq=?').run(limit - buffer.estimateTokens(text), seq);
  }
}

function consumeSearchBudget(db, config, seq, text) {
  if (!text || !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='context_remaining'").get()) {
    return fitContextBlocks([text], contextCap(config));
  }
  const cost = buffer.estimateTokens(text);
  const row = db.prepare('SELECT remaining FROM context_remaining WHERE seq=?').get(seq);
  if (!row) return fitContextBlocks([text], contextCap(config));
  if (cost > Math.min(contextCap(config), row.remaining)) return '';
  db.prepare('UPDATE context_remaining SET remaining=remaining-? WHERE seq=?').run(cost, seq);
  return text;
}

function hasSchedulerTables(db) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='scheduler_state'").get());
}

function recordSchedulerActivityIfActive(db, config, now) {
  const configured = Boolean((config.scheduler && typeof config.scheduler === 'object') || config.cloudReview?.enabled === true);
  const existing = hasSchedulerTables(db);
  if (!configured && !existing) return;
  const schedMod = optionalModule('./scheduler.cjs');
  if (schedMod) {
    schedMod.recordActivity(db, config, now);
    return;
  }
  if (!existing) return;
  const state = db.prepare('SELECT last_observed_now, last_valid_activity_at FROM scheduler_state WHERE id=1').get();
  if (state && state.last_observed_now != null && now < state.last_observed_now) {
    const delta = now - state.last_observed_now;
    const nextActivity = state.last_valid_activity_at != null ? Math.min(state.last_valid_activity_at, now) : null;
    db.prepare('UPDATE scheduler_state SET last_observed_now=?, last_valid_activity_at=?, clock_rollback_count=clock_rollback_count+1, updated_at=? WHERE id=1')
      .run(now, nextActivity, now);
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='review_jobs'").get()) {
      for (const job of db.prepare("SELECT job_id, lease_expires_at FROM review_jobs WHERE status='leased' AND lease_expires_at IS NOT NULL").all()) {
        db.prepare('UPDATE review_jobs SET lease_expires_at=?, updated_at=? WHERE job_id=?').run(Math.max(now + 1000, job.lease_expires_at + delta), now, job.job_id);
      }
      for (const job of db.prepare("SELECT job_id, not_before FROM review_jobs WHERE status='queued'").all()) {
        db.prepare('UPDATE review_jobs SET not_before=?, updated_at=? WHERE job_id=?').run(Math.max(now, job.not_before + delta), now, job.job_id);
      }
    }
    if (buffer.hasTables(db)) {
      db.prepare("UPDATE buffer_segments SET first_at=MIN(first_at, ?), last_at=? WHERE status='open' AND last_at>?").run(now, now, now);
    }
  }
  db.prepare(`UPDATE scheduler_state
    SET last_valid_activity_at=?, last_observed_now=CASE WHEN last_observed_now IS NULL OR ? > last_observed_now THEN ? ELSE last_observed_now END,
        updated_at=?
    WHERE id=1`).run(now, now, now, now);
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='review_jobs'").get()) return;
  const lightMs = Number.isSafeInteger(config.scheduler?.lightSleepIdleMs) ? config.scheduler.lightSleepIdleMs : DEFAULT_LIGHT_SLEEP_IDLE_MS;
  const deepMs = Number.isSafeInteger(config.scheduler?.deepSleepIdleMs) ? config.scheduler.deepSleepIdleMs : DEFAULT_DEEP_SLEEP_IDLE_MS;
  for (const job of db.prepare("SELECT job_id, job_type, progress, not_before FROM review_jobs WHERE status='queued'").all()) {
    let progress = {};
    try { progress = JSON.parse(job.progress || '{}'); } catch { /* ignore */ }
    if (progress.trigger === 'proactive') continue;
    const delay = job.job_type === 'deep_sleep' ? deepMs : lightMs;
    const deferredUntil = Math.max(job.not_before, now + delay);
    db.prepare(`UPDATE review_jobs SET not_before=?, progress=json_set(COALESCE(progress,'{}'),'$.deferredAt',?), updated_at=?
      WHERE job_id=?`).run(deferredUntil, now, now, job.job_id);
  }
}

const locationKey = cwd => hash(process.platform === 'win32' ? path.resolve(cwd).toLowerCase() : path.resolve(cwd));

const FOLLOW_RE = /^(?:还有后面的呢|后面的呢|后来呢|再后来呢|之后呢|然后呢|还有呢|下一段呢|接着讲|接着说|它后来呢|它后来怎么样了?|这件事后来呢|那件事后来呢|后来怎么样了?)$/;
const BROWSE_START_RE = /^(?:你还记得|还记得|讲讲|说说|回想一下|回忆一下)(?:我们|咱们)的(?:过去|故事|共同回忆|回忆)(?:吗|嘛|吧|呀|好不好)?$/;
const BROWSE_OTHER_RE = /^(?:换个故事|换一段回忆|换段回忆|讲个别的|讲讲别的故事|讲讲别的回忆|还有别的故事(?:吗|嘛)?|还有别的回忆(?:吗|嘛)?|下一个故事|别的回忆呢|再讲一个别的故事|再讲段别的)(?:吧|呀)?$/;
const EXPLICIT_FOLLOW_RE = /^(?:(?:关于|还记得|那只|这只|那个|这个|那段|这段))?([^,。?!~]{2,16}?)(?:后来怎么样了?|后来呢|再后来呢|的后续(?:呢|是什么)?|后面怎么样了?|之后怎么样了?)$/;
const BARE_PRONOUN_REF = /^(?:它|这个|那个|这事|那事|这件事|那件事|刚才|刚刚|上次|前面|后面|还有|其他|别的)$/;

function parseExplicitFollowTarget(question) {
  if (typeof question !== 'string' || FOLLOW_RE.test(question) || BROWSE_START_RE.test(question) || BROWSE_OTHER_RE.test(question)) return '';
  const m = question.match(EXPLICIT_FOLLOW_RE);
  if (!m) return '';
  const cleaned = m[1].replace(/^(?:关于|还记得|那只|这只|那个|这个|那段|这段|我们|咱们|的)+/, '')
    .replace(/(?:那件事|这件事|那段回忆|这段回忆|的故事|的回忆|的事|的)+$/, '').trim();
  if (cleaned.length < 2 || BARE_PRONOUN_REF.test(cleaned)) return '';
  return cleaned;
}

function revokeTurnShare(db, session, seq) {
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='dialogue_turns'").get()) {
    db.prepare("UPDATE dialogue_turns SET draft='' WHERE session=? AND seq=? AND draft IS NULL").run(session, seq);
  }
}

function ensureDiagDelivery(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS diag_delivery (
    seq INTEGER PRIMARY KEY REFERENCES receipts(seq) ON DELETE CASCADE,
    refs TEXT NOT NULL
  )`);
}

function recordDiagDelivery(db, seq, refs) {
  if (!seq || !Array.isArray(refs) || !refs.length) return;
  ensureDiagDelivery(db);
  const existing = db.prepare('SELECT refs FROM diag_delivery WHERE seq=?').get(seq);
  const merged = existing ? JSON.parse(existing.refs) : [];
  for (const ref of refs) {
    if (!ref?.slot) continue;
    if (!merged.some(item => item.scope === ref.scope && item.slot === ref.slot && item.revision === ref.revision)) {
      merged.push({ scope: ref.scope || 'chat', slot: ref.slot, ...(Number.isSafeInteger(ref.revision) ? { revision: ref.revision } : {}) });
    }
  }
  db.prepare('INSERT OR REPLACE INTO diag_delivery(seq, refs) VALUES (?, ?)').run(seq, JSON.stringify(merged));
}

function resolveDeliveryTerms(db, seq) {
  if (!seq || !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='diag_delivery'").get()) return null;
  const row = db.prepare('DELETE FROM diag_delivery WHERE seq=? RETURNING refs').get(seq);
  if (!row) return null;
  const refs = JSON.parse(row.refs);
  const groups = [];
  for (const ref of refs) {
    const mem = db.prepare('SELECT slot, data FROM memories WHERE scope=? AND slot=?').get(ref.scope || 'chat', ref.slot);
    if (!mem) continue;
    const data = JSON.parse(mem.data);
    const terms = [];
    if (mem.slot.startsWith('episode.')) terms.push(mem.slot.slice('episode.'.length));
    if (mem.slot.startsWith('phrase.')) terms.push(mem.slot.slice('phrase.'.length));
    if (typeof data.cue === 'string' && data.cue.length >= 2) terms.push(data.cue);
    if (typeof data.basis === 'string' && data.basis.length >= 2) terms.push(data.basis);
    if (typeof data.companion === 'string' && data.companion.length >= 2) terms.push(data.companion);
    if (typeof data.value === 'string' && data.value.length >= 2 && data.value.length <= 18) terms.push(data.value);
    if (terms.length) groups.push([...new Set(terms)]);
  }
  return { count: refs.length, groups };
}

function evaluateExpression(db, seq, event) {
  const delivered = resolveDeliveryTerms(db, seq);
  if (!delivered || delivered.count === 0) {
    return { status: 'not_applicable', source: 'none', reason: 'no_memory_delivered' };
  }
  if (event.userOnly === true) {
    return { status: 'unknown', source: 'agy_user_only', reason: 'no_assistant_reply_evidence' };
  }
  if (event.type !== 'finish' || event.answered !== true) {
    return { status: 'not_applicable', source: 'none', reason: 'turn_not_answered' };
  }
  if (typeof event.checkReply !== 'function') {
    return { status: 'unknown', source: 'none', reason: 'no_reply_checker' };
  }
  const mentioned = delivered.groups.some(terms => event.checkReply(terms) === true);
  return {
    status: mentioned ? 'mentioned' : 'not_mentioned',
    source: 'codex_reply_check',
    reason: mentioned ? 'reply_matched_delivered_memory' : 'reply_did_not_mention_delivered_memory'
  };
}

function validId(id) {
  return typeof id === 'string' && id.length <= 256 && !!id.trim();
}

function markStory(db, session, seq, cwd, items) {
  const stories = items.filter(item => item.topic === '共同回忆');
  if (!stories.length) return;
  if (stories.length !== 1) {
    db.prepare('UPDATE story_cursor SET ready=-1 WHERE seq=?').run(seq);
    return;
  }
  db.prepare(`INSERT INTO story_cursor(session,seq,location,episode,revision)
    SELECT ?,?,?,json_extract(data,'$.episodeId'),revision FROM memories
    WHERE scope='chat' AND slot=? AND json_type(data,'$.episodeId')='integer'
    ON CONFLICT(session) DO UPDATE SET ready=-1 WHERE story_cursor.episode!=excluded.episode`)
    .run(session,seq,locationKey(cwd),'episode.' + stories[0].title);
}

function ensureRecentWrites(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS recent_writes (
    session TEXT PRIMARY KEY,
    seq INTEGER UNIQUE REFERENCES receipts(seq) ON DELETE CASCADE,
    project TEXT NOT NULL, slot TEXT NOT NULL, revision INTEGER NOT NULL
  )`);
}

function recordRecentWrite(db, session, seq, project, slot, revision) {
  if (!slot || !Number.isSafeInteger(revision)) return;
  ensureRecentWrites(db);
  db.prepare('INSERT OR REPLACE INTO recent_writes(session,seq,project,slot,revision) VALUES (?,?,?,?,?)')
    .run(session, seq, project, slot, revision);
}

function popRecentWrite(db, session) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='recent_writes'").get()) return;
  return db.prepare('DELETE FROM recent_writes WHERE session=? RETURNING *').get(session);
}

function findChatTargets(db, target, now) {
  if (typeof target !== 'string' || target.length < 2) return [];
  const rows = db.prepare("SELECT slot, revision, confirmed, data FROM memories WHERE scope='chat' AND slot!='resume.topic' ORDER BY revision DESC LIMIT 512").all();
  const hits = [];
  for (const row of rows) {
    if (row.confirmed > now) continue;
    const data = JSON.parse(row.data);
    let label = '', kindLabel = '';
    if (row.slot.startsWith('episode.')) {
      label = row.slot.slice('episode.'.length);
      kindLabel = '共同回忆';
    } else if (row.slot.startsWith('impression.daily-')) {
      label = data.cue || '';
      kindLabel = data.kind === 'scene' ? '闲聊情境' : '日常片段';
    } else if (row.slot.startsWith('impression.echo-')) {
      label = data.cue || '';
      kindLabel = '互回表情';
    } else if (row.slot.startsWith('impression.')) {
      label = data.cue || '';
      kindLabel = '主观印象';
    } else if (row.slot.startsWith('phrase.')) {
      label = row.slot.slice('phrase.'.length);
      kindLabel = '暗号';
    } else if (row.slot.startsWith('name.')) {
      label = data.value || '';
      kindLabel = '称呼';
    }
    if (!label || !label.includes(target)) continue;
    hits.push({ slot: row.slot, revision: row.revision, label, kindLabel });
  }
  return hits;
}

function cwdDigest(cwd) {
  const resolved = path.resolve(cwd);
  return hash(process.platform === 'win32' ? resolved.toLowerCase() : resolved);
}

function normConfirm(text) {
  return String(text || '').normalize('NFKC').trim().toLowerCase();
}

function findForgetTargets(db, target, now, config) {
  const memHits = findChatTargets(db, target, now).map(h => ({ ...h, source: 'memory' }));
  const bufHits = buffer.enabled(config)
    ? buffer.findForgetBufferTurns(db, target, now, { includeReply: buffer.optionsOf(config).saveReply }) : [];
  const evHits = buffer.findForgetReviewedEvents(db, target, now);
  const bufIdSet = new Set(bufHits.map(b => b.turnId));
  const independentEvents = evHits.filter(ev => !ev.evidenceTurnIds.some(id => bufIdSet.has(id)));
  return [...memHits, ...independentEvents, ...bufHits];
}

function matchesConfirmTarget(offer, confirmForget) {
  if (confirmForget.invalidTarget === true) return false;
  const wanted = confirmForget.target;
  if (!wanted) return confirmForget.named !== true;
  if (!Array.isArray(offer.targetHashes) || !offer.targetHashes.length) return false;
  return offer.targetHashes.includes(hash(normConfirm(wanted)));
}

function currentOffer(db, prior, project) {
  if (!prior || prior.project !== project || prior.target.startsWith('impression.')) return;
  // A short “that one” in an older conversation must not undo a correction
  // in a different window. Name refusals live under a value-specific key.
  const newer = db.prepare(`SELECT 1 FROM memories WHERE scope='chat' AND revision>?
    AND (slot=? OR slot GLOB ?) LIMIT 1`).get(prior.seq, prior.target, prior.target + '.*');
  if (!newer) return prior;
}

function submit(db, now, event, session, digest, project, config, plan, detail, trace) {
  const track = Boolean(trace);
  // A duplicate submit must not replace a newer turn or mint another ticket.
  const receipt = db.prepare('INSERT OR IGNORE INTO receipts(digest, started) VALUES (?, ?)')
    .run(digest, now);
  if (!receipt.changes) {
    if (track) {
      trace.inputFilter = { status: 'skipped', scope: 'none', speechAct: 'none', reason: 'duplicate_receipt' };
      trace.formation = { status: 'none', kind: 'none', reason: 'duplicate_receipt' };
      trace.recall = { status: 'skipped', mode: 'none', count: 0, topics: [], reason: 'duplicate_receipt' };
    }
    return {};
  }
  const seq = receipt.lastInsertRowid;
  if (track) trace._seq = seq;
  db.prepare('DELETE FROM turns WHERE session=?').run(session);
  // Even refusal, unrelated work, and a change of directory break adjacency.
  const previousOffer = db.prepare('DELETE FROM offers WHERE session=? RETURNING *').get(session);
  const previousWrite = popRecentWrite(db, session);
  const cursor = db.prepare('DELETE FROM story_cursor WHERE session=? RETURNING *').get(session);
  if (!plan) {
    if (track) {
      const prag = require('./pragmatics.cjs').assess(event.text);
      trace.inputFilter = {
        status: 'blocked',
        scope: 'none',
        speechAct: prag.speechAct,
        reason: prag.hardBlock ? 'hard_block' : prag.speechAct === 'no_store' ? 'no_store' : 'policy_rejected',
        permissions: prag.permissions
      };
      trace.formation = { status: 'rejected', kind: 'none', reason: trace.inputFilter.reason };
      trace.recall = { status: 'blocked', mode: 'none', count: 0, topics: [], reason: trace.inputFilter.reason };
    }
    return {};
  }
  if (track) {
    trace.inputFilter = {
      status: plan.scope === 'clock' ? 'limited' : 'allowed',
      scope: plan.scope.startsWith('projects/') ? 'project' : plan.scope,
      speechAct: plan.pragmatics?.speechAct || 'normal',
      reason: plan.pragmatics?.speechAct && plan.pragmatics.speechAct !== 'normal'
        ? plan.pragmatics.speechAct
        : (plan.scope.startsWith('projects/') ? 'work_scope' : plan.scope === 'clock' ? 'clock_only' : 'ok'),
      permissions: plan.pragmatics?.permissions
    };
  }

  // Verified two-step forgetting: never blind-delete or touch ambiguous homonyms.
  if (plan.forget) {
    if (track) {
      trace.formation = { status: 'none', kind: 'forget', reason: 'forget_lookup' };
      trace.recall = { status: 'skipped', mode: 'none', count: 0, topics: [], reason: 'forget_flow' };
    }
    if (!plan.forget.target) return {};
    const matches = findForgetTargets(db, plan.forget.target, now, config);
    if (!matches.length) return {};
    if (matches.length === 1) {
      const [hit] = matches;
      const canonicalTargets = hit.source === 'buffer_turn'
        ? [plan.forget.target]
        : [hit.label, plan.forget.target];
      const targetHashes = [...new Set(canonicalTargets.map(normConfirm).filter(Boolean).map(hash))];
      const cwdHash = cwdDigest(event.cwd);
      const offerMeta = hit.source === 'buffer_turn'
        ? { source: 'buffer_turn', cwdHash, targetHashes, turnId: hit.turnId, turnDigest: hit.turnDigest,
            contentDigest: hit.contentDigest, authVersion: hit.authVersion }
        : hit.source === 'reviewed_event'
        ? { source: 'reviewed_event', cwdHash, targetHashes, eventId: hit.eventId, revision: hit.revision,
            authVersion: hit.authVersion }
        : { source: 'memory', cwdHash, targetHashes, slot: hit.slot, revision: hit.revision };
      db.prepare("INSERT INTO turns(session,seq,project,scope,target,expected) VALUES (?,?,?,'forget_check',?,?)")
        .run(session, receipt.lastInsertRowid, project, 'forget:' + hit.slot, JSON.stringify(offerMeta));
      if (track) trace.formation = { status: 'offer', kind: 'forget_check', reason: 'forget_unique_match' };
      return {
        context: '用户请求遗忘「' + plan.forget.target + '」，当前唯一匹配一条个人记忆：' +
          JSON.stringify({ 类型: hit.kindLabel, 名称: hit.label }) +
          '。尚未删除。请先向用户核对是否确认忘掉这条记录，不要声称已删除，也不要新建记忆。'
      };
    }
    if (track) trace.formation = { status: 'rejected', kind: 'forget_check', reason: 'forget_ambiguous' };
    return {
      context: '用户请求遗忘「' + plan.forget.target + '」，当前匹配到多条个人记忆：' +
        JSON.stringify(matches.map(m => m.label)) +
        '。因目标不唯一，未执行删除。请列出名称让用户明确指定。'
    };
  }
  if (plan.confirmForget) {
    if (track) trace.recall = { status: 'skipped', mode: 'none', count: 0, topics: [], reason: 'confirm_forget_flow' };
    if (!previousOffer || previousOffer.project !== project || !previousOffer.target.startsWith('forget:')) {
      if (track) trace.formation = { status: 'rejected', kind: 'forget', reason: 'no_matching_offer' };
      return {};
    }
    const slot = previousOffer.target.slice('forget:'.length);
    const offer = JSON.parse(previousOffer.fingerprint);
    if (offer.cwdHash && offer.cwdHash !== cwdDigest(event.cwd)) {
      if (track) trace.formation = { status: 'rejected', kind: 'forget', reason: 'cwd_mismatch' };
      return {};
    }
    const source = offer.source || 'memory';
    if (!matchesConfirmTarget(offer, plan.confirmForget)) {
      if (track) trace.formation = { status: 'rejected', kind: 'forget', reason: 'target_mismatch' };
      return {};
    }
    if (source === 'buffer_turn') {
      if (!buffer.enabled(config) || !buffer.verifyBufferTurnTarget(db, offer, now)) {
        if (track) trace.formation = { status: 'rejected', kind: 'forget', reason: 'revision_mismatch' };
        return {};
      }
      db.prepare("INSERT INTO turns(session,seq,project,scope,target,candidate) VALUES (?,?,?,'boundary',?,?)")
        .run(session, receipt.lastInsertRowid, project, slot,
          JSON.stringify({
            source: 'buffer_turn', slot, remove: true, turnId: offer.turnId,
            turnDigest: offer.turnDigest, contentDigest: offer.contentDigest,
            authVersion: offer.authVersion
          }));
    } else if (source === 'reviewed_event') {
      if (!buffer.verifyReviewedEventTarget(db, offer, now)) {
        if (track) trace.formation = { status: 'rejected', kind: 'forget', reason: 'revision_mismatch' };
        return {};
      }
      db.prepare("INSERT INTO turns(session,seq,project,scope,target,candidate) VALUES (?,?,?,'boundary',?,?)")
        .run(session, receipt.lastInsertRowid, project, slot,
          JSON.stringify({
            source: 'reviewed_event', slot, remove: true, eventId: offer.eventId,
            revision: offer.revision, authVersion: offer.authVersion
          }));
    } else {
      const existing = db.prepare("SELECT revision FROM memories WHERE scope='chat' AND slot=? AND revision=?")
        .get(slot, offer.revision);
      if (!existing) {
        if (track) trace.formation = { status: 'rejected', kind: 'forget', reason: 'revision_mismatch' };
        return {};
      }
      db.prepare("INSERT INTO turns(session,seq,project,scope,target,candidate) VALUES (?,?,?,'boundary',?,?)")
        .run(session, receipt.lastInsertRowid, project, slot,
          JSON.stringify({
            source: 'memory', slot, remove: true, expectedRevision: offer.revision
          }));
    }
    if (track) trace.formation = { status: 'candidate', kind: 'forget', reason: 'forget_confirmed_candidate' };
    return {};
  }
  // Boundary-only updates (noShare / mute): never auto-create memories or invite sharing.
  if (plan.boundary) {
    if (track) trace.recall = { status: 'skipped', mode: 'none', count: 0, topics: [], reason: 'boundary_flow' };
    let matches = plan.boundary.target ? findChatTargets(db, plan.boundary.target, now) : [];
    // Resolve pronominal references ("刚才那事别说出去" / "刚才那个先别提了") ONLY
    // to the immediately preceding completed write in the exact same session & cwd.
    if (!matches.length && !plan.boundary.target && plan.pragmatics?.flags.refersRecent &&
        previousWrite && previousWrite.project === project) {
      const recent = db.prepare("SELECT slot, revision FROM memories WHERE scope='chat' AND slot=? AND revision=?")
        .get(previousWrite.slot, previousWrite.revision);
      if (recent) matches = [{ slot: recent.slot, revision: recent.revision }];
    }
    if (plan.boundary.kind === 'noShare' && matches.length === 1) {
      const [hit] = matches;
      db.prepare("INSERT INTO turns(session,seq,project,scope,target,candidate) VALUES (?,?,?,'boundary',?,?)")
        .run(session, receipt.lastInsertRowid, project, hit.slot,
          JSON.stringify({ slot: hit.slot, boundary: 'noShare', expectedRevision: hit.revision,
            targetLabel: plan.boundary.target || hit.label || '' }));
      if (track) trace.formation = { status: 'candidate', kind: 'boundary', reason: 'noshare_candidate' };
    } else if (plan.boundary.kind === 'mute' && matches.length >= 1) {
      db.prepare("INSERT INTO turns(session,seq,project,scope,target,candidate) VALUES (?,?,?,'boundary',?,?)")
        .run(session, receipt.lastInsertRowid, project, matches[0].slot,
          JSON.stringify({ slot: matches[0].slot, boundary: 'mute',
            targetLabel: plan.boundary.target || matches[0].label || '',
            targets: matches.map(m => ({ slot: m.slot, expectedRevision: m.revision })) }));
      if (track) trace.formation = { status: 'candidate', kind: 'boundary', reason: 'mute_candidate' };
    } else if (plan.boundary.kind === 'unmute' && matches.length >= 1) {
      db.prepare("INSERT INTO turns(session,seq,project,scope,target,candidate) VALUES (?,?,?,'boundary',?,?)")
        .run(session, receipt.lastInsertRowid, project, matches[0].slot,
          JSON.stringify({ slot: matches[0].slot, boundary: 'unmute',
            targets: matches.map(m => ({ slot: m.slot, expectedRevision: m.revision })) }));
      if (track) trace.formation = { status: 'candidate', kind: 'boundary', reason: 'unmute_candidate' };
    } else if (buffer.hasTables(db) && plan.boundary.target && ['noShare', 'mute'].includes(plan.boundary.kind)) {
      db.prepare("INSERT INTO turns(session,seq,project,scope,target,candidate) VALUES (?,?,?,'boundary',?,?)")
        .run(session, receipt.lastInsertRowid, project, 'buffer:' + plan.boundary.target,
          JSON.stringify({ slot: 'buffer:' + plan.boundary.target, bufferOnly: true,
            bufferTarget: plan.boundary.target, boundary: plan.boundary.kind }));
      if (track) trace.formation = { status: 'candidate', kind: 'boundary', reason: 'buffer_boundary_candidate' };
    } else if (track) {
      trace.formation = { status: 'none', kind: 'boundary', reason: 'boundary_target_not_found' };
    }
    return {};
  }

  const initiative = impressions.enabled(config);
  const symbol = impressions.sign(event.text);
  const symbolDiag = track ? {} : null;
  const matching = symbol && symbolStory(db, symbol, now, symbolDiag);
  if (matching?.length) {
    db.prepare("INSERT INTO turns(session,seq,project,scope,target) VALUES (?,?,?,'reflection',?)")
      .run(session,receipt.lastInsertRowid,project,'echo.' + symbol);
    markStory(db,session,receipt.lastInsertRowid,event.cwd,matching);
    if (track) {
      trace.formation = { status: 'none', kind: 'symbol', reason: 'symbol_lookup' };
      trace.recall = symbolDiag;
      recordDiagDelivery(db, seq, symbolDiag.refs);
    }
    return { items:matching, context:'仅在对话正回顾往事时接着讲，普通表情交流不用复述。' + context(matching),
      ...(matching[0].边界 && { noShare:true }),
      ...(config.time !== false && { time:timeInfo(now,null,config.timeZone) }) };
  }
  const consolidation = initiative && config.consolidation === true;
  if (initiative && ['chat', 'clock', 'address'].includes(plan.scope) && !plan.candidate) {
    const fix = impressions.correction(db, event.text, consolidation);
    if (fix) {
      db.prepare("INSERT INTO turns(session,seq,project,scope,target,candidate) VALUES (?,?,?,'reflection',?,?)")
        .run(session, receipt.lastInsertRowid, project, fix.slot, JSON.stringify(fix));
      if (track) {
        trace.formation = { status: 'candidate', kind: 'correction', reason: 'impression_correction' };
        trace.recall = { status: 'skipped', mode: 'none', count: 0, topics: [], reason: 'correction_flow' };
      }
      return config.time === false ? {} : { time: timeInfo(now, null, config.timeZone) };
    }
  }
  const linking = association.enabled(config);
  const automatic = daily.enabled(config);
  if ((linking || automatic) && association.giveSpace(event.text, plan)) {
    if (track) {
      trace.inputFilter.status = 'limited';
      trace.inputFilter.reason = 'give_space';
      trace.formation = { status: 'none', kind: 'none', reason: 'give_space' };
      trace.recall = { status: 'skipped', mode: 'none', count: 0, topics: [], reason: 'give_space' };
    }
    return config.time === false ? {} : { time: timeInfo(now, null, config.timeZone) };
  }
  const evidence = initiative && impressions.evidence(event.text, plan);
  if (evidence && consolidation) evidence.collect = true;
  // Unclassified personal statements can only see other impressions. They
  // must not unlock normal chat memories or general-purpose tool searches.
  const returning = automatic && ['clock','address','chat'].includes(plan.scope) &&
    !plan.candidate && !plan.moment && !plan.confirm && !plan.target && !plan.choice && !plan.requested &&
    !plan.phraseScene && !plan.resume && daily.revisit(event.text);
  const limited = (evidence || returning) && plan.scope !== 'chat';
  const question = plan.pragmatics?.text?.replace(/[。?!~ ]+$/u, '');
  const chatLike = ['address','clock','chat'].includes(plan.scope);
  const canAutoRecall = Boolean(plan.pragmatics?.permissions.autoRecall) && !plan.candidate && !plan.target;
  const cursorValid = cursor?.ready === 1 && cursor.location === locationKey(event.cwd);
  const isFollow = cursorValid && chatLike && FOLLOW_RE.test(question);
  const isBrowseStart = chatLike && BROWSE_START_RE.test(question);
  const isBrowseOther = chatLike && BROWSE_OTHER_RE.test(question);
  const explicitFollowTarget = chatLike && canAutoRecall ? parseExplicitFollowTarget(question) : '';

  if (explicitFollowTarget && canAutoRecall) {
    const contDiag = track ? {} : null;
    const ref = resolveEpisodeReference(db, explicitFollowTarget, now, contDiag);
    if (ref.status === 'ambiguous') {
      db.prepare("INSERT INTO turns(session,seq,project,scope) VALUES (?,?,?,'chat')").run(session, seq, project);
      if (track) {
        trace.formation = { status: 'none', kind: 'none', reason: 'explicit_followup_query' };
        trace.recall = contDiag;
      }
      return {
        items: [],
        noShare: true,
        ambiguous: ref.candidates,
        context: '关于「' + explicitFollowTarget + '」，有多条同样可能的共同回忆：' + JSON.stringify(ref.candidates) +
          '。请先向用户确认想听哪一段的后续，不要自行挑选或拼接。'
      };
    }
    if (ref.status === 'hit') {
      const next = followStory(db, { episode: ref.episode, revision: ref.revision }, now, contDiag);
      db.prepare("INSERT INTO turns(session,seq,project,scope) VALUES (?,?,?,'chat')").run(session, seq, project);
      if (next.status === 'hit') {
        markStory(db, session, seq, event.cwd, next.items);
        if (track) {
          trace.formation = { status: 'none', kind: 'none', reason: 'explicit_followup_query' };
          trace.recall = contDiag;
          recordDiagDelivery(db, seq, next.refs);
        }
        return {
          items: next.items,
          noShare: true,
          context: '这是与「' + ref.title + '」有明确关联的后续回忆。' + context(next.items)
        };
      }
      if (next.status === 'ambiguous') {
        markStory(db, session, seq, event.cwd, [ref.item]);
        if (track) {
          trace.formation = { status: 'none', kind: 'none', reason: 'explicit_followup_query' };
          trace.recall = contDiag;
        }
        return {
          items: [],
          noShare: true,
          ambiguous: next.candidates,
          context: '关于「' + ref.title + '」，有多条同样可能的后续回忆：' + JSON.stringify(next.candidates) +
            '。请先向用户确认想听哪一段，不要自行挑选或拼接。'
        };
      }
      markStory(db, session, seq, event.cwd, [ref.item]);
      if (track) {
        trace.formation = { status: 'none', kind: 'none', reason: 'explicit_followup_query' };
        trace.recall = contDiag;
        recordDiagDelivery(db, seq, [ref.ref]);
      }
      return {
        items: [ref.item],
        noShare: true,
        context: '只找到「' + ref.title + '」本身的记录，目前没有记录到这件事的后续进展。不要猜测后续，也不要拼接其他无关回忆。' + context([ref.item])
      };
    }
  }

  if (isFollow && canAutoRecall) {
    const contDiag = track ? {} : null;
    const next = followStory(db, cursor, now, contDiag);
    db.prepare("INSERT INTO turns(session,seq,project,scope) VALUES (?,?,?,'chat')").run(session, seq, project);
    if (next.status === 'hit') {
      markStory(db, session, seq, event.cwd, next.items);
      if (track) {
        trace.formation = { status: 'none', kind: 'none', reason: 'story_continuation_query' };
        trace.recall = contDiag;
        recordDiagDelivery(db, seq, next.refs);
      }
      return {
        items: next.items,
        noShare: true,
        context: '这是与「' + next.anchorTitle + '」有明确关联的后续回忆。' + context(next.items)
      };
    }
    if (next.status === 'ambiguous') {
      if (track) {
        trace.formation = { status: 'none', kind: 'none', reason: 'story_continuation_query' };
        trace.recall = contDiag;
      }
      return {
        items: [],
        noShare: true,
        ambiguous: next.candidates,
        context: '关于「' + next.anchorTitle + '」，有多条同样可能的后续回忆：' + JSON.stringify(next.candidates) +
          '。请先向用户确认想听哪一段，不要自行挑选或拼接。'
      };
    }
    if (track) {
      trace.formation = { status: 'none', kind: 'none', reason: 'story_continuation_query' };
      trace.recall = contDiag;
    }
    return {
      items: [],
      noShare: true,
      context: (next.anchorTitle ? '关于「' + next.anchorTitle + '」，' : '') +
        '目前没有记录到明确的后续进展。不要猜测或拼接其他无关回忆，也不要把空结果说成读取失败。'
    };
  }

  if ((isBrowseStart || isBrowseOther) && canAutoRecall) {
    const browseDiag = track ? {} : null;
    const page = browseStories(db, { cursor: isBrowseOther && cursorValid ? cursor : null, limit: 1, now, diag: browseDiag });
    db.prepare("INSERT INTO turns(session,seq,project,scope) VALUES (?,?,?,'chat')").run(session, seq, project);
    markStory(db, session, seq, event.cwd, page.items);
    if (track) {
      trace.formation = { status: 'none', kind: 'none', reason: 'story_browse_query' };
      trace.recall = browseDiag;
      recordDiagDelivery(db, seq, browseDiag.refs);
    }
    return {
      items: page.items,
      noShare: true,
      context: page.items.length
        ? '以下为按记录顺序浏览的共同回忆，不代表与上一件事存在因果关联。' + context(page.items)
        : '本次没有找到更多共同回忆。不要猜测，也不要把空结果说成读取失败。'
    };
  }
  const scope = limited ? 'reflection' : plan.scope;
  const query = limited ? event.text : plan.query;
  let candidate = plan.candidate;
  const prior = config.tools === true ? currentOffer(db, previousOffer, project) : null;
  let target = plan.target;
  const fromUser = prior?.fingerprint.startsWith('user:');
  if (plan.confirm && prior && accepts(plan.confirm, prior.target) && (!fromUser || plan.confirm === 'episode')) {
    if (plan.echo) {
      // A user-supplied literal can be verified without asking the model
      // to repeat it. Never let a mismatched literal become a tool request.
      if (hash(plan.echo) === prior.fingerprint) candidate = assisted(prior.target, plan.echo, true);
    } else target = prior.target;
  }
  const moment = config.tools === true && plan.moment;
  const expected = moment ? 'user:' + hash(moment.value) :
    prior && prior.target === target ? prior.fingerprint : null;
  // The Codex bridge never offers an ungrounded write. Other adapters can
  // still use the original host-held one-time ticket API.
  if (config.tools && !expected) target = undefined;
  // Bind the link at submission. A title reused after deletion must never
  // silently attach a new episode to an old memory.
  if (plan.related) {
    const linked = db.prepare("SELECT data FROM memories WHERE scope='chat' AND slot=?")
      .get('episode.' + plan.related);
    const id = linked && JSON.parse(linked.data).episodeId;
    if (!Number.isSafeInteger(id)) {
      if (track) {
        trace.formation = { status: 'rejected', kind: 'episode', reason: 'missing_related_episode' };
        trace.recall = { status: 'skipped', mode: 'none', count: 0, topics: [], reason: 'missing_related_episode' };
      }
      return {};
    }
    candidate.relatedId = id;
  }
  const delivery = (linking || automatic) && !target && !candidate && !moment ? {} : null;
  const naming = plan.moment ? 'object' : [plan.choice, target, candidate?.slot].find(key => key?.startsWith('name.'));
  const recallDiag = track ? {} : null;
  const bufEnabled = buffer.enabled(config);
  const items = scope === 'clock' ? [] : recall(db, scope, query, { active: plan.active, resume: plan.resume, exclude: candidate?.slot ?? target,
    initiative, echoes: config.echoes === true, daily: automatic && !!delivery && (returning || scope === 'chat'),
    // A compact greeting already has a local snapshot. Matching “早安” across
    // all 72h turns would displace it with an unrelated window's greeting.
    consolidation, bufferEnabled: bufEnabled, recentRecall: !plan.compactCue && bufEnabled && buffer.optionsOf(config).injectRecent,
    includeReply: buffer.optionsOf(config).saveReply === true,
    now, evidence, delivery, naming, scenes: automatic && config.scenes === true, diag: recallDiag });
  if (!items.length && !candidate && !target && linking) {
    const link = association.consider(db, now, event.text, plan, previousOffer, project);
    if (link) {
      // A quiet hit adds no rights. Keep any independent first-person
      // evidence, without granting a revision of the associated impression.
      const pending = link.quiet ? { ...evidence, association: link.quiet } : { shown: link.shown };
      const binding = link.quiet ? (evidence ? 'reflection' : link.quiet.target) : link.shown.slot;
      db.prepare("INSERT INTO turns(session,seq,project,scope,target,expected) VALUES (?,?,?,'reflection',?,?)")
        .run(session, receipt.lastInsertRowid, project, binding, JSON.stringify(pending));
      const related = link.item ? [link.item] : [];
      const result = { items: related, context: context(related), association: link.item ? 'optional' : 'quiet' };
      if (related.some(item => item.边界)) result.noShare = true;
      if (link.quiet && evidence) result.canReflect = true;
      if (config.time !== false) result.time = timeInfo(now, null, config.timeZone);
      if (track) {
        trace.recall = {
          status: link.item ? 'hit' : 'skipped',
          mode: 'association',
          count: related.length,
          topics: related.map(i => i.topic),
          reason: link.item ? 'association_optional' : 'association_quiet'
        };
        trace.formation = link.quiet && evidence
          ? { status: 'tool_pending', kind: 'reflection', reason: 'reflect_eligible' }
          : { status: 'none', kind: 'none', reason: 'association_only' };
        if (link.shown) recordDiagDelivery(db, seq, [{ scope: 'chat', slot: link.shown.slot, revision: link.shown.revision }]);
      }
      return result;
    }
  }
  if (scope === 'clock') {
    if (track) {
      const followAttempt = /^(?:还有后面的呢|后面的呢|后来呢|再后来呢|之后呢|然后呢|还有呢|下一段呢|接着讲)$/.test(question || '');
      trace.formation = { status: 'none', kind: 'none', reason: plan.moment && !config.tools ? 'tools_disabled_for_moment' : 'no_pattern_match' };
      trace.recall = { status: 'skipped', mode: followAttempt ? 'continuation' : 'none', count: 0, topics: [],
        reason: followAttempt ? 'no_active_cursor' : 'clock_only' };
    }
    return config.time === false ? {} : { time: timeInfo(now, null, config.timeZone) };
  }
  const greeting = scope === 'address' && plan.bare && (plan.greeting || items.length > 0);
  const result = { items, context: context(items) };
  if (items.some(item => item.边界)) result.noShare = true;
  if (delivery?.daily) result.daily = true;
  if (delivery?.recent && !association.invitation.test(query)) result.avoidRetelling = true;
  if (config.time !== false) {
    const previous = scope === 'chat' || greeting
      ? db.prepare('SELECT started FROM activity WHERE id=1').get()?.started : undefined;
    result.time = timeInfo(now, previous, config.timeZone);
  }
  const ticket = target ? randomBytes(24).toString('hex') : undefined;
  const request = moment ? 'moment.' + (moment.title || '') :
    plan.phraseScene ? 'phraseRequest.' + plan.phraseScene :
    plan.choice ? 'choice.' + plan.choice :
    plan.requested ? 'request.' + plan.requested : null;
  const bareGreetingTurn = scope === 'address' && plan.bare === true && config.tools === true;
  if (scope !== 'address' || (greeting && config.time !== false) || bareGreetingTurn) {
    let metadata = delivery?.shown ? { ...evidence, shown: delivery.shown } : evidence;
    if (delivery?.daily) metadata = { ...metadata, offered: delivery.daily };
    const turnScope = (greeting || bareGreetingTurn) ? 'greeting' : scope;
    db.prepare('INSERT INTO turns(session, seq, project, scope, ticket, target, candidate, expected) VALUES (?,?,?,?,?,?,?,?)')
      .run(session, receipt.lastInsertRowid, project, turnScope, ticket ? hash(ticket) : null,
        target ?? candidate?.slot ?? (evidence ? 'reflection' : config.tools ? request : null),
        candidate ? JSON.stringify(candidate) : null, metadata ? JSON.stringify(metadata) : expected);
    if (scope === 'chat' && !candidate && !target) markStory(db,session,receipt.lastInsertRowid,event.cwd,items);
    if (evidence) result.canReflect = true;
    if (evidence?.seen) result.canRevise = true;
    if (evidence?.seen && consolidation) result.canConsolidate = true;
    if (config.tools === true && !greeting && !bareGreetingTurn && !candidate && !limited) result.toolScope = scope === 'chat' ? 'chat' : 'project';
  }
  if (ticket) result.proposal = { ticket, target, ...(fromUser ? { fromUser: true } : {}) };
  if (track) {
    trace.recall = recallDiag || { status: 'skipped', mode: 'none', count: 0, topics: [], reason: 'no_recall' };
    if (recallDiag?.refs?.length) recordDiagDelivery(db, seq, recallDiag.refs);
    if (candidate) {
      trace.formation = { status: 'candidate', kind: candidate.slot.split('.')[0],
        reason: candidate.natural ? 'natural_moment_candidate' : candidate.source === 'assisted' ? 'echo_confirmed_candidate' : 'explicit_candidate' };
    } else if (ticket) {
      trace.formation = { status: 'tool_pending', kind: target.split('.')[0], reason: 'propose_ticket_issued' };
    } else if (moment) {
      trace.formation = { status: 'offer', kind: 'moment', reason: 'moment_awaiting_reply_title' };
    } else if (evidence) {
      trace.formation = { status: 'tool_pending', kind: 'reflection', reason: 'reflect_eligible' };
    } else if (plan.confirm && !prior) {
      trace.formation = { status: 'rejected', kind: 'confirm', reason: 'no_prior_offer' };
    } else if (plan.moment && !config.tools) {
      trace.formation = { status: 'none', kind: 'moment', reason: 'tools_disabled_for_moment' };
    } else {
      trace.formation = { status: 'none', kind: 'none', reason: 'no_pattern_match' };
    }
  }
  return result;
}

// Bare addresses normally include arbitrary short statements. After compaction,
// accept a known alias, a light greeting, or an explicit question about the chat.
function compactCue(db, now, text, plan) {
  if (!plan || plan.pragmatics?.permissions.autoRecall !== true || plan.pragmatics.speechAct !== 'normal' ||
      plan.candidate || plan.target || plan.confirm || plan.active || plan.boundary || plan.forget || plan.confirmForget ||
      !['address', 'chat', 'clock'].includes(plan.scope) || association.giveSpace(text, plan)) return;
  const line = plan.pragmatics.text.replace(/[!?~。 ]+$/, '');
  const cue = s => /^(?:喵{1,3}|嗨|哈喽|你好|早安|早上好|晚上好|我回来[啦了])[呀啊]*$/u.test(s) || chatContinuation(s);
  if (cue(line)) return line;
  const parts = line.split(/[, ]+/);
  if (parts.length > 2) return;
  const [name, rest] = parts.length === 2 && cue(parts[0]) ? parts.reverse() : parts;
  if (!/^[\p{L}\p{N}·-]{1,12}$/u.test(name) || (rest !== undefined && !cue(rest))) return;
  const alias = recall(db, 'address', name, { now, category: 'name' });
  if (alias.some(item => item.value.toLowerCase() === name.toLowerCase())) return rest || name;
}

function onlyAddress(result) {
  if (!result.items?.length) return !result.context;
  return result.items.every(item => item.topic === '称呼' && item.person === '助手' && item.preference === '使用');
}

// The host supplies all identifiers. A model can supply a query or a proposed
// value, never a database, scope, target, turn ID or final-answer signal.
function dispatch(config, event, toolCall, run = transaction) {
  const track = diagnostics.enabled(config);
  const host = typeof event?.session === 'string' && event.session.startsWith('codex:') ? 'codex'
    : typeof event?.session === 'string' && event.session.startsWith('agy:') ? 'agy' : 'core';
  const emitTrace = (trace, res) => {
    if (!track) return res;
    const clean = diagnostics.emit(config, trace);
    return clean ? { ...res, diagnostic: clean } : res;
  };
  if (config.enabled === false || event.subagent || !validId(event.session)) {
    return emitTrace({
      host, event: event?.type || 'unknown',
      hostEvent: { status: 'skipped', reason: config.enabled === false ? 'disabled' : event?.subagent ? 'subagent' : 'invalid_session' }
    }, {});
  }
  const session = hash(event.session);
  if (event.type === 'compact') {
    const opts = buffer.optionsOf(config);
    if (host !== 'codex' || !validId(event.turn) || !opts.recoverAfterCompact || !existsSync(databasePath(config))) return {};
    const project = projectScope(event.cwd);
    const signal = hash(JSON.stringify(['compact', session, event.turn]));
    return run(config, (db, now) => {
      buffer.markCompact(db, { session, project, signal, now });
      return {};
    });
  }
  const dialogueMod = config.postbox?.enabled === true && config.postbox?.dialogue === true
    ? optionalModule('./dialogue.cjs') : null;
  const bridge = Boolean(dialogueMod?.enabled(config));
  const route = (db, now, input = event) => {
    if (bridge) {
      db.exec('SAVEPOINT letter');
      try {
        const result = dialogueMod.route(db, config, input, now);
        db.exec('RELEASE letter');
        return result;
      } catch {
        db.exec('ROLLBACK TO letter; RELEASE letter');
      }
    }
    // A disabled or unavailable postbox also breaks the chain of requests.
    if (['submit','end'].includes(event.type) &&
        db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='dialogue_requests'").get()) {
      db.prepare('DELETE FROM dialogue_requests WHERE session=?').run(session);
    }
  };
  if (event.type === 'end') {
    return run(config, (db, now) => {
      route(db, now);
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='scene_context'").get()) {
        db.prepare('DELETE FROM scene_context WHERE session=?').run(session);
      }
      buffer.endSession(db, { session, now });
      db.prepare('DELETE FROM story_cursor WHERE session=?').run(session);
      popRecentWrite(db, session);
      db.prepare('DELETE FROM turns WHERE session=?').run(session);
      db.prepare('DELETE FROM offers WHERE session=?').run(session);
      return emitTrace({
        host, event: 'end', at: now,
        hostEvent: { status: 'accepted', reason: 'ok' },
        completion: { status: 'ended', reason: 'session_end' }
      }, {});
    });
  }
  if (!validId(event.turn) || !['submit', 'search', 'propose', 'reflect', 'finish', 'cancel', 'letter'].includes(event.type)) {
    return emitTrace({
      host, event: event?.type || 'unknown',
      hostEvent: { status: 'skipped', reason: !validId(event?.turn) ? 'invalid_turn' : 'invalid_event' }
    }, {});
  }
  const digest = hash(JSON.stringify([event.session, event.turn]));
  const project = projectScope(event.cwd);
  return run(config, (db, now) => {
    const trace = track ? { host, event: event.type, at: now, hostEvent: { status: 'accepted', reason: 'ok' } } : null;
    if (event.type === 'submit') {
      if (db.prepare('SELECT 1 FROM receipts WHERE digest=?').get(digest)) {
        if (trace) {
          trace.inputFilter = { status: 'skipped', scope: 'none', speechAct: 'none', reason: 'duplicate_receipt' };
          trace.formation = { status: 'none', kind: 'none', reason: 'duplicate_receipt' };
          trace.recall = { status: 'skipped', mode: 'none', count: 0, topics: [], reason: 'duplicate_receipt' };
          trace.delivery = { status: 'empty', channel: 'core', hasMemory: false, hasGuidance: false, reason: 'duplicate_receipt' };
        }
        return emitTrace(trace, {});
      }
      let plan = analyze(event.text, project);
      const compact = host === 'codex' && buffer.takeCompact(db, config, {
        session, project, now, work: plan?.scope === project || (plan?.scope === 'address' && !plan.bare)
      });
      const cue = compact && compactCue(db, now, event.text, plan);
      if (cue) {
        // An addressed continuation must still prefer an explicit pending topic.
        const resume = chatContinuation(cue) && analyze(cue, project);
        plan = { ...(resume?.resume ? resume : plan), compactCue: true };
      }
      const result = submit(db, now, event, session, digest, project, config, plan, null, trace);
      const subReceipt = db.prepare('SELECT seq FROM receipts WHERE digest=?').get(digest);
      if (subReceipt) {
        if (config.scheduler?.fallbackOnHostActivity === true && buffer.hasTables(db)) {
          const idleMs = Number.isSafeInteger(config.scheduler.segmentIdleMs) ? config.scheduler.segmentIdleMs : DEFAULT_SEGMENT_IDLE_MS;
          buffer.sealIdleSegments(db, now, idleMs, { purged: true });
        }
        recordSchedulerActivityIfActive(db, config, now);
      }
      // store.transaction already purged this database at the same logical time.
      const bufRes = subReceipt && buffer.enabled(config)
        ? buffer.beginTurn(db, config, { seq: subReceipt.seq, digest, session, project, host, raw: event.text, plan, now, purged: true })
        : null;
      const personalForRecent = Boolean(plan) && (plan.scope === 'chat' || (plan.scope === 'address' && plan.bare === true)) &&
        !plan.forget && !plan.confirmForget && !plan.boundary &&
        plan.pragmatics?.permissions.autoRecall !== false &&
        !((association.enabled(config) || daily.enabled(config)) && association.giveSpace(event.text, plan));
      let recent;
      if (subReceipt && buffer.enabled(config)) {
        if (compact && cue && onlyAddress(result)) {
          recent = buffer.getRecentContext(db, config, { session, now, purged: true, compact, maxTokens: 240, maxTurns: 2 });
        } else if (!compact && personalForRecent) {
          recent = buffer.getRecentContext(db, config, { session, now, purged: true });
        }
      }
      if (recent) {
        result.recentContext = recent.text;
        if (recent.noShare) result.noShare = true;
      }
      const blockShare = result.noShare || !plan || plan.forget ||
        plan.confirmForget || plan.boundary || plan.pragmatics?.permissions.share === false;
      const message = route(db, now, blockShare ? {...event,text:''} : event);
      const out = message ? { ...result, dialogue: message } : result;
      if (config.renderSubmit) renderSubmitContext(db, config, subReceipt?.seq, out);
      if (recent && !compact && (!config.renderSubmit || (typeof out.hostContext === 'string' && out.hostContext.includes(recent.text)))) {
        buffer.markRecentInjected(db, session, now);
      }
      if (trace) {
        if (bufRes) trace.buffer = { status: bufRes.status, reason: bufRes.reason };
        if (bufRes?.status === 'open' && (!trace.formation || trace.formation.status === 'none')) {
          trace.formation = { status: 'buffer_pending', kind: 'buffer', reason: 'buffered_open' };
        }
        const hasMemory = Boolean(out.items?.length);
        const hasGuidance = Boolean(out.canReflect || out.canRevise || out.proposal || out.dialogue || out.toolScope);
        trace.delivery = {
          status: hasMemory || out.context ? 'provided' : 'empty',
          channel: 'core',
          hasMemory,
          hasGuidance,
          reason: hasMemory ? 'memory_provided' : out.context ? 'notice_provided' : 'no_delivery'
        };
      }
      return emitTrace(trace, out);
    }
    if (event.type === 'letter') {
      const out = validId(toolCall) ? (route(db, now) ?? {}) : {};
      if (trace) {
        trace.formation = {
          status: out.accepted ? 'candidate' : 'rejected',
          kind: 'letter',
          reason: out.accepted ? 'tool_accepted' : (out.declined || 'tool_rejected')
        };
      }
      return emitTrace(trace, out);
    }
    if (event.type === 'finish' || event.type === 'cancel') route(db, now);
    const receiptRow = track ? db.prepare('SELECT seq FROM receipts WHERE digest=?').get(digest) : null;
    const turn = db.prepare(
      'SELECT t.*, r.started FROM turns t JOIN receipts r ON r.seq=t.seq WHERE t.session=? AND r.digest=? AND t.project=?'
    ).get(session, digest, project);
    let bufDone = null;
    if (event.type === 'finish') {
      bufDone = buffer.completeTurn(db, config, { digest, session, project, answered: event.answered === true, publicReply: event.publicReply, now, purged: true });
      if (event.answered === true) {
        recordSchedulerActivityIfActive(db, config, now);
      }
    } else if (event.type === 'cancel') {
      const discarded = buffer.cancelTurn(db, { digest, session, now });
      if (discarded) bufDone = { status: 'discarded', reason: 'cancelled' };
    }
    if (trace && bufDone && bufDone.status !== 'disabled' && bufDone.status !== 'none') {
      trace.buffer = { status: bufDone.status, reason: bufDone.reason };
    }
    if (!turn) {
      if (trace) {
        if (event.type === 'finish' || event.type === 'cancel') {
          trace.completion = { status: event.type === 'cancel' ? 'cancelled' : event.answered === true ? 'normal' : 'empty_reply',
            reason: bufDone?.status === 'completed' ? 'answered' : 'no_pending_turn' };
          trace.commit = bufDone?.status === 'completed'
            ? { status: 'saved', kind: 'buffer', reason: bufDone.reason }
            : { status: 'none', kind: 'none', reason: 'no_pending_turn' };
          trace.expression = evaluateExpression(db, receiptRow?.seq, event);
        } else {
          trace.formation = { status: 'rejected', kind: event.type, reason: 'no_active_turn' };
        }
      }
      return emitTrace(trace, bufDone?.status === 'completed' ? { buffered: true, segmentId: bufDone.segmentId } : {});
    }
    if (toolCall !== undefined) {
      if (config.tools !== true || !validId(toolCall) || (turn.scope === 'greeting' && event.type !== 'search') || turn.candidate) {
        if (trace) trace.formation = { status: 'rejected', kind: event.type, reason: 'tool_not_allowed' };
        return emitTrace(trace, {});
      }
      const used = db.prepare('SELECT count(*) n FROM tool_calls WHERE seq=? AND kind=?')
        .get(turn.seq, event.type).n;
      if (used >= (event.type === 'search' ? 3 : 1)) {
        if (trace) trace.formation = { status: 'rejected', kind: event.type, reason: 'tool_quota_exceeded' };
        return emitTrace(trace, {});
      }
      const inserted = db.prepare('INSERT OR IGNORE INTO tool_calls VALUES (?,?,?)')
        .run(turn.seq, hash(toolCall), event.type);
      if (!inserted.changes) {
        if (trace) trace.formation = { status: 'rejected', kind: event.type, reason: 'duplicate_tool_call' };
        return emitTrace(trace, {});
      }
    }
    if (event.type === 'reflect') {
      if (!toolCall || !impressions.enabled(config) || turn.target !== 'reflection' || turn.ticket ||
          !['chat', 'reflection'].includes(turn.scope)) {
        if (trace) trace.formation = { status: 'rejected', kind: 'reflection', reason: 'reflect_not_permitted' };
        return emitTrace(trace, {});
      }
      const candidate = impressions.propose(db, turn.expected, event, config.consolidation === true);
      if (!candidate) {
        if (trace) trace.formation = { status: 'rejected', kind: 'reflection', reason: 'reflect_validation_failed' };
        return emitTrace(trace, {});
      }
      db.prepare('UPDATE turns SET target=?, candidate=?, expected=NULL WHERE seq=?')
        .run(candidate.slot, JSON.stringify(candidate), turn.seq);
      if (trace) trace.formation = { status: 'candidate', kind: 'reflection', reason: 'tool_accepted' };
      return emitTrace(trace, { accepted: true });
    }
    if (event.type === 'search') {
      if (turn.scope === 'reflection' && turn.target?.startsWith('echo.')) {
        const name = turn.target.slice(5);
        const clue = impressions.sign(event.query) || String(event.query).replace(/^白色的?爱?心$/,'白心');
        if (name !== clue) {
          if (trace) trace.recall = { status: 'blocked', mode: 'symbol', count: 0, topics: [], reason: 'symbol_scope_mismatch' };
          return emitTrace(trace, {});
        }
        const symDiag = trace ? {} : null;
        const items = symbolStory(db, name, now, symDiag);
        const bounded = consumeSearchBudget(db, config, turn.seq, context(items));
        if (items.length && !bounded) return emitTrace(trace, { items: [], budgetExceeded: true });
        const hasNoShare = items.some(i => Boolean(i.边界));
        if (hasNoShare) revokeTurnShare(db, session, turn.seq);
        if (trace) {
          trace.recall = symDiag;
          trace.delivery = { status: items.length ? 'provided' : 'empty', channel: 'core', hasMemory: Boolean(items.length),
            hasGuidance: false, reason: items.length ? 'symbol_tool_hit' : 'symbol_tool_miss' };
          if (symDiag.refs?.length) recordDiagDelivery(db, turn.seq, symDiag.refs);
        }
        if (!items.length) return emitTrace(trace, {});
        return emitTrace(trace, { items, context: bounded, ...(hasNoShare && { noShare: true }) });
      }
      if (turn.scope === 'reflection') {
        if (trace) trace.recall = { status: 'blocked', mode: 'active', count: 0, topics: [], reason: 'scope_restricted' };
        return emitTrace(trace, {});
      }
      const searchScope = turn.scope === 'greeting' ? 'chat' : turn.scope;
      const mode = toolCall !== undefined
        ? (['clue', 'catalog', 'timeline'].includes(event.mode) ? event.mode : 'clue')
        : (event.mode || 'clue');
      if (mode === 'clue' && toolCall !== undefined && !safeValue(event.query)) {
        if (trace) trace.recall = { status: 'blocked', mode: 'active', count: 0, topics: [], reason: 'unsafe_query' };
        return emitTrace(trace, {});
      }
      if (mode === 'catalog' && event.query && toolCall !== undefined && !safeValue(event.query)) {
        if (trace) trace.recall = { status: 'blocked', mode: 'catalog', count: 0, topics: [], reason: 'unsafe_query' };
        return emitTrace(trace, {});
      }
      const searchDiag = trace ? {} : null;
      const res = queryMemories(db, searchScope, {
        mode,
        query: event.query,
        category: event.category,
        categories: event.categories,
        limit: event.limit ?? (mode === 'catalog' ? 16 : 8),
        offset: mode === 'timeline' && toolCall !== undefined ? (event.offset ?? 0) : event.offset,
        afterEpisodeId: event.afterEpisodeId,
        beforeEpisodeId: event.beforeEpisodeId,
        episodeId: event.episodeId,
        title: event.title,
        exclude: turn.target,
        initiative: impressions.enabled(config),
        echoes: config.echoes === true,
        daily: daily.enabled(config),
        consolidation: config.consolidation === true,
        bufferEnabled: buffer.enabled(config),
        includeReply: buffer.optionsOf(config).saveReply === true,
        scenes: daily.enabled(config) && config.scenes === true,
        now,
        diag: searchDiag
      });
      if (mode === 'catalog') {
        const rawCatalog = catalogContext(res);
        const bounded = consumeSearchBudget(db, config, turn.seq, rawCatalog);
        if (res.entries?.length && !bounded) return emitTrace(trace, { items: [], entries: [], budgetExceeded: true });
        if (res.noShare) revokeTurnShare(db, session, turn.seq);
        if (trace) {
          trace.recall = searchDiag;
          trace.delivery = { status: res.entries?.length ? 'provided' : 'empty', channel: 'core', hasMemory: Boolean(res.entries?.length),
            hasGuidance: false, reason: res.entries?.length ? 'catalog_provided' : 'catalog_empty' };
        }
        return emitTrace(trace, {
          items: [],
          entries: res.entries || [],
          categories: res.categories || {},
          context: bounded,
          ...(res.noShare && { noShare: true }),
          hasMore: res.hasMore,
          nextOffset: res.nextOffset,
          status: res.status
        });
      }
      const items = res.items;
      let rawContext = context(items);
      if (mode === 'timeline' && rawContext && res.hasMore && res.nextOffset != null) {
        rawContext += `\n（还有更多记录，可用 recall 的 timeline 模式传入 offset=${res.nextOffset} 继续翻页）`;
      }
      const bounded = consumeSearchBudget(db, config, turn.seq, rawContext);
      if (items.length && !bounded) return emitTrace(trace, { items: [], budgetExceeded: true });
      if (searchScope === 'chat') markStory(db, session, turn.seq, event.cwd, items);
      if (res.noShare) revokeTurnShare(db, session, turn.seq);
      if (trace) {
        trace.recall = searchDiag;
        trace.delivery = { status: items.length ? 'provided' : 'empty', channel: 'core', hasMemory: Boolean(items.length),
          hasGuidance: false, reason: items.length ? 'active_recall_provided' : 'active_recall_empty' };
        if (res.refs?.length) recordDiagDelivery(db, turn.seq, res.refs);
      }
      return emitTrace(trace, {
        items,
        context: bounded,
        ...(res.noShare && { noShare: true }),
        ...(res.candidates && { ambiguous: res.candidates }),
        ...(res.nextCursor !== undefined && { nextCursor: res.nextCursor }),
        ...(res.nextOffset !== undefined && { nextOffset: res.nextOffset }),
        ...(res.hasMore !== undefined && { hasMore: res.hasMore }),
        ...(mode !== 'clue' && { status: res.status })
      });
    }
    if (event.type === 'propose') {
      if (turn.scope !== 'chat' || !turn.ticket || typeof event.value !== 'string') {
        if (trace) trace.formation = { status: 'rejected', kind: 'propose', reason: 'no_proposal_ticket' };
        return emitTrace(trace, {});
      }
      if (toolCall !== undefined) {
        if (!turn.expected) {
          if (trace) trace.formation = { status: 'rejected', kind: 'propose', reason: 'ungrounded_proposal' };
          return emitTrace(trace, {});
        }
      } else if (typeof event.ticket !== 'string' || event.ticket.length !== 48 ||
                 hash(event.ticket) !== turn.ticket) {
        if (trace) trace.formation = { status: 'rejected', kind: 'propose', reason: 'invalid_ticket' };
        return emitTrace(trace, {});
      }
      const value = turn.expected && turn.target.startsWith('phrase.') ? event.value.normalize('NFKC') : event.value;
      if (turn.expected && hash(value) !== turn.expected.replace(/^user:/, '')) {
        if (trace) trace.formation = { status: 'rejected', kind: 'propose', reason: 'fingerprint_mismatch' };
        return emitTrace(trace, {});
      }
      const candidate = assisted(turn.target, value, Boolean(turn.expected));
      if (!candidate) {
        if (trace) trace.formation = { status: 'rejected', kind: 'propose', reason: 'invalid_candidate' };
        return emitTrace(trace, {});
      }
      if (turn.target.startsWith('episode.')) {
        const previous = db.prepare("SELECT data FROM memories WHERE scope='chat' AND slot=?").get(turn.target);
        if (previous && JSON.parse(previous.data).value !== value) {
          if (trace) trace.formation = { status: 'rejected', kind: 'episode', reason: 'episode_conflict' };
          return emitTrace(trace, {});
        }
      }
      db.prepare('UPDATE turns SET ticket=NULL, candidate=? WHERE seq=?')
        .run(JSON.stringify(candidate), turn.seq);
      if (trace) trace.formation = { status: 'candidate', kind: turn.target.split('.')[0], reason: 'tool_accepted' };
      return emitTrace(trace, { accepted: true });
    }
    db.prepare('DELETE FROM turns WHERE seq=?').run(turn.seq);
    if (event.type === 'cancel' || event.answered !== true) {
      if (trace) {
        trace.completion = { status: event.type === 'cancel' ? 'cancelled' : 'empty_reply',
          reason: event.type === 'cancel' ? 'cancelled' : 'not_answered' };
        trace.commit = { status: 'skipped', kind: turn.candidate ? 'candidate' : 'none', reason: trace.completion.reason };
        trace.expression = evaluateExpression(db, turn.seq, event);
      }
      return emitTrace(trace, {});
    }
    if (trace) {
      trace.completion = { status: 'normal', reason: 'answered' };
      trace.expression = evaluateExpression(db, turn.seq, event);
    }
    if (turn.scope === 'chat' || turn.target?.startsWith('echo.')) db.prepare('UPDATE story_cursor SET ready=1 WHERE seq=? AND ready=0').run(turn.seq);
    if (turn.scope === 'forget_check') {
      if (turn.target?.startsWith('forget:') && turn.expected) {
        db.prepare('INSERT INTO offers(session,project,target,fingerprint,seq) VALUES (?,?,?,?,?)')
          .run(session, project, turn.target, turn.expected, turn.seq);
      }
      if (trace) trace.commit = { status: 'none', kind: 'forget_check', reason: 'offer_recorded' };
      return emitTrace(trace, {});
    }
    if (turn.scope === 'boundary') {
      if (!turn.candidate) {
        if (trace) trace.commit = { status: 'none', kind: 'boundary', reason: 'no_candidate' };
        return emitTrace(trace, {});
      }
      const parsed = JSON.parse(turn.candidate);
      if (parsed.bufferOnly === true) {
        const updated = buffer.applyBoundaryToBuffer(db, parsed.bufferTarget, parsed.boundary, now);
        if (trace) trace.commit = { status: updated ? 'saved' : 'none', kind: 'buffer_boundary', reason: updated ? 'buffer_boundary_applied' : 'no_buffer_match' };
        return emitTrace(trace, updated ? { saved: true } : {});
      }
      if (parsed.source === 'buffer_turn' && parsed.remove === true) {
        const res = buffer.enabled(config) ? buffer.deleteBufferTurnsById(db, [parsed], now) : { deleted: 0 };
        const ok = res.deleted > 0;
        if (trace) trace.commit = { status: ok ? 'saved' : 'rejected', kind: 'boundary', reason: ok ? 'buffer_turn_forgotten' : 'stale_revision' };
        return emitTrace(trace, { saved: ok });
      }
      if (parsed.source === 'reviewed_event' && parsed.remove === true) {
        const res = buffer.deleteReviewedEventById(db, parsed, now);
        const ok = res.deleted > 0;
        if (trace) trace.commit = { status: ok ? 'saved' : 'rejected', kind: 'boundary', reason: ok ? 'reviewed_event_forgotten' : 'stale_revision' };
        return emitTrace(trace, { saved: ok });
      }
      const ok = commit(db, { ...turn, scope: 'chat' });
      const label = parsed.targetLabel || (parsed.slot?.startsWith('episode.') ? parsed.slot.slice(8) : '');
      if (ok && !parsed.remove && label && ['noShare', 'mute'].includes(parsed.boundary)) {
        buffer.applyBoundaryToBuffer(db, label, parsed.boundary, now);
      }
      if (trace) trace.commit = { status: ok ? 'saved' : 'rejected', kind: 'boundary', reason: ok ? 'boundary_committed' : 'stale_revision' };
      return emitTrace(trace, { saved: ok });
    }
    if (!turn.candidate && turn.expected?.startsWith('{')) {
      const meta = JSON.parse(turn.expected);
      if (meta.momentHash && turn.target?.startsWith('moment.')) turn.expected = meta.momentHash;
      if (daily.enabled(config) && meta.offered) {
        db.prepare("UPDATE memories SET data=json_set(data,'$.offeredAt',?) WHERE scope='chat' AND slot=? AND revision=?")
          .run(now, meta.offered.slot, meta.offered.revision);
        if (config.time !== false) noteChat(db, turn.started);
      }
    }
    if (!turn.candidate && turn.expected?.startsWith('{') && association.enabled(config)) {
      const { association: pending, shown } = JSON.parse(turn.expected);
      if (typeof event.mentions === 'function') {
        association.noteMention(db, now, shown, event.mentions);
      } else if (event.userOnly === true && shown) {
        association.noteOffered(db, now, shown);
      }
      if (pending) db.prepare('INSERT INTO offers(session,project,target,fingerprint,seq) VALUES (?,?,?,?,?)')
        .run(session, project, pending.target, pending.fingerprint, turn.seq);
      if (turn.scope === 'reflection') {
        if (trace) trace.commit = { status: 'none', kind: 'association', reason: 'association_processed' };
        return emitTrace(trace, {});
      }
    }
    if (config.time !== false && ['chat', 'greeting'].includes(turn.scope)) noteChat(db, turn.started);
    if (config.tools === true && turn.scope === 'chat' && !turn.ticket && !turn.candidate) {
      const suggestion = resolveOffer(turn, event);
      if (suggestion) db.prepare('INSERT INTO offers(session,project,target,fingerprint,seq) VALUES (?,?,?,?,?)')
        .run(session, project, suggestion.target, suggestion.fingerprint, turn.seq);
    }
    if (!turn.candidate) {
      if (trace) {
        trace.commit = bufDone?.status === 'completed'
          ? { status: 'saved', kind: 'buffer', reason: bufDone.reason }
          : { status: 'none', kind: turn.ticket ? 'ticket_unused' : 'none', reason: turn.ticket ? 'no_tool_call' : 'no_candidate' };
      }
      if (bufDone?.status === 'completed') return emitTrace(trace, { buffered: true, segmentId: bufDone.segmentId });
      return emitTrace(trace, {});
    }
    if (turn.target?.startsWith('impression.')) {
      if (!impressions.enabled(config)) {
        if (trace) trace.commit = { status: 'skipped', kind: 'impression', reason: 'impressions_disabled' };
        return emitTrace(trace, {});
      }
      const ok = commit(db, { ...turn, scope: 'chat' }, config.consolidation === true);
      if (ok) recordRecentWrite(db, session, turn.seq, project, turn.target, turn.seq);
      if (trace) trace.commit = { status: ok ? 'saved' : 'rejected', kind: 'impression', reason: ok ? 'impression_saved' : 'commit_rejected' };
      return emitTrace(trace, { saved: ok });
    }
    const ok = commit(db, turn);
    if (ok && turn.scope === 'chat' && turn.target?.startsWith('episode.')) {
      recordRecentWrite(db, session, turn.seq, project, turn.target, turn.seq);
    }
    if (trace) {
      trace.commit = { status: ok ? 'saved' : 'rejected', kind: turn.target ? turn.target.split('.')[0] : 'memory',
        reason: ok ? 'committed' : 'commit_rejected' };
    }
    return emitTrace(trace, { saved: ok });
  });
}

// Adapter boundary. Never echo prompts, stack traces, database paths or credentials.
function handle(config, event) {
  try {
    return dispatch(config, event);
  } catch {
    return {};
  }
}

// Only the adapter calls this function, using metadata supplied by the host.
function handleTool(config, event, callId) {
  if (!validId(callId) || !['search', 'propose', 'reflect', 'letter'].includes(event.type)) return {};
  try {
    return dispatch(config, event, callId);
  } catch {
    return {};
  }
}

// Host adapters that reconstruct a turn from multiple events must update the
// binding and the core in a single transaction. Never exposed over MCP.
function withHostTransaction(config, operation) {
  return transaction(config, (db, now) => operation(db, (event, toolCall) =>
    dispatch(config, event, toolCall, (_, callback) => callback(db, now))));
}

// Bounded, permission-filtered core lookup interface (clue / timeline / followup / catalog).
// Supports category filtering and zero-body directory browsing before fetching full details.
function lookup(config, options = {}) {
  if (config.enabled === false) return { mode: options.mode || 'clue', status: 'skipped', items: [], noShare: false };
  const scope = options.cwd === undefined ? 'chat' : projectScope(options.cwd);
  return transaction(config, (db, now) => {
    const diag = diagnostics.enabled(config) ? {} : null;
    const res = queryMemories(db, scope, {
      ...options,
      initiative: impressions.enabled(config),
      echoes: config.echoes === true,
      daily: daily.enabled(config),
      consolidation: config.consolidation === true,
      bufferEnabled: buffer.enabled(config),
      includeReply: buffer.optionsOf(config).saveReply === true,
      scenes: daily.enabled(config) && config.scenes === true,
      now,
      diag
    });
    const out = res.mode === 'catalog' ? {
      mode: 'catalog',
      status: res.status,
      scope: res.scope,
      categories: res.categories,
      entries: res.entries,
      totalMatching: res.totalMatching,
      hasMore: res.hasMore,
      nextOffset: res.nextOffset,
      noShare: res.noShare,
      ...(res.reason ? { reason: res.reason } : {})
    } : {
      mode: res.mode,
      status: res.status,
      items: res.items,
      noShare: res.noShare,
      ...(res.reason ? { reason: res.reason } : {}),
      ...(res.candidates ? { ambiguous: res.candidates } : {}),
      ...(res.nextCursor !== undefined ? { nextCursor: res.nextCursor } : {}),
      ...(res.nextOffset !== undefined ? { nextOffset: res.nextOffset } : {}),
      ...(res.hasMore !== undefined ? { hasMore: res.hasMore } : {})
    };
    if (diag) {
      const clean = diagnostics.emit(config, { host: 'core', event: 'lookup', at: now,
        hostEvent: { status: 'accepted', reason: 'ok' }, recall: diag });
      if (clean) out.diagnostic = clean;
    }
    return out;
  });
}

module.exports = { handle, handleTool, lookup, inspect, forget, clearActivity, withHostTransaction };
