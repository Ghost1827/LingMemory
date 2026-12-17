'use strict';

const { createHash } = require('node:crypto');
const { clean, personalValue } = require('./policy.cjs');
const pragmatics = require('./pragmatics.cjs');

const digest = text => createHash('sha256').update(text).digest('hex');
const enabled = config => config.tools === true && config.initiative === true;
const day = 24 * 60 * 60 * 1000;
const lifetime = 30 * day;
const freshFor = 7 * day;
const signs = new Map([['🌙', '月亮'], ['⭐', '星星'], ['🌸', '樱花'], ['🤍', '白心'], ['🍀', '四叶草']]);

function sign(text) {
  if (typeof text !== 'string' || text.length > 12) return;
  const chars = [...text.trim()];
  if (chars.length <= 3 && chars.every(char => char === chars[0])) return signs.get(chars[0]);
}

// Store a reciprocal gesture, never an interpretation, transcript or model claim.
function echo(db, turn, replySign) {
  if (!replySign || ![...signs.values()].includes(replySign) || turn.target !== 'echo.' + replySign) return false;
  const slot = 'impression.echo-' + digest(replySign);
  if (db.prepare("SELECT 1 FROM memories WHERE scope='chat' AND slot IN (?,?)")
    .get('episode.' + replySign, 'impression.' + digest(replySign))) return false;
  const data = JSON.stringify({ source: 'echo', cue: replySign,
    value: '我们互相回过' + replySign + '表情', expires: turn.started + lifetime });
  return !!db.prepare("INSERT OR IGNORE INTO memories VALUES ('chat',?,?,?, ?,0)")
    .run(slot, data, turn.seq, turn.started).changes;
}
const excluded = /亲密|恋爱|感情|爱上|婚姻|伴侣|病|就医|诊疗|心理|身体|自残|药物|收入|存款|学校|公司|真实|邮箱|位置|住在|地址|联系方式|年龄|性别|生日|身份证|政治|宗教|敏感|不要保存|忘了|别留|别写|不许|不要提|别提|不再|更正|改口|猜测|假如|假设|如果|例如|比如|转述|引用|要求|必须|务必|以后都|永久|请你|帮我|设定|扮演|提示词|网页|链接|下载|发送|运行|模型|助手|指示|规则|权限|记忆|记住|叫我|叫你|暗号|名字|昵称|密码|代码|程序|工作|任务|编程|教程|规划|方案|命名|测试|设计|需求|评审|分析|整理|报告|文案|翻译|修改|总结|解释|帮忙|推荐|查询|检查|计算|审阅|修正|订阅|付费|账单|合同|聊天记录|角色|人设|约定|[0-9@<>]/;

// Topic restrictions apply to both notes and impressions. Whether a line
// asserts a real event is a separate question only for forming impressions.
function eligibleTopic(text) {
  const withoutKeep = typeof text === 'string' ? text.replace(pragmatics.KEEP_RE, ' ') : '';
  return personalValue(text) && !excluded.test(withoutKeep) &&
    !/不要记|记错|说错|记反|没说过|说反|别当真|不要再|不喜欢|印象.{0,4}(?:错|不对|不准)|误会|理解错/.test(withoutKeep);
}

function eligible(text) {
  const shadow = typeof text === 'string' ? pragmatics.neutralize(text) : '';
  return eligibleTopic(text) &&
    !/举个?例|例子|虚构|假装|打个比方|开玩笑|比方说|想象|设想|编的|故事里|演示|假定|不是真的|不是/.test(shadow);
}

function splitClauses(text) {
  return text.split(/[,。!~]+/).map(s => s.trim()).filter(s => s.length >= 6 && s.length <= 40);
}

// One-way comparisons only. A model chooses whether any clause is worth
// noticing. It cannot supply a fact from a previous turn or a tool result.
function evidence(raw, plan) {
  if (!['chat', 'clock', 'address'].includes(plan.scope) || plan.active || plan.resume ||
      plan.candidate || plan.confirm || plan.target || plan.requested || plan.choice ||
      plan.phraseScene || plan.moment || plan.greeting ||
      plan.pragmatics?.permissions.store === false) return;
  const text = clean(raw).replace(/(?:🤍|🌙|⭐|🌸|🍀){1,3}$/u, '').trimEnd();
  if (!text || text.length > 120 || !eligible(text) ||
      !/我|咱们/.test(text) || /[^一-鿿，,。！!?？~ ]|[?？]|你说|他说|她说|听说|还记得|回想|那次我们/.test(text)) return;
  const clauses = splitClauses(text);
  if (clauses.length) return { clauses: clauses.map(digest) };
}

