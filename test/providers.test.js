import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAmadeusProvider } from '../src/providers/amadeus.js';
import { createChainProvider } from '../src/providers/chain.js';
import { createSkyScrapperProvider } from '../src/providers/skyscanner.js';
import { DEFAULT_PROFILE } from '../src/config.js';

const jsonRes = (obj, status = 200) => ({
  ok: status < 400,
  status,
  json: async () => obj,
  text: async () => JSON.stringify(obj),
});

function stubFetch(handler) {
  const real = globalThis.fetch;
  globalThis.fetch = async (url, opts) => handler(String(url), opts);
  return () => {
    globalThis.fetch = real;
  };
}

const AMADEUS_OFFERS = {
  dictionaries: { carriers: { QR: 'QATAR AIRWAYS' } },
  data: [
    {
      price: { grandTotal: '612.30', currency: 'EUR' },
      itineraries: [
        {
          duration: 'PT14H40M',
          segments: [
            {
              carrierCode: 'QR',
              number: '82',
              duration: 'PT5H25M',
              departure: { iataCode: 'BER', at: '2027-01-20T15:55:00', terminal: '1' },
              arrival: { iataCode: 'DOH', at: '2027-01-20T23:20:00' },
            },
            {
              carrierCode: 'QR',
              number: '892',
              duration: 'PT9H15M',
              departure: { iataCode: 'DOH', at: '2027-01-21T01:05:00' },
              arrival: { iataCode: 'PEK', at: '2027-01-21T13:20:00', terminal: '3' },
            },
          ],
        },
        {
          duration: 'PT15H30M',
          segments: [
            {
              carrierCode: 'QR',
              number: '893',
              duration: 'PT9H30M',
              departure: { iataCode: 'PEK', at: '2027-01-30T01:35:00' },
              arrival: { iataCode: 'DOH', at: '2027-01-30T05:05:00' },
            },
            {
              carrierCode: 'QR',
              number: '81',
              duration: 'PT6H00M',
              departure: { iataCode: 'DOH', at: '2027-01-30T07:00:00' },
              arrival: { iataCode: 'BER', at: '2027-01-30T12:00:00' },
            },
          ],
        },
      ],
    },
  ],
};

test('amadeus: 取 token + 价格日历', async () => {
  const calls = [];
  const restore = stubFetch((url) => {
    calls.push(url);
    if (url.includes('oauth2/token')) return jsonRes({ access_token: 'TOKEN', expires_in: 1800 });
    if (url.includes('/v1/shopping/flight-dates')) {
      return jsonRes({
        data: [
          { departureDate: '2027-01-20', returnDate: '2027-01-30', price: { total: '612.30' } },
          { departureDate: '2027-02-03', returnDate: '2027-02-13', price: { total: '560.00' } },
        ],
      });
    }
    throw new Error(`unexpected ${url}`);
  });
  try {
    const p = createAmadeusProvider({ clientId: 'a', clientSecret: 'b', host: 'https://test.api.amadeus.com' });
    const dates = await p.findCheapestDates({ ...DEFAULT_PROFILE });
    assert.equal(dates.length, 2);
    assert.equal(dates[0].departDate, '2027-01-20');
    assert.equal(dates[0].price, 612.3);
    assert.equal(dates[1].price, 560);
    const call = new URL(calls.find((u) => u.includes('flight-dates')));
    assert.equal(call.searchParams.get('origin'), 'BER');
    assert.equal(call.searchParams.get('destination'), 'PEK');
    assert.match(call.searchParams.get('departureDate'), /^\d{4}-\d{2}-\d{2}--\d{4}-\d{2}-\d{2}$/);
    assert.equal(call.searchParams.get('duration'), '28,30');
  } finally {
    restore();
  }
});

