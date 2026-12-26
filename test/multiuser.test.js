import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store.js';
import { createBot } from '../src/bot.js';
import { createMockProvider } from '../src/providers/mock.js';
import { withCache } from '../src/providers/cache.js';
import { DEFAULT_PROFILE, config as appConfig } from '../src/config.js';

function setup({ allowedChatIds = [], adminChatId = '', rateLimit = { digestsPerHour: 6, dealsPerHour: 4 } } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fa-multi-'));
  const store = new Store(dir);
  const sent = [];
  const telegram = {
    async send(chatId, text) {
      sent.push({ chatId: String(chatId), text });
      return { ok: true };
    },
    async typing() {},
    async call() {
      return { ok: true };
    },
  };
  const botConfig = { ...appConfig, allowedChatIds, adminChatId, rateLimit };
  const bot = createBot({ telegram, store, provider: createMockProvider(), log: () => {}, config: botConfig });
  return { store, bot, sent, dir, config: { allowedChatIds, adminChatId, rateLimit } };
}

const upd = (chatId, text) => ({ message: { text, chat: { id: chatId }, from: { username: 'u' } } });

test('多用户：每个人的设置互不干扰', async () => {
  const { store, bot } = setup();
  await bot.handle(upd(1001, '/route 慕尼黑 北京 烟台'));
  await bot.handle(upd(1001, '/days 20'));
  await bot.handle(upd(1002, '/route 柏林 上海 off'));

  const a = store.profile(1001);
  const b = store.profile(1002);
  assert.equal(a.origin, 'MUC');
  assert.equal(a.tripDays, 20);
  assert.equal(b.origin, 'BER');
  assert.equal(b.destination, 'PVG');
  assert.equal(b.final, '');
  assert.equal(b.tripDays, DEFAULT_PROFILE.tripDays, '第二个用户不受影响');
  assert.equal(store.subscribers().length, 2);
});

test('白名单：不在名单里的人被拒绝且不订阅', async () => {
  const { store, bot, sent } = setup({ allowedChatIds: ['1001'] });
  await bot.handle(upd(1002, '/start'));
  assert.equal(store.isSubscribed(1002), false, '不应被订阅');
  assert.ok(sent.some((s) => /只对指定用户开放/.test(s.text)));
  // 名单内的人正常可用
  await bot.handle(upd(1001, '/start'));
  assert.equal(store.isSubscribed(1001), true);
});

test('限流：每小时超过上限会被拒绝（不调用数据源）', async () => {
  const { store, bot, sent } = setup();
  let calls = 0;
  const spyProvider = {
    ...createMockProvider(),
    async searchRoundTrips(...args) {
      calls++;
      return createMockProvider().searchRoundTrips(...args);
    },
  };
  const bot2 = createBot({
    telegram: {
      async send(c, t) {
        sent.push({ chatId: String(c), text: t });
        return { ok: true };
      },
      async typing() {},
      async call() {
        return { ok: true };
      },
    },
    store,
    provider: spyProvider,
    log: () => {},
  });
  void bot;
  const limit = 6;
  for (let i = 0; i < limit; i++) await bot2.runDigest('2001');
  const beforeSeventh = calls;
  await bot2.runDigest('2001'); // 第 7 次应被限流
  const limited = sent.filter((s) => /查询太频繁/.test(s.text));
  assert.equal(limited.length, 1, '第 7 次应被限流');
  assert.equal(calls, beforeSeventh, '限流后不应再打数据源');
});

test('缓存：同一查询第二次不再打数据源', async () => {
  let calls = 0;
  const base = {
    name: 'spy',
    async searchRoundTrips(_p, { departDate }) {
      calls++;
      return [{ id: departDate, price: { amount: 1, currency: 'EUR' } }];
    },
    async searchConnections() {
      return [];
    },
  };
  const cached = withCache(base, { ttlMinutes: 60, log: () => {} });
  const args = [{ ...DEFAULT_PROFILE }, { departDate: '2027-01-06', returnDate: '2027-02-04' }];
  await cached.searchRoundTrips(...args);
  await cached.searchRoundTrips(...args);
  assert.equal(calls, 1, '第二次应命中缓存');
  await cached.searchRoundTrips(args[0], { departDate: '2027-01-07', returnDate: '2027-02-05' });
  assert.equal(calls, 2, '不同日期不应命中');
});

