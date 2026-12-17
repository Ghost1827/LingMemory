'use strict';

// Dry-run & operator-approved legacy migration toolkit.
// Neither an installed plugin nor the live memories table reads review_notes.
// Always requires explicit per-row review decisions and creates a verified
// SQLite backup before touching a target identity database.
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { databasePath, transaction, commit, inspect } = require('../src/store.cjs');
const { safeValue, personalValue, nickname, validEpisode } = require('../src/policy.cjs');
const pragmatics = require('../src/pragmatics.cjs');

function stageNotes(source, review) {
  const stats = { total: 0, added: 0, identical: 0, conflicts: 0 };
  review.exec('BEGIN IMMEDIATE');
  try {
    review.exec(`
      CREATE TABLE IF NOT EXISTS review_notes (
        scope TEXT NOT NULL, k TEXT NOT NULL, note TEXT NOT NULL, t INTEGER NOT NULL,
        PRIMARY KEY(scope,k)
      ) STRICT
    `);
    const find = review.prepare('SELECT note, t FROM review_notes WHERE scope=? AND k=?');
    const add = review.prepare('INSERT INTO review_notes(scope,k,note,t) VALUES (?,?,?,?)');
    const scan = source.prepare('SELECT scope,k,note,t FROM notes ORDER BY scope,k');
    for (const { scope, k, note, t } of scan.iterate()) {
      if (typeof scope !== 'string' || !/^(?:chat|projects\/[a-f0-9]{32})$/.test(scope) ||
          typeof k !== 'string' || !k.trim() || typeof note !== 'string' || !note.trim() ||
          !Number.isSafeInteger(t) || t < 0) throw new Error('旧记录格式无效，整批撤销');
      stats.total++;
      const prior = find.get(scope, k);
      if (prior) {
        if (prior.note === note && prior.t === t) stats.identical++;
        else stats.conflicts++;
        continue;
      }
      add.run(scope, k, note, t);
      const check = find.get(scope, k);
      if (check?.note !== note || check.t !== t) throw new Error('内容校验失败，整批撤销');
      stats.added++;
    }
    review.exec('COMMIT');
    return stats;
  } catch (error) {
    if (review.isTransaction) review.exec('ROLLBACK');
    throw error;
  }
}

// Suggest a safe LingMemory mapping for operator review. Never writes automatically.
function classifyLegacyNote({ scope, k, note }) {
  const prag = pragmatics.assess(note);
  if (prag.hardBlock || !safeValue(prag.text)) {
    return { status: 'blocked', reason: '含敏感或受限内容，禁止迁移' };
  }
  const cleanText = prag.text.replace(/[。!~]+$/, '');
  if (scope.startsWith('projects/')) {
    const m = cleanText.match(/^([\p{L}\p{N}]{2,18}?)(?:统一|默认|约定)?(?:用|使用|采用|设为|为|是)(.{1,28})$/u);
    if (m && safeValue(m[1]) && safeValue(m[2])) {
      const subject = m[1].replace(/的?(?:配色|颜色)$/, '') || m[1];
      return {
        status: 'suggested',
        targetScope: scope,
        slot: 'rule.' + subject,
        data: { value: m[2], source: 'migrated' }
      };
    }
    return { status: 'manual_review', targetScope: scope, reason: '需人工指定项目约定键名与值' };
  }
  if (scope === 'chat') {
    const userCall = cleanText.match(/^(?:闲聊时|聊天时)?(?:称呼用户为|叫用户|称呼我为|叫我)([\p{L}\p{N}·-]{1,12})$/u);
    if (userCall && nickname('name.user', userCall[1], 'migrated')) {
      return {
        status: 'suggested',
        targetScope: 'chat',
        slot: 'name.user',
        data: { value: userCall[1], negative: false, source: 'migrated' }
      };
    }
    const asstCall = cleanText.match(/^(?:闲聊时|聊天时)?(?:称呼助手为|叫助手|叫你)([\p{L}\p{N}·-]{1,12})$/u);
    if (asstCall && nickname('name.assistant', asstCall[1], 'migrated')) {
      return {
        status: 'suggested',
        targetScope: 'chat',
        slot: 'name.assistant',
        data: { value: asstCall[1], negative: false, source: 'migrated' }
      };
    }
    const style = cleanText.match(/^(?:闲聊|聊天|说话)(?:时)?(?:偏好|喜欢|语气)?(简短|简洁|自然|温柔|正式|直接|轻松|调侃|接梗)$/);
    if (style) {
      return {
        status: 'suggested',
        targetScope: 'chat',
        slot: 'style.' + style[1],
        data: { value: style[1], negative: false, source: 'migrated' }
      };
    }
    return { status: 'manual_review', targetScope: 'chat', reason: '需人工确认目标类型与字段' };
  }
  return { status: 'blocked', reason: '无效范围' };
}

