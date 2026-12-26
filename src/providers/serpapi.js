// SerpAPI 的 Google Flights 引擎：免费档 250 次/月，注册只要邮箱，不用网站、不用卡。
// 文档：https://serpapi.com/google-flights-api
// 优点：每条报价都带机场当地起降时间、航司、航班号、经停机场与时长 → 北京中转时间能精确算
// 缺点：没有「价格日历」接口，所以靠逐日采样（见 search.js 的 dateStep）
import { toDateStr } from '../util.js';
import { buildItinerary } from './offer.js';

const normTime = (v) => (v ? String(v).trim().slice(0, 16).replace(' ', 'T') : null);

function splitNumber(fn) {
  const s = String(fn || '').replace(/\s+/g, '').toUpperCase();
  // 先试 2 位 IATA 代码（QR82），再试 3 位 ICAO（DLH123）
  const m2 = s.match(/^([A-Z0-9]{2})(\d+)$/);
  if (m2) return { carrier: m2[1], number: m2[2] };
  const m3 = s.match(/^([A-Z]{3})(\d+)$/);
  if (m3) return { carrier: m3[1], number: m3[2] };
  const m = s.match(/^([A-Z0-9]{2,3})(\d+)/);
  return m ? { carrier: m[1], number: m[2] } : { carrier: s.slice(0, 2), number: s.slice(2) };
}

/** Google Flights 的往返报价把去程/回程段拼在一个数组里，靠「从目的地起飞的第一个段」切开 */
function splitDirections(segments, destination) {
  const idx = segments.findIndex((s) => (s.departure_airport?.id || '').toUpperCase() === String(destination).toUpperCase());
  if (idx > 0) return [segments.slice(0, idx), segments.slice(idx)];
  return [segments, []];
}

function toItinerary(segments, totalDuration) {
  const mapped = (segments || []).map((s) => {
    const { carrier, number } = splitNumber(s.flight_number);
    return {
      carrier,
      carrierName: s.airline || carrier,
      flightNumber: `${carrier}${number}`,
      from: s.departure_airport?.id || null,
      to: s.arrival_airport?.id || null,
      fromName: s.departure_airport?.name || null,
      toName: s.arrival_airport?.name || null,
      depart: normTime(s.departure_airport?.time),
      arrive: normTime(s.arrival_airport?.time),
      durationMinutes: Number.isFinite(s.duration) ? s.duration : null,
    };
  });
  return buildItinerary(mapped, { durationMinutes: Number.isFinite(totalDuration) ? totalDuration : undefined });
}

function googleFlightsUrl(origin, destination, departDate, returnDate) {
  const q = returnDate
    ? `Flights to ${destination} from ${origin} on ${departDate} through ${returnDate}`
    : `Flights to ${destination} from ${origin} on ${departDate}`;
  return `https://www.google.com/travel/flights?q=${encodeURIComponent(q)}&hl=en`;
}

