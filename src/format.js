import { addDays, fmtDuration, fmtWait, hhmm, md, toDateStr, weekdayCn } from './util.js';
import { quoteKey } from './search.js';
import { weekdayLabel } from './parse-dates.js';

export const esc = (s) =>
  String(s ?? '').replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]);

export const escAttr = (s) => esc(s).replace(/"/g, '&quot;');

/** 折扣票情报的单条文案 */
export function formatDeal(deal, { feedLabel = '' } = {}) {
  const age =
    deal.ageHours == null
      ? ''
      : deal.ageHours < 1
        ? '刚刚 · '
        : `${Math.round(deal.ageHours)} 小时前 · `;
  const hits = deal.hits?.length ? `<i>命中：${esc(deal.hits.join(' / '))}</i>\n` : '';
  const source = feedLabel || (deal.feed ? String(deal.feed).replace(/^https?:\/\/(www\.)?/, '').split('/')[0] : '');
  return [
    `🔥 <b>特价情报</b>${source ? ` · ${esc(source)}` : ''}`,
    `<b>${esc(deal.title)}</b>`,
    hits.trimEnd(),
    `${age}<a href="${escAttr(deal.link)}">查看详情</a>`,
  ]
    .filter((x) => x !== '')
    .join('\n');
}

export function money(amount, currency = 'EUR') {
  if (amount == null) return '—';
  const symbol = { EUR: '€', USD: '$', CNY: '¥', GBP: '£' }[currency];
  const n = Math.round(Number(amount));
  return symbol ? `${symbol}${n}` : `${n} ${currency}`;
}

export function skyscannerUrl(origin, destination, departDate, returnDate) {
  const ymd = (d) => (d ? d.slice(2, 4) + d.slice(5, 7) + d.slice(8, 10) : '');
  const o = origin.toLowerCase();
  const d = destination.toLowerCase();
  if (returnDate) {
    return `https://www.skyscanner.de/transport/fluge/${o}/${d}/${ymd(departDate)}/${ymd(returnDate)}/?adults=1`;
  }
  return `https://www.skyscanner.de/transport/fluge/${o}/${d}/${ymd(departDate)}/?adults=1`;
}

function segmentLine(seg) {
  const fn = esc(seg.flightNumber);
  const route = `${esc(seg.from)}→${esc(seg.to)}`;
  const dep = toDateStr(seg.depart);
  const arr = toDateStr(seg.arrive);
  const dm = `${+dep.slice(5, 7)}/${+dep.slice(8, 10)}`;
  // 跨天时把到达日期也标出来，否则 16:30→06:25 会被误读成同一天
  const arrTag = arr && arr !== dep ? `${+arr.slice(5, 7)}/${+arr.slice(8, 10)} ` : '';
  return `${fn} ${route} ${dm} ${hhmm(seg.depart)}→${arrTag}${hhmm(seg.arrive)}`;
}

export function formatItinerary(it, index, { profile, delta } = {}) {
  const lh = it.longHaul;
  const out = lh.outbound;
  const back = lh.inbound;
  const cur = it.currency;
  const lines = [];

  const oneWay = !it.returnDate;
  const title = oneWay
    ? `${md(it.departDate)} ${weekdayCn(it.departDate)} · 单程`
    : `${md(it.departDate)} ${weekdayCn(it.departDate)} → ${md(it.returnDate)} ${weekdayCn(it.returnDate)}`;
  const deltaTxt =
    delta == null
      ? ''
      : delta < 0
        ? ` <b>↓${money(Math.abs(delta), cur)}</b>`
        : delta > 0
          ? ` ↑${money(delta, cur)}`
          : ' =';
  lines.push(`<b>${index + 1}. ${title} · 合计 ${money(it.totalPrice, cur)}</b>${deltaTxt}`);

  const stopTxt = out.stops === 0 ? '直飞' : `${out.stops}次中转`;
  const viaCodes = out.segments.map((s) => s.to).filter(Boolean).slice(0, -1);
  const viaTxt = out.stops > 0 && viaCodes.length ? `·${viaCodes.join('/')}` : '';
  lines.push(`✈️ 往返 ${esc(lh.carrierName || lh.carrier)} ${stopTxt}${viaTxt} · ${money(lh.price.amount, cur)}`);
  lines.push(`   去程 ${fmtDuration(out.durationMinutes)}`);
  for (const seg of out.segments) lines.push(`   ${segmentLine(seg)}`);

  if (it.connection) {
    const c = it.connection;
    const co = c.outbound;
    lines.push(
      `🛫 衔接 ${esc(c.carrierName || c.carrier)} ${co.stops === 0 ? '直飞' : `${co.stops}次中转`} ${fmtDuration(co.durationMinutes)} · ${money(c.price.amount, cur)}`,
    );
    lines.push(`   ${segmentLine(co.segments[0])}`);
    const wait = `${fmtWait(it.waitMinutes)}${it.overnight ? '（跨夜，需在北京住宿）' : ''}`;
    lines.push(`   ↳ 北京中转等待 ${wait}`);
  } else if (it.noConnectionNeeded) {
    // 目的地就是终点，不需要国内段
  } else {
    lines.push(`🛫 ${esc(profile?.destination || '中转点')}→${esc(profile?.final || '终点')}：无满足条件的衔接（可自行购票）`);
  }

  if (back) {
    lines.push(`↩️ 回程 ${esc(lh.carrierName || lh.carrier)} ${back.stops === 0 ? '直飞' : `${back.stops}次中转`} ${fmtDuration(back.durationMinutes)}`);
    for (const seg of back.segments) lines.push(`   ${segmentLine(seg)}`);
  } else if (!oneWay) {
    lines.push('↩️ 回程：与去程同一往返订单（总价已含），具体航班在链接里选');
  }

  if (it.note) lines.push(`⚠️ ${esc(it.note)}`);

  const link = skyscannerUrl(it.origin || profile.origin, profile.destination, it.departDate, it.returnDate);
  lines.push(`🔗 <a href="${link}">Skyscanner 比价</a>`);
  return lines.join('\n');
}

export function formatStopover(plan, { profile } = {}) {
  if (!plan) return '';
  const lines = [];
  lines.push(`🛬 <b>方案 B：${esc(plan.city)} 停留 ${plan.nights} 晚</b>`);
  if (plan.error) {
    lines.push(`⚠️ ${esc(plan.error)}`);
    return lines.join('\n');
  }
  for (const leg of plan.legs) {
    const b = leg.best.outbound;
    const d = toDateStr(b.departAt);
    const st = b.stops === 0 ? '直飞' : `${b.stops}次中转`;
    lines.push(
      `· ${esc(leg.label)} ${d.slice(5).replace('-', '/')} ${esc(b.segments.map((s) => s.flightNumber).join('+'))} ${st} ${fmtDuration(b.durationMinutes)} · ${money(leg.best.price.amount, leg.best.price.currency)}`,
    );
  }
  lines.push(`合计 <b>${money(plan.totalPrice, plan.currency)}</b>（三段单程，需自行衔接）`);
  return lines.join('\n');
}

export function formatWatch(watches) {
  if (!watches?.length) return '';
  return watches
    .map((w) => {
      if (w.error) return `⚠️ 关注航班 ${esc(w.flight)}：查询失败`;
      return w.found
        ? `✅ <b>关注航班已上架</b>：${esc(w.flight)} ${esc(w.from)}→${esc(w.to)} ${w.date} ${w.price != null ? money(w.price) : ''}`
        : `⏳ 关注航班 ${esc(w.flight)}（${esc(w.from)}→${esc(w.to)}）：${w.date} 还没排表`;
    })
    .join('\n');
}

/** 出发窗口整段过去后的提示（推送暂停，改完日期自动恢复） */
export function formatExpired(profile, { today, paused = false } = {}) {
  const from = addDays(today, 14);
  const lines = [
    `⏰ 你的出发窗口 ${profile.windowStart} ~ ${profile.windowEnd} 已经过去${paused ? '，每日推送先暂停' : '，没法查询'}。`,
    `改个日期就会自动恢复，例如：\n/range ${from} ${addDays(from, 20)}\n或直接说「${+from.slice(5, 7)}月${+from.slice(8, 10)}日出发」`,
  ];
  if (!profile.oneWay && profile.returnStart) {
    lines.push(`返回窗口目前是 ${profile.returnStart} ~ ${profile.returnEnd}，记得用 /return 一起改（/return off 取消）。`);
  }
  return lines.join('\n');
}

export function formatDigest(digest, { tz = 'Europe/Berlin', deltas = {} } = {}) {
  const p = digest.profile;
  const head = [
    `✈️ <b>${esc(p.origins?.length > 1 ? p.origins.join(' / ') : p.origin)} → ${esc(p.destination)}${p.final ? ' → ' + esc(p.final) : ''}</b>`,
    `出发窗口 ${p.windowStart} ~ ${p.windowEnd}` +
      (p.departWeekdays?.length ? `（偏好 ${weekdayLabel(p.departWeekdays)}）` : '') +
      (p.oneWay
        ? ' · 单程'
        : p.returnStart
          ? ` · 返回窗口 ${p.returnStart} ~ ${p.returnEnd}`
          : ` · 行程 ${p.tripDays - p.tripTolerance}–${p.tripDays + p.tripTolerance} 天`) +
      ` · ${p.adults} 成人`,
    `更新 ${digest.generatedAt.replace('T', ' ')} (${tz}) · 数据源 ${esc(digest.provider)}` +
      (p.sortBy === 'time' ? ' · 按「直飞/时长」排序' : p.sortBy === 'price' ? ' · 按价格排序' : ''),
  ];
  if (p.maxPrice) head.push(`预算上限 ${money(p.maxPrice, p.currency)}`);
  if (digest.source === 'sampling') head.push('<i>（供应商无价格日历，已按日采样）</i>');

  if (!digest.itineraries.length) {
    head.push('', '😕 本次没有符合条件的结果。试试 /range 放宽日期、/budget 提高预算、或关闭直飞限制。');
    return head.join('\n');
  }

  const body = digest.itineraries.map((it, i) =>
    formatItinerary(it, i, { profile: p, delta: deltas[quoteKey(it)] ?? null }),
  );

  if (digest.stopover) body.push(formatStopover(digest.stopover, { profile: p }));
  if (digest.watches?.length) body.unshift(formatWatch(digest.watches));

  const foot = ['', '— 指令：/digest 重新查询 · /status 当前设置 · /help 全部指令 —'];
  if (digest.notes?.length) foot.unshift(`ℹ️ ${digest.notes.slice(0, 3).map(esc).join('；')}`);

  return [head.join('\n'), ...body, foot.join('\n')].join('\n\n');
}

// 只列固定额度的源；skyscanner 的上限取决于 RapidAPI 档位（20 / 10600 / …），不写死
const MONTHLY_LIMIT = { serpapi: 250 };

export function formatStatus(profile, { subscribed, tz, digest, quota = null, providerName = '' }) {
  return [
    '⚙️ <b>当前设置</b>',
    `航线：${esc(profile.origins?.length > 1 ? profile.origins.join(' / ') : profile.origin)} → ${esc(profile.destination)}${profile.final ? ' → ' + esc(profile.final) : '（无接续）'}`,
    `出发窗口：${profile.windowStart} ~ ${profile.windowEnd}`,
    `出发偏好：${weekdayLabel(profile.departWeekdays)}`,
    `排序方式：${{ score: '综合性价比', time: '直飞/时长短优先', price: '最便宜' }[profile.sortBy || 'score']}`,
    `返回窗口：${profile.returnStart ? `${profile.returnStart} ~ ${profile.returnEnd}` : '不限（按停留天数推算）'}`,
    `总行程：${profile.tripDays - profile.tripTolerance}–${profile.tripDays + profile.tripTolerance} 天`,
    `直飞限制：${profile.directOnly ? '仅直飞' : '允许中转'}`,
    `预算上限：${profile.maxPrice ? money(profile.maxPrice, profile.currency) : '不限'}`,
    `最短衔接：${profile.minConnectionMinutes} 分钟`,
    `每日推送：${String(digest.hour).padStart(2, '0')}:${String(digest.minute).padStart(2, '0')} (${tz})`,
    ...(providerName ? [`数据源：${providerName}`] : []),
    ...(quota
      ? Object.entries(quota).map(([name, q]) => {
          const limit = MONTHLY_LIMIT[name];
          const used = limit ? ` / ${limit}` : '';
          const pct = limit ? `（${Math.round((q.month / limit) * 100)}%）` : '';
          return `配额 ${name}：今日 ${q.today} 次 · 本月 ${q.month}${used}${pct}`;
        })
      : []),
    `订阅状态：${subscribed ? '✅ 已订阅' : '⏸ 未订阅'}`,
  ].join('\n');
}

export const HELP = [
  '🤖 <b>航班助手指令</b>',
  '/digest — 立即跑一次，列出 Top N 方案',
  '/ai &lt;一句话&gt; — 强制用 AI 解析（也可回复某条消息发 /ai）',
  '/deals — 看最近的特价情报（/deals off 关闭）',
  '/status — 查看当前设置',
  '/range 2027-01-10 2027-02-25 — 改日期窗口',
  '/days 28-30 — 总行程天数范围（也可 /days 29）',
  '/budget 700 — 预算上限，/budget 0 取消',
  '/direct on|off — 是否只看到直飞',
  '/top 5 — 每次列几条',
  '/conn 120 — 北京最短衔接分钟数',
  '/subscribe /unsubscribe — 订阅/停止每日推送',
  '/stop — 同 /unsubscribe',
  '',
  '也可以直接说人话，例如：',
  '「1月10日出发待29天，预算700」',
  '「慕尼黑飞北京再到烟台，2月1号出发」',
  '「1月5到15号出发，2月5到15号回」',
  '「这周最便宜的是哪天」',
  '「直飞有哪些」',
  '',
  '推送里每个方案都带 Skyscanner 深链，点开即可下单比价。',
].join('\n');