function validateApproved({ targetScope, slot, data }) {
  if (typeof targetScope !== 'string' || !/^(?:chat|projects\/[a-f0-9]{32})$/.test(targetScope) ||
      typeof slot !== 'string' || !data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('审阅目标格式无效，整批撤销');
  }
  if (slot.startsWith('impression.') || slot === 'resume.topic') {
    throw new Error('不允许迁移临时记忆类型，整批撤销');
  }
  if (slot.startsWith('rule.')) {
    const subject = slot.slice('rule.'.length);
    if (!targetScope.startsWith('projects/') || !/^[\p{L}\p{N}]{2,18}$/u.test(subject) ||
        !safeValue(data.value) || data.value.length > 28) {
      throw new Error('项目约定校验失败，整批撤销');
    }
    return { slot, value: data.value, source: 'migrated' };
  }
  if (targetScope !== 'chat') throw new Error('个人记忆范围不匹配，整批撤销');
  if (slot === 'name.user' || slot === 'name.assistant') {
    const checked = nickname(slot, data.value, 'migrated', Boolean(data.negative));
    if (!checked) throw new Error('称呼校验失败，整批撤销');
    if (data.origin) {
      if (!personalValue(data.origin) || data.origin.length > 28) throw new Error('称呼来历校验失败，整批撤销');
      checked.origin = data.origin;
    }
    return checked;
  }
  if (slot.startsWith('style.')) {
    const val = slot.slice('style.'.length);
    if (val !== data.value || !/^(简短|简洁|自然|温柔|正式|直接|轻松|调侃|接梗)$/.test(val)) {
      throw new Error('表达风格校验失败，整批撤销');
    }
    return { slot, value: val, negative: Boolean(data.negative), source: 'migrated' };
  }
  if (slot.startsWith('phrase.')) {
    const scene = slot.slice('phrase.'.length);
    if (!/^[\p{L}\p{N}]{2,18}$/u.test(scene) || !personalValue(data.value) || data.value.length > 24) {
      throw new Error('暗号校验失败，整批撤销');
    }
    return { slot, value: data.value, source: 'migrated' };
  }
  if (slot.startsWith('episode.')) {
    const title = slot.slice('episode.'.length);
    if (!validEpisode(title, data.value)) throw new Error('共同回忆校验失败，整批撤销');
    return { slot, value: data.value, source: 'migrated' };
  }
  throw new Error('不支持的迁移类型，整批撤销');
}

function backupSqlite(sourceFile, backupDir) {
  if (!fs.existsSync(sourceFile)) return null;
  if (!backupDir || !path.isAbsolute(backupDir)) throw new Error('迁移已有库前必须指定绝对备份目录');
  fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
  const backupPath = path.join(backupDir, 'backup-' + Date.now() + '-' + process.pid + '.sqlite');
  const src = new DatabaseSync(sourceFile, { readOnly: true });
  try {
    src.exec('PRAGMA busy_timeout=100');
    const escaped = backupPath.replaceAll("'", "''");
    src.exec(`VACUUM INTO '${escaped}'`);
  } finally {
    src.close();
  }
  const verify = new DatabaseSync(backupPath, { readOnly: true });
  try {
    if (verify.prepare('PRAGMA integrity_check').get().integrity_check !== 'ok') {
      throw new Error('迁移前备份校验失败');
    }
  } finally {
    verify.close();
  }
  return backupPath;
}

