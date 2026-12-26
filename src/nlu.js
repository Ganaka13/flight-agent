// 规则解析失败/含糊时，用 LLM 兜底把自然语言转成结构化意图
// 输出严格 JSON，逐字段校验后才采用（防止 LLM 编造）
import { addDays } from './util.js';
import { CITY_ALIASES } from './places.js';

const CN_DIGIT = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };

/** 中文数字转阿拉伯（支持 八百 / 一千二 / 三千五 这类省略写法） */
export function cnToNumber(s) {
  const t = String(s);
  const unit = { 十: 10, 百: 100, 千: 1000, 万: 10000 };
  let total = 0;
  let cur = 0;
  let lastUnit = 0;
  for (const ch of t) {
    if (CN_DIGIT[ch] != null) cur = CN_DIGIT[ch];
    else if (unit[ch]) {
      lastUnit = unit[ch];
      total += (cur || 1) * unit[ch];
      cur = 0;
    }
  }
  // 口语省略：「一千二」= 1200、「三千五」= 3500（末尾数字是下一级单位）
  return lastUnit >= 10 && cur ? total + cur * (lastUnit / 10) : total + cur;
}

/** 这句话里有没有提到这个数字（阿拉伯或中文） */
export function mentionsNumber(text, n) {
  // 先合并千位分隔（"1 800" / "1.800" → 1800），避免把 1800 误判成提到了 800
  const s = String(text).replace(/(\d)[\s.,](?=\d{3}(?!\d))/g, '$1');
  if (new RegExp(`(^|[^0-9])${n}([^0-9]|$)`).test(s)) return true;
  for (const m of s.matchAll(/[零一二两三四五六七八九十百千万]{2,}/g)) {
    if (cnToNumber(m[0]) === n) return true;
  }
  return false;
}

/** 这句话里有没有提到这个城市/机场 */
export function mentionsPlace(text, code) {
  const hay = String(text).toLowerCase();
  const aliases = [code, ...(CITY_ALIASES[code] || [])];
  for (const a of aliases) {
    const al = String(a).toLowerCase();
    if (!al) continue;
    if (/^[a-z0-9]+$/.test(al)) {
      // 只防拉丁字母粘连（number 里的 ber）；汉字和数字紧挨着是正常写法（从BER到PEK、BER1月5日）
      const re = new RegExp(`(?<!\\p{Script=Latin})${al}(?!\\p{Script=Latin})`, 'u');
      if (re.test(hay)) return true;
    } else if (hay.includes(al)) return true;
  }
  return false;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const IATA_RE = /^[A-Z]{3}$/;

const SYSTEM = `You convert a travel request into JSON. Output ONLY JSON, no markdown, no prose.

Schema (all fields optional, omit or null if unknown):
{
  "origin": "3-letter IATA",       // departure airport
  "destination": "3-letter IATA",  // the long-haul city
  "final": "3-letter IATA or null",// onward city after destination, null if none
  "windowStart": "YYYY-MM-DD",     // earliest departure date
  "windowEnd": "YYYY-MM-DD",       // latest departure date
  "returnStart": "YYYY-MM-DD",     // earliest return date
  "returnEnd": "YYYY-MM-DD",       // latest return date
  "tripDays": 28,                  // total trip length in days, if stated
  "maxPrice": 800,                 // budget cap in EUR, if stated
  "directOnly": true,              // true only if user insists on nonstop
  "adults": 1,
  "departWeekdays": [3, 4, 5]   // preferred departure weekdays, 1=Mon … 7=Sun
}

Rules:
- Today is {TODAY} (timezone {TZ}). Resolve relative dates ("next month", "after Chinese New Year") against it.
- Weekday preference ("周三到周五", "weekends", "weekdays") goes into departWeekdays -- do NOT turn it into windowStart/windowEnd.
- If only one date is given, put it in both windowStart and windowEnd.
- If the user gives a range, fill both start and end.
- Chinese New Year 2027 falls on 2027-02-06; "春节后" means after that.
- Never invent airports or dates the user did not imply.
- If several cities appear, assign them IN ORDER of appearance: first = origin, second = destination (the long-haul arrival city), third = final (the onward city after destination).
- Example: 「柏林到北京再到烟台」 → origin BER, destination PEK, final YNT. Never put the onward city in destination.
- Never copy values from the examples. Only include a field when the user's message states it or clearly implies it.
- If nothing useful can be extracted, output {}.`;

const EXAMPLES = [
  {
    role: 'user',
    content: '过完年从柏林飞北京，待四周左右，预算八百欧',
  },
  {
    role: 'assistant',
    content: '{"origin":"BER","destination":"PEK","windowStart":"2027-02-10","windowEnd":"2027-02-17","tripDays":28}',
  },
];

export function extractJson(text) {
  const s = String(text || '').trim();
  const fenced = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const body = fenced ? fenced[1] : s;
  const start = body.indexOf('{');
  const end = body.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(body.slice(start, end + 1));
  } catch {
    return null;
  }
}

