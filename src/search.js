import { addDays, addMinutes, diffDays, eachDate, localNow, minutesBetween, shortId, toDateStr } from './util.js';
import { inArrivalWindow } from './parse-time.js';
import { weekdayLabel, weekdayNum } from './parse-dates.js';
import { mapLimit } from './util.js';

/** PEK->YNT 衔接航班按日期缓存，避免重复请求 */
class ConnectionPool {
  constructor(provider, profile) {
    this.provider = provider;
    this.profile = profile;
    this.cache = new Map();
  }

  async get(date) {
    if (this.cache.has(date)) return this.cache.get(date);
    let list = [];
    try {
      list = (await this.provider.searchConnections(this.profile, { date })) || [];
    } catch (err) {
      list = [];
      this.lastError = err.message;
    }
    this.cache.set(date, list);
    return list;
  }
}

function hasReturnWindow(profile) {
  if (profile.oneWay) return false;
  return Boolean(profile.returnStart && profile.returnEnd);
}

/** 出发窗口是否已经整段过去（今天之前就结束了） */
export function isWindowExpired(profile, today = localNow(profile.tzName || 'Europe/Berlin').date) {
  return Boolean(profile.windowEnd) && profile.windowEnd < today;
}

/** 出发日 + 停留天数 得到的返回日，再夹进 [returnStart, returnEnd] */
function resolveReturnDate(profile, departDate) {
  if (profile.oneWay) return null; // 单程
  const base = addDays(departDate, profile.tripDays);
  if (!hasReturnWindow(profile)) return base;
  const lo = profile.returnStart;
  const hi = profile.returnEnd;
  if (base >= lo && base <= hi) return base;
  const clamped = base < lo ? lo : hi;
  return clamped > departDate ? clamped : addDays(departDate, 1);
}

function scoreItinerary(x) {
  const lh = x.longHaul.outbound;
  let s = x.totalPrice;
  s += lh.stops * 45;
  s += Math.max(0, lh.durationMinutes - 600) * 0.06; // 长途绕飞惩罚
  if (x.connection) {
    s += Math.max(0, (x.waitMinutes ?? 0) - 300) * 0.05;
    if (x.overnight) s += 35;
  } else if (!x.noConnectionNeeded) {
    s += 70; // 需要接续但没查到，重罚
  }
  return Math.round(s * 10) / 10;
}

function attachConnection(offer, conn) {
  const lh = offer.outbound;
  const waitMinutes = minutesBetween(conn.outbound.departAt, lh.arriveAt);
  const overnight = toDateStr(conn.outbound.departAt) !== toDateStr(lh.arriveAt);
  const totalPrice = Math.round((offer.price.amount + conn.price.amount) * 100) / 100;
  const result = {
    id: shortId(`${offer.id}|${conn.id}`),
    departDate: toDateStr(lh.departAt),
    returnDate: toDateStr(offer.inbound?.departAt),
    longHaul: offer,
    connection: conn,
    waitMinutes,
    overnight,
    totalPrice,
    currency: offer.price.currency,
  };
  result.score = scoreItinerary(result);
  return result;
}

async function combine(offer, pool, profile, needConnection = true) {
  const lh = offer.outbound;
  const arrDate = toDateStr(lh.arriveAt);

  if (!needConnection) {
    const solo = {
      id: shortId(`${offer.id}|solo`),
      departDate: toDateStr(lh.departAt),
      returnDate: toDateStr(offer.inbound?.departAt),
      longHaul: offer,
      connection: null,
      waitMinutes: null,
      overnight: false,
      totalPrice: Math.round(offer.price.amount * 100) / 100,
      currency: offer.price.currency,
      noConnectionNeeded: true,
      note: `已到达目的地 ${profile.destination}（无需国内接续）`,
    };
    solo.score = scoreItinerary(solo);
    return solo;
  }
  const minDep = addMinutes(lh.arriveAt, profile.minConnectionMinutes);
  const maxDep = addMinutes(lh.arriveAt, profile.maxConnectionHours * 60);

  const [list0, list1] = await Promise.all([pool.get(arrDate), pool.get(addDays(arrDate, 1))]);
  for (const list of [list0, list1]) {
    const feasible = list
      .filter((c) => c.outbound?.departAt && c.outbound.departAt >= minDep && c.outbound.departAt <= maxDep)
      .map((c) => {
        const wait = minutesBetween(c.outbound.departAt, lh.arriveAt);
        // 别选「最便宜但等 11 小时」的：等待超过 3 小时开始加权扣分
        const cost = c.price.amount + Math.max(0, (wait ?? 0) - 180) * 0.06;
        return { c, cost };
      })
      .sort((a, b) => a.cost - b.cost);
    if (feasible.length) return attachConnection(offer, feasible[0].c);
  }

  const bare = {
    id: shortId(`${offer.id}|none`),
    departDate: toDateStr(lh.departAt),
    returnDate: toDateStr(offer.inbound?.departAt),
    longHaul: offer,
    connection: null,
    waitMinutes: null,
    overnight: false,
    totalPrice: Math.round(offer.price.amount * 100) / 100,
    currency: offer.price.currency,
    note: `当日无满足最短衔接时间的 ${profile.destination}→${profile.final} 航班，需自行安排`,
  };
  bare.score = scoreItinerary(bare);
  return bare;
}

