// 从中文/英文自由文本里抽取日期，并区分「出发区间」和「返回区间」
// 纯规则实现（无 LLM）：覆盖常见说法，认不出就返回 null 让上层提示

const CN_NUM = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };

function toNum(s) {
  if (/^\d+$/.test(s)) return Number(s);
  if (s === '十') return 10;
  if (s.length === 2 && s[0] === '十') return 10 + (CN_NUM[s[1]] || 0);
  if (s.length === 2 && s[1] === '十') return (CN_NUM[s[0]] || 0) * 10;
  if (s.length === 3 && s[1] === '十') return (CN_NUM[s[0]] || 0) * 10 + (CN_NUM[s[2]] || 0);
  return null;
}

const pad = (n) => String(n).padStart(2, '0');

function buildDate(y, m, d) {
  const mm = Number(m);
  const dd = Number(d);
  if (!(mm >= 1 && mm <= 12) || !(dd >= 1 && dd <= 31)) return null;
  return `${y}-${pad(mm)}-${pad(dd)}`;
}

function addDaysStr(dateStr, n) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d) + n * 86400000);
  return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
}

/**
 * 解析文本里所有日期，返回 [{date, at, raw}]（按出现位置排序）
 * 支持：2027年1月7日 / 27年1月7号 / 2027-01-07 / 1月7号 / 1/7 / 1.7
 * 也支持省略月份的第二端点：12月19到22、1月7号到9号
 */
export function extractDates(text, { year = new Date().getUTCFullYear(), today = null } = {}) {
  const src = String(text || '');
  const found = [];
  const push = (date, at, raw, end) => {
    if (!date) return;
    if (found.some((f) => f.at === at)) return;
    // 同一条日期被两条规则命中（如 "27年1月7号" 内的 "1月7号"）时只留一个
    if (found.some((f) => f.date === date && Math.abs(f.at - at) <= 8)) return;
    found.push({ date, at, raw, end: end ?? at + String(raw).length });
  };

  // 1) 带年份：2027年1月7日 / 27年1月7号（两位年份按 20xx 处理）
  const withYear = /(\d{2,4})\s*年\s*(\d{1,2}|[一二三四五六七八九十]{1,3})\s*月\s*(\d{1,2}|[一二三四五六七八九十]{1,3})\s*[日号]?/g;
  for (const m of src.matchAll(withYear)) {
    const y = m[1].length === 2 ? 2000 + Number(m[1]) : Number(m[1]);
    push(buildDate(y, toNum(m[2]), toNum(m[3])), m.index, m[0]);
  }
  // 2) ISO：2027-01-05
  for (const m of src.matchAll(/(\d{4})-(\d{2})-(\d{2})/g)) {
    push(buildDate(m[1], m[2], m[3]), m.index, m[0]);
  }
  // 3) 中文：1月5日 / 1月5号
  const cnDate = /(\d{1,2}|[一二三四五六七八九十]{1,3})\s*月\s*(\d{1,2}|[一二三四五六七八九十]{1,3})\s*[日号]?/g;
  for (const m of src.matchAll(cnDate)) {
    push(buildDate(year, toNum(m[1]), toNum(m[2])), m.index, m[0]);
  }
  // 4) 斜杠/点：1/5、05.02（不匹配 ISO 的中段）
  for (const m of src.matchAll(/(?<!\d)(\d{1,2})\s*[/.]\s*(\d{1,2})(?!\d)/g)) {
    push(buildDate(year, m[1], m[2]), m.index, m[0]);
  }

  // 5) 省略月份的区间端点：「12月19到22」「1月7号到9号」「12-19~22」
  //    继承前一个日期的年月；若日号小于前一个，视为跨月
  const connector = /^\s*(?:到|至|~|～|–|—|-)\s*(\d{1,2})(?![\d/月.])\s*[日号]?/;
  for (const anchor of [...found].sort((a, b) => a.at - b.at)) {
    let cursor = anchor.end;
    for (let guard = 0; guard < 3; guard++) {
      const rest = src.slice(cursor);
      const m = rest.match(connector);
      if (!m) break;
      const day = Number(m[1]);
      let [y, mo] = anchor.date.split('-').map(Number);
      if (day < Number(anchor.date.slice(8, 10))) {
        mo += 1;
        if (mo > 12) {
          mo = 1;
          y += 1;
        }
      }
      const date = buildDate(y, mo, day);
      if (date && date !== anchor.date && !found.some((x) => x.date === date)) {
        push(date, cursor + m[0].search(/\d/), m[0].trim(), cursor + m[0].length);
        anchor.end = cursor + m[0].length;
      }
      cursor += m[0].length;
    }
  }

  found.sort((a, b) => a.at - b.at);

  // 跨年推断：「11 月说 1 月」通常指明年
  if (today) {
    for (const f of found) {
      if (f.date < addDaysStr(today, -30) && f.date < today) {
        f.date = `${Number(f.date.slice(0, 4)) + 1}${f.date.slice(4)}`;
      }
    }
  }
  // 跨年纠正后可能产生重复（27年1月7号 同时被两条规则命中），再兜一次
  const uniq = [];
  for (const f of found) {
    if (uniq.some((u) => u.date === f.date && Math.abs(u.at - f.at) <= 8)) continue;
    uniq.push(f);
  }
  return uniq;
}

