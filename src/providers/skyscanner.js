// Skyscanner 实时数据源：通过 RapidAPI 上的 Sky Scrapper（apiheya）代理。
// 文档接口（2026-11 实测页面）：
//   GET /api/v1/flights/searchAirport?query=BER          -> skyId / entityId
//   GET /api/v1/flights/getPriceCalendar?originSkyId=..  -> 价格日历
//   GET /api/v2/flights/searchFlights?...                -> 报价（可能 incomplete，需要轮询）
//   GET /api/v2/flights/searchIncomplete?sessionId=..     -> 补齐结果
// 计价：BASIC 免费 20 次/月；PRO $9.99/月 10,600 次；ULTRA $49/月 55,000 次。
import fs from 'node:fs';
import path from 'node:path';
import { addDays, sleep, toDateStr } from '../util.js';
import { buildItinerary } from './offer.js';
import { skyscannerUrl } from './mock.js';

const num = (v) => {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (v && typeof v === 'object') return num(v.raw ?? v.amount ?? v.total ?? v.value ?? v.price);
  const n = parseFloat(String(v ?? '').replace(/[^\d.-]/g, ''));
  return Number.isFinite(n) ? n : null;
};

const codeOf = (p) =>
  (typeof p === 'string' ? p : p?.displayCode || p?.skyCode || p?.code || p?.iata || p?.flightPlaceId || null)?.toUpperCase?.() ||
  null;

const carrierCode = (c) =>
  (typeof c === 'string' ? c : c?.alternateId || c?.code || c?.iata || c?.id || null)?.toUpperCase?.() || null;

const iso = (v) => (v ? String(v).slice(0, 16).replace(' ', 'T') : null);

function toItinerary(leg) {
  const segments = (leg?.segments || []).map((s) => {
    const code = carrierCode(s.marketingCarrier) || carrierCode(s.operatingCarrier);
    const fno = String(s.flightNumber ?? '').replace(/\s+/g, '');
    return {
      carrier: code,
      carrierName: s.marketingCarrier?.name || s.operatingCarrier?.name || code,
      flightNumber: fno ? (fno.toUpperCase().startsWith(code) ? fno : `${code}${fno}`) : code,
      from: codeOf(s.origin),
      to: codeOf(s.destination),
      depart: iso(s.departure),
      arrive: iso(s.arrival),
      durationMinutes: num(s.durationInMinutes ?? s.duration),
    };
  });
  return buildItinerary(segments, { durationMinutes: num(leg?.durationInMinutes ?? leg?.duration) });
}

function pickOfferList(raw) {
  if (Array.isArray(raw)) return raw;
  if (!raw || typeof raw !== 'object') return [];
  const results = raw.results;
  if (results) return Array.isArray(results) ? results : Object.values(results);
  return Object.values(raw).filter((x) => x && typeof x === 'object' && Array.isArray(x.legs));
}

function normalizeOffers(json, profile) {
  // 往返：data.itineraries = [offer...]；单程：data.itineraries.results = [offer...]
  const raw = json?.data?.itineraries ?? json?.itineraries ?? json?.data?.flights ?? [];
  const list = pickOfferList(raw);
  const seen = new Set();
  return list
    .map((it) => {
      const legs = (it?.legs || []).map(toItinerary).filter((l) => l.segments.length);
      const outbound = legs[0];
      const amount = num(it?.price?.raw ?? it?.price?.amount ?? it?.price);
      if (!outbound || amount == null) return null;
      const id = it.id || `${outbound.departAt}-${outbound.segments.map((s) => s.flightNumber).join('+')}`;
      return {
        id,
        carrier: outbound.segments[0].carrier,
        carrierName: outbound.segments[0].carrierName,
        price: { amount, currency: it?.price?.currency || profile.currency },
        outbound,
        inbound: legs[1] || null,
        bookingUrl: skyscannerUrl(
          profile.origin,
          profile.destination,
          toDateStr(outbound.departAt),
          toDateStr(legs[1]?.departAt),
        ),
      };
    })
    .filter(Boolean)
    .filter((o) => {
      if (seen.has(o.id)) return false;
      seen.add(o.id);
      return true;
    });
}

