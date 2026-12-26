// 折扣票情报：抓折扣站 RSS → 按关键词过滤 → 去重 → 交给 Telegram 推送
// 不消耗任何航班 API 配额
import { shortId } from './util.js';

const ENTITIES = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
  '&apos;': "'",
  '&nbsp;': ' ',
  '&hellip;': '…',
  '&mdash;': '—',
  '&ndash;': '–',
  '&euro;': '€',
};

export function decodeEntities(str) {
  return String(str || '')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCharCode(parseInt(n, 16)))
    .replace(/&[a-z]+;|&#\d+;/gi, (m) => ENTITIES[m.toLowerCase()] ?? m);
}

const stripTags = (html) =>
  decodeEntities(
    String(html || '')
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim(),
  );

function tagText(block, tag) {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, 'i');
  const m = block.match(re);
  if (!m) return '';
  const inner = m[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1');
  return stripTags(inner);
}

/** 支持 RSS 2.0 的 <item> 和 Atom 的 <entry> */
export function parseFeed(xml) {
  const src = String(xml || '');
  const isAtom = /<entry[\s>]/i.test(src);
  const tag = isAtom ? 'entry' : 'item';
  const blocks = src.split(new RegExp(`<${tag}[\\s>]`, 'i')).slice(1);
  const out = [];
  for (const raw of blocks) {
    const block = raw.split(new RegExp(`</${tag}>`, 'i'))[0];
    const title = tagText(block, 'title');
    let link = tagText(block, 'link');
    if (!link) {
      const m = block.match(/<link[^>]*href=["']([^"']+)["']/i);
      if (m) link = decodeEntities(m[1]);
    }
    if (!title || !link) continue;
    const description =
      tagText(block, 'description') || tagText(block, 'content:encoded') || tagText(block, 'summary');
    const published = tagText(block, 'pubDate') || tagText(block, 'published') || tagText(block, 'updated') || tagText(block, 'dc:date');
    const guid = tagText(block, 'guid') || tagText(block, 'id') || link;
    out.push({ title, link, description, published, guid });
  }
  return out;
}

/** 关键词匹配：中文按子串，拉丁字母按整词（避免 ber 命中 number） */
export function matchKeywords(item, keywords, { includeDescription = false } = {}) {
  // 默认只匹配标题：描述里常出现航司名（如 China Airlines）和模板文字，噪音太大
  const haystack = (includeDescription ? `${item.title} ${item.description}` : item.title).toLowerCase();
  const hits = [];
  for (const kw of keywords) {
    const k = String(kw).trim().toLowerCase();
    if (!k) continue;
    const isLatin = /^[a-z0-9 ]+$/.test(k);
    if (isLatin) {
      // \p{L} 覆盖 ä ö ü ß é 等字母，避免 "über" 被当成 "ber"
      const re = new RegExp(
        `(?<![\\p{L}\\p{N}])${k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}])`,
        'u',
      );
      if (re.test(haystack)) hits.push(kw.trim());
    } else if (haystack.includes(k)) {
      hits.push(kw.trim());
    }
  }
  return hits;
}

const FLIGHT_HINT_RE = /flug|flieg|flight|abflug|机票|往返|airfare|fare|ticket/i;
const PRICE_RE = /(\d[\d.,]*\s*(€|eur|\$|¥|rmb))|((€|\$|¥)\s*\d)/i;

/** 是不是「机票」类内容（酒店/滑雪/租车套餐要过滤掉） */
export function looksLikeFlight(item) {
  // 只看标题：描述里常有价格（套餐也会写价），会把跟团游误判成机票
  const text = String(item.title || '');
  return FLIGHT_HINT_RE.test(text) || PRICE_RE.test(text);
}

export function dealKey(item) {
  return shortId(`${item.guid || ''}|${item.link || ''}|${item.title || ''}`);
}

export function ageHours(item, now = Date.now()) {
  const t = Date.parse(item.published);
  if (Number.isNaN(t)) return null;
  return Math.round(((now - t) / 3600000) * 10) / 10;
}

export function pickNewDeals(items, { keywords, hints = [], seen = {}, maxAgeHours = 36, max = 5, now = Date.now(), includeDescription = false }) {
  const picked = [];
  for (const item of items) {
    const age = ageHours(item, now);
    if (age != null && (age < -6 || age > maxAgeHours)) continue; // 太老或时间明显不对
    const key = dealKey(item);
    if (seen[key]) continue;
    const hits = matchKeywords(item, keywords, { includeDescription });
    if (!hits.length) continue;
    if (hints.length && !looksLikeFlight(item)) continue;
    picked.push({ ...item, key, hits, ageHours: age });
  }
  picked.sort((a, b) => {
    if (a.ageHours == null && b.ageHours == null) return 0;
    if (a.ageHours == null) return 1;
    if (b.ageHours == null) return -1;
    return a.ageHours - b.ageHours;
  });
  return picked.slice(0, max);
}

async function fetchFeed(url, { timeoutMs = 15000, log = () => {} } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36',
        Accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml;q=0.9, */*;q=0.8',
      },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const xml = await res.text();
    return parseFeed(xml).map((item) => ({ ...item, feed: url }));
  } catch (err) {
    log(`[deals] 抓取失败 ${url}：${err.message}`);
    return [];
  } finally {
    clearTimeout(timer);
  }
}

/** 并发抓所有源，返回命中的新条目 */
export async function collectDeals(config, { seen = {}, log = () => {}, now = Date.now(), max = null } = {}) {
  const feeds = (config.deals?.feeds || []).filter(Boolean);
  const results = await Promise.all(feeds.map((url) => fetchFeed(url, { log })));
  const all = results.flat();
  return pickNewDeals(all, {
    keywords: config.deals?.keywords || [],
    hints: config.deals?.flightHints || [],
    seen,
    maxAgeHours: config.deals?.maxAgeHours ?? 36,
    max: max ?? config.deals?.maxPerRun ?? 5,
    now,
  });
}

export function feedLabel(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return url;
  }
}

export { parseFeed as _parseFeed };
