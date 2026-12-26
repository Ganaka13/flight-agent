import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store.js';
import { createBot } from '../src/bot.js';
import { createMockProvider } from '../src/providers/mock.js';
import { extractPlaces, extractRoute, resolvePlace } from '../src/places.js';
import { buildDigest } from '../src/search.js';
import { parseDateIntents, parseWeekdays, weekdayLabel, weekdayNum } from '../src/parse-dates.js';
import { parseWithLlm } from '../src/nlu.js';
import { parseArrivalWindow } from '../src/parse-time.js';
import { DEFAULT_PROFILE, config as appConfig } from '../src/config.js';

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fa-route-'));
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
  // 测试环境隔离：不要读 .env 里的管理员/白名单，否则行为随环境变化
  const bot = createBot({
    telegram,
    store,
    provider: createMockProvider(),
    log: () => {},
    config: { ...appConfig, adminChatId: '', allowedChatIds: [] },
  });
  return { store, bot, sent, dir };
}

const upd = (chatId, text) => ({ message: { text, chat: { id: chatId }, from: { username: 't' } } });

test('地点解析：中文名 / 英文名 / 三字码', () => {
  assert.equal(resolvePlace('柏林'), 'BER');
  assert.equal(resolvePlace('Berlin'), 'BER');
  assert.equal(resolvePlace('ber'), 'BER');
  assert.equal(resolvePlace('慕尼黑'), 'MUC');
  assert.equal(resolvePlace('münchen'), 'MUC');
  assert.equal(resolvePlace('烟台'), 'YNT');
  assert.equal(resolvePlace('pek'), 'PEK');
  assert.equal(resolvePlace('火星'), null);
  assert.equal(resolvePlace(''), null);
});

test('从一句话里按顺序提取城市', () => {
  assert.deepEqual(extractPlaces('慕尼黑飞北京再到烟台'), ['MUC', 'PEK', 'YNT']);
  assert.deepEqual(extractPlaces('从柏林到北京'), ['BER', 'PEK']);
  assert.deepEqual(extractPlaces('直飞有哪些'), []);
  assert.deepEqual(extractPlaces('北京 北京 烟台'), ['PEK', 'YNT']);
});

test('/route 换航线（中文）', async () => {
  const { store, bot, sent } = setup();
  await bot.handle(upd(1, '/route 慕尼黑 北京 烟台'));
  const p = store.profile(1);
  assert.equal(p.origin, 'MUC');
  assert.equal(p.destination, 'PEK');
  assert.equal(p.final, 'YNT');
  assert.ok(sent.some((s) => /新航线：MUC → PEK → YNT/.test(s.text)));
});

test('/route 带 off 表示不要国内接续', async () => {
  const { store, bot } = setup();
  await bot.handle(upd(1, '/route MUC PEK off'));
  const p = store.profile(1);
  assert.equal(p.origin, 'MUC');
  assert.equal(p.destination, 'PEK');
  assert.equal(p.final, '');
});

test('/route 不认识的词会报错且不改配置', async () => {
  const { store, bot, sent } = setup();
  await bot.handle(upd(1, '/route 柏林 火星 烟台'));
  const p = store.profile(1);
  assert.equal(p.origin, DEFAULT_PROFILE.origin);
  assert.ok(sent.some((s) => /认不出/.test(s.text)));
});

test('/route 无参数恢复默认', async () => {
  const { store, bot } = setup();
  await bot.handle(upd(1, '/route MUC PEK off'));
  await bot.handle(upd(1, '/route'));
  const p = store.profile(1);
  assert.equal(p.origin, DEFAULT_PROFILE.origin);
  assert.equal(p.final, DEFAULT_PROFILE.final);
});

test('/time 改推送时间并持久化', async () => {
  const { store, bot, dir } = setup();
  await bot.handle(upd(1, '/time 09:15'));
  assert.deepEqual(store.data.meta.digest, { hour: 9, minute: 15 });
  const again = new Store(dir);
  assert.deepEqual(again.data.meta.digest, { hour: 9, minute: 15 });
  await bot.handle(upd(1, '/time 25:00'));
  assert.deepEqual(store.data.meta.digest, { hour: 9, minute: 15 }, '非法时间不应写入');
});

test('自然语言里带城市会自动换航线', async () => {
  const { store, bot } = setup();
  await bot.handle(upd(2, '慕尼黑飞北京，1月10日出发待29天'));
  const p = store.profile(2);
  assert.equal(p.origin, 'MUC');
  assert.equal(p.destination, 'PEK');
  assert.equal(p.windowStart, '2027-01-10');
  assert.equal(p.tripDays, 29);
});

test('目的城市=终点时不搜衔接段，也不罚分', async () => {
  const digest = await buildDigest(createMockProvider(), { ...DEFAULT_PROFILE, origin: 'BER', destination: 'PEK', final: '' });
  assert.ok(digest.itineraries.length > 0);
  for (const it of digest.itineraries) {
    assert.equal(it.connection, null);
    assert.equal(it.noConnectionNeeded, true);
    assert.equal(it.totalPrice, it.longHaul.price.amount);
  }
});

