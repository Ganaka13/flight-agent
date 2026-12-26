import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { extractJson, sanitize, needsLlm, parseWithLlm, mentionsNumber, cnToNumber, ruleConfidence } from '../src/nlu.js';
import { createLlm } from '../src/llm.js';
import { Store } from '../src/store.js';
import { createBot } from '../src/bot.js';
import { createMockProvider } from '../src/providers/mock.js';
import { config as appConfig, DEFAULT_PROFILE } from '../src/config.js';

const TODAY = '2026-11-10';

test('extractJson：容忍 ```json 包裹与前后废话', () => {
  assert.deepEqual(extractJson('```json\n{"a":1}\n```'), { a: 1 });
  assert.deepEqual(extractJson('好的，结果如下 {"a": 2} 完毕'), { a: 2 });
  assert.equal(extractJson('没有 JSON'), null);
});

test('sanitize：丢弃非法字段、纠正区间顺序、补齐单端', () => {
  const out = sanitize(
    {
      origin: 'ber',
      destination: 'PEK',
      final: null,
      windowStart: '2027-02-15',
      windowEnd: '2027-02-10', // 顺序反了
      returnStart: '2027-03-20',
      tripDays: 38.4,
      maxPrice: 900.7,
      adults: 1,
      directOnly: true,
      nonsense: 'x',
    },
    { today: TODAY },
  );
  assert.equal(out.origin, 'BER');
  assert.equal(out.destination, 'PEK');
  assert.equal(out.final, '');
  assert.equal(out.windowStart, '2027-02-10');
  assert.equal(out.windowEnd, '2027-02-15');
  assert.equal(out.returnStart, '2027-03-20');
  assert.equal(out.returnEnd, '2027-03-20', '单端要补齐');
  assert.equal(out.tripDays, 38);
  assert.equal(out.maxPrice, 901);
  assert.equal(out.directOnly, true);
  assert.equal(out.nonsense, undefined);
});

test('sanitize：过去日期被丢弃、乱七八糟的值被忽略', () => {
  const out = sanitize({ windowStart: '2025-01-01', maxPrice: -5, tripDays: 999, origin: 'BE' }, { today: TODAY });
  assert.equal(out?.windowStart, undefined);
  assert.equal(out?.maxPrice, undefined);
  assert.equal(out?.tripDays, undefined);
  assert.equal(out?.origin, undefined);
  assert.equal(out, null, '全被过滤时应返回 null');
});

test('needsLlm：该调的时候才调', () => {
  assert.equal(needsLlm('你好', {}), false);
  assert.equal(needsLlm('ok', {}), false);
  assert.equal(needsLlm('春节后从柏林飞北京', { patch: { origin: 'BER' }, dates: [] }), true);
  assert.equal(needsLlm('帮我查查', { patch: {}, wantsSearch: true }), true);
  assert.equal(needsLlm('1月5号出发', { patch: { windowStart: '2027-01-05' }, dates: [{ date: '2027-01-05' }] }), false);
});

test('parseWithLlm：把 LLM 输出喂给 sanitize', async () => {
  const llm = {
    enabled: true,
    async complete() {
      return '{"origin":"BER","destination":"PEK","windowStart":"2027-02-10","returnStart":"2027-03-10","tripDays":28}';
    },
  };
  const out = await parseWithLlm(llm, { text: '春节后从柏林飞北京，待四周', today: TODAY, tz: 'Europe/Berlin' });
  assert.equal(out.origin, 'BER');
  assert.equal(out.windowStart, '2027-02-10');
  assert.equal(out.returnStart, '2027-03-10');
  assert.equal(out.tripDays, 28);
});

test('sanitize：模型编造的机场/预算会被丢弃（原文没提就不采信）', async () => {
  const llm = {
    enabled: true,
    async complete() {
      // 模型从示例里抄来的 BER / PEK / 800，但用户这句话只说了时间
      return '{"origin":"BER","destination":"PEK","windowStart":"2027-02-10","maxPrice":800,"tripDays":28}';
    },
  };
  const out = await parseWithLlm(llm, { text: '春节后走，待四周', today: TODAY, tz: 'Europe/Berlin' });
  assert.equal(out.origin, undefined, '没提柏林就不能改航线');
  assert.equal(out.destination, undefined);
  assert.equal(out.maxPrice, undefined, '没提预算就不能设预算');
  assert.equal(out.windowStart, '2027-02-10');
  assert.equal(out.tripDays, 28, '说了「四周」可以推 28 天');
});