// Apply explicitly reviewed decisions from review.sqlite into a target identity DB.
// Creates a verified backup first, runs atomically, and records applied keys in
// review.sqlite for idempotent reruns. Never modifies or deletes the legacy source.
function applyReviewedMigrations(review, targetConfig, decisions, { backupDir } = {}) {
  if (!Array.isArray(decisions)) throw new Error('需要审阅决策列表');
  review.exec(`
    CREATE TABLE IF NOT EXISTS review_migrations (
      scope TEXT NOT NULL, k TEXT NOT NULL, identity TEXT NOT NULL,
      targetScope TEXT NOT NULL, slot TEXT NOT NULL, value TEXT NOT NULL, status TEXT NOT NULL,
      PRIMARY KEY(scope, k, identity)
    ) STRICT
  `);
  const findStaged = review.prepare('SELECT scope, k, note, t FROM review_notes WHERE scope=? AND k=?');
  const findApplied = review.prepare('SELECT targetScope, slot, value, status FROM review_migrations WHERE scope=? AND k=? AND identity=?');
  const markApplied = review.prepare('INSERT OR REPLACE INTO review_migrations VALUES (?,?,?,?,?,?,?)');

  const stats = { backupPath: null, applied: 0, skipped: 0, rejected: 0, alreadyMigrated: 0, conflicts: 0 };
  const approvedWork = [];

  for (const item of decisions) {
    if (!item || typeof item.scope !== 'string' || typeof item.k !== 'string') {
      throw new Error('审阅条目缺少主键，整批撤销');
    }
    const staged = findStaged.get(item.scope, item.k);
    if (!staged) throw new Error('审阅条目不在待审库中，整批撤销');
    if (item.action === 'skip') { stats.skipped++; continue; }
    if (item.action === 'reject') {
      markApplied.run(item.scope, item.k, targetConfig.identity, item.scope, '', '', 'rejected');
      stats.rejected++;
      continue;
    }
    if (item.action !== 'approve') throw new Error('未知审阅动作，整批撤销');
    const candidate = validateApproved(item);
    const prior = findApplied.get(item.scope, item.k, targetConfig.identity);
    if (prior && prior.status === 'applied') {
      if (prior.targetScope === item.targetScope && prior.slot === candidate.slot && prior.value === candidate.value) {
        stats.alreadyMigrated++;
      } else {
        stats.conflicts++;
      }
      continue;
    }
    approvedWork.push({ source: item, targetScope: item.targetScope, candidate });
  }

  if (!approvedWork.length) return stats;

  const targetFile = databasePath(targetConfig);
  stats.backupPath = backupSqlite(targetFile, backupDir);

  transaction(targetConfig, (db, now) => {
    for (const work of approvedWork) {
      const existing = db.prepare('SELECT data FROM memories WHERE scope=? AND slot=?')
        .get(work.targetScope, work.candidate.slot);
      if (existing) {
        const current = JSON.parse(existing.data);
        if (current.value === work.candidate.value && Boolean(current.negative) === Boolean(work.candidate.negative)) {
          stats.alreadyMigrated++;
          markApplied.run(work.source.scope, work.source.k, targetConfig.identity,
            work.targetScope, work.candidate.slot, work.candidate.value, 'applied');
          continue;
        }
        stats.conflicts++;
        continue;
      }
      const next = db.prepare("UPDATE sqlite_sequence SET seq=seq+1 WHERE name='receipts' RETURNING seq").get();
      if (!next) db.prepare("INSERT INTO sqlite_sequence(name,seq) VALUES ('receipts',1)").run();
      const seq = next?.seq ?? 1;
      const ok = commit(db, {
        seq, started: now, scope: work.targetScope, candidate: JSON.stringify(work.candidate)
      });
      if (!ok) throw new Error('迁移写入失败，整批撤销');
      stats.applied++;
      markApplied.run(work.source.scope, work.source.k, targetConfig.identity,
        work.targetScope, work.candidate.slot, work.candidate.value, 'applied');
    }
  });

  return stats;
}

