// Travelpayouts（Aviasales 数据 API）适配器：免费，token 只要注册就有，不需要信用卡。
// 文档：https://support.travelpayouts.com/hc/en-us/articles/203956163
// token 获取：https://www.travelpayouts.com/developers/api （注册后在 Profile → API token）
//
// 特点（必须知道的限制）：
//  - 价格是「缓存报价」：来自其他用户真实搜索过的票，带 expires_at，可能比实时价略旧
//  - 但字段够我们用的：价格、航司、航班号、出发/返回时间、中转次数、飞行时长
//  - 不返回每个经停点的具体机场，所以「经停地」显示为 ┄，中转次数照实显示
import { addDays, addMinutes, diffDays, toDateStr } from '../util.js';
import { buildItinerary } from './offer.js';
import { skyscannerUrl } from './mock.js';

// 机场所在时区（用于把 UTC 时刻还原成「机场当地朴素时间」）
const AIRPORT_TZ = {
  BER: 'Europe/Berlin',
  PEK: 'Asia/Shanghai',
  PKX: 'Asia/Shanghai',
  YNT: 'Asia/Shanghai',
  FRA: 'Europe/Berlin',
  MUC: 'Europe/Berlin',
  IST: 'Europe/Istanbul',
  DOH: 'Asia/Qatar',
  HEL: 'Europe/Helsinki',
  VIE: 'Europe/Vienna',
  AMS: 'Europe/Amsterdam',
  CDG: 'Europe/Paris',
  LHR: 'Europe/London',
  SVO: 'Europe/Moscow',
  BJS: 'Asia/Shanghai', // 北京城市码（Travelpayouts 常用城市码而非机场码）
  TSN: 'Asia/Shanghai',
  TAO: 'Asia/Shanghai',
  DLC: 'Asia/Shanghai',
  TNA: 'Asia/Shanghai',
  SHA: 'Asia/Shanghai',
  PVG: 'Asia/Shanghai',
  CAN: 'Asia/Shanghai',
  SZX: 'Asia/Shanghai',
  CTU: 'Asia/Shanghai',
  CKG: 'Asia/Shanghai',
  XIY: 'Asia/Shanghai',
  HGH: 'Asia/Shanghai',
  NKG: 'Asia/Shanghai',
  WUH: 'Asia/Shanghai',
  CSX: 'Asia/Shanghai',
  SHE: 'Asia/Shanghai',
  HRB: 'Asia/Shanghai',
  KMG: 'Asia/Shanghai',
  URC: 'Asia/Shanghai',
  ICN: 'Asia/Seoul',
  NRT: 'Asia/Tokyo',
  HKG: 'Asia/Hong_Kong',
  SIN: 'Asia/Singapore',
  BKK: 'Asia/Bangkok',
  DXB: 'Asia/Dubai',
};

const pad = (n) => String(n).padStart(2, '0');

/** ISO（带偏移） -> 指定时区的 'YYYY-MM-DDTHH:MM' 朴素串 */
function localNaive(iso, tz) {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) {
    const m = String(iso).match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})/);
    return m ? `${m[1]}T${m[2]}` : null;
  }
  if (!tz) return String(iso).slice(0, 16).replace(' ', 'T');
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(d);
  const get = (t) => parts.find((p) => p.type === t)?.value;
  const hour = get('hour') === '24' ? '00' : get('hour');
  return `${get('year')}-${get('month')}-${get('day')}T${hour}:${get('minute')}`;
}

/** 起飞时刻 + 时长（分钟） -> 到达时刻（目的机场当地朴素时间） */
function arrivalOf(iso, durationMin, destTz) {
  if (!iso || !durationMin) return null;
  const t = new Date(iso);
  if (Number.isNaN(t.getTime())) return null;
  return localNaive(new Date(t.getTime() + durationMin * 60000).toISOString(), destTz);
}