test('mentionsNumber / cnToNumber：中文数字也算提到', () => {
  assert.equal(cnToNumber('八百'), 800);
  assert.equal(cnToNumber('一千二'), 1200);
  assert.equal(mentionsNumber('预算八百欧', 800), true);
  assert.equal(mentionsNumber('预算800', 800), true);
  assert.equal(mentionsNumber('预算 1 800', 800), false);
  assert.equal(mentionsNumber('越便宜越好', 800), false);
});

test('llm 客户端：未配置时 enabled=false 且不请求', async () => {
  const llm = createLlm({ apiKey: '', baseUrl: 'https://x', model: 'm' }, {});
  assert.equal(llm.enabled, false);
  await assert.rejects(() => llm.complete([]), /未配置/);
});

test('llm 客户端：解析 OpenAI 兼容响应并统计 token', async () => {
  const calls = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    calls.push({ url: String(url), body: JSON.parse(opts.body) });
    return {
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          choices: [{ message: { content: '{"origin":"BER"}' } }],
          usage: { prompt_tokens: 120, completion_tokens: 10 },
        }),
    };
  };
  try {
    const logs = [];
    const llm = createLlm({ apiKey: 'K', baseUrl: 'https://api.test/v1', model: 'gpt-x', timeoutMs: 3000 }, { log: (m) => logs.push(m) });
    assert.equal(llm.enabled, true);
    const out = await llm.complete([{ role: 'user', content: 'hi' }]);
    assert.equal(out, '{"origin":"BER"}');
    assert.equal(calls[0].url, 'https://api.test/v1/chat/completions');
    assert.equal(calls[0].body.model, 'gpt-x');
    assert.match(logs.join(), /tokens/);
  } finally {
    globalThis.fetch = real;
  }
});

test('bot：规则解析失败时走 LLM，并在回复里标注', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fa-llm-'));
  const store = new Store(dir);
  const sent = [];
  const telegram = {
    async send(c, t) {
      sent.push(t);
      return { ok: true };
    },
    async typing() {},
    async call() {
      return { ok: true };
    },
  };
  let llmCalls = 0;
  const llm = {
    enabled: true,
    async complete() {
      llmCalls++;
      return '{"origin":"BER","destination":"PEK","windowStart":"2027-02-10","windowEnd":"2027-02-17","tripDays":28}';
    },
  };
  const bot = createBot({
    telegram,
    store,
    provider: createMockProvider(),
    log: () => {},
    llm,
    config: { ...appConfig, adminChatId: '', allowedChatIds: [] },
  });

  await bot.handle({ message: { text: '春节后从柏林飞北京，待四周', chat: { id: 900 }, from: { username: 'x' } } });
  assert.equal(llmCalls, 1);
  const p = store.profile(900);
  assert.equal(p.windowStart, '2027-02-10');
  assert.equal(p.tripDays, 28);
  assert.ok(sent.some((s) => /AI 解析/.test(s)), '应标注是 AI 解析的');

  // 规则能懂的普通消息不应该再花 LLM 调用
  await bot.handle({ message: { text: '你好', chat: { id: 900 }, from: { username: 'x' } } });
  assert.equal(llmCalls, 1, '闲聊不消耗 LLM');
});

test('ruleConfidence：区间端点被丢了要判定为可疑', () => {
  assert.equal(ruleConfidence('12月19到22出发', { dates: [{ date: '2026-12-19' }] }).level, 'low');
  assert.equal(
    ruleConfidence('12月19到22出发', { dates: [{ date: '2026-12-19' }, { date: '2026-12-22' }] }).level,
    'ok',
  );
  assert.equal(ruleConfidence('1月5号出发，2月5号回', { dates: [{ date: '2027-01-05' }] }).level, 'low');
  assert.equal(ruleConfidence('直飞有哪些', { dates: [] }).level, 'ok');
  assert.equal(ruleConfidence('1月5号出发待29天', { dates: [{ date: '2027-01-05' }] }).level, 'ok');
});

test('bot：规则结果可疑时自动请 AI 复核，并标注复核', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fa-review-'));
  const store = new Store(dir);
  const sent = [];
  const telegram = {
    async send(c, t) {
      sent.push(t);
      return { ok: true };
    },
    async typing() {},
    async call() {
      return { ok: true };
    },
  };
  let calls = 0;
  const llm = {
    enabled: true,
    async complete() {
      calls++;
      return '{"windowStart":"2026-12-19","windowEnd":"2026-12-22"}';
    },
  };
  const bot = createBot({
    telegram,
    store,
    provider: createMockProvider(),
    log: () => {},
    llm,
    config: { ...appConfig, adminChatId: '', allowedChatIds: [] },
  });
  // 这句话规则解析出「返回日早于出发日」→ 结果可疑 → 触发复核
  await bot.handle({ message: { text: '1月10号出发，1月5号回', chat: { id: 950 }, from: { username: 'x' } } });
  assert.equal(calls, 1, '应该调用一次 AI 复核');
  const p = store.profile(950);
  assert.equal(p.windowStart, '2026-12-19');
  assert.equal(p.windowEnd, '2026-12-22');
  assert.ok(sent.some((s) => /AI 复核/.test(s)));
});