/** 窗口内符合星期偏好的日期；没设偏好返回空数组（最多看一年，防止超长窗口） */
function preferredDates(profile) {
  const pref = profile.departWeekdays || [];
  if (!pref.length) return [];
  const yearOut = addDays(profile.windowStart, 366);
  const end = profile.windowEnd < yearOut ? profile.windowEnd : yearOut;
  return eachDate(profile.windowStart, end).filter((d) => pref.includes(weekdayNum(d)));
}

/** 从列表里均匀挑 n 个；seed（几号）每天不同，几天下来能轮换覆盖到不同日期 */
function spreadPick(list, n, seed) {
  if (list.length <= n) return list;
  const turns = Math.ceil(list.length / n);
  const offset = seed % turns;
  return Array.from({ length: n }, (_, i) => list[Math.floor(((i * turns + offset) * list.length) / (n * turns))]);
}

async function sampleCandidates(roundTrips, profile, { log }) {
  const out = [];
  // 窗口很短时（例如「月底」只有 7 天），把采样间隔压小，否则可能只查一天
  const windowLen = diffDays(profile.windowEnd, profile.windowStart) + 1;
  const wanted = Math.max(1, Math.min(profile.candidateDates || 3, windowLen));
  const step = Math.max(1, Math.min(profile.dateStep, Math.floor(windowLen / wanted) || 1));
  // 按「今天是几号」轮换采样相位：一周下来能把不同星期几都覆盖一遍，
  // 否则每次日报都只查同一个星期几（比如全是周二）
  const today = localNow(profile.tzName || 'Europe/Berlin').date;
  const dayOfMonth = Number(today.slice(8, 10));
  let dates = eachDate(addDays(profile.windowStart, dayOfMonth % step), profile.windowEnd, step);
  // 有星期偏好就只在符合的日期里采样（查询次数不变）。间隔 7 天的等距采样永远落在同一个星期几，
  // 事后再过滤的话，偏好的那几天根本没被查过
  const preferred = preferredDates(profile);
  if (preferred.length) dates = spreadPick(preferred, dates.length, dayOfMonth);
  // 并发 3 个日期，别把 21 天串行查完
  const queue = [...dates];
  const worker = async () => {
    while (queue.length) {
      const d = queue.shift();
      const returnDate = resolveReturnDate(profile, d);
      try {
        const offers = (await roundTrips(d, returnDate)) || [];
        const cheapest = offers.sort((a, b) => a.price.amount - b.price.amount)[0];
        if (cheapest) {
          out.push({ departDate: d, returnDate, price: cheapest.price.amount, currency: cheapest.price.currency });
        }
        log?.(`sampled ${d} -> ${cheapest ? cheapest.price.amount : 'n/a'}`);
      } catch (err) {
        log?.(`sample ${d} failed: ${err.message}`);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(3, dates.length) }, worker));
  return out;
}

