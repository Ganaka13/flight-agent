// 2026-12 排查出的问题的回归测试。日期一律相对「今天」推算，不写死。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Store } from '../src/store.js';
import { createBot } from '../src/bot.js';
import { DEFAULT_PROFILE, config as appConfig } from '../src/config.js';
import { buildDigest } from '../src/search.js';
import { HELP, formatStatus } from '../src/format.js';
import { mentionsPlace, sanitize } from '../src/nlu.js';
import { weekdayNum } from '../src/parse-dates.js';
import { extractRoute } from '../src/places.js';
import { startScheduler } from '../src/schedule.js';
import { addDays, localNow } from '../src/util.js';
import { withCache } from '../src/providers/cache.js';
import { createChainProvider, pauseMsFor } from '../src/providers/chain.js';
import { createRequestCounter } from '../src/providers/index.js';
import { buildItinerary } from '../src/providers/offer.js';
import { createSerpApiProvider } from '../src/providers/serpapi.js';

const TODAY = localNow(appConfig.tz).date;
const day = (n) => addDays(TODAY, n);
const tmpStore = () => new Store(fs.mkdtempSync(path.join(os.tmpdir(), 'fa-reg-')));

/** 造一条报价：via 不为空就是一次中转 */
function offer(from, to, date, { price = 500, via = null, minutes = 600, flight = 'XX1' } = {}) {
  const seg = (fn, a, b, dep, arr) => ({ carrier: 'XX', carrierName: 'XX', flightNumber: fn, from: a, to: b, depart: `${date}T${dep}`, arrive: `${date}T${arr}` });
  const segments = via
    ? [seg(flight, from, via, '06:00', '09:00'), seg(`${flight}9`, via, to, '11:00', '20:00')]
    : [seg(flight, from, to, '08:00', '18:00')];
  return { id: `${flight}-${date}`, carrier: 'XX', carrierName: 'XX', price: { amount: price, currency: 'EUR' }, outbound: buildItinerary(segments, { durationMinutes: minutes }), inbound: null };
}

/** 记录每次查询的假数据源；reply 可自定义返回 */
function spyProvider(reply = (p, { departDate }) => [offer(p.origin, p.destination, departDate)]) {
  const calls = [];
  return {
    name: 'spy',
    calls,
    async searchRoundTrips(profile, args) {
      calls.push({ origin: profile.origin, destination: profile.destination, ...args });
      return reply(profile, args);
    },
    async searchConnections() {
      return [];
    },
  };
}

function setup({ provider = spyProvider(), config = {}, send = null } = {}) {
  const store = tmpStore();
  const sent = [];
  const telegram = {
    async send(chatId, text) {
      if (send) await send(chatId, text);
      sent.push({ chatId: String(chatId), text });
      return { ok: true };
    },
    async typing() {},
  };
  const bot = createBot({ telegram, store, provider, log: () => {}, llm: { enabled: false }, config: { ...appConfig, adminChatId: '1', allowedChatIds: [], ...config } });
  const say = (id, text) => bot.handle({ message: { text, chat: { id }, from: { username: `u${id}` } } });
  return { store, sent, bot, say, provider };
}

// ---------------- 1. 出发窗口过期 ----------------

const EXPIRED = { windowStart: day(-7), windowEnd: day(-4), final: '' };

test('过期窗口：推送只提醒一次、不打数据源，改日期后自动恢复', async () => {
  const { store, sent, bot, provider } = setup();
  store.subscribe('10');
  store.setProfile('10', { ...EXPIRED, returnStart: day(12), returnEnd: day(14) });

  for (let i = 0; i < 3; i++) await bot.broadcast();
  assert.equal(sent.length, 1, '同一个过期窗口只提醒一次');
  assert.match(sent[0].text, /已经过去.*推送先暂停/s);
  assert.match(sent[0].text, /\/return/, '有返回窗口时要提醒一起改');
  assert.equal(provider.calls.length, 0);
  assert.equal(store.isSubscribed('10'), true, '是暂停，不是退订');

  store.setProfile('10', { windowStart: day(20), windowEnd: day(22), returnStart: null, returnEnd: null });
  assert.equal(await bot.broadcast(), 1);
  assert.match(sent.at(-1).text, /合计/);
});

