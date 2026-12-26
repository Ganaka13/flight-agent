// 时间一律用「机场当地时间的朴素字符串」处理：'YYYY-MM-DDTHH:MM'
// 这样跨时区比较不会踩坑，字符串比较 == 时间比较。

const pad = (n) => String(n).padStart(2, '0');

export function loadEnv(file = '.env') {
  try {
    process.loadEnvFile?.(file);
    return true;
  } catch {
    return false;
  }
}

export function isDateStr(v) {
  return typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);
}

export function toDateStr(value) {
  if (!value) return null;
  const m = String(value).match(/(\d{4})-(\d{2})-(\d{2})/);
  return m ? `${m[1]}-${m[2]}-${m[3]}` : null;
}

export function dateToUtc(d) {
  const [y, m, day] = d.split('-').map(Number);
  return Date.UTC(y, m - 1, day);
}

export function addDays(d, n) {
  const t = new Date(dateToUtc(d) + n * 86400000);
  return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
}

export function diffDays(a, b) {
  return Math.round((dateToUtc(a) - dateToUtc(b)) / 86400000);
}

export function eachDate(start, end, step = 1) {
  const out = [];
  for (let d = start; d <= end; d = addDays(d, step)) out.push(d);
  return out;
}

const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

export function weekdayCn(d) {
  const t = new Date(dateToUtc(d));
  return WEEKDAYS[t.getUTCDay()];
}

export function parseNaive(s) {
  const m = String(s || '').match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})/);
  if (!m) return null;
  return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]));
}

export function toNaive(date) {
  return (
    `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}` +
    `T${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}`
  );
}

/** 给朴素当地时间加上分钟数（不涉及时区换算） */
export function addMinutes(dt, minutes) {
  const t = parseNaive(dt);
  if (!t) return null;
  return toNaive(new Date(t.getTime() + minutes * 60000));
}

export function minutesBetween(a, b) {
  const ta = parseNaive(a);
  const tb = parseNaive(b);
  if (!ta || !tb) return null;
  return Math.round((ta.getTime() - tb.getTime()) / 60000);
}

export function hhmm(dt) {
  const m = String(dt || '').match(/[T ](\d{2}):(\d{2})/);
  return m ? `${m[1]}:${m[2]}` : '--:--';
}

export function md(dt) {
  const s = toDateStr(dt);
  if (!s) return '--';
  return `${+s.slice(5, 7)}/${+s.slice(8, 10)}`;
}

export function fmtDuration(mins) {
  if (mins == null) return '?';
  const h = Math.floor(mins / 60);
  const m = Math.round(mins % 60);
  return m ? `${h}小时${m}分` : `${h}小时`;
}

export function fmtWait(mins) {
  if (mins == null) return '?';
  const h = Math.floor(mins / 60);
  const m = Math.round(mins % 60);
  if (!h) return `${m}分`;
  return m ? `${h}小时${m}分` : `${h}小时`;
}

/** 当前指定时区的日期/时间 */
export function localNow(tz) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(new Date());
  const get = (type) => parts.find((p) => p.type === type)?.value;
  const hour = get('hour') === '24' ? '00' : get('hour');
  const date = `${get('year')}-${get('month')}-${get('day')}`;
  return { date, time: `${hour}:${get('minute')}`, minutes: +hour * 60 + +get('minute') };
}

export function round(n, digits = 0) {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}

export function clamp(n, lo, hi) {
  return Math.min(hi, Math.max(lo, n));
}

export function shortId(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}

export function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/** 并发上限控制 */
export async function mapLimit(items, limit, fn) {
  const list = [...items];
  const results = new Array(list.length);
  let cursor = 0;
  const worker = async () => {
    while (cursor < list.length) {
      const i = cursor++;
      results[i] = await fn(list[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, list.length) }, worker));
  return results;
}
