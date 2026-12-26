import { config } from './config.js';
import { Store } from './store.js';
import { createProvider } from './providers/index.js';
import { createTelegram } from './telegram.js';
import { createBot } from './bot.js';
import { startScheduler } from './schedule.js';
import { startDealWatcher } from './dealwatcher.js';
import { localNow } from './util.js';

const log = (msg) => console.log(`[${localNow(config.tz).time}] ${msg}`);
const args = new Set(process.argv.slice(2));

async function main() {
  console.log(`flight-agent · tz=${config.tz} · provider=${config.provider} · data=${config.dataDir}`);
  const store = new Store(config.dataDir);
  const provider = createProvider(config, { log, store });

  if (!config.telegramToken) {
    console.error('\n⚠️  未设置 TELEGRAM_BOT_TOKEN，无法启动 Telegram 机器人。');
    console.error('   先跑一次本地预览：npm run digest');
    console.error('   然后复制 .env.example 为 .env 并填入 token。\n');
    process.exit(1);
  }

  const telegram = createTelegram(config.telegramToken, { log });
  const me = await telegram.me();
  log(`telegram bot @${me.username} 就绪`);

  const bot = createBot({ telegram, store, provider, log });

  if (config.adminChatId && !store.data.chats[String(config.adminChatId)]) {
    store.subscribe(String(config.adminChatId), { name: 'admin', startedAt: new Date().toISOString() });
  }

  const controller = new AbortController();
  const shutdown = async (sig) => {
    log(`收到 ${sig}，正在关闭…`);
    controller.abort();
    store.save();
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  // 折扣票情报轮询（不消耗航班 API 配额）
  startDealWatcher({ config, store, bot, log });

  if (!args.has('--no-scheduler') && !args.has('--bot-only')) {
    startScheduler({
      config,
      store,
      log,
      getDigestTime: () => store.data.meta.digest || config.digest,
      run: async () => bot.broadcast('scheduled'),
    });
  }

  if (args.has('--digest-now')) {
    log('--digest-now：立刻广播一次');
    await bot.broadcast('manual');
  }

  await telegram.startPolling((update) => bot.handle(update), { signal: controller.signal });
}

main().catch((err) => {
  console.error('启动失败：', err.stack || err.message);
  process.exit(1);
});