test('过期窗口：不影响其他订阅者', async () => {
  const { store, sent, bot } = setup();
  store.subscribe('10');
  store.setProfile('10', EXPIRED);
  store.subscribe('11');
  store.setProfile('11', { windowStart: day(20), windowEnd: day(22), final: '' });
  assert.equal(await bot.broadcast(), 1);
  assert.match(sent.find((s) => s.chatId === '11').text, /合计/);
});

test('过期窗口：提醒没发出去时下一轮要重试', async () => {
  let offline = true;
  const { store, sent, bot } = setup({ send: async () => { if (offline) throw new Error('fetch failed'); } });
  store.subscribe('10');
  store.setProfile('10', EXPIRED);
  assert.equal(await bot.broadcast(), 0, '返回 0，调度器才会稍后重试');
  offline = false;
  assert.equal(await bot.broadcast(), 1);
  assert.equal(sent.length, 1);
});

test('过期窗口：全员过期时调度器当天收工，不会反复触发', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] }); // 调度器每轮 sleep 60 秒，不模拟的话进程要干等
  const { store, bot } = setup();
  store.subscribe('10');
  store.setProfile('10', EXPIRED);
  await bot.broadcast(); // 已经提醒过
  const s = startScheduler({ config: { tz: appConfig.tz, digest: { hour: 0, minute: 0 }, digestEveryDays: 1 }, store, log: () => {}, run: () => bot.broadcast() });
  await new Promise((r) => setImmediate(r));
  s.stop();
  assert.equal(store.data.meta.lastDigestDate, TODAY);
});

test('过期窗口：手动 /digest 说明原因，且不占查询次数', async () => {
  const { store, sent, say, provider } = setup({ config: { rateLimit: { digestsPerHour: 1 } } });
  store.setProfile('10', EXPIRED);
  store.subscribe('10');
  await say(10, '/digest');
  await say(10, '/digest');
  assert.ok(sent.every((s) => /已经过去/.test(s.text)));
  assert.equal(provider.calls.length, 0);
});

test('窗口最后一天就是今天时还能查', async () => {
  const digest = await buildDigest(spyProvider(), { ...DEFAULT_PROFILE, final: '', windowStart: day(-3), windowEnd: TODAY });
  assert.equal(digest.itineraries[0].departDate, TODAY);
});

// ---------------- 2. 多出发地 ----------------

const MULTI = { origins: ['YNT', 'TAO'], origin: 'YNT', destination: 'HKT', final: '', windowStart: day(30), windowEnd: day(30) };
// 烟台：便宜但要中转；青岛：贵但直飞
const multiReply = (p, { departDate }) => [
  p.origin === 'YNT'
    ? offer('YNT', 'HKT', departDate, { price: 300, via: 'PVG', minutes: 900, flight: 'YN1' })
    : offer('TAO', 'HKT', departDate, { price: 600, minutes: 300, flight: 'TA1' }),
];

test('多出发地：合并后按用户选的方式排序，链接指向各自出发地', async () => {
  for (const [sortBy, expected] of [['time', ['tao', 'ynt']], ['price', ['ynt', 'tao']]]) {
    const { store, sent, say } = setup({ provider: spyProvider(multiReply) });
    store.setProfile('10', { ...MULTI, sortBy });
    await say(10, '/digest');
    const links = [...sent.at(-1).text.matchAll(/fluge\/(\w+)\/hkt/g)].map((m) => m[1]);
    assert.deepEqual(links, expected, `sortBy=${sortBy}`);
  }
});

