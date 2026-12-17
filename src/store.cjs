'use strict';

const { DatabaseSync } = require('node:sqlite');
const { createHash } = require('node:crypto');
const { mkdirSync, existsSync } = require('node:fs');
const path = require('node:path');
const { lifetime, prepareCommit, correct } = require('./impressions.cjs');
const { pauseFor } = require('./association.cjs');
const buffer = require('./buffer.cjs');

function clearLegacySceneContext(db, session, cue) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='scene_context'").get()) return;
  if (session) db.prepare('DELETE FROM scene_context WHERE session=?').run(session);
  else if (cue) db.prepare(`DELETE FROM scene_context WHERE ? IN
    (json_extract(state,'$.current'),json_extract(state,'$.cue'),
     json_extract(state,'$.scene.cue'),json_extract(state,'$.object.cue'))`).run(cue);
  else db.exec('DELETE FROM scene_context');
}

const TTL = 20 * 60 * 1000;
const TOPIC_TTL = 7 * 24 * 60 * 60 * 1000;
const hash = value => createHash('sha256').update(value).digest('hex');

function findGitRoot(startDir) {
  let current = startDir;
  for (let depth = 0; depth < 32; depth++) {
    try {
      if (existsSync(path.join(current, '.git'))) return current;
    } catch {
      // Under restricted filesystem permissions (e.g. Node --permission), stop walking upward.
      break;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

function projectScope(cwd) {
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) throw new Error('Absolute cwd required');
  const dir = path.resolve(cwd);
  const root = findGitRoot(dir) || dir;
  const key = process.platform === 'win32' ? root.toLowerCase() : root;
  return 'projects/' + hash(key).slice(0, 32);
}

function databasePath({ directory, identity }) {
  if (!path.isAbsolute(directory) || typeof identity !== 'string' ||
      !/^[a-z][a-z0-9_-]{0,47}$/.test(identity)) throw new Error('Invalid memory configuration');
  return path.join(directory, 'identities', 'id-' + identity, 'memory.sqlite');
}

// A receipt allocates an order at submit time, even across short-lived processes.
// Only its digest and timestamp survive completion, for bounded replay protection.
const schema = `
  CREATE TABLE receipts (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    digest TEXT NOT NULL UNIQUE, started INTEGER NOT NULL
  );
  CREATE TABLE turns (
    session TEXT PRIMARY KEY,
    seq INTEGER UNIQUE NOT NULL REFERENCES receipts(seq) ON DELETE CASCADE,
    project TEXT NOT NULL, scope TEXT NOT NULL,
    ticket TEXT, target TEXT, candidate TEXT
  );
  CREATE TABLE memories (
    scope TEXT NOT NULL, slot TEXT NOT NULL, data TEXT NOT NULL,
    revision INTEGER NOT NULL, confirmed INTEGER NOT NULL, confirmations INTEGER NOT NULL,
    PRIMARY KEY(scope, slot)
  );
  CREATE INDEX recent ON memories(scope, revision DESC);
  PRAGMA user_version = 1;
`;

function transaction(config, operation) {
  const file = databasePath(config);
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA busy_timeout=50; PRAGMA foreign_keys=ON; PRAGMA secure_delete=ON; BEGIN IMMEDIATE');
    const version = db.prepare('PRAGMA user_version').get().user_version;
    if (version === 0) db.exec(schema);
    if (version < 2) {
      db.exec(`
        CREATE TABLE activity (id INTEGER PRIMARY KEY CHECK(id=1), started INTEGER NOT NULL);
        PRAGMA user_version = 2;
      `);
    }
    if (version < 3) {
      db.exec(`
        ALTER TABLE turns ADD COLUMN expected TEXT;
        CREATE TABLE offers (
          session TEXT PRIMARY KEY, project TEXT NOT NULL, target TEXT NOT NULL,
          fingerprint TEXT NOT NULL, seq INTEGER NOT NULL REFERENCES receipts(seq) ON DELETE CASCADE
        );
        CREATE TABLE tool_calls (
          seq INTEGER NOT NULL REFERENCES turns(seq) ON DELETE CASCADE,
          call TEXT NOT NULL, kind TEXT NOT NULL, PRIMARY KEY(seq, call)
        );
        PRAGMA user_version = 3;
      `);
    } else if (version !== 3) throw new Error('Unsupported memory schema');
    const now = (config.now ?? Date.now)();
    if (!Number.isSafeInteger(now)) throw new Error('Invalid clock');
    db.exec(`CREATE TABLE IF NOT EXISTS story_cursor (
      session TEXT PRIMARY KEY, seq INTEGER UNIQUE REFERENCES receipts(seq) ON DELETE CASCADE,
      location TEXT NOT NULL, episode INTEGER NOT NULL, revision INTEGER NOT NULL, ready INTEGER DEFAULT 0
    )`);
    db.prepare('DELETE FROM receipts WHERE started <= ? OR started > ?').run(now - TTL, now);
    db.prepare('DELETE FROM activity WHERE started > ?').run(now);
    db.prepare("DELETE FROM memories WHERE slot='resume.topic' AND (confirmed<=? OR confirmed>?)")
      .run(now - TOPIC_TTL, now);
    db.prepare(`DELETE FROM memories WHERE slot GLOB 'impression.*' AND
      json_extract(data,'$.consolidatedAt') IS NULL AND (confirmed<=? OR confirmed>?)`)
      .run(now - lifetime, now);
    // At most two observations are pending. Drop expired digests even
    // when a later revision kept the impression itself alive.
    db.prepare(`UPDATE memories SET data=json_remove(data, CASE
        WHEN json_extract(data,'$.support[1].at')>? THEN '$.support[0]' ELSE '$.support' END)
      WHERE slot GLOB 'impression.*' AND json_extract(data,'$.support[0].at')<=?`)
      .run(now - lifetime, now - lifetime);
    db.prepare(`UPDATE memories SET data=json_remove(data,'$.previous')
      WHERE slot GLOB 'impression.*' AND json_extract(data,'$.previous.expires')<=?`).run(now);
    db.prepare(`UPDATE memories SET data=json_remove(data,'$.mentionedAt')
      WHERE slot GLOB 'impression.*' AND json_extract(data,'$.mentionedAt') NOT BETWEEN ? AND ?`)
      .run(now - pauseFor + 1, now);
    db.prepare(`UPDATE memories SET data=json_remove(data,'$.offeredAt')
      WHERE slot GLOB 'impression.*' AND json_extract(data,'$.consolidatedAt') IS NOT NULL
      AND json_extract(data,'$.offeredAt') NOT BETWEEN ? AND ?`)
      .run(now - pauseFor + 1, now);
    db.prepare(`UPDATE memories SET data=json_remove(data,'$.mutedUntil')
      WHERE json_extract(data,'$.mutedUntil') IS NOT NULL
      AND (json_extract(data,'$.mutedUntil')<=? OR json_extract(data,'$.mutedUntil')>?)`)
      .run(now, now + pauseFor);
    const expired = buffer.purgeExpired(db, now);
    const result = operation(db, now, expired);
    db.exec('COMMIT');
    return result;
  } finally {
    // Closing also rolls back an incomplete transaction.
    db.close();
  }
}

function noteChat(db, started) {
  db.prepare('INSERT INTO activity VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET started=max(started,excluded.started)')
    .run(started);
}

function clearActivity(config) {
  return transaction(config, db => {
    clearLegacySceneContext(db);
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='dialogue_requests'").get()) {
      db.exec('DELETE FROM dialogue_requests');
    }
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='dialogue_turns'").get()) {
      db.exec('DELETE FROM dialogue_turns');
    }
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='recent_writes'").get()) {
      db.exec('DELETE FROM recent_writes');
    }
    if (buffer.hasTables(db)) {
      buffer.clearCompactState(db);
      db.exec("DELETE FROM buffer_turns WHERE status='open'");
    }
    db.exec("DELETE FROM story_cursor; DELETE FROM activity; DELETE FROM offers; DELETE FROM turns WHERE scope IN ('chat','greeting','reflection')");
    db.exec(`UPDATE memories SET data=json_remove(data,'$.mentionedAt')
      WHERE slot GLOB 'impression.*' AND json_extract(data,'$.mentionedAt') IS NOT NULL`);
    db.exec(`UPDATE memories SET data=json_remove(data,'$.offeredAt')
      WHERE slot GLOB 'impression.*' AND json_extract(data,'$.consolidatedAt') IS NOT NULL
      AND json_extract(data,'$.offeredAt') IS NOT NULL`);
    db.exec(`UPDATE memories SET data=json_remove(data,'$.mutedUntil')
      WHERE json_extract(data,'$.mutedUntil') IS NOT NULL`);
  });
}

