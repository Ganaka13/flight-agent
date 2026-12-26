import path from 'node:path';
import { createAmadeusProvider } from './amadeus.js';
import { createMockProvider } from './mock.js';
import { createChainProvider, withMetrics } from './chain.js';
import { withCache } from './cache.js';
import { createSkyScrapperProvider } from './skyscanner.js';
import { createSerpApiProvider } from './serpapi.js';
import { createTravelpayoutsProvider } from './travelpayouts.js';

export function createProvider(config, { log = console.error, store = null } = {}) {
  const provider = pickProvider(config, { log });
  // 缓存：同一查询在 TTL 内不重复请求（多用户共用一个 bot 时很关键）
  const cached = withCache(provider, {
    ttlMinutes: Number(process.env.CACHE_TTL_MINUTES) || 60,
    log,
  });
  // 有 store 时统计每日调用数，/status 里能看到当天消耗了多少配额
  return store ? withMetrics(cached, { store }) : cached;
}

function pickProvider(config, { log }) {
  const name = config.provider;
  const debug = config.debug;
  const cacheFile = path.join(config.dataDir, 'airports.json');

  const sky = () =>
    createSkyScrapperProvider(config.rapidapi, { debug, log, cacheFile: cacheFile });

  const tp = () => createTravelpayoutsProvider(config.travelpayouts, { debug, log });
  const serp = () => createSerpApiProvider(config.serpapi, { debug, log });

  if (name === 'auto') {
    // 有多个 key 时组成降级链：Sky Scrapper(10600/月) 优先，SerpAPI(250/月) 保底
    const chain = [];
    if (config.rapidapi.key) chain.push(sky());
    if (config.serpapi.key) chain.push(serp());
    if (config.travelpayouts.token) chain.push(tp());
    if (chain.length > 1) {
      log(`provider: 降级链 ${chain.map((c) => c.name).join(' → ')}（主源异常/超限自动切换）`);
      return createChainProvider(chain, { log });
    }
    if (chain.length === 1) {
      log(`provider: ${chain[0].name}`);
      return chain[0];
    }
    log('provider: mock（未配置任何 key，仅用于演示；填 SERPAPI_KEY / RAPIDAPI_KEY / TRAVELPAYOUTS_TOKEN 即切换真实数据）');
    return createMockProvider();
  }

  if (name === 'serpapi' || name === 'google-flights') {
    if (!config.serpapi.key) throw new Error('FLIGHT_PROVIDER=serpapi 需要 SERPAPI_KEY（serpapi.com 免费注册）');
    log('provider: serpapi（Google Flights）');
    // 显式指定 SerpAPI 时，把 Sky Scrapper 作为保底（若也配了 key）
    return config.rapidapi.key ? createChainProvider([serp(), sky()], { log }) : serp();
  }

  if (name === 'travelpayouts' || name === 'aviasales') {
    if (!config.travelpayouts.token) {
      throw new Error('FLIGHT_PROVIDER=travelpayouts 需要 TRAVELPAYOUTS_TOKEN（注册即可免费获取）');
    }
    log('provider: travelpayouts（Aviasales 数据 API）');
    return tp();
  }

  if (name === 'mock') return createMockProvider();

  if (name === 'skyscanner' || name === 'rapidapi') {
    if (!config.rapidapi.key) {
      throw new Error('FLIGHT_PROVIDER=skyscanner 需要 RAPIDAPI_KEY（RapidAPI 订阅 Sky Scrapper）');
    }
    log('provider: skyscanner（RapidAPI Sky Scrapper）');
    return sky();
  }

  if (name === 'amadeus') {
    // Amadeus Self-Service 已于 2026-07-17 下线，仅企业账号（Amadeus Enterprise）仍可用
    if (!config.amadeus.clientId || !config.amadeus.clientSecret) {
      throw new Error('FLIGHT_PROVIDER=amadeus 需要 AMADEUS_CLIENT_ID / AMADEUS_CLIENT_SECRET（仅企业合同有效）');
    }
    log('provider: amadeus（注意：Self-Service 已下线，需企业 API 账号）');
    return createAmadeusProvider(config.amadeus, { debug });
  }

  throw new Error(`未知 FLIGHT_PROVIDER: ${name}（可选 auto|mock|serpapi|skyscanner|travelpayouts|amadeus）`);
}