test('多出发地：/route 或一句话换航线后，只查新出发地', async () => {
  for (const text of ['/route 柏林 北京 off', '从柏林到北京']) {
    const { store, say, provider } = setup();
    store.setProfile('10', MULTI);
    await say(10, text);
    assert.deepEqual([...new Set(provider.calls.map((c) => c.origin))], ['BER'], text);
  }
});

test('多出发地：/origins 和无关设置不受影响', async () => {
  const { store, say } = setup();
  await say(10, '/origins 烟台 青岛');
  await say(10, '/budget 700');
  assert.deepEqual(store.profile('10').origins, ['YNT', 'TAO']);
});

// ---------------- 3. /deny ----------------

test('/deny 之后真的用不了，/allow 可以恢复', async () => {
  // 77 写在 .env 白名单里、78 是运行时开通的，两种都要能移除
  const { store, sent, say } = setup({ config: { allowedChatIds: ['1', '77'] } });
  await say(1, '/allow 78');
  for (const id of [77, 78]) {
    await say(id, '/id');
    await say(1, `/deny ${id}`);
    sent.length = 0;
    await say(id, '/subscribe');
    assert.match(sent[0].text, /只对指定用户开放/);
    assert.equal(store.isSubscribed(id), false);
  }
  sent.length = 0;
  await say(1, '/allow');
  assert.ok(!/77|78/.test(sent[0].text), '白名单列表不再显示被移除的人');

  await say(1, '/allow 77');
  sent.length = 0;
  await say(77, '/id');
  assert.match(sent[0].text, /chat id/);
});

test('/deny 把人移光后不会变回公开模式；管理员不会锁死自己', async () => {
  const { sent, say } = setup();
  await say(1, '/allow 77');
  await say(1, '/deny 77');
  await say(1, '/deny 1');
  assert.match(sent.at(-1).text, /不能移除管理员/);
  sent.length = 0;
  await say(99, '/id');
  assert.match(sent.find((s) => s.chatId === '99').text, /只对指定用户开放/);
  await say(1, '/id');
  assert.match(sent.at(-1).text, /chat id/);
});

// ---------------- 4. 失效数据源暂停 ----------------

const MONTHLY = 'SkyScrapper 429: {"message":"You have exceeded the MONTHLY quota for Requests on your current plan, BASIC."}';

function brokenSource(message) {
  const src = { name: 'sky', hits: 0 };
  for (const m of ['findCheapestDates', 'searchRoundTrips', 'searchConnections']) {
    src[m] = async () => {
      src.hits++;
      throw new Error(message);
    };
  }
  return src;
}

test('暂停时长：配额/授权类 6 小时，限流 1 分钟，其他不停', () => {
  const hours = (m) => pauseMsFor(m) / 3600e3;
  assert.equal(hours(MONTHLY), 6);
  assert.equal(hours('SkyScrapper 403: {"message":"You are not subscribed to this API."}'), 6);
  assert.equal(hours('SerpAPI: Your account has run out of searches.'), 6);
  assert.equal(hours('Travelpayouts 401: Unauthorized'), 6);
  assert.equal(pauseMsFor('SkyScrapper 429: {"message":"Too many requests"}'), 60_000);
  for (const m of ["SerpAPI: Google Flights hasn't returned any results for this query.", 'fetch failed', 'SkyScrapper 500: 403', '']) {
    assert.equal(pauseMsFor(m), 0, m);
  }
});

test('降级链：配额用完的源只试一次，到点再恢复', async () => {
  let clock = 0;
  const sky = brokenSource(MONTHLY);
  const chain = createChainProvider([sky, spyProvider()], { now: () => clock });
  await chain.findCheapestDates(DEFAULT_PROFILE);
  for (let i = 0; i < 5; i++) {
    const offers = await chain.searchRoundTrips(DEFAULT_PROFILE, { departDate: day(i) });
    assert.equal(offers.length, 1, '备源照常工作');
  }
  assert.equal(sky.hits, 1);
  clock += 6 * 3600e3 + 1;
  await chain.searchRoundTrips(DEFAULT_PROFILE, { departDate: day(9) });
  assert.equal(sky.hits, 2);
});

