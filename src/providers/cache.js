// 结果缓存：多用户 / 反复 /digest 时避免重复烧 API 配额
export function withCache(provider, { ttlMinutes = 60, log = () => {} } = {}) {
  const ttl = Math.max(1, ttlMinutes) * 60000;
  const cache = new Map();
  const wrapped = { ...provider };
  const name = provider.name;

  for (const method of ['findCheapestDates', 'searchRoundTrips', 'searchConnections']) {
    if (typeof provider[method] !== 'function') continue;
    wrapped[method] = async (...args) => {
      const key = `${method}:${JSON.stringify(args)}`;
      const hit = cache.get(key);
      if (hit && Date.now() - hit.at < ttl) {
        log(`[cache] ${name}.${method} 命中，省一次配额`);
        return hit.value;
      }
      const value = await provider[method](...args);
      if (Array.isArray(value) && value.length) cache.set(key, { at: Date.now(), value });
      // 控制内存：超过 500 条清一半
      if (cache.size > 500) {
        const keys = [...cache.keys()].slice(0, 250);
        for (const k of keys) cache.delete(k);
      }
      return value;
    };
  }
  return wrapped;
}
