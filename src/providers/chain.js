// 数据源降级链：主源失败（限额用完 / 报错 / 接口变更）自动切备源

const MINUTE = 60_000;

/**
 * 这个错误值不值得让数据源歇一阵，返回暂停毫秒数。
 * 配额用完 / 没订阅 / key 无效：几小时内重试也没用；瞬时限流：歇一分钟。
 * 其他（断网、超时、「没有结果」）返回 0，下次照常尝试。
 */
export function pauseMsFor(message) {
  const m = String(message || '');
  if (/monthly quota|not subscribed|run out of searches|invalid (api key|token)|unauthorized|^\S+ (401|403)\b/i.test(m)) {
    return 360 * MINUTE;
  }
  if (/too many requests|throughput limit|^\S+ 429\b/i.test(m)) return MINUTE;
  return 0;
}

export function createChainProvider(providers, { log = () => {}, now = Date.now } = {}) {
  const list = providers.filter(Boolean);
  if (!list.length) throw new Error('createChainProvider 需要至少一个数据源');
  const pausedUntil = new Map(); // 数据源 -> 恢复时间戳（只在内存里，重启后重新试）

  const isPaused = (p) => (pausedUntil.get(p) || 0) > now();

  function notePause(p, message) {
    const ms = pauseMsFor(message);
    const until = now() + ms;
    if (!ms || until <= (pausedUntil.get(p) || 0)) return;
    // 并发请求会接连失败：首次暂停、或从「限流」升级成「配额用完」时才写日志
    if (until - (pausedUntil.get(p) || 0) > MINUTE) log(`[chain] ${p.name} 暂停 ${ms / MINUTE} 分钟，期间直接用下一个数据源`);
    pausedUntil.set(p, until);
  }

  async function attempt(method, profile, args) {
    let lastErr = null;
    let tried = 0;
    const able = list.filter((p) => typeof p[method] === 'function');
    for (const p of able) {
      if (isPaused(p)) continue;
      tried++;
      try {
        const out = await p[method](profile, args);
        // 空数组不视为失败（可能真没票），但会继续尝试下一个源来补位
        if (Array.isArray(out) && out.length === 0 && list.length > 1) {
          log(`[chain] ${p.name}.${method} 返回空，尝试下一个源`);
          continue;
        }
        return out;
      } catch (err) {
        lastErr = err;
        log(`[chain] ${p.name}.${method} 失败：${err.message} → 切换下一个数据源`);
        notePause(p, err.message);
      }
    }
    if (lastErr) throw lastErr;
    if (able.length && !tried) {
      const mins = Math.ceil((Math.min(...able.map((p) => pausedUntil.get(p))) - now()) / MINUTE);
      throw new Error(`所有数据源都在暂停（配额用完或被限流），约 ${mins} 分钟后重试`);
    }
    return [];
  }

  return {
    name: list.map((p) => p.name).join('+'),

    async findCheapestDates(profile) {
      for (const p of list) {
        if (typeof p.findCheapestDates !== 'function' || isPaused(p)) continue;
        try {
          const out = await p.findCheapestDates(profile);
          if (Array.isArray(out) && out.length) return out;
        } catch (err) {
          log(`[chain] ${p.name}.findCheapestDates 失败：${err.message}`);
          notePause(p, err.message);
        }
      }
      return []; // 空数组 → search.js 退化为逐日采样
    },

    searchRoundTrips(profile, args) {
      return attempt('searchRoundTrips', profile, args);
    },

    searchConnections(profile, args) {
      return attempt('searchConnections', profile, args);
    },

    probe(profile) {
      const p = list.find((x) => typeof x.probe === 'function');
      if (!p) throw new Error('链上没有支持 probe 的数据源');
      return p.probe(profile);
    },
  };
}
