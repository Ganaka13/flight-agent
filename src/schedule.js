import { localNow, sleep } from './util.js';

/**
 * 极简调度：每分钟检查一次本地时间，超过设定时刻且今天没跑过就触发。
 * 不依赖 cron/时区库，重启也能续上（日期存在 store.meta.lastDigestDate）。
 */
export function startScheduler({ config, store, run, log = console.error, getDigestTime }) {
  const timeOf = () => getDigestTime?.() || store.data.meta.digest || config.digest;
  let timer = null;
  let stopped = false;
  let nextRetryAt = 0;

  async function tick() {
    if (stopped) return;
    try {
      const now = localNow(config.tz);
      const last = store.data.meta.lastDigestDate;
      if (last === now.date) return;
      // 每 N 天推一次（省配额）：距上次推送不足 N 天就跳过
      if ((config.digestEveryDays || 1) > 1 && last) {
        const [y1, m1, d1] = last.split('-').map(Number);
        const [y2, m2, d2] = now.date.split('-').map(Number);
        const gap = Math.abs(Date.UTC(y2, m2 - 1, d2) - Date.UTC(y1, m1 - 1, d1)) / 86400000;
        if (gap < config.digestEveryDays) return;
      }
      const t = timeOf();
      if (now.minutes < t.hour * 60 + t.minute) return;
      if (!store.subscribers().length) return; // 没人订阅就不占用今天的名额
      if (Date.now() < nextRetryAt) return;
      log(`scheduler: 触发每日推送 ${now.date} ${now.time} (${config.tz})`);
      const sent = await run();
      if (sent > 0) {
        store.markDigest(now.date);
      } else {
        nextRetryAt = Date.now() + 10 * 60 * 1000;
        log('scheduler: 本轮没有发送成功，10 分钟后再试（避免每分钟刷屏）');
      }
    } catch (err) {
      log(`scheduler: ${err.stack || err.message}`);
      nextRetryAt = Date.now() + 10 * 60 * 1000;
    }
  }

  (async () => {
    const t0 = timeOf();
    log(
      `scheduler: 每日 ${String(t0.hour).padStart(2, '0')}:${String(t0.minute).padStart(2, '0')} (${config.tz}) 推送；去重键 ${store.data.meta.lastDigestDate ?? '无'}`,
    );
    await tick();
    while (!stopped) {
      await sleep(60_000);
      await tick();
    }
  })();

  return {
    stop() {
      stopped = true;
      if (timer) clearInterval(timer);
    },
  };
}
