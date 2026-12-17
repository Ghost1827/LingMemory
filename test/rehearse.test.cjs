'use strict';

const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const { stageNotes, classifyLegacyNote, applyReviewedMigrations, rollbackMigration, demo } = require('../scripts/rehearse.cjs');
const { inspect, handle } = require('../src/index.cjs');

test('旧版合成库仅复制 notes，保留项目和内容，重复执行跳过，冲突保留新值', () => {
  const { first, repeat, corrected } = demo();
  assert.equal(first.total, 3);
  assert.equal(repeat.identical, 3);
  assert.equal(corrected.added, 0);
});

test('演练遇到坏记录时回滚整批，保留上次结果，不在报错中暴露正文', t => {
  const source = new DatabaseSync(':memory:');
  const review = new DatabaseSync(':memory:');
  t.after(() => { source.close(); review.close(); });
  source.exec("CREATE TABLE notes(scope,k,note,t); INSERT INTO notes VALUES('chat','a','原有约定',101)");
  stageNotes(source, review);
  source.exec("INSERT INTO notes VALUES('chat','b','新增约定',102),('unknown','c','不应输出的文字',103)");
  assert.throws(() => stageNotes(source, review), { message: '旧记录格式无效，整批撤销' });
  assert.deepEqual(review.prepare('SELECT k FROM review_notes').all().map(row => row.k), ['a']);
});

test('旧记录逐条审阅分类、备份迁移、幂等重跑、冲突保护与回滚恢复', t => {
  const tmp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), 'ling-migrate-'));
  let srcRo, review;
  t.after(() => {
    if (srcRo?.isOpen) srcRo.close();
    if (review?.isOpen) review.close();
    tmp.remove();
  });
  const sourcePath = path.join(tmp.path, 'legacy.sqlite');
  const reviewPath = path.join(tmp.path, 'review.sqlite');
  const targetDir = path.join(tmp.path, 'target');
  const backupDir = path.join(tmp.path, 'backups');
  const projA = 'projects/' + 'a'.repeat(32);

  const src = new DatabaseSync(sourcePath);
  src.exec('CREATE TABLE notes(scope TEXT,k TEXT,note TEXT,t INTEGER,PRIMARY KEY(scope,k))');
  const ins = src.prepare('INSERT INTO notes VALUES(?,?,?,?)');
  ins.run('chat', 'n1', '闲聊时称呼用户为星帆。', 101);
  ins.run('chat', 'n2', '以前聊过一件很难分类的旧事', 102);
  ins.run('chat', 'n3', '我的密钥是 sk-fake123456789', 103);
  ins.run(projA, 'r1', '导航栏用靛蓝色。', 104);
  src.close();

  srcRo = new DatabaseSync(sourcePath, { readOnly: true });
  review = new DatabaseSync(reviewPath);
  stageNotes(srcRo, review);

  // 1. 分类建议校验
  const rows = review.prepare('SELECT * FROM review_notes ORDER BY scope,k').all();
  const byKey = Object.fromEntries(rows.map(r => [r.k, classifyLegacyNote(r)]));
  assert.equal(byKey.n1.status, 'suggested');
  assert.equal(byKey.n1.slot, 'name.user');
  assert.equal(byKey.n1.data.value, '星帆');
  assert.equal(byKey.n2.status, 'manual_review');
  assert.equal(byKey.n3.status, 'blocked');
  assert.equal(byKey.r1.status, 'suggested');
  assert.equal(byKey.r1.slot, 'rule.导航栏');

  // 2. 先在目标库放一条已有记录（用于测试备份与回滚 + 冲突保护）
  const targetConfig = { directory: targetDir, identity: 'migrated' };
  const fakeCwd = path.join(tmp.path, 'proj');
  fs.mkdirSync(fakeCwd);
  handle(targetConfig, { session: 's0', turn: '1', cwd: fakeCwd, type: 'submit', text: '以后叫你月白' });
  handle(targetConfig, { session: 's0', turn: '1', cwd: fakeCwd, type: 'finish', answered: true });
  assert.equal(inspect(targetConfig).length, 1);

  // 3. 审阅后执行迁移（含 approve / skip / reject）
  const decisions = [
    { scope: 'chat', k: 'n1', action: 'approve', ...byKey.n1 },
    { scope: 'chat', k: 'n2', action: 'skip' },
    { scope: 'chat', k: 'n3', action: 'reject' },
    { scope: projA, k: 'r1', action: 'approve', ...byKey.r1 }
  ];
  const run1 = applyReviewedMigrations(review, targetConfig, decisions, { backupDir });
  assert.ok(run1.backupPath && fs.existsSync(run1.backupPath));
  assert.equal(run1.applied, 2);
  assert.equal(run1.skipped, 1);
  assert.equal(run1.rejected, 1);
  assert.equal(run1.conflicts, 0);

  // 验证新库已可正常召回迁移后的称呼，原月白完好保留
  const recalled = handle(targetConfig, { session: 's1', turn: '2', cwd: fakeCwd, type: 'submit', text: '平时怎么叫我呀？' });
  assert.match(recalled.context, /星帆/);
  assert.equal(inspect(targetConfig).length, 2);

  // 4. 重复执行完全幂等
  const run2 = applyReviewedMigrations(review, targetConfig, decisions, { backupDir });
  assert.equal(run2.applied, 0);
  assert.equal(run2.alreadyMigrated, 2);
  assert.equal(run2.conflicts, 0);

  // 5. 尝试迁移非法临时类型或含敏感内容 -> 抛错拒绝
  assert.throws(() => applyReviewedMigrations(review, targetConfig, [
    { scope: 'chat', k: 'n2', action: 'approve', targetScope: 'chat', slot: 'impression.fake', data: { value: '不行' } }
  ], { backupDir }), { message: /不允许迁移临时记忆类型/ });

  // 6. 回滚恢复到迁移前备份状态，不删除备份和旧源库
  const rb = rollbackMigration(targetConfig, run1.backupPath);
  assert.equal(rb.restored, 'from-backup');
  assert.equal(inspect(targetConfig).length, 1);
  assert.equal(inspect(targetConfig)[0].value, '月白');
  assert.ok(fs.existsSync(run1.backupPath));
  assert.ok(fs.existsSync(sourcePath));
});