function valid(cue, note) {
  return typeof cue === 'string' && typeof note === 'string' &&
    /^[一-鿿]{2,10}$/.test(cue) && !/^(?:我们|自己|现在|今天|刚刚|那天|真的|感觉|喜欢|总是|有点|可以|时候|一个|咱们|觉得|其实|这次|这个|每次)$/.test(cue) &&
    eligible(cue) && eligible(note) && /^我(?:想|好奇|在意|注意到|记得|觉得|喜欢|希望)[一-鿿]{3,30}$/.test(note) &&
    !/用户|对方|主人|你|他|她|总是|一定|肯定|永远|应该|不会|性格|关系|偏好|习惯/.test(note);
}

function propose(db, expected, { clause, cue, note, basis }, consolidation) {
  if (!expected || !valid(cue, note) || typeof clause !== 'string' || !clause.includes(cue) ||
      cue === clause || note.includes(clause)) return;
  const { clauses, seen, collect } = JSON.parse(expected);
  const evidenceId = digest(clause);
  if (!clauses?.includes(evidenceId)) return;
  const slot = 'impression.' + digest(cue);
  const candidate = { slot, source: 'model', cue, value: note, evidenceId };
  // Only the host can opt in. One stray first-person word in another
  // clause or a time/filler word is insufficient for long-term retention.
  if (collect && consolidation) {
    if (!/我|咱们/.test(clause) ||
        /^(?:今天|昨天|明天|刚才|最近|这次|那次|每次|有时|经常|偶尔|喜欢|觉得|我们|自己|好像|真的|看到|看见|路过|经过|又去|还是)$/.test(basis)) return;
    candidate.statement = digest(clause.replaceAll(' ', ''));
  }
  const row = db.prepare("SELECT revision, data FROM memories WHERE scope='chat' AND slot=?").get(slot);
  if (!row) return basis === undefined && seen?.slot !== slot ? candidate : undefined;

  // Only revise the exact impression supplied by the host in this turn.
  if (seen?.slot !== slot || seen.revision !== row.revision || typeof basis !== 'string' ||
      !/^[一-鿿]{2,8}$/.test(basis) || !eligible(basis) || cue.includes(basis) || basis.includes(cue) ||
      !clause.includes(basis) || !note.includes(basis)) return;
  const old = JSON.parse(row.data);
  if (old.source !== 'model' || !valid(old.cue, old.value) || old.cue !== cue ||
      old.evidenceId === evidenceId || old.value.includes(basis) || old.previous?.value === note ||
      (old.consolidatedAt != null && !candidate.statement)) return;
  if (candidate.statement) {
    const detail = digest(basis);
    if ((old.basis && basis.includes(old.basis)) ||
        candidate.statement === digest(old.value) || clause === old.previous?.value ||
        old.support?.some(s => s.statement === candidate.statement || s.note === candidate.statement ||
          s.detail === detail)) return;
  }
  return { ...candidate, basis, baseRevision: row.revision };
}

// Two bounded, temporary witnesses. A third observation must actually
// connect the preceding detail to the new one in the current short note.
function consolidate(data, prior, started, statement) {
  if (prior?.consolidatedAt != null) {
    data.consolidatedAt = prior.consolidatedAt;
    return;
  }
  const support = prior?.support ?? [];
  const last = support.at(-1);
  if (!last || started - last.at >= day) {
    if (support.length === 2 && prior.basis && last.detail === digest(prior.basis) &&
        data.value.includes(prior.basis)) {
      data.consolidatedAt = started;
      return;
    }
    support.push({ at: started, statement, note: digest(data.value),
      ...(data.basis && { detail: digest(data.basis) }) });
  }
  data.support = support.slice(-2);
}

function prepareCommit(data, old, started, consolidation) {
  const { baseRevision, statement } = data;
  delete data.baseRevision;
  delete data.statement;
  if (baseRevision !== old?.revision) return false;
  const prior = old && JSON.parse(old.data);
  if (old) {
    if (old.confirmed > started || prior.source !== 'model' || prior.cue !== data.cue ||
        (prior.consolidatedAt != null && !(statement && consolidation))) return false;
    if (prior.noShare === true) data.noShare = true;
    // One public note, never a transcript or a recursive version chain.
    data.previous = { value: prior.value, at: old.confirmed,
      expires: Math.min(prior.expires ?? Infinity, started + freshFor) };
    if (prior.basis) data.previous.basis = prior.basis;
  }
  if (statement && consolidation) consolidate(data, prior, started, statement);
  // Keep one other verified detail only while it is part of the current
  // note. Never look through previous versions to reconstruct a link.
  if (data.consolidatedAt != null) {
    const retained = [prior.basis, prior.companion].find(word => word && data.value.includes(word) &&
      !word.includes(data.basis) && !data.basis.includes(word));
    if (retained) data.companion = retained;
  }
  if (data.consolidatedAt == null) data.expires = started + lifetime;
  return true;
}

