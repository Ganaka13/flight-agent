import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSerpApiProvider, splitDirections, googleFlightsUrl } from '../src/providers/serpapi.js';
import { DEFAULT_PROFILE } from '../src/config.js';

const jsonRes = (obj, status = 200) => ({
  ok: status < 400,
  status,
  json: async () => obj,
  text: async () => JSON.stringify(obj),
});

function stub(payload) {
  const calls = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    calls.push(new URL(String(url)));
    return jsonRes(typeof payload === 'function' ? payload() : payload);
  };
  return { calls, restore: () => { globalThis.fetch = real; } };
}

const profile = { ...DEFAULT_PROFILE };
const makeProvider = () => createSerpApiProvider({ key: 'SERP_KEY', base: 'https://serp.test' }, { log: () => {} });

const seg = (from, to, fnum, dep, arr, dur, airline) => ({
  departure_airport: { name: `${from} airport`, id: from, time: dep },
  arrival_airport: { name: `${to} airport`, id: to, time: arr },
  duration: dur,
  airline,
  flight_number: fnum,
  travel_class: 'Economy',
});

const ROUND_TRIP = {
  search_metadata: { id: 'x' },
  best_flights: [
    {
      flights: [
        seg('BER', 'DOH', 'QR 82', '2027-01-06 15:55', '2027-01-06 23:20', 325, 'Qatar Airways'),
        seg('DOH', 'PEK', 'QR 892', '2027-01-07 01:05', '2027-01-07 13:20', 555, 'Qatar Airways'),
        seg('PEK', 'DOH', 'QR 893', '2027-02-04 12:30', '2027-02-04 17:00', 570, 'Qatar Airways'),
        seg('DOH', 'BER', 'QR 81', '2027-02-04 19:00', '2027-02-05 00:15', 375, 'Qatar Airways'),
      ],
      layovers: [{ duration: 105, name: 'Hamad International', id: 'DOH' }],
      total_duration: 880,
      price: 612,
      type: 'Round trip',
    },
  ],
  other_flights: [
    {
      flights: [seg('BER', 'PEK', 'HU 490', '2027-01-06 13:20', '2027-01-07 05:40', 560, 'Hainan Airlines')],
      total_duration: 560,
      price: 899,
    },
  ],
  price_insights: { lowest_price: 612, price_level: 'low', typical_price_range: [700, 900] },
};

test('serpapi: 往返报价按「从目的地起飞」切分成去程/回程', async () => {
  const s = stub(ROUND_TRIP);
  try {
    const offers = await makeProvider().searchRoundTrips(profile, {
      departDate: '2027-01-06',
      returnDate: '2027-02-04',
    });
    const qr = offers.find((o) => o.carrier === 'QR');
    assert.ok(qr, '应解析出 QR 的往返');
    assert.equal(qr.price.amount, 612);
    assert.equal(qr.outbound.segments.length, 2);
    assert.equal(qr.outbound.stops, 1);
    assert.equal(qr.outbound.durationMinutes, 880);
    assert.equal(qr.outbound.departAt, '2027-01-06T15:55');
    assert.equal(qr.outbound.arriveAt, '2027-01-07T13:20');
    assert.equal(qr.outbound.segments[1].flightNumber, 'QR892');
    assert.equal(qr.inbound.segments.length, 2);
    assert.equal(qr.inbound.departAt, '2027-02-04T12:30');
    assert.equal(qr.inbound.arriveAt, '2027-02-05T00:15');
    assert.equal(qr.priceLevel, 'low');

    const call = s.calls[0];
    assert.equal(call.searchParams.get('engine'), 'google_flights');
    assert.equal(call.searchParams.get('departure_id'), 'BER');
    assert.equal(call.searchParams.get('arrival_id'), 'PEK');
    assert.equal(call.searchParams.get('type'), '1');
    assert.equal(call.searchParams.get('outbound_date'), '2027-01-06');
    assert.equal(call.searchParams.get('return_date'), '2027-02-04');
    assert.equal(call.searchParams.get('currency'), 'EUR');
    assert.equal(call.searchParams.get('api_key'), 'SERP_KEY');
  } finally {
    s.restore();
  }
});

test('serpapi: 按价格升序且去重', async () => {
  const s = stub(ROUND_TRIP);
  try {
    const offers = await makeProvider().searchRoundTrips(profile, {
      departDate: '2027-01-06',
      returnDate: '2027-02-04',
    });
    assert.deepEqual(offers.map((o) => o.price.amount), [612, 899]);
  } finally {
    s.restore();
  }
});

test('serpapi: 单程（北京→烟台）type=2，inbound 为 null', async () => {
  const s = stub({
    best_flights: [
      {
        flights: [seg('PEK', 'YNT', 'CA 1561', '2027-01-07 08:10', '2027-01-07 09:45', 95, 'Air China')],
        total_duration: 95,
        price: 58,
      },
    ],
  });
  try {
    const offers = await makeProvider().searchConnections(profile, { date: '2027-01-07' });
    assert.equal(offers.length, 1);
    assert.equal(offers[0].inbound, null);
    assert.equal(offers[0].outbound.stops, 0);
    assert.equal(offers[0].outbound.departAt, '2027-01-07T08:10');
    assert.equal(offers[0].outbound.arriveAt, '2027-01-07T09:45');
    const call = s.calls[0];
    assert.equal(call.searchParams.get('type'), '2');
    assert.equal(call.searchParams.get('departure_id'), 'PEK');
    assert.equal(call.searchParams.get('arrival_id'), 'YNT');
    assert.equal(call.searchParams.get('return_date'), null);
  } finally {
    s.restore();
  }
});

test('serpapi: 直飞限制会传 stops=1', async () => {
  const s = stub(ROUND_TRIP);
  try {
    await makeProvider().searchRoundTrips({ ...profile, directOnly: true }, {
      departDate: '2027-01-06',
      returnDate: '2027-02-04',
    });
    assert.equal(s.calls[0].searchParams.get('stops'), '1');
  } finally {
    s.restore();
  }
});

test('serpapi: 错误信息可读', async () => {
  const s = stub({ error: 'Invalid API key. Your API key should be in the parameters.' });
  try {
    await assert.rejects(() => makeProvider().searchRoundTrips(profile, {
      departDate: '2027-01-06',
      returnDate: '2027-02-04',
    }), /Invalid API key/);
  } finally {
    s.restore();
  }
});

test('serpapi: 切分逻辑与 deep link', () => {
  const flights = [
    { departure_airport: { id: 'BER' } },
    { departure_airport: { id: 'DOH' } },
    { departure_airport: { id: 'PEK' } },
    { departure_airport: { id: 'DOH' } },
  ];
  const [out, back] = splitDirections(flights, 'PEK');
  assert.equal(out.length, 2);
  assert.equal(back.length, 2);
  assert.match(googleFlightsUrl('BER', 'PEK', '2027-01-06', '2027-02-04'), /travel\/flights\?q=/);
  assert.match(decodeURIComponent(googleFlightsUrl('BER', 'PEK', '2027-01-06', '2027-02-04')), /through 2027-02-04/);
});