test('降级链：断网不触发暂停；全部暂停时给出明确提示', async () => {
  const flaky = brokenSource('fetch failed');
  const chain = createChainProvider([flaky, spyProvider()]);
  for (let i = 0; i < 3; i++) await chain.searchRoundTrips(DEFAULT_PROFILE, { departDate: day(i) });
  assert.equal(flaky.hits, 3);

  const dead = createChainProvider([brokenSource(MONTHLY), brokenSource(MONTHLY)]);
  await assert.rejects(() => dead.searchRoundTrips(DEFAULT_PROFILE, {}), /MONTHLY/);
  await assert.rejects(() => dead.searchRoundTrips(DEFAULT_PROFILE, {}), /所有数据源都在暂停/);
});

// ---------------- 5. 配额统计 ----------------

test('配额：只记真实请求，命中缓存和被拒的请求不算', async () => {
  const store = tmpStore();
  const real = globalThis.fetch;
  let status = 200;
  let fetches = 0;
  globalThis.fetch = async () => {
    fetches++;
    const body = { best_flights: [{ price: 500, flights: [{ flight_number: 'XX 1', departure_airport: { id: 'BER', time: `${day(30)} 08:00` }, arrival_airport: { id: 'PEK', time: `${day(30)} 18:00` } }] }] };
    return { ok: status < 400, status, text: async () => JSON.stringify(status < 400 ? body : { error: 'nope' }) };
  };
  try {
    const serp = createSerpApiProvider({ key: 'K' }, { onRequest: createRequestCounter(store, 'serpapi') });
    const cached = withCache(serp);
    const ask = (n) => cached.searchRoundTrips(DEFAULT_PROFILE, { departDate: day(n), returnDate: null });
    await ask(30);
    await ask(30);
    await ask(31);
    assert.deepEqual(store.todayApiCalls(), { serpapi: 2 });
    status = 429;
    await assert.rejects(() => ask(32));
    assert.equal(fetches, 3);
    assert.deepEqual(store.todayApiCalls(), { serpapi: 2 }, '429 不扣配额');
  } finally {
    globalThis.fetch = real;
  }
});

test('配额：按月累计整月，忽略旧版的合并计数，/status 显示占比', () => {
  const store = tmpStore();
  const month = new Date().toISOString().slice(0, 7);
  store.data.meta.apiCalls = {};
  for (let d = 1; d <= 28; d++) store.data.meta.apiCalls[`${month}-${String(d).padStart(2, '0')}`] = { serpapi: 5, 'skyscanner+serpapi': 99 };
  store.bumpApiCall('serpapi');
  const used = store.monthApiCalls();
  assert.deepEqual(used, { serpapi: 141 });
  const text = formatStatus(DEFAULT_PROFILE, { tz: 'UTC', digest: { hour: 8, minute: 30 }, quota: { serpapi: { today: 6, month: used.serpapi } } });
  assert.match(text, /配额 serpapi：今日 6 次 · 本月 141 \/ 250（56%）/);
});

// ---------------- 6. Telegram HTML ----------------