test('amadeus: 往返报价解析（时长用接口值，不被时区差污染）', async () => {
  const restore = stubFetch((url) => {
    if (url.includes('oauth2/token')) return jsonRes({ access_token: 'TOKEN', expires_in: 1800 });
    if (url.includes('/v2/shopping/flight-offers')) return jsonRes(AMADEUS_OFFERS);
    throw new Error(`unexpected ${url}`);
  });
  try {
    const p = createAmadeusProvider({ clientId: 'a', clientSecret: 'b', host: 'https://test.api.amadeus.com' });
    const offers = await p.searchRoundTrips(DEFAULT_PROFILE, { departDate: '2027-01-20', returnDate: '2027-01-30' });
    assert.equal(offers.length, 1);
    const o = offers[0];
    assert.equal(o.price.amount, 612.3);
    assert.equal(o.price.currency, 'EUR');
    assert.equal(o.outbound.stops, 1);
    assert.equal(o.outbound.durationMinutes, 880); // PT14H40M
    assert.equal(o.outbound.departAt, '2027-01-20T15:55');
    assert.equal(o.outbound.arriveAt, '2027-01-21T13:20');
    assert.equal(o.outbound.segments[1].carrierName, 'QATAR AIRWAYS');
    assert.equal(o.inbound.departAt, '2027-01-30T01:35');
    assert.match(o.bookingUrl, /ber\/pek\/270120\/270130/);
  } finally {
    restore();
  }
});

test('amadeus: 衔接查询用 PEK->YNT 且单程', async () => {
  const calls = [];
  const restore = stubFetch((url) => {
    calls.push(url);
    if (url.includes('oauth2/token')) return jsonRes({ access_token: 'TOKEN', expires_in: 1800 });
    return jsonRes({ data: [] });
  });
  try {
    const p = createAmadeusProvider({ clientId: 'a', clientSecret: 'b', host: 'https://test.api.amadeus.com' });
    await p.searchConnections(DEFAULT_PROFILE, { date: '2027-01-21' });
    const call = new URL(calls.find((u) => u.includes('flight-offers')));
    assert.equal(call.searchParams.get('originLocationCode'), 'PEK');
    assert.equal(call.searchParams.get('destinationLocationCode'), 'YNT');
    assert.equal(call.searchParams.get('departureDate'), '2027-01-21');
    assert.equal(call.searchParams.get('returnDate'), null);
  } finally {
    restore();
  }
});

test('amadeus: 4xx 报错信息带响应体', async () => {
  const restore = stubFetch((url) => {
    if (url.includes('oauth2/token')) return jsonRes({ access_token: 'T', expires_in: 1800 });
    return jsonRes({ errors: [{ detail: 'quota exceeded' }] }, 429);
  });
  try {
    const p = createAmadeusProvider({ clientId: 'a', clientSecret: 'b', host: 'https://test.api.amadeus.com' });
    await assert.rejects(() => p.findCheapestDates(DEFAULT_PROFILE), /Amadeus 429/);
  } finally {
    restore();
  }
});


// ---------------- Sky Scrapper (RapidAPI, 真实 Skyscanner 数据) ----------------

function router(map) {
  const calls = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    const u = new URL(String(url));
    calls.push({ url: u, opts });
    for (const [frag, payload] of Object.entries(map)) {
      if (u.pathname.includes(frag)) {
        const out = typeof payload === 'function' ? payload(u, calls) : payload;
        return out && out.__status ? jsonRes(out.body, out.__status) : jsonRes(out);
      }
    }
    return jsonRes({ errors: [{ detail: `not stubbed: ${u.pathname}` }] }, 404);
  };
  return { calls, restore: () => { globalThis.fetch = real; } };
}

const profile = { ...DEFAULT_PROFILE };

const airportReply = (u) => {
  const q = (u.searchParams.get('query') || 'BER').toUpperCase();
  return {
    status: true,
    data: [
      {
        skyId: q,
        entityId: `${q}_ENTITY`,
        presentation: { suggestionTitle: `${q} Airport` },
        navigation: { entityType: 'AIRPORT' },
      },
    ],
  };
};

const legOut = {
  duration: 880,
  stopCount: 1,
  segments: [
    {
      origin: { displayCode: 'BER' },
      destination: { displayCode: 'DOH' },
      departure: '2027-01-20T15:55:00',
      arrival: '2027-01-20T23:20:00',
      durationInMinutes: 325,
      flightNumber: '82',
      marketingCarrier: { alternateId: 'QR', name: 'Qatar Airways' },
    },
    {
      origin: { displayCode: 'DOH' },
      destination: { displayCode: 'PEK' },
      departure: '2027-01-21T01:05:00',
      arrival: '2027-01-21T13:20:00',
      durationInMinutes: 555,
      flightNumber: 'QR892',
      marketingCarrier: { alternateId: 'QR', name: 'Qatar Airways' },
    },
  ],
};

const legBack = {
  duration: 620,
  stopCount: 0,
  segments: [
    {
      origin: { displayCode: 'PEK' },
      destination: { displayCode: 'BER' },
      departure: '2027-02-18T13:20:00',
      arrival: '2027-02-18T17:40:00',
      durationInMinutes: 620,
      flightNumber: 'HU490',
      marketingCarrier: { alternateId: 'HU', name: 'Hainan Airlines' },
    },
  ],
};