function makeLeg({ from, to, airline, flightNumber, departIso, durationMin, transfers, tzFrom, tzTo }) {
  // 返回里可能是城市码（BJS），时区表里没有就退回请求时用的机场码（PEK）
  const originTz = AIRPORT_TZ[from] || AIRPORT_TZ[tzFrom];
  const destTz = AIRPORT_TZ[to] || AIRPORT_TZ[tzTo];
  const depart = localNaive(departIso, originTz);
  const arrive = arrivalOf(departIso, durationMin, destTz);
  if (!depart) return null;
  const segments = [
    {
      carrier: airline,
      carrierName: airline,
      flightNumber: flightNumber ? `${airline}${flightNumber}` : airline,
      from,
      to,
      depart,
      arrive,
      durationMinutes: durationMin || null,
    },
  ];
  const it = buildItinerary(segments, { durationMinutes: durationMin || null });
  it.stops = Number.isFinite(transfers) ? transfers : 0; // 经停点未知，但中转次数可信
  return it;
}

export function createTravelpayoutsProvider(cfg, { debug = false, log = () => {}, onRequest = () => {} } = {}) {
  const base = (cfg.base || 'https://api.travelpayouts.com').replace(/\/$/, '');
  const cur = (p) => String(p.currency || 'EUR').toLowerCase();

  async function api(pathname, params) {
    const url = new URL(base + pathname);
    for (const [k, v] of Object.entries({ ...params, token: cfg.token })) {
      if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
    }
    const res = await fetch(url, { headers: { Accept: 'application/json', 'X-Access-Token': cfg.token } });
    onRequest(res.status);
    const text = await res.text();
    if (debug) log(`[travelpayouts] ${res.status} ${url.pathname}${url.search.replace(/token=[^&]+/, 'token=***')} -> ${text.slice(0, 900)}`);
    if (!res.ok) throw new Error(`Travelpayouts ${res.status}: ${text.slice(0, 300)}`);
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      throw new Error(`Travelpayouts 返回非 JSON：${text.slice(0, 200)}`);
    }
    if (json.success === false) throw new Error(`Travelpayouts: ${json.error || text.slice(0, 200)}`);
    return json;
  }

  /** v3 报价列表 -> 统一 Offer */
  function toOffers(rows, profile, { from, to }) {
    const offers = [];
    for (const r of rows || []) {
      const price = Number(r.price);
      if (!Number.isFinite(price) || price <= 0) continue;
      const oCode = String(r.origin || from).toUpperCase();
      const dCode = String(r.destination || to).toUpperCase();
      const outbound = makeLeg({
        from: oCode,
        to: dCode,
        tzFrom: from,
        tzTo: to,
        airline: r.airline,
        flightNumber: r.flight_number,
        departIso: r.departure_at,
        durationMin: r.duration_to ?? r.duration,
        transfers: r.transfers,
      });
      if (!outbound) continue;
      const inbound = r.return_at
        ? makeLeg({
            from: dCode,
            to: oCode,
            tzFrom: to,
            tzTo: from,
            airline: r.airline,
            flightNumber: r.flight_number ? String(Number(r.flight_number) + 1) : null,
            departIso: r.return_at,
            durationMin: r.duration_back,
            transfers: r.return_transfers ?? r.transfers,
          })
        : null;
      offers.push({
        id: `${r.airline}${r.flight_number}-${toDateStr(r.departure_at)}-${r.return_at ? toDateStr(r.return_at) : 'ow'}-${price}`,
        carrier: r.airline,
        carrierName: r.airline,
        price: { amount: price, currency: (profile.currency || 'EUR').toUpperCase() },
        outbound,
        inbound,
        bookingUrl: r.link
          ? `https://www.aviasales.de${r.link.startsWith('/') ? '' : '/'}${r.link}`
          : skyscannerUrl(
              from,
              to,
              toDateStr(r.departure_at),
              r.return_at ? toDateStr(r.return_at) : null,
            ),
      });
    }
    return offers;
  }

  async function fetchDatePrices(profile, { from, to, month, oneWay, returnAt }) {
    const rows = [];
    for (let page = 1; page <= 3; page++) {
      const json = await api('/aviasales/v3/prices_for_dates', {
        origin: from,
        destination: to,
        departure_at: month,
        return_at: oneWay ? undefined : returnAt,
        one_way: oneWay ? 'true' : 'false',
        direct: profile.directOnly ? 'true' : 'false',
        limit: 100,
        page,
        sorting: 'price',
        unique: 'false',
        currency: cur(profile),
      });
      const data = json.data || [];
      rows.push(...data);
      if (data.length < 100) break;
    }
    return toOffers(rows, profile, { from, to });
  }

  return {
    name: 'travelpayouts',

    async findCheapestDates(profile) {
      const months = new Set();
      for (let d = profile.windowStart; d <= profile.windowEnd; d = addDays(d, 7)) months.add(d.slice(0, 7));
      months.add(profile.windowEnd.slice(0, 7));

      const out = [];
      for (const month of months) {
        const json = await api('/v1/prices/calendar', {
          origin: profile.origin,
          destination: profile.destination,
          depart_date: month,
          calendar_type: 'departure_date',
          currency: cur(profile),
        });
        for (const [day, row] of Object.entries(json.data || {})) {
          const departDate = toDateStr(day) || toDateStr(row.departure_at);
          const returnDate = toDateStr(row.return_at) || addDays(departDate, profile.tripDays);
          const price = Number(row.price);
          if (!departDate || !Number.isFinite(price)) continue;
          const stay = diffDays(returnDate, departDate);
          // 只保留符合「总行程 28–30 天」的
          if (Math.abs(stay - profile.tripDays) > profile.tripTolerance) continue;
          out.push({ departDate, returnDate, price, currency: (profile.currency || 'EUR').toUpperCase() });
        }
      }
      return out;
    },

    async searchRoundTrips(profile, { departDate, returnDate }) {
      const oneWay = !returnDate;
      const offers = await fetchDatePrices(profile, {
        from: profile.origin,
        to: profile.destination,
        month: departDate.slice(0, 7),
        oneWay,
      });
      const exact = offers.filter(
        (o) => toDateStr(o.outbound.departAt) === departDate && (!o.inbound || toDateStr(o.inbound.departAt) === returnDate),
      );
      // 缓存里没有「回程正好同一天」的票时，用同出发日的其他票补位（回程日会与原计划不同）
      const byDepart = offers.filter((o) => toDateStr(o.outbound.departAt) === departDate);
      const seen = new Set(exact.map((o) => o.id));
      return [...exact, ...byDepart.filter((o) => !seen.has(o.id))].slice(0, 20);
    },

    async searchConnections(profile, { date }) {
      const offers = await fetchDatePrices(profile, {
        from: profile.destination,
        to: profile.final,
        month: date.slice(0, 7),
        oneWay: true,
      });
      return offers.filter((o) => toDateStr(o.outbound.departAt) === date);
    },

    async probe(profile) {
      const report = {};
      const step = async (name, fn) => {
        try {
          report[name] = fn();
          report[name] = await report[name];
        } catch (err) {
          report[name] = { error: err.message };
        }
      };
      await step('calendar', () =>
        api('/v1/prices/calendar', {
          origin: profile.origin,
          destination: profile.destination,
          depart_date: (profile.windowStart || '2027-01-05').slice(0, 7),
          calendar_type: 'departure_date',
          currency: cur(profile),
        }),
      );
      await step('prices_for_dates', () =>
        api('/aviasales/v3/prices_for_dates', {
          origin: profile.origin,
          destination: profile.destination,
          departure_at: (profile.windowStart || '2027-01-05').slice(0, 7),
          one_way: 'false',
          limit: 30,
          sorting: 'price',
          currency: cur(profile),
        }),
      );
      await step('prices_for_dates_domestic', () =>
        api('/aviasales/v3/prices_for_dates', {
          origin: profile.destination,
          destination: profile.final,
          departure_at: (profile.windowStart || '2027-01-05').slice(0, 7),
          one_way: 'true',
          limit: 30,
          sorting: 'price',
          currency: cur(profile),
        }),
      );
      return report;
    },
  };
}

export { localNaive, arrivalOf, makeLeg };