/** 按 Telegram 的规则检查：< 只能是受支持的标签，& 只能是实体，否则整条消息会被拒收 */
function assertTelegramHtml(text) {
  const rest = text.replace(/<\/?(b|i|u|s|code|pre)>|<a href="[^"<>]*">|<\/a>/g, '');
  assert.ok(!/[<>]/.test(rest), `有未转义的尖括号：${rest.match(/.{0,20}[<>].{0,20}/)?.[0]}`);
  assert.ok(!/&(?!(amp|lt|gt|quot|#\d+);)/.test(rest), '有未转义的 &');
}

test('所有指令的回复都是 Telegram 能接受的 HTML', async () => {
  assertTelegramHtml(HELP);
  const { store, sent, say } = setup();
  store.setProfile('1', { windowStart: day(30), windowEnd: day(32), final: '' });
  const cmds = ['ai', 'stopover', 'watch', 'sort', 'origins', 'weekday', 'arrive', 'oneway', 'undo', 'allow', 'deny', 'chats', 'start', 'help', 'status', 'route', 'return', 'time', 'range', 'days', 'budget', 'direct', 'top', 'conn', 'subscribe', 'stop', 'id'];
  for (const c of cmds) await say(1, `/${c}`);
  for (const t of ['/route <x> 北京', '/route 柏林', '/origins <x> 青岛', '/watch <x> BKK HKT', '/watch', '/<x>', '/stopover <x>', '<x>']) await say(1, t);
  assert.ok(sent.length > cmds.length);
  for (const { text } of sent) assertTelegramHtml(text);
});

// ---------------- 7. 星期偏好 ----------------

const FOUR_WEEKS = { ...DEFAULT_PROFILE, final: '', windowStart: day(30), windowEnd: day(57), dateStep: 7, candidateDates: 2 };

test('星期偏好：七天采样间隔下，每个星期几都查得到，且不多花查询', async () => {
  const plain = spyProvider();
  await buildDigest(plain, FOUR_WEEKS);
  for (let wd = 1; wd <= 7; wd++) {
    const spy = spyProvider();
    const digest = await buildDigest(spy, { ...FOUR_WEEKS, departWeekdays: [wd] });
    assert.ok(digest.itineraries.length > 0);
    assert.ok(spy.calls.every((c) => weekdayNum(c.departDate) === wd), `周${wd}`);
    assert.ok(spy.calls.length <= plain.calls.length);
    assert.ok(!digest.notes.some((n) => /已忽略/.test(n)));
  }
});

test('星期偏好：价格日历没有那几天时，专门去查一次', async () => {
  const target = weekdayNum(day(31));
  const spy = { ...spyProvider(), async findCheapestDates() { return [{ departDate: day(30), price: 100, currency: 'EUR' }]; } };
  const digest = await buildDigest(spy, { ...FOUR_WEEKS, departWeekdays: [target] });
  assert.ok(digest.itineraries.every((x) => weekdayNum(x.departDate) === target));
});

test('星期偏好：偏好日没票就给其他日期并说明；窗口里真没有才说没有', async () => {
  const target = weekdayNum(day(30));
  const spy = spyProvider((p, { departDate }) => (weekdayNum(departDate) === target ? [] : [offer(p.origin, p.destination, departDate)]));
  const other = await buildDigest(spy, { ...FOUR_WEEKS, dateStep: 3, departWeekdays: [target] });
  assert.ok(other.itineraries.length > 0);
  assert.ok(other.notes.some((n) => /没有查到航班/.test(n)));

  const none = await buildDigest(spyProvider(), { ...FOUR_WEEKS, windowEnd: day(31), departWeekdays: [weekdayNum(day(33))] });
  assert.ok(none.notes.some((n) => /窗口内没有/.test(n)));
});

// ---------------- 8. 丢了反斜杠的正则 ----------------

test('one way / round trip 的各种写法', async () => {
  const { store, say } = setup();
  for (const t of ['BER to PEK one way', 'BER to PEK one-way', 'BER to PEK oneway']) {
    store.setProfile('10', { oneWay: false });
    await say(10, t);
    assert.equal(store.profile('10').oneWay, true, t);
  }
  await say(10, 'BER to PEK round trip');
  assert.equal(store.profile('10').oneWay, false);
});

test('/weekday 支持空格分隔，也不拆散带空格的区间', async () => {
  const { store, say } = setup();
  for (const [arg, expected] of [['三 五', [3, 5]], ['一,四', [1, 4]], ['三-五', [3, 4, 5]], ['三 - 五', [3, 4, 5]], ['三到五', [3, 4, 5]], ['周末', [6, 7]]]) {
    await say(10, `/weekday ${arg}`);
    assert.deepEqual(store.profile('10').departWeekdays, expected, arg);
  }
});

test('/arrive 支持跨零点和省略分钟，非法时间给用法', async () => {
  const { store, sent, say } = setup();
  const now = () => [store.profile('10').arriveAfter, store.profile('10').arriveBefore];
  for (const [arg, expected] of [['05:00-08:00', ['05:00', '08:00']], ['5:30 到 8:00', ['05:30', '08:00']], ['22:00-02:00', ['22:00', '02:00']], ['5-8', ['05:00', '08:00']], ['6点前', [null, '06:00']]]) {
    await say(10, `/arrive ${arg}`);
    assert.deepEqual(now(), expected, arg);
  }
  await say(10, '/arrive 25:00-26:00');
  assert.match(sent.at(-1).text, /用法/);
});

test('出发地识别容忍空格', () => {
  assert.equal(extractRoute('柏林 出发，待10天').origin, 'BER');
  assert.equal(extractRoute('柏林出发，待10天').origin, 'BER');
  assert.equal(extractRoute('BER departing in May').origin, 'BER');
});

test('AI 结果校验：城市必须真的出现过，汉字紧挨着三字码也算', () => {
  assert.equal(mentionsPlace('my number is 5', 'BER'), false);
  for (const t of ['从BER到PEK', 'BER1月5日出发', 'fly BER-PEK', '柏林出发']) assert.equal(mentionsPlace(t, 'BER'), true, t);
});

test('AI 结果校验：说了天数/月数才采信，日期不算天数', () => {
  const days = (text, n) => sanitize({ tripDays: n }, { text })?.tripDays;
  assert.equal(days('待3个月', 90), 90);
  assert.equal(days('玩 30 天左右', 29), 29);
  assert.equal(days('来个5日游', 6), 6);
  assert.equal(days('1月10日出发', 29), undefined);
  assert.equal(days('行程1月10日开始', 29), undefined);
  assert.equal(days('下个月出发', 30), undefined);
});

// ---------------- 9. 失败提醒与 demo ----------------

test('推送失败：同一天反复重试只提醒一次，恢复后照常推送', async () => {
  let down = true;
  const provider = spyProvider((p, { departDate }) => {
    if (down) throw new Error('quota');
    return [offer(p.origin, p.destination, departDate)];
  });
  const { store, sent, bot } = setup({ provider });
  store.subscribe('10');
  store.setProfile('10', { windowStart: day(30), windowEnd: day(30), final: '' });

  for (let i = 0; i < 2; i++) assert.equal(await bot.broadcast(), 0, '返回 0，调度器才会继续重试');
  assert.equal(sent.filter((x) => /今日推送失败/.test(x.text)).length, 1);

  store.setChatFlag('10', 'failNotified', day(-1)); // 换一天
  await bot.broadcast();
  assert.equal(sent.filter((x) => /今日推送失败/.test(x.text)).length, 2, '第二天还失败要再提醒');

  down = false;
  assert.equal(await bot.broadcast(), 1);
  assert.match(sent.at(-1).text, /合计/);
});

test('demo：不受白名单影响，也不碰真实数据源', async () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const env = { ...process.env, ALLOWED_CHAT_IDS: '999', TELEGRAM_CHAT_ID: '999', FLIGHT_PROVIDER: 'serpapi', SERPAPI_KEY: 'fake', SERPAPI_BASE: 'http://127.0.0.1:1' };
  const { stdout } = await promisify(execFile)(process.execPath, ['src/cli.js', 'demo'], { cwd: root, env, timeout: 30_000 });
  assert.ok(!/只对指定用户开放|已经过去|失败/.test(stdout));
  assert.ok((stdout.match(/合计 €/g) || []).length >= 3, '三次查询都该有报价');
  assert.match(stdout, /数据源 mock/);
});