export async function buildDigest(provider, profile, { log = () => {}, now } = {}) {
  const notes = [];
  const startedAt = Date.now();
  const nowLocal = now || localNow(profile.tzName || 'Europe/Berlin');
  const today = nowLocal.date;
  if (isWindowExpired(profile, today)) {
    const err = new Error(`出发窗口 ${profile.windowStart} ~ ${profile.windowEnd} 已经过去，请先改日期`);
    err.code = 'WINDOW_EXPIRED';
    throw err;
  }
  // 窗口起点已过期时自动向前纠正，避免拿过去的日期去查（供应商会报错或返回空）
  const windowStart = profile.windowStart < today ? today : profile.windowStart;
  if (profile.oneWay) notes.push('单程（不需要回程）');
  else if (hasReturnWindow(profile)) {
    notes.push(`返回区间 ${profile.returnStart} ~ ${profile.returnEnd}`);
  }
  if (windowStart !== profile.windowStart) {
    notes.push(`窗口起点 ${profile.windowStart} 已过去，已自动从 ${today} 起算`);
  }
  const activeProfile = { ...profile, windowStart };

  // 同一个 digest 内，同一对日期只向供应商请求一次
  // （采样阶段已经查过的日期，下面挑候选时直接复用，能省掉一半调用）
  const rtCache = new Map();
  const roundTrips = async (departDate, returnDate) => {
    const key = `${departDate}|${returnDate}`;
    if (!rtCache.has(key)) {
      rtCache.set(key, (await provider.searchRoundTrips(activeProfile, { departDate, returnDate })) || []);
    }
    return rtCache.get(key);
  };

  let candidates = [];
  let source = 'range';

  if (typeof provider.findCheapestDates === 'function') {
    try {
      candidates = (await provider.findCheapestDates(activeProfile)) || [];
    } catch (err) {
      notes.push(`价格日历查询失败（${err.message}），改为逐日采样`);
      candidates = [];
    }
  }
  if (!candidates.length) {
    source = 'sampling';
    candidates = await sampleCandidates(roundTrips, activeProfile, { log });
  }

  candidates = candidates
    .filter((c) => c.departDate && c.departDate >= activeProfile.windowStart && c.departDate <= activeProfile.windowEnd)
    .sort((a, b) => a.price - b.price);

  // 星期偏好（例如「周三到周五出发」）：只保留符合条件的日期
  const prefDays = activeProfile.departWeekdays || [];
  if (prefDays.length) {
    const label = weekdayLabel(prefDays);
    const matches = (c) => prefDays.includes(weekdayNum(c.departDate));
    const available = preferredDates(activeProfile).length > 0; // 窗口里到底有没有这些星期几
    if (available && source === 'range' && candidates.length && !candidates.some(matches)) {
      // 价格日历只缓存了别的日子：专门去查一次偏好的日期
      const sampled = await sampleCandidates(roundTrips, activeProfile, { log });
      if (sampled.length) {
        source = 'sampling';
        candidates = sampled.sort((a, b) => a.price - b.price);
      }
    } else if (available && source === 'sampling' && !candidates.length) {
      // 偏好的日期全都没票：退回普通采样，总比空手而归强
      candidates = (await sampleCandidates(roundTrips, { ...activeProfile, departWeekdays: [] }, { log })).sort(
        (a, b) => a.price - b.price,
      );
    }
    const keep = candidates.filter(matches);
    if (keep.length) {
      if (keep.length < candidates.length) {
        notes.push(`按出发星期偏好「${label}」过滤掉 ${candidates.length - keep.length} 个日期`);
      }
      candidates = keep;
    } else if (!available) {
      notes.push(`窗口内没有「${label}」的日期，已忽略该偏好`);
    } else if (candidates.length) {
      notes.push(`抽查的「${label}」没有查到航班，下面是其他日期`);
    }
  }

  // 同一出发日期只留最便宜的一条，再取前 N 个日期
  const seenDates = new Set();
  const picks = [];
  for (const c of candidates) {
    if (seenDates.has(c.departDate)) continue;
    seenDates.add(c.departDate);
    picks.push(c);
    if (picks.length >= profile.candidateDates) break;
  }

  if (!picks.length && source === 'range') {
    source = 'sampling';
    notes.push('价格日历在窗口内没有数据，改为逐日采样');
    candidates = (await sampleCandidates(roundTrips, activeProfile, { log })).filter(
      (c) => c.departDate >= activeProfile.windowStart && c.departDate <= activeProfile.windowEnd,
    );
    for (const c of candidates) {
      if (seenDates.has(c.departDate)) continue;
      seenDates.add(c.departDate);
      picks.push(c);
      if (picks.length >= activeProfile.candidateDates) break;
    }
  }

  if (!picks.length) {
    const err = new Error('没有找到任何候选航班（检查日期窗口 / API key / 配额；若用的是缓存型数据源如 travelpayouts，太远或冷门的日期可能完全没有缓存数据）');
    err.notes = notes;
    throw err;
  }

  // 有到达时间限制时，多取几条候选来筛（同一份响应里多取，不额外消耗配额）
  const hasArrivalLimit = Boolean(activeProfile.arriveAfter || activeProfile.arriveBefore);
  const perDate = hasArrivalLimit ? Math.max(activeProfile.offersPerDate, 8) : activeProfile.offersPerDate;

  const needConnection = Boolean(activeProfile.final) && String(activeProfile.final).toUpperCase() !== String(activeProfile.destination).toUpperCase();
  const pool = new ConnectionPool(provider, activeProfile);
  let itineraries = [];

  const pickResults = await mapLimit(picks, 3, async (pick) => {
    const out = [];
    const returnDate = activeProfile.oneWay
      ? null
      : hasReturnWindow(activeProfile)
        ? resolveReturnDate(activeProfile, pick.departDate)
        : pick.returnDate || addDays(pick.departDate, activeProfile.tripDays);
    let offers = [];
    // 抓取型数据源偶尔会返回空/超时，重试一次再下结论
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        offers = (await roundTrips(pick.departDate, returnDate)) || [];
        if (offers.length) break;
      } catch (err) {
        if (attempt === 1) {
          notes.push(`${pick.departDate} 往返查询失败：${err.message}`);
          return out;
        }
      }
      if (attempt === 0) await new Promise((r) => setTimeout(r, 1500));
    }
    const valid = offers.filter((o) => o.outbound?.departAt && o.outbound?.arriveAt).sort((a, b) => a.price.amount - b.price.amount);
    offers = valid.filter((o) => !activeProfile.directOnly || o.outbound.stops === 0);

    if (!offers.length) {
      // 要直飞但这天没有直飞：别只说「无可用」，把最便宜的中转价报出来
      if (activeProfile.directOnly && valid.length) {
        notes.push(`${pick.departDate} 无直飞（最便宜中转 €${Math.round(valid[0].price.amount)}）`);
      } else {
        notes.push(`${pick.departDate} 无可用往返航班`);
      }
      return out;
    }

    // 取候选时也要跟着排序方式走，否则「时长优先」永远只看得到最便宜的慢航班
    if ((activeProfile.sortBy || 'score') === 'time') {
      offers = [...offers].sort(
        (a, b) =>
          (a.outbound.stops ?? 0) - (b.outbound.stops ?? 0) ||
          (a.outbound.durationMinutes ?? 9999) - (b.outbound.durationMinutes ?? 9999) ||
          a.price.amount - b.price.amount,
      );
    }
    for (const offer of offers.slice(0, perDate * 2)) {
      const combined = await combine(offer, pool, activeProfile, needConnection);
      combined.returnDate = combined.returnDate || returnDate; // SerpAPI 首次响应只给去程段
      if (activeProfile.maxPrice && combined.totalPrice > activeProfile.maxPrice) continue;
      out.push(combined);
      if (out.length >= perDate) break;
    }
    return out;
  });
  itineraries.push(...pickResults.flat());

  if (pool.lastError) notes.push(`衔接航班查询出错：${pool.lastError}`);

  // 到达时间窗口过滤：以「最后一段的到达时间」为准（有衔接就看你到烟台的时间）
  const arrWindow = { after: activeProfile.arriveAfter, before: activeProfile.arriveBefore };
  if (arrWindow.after || arrWindow.before) {
    const arrivalOf = (x) => (x.connection ? x.connection.outbound.arriveAt : x.longHaul.outbound.arriveAt);
    const kept = itineraries.filter((x) => inArrivalWindow(arrivalOf(x), arrWindow));
    const bound = `${arrWindow.after ?? '—'} ~ ${arrWindow.before ?? '—'}`;
    if (kept.length) {
      if (kept.length < itineraries.length) notes.push(`按到达时间 ${bound} 过滤掉 ${itineraries.length - kept.length} 条`);
      itineraries = kept;
    } else {
      notes.push(`没有航班在 ${bound} 到达，下面是最接近的报价`);
    }
  }

  // 去除重复：同一组航班（去程+回程航班号、同日期）只留最便宜的那条
  const bestByKey = new Map();
  for (const x of itineraries) {
    const key = `${x.departDate}|${x.returnDate}|${x.longHaul.outbound.segments.map((sg) => sg.flightNumber).join('+')}|${(x.longHaul.inbound?.segments || []).map((sg) => sg.flightNumber).join('+')}`;
    const prev = bestByKey.get(key);
    if (!prev || x.totalPrice < prev.totalPrice) bestByKey.set(key, x);
  }
  itineraries = [...bestByKey.values()];

  itineraries = sortItineraries(itineraries, activeProfile.sortBy).slice(0, activeProfile.topN);
  // 记住这条是从哪个出发地查出来的：多出发地合并后，链接要指向各自的出发地
  for (const x of itineraries) x.origin = activeProfile.origin;

  const local = nowLocal;

  return {
    generatedAt: `${local.date}T${local.time}`,
    provider: provider.name,
    profile: activeProfile,
    source,
    candidatesChecked: candidates.length,
    datesConsidered: picks.map((p) => p.departDate),
    itineraries,
    notes,
    elapsedMs: Date.now() - startedAt,
  };
}

