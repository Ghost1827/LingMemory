'use strict';

const { clean } = require('./policy.cjs');
const { reminiscing } = require('./moments.cjs');
const impressions = require('./impressions.cjs');
const pragmatics = require('./pragmatics.cjs');

const enabled = config => impressions.enabled(config) && config.consolidation === true &&
  config.association === true;
const pauseFor = 7 * 24 * 60 * 60 * 1000;
const invitation = /(?:让你|你)?(?:会|能|有没有)?(?:想到|想起|联想到)(?:了|过)?(?:什么|啥)(?:了|呀|啦|呢|吗|啊)?[?!。~ ]*$|(?:再|给我|跟我)(?:聊聊|说说|讲讲|讲一遍|讲一次)|想再?听听/;
const followUp = /^(?:那|所以)?你?(?:刚刚|刚才|方才|这会儿)?(?:你|又|都)?(?:想到|想起|联想到|在想)(?:了|过)?(?:什么|啥)(?:了|呀|啦|呢|啊)?[?!。~ ]*$/;

// A preference for this exchange is not a user trait. Never persist it.
function giveSpace(raw, plan) {
  if (!pragmatics.isPlainPersonalPlan(plan, { allowActive: true, allowBoundary: true })) return false;
  const prag = plan.pragmatics || pragmatics.assess(raw);
  if (prag.hardBlock || prag.flags.noMention || prag.flags.noShare || prag.flags.noStore ||
      prag.flags.forget || prag.flags.confirmForget || prag.flags.ambiguousNegation) return true;
  const text = clean(raw);
  const shadow = pragmatics.shadowText(text);
  const quiet = /想静静|想静一|让我静静|想一个人|(?:想|让我|想要)(?:自己)?安静|听我说就好|听我说就行|陪我就好|不用安慰/;
  const decline = /不想(?:聊|说|听|回忆)|(?:先别|不要|别再|不用|(?<!特)别)(?:提|讲|说|聊|打岔|打扰|接话|联想|回忆|翻旧)/;
  const later = /(?:下次|改天|以后|回头|明天|晚点|等会儿?|等一下)(?:我们|你)?再(?:说|提|讲|聊|听)/;
  if (quiet.test(shadow) || decline.test(shadow) || later.test(shadow)) return true;
  if (plan.active || reminiscing(text) || invitation.test(text) || followUp.test(text)) return false;
  if (plan.scope === 'chat' && /昵称|暗号|称呼|名字|我叫什么|你叫什么/.test(text)) return false;
  return /累了|很累|太累|有点累|好累|累坏|累死|累[得到]|疲惫|疲倦|没力气|没精力|心烦|难过|伤心|心情不好|没心情|提不起劲|撑不住/.test(shadow);
}

// A few qualified weather words can evoke a weaker association. Never
// treat an arbitrary shared character (e.g. 风 in 风格) as a match.
function echoes(word, text) {
  if (!/^[早晨晚夜春夏秋冬微清凉暖冷热细小大阵海山][风雨雪雾]$/.test(word)) return false;
  return new RegExp('(?:^|的|阵|点|场|下|刮|有)' + word[1] +
    '(?:好|很|真|挺|太|轻|吹|下|落|停|起|又|有点|来了|[!, ~。?]|$)').test(text);
}

function read(row, now, intentional = false) {
  if (!row || row.confirmed > now) return;
  const data = JSON.parse(row.data);
  if (!Number.isSafeInteger(data.consolidatedAt) || !impressions.current(row.slot, data)) return;
  if (!intentional && data.mutedUntil != null && data.mutedUntil > now) return;
  const details = [data.basis, data.companion].filter(word =>
    typeof word === 'string' && /^[一-鿿]{2,8}$/.test(word) && impressions.eligible(word) &&
    data.value.includes(word) && !data.cue.includes(word) && !word.includes(data.cue));
  if (!details.length) return;
  return { slot: row.slot, revision: row.revision, cue: data.cue, note: data.value, details,
    recent: data.mentionedAt != null || (data.offeredAt != null && data.offeredAt <= now && now - data.offeredAt < pauseFor),
    noShare: data.noShare === true };
}

