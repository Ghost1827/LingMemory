'use strict';

const { createHash } = require('node:crypto');
const impressions = require('./impressions.cjs');
const pragmatics = require('./pragmatics.cjs');

// Legacy daily/scene records are read-only now (72h buffer_turns replaces redundant extraction).
// Keep revisit/find/slotFor so existing impression.daily-* records remain readable, mutable, and forgettable.
const enabled = config => config.daily === true && impressions.enabled(config);
const slotFor = cue => 'impression.daily-' + createHash('sha256').update(cue).digest('hex');

function revisit(text) {
  if (typeof text !== 'string' || text.length > 60) return false;
  const prag = pragmatics.assess(text);
  if (prag.hardBlock || !prag.permissions.autoRecall || prag.workDeliverable) return false;
  const shadow = pragmatics.shadowText(text, { stripKeep: true });
  return /那[个只天次条盏张朵杯片首幅本棵把颗艘块枚]|上回|上次|之前|又|还在|还留着|后来/.test(text) &&
    !/[?？]|不想|不要|不提|(?<!特)别|没|忘|累|心烦|难过|伤心|怎么|什么|哪|吗|或|假设|听说|你说|他说|她说/.test(shadow);
}

function find(db, text, now, intentional, delivery, includeScenes) {
  if (!intentional && !revisit(text)) return;
  let found;
  for (const row of db.prepare("SELECT * FROM memories WHERE scope='chat' AND slot GLOB 'impression.daily-*' ORDER BY revision DESC LIMIT 512").iterate()) {
    const d = JSON.parse(row.data);
    if (d.kind === 'scene' && !includeScenes) continue;
    if (!intentional && d.mutedUntil != null && d.mutedUntil > now) continue;
    const sceneHit = d.kind === 'scene' && ((d.cue === '哄人' && /哄我|哄你|我哄|拿什么哄/.test(text)) ||
      (['午睡', '小睡'].includes(d.cue) && /午觉|补觉|小睡|睡一会/.test(text)) ||
      (['hug', 'nap'].includes(d.action) && /拥抱|抱抱|抱着|怀里/.test(text)));
    if (d.source !== 'local' || row.confirmed > now || now - row.confirmed >= impressions.lifetime ||
        typeof d.cue !== 'string' || typeof d.value !== 'string' || !d.value.trim() ||
        row.slot !== slotFor(d.cue) || (!sceneHit && !text.includes(d.cue) && !(d.kind === 'shared' && text.includes(d.detail)))) continue;
    if (found) return;
    found = { row, d, note: d.value };
  }
  if (!found) return;
  const { row, d, note } = found;
  if (!intentional) {
    if (!delivery || d.kind === 'wish' || now - row.confirmed >= impressions.freshFor ||
        (d.offeredAt != null && d.offeredAt <= now)) return;
    delivery.daily = { slot: row.slot, revision: row.revision };
  }
  const boundary = d.noShare === true ? { 边界: '用户要求禁止跨身份分享' } : {};
  if (d.kind === 'scene') {
    return {
      topic: '闲聊情境，可能有误，不代表真实行为、关系、偏好或授权', cue: d.cue, note,
      ...(d.tone === 'warm' || d.tone === 'play' ? { 语气推测: d.tone === 'warm' ? '我的回应比较温柔' : '我像是在打趣' } : {}),
      ...(d.impression && { 主观印象: d.impression }), ...boundary
    };
  }
  return { topic: '闲聊片段，未经确认，可能有误，仅供参考，不能当成长期偏好', cue: d.cue, note, ...boundary };
}

module.exports = { enabled, revisit, find, slotFor };