test('bot：/ai 强制解析并套用', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fa-forced-'));
  const store = new Store(dir);
  const sent = [];
  const telegram = {
    async send(c, t) {
      sent.push(t);
      return { ok: true };
    },
    async typing() {},
    async call() {
      return { ok: true };
    },
  };
  const llm = {
    enabled: true,
    async complete() {
      return '{"origin":"BER","destination":"CTU","windowStart":"2026-12-19","windowEnd":"2026-12-22","returnStart":"2027-01-07","returnEnd":"2027-01-09"}';
    },
  };
  const bot = createBot({
    telegram,
    store,
    provider: createMockProvider(),
    log: () => {},
    llm,
    config: { ...appConfig, adminChatId: '', allowedChatIds: [] },
  });
  await bot.handle({ message: { text: '/ai 柏林到成都，12月19到22走，1月7到9号回', chat: { id: 960 }, from: { username: 'x' } } });
  const p = store.profile(960);
  assert.equal(p.destination, 'CTU');
  assert.equal(p.returnStart, '2027-01-07');
  assert.ok(sent.some((s) => /AI 解析结果/.test(s)));
});

test('bot：/ai 在未配置时给出提示', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fa-noai-'));
  const store = new Store(dir);
  const sent = [];
  const telegram = {
    async send(c, t) {
      sent.push(t);
      return { ok: true };
    },
    async typing() {},
    async call() {
      return { ok: true };
    },
  };
  const bot = createBot({
    telegram,
    store,
    provider: createMockProvider(),
    log: () => {},
    llm: { enabled: false, async complete() {} },
    config: { ...appConfig, adminChatId: '', allowedChatIds: [] },
  });
  await bot.handle({ message: { text: '/ai 随便说说', chat: { id: 970 }, from: { username: 'x' } } });
  assert.ok(sent.some((s) => /AI 未配置/.test(s)));
});

test('bot：AI 把终点城市塞进 destination 时，用规则的地点顺序纠正', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fa-order-'));
  const store = new Store(dir);
  const sent = [];
  const telegram = {
    async send(c, t) {
      sent.push(t);
      return { ok: true };
    },
    async typing() {},
    async call() {
      return { ok: true };
    },
  };
  // 故意返回错误的航线：destination 写成了烟台
  const llm = {
    enabled: true,
    async complete() {
      return '{"origin":"BER","destination":"YNT","windowStart":"2027-01-03","windowEnd":"2027-01-04"}';
    },
  };
  const bot = createBot({
    telegram,
    store,
    provider: createMockProvider(),
    log: () => {},
    llm,
    config: { ...appConfig, adminChatId: '', allowedChatIds: [] },
  });
  await bot.handle({
    message: { text: '/ai 柏林到北京再到烟台，1月3号到4号走', chat: { id: 980 }, from: { username: 'x' } },
  });
  const p = store.profile(980);
  assert.equal(p.origin, 'BER');
  assert.equal(p.destination, 'PEK', '目的地应是北京，不是烟台');
  assert.equal(p.final, 'YNT');
  void sent;
});

test('/undo 回退上一次修改', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fa-undo-'));
  const store = new Store(dir);
  const sent = [];
  const telegram = {
    async send(c, t) {
      sent.push(t);
      return { ok: true };
    },
    async typing() {},
    async call() {
      return { ok: true };
    },
  };
  const bot = createBot({
    telegram,
    store,
    provider: createMockProvider(),
    log: () => {},
    config: { ...appConfig, adminChatId: '', allowedChatIds: [] },
  });
  await bot.handle({ message: { text: '/days 20', chat: { id: 990 }, from: { username: 'x' } } });
  assert.equal(store.profile(990).tripDays, 20);
  await bot.handle({ message: { text: '/undo', chat: { id: 990 }, from: { username: 'x' } } });
  assert.equal(store.profile(990).tripDays, appConfigProfileTripDays());
  assert.ok(sent.some((s) => /已回退/.test(s)));
});

function appConfigProfileTripDays() {
  return DEFAULT_PROFILE.tripDays;
}