/**
 * 识别出发/返回区间：
 *   "柏林到成都，12月19到22出发，27年1月7号到9号返回"
 *   "去程 2027-01-05~2027-01-15 回程 2027-02-05~2027-02-15"
 *   "1月5到15号出发，2月5到15号回"
 *   "2月5号到2月15号回来"（只给返回区间）
 * 返回 { departRange:[a,b]|null, returnRange:[a,b]|null, dates }
 */
export function parseDateIntents(text, opts = {}) {
  const dates = extractDates(text, opts);
  const src = String(text || '');
  const out = { departRange: null, returnRange: null, dates };
  if (!dates.length) return out;

  const rAt = src.search(/回|返/);
  const dAt = src.search(/出发|去程|起飞|depart|outbound/i);
  const span = (list) => (list.length >= 2 ? [list[0].date, list[list.length - 1].date] : [list[0].date, list[0].date]);

  if (rAt >= 0) {
    const afterReturn = dates.filter((d) => d.at >= rAt);
    if (afterReturn.length) {
      // 「1月5-15出发，2月5-15回」：回字后面是返回窗口
      out.returnRange = span(afterReturn);
      const before = dates.filter((d) => d.at < rAt);
      if (before.length) out.departRange = span(before);
      return out;
    }
    // 「2月5-15回来」：回字在最后
    if (dAt >= 0) {
      const beforeDepart = dates.filter((d) => d.at < dAt);
      const afterDepart = dates.filter((d) => d.at >= dAt);
      if (beforeDepart.length) out.departRange = span(beforeDepart);
      if (afterDepart.length) out.returnRange = span(afterDepart);
      return out;
    }
    out.returnRange = span(dates);
    return out;
  }

  // 无「回」：4 个日期 = 出发区间 + 返回区间
  if (dates.length >= 4) {
    out.departRange = span(dates.slice(0, 2));
    out.returnRange = span(dates.slice(-2));
    return out;
  }
  if (dates.length === 3) {
    out.departRange = span(dates.slice(0, 1));
    out.returnRange = span(dates.slice(1));
    return out;
  }
  out.departRange = span(dates);
  return out;
}

export function midDate(a, b) {
  const [y1, m1, d1] = a.split('-').map(Number);
  const [y2, m2, d2] = b.split('-').map(Number);
  const dt = new Date((Date.UTC(y1, m1 - 1, d1) + Date.UTC(y2, m2 - 1, d2)) / 2);
  return `${dt.getUTCFullYear()}-${pad(dt.getUTCMonth() + 1)}-${pad(dt.getUTCDate())}`;
}

export function daysBetween(a, b) {
  const [y1, m1, d1] = a.split('-').map(Number);
  const [y2, m2, d2] = b.split('-').map(Number);
  return Math.round((Date.UTC(y2, m2 - 1, d2) - Date.UTC(y1, m1 - 1, d1)) / 86400000);
}

const WEEKDAY_CN = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 日: 7, 天: 7 };

/**
 * 解析「星期偏好」：周三到周五 / 周一到周三 / 周末 / 工作日 / 星期一二三
 * 返回 1–7（周一=1）的数组，没有则返回 null
 */
export function parseWeekdays(text) {
  const s = String(text || '');
  if (!/周|星期|礼拜|周末|工作日/.test(s)) return null;
  const set = new Set();

  // 周末 / 工作日
  if (/周末/.test(s)) [6, 7].forEach((d) => set.add(d));
  if (/工作日/.test(s)) [1, 2, 3, 4, 5].forEach((d) => set.add(d));

  // 单点或区间：周三、周三到周五、周一到周三、星期一二三
  const re = /(周|星期|礼拜)\s*([一二三四五六日天1-7])\s*(?:(?:到|至|~|～|–|—|-)\s*(?:周|星期|礼拜)?\s*([一二三四五六日天1-7]))?/g;
  for (const m of s.matchAll(re)) {
    const from = WEEKDAY_CN[m[2]] ?? Number(m[2]);
    if (!from) continue;
    if (m[3]) {
      const to = WEEKDAY_CN[m[3]] ?? Number(m[3]);
      if (!to) continue;
      // 跨周（周五到周一）也按顺序展开
      let d = from;
      for (let guard = 0; guard < 8; guard++) {
        set.add(d);
        if (d === to) break;
        d = d === 7 ? 1 : d + 1;
      }
    } else {
      set.add(from);
    }
  }
  const out = [...set].sort((a, b) => a - b);
  return out.length ? out : null;
}

export function weekdayNum(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d)).getUTCDay(); // 0=周日
  return ((t + 6) % 7) + 1; // 周一=1 … 周日=7
}

export function weekdayLabel(nums) {
  const name = (n) => ['一', '二', '三', '四', '五', '六', '日'][n - 1];
  if (!nums?.length) return '不限';
  // 连续区间折叠成「周三–周五」
  const sorted = [...new Set(nums)].sort((a, b) => a - b);
  const runs = [];
  let start = sorted[0];
  let prev = sorted[0];
  for (const n of sorted.slice(1)) {
    if (n === prev + 1) {
      prev = n;
      continue;
    }
    runs.push([start, prev]);
    start = n;
    prev = n;
  }
  runs.push([start, prev]);
  return runs.map(([a, b]) => (a === b ? `周${name(a)}` : `周${name(a)}–周${name(b)}`)).join('、');
}
