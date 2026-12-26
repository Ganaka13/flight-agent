// 从文本里解析「到达时间窗口」，例如：
//   1.4早上6点前后到达     → 04:30 ~ 07:30
//   6点前落地              → ..06:00
//   下午3点以后到           → 15:00..
//   10点到12点之间抵达       → 10:00 ~ 12:00

const PERIODS = {
  凌晨: 0,
  清晨: 0,
  早上: 0,
  早晨: 0,
  上午: 0,
  中午: 12,
  下午: 12,
  傍晚: 12,
  晚上: 12,
  夜里: 12,
};

const pad = (n) => String(n).padStart(2, '0');
const hhmm = (mins) => `${pad(Math.floor(((mins % 1440) + 1440) % 1440 / 60))}:${pad(((mins % 60) + 60) % 60)}`;

/** 找时间点：[{minutes, at}] */
function timeTokens(text) {
  const out = [];
  const re = /(凌晨|清晨|早上|早晨|上午|中午|下午|傍晚|晚上|夜里)?\s*(\d{1,2})\s*(?:[:：点时])\s*(半|\d{1,2})?\s*分?/g;
  for (const m of text.matchAll(re)) {
    let h = Number(m[2]);
    const period = m[1] || '';
    if (period && PERIODS[period] === 12 && h < 12) h += 12;
    if (period === '中午' && h < 11) h += 12;
    let min = 0;
    if (m[3] === '半') min = 30;
    else if (m[3] != null) min = Number(m[3]);
    if (h > 23 || min > 59) continue;
    out.push({ minutes: h * 60 + min, at: m.index, period });
  }
  // 纯「6点半」这种没写点字也算
  for (const m of text.matchAll(/(凌晨|清晨|早上|早晨|上午|中午|下午|傍晚|晚上|夜里)\s*(\d{1,2})\s*点半?/g)) {
    if (out.some((t) => Math.abs(t.at - m.index) < 3)) continue;
    let h = Number(m[2]);
    if (PERIODS[m[1]] === 12 && h < 12) h += 12;
    if (h <= 23) out.push({ minutes: h * 60 + 30, at: m.index, period: m[1] });
  }
  out.sort((a, b) => a.at - b.at);
  return out;
}

/**
 * 返回 {after:'HH:MM'|null, before:'HH:MM'|null, reason}
 * 只有文本里出现「到/抵达/落地/到达」等词时才认为在说到达时间
 */
export function parseArrivalWindow(text) {
  const s = String(text || '');
  if (!/到(达)?|抵达|落地|降落|落/.test(s)) return null;
  const times = timeTokens(s);
  if (!times.length) return null;

  const hasBefore = /前(?!后)/.test(s);
  const hasAfter = /(?<!前)后|以后|之后/.test(s);
  const approx = /前后|左右|大约|差不多/.test(s);

  if (times.length >= 2) {
    // 区间：「10点到12点之间」
    const [a, b] = [times[0].minutes, times[times.length - 1].minutes];
    if (a === b) return null;
    const lo = Math.min(a, b);
    const hi = Math.max(a, b);
    return { after: hhmm(lo), before: hhmm(hi), reason: '区间' };
  }

  const t = times[0].minutes;
  // 先判「前后/左右」，否则「6点前后」里的「后」会被误判成「之后」
  if (approx) {
    return { after: hhmm(t - 90), before: hhmm(t + 90), reason: '前后±90分钟' };
  }
  if (hasBefore && !hasAfter) {
    return { after: null, before: hhmm(t), reason: '之前' };
  }
  if (hasAfter && !hasBefore) {
    return { after: hhmm(t), before: null, reason: '之后' };
  }
  // 只给了个时间点，当成目标附近 ±90 分钟
  return { after: hhmm(t - 90), before: hhmm(t + 90), reason: '目标±90分钟' };
}

/** 判断一个 'YYYY-MM-DDTHH:MM' 是否落在窗口内 */
export function inArrivalWindow(dateTime, { after = null, before = null } = {}) {
  if (!dateTime) return true;
  if (!after && !before) return true;
  const t = String(dateTime).slice(11, 16);
  if (!/^\d{2}:\d{2}$/.test(t)) return true;
  if (after && before && after > before) {
    // 跨零点窗口（例如 22:00 ~ 02:00）
    return t >= after || t <= before;
  }
  if (after && t < after) return false;
  if (before && t > before) return false;
  return true;
}

export { hhmm };