/** 按用户选的方式排序（返回新数组）：time=直飞优先、时长次之、价格最后；price=最便宜；score=综合 */
export function sortItineraries(list, sortBy = 'score') {
  const dur = (x) => x.longHaul.outbound.durationMinutes ?? 9999;
  const stops = (x) => x.longHaul.outbound.stops ?? 0;
  return [...list].sort((a, b) => {
    if (sortBy === 'time') {
      return stops(a) - stops(b) || dur(a) - dur(b) || a.totalPrice - b.totalPrice;
    }
    if (sortBy === 'price') {
      return a.totalPrice - b.totalPrice || stops(a) - stops(b);
    }
    return a.score - b.score || a.totalPrice - b.totalPrice;
  });
}

export function quoteKey(itinerary) {
  const seg = itinerary.longHaul.outbound.segments[0];
  return `${itinerary.departDate}|${itinerary.returnDate}|${seg.flightNumber}|${itinerary.connection?.outbound?.segments?.[0]?.flightNumber || 'none'}`;
}

/** 清迈停留方案：出发地 → 停留城市（住 N 晚）→ 目的地 → 回出发地 */
export async function buildStopoverPlan(provider, profile, { departDate, returnDate, origin, log = () => {} } = {}) {
  const st = profile.stopover;
  if (!st?.city) return null;
  const nights = Number(st.nights) || 3;
  const mid = addDays(departDate, nights);
  const legs = [
    { label: `${origin}→${st.city}`, from: origin, to: st.city, departDate },
    { label: `${st.city}→${profile.destination}`, from: st.city, to: profile.destination, departDate: mid },
    { label: `${profile.destination}→${origin}`, from: profile.destination, to: origin, departDate: returnDate },
  ];
  const results = [];
  for (const leg of legs) {
    let offers = [];
    // 每一段都要用自己的出发/到达城市（不能复用 profile 的 origin/destination）
    const legProfile = { ...profile, origin: leg.from, destination: leg.to, oneWay: true, final: '', sortBy: 'time' };
    try {
      offers = (await provider.searchRoundTrips(legProfile, { departDate: leg.departDate, returnDate: null })) || [];
    } catch (err) {
      log(`[stopover] ${leg.label} 查询失败: ${err.message}`);
      return { city: st.city, nights, origin, error: `${leg.label} 查询失败`, legs: [] };
    }
    if (!offers.length) return { city: st.city, nights, origin, error: `${leg.label} 无航班`, legs: [] };
    offers.sort(
      (a, b) =>
        (a.outbound.stops ?? 0) - (b.outbound.stops ?? 0) ||
        (a.outbound.durationMinutes ?? 9999) - (b.outbound.durationMinutes ?? 9999) ||
        a.price.amount - b.price.amount,
    );
    results.push({ ...leg, best: offers[0] });
  }
  const total = results.reduce((s, r) => s + r.best.price.amount, 0);
  return {
    city: st.city,
    nights,
    origin,
    departDate,
    returnDate,
    legs: results,
    totalPrice: Math.round(total),
    currency: results[0].best.price.currency,
  };
}

/** 关注指定航班号是否已上架（例如 VZ3759 BKK→HKT） */
export async function checkWatchedFlights(provider, profile, { log = () => {} } = {}) {
  const watches = profile.watchFlights || [];
  if (!watches.length) return [];
  const out = [];
  for (const w of watches) {
    const date = profile.windowStart;
    try {
      const offers =
        (await provider.searchRoundTrips(
          { ...profile, origin: w.from, destination: w.to, oneWay: true, final: '' },
          { departDate: date, returnDate: null },
        )) || [];
      const hit = offers.filter((o) =>
        o.outbound.segments.some((s) => String(s.flightNumber).toUpperCase() === String(w.flight).toUpperCase()),
      );
      out.push({
        ...w,
        date,
        found: hit.length > 0,
        price: hit[0]?.price?.amount ?? null,
      });
    } catch (err) {
      log(`[watch] ${w.flight} 查询失败: ${err.message}`);
      out.push({ ...w, date, error: err.message });
    }
  }
  return out;
}