export function createSerpApiProvider(cfg, { debug = false, log = () => {}, onRequest = () => {} } = {}) {
  const base = (cfg.base || 'https://serpapi.com').replace(/\/$/, '');
  // 配额保护：同样的查询在 TTL 内只打一次真实请求（SerpAPI 免费档 250 次/月）
  const cache = new Map();
  const ttlMs = (Number(cfg.cacheTtlMinutes) || 360) * 60 * 1000;

  async function search(params) {
    const cacheKey = JSON.stringify(params);
    const hit = cache.get(cacheKey);
    if (hit && Date.now() - hit.at < ttlMs) {
      log('[serpapi] 命中缓存，省一次配额');
      return hit.json;
    }
    const url = new URL(`${base}/search.json`);
    for (const [k, v] of Object.entries({ ...params, engine: 'google_flights', api_key: cfg.key })) {
      if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
    }
    const res = await fetch(url, { headers: { Accept: 'application/json' } });
    onRequest(res.status);
    const text = await res.text();
    if (debug) log(`[serpapi] ${res.status} -> ${text.slice(0, 1200)}`);
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      throw new Error(`SerpAPI 返回非 JSON (${res.status})：${text.slice(0, 200)}`);
    }
    if (json.error) throw new Error(`SerpAPI: ${json.error}`);
    if (!res.ok) throw new Error(`SerpAPI ${res.status}: ${text.slice(0, 300)}`);
    cache.set(cacheKey, { at: Date.now(), json });
    return json;
  }

  function toOffers(json, profile, { from, to, returnDate }) {
    const rows = [...(json.best_flights || []), ...(json.other_flights || [])];
    const out = [];
    for (const row of rows) {
      const segments = row.flights || [];
      if (!segments.length) continue;
      const [outSegs, backSegs] = returnDate ? splitDirections(segments, to) : [segments, []];
      const outbound = toItinerary(outSegs, row.total_duration);
      if (!outbound.segments.length) continue;
      const inbound = backSegs.length ? toItinerary(backSegs, null) : null;
      const price = Number(row.price);
      if (!Number.isFinite(price)) continue;
      out.push({
        id: `${outbound.segments.map((s) => s.flightNumber).join('+')}-${toDateStr(outbound.departAt)}`,
        carrier: outbound.segments[0].carrier,
        carrierName: outbound.segments[0].carrierName,
        price: { amount: price, currency: (profile.currency || 'EUR').toUpperCase() },
        outbound,
        inbound,
        bookingUrl: googleFlightsUrl(from, to, toDateStr(outbound.departAt), returnDate),
        priceLevel: json.price_insights?.price_level || null,
        typicalRange: json.price_insights?.typical_price_range || null,
      });
    }
    // 同一组航班可能同时出现在 best_flights 和 other_flights
    const seen = new Set();
    return out
      .sort((a, b) => a.price.amount - b.price.amount)
      .filter((o) => {
        if (seen.has(o.id)) return false;
        seen.add(o.id);
        return true;
      });
  }

  return {
    name: 'serpapi',

    // Google Flights 没有「价格日历」接口，返回 null 让上层退化为逐日采样
    findCheapestDates: null,

    async searchRoundTrips(profile, { departDate, returnDate }) {
      const oneWay = !returnDate;
      const json = await search({
        departure_id: profile.origin,
        arrival_id: profile.destination,
        outbound_date: departDate,
        return_date: oneWay ? undefined : returnDate,
        type: oneWay ? 2 : 1, // 1 = 往返，2 = 单程
        currency: profile.currency || 'EUR',
        hl: 'en',
        gl: 'de',
        adults: profile.adults || 1,
        travel_class: 1,
        stops: profile.directOnly ? 1 : 0,
      });
      return toOffers(json, profile, { from: profile.origin, to: profile.destination, returnDate });
    },

    async searchConnections(profile, { date }) {
      const json = await search({
        departure_id: profile.destination,
        arrival_id: profile.final,
        outbound_date: date,
        type: 2, // 2 = 单程
        currency: profile.currency || 'EUR',
        hl: 'en',
        gl: 'cn',
        adults: profile.adults || 1,
        travel_class: 1,
      });
      return toOffers(json, profile, { from: profile.destination, to: profile.final, returnDate: null });
    },

    async probe(profile) {
      const depart = profile.windowStart || '2027-01-05';
      const report = {};
      await step(report, 'round_trip', () =>
        search({
          departure_id: profile.origin,
          arrival_id: profile.destination,
          outbound_date: depart,
          return_date: profile.windowEnd || '2027-01-10',
          type: 1,
          currency: profile.currency || 'EUR',
          hl: 'en',
          gl: 'de',
          adults: 1,
        }),
      );
      await step(report, 'one_way_domestic', () =>
        search({
          departure_id: profile.destination,
          arrival_id: profile.final,
          outbound_date: depart,
          type: 2,
          currency: profile.currency || 'EUR',
          hl: 'en',
          gl: 'cn',
          adults: 1,
        }),
      );
      return report;
    },
  };
}

async function step(report, name, fn) {
  try {
    report[name] = await fn();
  } catch (err) {
    report[name] = { error: err.message };
  }
}

export { splitDirections, toItinerary, googleFlightsUrl };