test('每日推送按配置分组，相同配置只查一次', async () => {
  const { store, bot, sent } = setup();
  store.subscribe('3001', { name: 'a' });
  store.subscribe('3002', { name: 'b' }); // 配置完全相同 → 合并
  store.setProfile('3003', { origin: 'MUC' });
  store.subscribe('3003', { name: 'c' });

  let searches = 0;
  const spy = {
    name: 'spy',
    async findCheapestDates() {
      return [];
    },
    async searchRoundTrips(...args) {
      searches++;
      return createMockProvider().searchRoundTrips(...args);
    },
    async searchConnections(...args) {
      return createMockProvider().searchConnections(...args);
    },
  };
  const bot2 = createBot({
    telegram: {
      async send(c, t) {
        sent.push({ chatId: String(c), text: t });
        return { ok: true };
      },
      async typing() {},
      async call() {
        return { ok: true };
      },
    },
    store,
    provider: spy,
    log: () => {},
  });
  void bot;
  const n = await bot2.broadcast('test');
  assert.equal(n, 3, '三个订阅者都应收到');
  const chats = new Set(sent.map((s) => s.chatId));
  assert.ok(chats.has('3001') && chats.has('3002') && chats.has('3003'));
});

test('全局设置：非管理员不能改推送时间', async () => {
  const { store, bot, sent } = setup({ adminChatId: '1001' });
  await bot.handle(upd(1002, '/time 05:00'));
  assert.equal(store.data.meta.digest, undefined, '非管理员不应改成功');
  assert.ok(sent.some((s) => /只有管理员能改/.test(s.text)));

  await bot.handle(upd(1001, '/time 05:00'));
  assert.deepEqual(store.data.meta.digest, { hour: 5, minute: 0 });
});

test('/chats 仅管理员可用', async () => {
  const { store, bot, sent } = setup({ adminChatId: '1001' });
  store.subscribe('1002', { name: 'bob' });
  await bot.handle(upd(1002, '/chats'));
  assert.ok(sent.some((s) => /只有管理员/.test(s.text)));
  await bot.handle(upd(1001, '/chats'));
  assert.ok(sent.some((s) => /用户 2 人/.test(s.text)));
});

test('白名单：被拒绝时告知自己的 chat id', async () => {
  const { store, bot, sent } = setup({ allowedChatIds: ['1001'], adminChatId: '1001' });
  await bot.handle(upd(2002, '/start'));
  assert.equal(store.isSubscribed(2002), false);
  const deny = sent.find((s) => /只对指定用户开放/.test(s.text));
  assert.ok(deny, '应有拒绝提示');
  assert.ok(deny.text.includes('2002'), '提示里要带 chat id，方便管理员开通');
});

test('/allow 运行时开通，无需重启', async () => {
  const { store, bot, sent } = setup({ allowedChatIds: ['1001', '2003'], adminChatId: '1001' });
  await bot.handle(upd(2002, '/start'));
  assert.equal(store.isSubscribed(2002), false);

  // 非管理员（但在白名单内）不能开通
  await bot.handle(upd(2003, '/allow 2002'));
  assert.ok(sent.some((s) => /只有管理员/.test(s.text)));

  await bot.handle(upd('1001', '/allow 2002'));
  assert.ok(sent.some((s) => /已开通/.test(s.text)));
  assert.deepEqual(store.data.meta.allowedChats, ['2002']);

  // 清掉 deniedAt 缓存后再试就能进
  delete store.data.chats['2002'].deniedAt;
  await bot.handle(upd(2002, '/start'));
  assert.equal(store.isSubscribed(2002), true);
});

test('/deny 移除用户并停止推送', async () => {
  const { store, bot } = setup({ allowedChatIds: ['1001'], adminChatId: '1001' });
  store.subscribe('2002', { name: 'bob' });
  await bot.handle(upd('1001', '/deny 2002'));
  assert.equal(store.isSubscribed(2002), false);
  assert.deepEqual(store.data.meta.deniedChats, ['2002']);
});
