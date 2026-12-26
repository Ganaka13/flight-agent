import { loadEnv } from './util.js';

loadEnv();

const num = (v, d) => {
  const n = Number(v);
  return Number.isFinite(n) && v !== '' && v != null ? n : d;
};
const bool = (v, d = false) => (v == null ? d : /^(1|true|yes|on)$/i.test(String(v)));

/** 一次「搜索配置」。Telegram 里改的就是这些字段，按 chat 存覆盖值。 */
export const DEFAULT_PROFILE = {
  origin: process.env.DEFAULT_ORIGIN || 'BER',
  destination: process.env.DEFAULT_DESTINATION || 'PEK',
  final: process.env.DEFAULT_FINAL || 'YNT',
  windowStart: process.env.DEFAULT_WINDOW_START || '2027-01-05',
  windowEnd: process.env.DEFAULT_WINDOW_END || '2027-01-25',
  // 可选的「返回区间」：设了就优先按区间落回程日，而不是只靠 tripDays 推算
  origins: [], // 多出发地：例如 ['YNT','TAO']，空=只用 origin
  sortBy: 'score', // 'score'=性价比优先 | 'time'=直飞/时长优先 | 'price'=最便宜优先
  stopover: null, // 第二方案：在途停留 { city:'CNX', nights:3 }
  watchFlights: [], // 关注航班号（排表上架时提示）：[{ flight:'VZ3759', from:'BKK', to:'HKT' }]
  returnStart: null,
  returnEnd: null,
  oneWay: false, // 单程：只查去程，不需要回程
  departWeekdays: [], // 出发星期偏好：1=周一 … 7=周日，空数组=不限
  arriveAfter: null, // 到达时间窗口（目的/终点城市的当地时间 HH:MM）
  arriveBefore: null,
  tripDays: num(process.env.DEFAULT_TRIP_DAYS, 29), // 28-30 天总行程 → 中心 29 ±1
  tripTolerance: num(process.env.DEFAULT_TRIP_TOLERANCE, 1),
  adults: num(process.env.ADULTS, 1),
  currency: process.env.CURRENCY || 'EUR',
  cabin: 'ECONOMY',
  directOnly: false,
  maxPrice: null,
  topN: 5,
  offersPerDate: 2,
  candidateDates: num(process.env.CANDIDATE_DATES, 3),
  dateStep: num(process.env.DATE_STEP, 3), // 无价格日历的源按此间隔采样（省配额）
  minConnectionMinutes: num(process.env.MIN_CONNECTION_MINUTES, 120),
  maxConnectionHours: num(process.env.MAX_CONNECTION_HOURS, 30),
};

export const config = {
  tz: process.env.TZ_NAME || 'Europe/Berlin',
  provider: (process.env.FLIGHT_PROVIDER || 'auto').toLowerCase(),
  telegramToken: process.env.TELEGRAM_BOT_TOKEN || '',
  adminChatId: process.env.TELEGRAM_CHAT_ID || '',
  // 留空 = 所有人可用；填了就只服务白名单（防止陌生人烧配额）
  allowedChatIds: (process.env.ALLOWED_CHAT_IDS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
  // 每人每小时的查询次数上限（含 /digest、自然语言查询）
  rateLimit: {
    digestsPerHour: num(process.env.RATE_LIMIT_DIGESTS_PER_HOUR, 6),
    dealsPerHour: num(process.env.RATE_LIMIT_DEALS_PER_HOUR, 4),
  },
  digestEveryDays: num(process.env.DIGEST_EVERY_DAYS, 1),
  digest: {
    hour: num(process.env.DIGEST_HOUR, 8),
    minute: num(process.env.DIGEST_MINUTE, 30),
  },
  dataDir: process.env.DATA_DIR || 'data',
  debug: bool(process.env.DEBUG),
  priceDropAlert: num(process.env.PRICE_DROP_ALERT_EUR, 40),
  llm: {
    enabled: process.env.LLM_FALLBACK !== '0',
    apiKey: process.env.LLM_API_KEY || '',
    baseUrl: process.env.LLM_BASE_URL || 'https://api.openai.com/v1',
    model: process.env.LLM_MODEL || 'gpt-4o-mini',
    timeoutMs: num(process.env.LLM_TIMEOUT_MS, 8000),
    maxPerHour: num(process.env.LLM_MAX_PER_HOUR, 10),
  },
  deals: {
    enabled: process.env.DEAL_WATCH !== '0',
    feeds: (
      process.env.DEAL_FEEDS ||
      'https://www.fly4free.com/feed/,https://www.holidaypirates.com/feed,https://www.urlaubspiraten.de/feed'
    )
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    keywords: (
      process.env.DEAL_KEYWORDS ||
      '北京,beijing,pek,peking,烟台,yantai,ynt,中国,china,上海,shanghai,pvg,青岛,qingdao'
    )
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    flightHints: (process.env.DEAL_FLIGHT_HINTS || 'flug,flüge,fliegen,flight,flights,abflug,fares,fare,tickets,机票,往返')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    checkMinutes: num(process.env.DEAL_CHECK_MINUTES, 60),
    maxAgeHours: num(process.env.DEAL_MAX_AGE_HOURS, 36),
    maxPerRun: num(process.env.DEAL_MAX_PER_RUN, 5),
  },
  amadeus: {
    clientId: process.env.AMADEUS_CLIENT_ID || '',
    clientSecret: process.env.AMADEUS_CLIENT_SECRET || '',
    host: process.env.AMADEUS_HOST || 'https://test.api.amadeus.com',
  },
  serpapi: {
    key: process.env.SERPAPI_KEY || '',
    base: process.env.SERPAPI_BASE || 'https://serpapi.com',
  },
  travelpayouts: {
    token: process.env.TRAVELPAYOUTS_TOKEN || '',
    base: process.env.TRAVELPAYOUTS_BASE || 'https://api.travelpayouts.com',
  },
  rapidapi: {
    key: process.env.RAPIDAPI_KEY || '',
    host: process.env.RAPIDAPI_HOST || 'sky-scrapper.p.rapidapi.com',
    base: process.env.RAPIDAPI_BASE || 'https://sky-scrapper.p.rapidapi.com',
  },
};
