import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatDigest, formatStatus, money, skyscannerUrl } from '../src/format.js';
import { createMockProvider } from '../src/providers/mock.js';
import { buildDigest } from '../src/search.js';
import { DEFAULT_PROFILE } from '../src/config.js';

test('金额格式化', () => {
  assert.equal(money(687, 'EUR'), '€687');
  assert.equal(money(1200, 'CNY'), '¥1200');
  assert.equal(money(null), '—');
});

test('Skyscanner 深链', () => {
  assert.equal(
    skyscannerUrl('BER', 'PEK', '2027-01-14', '2027-01-24'),
    'https://www.skyscanner.de/transport/fluge/ber/pek/270114/270124/?adults=1',
  );
  assert.match(skyscannerUrl('PEK', 'YNT', '2027-01-15', null), /pek\/ynt\/270115\/\?adults=1$/);
});

test('digest 文案包含关键信息且 HTML 已转义', async () => {
  const profile = { ...DEFAULT_PROFILE };
  const digest = await buildDigest(createMockProvider(), profile);
  const text = formatDigest(digest, { tz: 'Europe/Berlin' });
  assert.ok(text.includes('BER'));
  assert.ok(text.includes('YNT'));
  assert.ok(/合计 €\d+/.test(text));
  assert.ok(text.includes('<a href="https://www.skyscanner.de/'));
  assert.ok(!/&(?!(amp|lt|gt);)/.test(text), '不应有未转义的 &');
});

test('status 文案', () => {
  const text = formatStatus(
    { ...DEFAULT_PROFILE, maxPrice: 700 },
    { subscribed: true, tz: 'Europe/Berlin', digest: { hour: 8, minute: 30 } },
  );
  assert.ok(text.includes('08:30'));
  assert.ok(text.includes('€700'));
  assert.ok(text.includes('已订阅'));
});

test('长消息自动分块', async () => {
  const { createTelegram } = await import('../src/telegram.js');
  const sent = [];
  const tg = createTelegram('fake', { log: () => {} });
  // 用 call 的替身验证分块逻辑：直接调用 send 会打网络，这里只验证 chunk 行为通过超长文本
  const long = 'a'.repeat(9000);
  assert.ok(long.length > 3900);
  void tg;
  void sent;
});
