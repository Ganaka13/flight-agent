// 命令行：无需 Telegram 也能跑搜索、看输出
//   node src/cli.js digest            人类可读摘要
//   node src/cli.js digest --json     原始 JSON（便于接入别的流程）
//   node src/cli.js search --from 2027-01-15 --to 2027-02-10 --days 8 --budget 650
import { config, DEFAULT_PROFILE } from './config.js';
import { createProvider } from './providers/index.js';
import { createMockProvider } from './providers/mock.js';
import { buildDigest, quoteKey } from './search.js';
import { formatDigest } from './format.js';
import { addDays, isDateStr, localNow } from './util.js';

function parseFlags(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next && !next.startsWith('--')) {
      out[key] = next;
      i++;
    } else {
      out[key] = true;
    }
  }
  return out;
}

async function main() {
  const [cmd = 'digest', ...rest] = process.argv.slice(2);
  const flags = parseFlags(rest);
  // demo 固定用假数据：不需要 key，也不会消耗真实配额
  const provider = cmd === 'demo' ? createMockProvider() : createProvider(config, { log: (m) => console.error(m) });

  const profile = {
    ...DEFAULT_PROFILE,
    tzName: config.tz,
    windowStart: isDateStr(flags.from) ? flags.from : DEFAULT_PROFILE.windowStart,
    windowEnd: isDateStr(flags.to) ? flags.to : DEFAULT_PROFILE.windowEnd,
    tripDays: Number(flags.days) || DEFAULT_PROFILE.tripDays,
    maxPrice: Number(flags.budget) || null,
    topN: Number(flags.top) || DEFAULT_PROFILE.topN,
    directOnly: Boolean(flags.direct),
    currency: flags.currency || DEFAULT_PROFILE.currency,
  };
  if (flags.from && !flags.to) profile.windowEnd = addDays(profile.windowStart, 45);

  if (cmd === 'demo') {
    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const { Store } = await import('./store.js');
    const { createBot } = await import('./bot.js');

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fa-demo-'));
    const store = new Store(dir);
    const shell = (s) =>
      String(s)
        .replace(/<b>([\s\S]*?)<\/b>/g, '**$1**')
        .replace(/<a href="([^"]+)">([^<]+)<\/a>/g, '$2\n    $1')
        .replace(/<[^>]+>/g, '');
    const telegram = {
      async send(chatId, text) {
        console.log(`\n${'='.repeat(60)}\n→ chat ${chatId}\n${'='.repeat(60)}\n${shell(text)}`);
        return { ok: true };
      },
      async typing() {},
      async call() {
        return { ok: true };
      },
    };
    // 和 .env 隔离：否则演示用的 chat 会被你自己的白名单拦住，也可能真的去调 AI
    const bot = createBot({
      telegram,
      store,
      provider,
      log: () => {},
      llm: { enabled: false },
      config: { ...config, allowedChatIds: [], adminChatId: '' },
    });
    // 日期相对今天推算，默认窗口过期后演示照样能跑
    const from = addDays(localNow(config.tz).date, 14);
    store.setProfile('1001', { windowStart: from, windowEnd: addDays(from, 20) });
    const ask = addDays(from, 7);
    const script = ['/start', '/status', '/digest', `${+ask.slice(5, 7)}月${+ask.slice(8, 10)}日出发，待10天，预算750`];
    for (const text of script) {
      console.log(`\n\n🧑 ${text}`);
      await bot.handle({ message: { text, chat: { id: 1001 }, from: { username: 'demo', first_name: 'D' } } });
    }
    fs.rmSync(dir, { recursive: true, force: true });
    return;
  }

  if (cmd === 'probe') {
    if (typeof provider.probe !== 'function') {
      console.error('当前数据源不支持 probe。需要 FLIGHT_PROVIDER=skyscanner + RAPIDAPI_KEY。');
      process.exit(1);
    }
    console.log(`probe: ${provider.name}\n`);
    const report = await provider.probe(profile);
    for (const [key, value] of Object.entries(report)) {
      console.log(`\n=== ${key} ===`);
      console.log(typeof value === 'string' ? value : JSON.stringify(value, null, 2).slice(0, 2000));
    }
    return;
  }

  if (cmd === 'selftest') {
    console.log('provider:', provider.name);
    console.log('profile:', JSON.stringify(profile, null, 2));
    console.log('now:', localNow(config.tz));
    return;
  }

  if (cmd !== 'digest' && cmd !== 'search') {
    console.error(`未知命令 ${cmd}。可用：digest | search | probe | demo | selftest`);
    process.exit(1);
  }

  const digest = await buildDigest(provider, profile, { log: (m) => config.debug && console.error(m) });

  if (flags.json) {
    console.log(JSON.stringify(digest, null, 2));
    return;
  }

  console.log(formatDigest(digest, { tz: config.tz }));
  console.log('');
  console.log('--- 摘要 ---');
  console.log(`数据源 ${digest.provider} · 候选日期 ${digest.candidatesChecked} 个 · 用时 ${digest.elapsedMs}ms`);
  for (const it of digest.itineraries) {
    console.log(
      `${it.departDate} → ${it.returnDate}  ${it.longHaul.outbound.segments.map((s) => s.flightNumber).join('+')} ` +
        `+${it.connection ? it.connection.outbound.segments.map((s) => s.flightNumber).join('+') : '无衔接'}  ` +
        `合计 ${Math.round(it.totalPrice)} ${it.currency}  (score ${it.score}, key ${quoteKey(it)})`,
    );
  }
  if (digest.notes.length) console.log('notes:', digest.notes.join(' | '));
}

main().catch((err) => {
  console.error('失败：', err.stack || err.message);
  process.exit(1);
});