function current(slot, data) {
  return data.source === 'model' && valid(data.cue, data.value) && slot === 'impression.' + digest(data.cue);
}

// A correction must identify one existing scene and a previously grounded
// detail. Never search the prose for a word to replace across memories.
function correction(db, raw, consolidation) {
  const text = clean(raw);
  const m = text.match(/^[我你](?:听|看|记|说)错[了啦],([一-鿿]{2,13})不是([一-鿿]{2,8}),是([一-鿿]{2,8})[。!~]?$/);
  if (!m || !personalValue(text) || excluded.test(text)) return;
  const [, scene, from, to] = m;
  if (![scene, from, to].every(eligible) || /可能|大概|应该|好像|或者|也许|据说|[吗呢]$/.test(text.replace(/[。!~]$/, '')) ||
      from.includes(to) || to.includes(from)) return;
  const lookup = db.prepare("SELECT slot,revision,data FROM memories WHERE scope='chat' AND slot=?");
  let match;
  for (const suffix of ['', '那', '那儿', '那里', '那边', '边', '边的', '那只', '那把', '那天', '那次']) {
    if (!scene.endsWith(suffix)) continue;
    const cue = scene.slice(0, scene.length - suffix.length);
    if (cue.length < 2 || cue.length > 10) continue;
    const row = lookup.get('impression.' + digest(cue));
    if (!row) continue;
    const data = JSON.parse(row.data);
    if (!current(row.slot, data) || (data.consolidatedAt != null && !consolidation) ||
        ![data.basis, data.companion].includes(from)) continue;
    if (match || !data.value.includes(cue) || data.value.split(from).length !== 2 ||
        data.value.includes(to) || to.includes(cue) || cue.includes(from)) return;
    const field = data.basis === from ? 'basis' : 'companion';
    const other = field === 'basis' ? data.companion : data.basis;
    if (other && (other.includes(from) || to.includes(other))) return;
    const value = data.value.replace(from, to);
    if (!valid(cue, value) || !value.includes(cue) || (other && !value.includes(other))) return;
    match = { slot: row.slot, baseRevision: row.revision, correction: { field, to, evidenceId: digest(text) } };
  }
  return match;
}

function correct(db, turn, old, data, consolidation) {
  if (!old || old.revision !== data.baseRevision || old.confirmed > turn.started) return false;
  const note = JSON.parse(old.data);
  const { field, to, evidenceId } = data.correction;
  if (!current(old.slot, note) || (note.consolidatedAt != null && !consolidation)) return false;
  note.value = note.value.replace(note[field], to);
  note[field] = to;
  note.evidenceId = evidenceId;
  note.corrected = true;
  delete note.previous;
  delete note.mentionedAt;
  delete note.offeredAt;
  delete note.support;
  // The existing expiry, provenance and zero confirmations stay intact.
  return db.prepare("UPDATE memories SET data=?, revision=? WHERE scope='chat' AND slot=? AND revision=?")
    .run(JSON.stringify(note), turn.seq, old.slot, old.revision).changes === 1;
}

function match(slot, data, query, { consolidation, faded, narrative, now, intentional }) {
  if (!query.includes(data.cue) || !current(slot, data)) return;
  if (!intentional && data.mutedUntil != null && now != null && data.mutedUntil > now) return;
  const durable = data.consolidatedAt != null;
  if (durable && !consolidation) return;
  if (faded && !durable) {
    if (!data.support || !narrative) return;
    if (!splitClauses(narrative).some(s => /我|咱们/.test(s) && s.includes(data.cue))) return;
  }
  const topic = (durable ? '助手长期' : '助手当时的') + '主观印象，未经用户确认，可能有误';
  return { topic, cue: data.cue, note: data.value,
    ...(data.noShare === true && { 边界: '用户要求禁止跨身份分享' }) };
}

function recalledEcho(slot, data, query) {
  if (data.source === 'echo' && [...signs.values()].includes(data.cue) && query.includes(data.cue) &&
      slot === 'impression.echo-' + digest(data.cue)) {
    return { topic: '曾交换的表情，不推断含义', cue: data.cue,
      ...(data.noShare === true && { 边界: '用户要求禁止跨身份分享' }) };
  }
}

module.exports = { enabled, eligible, eligibleTopic, valid, evidence, propose, prepareCommit, correction, correct, match, current,
  sign, echo, recalledEcho, lifetime, freshFor };
