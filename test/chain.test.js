import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createChainProvider } from '../src/providers/chain.js';
import { createRequestCounter } from '../src/providers/index.js';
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

test('计数：按数据源记到今天和本月，被拒的请求不算', () => {
  const store = new Store(fs.mkdtempSync(path.join(os.tmpdir(), 'fa-metrics-')));
  const sky = createRequestCounter(store, 'sky');
  sky(200);
  sky(500);
  for (const rejected of [401, 403, 429]) sky(rejected);
  createRequestCounter(store, 'serp')(200);
  assert.deepEqual(store.todayApiCalls(), { sky: 2, serp: 1 });
  assert.deepEqual(store.monthApiCalls(), { sky: 2, serp: 1 });
  createRequestCounter(null, 'sky')(200); // 命令行没有 store，不应报错
});