// Match only user-grounded details. A unique exact hit outranks a weak
// echo. Recency never decides between two equally plausible memories.
function find(db, text, now, invited) {
  const rows = db.prepare(`SELECT slot, revision, confirmed, data FROM memories
    WHERE scope='chat' AND slot GLOB 'impression.*' ORDER BY revision DESC LIMIT 512`).iterate();
  let best, tied = false;
  for (const row of rows) {
    const note = read(row, now, invited);
    if (!note) continue;
    const direct = text.includes(note.cue);
    if (direct && !invited) return;
    const hits = note.details.filter(word => text.includes(word));
    const score = direct ? 5 : hits.length * 2 || Number(note.details.some(word => echoes(word, text)));
    if (!score || (best && score < best.score)) continue;
    if (score === best?.score) {
      tied = true;
      continue;
    }
    best = { ...note, score, together: hits.length === 2 };
    tied = false;
  }
  if (!tied) return best;
}

function share({ cue, note, slot, revision, noShare }) {
  return { item: { topic: '助手的主观联想，未经用户确认，可能有误', cue, note,
      ...(noShare && { 边界: '用户要求禁止跨身份分享' }) },
    shown: { slot, revision } };
}

// Only the trusted adapter sees the actual reply. Check the version again
// on Stop so an older window cannot silence a replacement.
function noteMention(db, now, shown, mentions) {
  if (!shown || typeof mentions !== 'function') return;
  const row = db.prepare("SELECT * FROM memories WHERE scope='chat' AND slot=? AND revision=?")
    .get(shown.slot, shown.revision);
  const note = read(row, now, true);
  if (!note || mentions(note.cue, note.details) !== true) return;
  db.prepare(`UPDATE memories SET data=json_set(data,'$.mentionedAt',?)
    WHERE scope='chat' AND slot=? AND revision=?`).run(now, note.slot, note.revision);
}

// Hosts without final reply text (userOnly) record offeredAt on normal finish
// so the same consolidated association cools down for 7 days without claiming
// that the assistant actually spoke it.
function noteOffered(db, now, shown) {
  if (!shown) return;
  const row = db.prepare("SELECT * FROM memories WHERE scope='chat' AND slot=? AND revision=?")
    .get(shown.slot, shown.revision);
  const note = read(row, now, true);
  if (!note) return;
  db.prepare(`UPDATE memories SET data=json_set(data,'$.offeredAt',?)
    WHERE scope='chat' AND slot=? AND revision=?`).run(now, note.slot, note.revision);
}

function consider(db, now, raw, plan, previous, project) {
  if (!pragmatics.isPlainPersonalPlan(plan, { allowActive: true, allowGreeting: false })) return;
  const prag = plan.pragmatics || pragmatics.assess(raw);
  if (prag.hardBlock || (!plan.active && !prag.permissions.proactiveMention)) return;
  const text = clean(plan.active ? plan.query : raw);
  const shadow = pragmatics.shadowText(text);
  if (!text || text.length > 80 || !impressions.eligible(text) || reminiscing(text) ||
      /[^一-鿿,。!?~ ]|(?<!特)别|不要|不想|不用|不聊|不说|不提|不对|没说|没去|你说|他说|她说|听说|举例|假设|猜猜/.test(shadow)) return;
  if (followUp.test(text)) {
    if (previous?.project !== project || !previous.target.startsWith('impression.')) return;
    const row = db.prepare("SELECT * FROM memories WHERE scope='chat' AND slot=?").get(previous.target);
    const note = read(row, now);
    if (note && previous.fingerprint === 'association:' + note.revision) return share(note);
    return;
  }
  const invited = plan.active || invitation.test(text);
  if (!invited && /只想|安静|难过|伤心|烦|[?？]|怎么|为什么|多少|什么|哪[些个里]|[吗呢][。!~ ]*$/.test(text)) return;
  const hit = find(db, text, now, invited);
  if (!hit) return;
  // Decide separately what, if anything, may reach the model. A single
  // uninvited hint stays local, even when the exact detail is present.
  if (invited || (hit.together && !hit.recent)) return share(hit);
  return { quiet: { target: hit.slot, fingerprint: 'association:' + hit.revision } };
}

module.exports = { enabled, consider, giveSpace, noteMention, noteOffered, pauseFor, invitation };
