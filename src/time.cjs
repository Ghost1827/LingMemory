'use strict';

function duration(ms) {
  const total = Math.floor(ms / 60000);
  if (total === 0) return '不到 1 分钟';
  const days = Math.floor(total / 1440);
  const hours = Math.floor(total / 60) % 24;
  const minutes = total % 60;
  return [days && days + ' 天', hours && hours + ' 小时', minutes && minutes + ' 分钟']
    .filter(Boolean).join(' ');
}

function period(hour) {
  if (hour < 6) return '凌晨';
  if (hour < 9) return '早晨';
  if (hour < 12) return '上午';
  if (hour < 14) return '中午';
  if (hour < 18) return '下午';
  return '晚上';
}

// Both instants are displayed in the current zone. Elapsed time is computed
// from epoch milliseconds, including across midnight and DST changes.
function timeInfo(now, previous, timeZone) {
  const options = { timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZoneName: 'longOffset' };
  let formatter;
  try {
    formatter = new Intl.DateTimeFormat('en-GB', options);
  } catch {
    // A bad zone must not block memory recall. Identify the fallback explicitly.
    formatter = new Intl.DateTimeFormat('en-GB', { ...options, timeZone: 'UTC' });
  }
  const zone = formatter.resolvedOptions().timeZone;
  function local(ms) {
    const p = Object.fromEntries(formatter.formatToParts(ms).map(part => [part.type, part.value]));
    return { stamp: p.year + '-' + p.month + '-' + p.day + ' ' + p.hour + ':' + p.minute +
      ' ' + p.timeZoneName, period: period(Number(p.hour)) };
  }
  const current = local(now);
  const info = { now, zone, period: current.period,
    context: '本轮本地时间 ' + current.stamp + '（' + zone + '，' + current.period + '）' };
  if (Number.isSafeInteger(previous) && previous <= now) {
    info.previous = previous;
    info.elapsedMs = now - previous;
    info.context += '。上次已完成闲聊的用户消息时间 ' + local(previous).stamp +
      '，相隔 ' + duration(info.elapsedMs) + '。期间活动未知。';
  }
  return info;
}

module.exports = { timeInfo };
