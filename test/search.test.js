import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildDigest, quoteKey } from '../src/search.js';
import { createMockProvider } from '../src/providers/mock.js';
import { DEFAULT_PROFILE } from '../src/config.js';
import { minutesBetween } from '../src/util.js';

const profile = {
  ...DEFAULT_PROFILE,
  windowStart: '2027-01-10',
  windowEnd: '2027-02-25',
  tripDays: 10,
};

test('digest 结构完整', async () => {
  const d = await buildDigest(createMockProvider(), profile);
  assert.ok(d.itineraries.length > 0, '应有结果');
  assert.ok(d.itineraries.length <= profile.topN);
  assert.equal(d.profile.origin, 'BER');
  assert.match(d.generatedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);
});

test('衔接航班满足最短衔接且当天/次日', async () => {
  const d = await buildDigest(createMockProvider(), profile);
  for (const it of d.itineraries) {
    if (!it.connection) continue;
    const wait = minutesBetween(it.connection.outbound.departAt, it.longHaul.outbound.arriveAt);
    assert.ok(wait >= profile.minConnectionMinutes, `等待 ${wait} 分钟应 >= ${profile.minConnectionMinutes}`);
    assert.ok(wait <= profile.maxConnectionHours * 60);
    assert.equal(it.connection.outbound.segments[0].from, 'PEK');
    assert.equal(it.connection.outbound.segments[0].to, 'YNT');
  }
});

test('总价 = 长途 + 衔接', async () => {
  const d = await buildDigest(createMockProvider(), profile);
  for (const it of d.itineraries) {
    const expected = Math.round((it.longHaul.price.amount + (it.connection?.price.amount || 0)) * 100) / 100;
    assert.equal(it.totalPrice, expected);
  }
});

test('按分数排序且日期在窗口内', async () => {
  const d = await buildDigest(createMockProvider(), profile);
  for (let i = 1; i < d.itineraries.length; i++) {
    assert.ok(d.itineraries[i - 1].score <= d.itineraries[i].score);
  }
  for (const it of d.itineraries) {
    assert.ok(it.departDate >= profile.windowStart && it.departDate <= profile.windowEnd);
  }
});

test('预算过滤生效', async () => {
  const d = await buildDigest(createMockProvider(), { ...profile, maxPrice: 500 });
  assert.equal(d.itineraries.length, 0);
  assert.ok(d.notes.length >= 0);
});

test('直飞过滤生效', async () => {
  const d = await buildDigest(createMockProvider(), { ...profile, directOnly: true });
  for (const it of d.itineraries) assert.equal(it.longHaul.outbound.stops, 0);
});

test('quoteKey 去重稳定', async () => {
  const d = await buildDigest(createMockProvider(), profile);
  const keys = d.itineraries.map(quoteKey);
  assert.equal(new Set(keys).size, keys.length);
  assert.equal(quoteKey(d.itineraries[0]), quoteKey(d.itineraries[0]));
});