test('自然语言：出发区间 + 返回区间', async () => {
  const { store, bot } = setup();
  await bot.handle(upd(11, '1月5号到1月15号出发，2月5号到2月15号回'));
  const p = store.profile(11);
  assert.equal(p.windowStart, '2027-01-05');
  assert.equal(p.windowEnd, '2027-01-15');
  assert.equal(p.returnStart, '2027-02-05');
  assert.equal(p.returnEnd, '2027-02-15');
  // 中点反推停留天数：1/10 → 2/10 = 31 天
  assert.equal(p.tripDays, 31);
});

test('/return 设置与取消返回窗口', async () => {
  const { store, bot, sent } = setup();
  await bot.handle(upd(12, '/return 2027-02-05 2027-02-15'));
  let p = store.profile(12);
  assert.equal(p.returnStart, '2027-02-05');
  assert.equal(p.returnEnd, '2027-02-15');
  await bot.handle(upd(12, '/return off'));
  p = store.profile(12);
  assert.equal(p.returnStart, null);
  assert.ok(sent.some((s) => /已取消/.test(s.text)));
});

test('返回窗口生效：所有回程都落在区间内', async () => {
  const digest = await buildDigest(createMockProvider(), {
    ...DEFAULT_PROFILE,
    windowStart: '2027-01-05',
    windowEnd: '2027-01-15',
    returnStart: '2027-02-05',
    returnEnd: '2027-02-15',
  });
  assert.ok(digest.itineraries.length > 0);
  for (const it of digest.itineraries) {
    assert.ok(it.returnDate >= '2027-02-05' && it.returnDate <= '2027-02-15', `回程 ${it.returnDate} 应在区间内`);
  }
});

test('日期区间：省略月份的端点（12月19到22）和两位年份（27年1月7号）', () => {
  const r = parseDateIntents('柏林到成都，12月19到22出发，27年1月7号到9号返回', {
    year: 2026,
    today: '2026-11-10',
  });
  assert.deepEqual(r.departRange, ['2026-12-19', '2026-12-22']);
  assert.deepEqual(r.returnRange, ['2027-01-07', '2027-01-09']);
  assert.equal(r.dates.length, 4, '不应产生重复日期');
});

test('日期区间：斜杠写法 12/19-12/22', () => {
  const r = parseDateIntents('12/19-12/22 出发，1/7-1/9 回', { year: 2026, today: '2026-11-10' });
  assert.deepEqual(r.departRange, ['2026-12-19', '2026-12-22']);
  assert.deepEqual(r.returnRange, ['2027-01-07', '2027-01-09']);
});

test('日期区间：跨月端点（12月30到2号）', () => {
  const r = parseDateIntents('12月30到2号出发', { year: 2026, today: '2026-11-10' });
  assert.deepEqual(r.departRange, ['2026-12-30', '2027-01-02']);
});

test('自然语言：真实用户那句话应该落到两个区间', async () => {
  const { store, bot } = setup();
  await bot.handle(upd(21, '柏林到成都，12月19到22出发，27年1月7号到9号返回'));
  const p = store.profile(21);
  assert.equal(p.origin, 'BER');
  assert.equal(p.destination, 'CTU');
  assert.equal(p.windowStart, '2026-12-19');
  assert.equal(p.windowEnd, '2026-12-22');
  assert.equal(p.returnStart, '2027-01-07');
  assert.equal(p.returnEnd, '2027-01-09');
  // 停留天数按区间中点推算：12/20 → 1/8 = 19 天
  assert.equal(p.tripDays, 19);
});

test('方向解析：从新加坡到烟台（别名表原来的缺口）', () => {
  const r = extractRoute('帮我查1.3-1.4两天从新加坡到烟台的航班，要求尽量1.3晚一点起飞');
  assert.equal(r.origin, 'SIN');
  assert.equal(r.destination, 'YNT');
  assert.equal(r.final, null);
});

test('方向解析：柏林出发到北京 / 上海出发', () => {
  assert.deepEqual(extractRoute('柏林出发到北京'), { origin: 'BER', destination: 'PEK', final: null });
  assert.equal(extractRoute('上海出发，待30天').origin, 'PVG');
});

test('自然语言：单程 + 从新加坡到烟台', async () => {
  const { store, bot } = setup();
  await bot.handle(upd(31, '帮我查1.3-1.4两天从新加坡到烟台的航班，单程'));
  const p = store.profile(31);
  assert.equal(p.origin, 'SIN');
  assert.equal(p.destination, 'YNT');
  assert.equal(p.oneWay, true);
  assert.equal(p.windowStart, '2027-01-03', '1.3 应解析成 2027-01-03');
});

