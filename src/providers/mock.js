// 离线/无 key 时用的模拟数据源：确定性生成，方便跑通全链路和测试。
import { addDays, addMinutes, diffDays, shortId } from '../util.js';
import { buildItinerary } from './offer.js';

function hash(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Berlin(+1) 出发，北京(+8)
const LONGHAUL = [
  { carrier: 'HU', carrierName: '海南航空', flights: ['HU490'], flightsBack: ['HU489'], stops: 0, via: null, durMin: 560, dep: '13:20', rt: 780 },
  { carrier: 'LH', carrierName: '汉莎航空', flights: ['LH1921', 'LH720'], flightsBack: ['LH721', 'LH1930'], stops: 1, via: 'FRA', durMin: 780, dep: '07:10', rt: 655 },
  { carrier: 'CA', carrierName: '中国国际航空', flights: ['CA964', 'CA1321'], flightsBack: ['CA1322', 'CA963'], stops: 1, via: 'MUC', durMin: 760, dep: '10:05', rt: 700 },
  { carrier: 'TK', carrierName: '土耳其航空', flights: ['TK1728', 'TK88'], flightsBack: ['TK89', 'TK1727'], stops: 1, via: 'IST', durMin: 850, dep: '11:40', rt: 605 },
  { carrier: 'QR', carrierName: '卡塔尔航空', flights: ['QR82', 'QR892'], flightsBack: ['QR893', 'QR81'], stops: 1, via: 'DOH', durMin: 890, dep: '15:55', rt: 585 },
  { carrier: 'AY', carrierName: '芬兰航空', flights: ['AY1432', 'AY133'], flightsBack: ['AY134', 'AY1437'], stops: 1, via: 'HEL', durMin: 800, dep: '08:35', rt: 665 },
];

const HUB_TZ = { FRA: 0, MUC: 0, IST: 2, DOH: 2, HEL: 1, VIE: 0 }; // 相对柏林

const DOMESTIC = [
  { carrier: 'CA', carrierName: '中国国际航空', flights: ['CA1551'], dep: '07:35', durMin: 95, base: 62 },
  { carrier: 'CA', carrierName: '中国国际航空', flights: ['CA1561'], dep: '08:10', durMin: 95, base: 58 },
  { carrier: 'CA', carrierName: '中国国际航空', flights: ['CA1585'], dep: '09:45', durMin: 100, base: 66 },
  { carrier: 'SC', carrierName: '山东航空', flights: ['SC4712'], dep: '13:20', durMin: 105, base: 54 },
  { carrier: 'CA', carrierName: '中国国际航空', flights: ['CA1897'], dep: '16:20', durMin: 95, base: 71 },
  { carrier: 'CA', carrierName: '中国国际航空', flights: ['CA1821'], dep: '19:55', durMin: 100, base: 79 },
];

/** 春节前后涨价（2027 春节 2/6） */
function seasonal(dateStr) {
  const d = Math.abs(diffDays(dateStr, '2027-02-06'));
  if (d <= 5) return 1.34;
  if (d <= 12) return 1.17;
  if (d <= 20) return 1.07;
  return 1;
}

function dayAdj(dateStr) {
  // 周五/周日略贵
  const t = new Date(`${dateStr}T00:00:00Z`).getUTCDay();
  return t === 5 ? 22 : t === 0 ? 14 : 0;
}

function legTimes(dep, layout, rand) {
  const depAt = `${dep}`;
  if (!layout.stops) {
    return [
      {
        carrier: layout.carrier,
        carrierName: layout.carrierName,
        flightNumber: layout.flights[0],
        from: 'BER',
        to: 'PEK',
        depart: depAt,
        arrive: addMinutes(depAt, layout.durMin + 7), // 柏林 -> 北京 +7h
        durationMinutes: layout.durMin,
      },
    ];
  }
  const hubTz = HUB_TZ[layout.via] ?? 0;
  const layover = 80 + Math.round(rand() * 120);
  const leg1 = Math.round((layout.durMin - layover) * 0.45);
  const leg2 = layout.durMin - layover - leg1;
  const arrHub = addMinutes(depAt, leg1 + hubTz);
  const depHub = addMinutes(arrHub, layover);
  return [
    {
      carrier: layout.carrier,
      carrierName: layout.carrierName,
      flightNumber: layout.flights[0],
      from: 'BER',
      to: layout.via,
      depart: depAt,
      arrive: arrHub,
      durationMinutes: leg1,
    },
    {
      carrier: layout.carrier,
      carrierName: layout.carrierName,
      flightNumber: layout.flights[1],
      from: layout.via,
      to: 'PEK',
      depart: depHub,
      arrive: addMinutes(depHub, leg2 + 7 - hubTz),
      durationMinutes: leg2,
    },
  ];
}

function returnLegTimes(dep, layout, rand) {
  const depAt = `${dep}`;
  const dur = layout.durMin + 45;
  if (!layout.stops) {
    return [
      {
        carrier: layout.carrier,
        carrierName: layout.carrierName,
        flightNumber: layout.flightsBack[0],
        from: 'PEK',
        to: 'BER',
        depart: depAt,
        arrive: addMinutes(depAt, dur - 7),
        durationMinutes: dur,
      },
    ];
  }
  const hubTz = HUB_TZ[layout.via] ?? 0;
  const layover = 80 + Math.round(rand() * 110);
  const leg1 = Math.round((dur - layover) * 0.55);
  const leg2 = dur - layover - leg1;
  const arrHub = addMinutes(depAt, leg1 - 7 + hubTz);
  const depHub = addMinutes(arrHub, layover);
  return [
    {
      carrier: layout.carrier,
      carrierName: layout.carrierName,
      flightNumber: layout.flightsBack[0],
      from: 'PEK',
      to: layout.via,
      depart: depAt,
      arrive: arrHub,
      durationMinutes: leg1,
    },
    {
      carrier: layout.carrier,
      carrierName: layout.carrierName,
      flightNumber: layout.flightsBack[1],
      from: layout.via,
      to: 'BER',
      depart: depHub,
      arrive: addMinutes(depHub, leg2 - hubTz),
      durationMinutes: leg2,
    },
  ];
}

function legPrice(layout, dateStr, rand) {
  const noise = 0.94 + rand() * 0.16;
  return layout.rt * seasonal(dateStr) * noise + dayAdj(dateStr) * 0.5;
}

export function createMockProvider({ now } = {}) {
  return {
    name: 'mock',

    async findCheapestDates(profile) {
      const out = [];
      for (let d = profile.windowStart; d <= profile.windowEnd; d = addDays(d, 1)) {
        const rand = mulberry32(hash(`cal:${d}`));
        let best = Infinity;
        for (const layout of LONGHAUL) {
          best = Math.min(best, Math.round(layout.rt * seasonal(d) * (0.94 + rand() * 0.16) + dayAdj(d)));
        }
        const returnDate = profile.oneWay ? null : addDays(d, profile.tripDays);
        out.push({ departDate: d, returnDate, price: Math.round(best), currency: profile.currency });
      }
      return out.sort((a, b) => a.price - b.price);
    },

    async searchRoundTrips(profile, { departDate, returnDate }) {
      return LONGHAUL.map((layout) => {
        const rand = mulberry32(hash(`rt:${departDate}:${returnDate}:${layout.carrier}`));
        const out = legTimes(`${departDate}T${layout.dep}`, layout, rand);
        const back = returnDate ? returnLegTimes(`${returnDate}T${layout.flightsBack[0].includes('HU') ? '02:10' : '12:30'}`, layout, rand) : null;
        // 往返总价 ≈ 去程 55% + 回程 45%
        const amount = Math.round(
          returnDate
            ? legPrice(layout, departDate, rand) * 0.55 + legPrice(layout, returnDate, rand) * 0.45
            : legPrice(layout, departDate, rand) * 0.55,
        );
        return {
          id: shortId(`${layout.carrier}${departDate}${returnDate}`),
          carrier: layout.carrier,
          carrierName: layout.carrierName,
          price: { amount, currency: profile.currency },
          outbound: buildItinerary(out),
          inbound: back ? buildItinerary(back) : null,
          bookingUrl: skyscannerUrl('BER', 'PEK', departDate, returnDate),
        };
      });
    },

    async searchConnections(profile, { date }) {
      return DOMESTIC.map((layout) => {
        const rand = mulberry32(hash(`dom:${date}:${layout.flights[0]}`));
        const departAt = `${date}T${layout.dep}`;
        const seg = {
          carrier: layout.carrier,
          carrierName: layout.carrierName,
          flightNumber: layout.flights[0],
          from: 'PEK',
          to: 'YNT',
          depart: departAt,
          arrive: addMinutes(departAt, layout.durMin),
          durationMinutes: layout.durMin,
        };
        return {
          id: shortId(`${seg.flightNumber}${date}`),
          carrier: layout.carrier,
          carrierName: layout.carrierName,
          price: { amount: Math.round(layout.base * (0.9 + rand() * 0.35)), currency: profile.currency },
          outbound: buildItinerary([seg]),
          bookingUrl: skyscannerUrl('PEK', 'YNT', date, null),
        };
      });
    },
  };
}

export function skyscannerUrl(origin, destination, departDate, returnDate) {
  const ymd = (d) => (d ? d.slice(2, 4) + d.slice(5, 7) + d.slice(8, 10) : '');
  const base = `https://www.skyscanner.de/transport/fluge/${origin.toLowerCase()}/${destination.toLowerCase()}/${ymd(departDate)}`;
  return returnDate ? `${base}/${ymd(returnDate)}/?adults=1` : `${base}/?adults=1`;
}