// Restore target identity DB from a verified backup, or remove a newly created target DB
// when backupPath is null. Never deletes the backup file or the legacy source DB.
function rollbackMigration(targetConfig, backupPath) {
  const targetFile = databasePath(targetConfig);
  if (backupPath == null) {
    if (fs.existsSync(targetFile)) fs.unlinkSync(targetFile);
    return { restored: 'removed-new-target' };
  }
  if (!path.isAbsolute(backupPath) || !fs.existsSync(backupPath)) {
    throw new Error('回滚备份文件不存在');
  }
  const verify = new DatabaseSync(backupPath, { readOnly: true });
  try {
    if (verify.prepare('PRAGMA integrity_check').get().integrity_check !== 'ok') {
      throw new Error('备份文件校验失败，未执行回滚');
    }
  } finally {
    verify.close();
  }
  fs.mkdirSync(path.dirname(targetFile), { recursive: true, mode: 0o700 });
  fs.copyFileSync(backupPath, targetFile);
  return { restored: 'from-backup', backupPath };
}

function demo() {
  const directory = fs.mkdtempDisposableSync(path.join(os.tmpdir(), 'ling-rehearsal-'));
  const sourcePath = path.join(directory.path, 'fiction.sqlite');
  let db, review;
  try {
    db = new DatabaseSync(sourcePath);
    db.exec('CREATE TABLE notes(scope TEXT,k TEXT,note TEXT,t INTEGER,PRIMARY KEY(scope,k)); CREATE TABLE pending(q TEXT);');
    db.exec("INSERT INTO pending VALUES ('这一行不应迁移')");
    const add = db.prepare('INSERT INTO notes VALUES(?,?,?,?)');
    add.run('chat', 'habit-0', '闲聊时称呼用户为星帆。', 101);
    add.run('projects/' + 'a'.repeat(32), 'color', '导航栏用蓝色。', 102);
    add.run('projects/' + 'b'.repeat(32), 'color', '导航栏用白色。', 103);
    db.close();
    db = new DatabaseSync(sourcePath, { readOnly: true });
    review = new DatabaseSync(path.join(directory.path, 'review.sqlite'));
    const first = stageNotes(db, review);
    assert.equal(first.added, 3);
    assert.deepEqual(review.prepare('SELECT * FROM review_notes ORDER BY scope,k').all(),
      db.prepare('SELECT * FROM notes ORDER BY scope,k').all());
    assert.deepEqual(review.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => row.name),
      ['review_notes']);
    const repeat = stageNotes(db, review);
    assert.deepEqual(repeat, { total: 3, added: 0, identical: 3, conflicts: 0 });
    review.exec("UPDATE review_notes SET note='新版纠正', t=104 WHERE scope='chat'");
    const corrected = stageNotes(db, review);
    assert.equal(corrected.conflicts, 1);
    assert.equal(review.prepare("SELECT note FROM review_notes WHERE scope='chat'").get().note, '新版纠正');
    return { first, repeat, corrected };
  } finally {
    if (db?.isOpen) db.close();
    if (review?.isOpen) review.close();
    directory.remove();
  }
}

if (require.main === module) console.log(demo());
module.exports = {
  stageNotes,
  classifyLegacyNote,
  applyReviewedMigrations,
  rollbackMigration,
  demo
};
