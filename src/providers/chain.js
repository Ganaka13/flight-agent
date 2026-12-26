// 数据源降级链：主源失败（限额用完 / 报错 / 接口变更）自动切备源
export function createChainProvider(providers, { log = () => {} } = {}) {
  const list = providers.filter(Boolean);
  if (!list.length) throw new Error('createChainProvider 需要至少一个数据源');

  async function attempt(method, profile, args) {
    let lastErr = null;
    for (const p of list) {
      if (typeof p[method] !== 'function') continue;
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
      }
    }
    if (lastErr) throw lastErr;
    return [];
  }

  return {
    name: list.map((p) => p.name).join('+'),

    async findCheapestDates(profile) {
      for (const p of list) {
        if (typeof p.findCheapestDates !== 'function') continue;
        try {
          const out = await p.findCheapestDates(profile);
          if (Array.isArray(out) && out.length) return out;
        } catch (err) {
          log(`[chain] ${p.name}.findCheapestDates 失败：${err.message}`);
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

/** 给数据源套一层「调用计数」，用于 /status 里看今天用了多少次配额 */
export function withMetrics(provider, { store }) {
  const wrapped = { ...provider };
  for (const method of ['findCheapestDates', 'searchRoundTrips', 'searchConnections']) {
    if (typeof provider[method] !== 'function') continue;
    wrapped[method] = async (...args) => {
      try {
        return await provider[method](...args);
      } finally {
        store.bumpApiCall(provider.name);
      }
    };
  }
  return wrapped;
}