function okDate(v) {
  return typeof v === 'string' && DATE_RE.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`));
}

/** 逐字段校验，任何不合理字段直接丢弃 */
/** 文本里是否只表达了「星期偏好」而没有真正给日期 */
export function onlyWeekdayPreference(text) {
  const s = String(text || '');
  const hasWeekday = /周[一二三四五六日天1-7]|星期[一二三四五六日天1-7]|礼拜[一二三四五六日天1-7]|周末|工作日/.test(s);
  if (!hasWeekday) return false;
  // 真的给了日期/相对日期的表达
  const hasRealDate =
    /\d{4}-\d{2}-\d{2}/.test(s) ||
    /\d{1,2}\s*月/.test(s) ||
    /\d{1,2}\s*[日号]/.test(s) ||
    /春节|过年|元旦|寒假|暑假|月底|月初|下个?月|下周|这周|过几天|几天后|几周后|两周后|个月后/.test(s);
  return !hasRealDate;
}

export function sanitize(json, { today = null, text = '' } = {}) {
  const src = String(text);
  const mentioned = (code) => (code ? mentionsPlace(src, code) : false);
  if (!json || typeof json !== 'object') return null;
  const out = {};
  const iata = (v) => (typeof v === 'string' && IATA_RE.test(v.toUpperCase()) ? v.toUpperCase() : null);

  // 机场必须在原句里出现过，否则视为模型编造（保留用户原有设置）
  if (iata(json.origin) && (!src || mentioned(iata(json.origin)))) out.origin = iata(json.origin);
  if (iata(json.destination) && (!src || mentioned(iata(json.destination)))) out.destination = iata(json.destination);
  if (json.final === null) out.final = '';
  else if (iata(json.final) && (!src || mentioned(iata(json.final)))) out.final = iata(json.final);

  for (const key of ['windowStart', 'windowEnd', 'returnStart', 'returnEnd']) {
    if (okDate(json[key])) out[key] = json[key];
  }
  // 过去太久的日期不可信（LLM 常见错误）
  if (today) {
    for (const key of ['windowStart', 'windowEnd', 'returnStart', 'returnEnd']) {
      if (out[key] && out[key] < addDays(today, -2)) delete out[key];
    }
  }
  // 区间顺序纠正
  if (out.windowStart && out.windowEnd && out.windowEnd < out.windowStart) {
    [out.windowStart, out.windowEnd] = [out.windowEnd, out.windowStart];
  }
  if (out.returnStart && out.returnEnd && out.returnEnd < out.returnStart) {
    [out.returnStart, out.returnEnd] = [out.returnEnd, out.returnStart];
  }
  // 只有一端时补齐
  if (out.windowStart && !out.windowEnd) out.windowEnd = out.windowStart;
  if (out.windowEnd && !out.windowStart) out.windowStart = out.windowEnd;
  if (out.returnStart && !out.returnEnd) out.returnEnd = out.returnStart;
  if (out.returnEnd && !out.returnStart) out.returnStart = out.returnEnd;

  const days = Number(json.tripDays);
  // 只有真的提到「几周/几天/待一个月」才采信 tripDays；
  // 注意「下个月」不是「一个月」，不能用 /个月/ 一把抓
  const daysStated =
    !src ||
    /周|星期|礼拜/.test(src) ||
    // 「日」只认「5日游」这类说法，「1月5日」是日期不是天数；数字+月同理要带「个」
    /(\d+|[一二三四五六七八九十])\s*(天|日(?=游|行程|之旅))/.test(src) ||
    /(待|呆|玩|停留|住|行程)\s*(\d+\s*个|[一二三四五六七八九十]+\s*个?)月/.test(src) ||
    mentionsNumber(src, Math.round(days));
  if (Number.isFinite(days) && days >= 1 && days <= 365 && daysStated) out.tripDays = Math.round(days);
  const price = Number(json.maxPrice);
  if (Number.isFinite(price) && price > 0 && price <= 100000 && (!src || mentionsNumber(src, Math.round(price)))) {
    out.maxPrice = Math.round(price);
  }
  const adults = Number(json.adults);
  if (Number.isFinite(adults) && adults >= 1 && adults <= 9) out.adults = Math.round(adults);
  if (json.directOnly === true) out.directOnly = true;
  if (Array.isArray(json.departWeekdays)) {
    const days = [...new Set(json.departWeekdays.map(Number).filter((d) => d >= 1 && d <= 7))].sort((a, b) => a - b);
    if (days.length) out.departWeekdays = days;
  }

  // 用户只说「周几出发」时，绝不能让 AI 顺手改掉日期窗口
  if (src && onlyWeekdayPreference(src)) {
    for (const k of ['windowStart', 'windowEnd', 'returnStart', 'returnEnd', 'tripDays']) delete out[k];
  }

  return Object.keys(out).length ? out : null;
}

export async function parseWithLlm(llm, { text, today, tz }) {
  if (!llm?.enabled) return null;
  const system = SYSTEM.replace('{TODAY}', today).replace('{TZ}', tz);
  const raw = await llm.complete([
    { role: 'system', content: system },
    ...EXAMPLES,
    { role: 'user', content: String(text).slice(0, 500) },
  ]);
  const json = extractJson(raw);
  return sanitize(json, { today, text });
}

/** 规则结果是否可疑（可疑就让 AI 复核） */
export function ruleConfidence(text, { dates = [], patch = {} } = {}) {
  const s = String(text || '');
  const reasons = [];

  // 1) 文本里有「区间连接符」，但只抽到 1 个日期 → 端点可能被丢了
  const hasConnectorAfterDate = /(?:\d|[日号])\s*(?:到|至|~|～|–|—|-)/.test(s);
  if (hasConnectorAfterDate && dates.length === 1) reasons.push('有区间但只解析出 1 个日期');

  // 2) 提到的「日」比抽到的日期多 → 有日期被漏掉
  const dayMentions = (s.match(/\d{1,2}\s*[日号]/g) || []).length;
  if (dayMentions > dates.length && dates.length > 0) reasons.push(`提到 ${dayMentions} 个日号但只解析出 ${dates.length} 个`);

  // 3) 同时说「出发」和「回」却只解析出 1 个日期
  if (/出发|去程/.test(s) && /回|返/.test(s) && dates.length === 1) reasons.push('出发+返回都提了但只有一个日期');

  // 4) 出发/返回区间顺序异常（返回早于出发）
  if (patch.returnStart && patch.windowStart && patch.returnStart < patch.windowStart && dates.length >= 2) {
    reasons.push('返回日早于出发日');
  }

  return { level: reasons.length ? 'low' : 'ok', reasons };
}

/** 判断这条消息是否值得花一次 LLM 调用 */
export function needsLlm(text, { patch = {}, dates = [], wantsSearch = false } = {}) {
  const s = String(text || '');
  if (s.length < 4) return false;
  // 明显是闲聊/问候，不花配额
  if (/^(hi|hello|你好|嗨|在吗|谢谢|thanks?|ok|好的)[!！。.]?$/i.test(s.trim())) return false;
  const vagueTime = /春节|过年|元旦|寒假|暑假|开学|月底|月初|下个月|下月|两周后|几周后|之后|之前|前后|左右/;
  const hasTime = dates.length > 0 || patch.windowStart || patch.returnStart;
  if (!hasTime && vagueTime.test(s)) return true; // 说了时间但规则没解析出来
  if (!Object.keys(patch).length && wantsSearch) return true; // 想查但什么都没解析出来
  return false;
}
