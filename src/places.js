// 城市/机场别名的极简表：让 Telegram 里可以直接说「慕尼黑飞北京到烟台」
export const CITY_ALIASES = {
  BER: ['柏林', 'berlin', 'ber'],
  MUC: ['慕尼黑', 'munich', 'munchen', 'münchen', 'muc'],
  FRA: ['法兰克福', 'frankfurt', 'fra'],
  DUS: ['杜塞尔多夫', 'dusseldorf', 'düsseldorf', 'dus'],
  HAM: ['汉堡', 'hamburg', 'ham'],
  CGN: ['科隆', 'cologne', 'koln', 'köln', 'cgn'],
  STR: ['斯图加特', 'stuttgart', 'str'],
  VIE: ['维也纳', 'vienna', 'wien', 'vie'],
  ZRH: ['苏黎世', 'zurich', 'zürich', 'zrh'],
  AMS: ['阿姆斯特丹', 'amsterdam', 'ams'],
  CDG: ['巴黎', 'paris', 'cdg'],
  HKT: ['普吉', '普吉岛', 'phuket', 'hkt'],
  CNX: ['清迈', 'chiang mai', 'chiangmai', 'cnx'],
  USM: ['苏梅', '苏梅岛', 'koh samui', 'samui', 'usm'],
  DPS: ['巴厘岛', 'bali', '登巴萨', 'dps'],
  SIN: ['新加坡', 'singapore', 'sin', '樟宜'],
  HKG: ['香港', 'hong kong', 'hongkong', 'hkg'],
  TPE: ['台北', 'taipei', 'tpe'],
  NRT: ['东京', 'tokyo', 'nrt'],
  HND: ['羽田', 'haneda', 'hnd'],
  KIX: ['大阪', 'osaka', 'kix'],
  ICN: ['首尔', 'seoul', 'icn', '仁川'],
  BKK: ['曼谷', 'bangkok', 'bkk'],
  KUL: ['吉隆坡', 'kuala lumpur', 'kualalumpur', 'kul'],
  MNL: ['马尼拉', 'manila', 'mnl'],
  SGN: ['胡志明', 'ho chi minh', 'sgn'],
  HAN: ['河内', 'hanoi', 'han'],
  DXB: ['迪拜', 'dubai', 'dxb'],
  DOH: ['多哈', 'doha', 'doh'],
  IST: ['伊斯坦布尔', 'istanbul', 'ist'],
  DEL: ['德里', 'delhi', 'del'],
  BOM: ['孟买', 'mumbai', 'bom'],
  SYD: ['悉尼', 'sydney', 'syd'],
  MEL: ['墨尔本', 'melbourne', 'mel'],
  LAX: ['洛杉矶', 'los angeles', 'losangeles', 'lax'],
  SFO: ['旧金山', 'san francisco', 'sanfrancisco', 'sfo'],
  JFK: ['纽约', 'new york', 'newyork', 'jfk'],
  YVR: ['温哥华', 'vancouver', 'yvr'],
  YYZ: ['多伦多', 'toronto', 'yyz'],
  LHR: ['伦敦', 'london', 'lhr'],
  PEK: ['北京', 'beijing', 'pek', 'bjs', '首都机场'],
  PKX: ['大兴', 'daxing', 'pkx', '大兴机场'],
  PVG: ['上海', 'shanghai', 'pvg', 'sha', '浦东'],
  YNT: ['烟台', 'yantai', 'ynt', '蓬莱'],
  TAO: ['青岛', 'qingdao', 'tao'],
  TNA: ['济南', 'jinan', 'tna'],
  DLC: ['大连', 'dalian', 'dlc'],
  SHE: ['沈阳', 'shenyang', 'she'],
  HRB: ['哈尔滨', 'harbin', 'hrb'],
  XIY: ['西安', 'xian', "xi'an", 'xiy'],
  CTU: ['成都', 'chengdu', 'ctu'],
  CKG: ['重庆', 'chongqing', 'ckg'],
  WUH: ['武汉', 'wuhan', 'wuh'],
  CSX: ['长沙', 'changsha', 'csx'],
  CAN: ['广州', 'guangzhou', 'can'],
  SZX: ['深圳', 'shenzhen', 'szx'],
  HGH: ['杭州', 'hangzhou', 'hgh'],
  NKG: ['南京', 'nanjing', 'nkg'],
  TSN: ['天津', 'tianjin', 'tsn'],
};

