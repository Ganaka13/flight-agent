import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTravelpayoutsProvider, arrivalOf, localNaive } from '../src/providers/travelpayouts.js';
import { DEFAULT_PROFILE } from '../src/config.js';

const jsonRes = (obj, status = 200) => ({
  ok: status < 400,
  status,
  json: async () => obj,
  text: async () => JSON.stringify(obj),
});

function stub(map) {
  const calls = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    const u = new URL(String(url));
    calls.push({ url: u, opts });
    for (const [frag, payload] of Object.entries(map)) {
      if (u.pathname.includes(frag)) return jsonRes(typeof payload === 'function' ? payload(u) : payload);
    }
    return jsonRes({ success: false, error: `not stubbed ${u.pathname}` }, 404);
  };
  return { calls, restore: () => { globalThis.fetch = real; } };
}

const profile = { ...DEFAULT_PROFILE };
const makeProvider = () =>
  createTravelpayoutsProvider({ token: 'TP_TOKEN', base: 'https://api.test' }, { log: () => {} });

const CALENDAR = {
  success: true,
  currency: 'eur',
  data: {
    '2027-01-06': {
      origin: 'BER',
      destination: 'PEK',
      price: 612,
      airline: 'QR',
      flight_number: '82',
      departure_at: '2027-01-06T15:55:00+01:00',
      return_at: '2027-02-04T12:30:00+08:00',
      transfers: 1,
      expires_at: '2026-11-10T00:00:00Z',
    },
    '2027-01-08': {
      origin: 'BER',
      destination: 'PEK',
      price: 480,
      airline: 'TK',
      flight_number: '1728',
      departure_at: '2027-01-08T11:40:00+01:00',
      return_at: '2027-01-20T22:00:00+08:00', // 只玩 12 天，应被过滤
      transfers: 1,
    },
    '2027-01-12': {
      origin: 'BER',
      destination: 'PEK',
      price: 655,
      airline: 'HU',
      flight_number: '490',
      departure_at: '2027-01-12T13:20:00+01:00',
      return_at: '2027-02-10T02:10:00+08:00', // 29 天，保留
      transfers: 0,
    },
  },
};

const ROWS = {
  success: true,
  currency: 'eur',
  data: [
    {
      origin: 'BER',
      destination: 'PEK',
      price: 612,
      airline: 'QR',
      flight_number: '82',
      departure_at: '2027-01-06T15:55:00+01:00',
      return_at: '2027-02-04T12:30:00+08:00',
      transfers: 1,
      return_transfers: 1,
      duration: 880,
      duration_to: 880,
      duration_back: 930,
      link: '/search/BER0601PEK0402QR1?t=1',
    },
    {
      origin: 'BER',
      destination: 'PEK',
      price: 690,
      airline: 'HU',
      flight_number: '490',
      departure_at: '2027-01-06T13:20:00+01:00',
      return_at: '2027-02-03T02:10:00+08:00',
      transfers: 0,
      duration_to: 560,
      duration_back: 600,
    },
  ],
};

test('travelpayouts: 时区换算（柏林 -> 北京）', () => {
  // 15:55 柏林(+1) = 14:55Z，飞 880 分钟 = 次日 05:35Z = 北京 13:35
  assert.equal(localNaive('2027-01-06T15:55:00+01:00', 'Europe/Berlin'), '2027-01-06T15:55');
  assert.equal(arrivalOf('2027-01-06T15:55:00+01:00', 880, 'Asia/Shanghai'), '2027-01-07T13:35');
  // 同城时区（国内段）
  assert.equal(arrivalOf('2027-01-07T08:10:00+08:00', 95, 'Asia/Shanghai'), '2027-01-07T09:45');
});

