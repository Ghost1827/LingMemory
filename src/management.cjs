'use strict';

// Local operator functions. No model tool or hook imports this module.
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const path = require('node:path');
const { databasePath, transaction, inspect, forget, commit, projectScope } = require('./store.cjs');
const { validEpisode } = require('./policy.cjs');
const { freshFor } = require('./impressions.cjs');
const buffer = require('./buffer.cjs');
const secrets = require('./secrets.cjs');
const budget = require('./budget.cjs');
const reviewer = require('./reviewer.cjs');

function existing(config) {
  const file = databasePath(config);
  if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) throw new Error('未找到指定身份的数据库');
  return file;
}

function list(config, { cwd, find = '' } = {}) {
  existing(config);
  const normalize = text => text.normalize('NFKC').toLowerCase();
  const needle = normalize(find);
  return inspect(config, cwd).filter(row =>
    [row.slot, row.value, row.impression, row.origin, row.cue, row.basis, row.previous?.value, row.previous?.basis]
      .some(field => field && normalize(field).includes(needle)));
}

function remove(config, { slot, revision, cwd }) {
  existing(config);
  if (!slot || !Number.isSafeInteger(revision) || revision <= 0) throw new Error('需要位置和版本号');
  return forget(config, { slot, revision }, cwd);
}

// Operator-approved summaries are additions, never simulated chat turns.
function addEpisode(config, { title, value }) {
  if (typeof title !== 'string' || typeof value !== 'string' || !validEpisode(title, value)) {
    throw new Error('需要合规的标题和简短共同回忆');
  }
  existing(config);
  return transaction(config, (db, now) => {
    const slot = 'episode.' + title;
    const prior = db.prepare("SELECT revision, data FROM memories WHERE scope='chat' AND slot=?").get(slot);
    if (prior) {
      if (JSON.parse(prior.data).value !== value) throw new Error('已有同名回忆，未覆盖');
      return { added: false, revision: prior.revision };
    }
    // Reserve an ordering number without creating a host receipt.
    const next = db.prepare("UPDATE sqlite_sequence SET seq=seq+1 WHERE name='receipts' RETURNING seq").get();
    if (!next) db.prepare("INSERT INTO sqlite_sequence(name,seq) VALUES ('receipts',1)").run();
    const seq = next?.seq ?? 1;
    const candidate = JSON.stringify({ slot, value, source: 'manual' });
    if (!commit(db, { seq, started: now, scope: 'chat', candidate })) throw new Error('未能补记');
    return { added: true, revision: seq };
  });
}

