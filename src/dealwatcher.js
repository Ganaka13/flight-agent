import { feedLabel } from './deals.js';
import { sleep } from './util.js';

/**
 * 折扣票轮询器：按间隔抓 RSS，新命中推给所有订阅者。
 * 第一次运行只推最多 3 条（让人马上看到效果），之后只推新出现的。
 */
export function startDealWatcher({ config, store, bot, log = console.error }) {
  if (!config.deals?.enabled) {
    log('dealwatcher: 已关闭（DEAL_WATCH=0）');
    return { stop() {} };
  }
  const intervalMs = Math.max(5, config.deals.checkMinutes) * 60000;
  let stopped = false;

  async function tick() {
    if (stopped) return;
    try {
      const subs = store.subscribers().filter((s) => store.data.chats[s.chatId]?.dealsEnabled !== false);
      if (!subs.length) return;

      const primed = Boolean(store.data.meta.dealsPrimed);
      const deals = await bot.checkDeals({ max: primed ? config.deals.maxPerRun : 3 });
      if (!deals.length) return;

      log(`dealwatcher: 命中 ${deals.length} 条（${deals.map((d) => feedLabel(d.feed)).join(', ')}）`);
      for (const chatId of subs.map((s) => s.chatId)) {
        await bot.sendDeals(chatId, deals).catch((e) => log(`dealwatcher: 推送失败 ${chatId}：${e.message}`));
      }
      store.data.meta.dealsPrimed = true;
      store.save();
    } catch (err) {
      log(`dealwatcher: ${err.stack || err.message}`);
    }
  }

  (async () => {
    log(`dealwatcher: 每 ${config.deals.checkMinutes} 分钟检查 ${config.deals.feeds.length} 个折扣源`);
    await tick();
    while (!stopped) {
      await sleep(intervalMs);
      await tick();
    }
  })();

  return {
    stop() {
      stopped = true;
    },
  };
}