function cleanupDeletedSlot(db, scope, slot, rawData, now = Date.now()) {
  const target = slot.split('.').slice(0, 2).join('.');
  db.prepare('DELETE FROM turns WHERE scope=? AND target=?').run(scope, target);
  if (scope !== 'chat') return;
  let bufferLabel = '';
  if (target.startsWith('impression.')) {
    if (target.startsWith('impression.daily-')) {
      const cue = JSON.parse(rawData).cue;
      bufferLabel = cue || '';
      clearLegacySceneContext(db, undefined, cue);
      db.prepare(`DELETE FROM turns WHERE scope IN ('chat','reflection') AND
        json_extract(CASE WHEN json_valid(expected) THEN expected END, '$.daily.cue')=?`).run(cue);
    }
    if (target.startsWith('impression.echo-')) db.prepare("DELETE FROM turns WHERE scope='reflection' AND target GLOB 'echo.*'").run();
    db.prepare("DELETE FROM turns WHERE scope IN ('chat','reflection') AND target IN (?, 'reflection')").run(target);
  }
  db.prepare('DELETE FROM offers WHERE target IN (?, ?)').run(target, 'forget:' + slot);
  db.prepare("DELETE FROM turns WHERE scope IN ('forget_check','boundary') AND target IN (?, ?)").run('forget:' + slot, slot);
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='recent_writes'").get()) {
    db.prepare('DELETE FROM recent_writes WHERE slot=?').run(slot);
  }
  db.prepare("DELETE FROM turns WHERE scope='chat' AND target=?").run('choice.' + target);
  if (target.startsWith('episode.')) {
    bufferLabel = target.slice(8);
    db.prepare("DELETE FROM turns WHERE scope='chat' AND target IN ('moment.',?)").run('moment.' + bufferLabel);
    try {
      const epId = JSON.parse(rawData).episodeId;
      if (Number.isSafeInteger(epId)) {
        db.prepare('DELETE FROM story_cursor WHERE episode=?').run(epId);
      }
    } catch { /* ignore malformed */ }
  }
  if (target.startsWith('style.')) {
    db.prepare("DELETE FROM turns WHERE scope='chat' AND target=?").run('request.' + target.slice(6));
  }
  if (target.startsWith('phrase.')) {
    db.prepare("DELETE FROM turns WHERE scope='chat' AND target=?").run('phraseRequest.' + target.slice(7));
  }
}

