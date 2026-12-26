import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store.js';
import { createBot } from '../src/bot.js';
import { createMockProvider } from '../src/providers/mock.js';
import { config as appConfig } from '../src/config.js';

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fa-'));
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
  // 测试隔离：不读 .env 里的白名单/管理员，否则行为随环境变
  const bot = createBot({
    telegram,
    store,
    provider: createMockProvider(),
    log: () => {},
    config: { ...appConfig, adminChatId: '', allowedChatIds: [] },
  });
  return { store, bot, sent, dir };
}

const upd = (chatId, text) => ({
  message: { text, chat: { id: chatId }, from: { username: 'tester', first_name: 'T' } },
});

test('/start 会订阅并回 chat id', async () => {
  const { store, bot, sent } = setup();
  await bot.handle(upd(42, '/start'));
  assert.ok(store.isSubscribed(42));
  assert.match(sent[0].text, /42/);
});

test('/range 修改窗口', async () => {
  const { store, bot, sent } = setup();
  await bot.handle(upd(1, '/range 2027-01-15 2027-02-10'));
  const p = store.profile(1);
  assert.equal(p.windowStart, '2027-01-15');
  assert.equal(p.windowEnd, '2027-02-10');
  assert.match(sent.at(-1).text, /2027-01-15 ~ 2027-02-10/);
});

test('/days 28-30 解析成 29±1', async () => {
  const { store, bot, sent } = setup();
  await bot.handle(upd(1, '/days 28-30'));
  const p = store.profile(1);
  assert.equal(p.tripDays, 29);
  assert.equal(p.tripTolerance, 1);
  assert.match(sent.at(-1).text, /28–30 天/);
});

test('/budget 0 取消上限', async () => {
  const { store, bot } = setup();
  await bot.handle(upd(1, '/budget 650'));
  assert.equal(store.profile(1).maxPrice, 650);
  await bot.handle(upd(1, '/budget 0'));
  assert.equal(store.profile(1).maxPrice, null);
});

test('/direct 切换', async () => {
  const { store, bot } = setup();
  await bot.handle(upd(1, '/direct on'));
  assert.equal(store.profile(1).directOnly, true);
  await bot.handle(upd(1, '/direct off'));
  assert.equal(store.profile(1).directOnly, false);
});

test('/subscribe 与 /stop', async () => {
  const { store, bot } = setup();
  await bot.handle(upd(7, '/start'));
  await bot.handle(upd(7, '/stop'));
  assert.equal(store.isSubscribed(7), false);
  await bot.handle(upd(7, '/subscribe'));
  assert.equal(store.isSubscribed(7), true);
});

test('自然语言：1月20日出发待9天 预算700', async () => {
  const { store, bot, sent } = setup();
  await bot.handle(upd(3, '1月20日出发，待9天，预算700'));
  const p = store.profile(3);
  // 今天是 2026-11-09，「1月20日」应理解为 2027 年
  assert.equal(p.windowStart, '2027-01-20');
  assert.equal(p.tripDays, 9);
  assert.equal(p.maxPrice, 700);
  assert.ok(sent.some((s) => /合计|没有符合条件/.test(s.text)), '应触发一次查询');
});

test('自然语言：直飞有哪些', async () => {
  const { store, bot, sent } = setup();
  await bot.handle(upd(4, '直飞有哪些'));
  assert.equal(store.profile(4).directOnly, true);
  assert.ok(sent.length >= 2);
});

test('state.json 持久化后能读回', async () => {
  const { store, bot, dir } = setup();
  await bot.handle(upd(9, '/range 2027-02-01 2027-02-20'));
  const again = new Store(dir);
  assert.equal(again.profile(9).windowStart, '2027-02-01');
  assert.ok(again.isSubscribed(9));
  void store;
});