test('单程 digest：没有回程日、不查回程', async () => {
  const d = await buildDigest(createMockProvider(), {
    ...DEFAULT_PROFILE,
    origin: 'SIN',
    destination: 'YNT',
    final: '',
    oneWay: true,
    windowStart: '2027-01-03',
    windowEnd: '2027-01-03',
  });
  assert.ok(d.itineraries.length > 0);
  for (const it of d.itineraries) assert.equal(it.returnDate, null);
  assert.ok(d.notes.some((n) => /单程/.test(n)));
});

test('到达窗口解析', () => {
  assert.deepEqual(parseArrivalWindow('要求1.4早上6点前后到达'), { after: '04:30', before: '07:30', reason: '前后±90分钟' });
  assert.deepEqual(parseArrivalWindow('要6点前落地'), { after: null, before: '06:00', reason: '之前' });
  assert.deepEqual(parseArrivalWindow('下午3点以后到'), { after: '15:00', before: null, reason: '之后' });
  assert.equal(parseArrivalWindow('1月10号出发待29天'), null);
  assert.equal(parseArrivalWindow('柏林到北京'), null, '没有时间点就不算');
});

test('/arrive 设置与取消', async () => {
  const { store, bot, sent } = setup();
  await bot.handle(upd(41, '/arrive 05:00-08:00'));
  let p = store.profile(41);
  assert.equal(p.arriveAfter, '05:00');
  assert.equal(p.arriveBefore, '08:00');
  await bot.handle(upd(41, '/arrive 6点前'));
  p = store.profile(41);
  assert.equal(p.arriveAfter, null);
  assert.equal(p.arriveBefore, '06:00');
  await bot.handle(upd(41, '/arrive off'));
  assert.equal(store.profile(41).arriveBefore, null);
  assert.ok(sent.some((s) => /已取消到达时间/.test(s.text || s)));
});

test('自然语言：包含到达时间会写入配置', async () => {
  const { store, bot } = setup();
  await bot.handle(upd(42, '从新加坡到烟台，1.3出发，单程，要1.4早上6点前后到达'));
  const p = store.profile(42);
  assert.equal(p.origin, 'SIN');
  assert.equal(p.oneWay, true);
  assert.equal(p.arriveAfter, '04:30');
  assert.equal(p.arriveBefore, '07:30');
});

test('到达窗口过滤：留下的都在窗口内', async () => {
  const d = await buildDigest(createMockProvider(), {
    ...DEFAULT_PROFILE,
    windowStart: '2027-01-05',
    windowEnd: '2027-01-25',
    arriveAfter: '00:00',
    arriveBefore: '12:00',
  });
  for (const it of d.itineraries) {
    const arrive = it.connection ? it.connection.outbound.arriveAt : it.longHaul.outbound.arriveAt;
    const t = arrive.slice(11, 16);
    assert.ok(t >= '00:00' && t <= '12:00', `到达 ${t} 应在窗口内`);
  }
});

test('星期偏好解析', () => {
  assert.deepEqual(parseWeekdays('出发时间最好是周三到周五'), [3, 4, 5]);
  assert.deepEqual(parseWeekdays('周末走'), [6, 7]);
  assert.deepEqual(parseWeekdays('工作日出发'), [1, 2, 3, 4, 5]);
  assert.equal(parseWeekdays('待四周'), null);
  assert.equal(weekdayNum('2027-02-10'), 3, '2027-02-10 是周三');
  assert.equal(weekdayLabel([3, 4, 5]), '周三–周五');
});

test('/weekday 设置与取消', async () => {
  const { store, bot, sent } = setup();
  await bot.handle(upd(51, '/weekday 三-五'));
  assert.deepEqual(store.profile(51).departWeekdays, [3, 4, 5]);
  assert.ok(sent.some((s) => /周三–周五/.test(s.text || s)));
  await bot.handle(upd(51, '/weekday off'));
  assert.deepEqual(store.profile(51).departWeekdays, []);
});

test('只说星期偏好时，不改变出发窗口', async () => {
  const { store, bot } = setup();
  await bot.handle(upd(52, '/range 2027-01-05 2027-01-25'));
  const before = store.profile(52);
  await bot.handle(upd(52, '出发时间最好是周三到周五'));
  const after = store.profile(52);
  assert.equal(after.windowStart, before.windowStart, '出发窗口不能被改');
  assert.equal(after.windowEnd, before.windowEnd);
  assert.deepEqual(after.departWeekdays, [3, 4, 5]);
});

test('AI 只说星期偏好时也不会改日期（sanitize 兜底）', async () => {
  const llm = {
    enabled: true,
    async complete() {
      // 模型多管闲事地给了个窗口
      return '{"windowStart":"2027-02-10","windowEnd":"2027-02-17","departWeekdays":[3,4,5]}';
    },
  };
  const out = await parseWithLlm(llm, { text: '出发时间最好是周三到周五', today: '2026-11-10', tz: 'Europe/Berlin' });
  assert.equal(out.windowStart, undefined, '窗口必须被丢掉');
  assert.equal(out.windowEnd, undefined);
  assert.deepEqual(out.departWeekdays, [3, 4, 5]);
});