/** 价格日历的形状不稳定，宽松抓取：找「有日期 + 有价格」的对象 */
function parseCalendar(json, currency) {
  const out = new Map();
  const walk = (n, depth = 0) => {
    if (!n || depth > 6) return;
    if (Array.isArray(n)) {
      for (const x of n) walk(x, depth + 1);
      return;
    }
    if (typeof n !== 'object') return;
    const day = n.day || n.date || n.departureDate || n.departDate || n.depart_date;
    const price = num(n.price ?? n.minPrice ?? n.amount);
    if (typeof day === 'string' && /^\d{4}-\d{2}-\d{2}/.test(day) && price != null && price > 0) {
      const d = day.slice(0, 10);
      const prev = out.get(d);
      if (!prev || price < prev.price) {
        out.set(d, { departDate: d, returnDate: n.returnDate || n.return_date || null, price, currency });
      }
      return;
    }
    for (const v of Object.values(n)) walk(v, depth + 1);
  };
  walk(json);
  return [...out.values()];
}

export function createSkyScrapperProvider(cfg, { debug = false, log = () => {}, cacheFile = null } = {}) {
  const base = (cfg.base || 'https://sky-scrapper.p.rapidapi.com').replace(/\/$/, '');
  const host = cfg.host || 'sky-scrapper.p.rapidapi.com';

  let places = {};
  if (cacheFile) {
    try {
      places = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    } catch {
      places = {};
    }
  }

  function savePlaces() {
    if (!cacheFile) return;
    try {
      fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
      fs.writeFileSync(cacheFile, JSON.stringify(places, null, 2));
    } catch (err) {
      log(`place cache 写入失败: ${err.message}`);
    }
  }

  async function api(pathname, params) {
    const url = new URL(base + pathname);
    for (const [k, v] of Object.entries(params || {})) {
      if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
    }
    const res = await fetch(url, {
      headers: {
        'X-RapidAPI-Key': cfg.key,
        'X-RapidAPI-Host': host,
        Accept: 'application/json',
      },
    });
    const text = await res.text();
    if (debug) log(`[skyscanner] ${res.status} ${url.pathname}${url.search} -> ${text.slice(0, 1200)}`);
    if (!res.ok) throw new Error(`SkyScrapper ${res.status}: ${text.slice(0, 300)}`);
    try {
      return JSON.parse(text);
    } catch {
      throw new Error(`SkyScrapper 返回非 JSON：${text.slice(0, 200)}`);
    }
  }

  async function resolvePlace(code) {
    const key = String(code).toUpperCase();
    if (places[key]?.skyId && places[key]?.entityId) return places[key];
    const json = await api('/api/v1/flights/searchAirport', { query: key, locale: 'en-US' });
    const list = json?.data || [];
    // 真实结构：skyId / entityId 在 navigation.relevantFlightParams 里，不在顶层
    const ids = (p) => p?.navigation?.relevantFlightParams || p || {};
    const exact = list.find((p) => String(ids(p).skyId || '').toUpperCase() === key);
    const airport = list.find((p) => p.navigation?.entityType === 'AIRPORT');
    const hit = exact || airport || list[0];
    const rp = ids(hit);
    if (!rp.skyId || !rp.entityId) throw new Error(`找不到机场/城市：${code}`);
    places[key] = {
      skyId: rp.skyId,
      entityId: rp.entityId,
      name: hit.presentation?.suggestionTitle || hit.presentation?.title || key,
    };
    savePlaces();
    return places[key];
  }

  /** v2 接口可能返回 incomplete，需要轮询补齐 */
  async function completeSession(json, params) {
    let data = json;
    for (let i = 0; i < 10; i++) {
      const ctx = data?.data?.context;
      if (!ctx) break;
      if (ctx.status !== 'incomplete') break;
      if (!ctx.sessionId) break;
      await sleep(1500);
      data = await api('/api/v2/flights/searchIncomplete', {
        sessionId: ctx.sessionId,
        currency: params.currency,
        market: params.market,
        countryCode: params.countryCode,
        adults: params.adults,
        cabinClass: params.cabinClass,
      });
    }
    const status = data?.data?.context?.status;
    if (status === 'incomplete') throw new Error('搜索结果未完成（轮询超时）');
    return data;
  }

  async function search(profile, { departDate, returnDate, from, to, market, countryCode }) {
    const [o, d] = await Promise.all([resolvePlace(from), resolvePlace(to)]);
    const params = {
      originSkyId: o.skyId,
      destinationSkyId: d.skyId,
      originEntityId: o.entityId,
      destinationEntityId: d.entityId,
      date: departDate,
      returnDate: returnDate || undefined,
      adults: profile.adults,
      cabinClass: 'economy',
      currency: profile.currency,
      market,
      countryCode,
      sortBy: 'price_low',
    };
    let json = await api('/api/v2/flights/searchFlights', params);
    json = await completeSession(json, params);
    return normalizeOffers(json, { ...profile, origin: from, destination: to });
  }

  return {
    name: 'skyscanner',

    async findCheapestDates(profile) {
      try {
        const [o, d] = await Promise.all([resolvePlace(profile.origin), resolvePlace(profile.destination)]);
        // 一次请求就给整年每日价格（参数必须是 fromDate/toDate，返回 data.flights.days[]）
        const json = await api('/api/v1/flights/getPriceCalendar', {
          originSkyId: o.skyId,
          destinationSkyId: d.skyId,
          fromDate: profile.windowStart,
          toDate: profile.windowEnd,
          currency: profile.currency,
          market: 'de-DE',
          countryCode: 'DE',
        });
        const currency = json?.data?.currency || profile.currency;
        const days = json?.data?.flights?.days || [];
        const fromDays = days
          .filter((x) => x?.day && Number.isFinite(Number(x.price)))
          .map((x) => ({
            departDate: x.day,
            price: Number(x.price),
            currency,
          }));
        const all = fromDays.length ? fromDays : parseCalendar(json, currency);
        return all.filter((x) => x.departDate >= profile.windowStart && x.departDate <= profile.windowEnd);
      } catch (err) {
        log(`价格日历不可用（${err.message}），将逐日采样`);
        return [];
      }
    },

    async searchRoundTrips(profile, { departDate, returnDate }) {
      return search(profile, {
        departDate,
        returnDate,
        from: profile.origin,
        to: profile.destination,
        market: 'de-DE',
        countryCode: 'DE',
      });
    },

    async searchConnections(profile, { date }) {
      return search(profile, {
        departDate: date,
        returnDate: null,
        from: profile.destination,
        to: profile.final,
        market: 'zh-CN',
        countryCode: 'CN',
      });
    },

    /** 诊断用：把三个关键接口各打一次，返回摘要，便于用真 key 校准字段 */
    async probe(profile) {
      const report = { base, host };
      const ber = await resolvePlace('BER');
      const pek = await resolvePlace('PEK');
      report.places = { ber, pek };
      const step = async (name, fn) => {
        try {
          report[name] = await fn();
        } catch (err) {
          report[name] = { error: err.message };
        }
      };
      await step('calendar', () =>
        api('/api/v1/flights/getPriceCalendar', {
          originSkyId: ber.skyId,
          destinationSkyId: pek.skyId,
          fromDate: profile.windowStart || '2027-01-05',
          toDate: profile.windowEnd || '2027-01-25',
          currency: profile.currency || 'EUR',
          market: 'de-DE',
          countryCode: 'DE',
        }),
      );
      await step('flights', () =>
        api('/api/v2/flights/searchFlights', {
          originSkyId: ber.skyId,
          destinationSkyId: pek.skyId,
          originEntityId: ber.entityId,
          destinationEntityId: pek.entityId,
          date: profile.windowStart || '2027-01-05',
          returnDate: addDays(profile.windowStart || '2027-01-05', 29),
          adults: 1,
          cabinClass: 'economy',
          currency: profile.currency || 'EUR',
          market: 'de-DE',
          countryCode: 'DE',
          sortBy: 'price_low',
        }),
      );
      return report;
    },
  };
}

export { parseCalendar, normalizeOffers, toItinerary };