const FLIGHTS_OK = {
  status: true,
  data: {
    context: { status: 'complete', sessionId: 'sess-1', totalResults: 1 },
    itineraries: [{ id: 'it-1', price: { raw: 612.5, formatted: '€613' }, legs: [legOut, legBack] }],
  },
};

test('skyscanner: 往返报价解析 + 机场缓存', async () => {
  const r = router({ searchAirport: airportReply, searchFlights: FLIGHTS_OK });
  try {
    const p = createSkyScrapperProvider({ key: 'KEY', host: 'sky-scrapper.p.rapidapi.com', base: 'https://x.test' });
    const offers = await p.searchRoundTrips(profile, { departDate: '2027-01-20', returnDate: '2027-02-18' });
    assert.equal(offers.length, 1);
    const o = offers[0];
    assert.equal(o.price.amount, 612.5);
    assert.equal(o.outbound.stops, 1);
    assert.equal(o.outbound.durationMinutes, 880);
    assert.equal(o.outbound.departAt, '2027-01-20T15:55');
    assert.equal(o.outbound.arriveAt, '2027-01-21T13:20');
    assert.equal(o.outbound.segments[1].flightNumber, 'QR892');
    assert.equal(o.outbound.segments[0].carrier, 'QR');
    assert.equal(o.outbound.segments[0].carrierName, 'Qatar Airways');
    assert.equal(o.inbound.departAt, '2027-02-18T13:20');
    assert.match(o.bookingUrl, /ber\/pek\/270120\/270218/);

    const searchCall = r.calls.find((c) => c.url.pathname.includes('/api/v2/flights/searchFlights'));
    assert.equal(searchCall.url.searchParams.get('originSkyId'), 'BER');
    assert.equal(searchCall.url.searchParams.get('destinationEntityId'), 'PEK_ENTITY');
    assert.equal(searchCall.url.searchParams.get('returnDate'), '2027-02-18');
    assert.equal(searchCall.opts.headers['X-RapidAPI-Key'], 'KEY');

    // 再查一次，机场信息走缓存
    await p.searchRoundTrips(profile, { departDate: '2027-01-21', returnDate: '2027-02-19' });
    assert.equal(r.calls.filter((c) => c.url.pathname.includes('searchAirport')).length, 2);
  } finally {
    r.restore();
  }
});

test('skyscanner: incomplete 结果自动轮询补齐', async () => {
  let polls = 0;
  const r = router({
    searchAirport: airportReply,
    'searchFlights': {
      status: true,
      data: { context: { status: 'incomplete', sessionId: 'sess-9' }, itineraries: [] },
    },
    searchIncomplete: () => {
      polls++;
      if (polls < 2) {
        return { status: true, data: { context: { status: 'incomplete', sessionId: 'sess-9' }, itineraries: [] } };
      }
      return FLIGHTS_OK;
    },
  });
  try {
    const p = createSkyScrapperProvider({ key: 'K', host: 'h', base: 'https://x.test' });
    const offers = await p.searchRoundTrips(profile, { departDate: '2027-01-20', returnDate: '2027-02-18' });
    assert.equal(polls, 2);
    assert.equal(offers.length, 1);
    const pollCall = r.calls.find((c) => c.url.pathname.includes('searchIncomplete'));
    assert.equal(pollCall.url.searchParams.get('sessionId'), 'sess-9');
  } finally {
    r.restore();
  }
});

test('skyscanner: 价格日历宽松解析 + 窗口过滤', async () => {
  const r = router({
    searchAirport: airportReply,
    getPriceCalendar: {
      status: true,
      data: {
        flights: {
          days: [
            { day: '2027-01-06', price: 599 },
            { day: '2027-01-13', price: 640 },
            { day: '2027-02-10', price: 480 }, // 窗口外，应被过滤
          ],
        },
      },
    },
  });
  try {
    const p = createSkyScrapperProvider({ key: 'K', host: 'h', base: 'https://x.test' });
    const dates = await p.findCheapestDates(profile);
    assert.deepEqual(
      dates.map((d) => d.departDate).sort(),
      ['2027-01-06', '2027-01-13'],
    );
    assert.equal(dates.find((d) => d.departDate === '2027-01-06').price, 599);
  } finally {
    r.restore();
  }
});