const IATA_RE = /^[A-Z]{3}$/;

const ALIAS_TO_CODE = new Map();
for (const [code, list] of Object.entries(CITY_ALIASES)) {
  ALIAS_TO_CODE.set(code, code);
  for (const alias of list) ALIAS_TO_CODE.set(alias, code);
}

/** 'berlin' / '柏林' / 'BER' -> 'BER'；认不出返回 null */
export function resolvePlace(token) {
  if (!token) return null;
  const raw = String(token).trim().toLowerCase();
  if (!raw) return null;
  const upper = raw.toUpperCase();
  if (IATA_RE.test(upper) && ALIAS_TO_CODE.has(upper)) return upper;
  return ALIAS_TO_CODE.get(raw) || null;
}

/** 从一句话里按出现顺序找出城市，最多 3 个（去重相邻重复） */
export function extractPlaces(text) {
  const hits = [];
  const lower = String(text).toLowerCase();
  for (const [alias, code] of ALIAS_TO_CODE) {
    if (alias.length < 3 && alias !== code && /^[a-z]{3}$/.test(alias)) {
      // 三位拉丁别名（如 'ber'）容易误伤普通单词，只按整词匹配
      const re = new RegExp(`(^|[^a-z])${alias}([^a-z]|$)`);
      const m = lower.match(re);
      if (!m) continue;
      hits.push({ code, at: lower.indexOf(alias) });
      continue;
    }
    const idx = lower.indexOf(alias);
    if (idx >= 0) hits.push({ code, at: idx });
  }
  hits.sort((a, b) => a.at - b.at);
  const out = [];
  for (const hit of hits) {
    if (out[out.length - 1] === hit.code) continue;
    if (out.includes(hit.code)) continue;
    out.push(hit.code);
  }
  return out.slice(0, 3);
}

export function placeLabel(code) {
  return code || '—';
}

/**
 * 按「从 X 到 Y 再 Z」这类方向词抽取完整航线。
 * 比单纯按出现顺序更可靠：「从新加坡到烟台」即使别名表缺了某个城市也不会错位。
 */
export function extractRoute(text) {
  const src = String(text || '');
  const hits = [];

  for (const [alias, code] of ALIAS_TO_CODE) {
    const al = alias.toLowerCase();
    let from = 0;
    for (let guard = 0; guard < 4; guard++) {
      const at = src.toLowerCase().indexOf(al, from);
      if (at < 0) break;
      from = at + al.length;
      // 拉丁别名要整词匹配，避免 sin 命中 singapore / business
      if (/^[a-z0-9]+$/.test(al)) {
        const before = src[at - 1] || ' ';
        const after = src[at + al.length] || ' ';
        if (/[a-z0-9]/i.test(before) || /[a-z0-9]/i.test(after)) continue;
      }
      const prefix = src.slice(Math.max(0, at - 3), at);
      const suffix = src.slice(at + al.length, at + al.length + 10);
      hits.push({ code, at, prefix, suffix });
    }
  }

  hits.sort((a, b) => a.at - b.at);
  const uniq = [];
  for (const h of hits) if (!uniq.some((u) => u.code === h.code)) uniq.push(h);
  if (!uniq.length) return null;

  const isOrigin = (h) => /从|由|自/.test(h.prefix) || /^\s*(出发|起飞|走|出发地|depart)/i.test(h.suffix);
  const originHit = uniq.find(isOrigin);
  const origin = originHit?.code || (uniq.length > 1 ? uniq[0].code : null);
  const rest = uniq.filter((h) => h.code !== origin);
  if (!origin && !rest.length) return null;

  const destination = rest[0]?.code || null;
  const final = rest[1]?.code || null;
  return { origin, destination, final };
}