function commit(db, turn, consolidation = false) {
  const { slot, ...data } = JSON.parse(turn.candidate);
  // Boundary-only updates (noShare / mute) are strictly UPDATE-only on existing rows.
  // They can never create a new memory or extend expiry/confirmations.
  if (data.boundary === 'noShare') {
    const oldRow = db.prepare("SELECT * FROM memories WHERE scope='chat' AND slot=? AND revision=?")
      .get(slot, data.expectedRevision);
    if (!oldRow || oldRow.confirmed > turn.started) return false;
    const next = { ...JSON.parse(oldRow.data), noShare: true };
    return db.prepare("UPDATE memories SET data=?, revision=? WHERE scope='chat' AND slot=? AND revision=?")
      .run(JSON.stringify(next), turn.seq, slot, oldRow.revision).changes === 1;
  }
  if (data.boundary === 'mute') {
    const list = Array.isArray(data.targets) ? data.targets : [{ slot, expectedRevision: data.expectedRevision }];
    let changed = false;
    for (const item of list) {
      const oldRow = db.prepare("SELECT * FROM memories WHERE scope='chat' AND slot=? AND revision=?")
        .get(item.slot, item.expectedRevision);
      if (!oldRow || oldRow.confirmed > turn.started) continue;
      const next = { ...JSON.parse(oldRow.data), mutedUntil: turn.started + pauseFor };
      if (db.prepare("UPDATE memories SET data=?, revision=? WHERE scope='chat' AND slot=? AND revision=?")
        .run(JSON.stringify(next), turn.seq, item.slot, item.expectedRevision).changes === 1) changed = true;
    }
    return changed;
  }
  if (data.boundary === 'unmute') {
    const list = Array.isArray(data.targets) ? data.targets : [{ slot, expectedRevision: data.expectedRevision }];
    let changed = false;
    for (const item of list) {
      const oldRow = db.prepare("SELECT * FROM memories WHERE scope='chat' AND slot=? AND revision=?")
        .get(item.slot, item.expectedRevision);
      if (!oldRow || oldRow.confirmed > turn.started) continue;
      const next = JSON.parse(oldRow.data);
      if (next.mutedUntil == null) continue;
      delete next.mutedUntil;
      // Never touch noShare when unmuting proactive mentions.
      if (db.prepare("UPDATE memories SET data=?, revision=? WHERE scope='chat' AND slot=? AND revision=?")
        .run(JSON.stringify(next), turn.seq, item.slot, item.expectedRevision).changes === 1) changed = true;
    }
    return changed;
  }
  if (data.remove === true && Number.isSafeInteger(data.expectedRevision)) {
    const deleted = db.prepare('DELETE FROM memories WHERE scope=? AND slot=? AND revision=? RETURNING data')
      .get(turn.scope, slot, data.expectedRevision);
    if (!deleted) return false;
    cleanupDeletedSlot(db, turn.scope, slot, deleted.data, turn.started);
    return true;
  }
  // A refusal is specific to the rejected name. It must not displace another
  // preferred name, or disappear when an unrelated name is confirmed later.
  const boundary = slot.startsWith('name.') ? slot + '.' + hash(data.value.toLowerCase()) : null;
  const key = [turn.scope, boundary && data.negative ? boundary : slot];
  const old = db.prepare('SELECT * FROM memories WHERE scope=? AND slot=?').get(...key);
  if (old && old.revision >= turn.seq) return false;
  if (slot.startsWith('impression.') && data.correction) return correct(db, turn, old, data, consolidation);
  if (slot.startsWith('impression.') && !prepareCommit(data, old, turn.started, consolidation)) return false;
  if (slot === 'resume.topic') {
    if (data.remove) {
      db.prepare('DELETE FROM memories WHERE scope=? AND slot=?').run(...key);
      db.prepare('DELETE FROM turns WHERE scope=? AND target=? AND seq<?').run(...key, turn.seq);
      return true;
    }
    data.expires = turn.started + TOPIC_TTL;
  }
  if (boundary) {
    const other = data.negative ? slot : boundary;
    const opposite = db.prepare('SELECT revision, data FROM memories WHERE scope=? AND slot=?')
      .get(turn.scope, other);
    if (opposite && JSON.parse(opposite.data).value.toLowerCase() === data.value.toLowerCase()) {
      if (opposite.revision >= turn.seq) return false;
      db.prepare('DELETE FROM memories WHERE scope=? AND slot=?').run(turn.scope, other);
      // Removing the current name also removes its revision. Do not let
      // an even older unfinished proposal become current in that gap.
      if (data.negative) {
        db.prepare('DELETE FROM turns WHERE scope=? AND target=? AND seq<?')
          .run(turn.scope, slot, opposite.revision);
      }
    }
  }
  let confirmations = slot.startsWith('impression.') ? 0 : 1;
  // Keep the episode identity across confirmations, but not across rewrites.
  // The ordinary row revision still advances for stale-write protection.
  if (slot.startsWith('episode.')) data.episodeId = turn.seq;
  if (old) {
    const previous = JSON.parse(old.data);
    if (previous.noShare === true) data.noShare = true;
    if (slot.startsWith('episode.') && (data.source === 'assisted' || data.natural)) {
      // A natural confirmation must not replace a different story or drop a link.
      if (previous.value !== data.value) return false;
      if (previous.relatedId) data.relatedId = previous.relatedId;
    }
    if (previous.value === data.value && previous.negative === data.negative &&
        previous.relatedId === data.relatedId) {
      confirmations += old.confirmations;
      if (previous.origin && !data.origin) data.origin = previous.origin;
      if (previous.episodeId) data.episodeId = previous.episodeId;
    }
  }
  db.prepare('INSERT OR REPLACE INTO memories VALUES (?, ?, ?, ?, ?, ?)')
    .run(...key, JSON.stringify(data), turn.seq, turn.started, confirmations);
  // A confirmed version of the same joke supersedes the temporary one.
  // Otherwise deleting the confirmed episode could expose its draft again.
  if (turn.scope === 'chat' && slot.startsWith('episode.')) {
    db.prepare(`DELETE FROM memories WHERE scope='chat' AND slot GLOB 'impression.daily-*'
      AND json_extract(data,'$.kind')='shared' AND json_extract(data,'$.detail')=?
      AND instr(?, json_extract(data,'$.cue') || json_extract(data,'$.action') || json_extract(data,'$.detail'))>0`)
      .run(slot.slice(8), data.value);
  }
  return true;
}

function inspect(config, cwd) {
  const scope = cwd === undefined ? 'chat' : projectScope(cwd);
  return transaction(config, db => db.prepare(
    'SELECT * FROM memories WHERE scope=? ORDER BY revision DESC'
  ).all(scope).map(({ data, ...row }) => ({ ...row, ...JSON.parse(data) })));
}

// Deleting a slot also revokes unfinished writes to it, including unresolved proposals.
// The checked revision prevents a stale management view from deleting a replacement.
function forget(config, { slot, revision }, cwd) {
  const scope = cwd === undefined ? 'chat' : projectScope(cwd);
  return transaction(config, (db, now) => {
    const deleted = db.prepare('DELETE FROM memories WHERE scope=? AND slot=? AND revision=? RETURNING data')
      .get(scope, slot, revision);
    if (!deleted) return false;
    cleanupDeletedSlot(db, scope, slot, deleted.data, now);
    return true;
  });
}

module.exports = { hash, TTL, TOPIC_TTL, projectScope, databasePath, transaction, commit, inspect, forget,
  noteChat, clearActivity };
