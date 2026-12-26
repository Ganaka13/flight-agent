import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createChainProvider, withMetrics } from '../src/providers/chain.js';
import { createMockProvider } from '../src/providers/mock.js';
import { Store } from '../src/store.js';
import { DEFAULT_PROFILE } from '../src/config.js';

const profile = { ...DEFAULT_PROFILE };

function failingProvider(name, message = 'quota exceeded') {
  return {
    name,
    async searchRoundTrips() {
      throw new Error(`${name}: ${message}`);
    },
    async searchConnections() {
      throw new Error(`${name}: ${message}`);
    },
    async findCheapestDates() {
      throw new Error(`${name}: ${message}`);
    },
  };
}

test('链：主源报错时自动切到备源', async () => {
  const chain = createChainProvider([failingProvider('sky'), createMockProvider()]);
  assert.equal(chain.name, 'sky+mock');
  const offers = await chain.searchRoundTrips(profile, { departDate: '2027-01-06', returnDate: '2027-02-04' });
  assert.ok(offers.length > 0, '应回退到 mock 的结果');
});

test('链：全部失败时抛出最后一个错误', async () => {
  const chain = createChainProvider([failingProvider('a'), failingProvider('b', 'boom')]);
  await assert.rejects(() => chain.searchRoundTrips(profile, {}), /b: boom/);
});

test('链：主源返回空数组会继续问备源', async () => {
  const empty = { name: 'empty', async searchRoundTrips() { return []; }, async searchConnections() { return []; } };
  const chain = createChainProvider([empty, createMockProvider()]);
  const offers = await chain.searchRoundTrips(profile, { departDate: '2027-01-06', returnDate: '2027-02-04' });
  assert.ok(offers.length > 0);
});

test('链：日历接口失败则返回 []，交给上层采样', async () => {
  const chain = createChainProvider([failingProvider('sky'), createMockProvider()]);
  const dates = await chain.findCheapestDates(profile);
  assert.ok(Array.isArray(dates));
});

test('计数：每次调用都记到今天，并按月累计', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fa-metrics-'));
  const store = new Store(dir);
  const wrapped = withMetrics(createMockProvider(), { store });
  await wrapped.searchRoundTrips(profile, { departDate: '2027-01-06', returnDate: '2027-02-04' });
  await wrapped.searchConnections(profile, { date: '2027-01-07' });
  assert.equal(store.todayApiCalls().mock, 2);
  assert.equal(store.monthApiCalls().mock, 2);
  // 失败也要计数（否则查不到配额消耗的原因）
  const bad = withMetrics(
    {
      name: 'sky',
      async searchRoundTrips() {
        throw new Error('429');
      },
    },
    { store },
  );
  await assert.rejects(() => bad.searchRoundTrips(profile, {}));
  assert.equal(store.todayApiCalls().sky, 1);
});
