import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  decodeEntities,
  parseFeed,
  matchKeywords,
  looksLikeFlight,
  pickNewDeals,
  dealKey,
  ageHours,
} from '../src/deals.js';
import { formatDeal } from '../src/format.js';

const RSS = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel>
  <title>Fly4free</title>
  <item>
    <title><![CDATA[Cheap flights from Berlin to Beijing for €388]]></title>
    <link>https://example.com/deal-1</link>
    <description><![CDATA[<p>Nonstop with Hainan &amp; baggage included</p>]]></description>
    <pubDate>${new Date(Date.now() - 2 * 3600e3).toUTCString()}</pubDate>
    <guid>deal-1</guid>
  </item>
  <item>
    <title>Skiurlaub in den Alpen mit über 2000m Aussicht</title>
    <link>https://example.com/deal-2</link>
    <description>Hotel &amp; Skipass</description>
    <pubDate>${new Date(Date.now() - 1 * 3600e3).toUTCString()}</pubDate>
    <guid>deal-2</guid>
  </item>
  <item>
    <title>Full-service flights from Amsterdam to Bali for €544</title>
    <link>https://example.com/deal-3</link>
    <description>China Airlines operates this route</description>
    <pubDate>${new Date(Date.now() - 3 * 3600e3).toUTCString()}</pubDate>
    <guid>deal-3</guid>
  </item>
</channel></rss>`;

const ATOM = `<?xml version="1.0"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <entry>
    <title>Günstige Flüge nach Peking</title>
    <link href="https://example.com/atom-1"/>
    <summary>ab 420 €</summary>
    <updated>${new Date().toISOString()}</updated>
    <id>atom-1</id>
  </entry>
</feed>`;

const DEST = ['北京', 'beijing', 'pek', 'peking', '烟台', 'yantai', 'china'];
const HINTS = ['flug', 'flüge', 'fliegen', 'flight', 'flights', 'abflug'];

test('RSS 解析：CDATA、实体、pubDate', () => {
  const items = parseFeed(RSS);
  assert.equal(items.length, 3);
  assert.equal(items[0].title, 'Cheap flights from Berlin to Beijing for €388');
  assert.equal(items[0].link, 'https://example.com/deal-1');
  assert.match(items[0].description, /baggage included/);
  assert.ok(items[0].published);
  assert.equal(items[2].description, 'China Airlines operates this route');
});

test('Atom 解析：link 在属性里', () => {
  const items = parseFeed(ATOM);
  assert.equal(items.length, 1);
  assert.equal(items[0].link, 'https://example.com/atom-1');
  assert.equal(items[0].title, 'Günstige Flüge nach Peking');
});

test('实体解码', () => {
  assert.equal(decodeEntities('a &amp; b &lt;c&gt; &#8364;'), 'a & b <c> €');
});

test('关键词：标题命中，德语 über 不会误命中 ber', () => {
  const skip = { title: 'Skiurlaub mit über 2000m Aussicht', description: '' };
  assert.deepEqual(matchKeywords(skip, ['ber', 'berlin']), []);
  const berlin = { title: 'Flights from BER to PEK', description: '' };
  assert.deepEqual(matchKeywords(berlin, ['ber']), ['ber']);
});

test('关键词：描述里的航司名不算（默认只匹配标题）', () => {
  const item = { title: 'Flights to Bali', description: 'China Airlines operates this route' };
  assert.deepEqual(matchKeywords(item, ['china']), []);
  assert.deepEqual(matchKeywords(item, ['china'], { includeDescription: true }), ['china']);
});

test('机票判定：酒店/滑雪套餐被排除', () => {
  assert.equal(looksLikeFlight({ title: 'Cheap flights from Berlin to Beijing', description: '' }), true);
  assert.equal(looksLikeFlight({ title: 'Hotel auf Kreta ab 199 € pro Nacht', description: '' }), true); // 标题带价格
  assert.equal(looksLikeFlight({ title: 'Hotel auf Kreta', description: 'ab 199 € pro Nacht' }), false); // 描述里的价格不算
  assert.equal(looksLikeFlight({ title: 'Unbeatable fares to Asia', description: '' }), true);
  assert.equal(looksLikeFlight({ title: 'Skiurlaub mit Aussicht', description: 'Hotel & Skipass' }), false);
});

test('筛选：只留命中目的地 + 像机票 + 够新的', () => {
  const items = parseFeed(RSS);
  const picked = pickNewDeals(items, { keywords: DEST, hints: HINTS, max: 5 });
  assert.equal(picked.length, 1, '只有北京那条应该留下');
  assert.equal(picked[0].hits[0], 'beijing');
  assert.ok(picked[0].ageHours >= 1.5 && picked[0].ageHours <= 3);
  assert.ok(picked[0].key);
});

test('筛选：已读去重 + 过老条目跳过', () => {
  const items = parseFeed(RSS);
  const first = pickNewDeals(items, { keywords: DEST, hints: HINTS, max: 5 });
  const seen = { [dealKey(first[0])]: new Date().toISOString() };
  assert.equal(pickNewDeals(items, { keywords: DEST, hints: HINTS, seen, max: 5 }).length, 0);

  const old = {
    title: 'Flights to Beijing for €300',
    description: 'nonstop',
    link: 'https://example.com/old',
    published: new Date(Date.now() - 100 * 3600e3).toUTCString(),
  };
  assert.equal(pickNewDeals([old], { keywords: DEST, hints: HINTS, maxAgeHours: 36 }).length, 0);
  assert.equal(ageHours(old) > 36, true);
});

test('文案：HTML 转义 + 命中高亮 + 相对时间', () => {
  const text = formatDeal(
    {
      title: 'Flights to Beijing <deals> & more',
      link: 'https://example.com/a?b=1&c=2',
      hits: ['beijing'],
      ageHours: 2.3,
      feed: 'https://www.fly4free.com/feed/',
    },
    { feedLabel: 'fly4free.com' },
  );
  assert.ok(text.includes('🔥'));
  assert.ok(text.includes('fly4free.com'));
  assert.ok(text.includes('&lt;deals&gt;'));
  assert.ok(text.includes('&amp; more'));
  assert.ok(text.includes('命中：beijing'));
  assert.ok(text.includes('2 小时前'));
  assert.ok(!/href="[^"]*[^&]amp;c=2"/.test(text), 'href 里的 & 要转义成 &amp;');
});