test('travelpayouts: 价格日历按 28-30 天过滤', async () => {
  const s = stub({ '/v1/prices/calendar': CALENDAR });
  try {
    const dates = await makeProvider().findCheapestDates(profile);
    assert.deepEqual(dates.map((d) => d.departDate).sort(), ['2027-01-06', '2027-01-12']);
    const jan6 = dates.find((d) => d.departDate === '2027-01-06');
    assert.equal(jan6.returnDate, '2027-02-04');
    assert.equal(jan6.price, 612);
    assert.equal(s.calls[0].url.searchParams.get('token'), 'TP_TOKEN');
    assert.equal(s.calls[0].url.searchParams.get('calendar_type'), 'departure_date');
  } finally {
    s.restore();
  }
});

test('travelpayouts: 报价归一化（含时长/中转次数/联盟链接）', async () => {
  const s = stub({ '/aviasales/v3/prices_for_dates': ROWS });
  try {
    const offers = await makeProvider().searchRoundTrips(profile, {
      departDate: '2027-01-06',
      returnDate: '2027-02-04',
    });
    assert.equal(offers.length, 2);
    const qr = offers.find((o) => o.carrier === 'QR');
    assert.equal(qr.price.amount, 612);
    assert.equal(qr.outbound.departAt, '2027-01-06T15:55');
    assert.equal(qr.outbound.arriveAt, '2027-01-07T13:35');
    assert.equal(qr.outbound.durationMinutes, 880);
    assert.equal(qr.outbound.stops, 1);
    assert.equal(qr.inbound.departAt, '2027-02-04T12:30');
    assert.match(qr.bookingUrl, /^https:\/\/www\.aviasales\.de\/search\//);

    const hu = offers.find((o) => o.carrier === 'HU');
    assert.equal(hu.outbound.stops, 0);
    const call = s.calls.find((c) => c.url.pathname.includes('prices_for_dates'));
    assert.equal(call.url.searchParams.get('origin'), 'BER');
    assert.equal(call.url.searchParams.get('one_way'), 'false');
    assert.equal(call.url.searchParams.get('currency'), 'eur');
    assert.equal(call.opts.headers['X-Access-Token'], 'TP_TOKEN');
  } finally {
    s.restore();
  }
});

test('travelpayouts: 北京→烟台按单程查', async () => {
  const s = stub({
    '/aviasales/v3/prices_for_dates': {
      success: true,
      data: [
        {
          origin: 'PEK',
          destination: 'YNT',
          price: 58,
          airline: 'CA',
          flight_number: '1561',
          departure_at: '2027-01-07T08:10:00+08:00',
          return_at: null,
          transfers: 0,
          duration_to: 95,
        },
      ],
    },
  });
  try {
    const offers = await makeProvider().searchConnections(profile, { date: '2027-01-07' });
    assert.equal(offers.length, 1);
    assert.equal(offers[0].outbound.arriveAt, '2027-01-07T09:45');
    assert.equal(offers[0].inbound, null);
    const call = s.calls[0];
    assert.equal(call.url.searchParams.get('origin'), 'PEK');
    assert.equal(call.url.searchParams.get('destination'), 'YNT');
    assert.equal(call.url.searchParams.get('one_way'), 'true');
  } finally {
    s.restore();
  }
});

test('travelpayouts: token 错误时抛出可读错误', async () => {
  const s = stub({ '/v1/prices/calendar': { success: false, error: 'Invalid token' } });
  try {
    await assert.rejects(() => makeProvider().findCheapestDates(profile), /Invalid token/);
  } finally {
    s.restore();
  }
});

test('travelpayouts: 无数据返回空数组', async () => {
  const s = stub({
    '/v1/prices/calendar': { success: true, data: {} },
    '/aviasales/v3/prices_for_dates': { success: true, data: [] },
  });
  try {
    const p = makeProvider();
    assert.deepEqual(await p.findCheapestDates(profile), []);
    assert.deepEqual(await p.searchRoundTrips(profile, { departDate: '2027-01-06', returnDate: '2027-02-04' }), []);
  } finally {
    s.restore();
  }
});