test('skyscanner: 日历接口挂了会抛错，降级链兜成空数组让上层采样', async () => {
  const r = router({
    searchAirport: airportReply,
    getPriceCalendar: { __status: 403, body: { message: 'not subscribed' } },
  });
  try {
    const p = createSkyScrapperProvider({ key: 'K', host: 'h', base: 'https://x.test' });
    await assert.rejects(() => p.findCheapestDates(profile), /not subscribed/, '要抛出来，降级链才知道该暂停它');
    const chain = createChainProvider([p, { name: 'backup', async searchRoundTrips() { return []; } }]);
    assert.deepEqual(await chain.findCheapestDates(profile), [], '链上仍返回空，上层退化为采样');
  } finally {
    r.restore();
  }
});

test('skyscanner: 衔接航班按单程查询', async () => {
  const r = router({ searchAirport: airportReply, searchFlights: FLIGHTS_OK });
  try {
    const p = createSkyScrapperProvider({ key: 'K', host: 'h', base: 'https://x.test' });
    await p.searchConnections(profile, { date: '2027-01-21' });
    const call = r.calls.find((c) => c.url.pathname.includes('searchFlights'));
    assert.equal(call.url.searchParams.get('originSkyId'), 'PEK');
    assert.equal(call.url.searchParams.get('destinationSkyId'), 'YNT');
    assert.equal(call.url.searchParams.get('returnDate'), null);
    assert.equal(call.url.searchParams.get('countryCode'), 'CN');
  } finally {
    r.restore();
  }
});

test('skyscanner: 单程返回 itineraries.results 的形状也能解析', async () => {
  const oneWay = {
    status: true,
    data: {
      context: { status: 'complete', sessionId: 's' },
      itineraries: {
        destinationImageUrl: 'https://x/y.jpg',
        results: [
          {
            id: 'r1',
            price: { raw: 93.25, formatted: '94 €' },
            legs: [
              {
                durationInMinutes: 75,
                stopCount: 0,
                segments: [
                  {
                    origin: { displayCode: 'PEK', name: 'Beijing Capital' },
                    destination: { displayCode: 'YNT', name: 'Yantai' },
                    departure: '2027-01-14T10:05:00',
                    arrival: '2027-01-14T11:20:00',
                    durationInMinutes: 75,
                    flightNumber: '7602',
                    marketingCarrier: { alternateId: 'SC', name: 'Shandong Airlines' },
                  },
                ],
              },
            ],
          },
        ],
      },
    },
  };
  const r = router({ searchAirport: airportReply, searchFlights: oneWay });
  try {
    const p = createSkyScrapperProvider({ key: 'K', host: 'h', base: 'https://x.test' });
    const offers = await p.searchConnections(profile, { date: '2027-01-14' });
    assert.equal(offers.length, 1);
    assert.equal(offers[0].price.amount, 93.25);
    assert.equal(offers[0].outbound.stops, 0);
    assert.equal(offers[0].outbound.durationMinutes, 75);
    assert.equal(offers[0].outbound.segments[0].flightNumber, 'SC7602');
    assert.equal(offers[0].outbound.segments[0].carrierName, 'Shandong Airlines');
    assert.equal(offers[0].outbound.departAt, '2027-01-14T10:05');
  } finally {
    r.restore();
  }
});

test('skyscanner: 价格日历走 fromDate/toDate 并解析 days[]', async () => {
  const calendar = {
    status: true,
    data: {
      currency: 'EUR',
      flights: {
        days: [
          { day: '2027-01-09', group: 'low', price: 610.5 },
          { day: '2027-01-11', group: 'medium', price: 655 },
          { day: '2027-03-01', group: 'low', price: 500 }, // 窗口外
        ],
      },
    },
  };
  const r = router({ searchAirport: airportReply, getPriceCalendar: calendar });
  try {
    const p = createSkyScrapperProvider({ key: 'K', host: 'h', base: 'https://x.test' });
    const dates = await p.findCheapestDates(profile);
    assert.deepEqual(dates.map((d) => d.departDate).sort(), ['2027-01-09', '2027-01-11']);
    assert.equal(dates[0].currency, 'EUR');
    const call = r.calls.find((c) => c.url.pathname.includes('getPriceCalendar'));
    assert.equal(call.url.searchParams.get('fromDate'), '2027-01-05');
    assert.equal(call.url.searchParams.get('toDate'), '2027-01-25');
  } finally {
    r.restore();
  }
});