// Read only one consistent snapshot. Never copy transcripts, pending writes,
// tool receipts, expiring topics or last-chat timestamps. Preserve the sequence
// high-water mark even if the newest record has since been deleted.
function snapshot(config, destination) {
  if (!path.isAbsolute(destination)) throw new Error('备份位置必须是绝对路径');
  const db = new DatabaseSync(existing(config), { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout=100; BEGIN');
    if (db.prepare('PRAGMA user_version').get().user_version !== 3) throw new Error('请先确认数据库版本');
    const records = db.prepare("SELECT * FROM memories WHERE slot!='resume.topic' AND slot NOT GLOB 'impression.*' ORDER BY scope,slot").all();
    const seq = db.prepare("SELECT seq FROM sqlite_sequence WHERE name='receipts'").get()?.seq ?? 0;
    db.exec('COMMIT');
    fs.mkdirSync(destination, { recursive: true, mode: 0o700 });
    const directory = fs.mkdtempSync(path.join(destination, 'ling-snapshot-'));
    const clone = { directory, identity: config.identity };
    transaction(clone, out => {
      const insert = out.prepare('INSERT INTO memories(scope,slot,data,revision,confirmed,confirmations) VALUES (?,?,?,?,?,?)');
      for (const row of records) {
        insert.run(row.scope, row.slot, row.data, row.revision, row.confirmed, row.confirmations);
      }
      out.prepare("INSERT INTO sqlite_sequence(name,seq) VALUES ('receipts',?)").run(seq);
      const copied = out.prepare('SELECT * FROM memories ORDER BY scope,slot').all();
      if (JSON.stringify(copied) !== JSON.stringify(records) ||
          out.prepare('PRAGMA integrity_check').get().integrity_check !== 'ok') throw new Error('备份校验失败');
    });
    return { directory, identity: config.identity, count: records.length };
  } finally {
    db.close();
  }
}

function labelFor(row) {
  if (row.slot.startsWith('episode.')) return row.slot.slice('episode.'.length);
  if (row.slot.startsWith('phrase.')) return row.slot.slice('phrase.'.length);
  if (row.slot.startsWith('rule.')) return row.slot.slice('rule.'.length);
  if (row.slot.startsWith('style.')) return row.slot.slice('style.'.length);
  if (row.slot.startsWith('name.')) return row.value || row.slot;
  return row.cue || row.slot;
}

// Local read-only health audit: counts by layer, active boundaries, expiring items,
// and consolidation progress. Never exposes raw chat transcripts or secrets.
function summary(config, { cwd } = {}) {
  existing(config);
  const scope = cwd === undefined ? 'chat' : projectScope(cwd);
  return transaction(config, (db, now) => {
    const rows = db.prepare('SELECT * FROM memories WHERE scope=? ORDER BY revision DESC')
      .all(scope).map(({ data, ...row }) => ({ ...row, ...JSON.parse(data) }));
    const counts = {
      names: 0, styles: 0, phrases: 0, episodes: 0,
      impressions: 0, consolidated: 0, daily: 0, scenes: 0, echoes: 0,
      resume: 0, rules: 0
    };
    const boundaries = { noShare: [], muted: [] };
    const lifecycle = { expiringSoon: [], consolidating: [] };
    for (const row of rows) {
      const label = labelFor(row);
      if (row.slot.startsWith('name.')) counts.names++;
      else if (row.slot.startsWith('style.')) counts.styles++;
      else if (row.slot.startsWith('phrase.')) counts.phrases++;
      else if (row.slot.startsWith('episode.')) counts.episodes++;
      else if (row.slot.startsWith('rule.')) counts.rules++;
      else if (row.slot === 'resume.topic') counts.resume++;
      else if (row.slot.startsWith('impression.daily-')) {
        if (row.kind === 'scene') counts.scenes++;
        else counts.daily++;
      } else if (row.slot.startsWith('impression.echo-')) counts.echoes++;
      else if (row.slot.startsWith('impression.')) {
        if (row.consolidatedAt != null) counts.consolidated++;
        else counts.impressions++;
      }
      if (row.noShare === true) boundaries.noShare.push({ slot: row.slot, label });
      if (row.mutedUntil != null && row.mutedUntil > now) {
        boundaries.muted.push({ slot: row.slot, label, mutedUntil: row.mutedUntil });
      }
      if (row.expires != null && row.expires > now && row.expires - now <= freshFor) {
        lifecycle.expiringSoon.push({ slot: row.slot, label, expires: row.expires });
      }
      if (row.source === 'model' && row.consolidatedAt == null && Array.isArray(row.support) && row.support.length) {
        lifecycle.consolidating.push({ slot: row.slot, label, observations: row.support.length, required: 3 });
      }
    }
    return { identity: config.identity, scope, total: rows.length, counts, boundaries, lifecycle };
  });
}

function formatSummary(report) {
  const c = report.counts;
  const lines = [
    `灵忆体检 · 身份=${report.identity} · 范围=${report.scope} · 共 ${report.total} 条`,
    `  长期/确认: 称呼 ${c.names} | 风格 ${c.styles} | 暗号 ${c.phrases} | 共同回忆 ${c.episodes} | 项目约定 ${c.rules} | 待续 ${c.resume}`,
    `  主观/临时: 沉淀印象 ${c.consolidated} | 临时印象 ${c.impressions} | 日常片段 ${c.daily} | 情境 ${c.scenes} | 表情 ${c.echoes}`,
    `  安全边界: 禁止分享 ${report.boundaries.noShare.length} 条${report.boundaries.noShare.length ? ' [' + report.boundaries.noShare.map(x => x.label).join(', ') + ']' : ''}` +
      ` | 静默中 ${report.boundaries.muted.length} 条${report.boundaries.muted.length ? ' [' + report.boundaries.muted.map(x => x.label).join(', ') + ']' : ''}`,
    `  生命周期: 7天内临期 ${report.lifecycle.expiringSoon.length} 条 | 待沉淀进度 ${report.lifecycle.consolidating.length} 条` +
      (report.lifecycle.consolidating.length ? ' [' + report.lifecycle.consolidating.map(x => `${x.label}(${x.observations}/${x.required})`).join(', ') + ']' : '')
  ];
  return lines.join('\n');
}

function inspectBuffer(config) {
  existing(config);
  return transaction(config, (db, now) => buffer.inspectState(db, now, { purged: true }));
}

function pauseBuffer(config) {
  return transaction(config, (db, now) => buffer.setPaused(db, true, now, buffer.optionsOf(config)));
}

function resumeBuffer(config) {
  return transaction(config, (db, now) => buffer.setPaused(db, false, now, buffer.optionsOf(config)));
}

function clearBuffer(config) {
  return transaction(config, (db, now) => buffer.clearAll(db, now, buffer.optionsOf(config), { revoke: false }));
}

function revokeBuffer(config) {
  return transaction(config, (db, now) => buffer.clearAll(db, now, buffer.optionsOf(config), { revoke: true }));
}

function reauthorizeBuffer(config) {
  return transaction(config, (db, now) => buffer.reauthorize(db, now, buffer.optionsOf(config)));
}

function purgeBuffer(config) {
  existing(config);
  return transaction(config, (_db, _now, expired) => expired);
}

function deleteBufferSegment(config, segmentId) {
  existing(config);
  return transaction(config, (db, now) => buffer.deleteSegment(db, Number(segmentId), now));
}

// --- P4: Local secure credentials, shared budget & cloud review disclosure ---

function secretStatus(config, provider = 'deepseek') {
  return secrets.keyStatus(config.directory, provider);
}

function importSecretFile(config, { provider = 'deepseek', file, deleteSource = false, backend } = {}) {
  return secrets.importKeyFromFile(config.directory, provider, file, {
    deleteSource,
    ...(backend ? { backend } : {}),
    now: config.now
  });
}

function removeSecret(config, provider = 'deepseek') {
  return { deleted: secrets.deleteKey(config.directory, provider), provider };
}

function cloudDisclosure(config) {
  return reviewer.buildDisclosure(config);
}

function cloudBudgetStatus(config) {
  return budget.inspectBudget(config.directory, { now: config.now, timeZone: config.timeZone });
}

function authorizeCloudBudget(config, { dailyLimitCny, monthlyLimitCny, maxLightPerDay, maxDeepPerDay } = {}) {
  return budget.configurePolicy(config.directory, {
    authorized: true,
    paused: false,
    ...(dailyLimitCny !== undefined ? { dailyLimitCny } : {}),
    ...(monthlyLimitCny !== undefined ? { monthlyLimitCny } : {}),
    ...(maxLightPerDay !== undefined ? { maxLightPerDay } : {}),
    ...(maxDeepPerDay !== undefined ? { maxDeepPerDay } : {})
  }, { now: config.now });
}

function pauseCloudBudget(config) {
  return budget.configurePolicy(config.directory, { paused: true, pauseReason: 'manual' }, { now: config.now });
}

function resumeCloudBudget(config) {
  return budget.configurePolicy(config.directory, { paused: false, clearRateLimit: true }, { now: config.now });
}

function inspectCloudEvents(config) {
  existing(config);
  return reviewer.inspectReviewedEvents(config);
}

module.exports = {
  list, remove, snapshot, addEpisode, summary, formatSummary,
  inspectBuffer, pauseBuffer, resumeBuffer, clearBuffer, revokeBuffer, reauthorizeBuffer, purgeBuffer, deleteBufferSegment,
  secretStatus, importSecretFile, removeSecret,
  cloudDisclosure, cloudBudgetStatus, authorizeCloudBudget, pauseCloudBudget, resumeCloudBudget, inspectCloudEvents
};
