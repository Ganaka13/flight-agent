import {
  buildDigest,
  buildStopoverPlan,
  checkWatchedFlights,
  isWindowExpired,
  quoteKey,
  sortItineraries,
} from './search.js';
import { DEFAULT_PROFILE, config as appConfig } from './config.js';
import { HELP, esc, formatDeal, formatDigest, formatExpired, formatStatus, money } from './format.js';
import { addDays, isDateStr, localNow } from './util.js';
import { collectDeals, feedLabel } from './deals.js';
import { extractPlaces, extractRoute, resolvePlace } from './places.js';
import { daysBetween, midDate, parseDateIntents, parseWeekdays, weekdayLabel } from './parse-dates.js';
import { parseArrivalWindow } from './parse-time.js';
import { createLlm } from './llm.js';
import { needsLlm, parseWithLlm, ruleConfidence } from './nlu.js';

const YEAR_GUESS = () => new Date().getUTCFullYear();

async function attachExtras(provider, profile, digest, { log }) {
  // 方案 B：在途停留（例如清迈 3 晚）—— 用方案 A 里最优那条的出发/返回日做锚点
  if (profile.stopover?.city && digest.itineraries?.length) {
    const anchor = digest.itineraries[0];
    const origin = anchor.longHaul.outbound.segments[0].from;
    digest.stopover = await buildStopoverPlan(provider, profile, {
      departDate: anchor.departDate,
      returnDate: anchor.returnDate,
      origin,
      log,
    });
  }
  // 关注航班号（如 VZ3759）是否已上架
  if (profile.watchFlights?.length) {
    digest.watches = await checkWatchedFlights(provider, profile, { log });
  }
  return digest;
}

/** 多出发地：分别查每个出发地，再按用户选的排序方式合并取前 N */
async function buildMaybeMultiOrigin(provider, profile, { log }) {
  const origins = (profile.origins || []).map(String).filter(Boolean);
  if (origins.length <= 1) {
    const d = await buildDigest(provider, profile, { log });
    return attachExtras(provider, profile, d, { log });
  }
  const settled = await Promise.allSettled(
    origins.map((o) => buildDigest(provider, { ...profile, origin: o, origins: [] }, { log })),
  );
  const ok = settled.filter((r) => r.status === 'fulfilled').map((r) => r.value);
  const failed = settled
    .map((r, i) => (r.status === 'rejected' ? `${origins[i]} 查询失败：${r.reason?.message || r.reason}` : null))
    .filter(Boolean);
  if (!ok.length) throw new Error(failed.join('；') || '所有出发地都没有结果');
  const itineraries = sortItineraries(
    ok.flatMap((d) => d.itineraries),
    profile.sortBy,
  ).slice(0, profile.topN);
  const notes = [...new Set([...ok.flatMap((d) => d.notes), ...failed])];
  const digest = { ...ok[0], itineraries, notes, profile: { ...ok[0].profile, origins } };
  await attachExtras(provider, profile, digest, { log });
  return digest;
}

export function createBot({ telegram, store, provider, log = console.error, config = appConfig, llm = null }) {
  const running = new Map();
  const llmClient = llm || createLlm(config.llm, { log });
  const llmHits = new Map(); // chatId -> [时间戳]，控制 LLM 调用频次
  if (!llmClient.enabled) log('llm: 未配置（规则解析失败时不会调用 AI 兜底）');

  /** 白名单：环境变量里的 + /allow 运行时加的；两者都空 = 公开模式 */
  function allowList() {
    return [...new Set([...(config.allowedChatIds || []), ...(store.data.meta.allowedChats || [])].map(String))];
  }
  const isAdmin = (chatId) => Boolean(config.adminChatId) && String(config.adminChatId) === String(chatId);
  /** /deny 过的人：优先级高于白名单（白名单可能写在 .env 里，运行时删不掉） */
  const isDenied = (chatId) => (store.data.meta.deniedChats || []).map(String).includes(String(chatId));
  function isAllowed(chatId) {
    if (isAdmin(chatId)) return true;
    if (isDenied(chatId)) return false;
    const list = allowList();
    return list.length === 0 || list.includes(String(chatId));
  }
  const digestHits = new Map(); // chatId -> [时间戳]

  /** 限额检查：每人每小时最多 N 次查询 */
  function takeDigestSlot(chatId) {
    const now = Date.now();
    const windowMs = 3600e3;
    const hits = (digestHits.get(chatId) || []).filter((t) => now - t < windowMs);
    const limit = config.rateLimit?.digestsPerHour ?? 6;
    if (hits.length >= limit) {
      digestHits.set(chatId, hits);
      return { allowed: false, limit, remaining: 0, resetMin: Math.ceil((windowMs - (now - hits[0])) / 60000) };
    }
    hits.push(now);
    digestHits.set(chatId, hits);
    return { allowed: true, limit, remaining: limit - hits.length };
  }

  async function runDigest(chatId, { announce = true } = {}) {
    if (running.get(chatId)) {
      await telegram.send(chatId, '⏳ 上一次查询还在跑，稍等几秒…');
      return null;
    }
    const today = localNow(config.tz).date;
    const current = store.profile(chatId);
    if (isWindowExpired(current, today)) {
      await telegram.send(chatId, formatExpired(current, { today })); // 不占查询次数，也不打数据源
      return null;
    }
    const slot = takeDigestSlot(chatId);
    if (!slot.allowed) {
      await telegram.send(
        chatId,
        `⏳ 查询太频繁了（每小时最多 ${slot.limit} 次）。\n结果会缓存 60 分钟，建议 ${slot.resetMin} 分钟后再试。`,
      );
      return null;
    }
    running.set(chatId, true);
    try {
      const profile = { ...store.profile(chatId), tzName: config.tz };
      if (announce) await telegram.typing(chatId);
      const digest = await buildMaybeMultiOrigin(provider, profile, { log: (m) => log(`[search ${chatId}] ${m}`) });

      const deltas = {};
      const quotes = digest.itineraries.map((it) => ({ key: quoteKey(it), price: it.totalPrice }));
      const diff = store.recordQuotes(quotes);
      for (const it of digest.itineraries) {
        deltas[quoteKey(it)] = diff[quoteKey(it)];
      }

      await telegram.send(chatId, formatDigest(digest, { tz: config.tz, deltas }));
      return digest;
    } catch (err) {
      log(`digest failed for ${chatId}: ${err.stack || err.message}`);
      if (announce) {
        await telegram.send(
          chatId,
          `❌ 查询失败：${esc(err.message)}\n\n可尝试：/status 检查设置，或稍后再 /digest。\n若使用 Amadeus 测试环境，部分航线无库存，需换生产 key。`,
        );
      }
      return null;
    } finally {
      running.delete(chatId);
    }
  }

  async function checkDeals({ max = 5, force = false } = {}) {
    // force：手动 /deals 时忽略已读记录，否则同一批特价再也不会展示
    const deals = await collectDeals(config, {
      seen: force ? {} : store.dealsSeen(),
      log,
      max,
    });
    if (deals.length && !force) store.markDealsSeen(deals.map((d) => d.key));
    return deals;
  }

  async function sendDeals(chatId, deals) {
    for (const deal of deals) {
      await telegram.send(chatId, formatDeal(deal, { feedLabel: feedLabel(deal.feed) }));
    }
  }

  /**
   * 城市顺序纠偏：AI 有时把「最后一段城市」塞进 destination（例如 BER→北京→烟台 解析成 BER→YNT）。
   * 规则的地点别名表按出现顺序抽取非常稳定，所以以它为准。
   */
  function applyPlaceOrder(chatId, patch, text) {
    const route = extractRoute(text);
    if (!route) return patch;
    const cur = store.profile(chatId);
    if (route.origin) patch.origin = route.origin;
    if (route.destination) {
      patch.destination = route.destination;
      // 目的地正好是原来的终点城市 → 说明这次没说国内接续
      if (route.destination === cur.final && !route.final) patch.final = '';
    }
    if (route.final) patch.final = route.final;
    else if (patch.destination && patch.destination === (patch.final ?? cur.final)) patch.final = '';
    return patch;
  }

  function setProfile(chatId, patch) {
    // 换了出发地就退出「多出发地」模式，否则实际查的还是旧的那几个（/origins 会同时给两个字段）
    const next = patch.origin && patch.origins === undefined ? { ...patch, origins: [] } : patch;
    return store.setProfile(chatId, next);
  }

  async function handle(update) {
    const msg = update.message;
    if (!msg?.text) return;
    const chatId = String(msg.chat.id);
    const text = msg.text.trim();
    const lower = text.toLowerCase();

    if (!store.data.chats[chatId]) {
      store.subscribe(chatId, { name: msg.from?.username || msg.from?.first_name, startedAt: new Date().toISOString() });
      log(`new chat ${chatId} (${msg.from?.username || 'unknown'})`);
      if (config.adminChatId && String(config.adminChatId) !== chatId) {
        await telegram
          .send(config.adminChatId, `👋 新用户：${esc(msg.from?.username || chatId)}（chat ${chatId}）`)
          .catch(() => {});
      }
    }

    // 白名单：配了 ALLOWED_CHAT_IDS 就只服务名单里的人（防陌生人烧配额）
    if (!isAllowed(chatId)) {
      if (!store.data.chats[chatId]?.deniedAt) {
        store.setChatFlag(chatId, 'deniedAt', new Date().toISOString());
        store.unsubscribe(chatId);
        log(`拒绝未授权 chat ${chatId}`);
        await telegram
          .send(
            chatId,
            `🔒 这个 bot 目前只对指定用户开放。

你的 chat id：<code>${chatId}</code>
把这一串发给管理员，让他用 /allow 开通。`,
          )
          .catch(() => {});
      }
      return;
    }

    if (text.startsWith('/')) {
      const [rawCmd, ...args] = text.split(/\s+/);
      const cmd = rawCmd.slice(1).split('@')[0].toLowerCase();

      switch (cmd) {
        case 'ai': {
          if (!llmClient.enabled) {
            await telegram.send(chatId, '⚠️ AI 未配置。在 .env 里填 LLM_API_KEY（DeepSeek/OpenAI 都行）后重启。');
            return;
          }
          const quoted = msg.reply_to_message?.text || '';
          const q = (args.join(' ').trim() || quoted).trim();
          if (!q) {
            await telegram.send(
              chatId,
              '用法：/ai 春节后从柏林飞北京，待四周\n（也可以回复某条消息发 /ai，直接解析那条）',
            );
            return;
          }
          const now = Date.now();
          const hits = (llmHits.get(chatId) || []).filter((t) => now - t < 3600e3);
          if (hits.length >= (config.llm?.maxPerHour ?? 10)) {
            await telegram.send(chatId, `⏳ AI 调用已达本小时上限（${config.llm.maxPerHour} 次），稍后再试。`);
            return;
          }
          hits.push(now);
          llmHits.set(chatId, hits);
          await telegram.typing(chatId);
          try {
            const ai = await parseWithLlm(llmClient, { text: q, today: localNow(config.tz).date, tz: config.tz });
            if (!ai) {
              await telegram.send(chatId, '🤖 AI 没解析出可用内容（可能是没提到日期/城市/预算）。');
              return;
            }
            applyPlaceOrder(chatId, ai, q);
            const p = setProfile(chatId, ai);
            const bits = Object.entries(ai).map(([k, v]) => `${k}=${v}`).join(' · ');
            await telegram.send(
              chatId,
              `🤖 <b>AI 解析结果</b>
<code>${esc(bits)}</code>

· 航线 ${p.origin}→${p.destination}${p.final ? '→' + p.final : ''}
· 出发 ${p.windowStart} ~ ${p.windowEnd}
· 返回 ${p.returnStart ? p.returnStart + ' ~ ' + p.returnEnd : p.tripDays + ' 天'}
· 预算 ${p.maxPrice ? money(p.maxPrice) : '不限'}

正在查…`,
            );
            log(`[llm] /ai ${chatId}: "${q.slice(0, 80)}" -> ${JSON.stringify(ai)}`);
            await runDigest(chatId, { announce: false });
          } catch (err) {
            log(`[llm] /ai 失败：${err.message}`);
            await telegram.send(chatId, `❌ AI 调用失败：${esc(err.message)}`);
          }
          return;
        }

        case 'stopover': {
          const cur = store.profile(chatId);
          const raw = args.join(' ');
          if (!raw || /^(off|clear|取消|关)$/i.test(raw)) {
            if (!raw) {
              await telegram.send(
                chatId,
                `当前停留方案：${cur.stopover ? `${cur.stopover.city} ${cur.stopover.nights} 晚` : '关闭'}\n用法：/stopover 清迈 3 · /stopover off`,
              );
              return;
            }
            setProfile(chatId, { stopover: null });
            await telegram.send(chatId, '↺ 已关闭在途停留方案（只推直飞/最短方案）');
            return;
          }
          const n = Number((raw.match(/(\d+)\s*(晚|天|nights?)?/) || [])[1] || 3);
          const city = raw.replace(/[\d晚天\s]|nights?/gi, '');
          const code = resolvePlace(city);
          if (!code) {
            await telegram.send(chatId, '用法：/stopover 清迈 3（城市 + 停留晚数）；/stopover off 关闭');
            return;
          }
          setProfile(chatId, { stopover: { city: code, nights: Math.min(10, Math.max(1, n)) } });
          await telegram.send(chatId, `✅ 已开启第二方案：${code} 停留 ${Math.min(10, Math.max(1, n))} 晚\n每天会同时推两份方案：A 直达/最短 + B 停留`);
          return;
        }

        case 'watch': {
          const cur = store.profile(chatId);
          if (!args.length || /^(off|clear|取消)$/i.test(args[0] || '')) {
            if (!args.length) {
              const list = cur.watchFlights || [];
              await telegram.send(
                chatId,
                list.length
                  ? `关注中的航班：\n${list.map((w) => `· ${esc(w.flight)} ${w.from}→${w.to}`).join('\n')}\n用法：/watch VZ3759 BKK HKT · /watch off`
                  : '当前没有关注航班。用法：/watch VZ3759 BKK HKT',
              );
              return;
            }
            setProfile(chatId, { watchFlights: [] });
            await telegram.send(chatId, '↺ 已清空关注航班');
            return;
          }
          // /watch VZ3759 BKK HKT
          const flight = (args[0] || '').toUpperCase();
          const from = resolvePlace(args[1] || '');
          const to = resolvePlace(args[2] || '');
          if (!flight || !from || !to) {
            await telegram.send(chatId, '用法：/watch VZ3759 BKK HKT（航班号 + 出发 + 到达）');
            return;
          }
          const list = [...(cur.watchFlights || []).filter((w) => w.flight !== flight), { flight, from, to }];
          setProfile(chatId, { watchFlights: list });
          await telegram.send(
            chatId,
            `✅ 已关注航班 ${esc(flight)}（${from}→${to}）\n每天查日报时顺便看它上架没有，上架了会 <b>✅ 提示</b>。`,
          );
          return;
        }

        case 'sort': {
          const cur = store.profile(chatId);
          const arg = (args[0] || '').toLowerCase();
          if (!arg) {
            const label = { score: '性价比（价格+中转+时长综合）', time: '直飞/时长短优先', price: '最便宜优先' };
            await telegram.send(chatId, `当前排序：${label[cur.sortBy || 'score']}\n用法：/sort time · /sort price · /sort score`);
            return;
          }
          if (!['score', 'time', 'price'].includes(arg)) {
            await telegram.send(chatId, '用法：/sort time（直飞/时长短优先）· /sort price（最便宜）· /sort score（综合）');
            return;
          }
          setProfile(chatId, { sortBy: arg });
          const label = { score: '综合性价比', time: '直飞/时长短优先', price: '最便宜优先' }[arg];
          await telegram.send(chatId, `✅ 排序改为：${label}`);
          return;
        }

        case 'origins': {
          const cur = store.profile(chatId);
          if (!args.length || /^(off|clear|不限|取消)$/i.test(args[0] || '')) {
            if (!args.length) {
              await telegram.send(chatId, `当前出发地：${(cur.origins?.length ? cur.origins : [cur.origin]).join(' / ')}（主出发地 ${cur.origin}）\n用法：/origins 烟台 青岛 · /origins off`);
              return;
            }
            setProfile(chatId, { origins: [] });
            await telegram.send(chatId, `↺ 已取消多出发地，只用 ${cur.origin}`);
            return;
          }
          const codes = args.map((a) => resolvePlace(a));
          const bad = args.filter((_, i) => !codes[i]);
          if (bad.length || codes.length < 2) {
            await telegram.send(chatId, `❌ 用法：/origins 烟台 青岛（至少两个，认不出：${esc(bad.join(', ')) || '数量不足'}）`);
            return;
          }
          const uniq = [...new Set(codes)];
          setProfile(chatId, { origin: uniq[0], origins: uniq });
          await telegram.send(chatId, `✅ 出发地：${uniq.join(' / ')}（每天查这几个出发地，取最便宜的合并展示）`);
          return;
        }

        case 'weekday': {
          const cur = store.profile(chatId);
          const raw = args.join(' ');
          if (!raw || /^(off|clear|不限|取消|全部)$/i.test(raw)) {
            if (!raw) {
              await telegram.send(
                chatId,
                `当前出发星期偏好：${weekdayLabel(cur.departWeekdays)}
用法：/weekday 三-五 · /weekday 周末 · /weekday off`,
              );
              return;
            }
            setProfile(chatId, { departWeekdays: [] });
            await telegram.send(chatId, '↺ 已取消出发星期偏好');
            return;
          }
          let days = parseWeekdays(raw);
          if (!days) {
            // 允许省略「周」：三-五、一,四
            const set = new Set();
            // 先收紧连接符两侧的空格，免得「三 - 五」被拆成三段
            const compact = raw.replace(/\s*(-|~|～|–|—|到|至)\s*/g, '$1');
            for (const part of compact.split(/[,，、\s]+/).filter(Boolean)) {
              const d = parseWeekdays(/周|星期|礼拜/.test(part) ? part : `周${part.replace(/-/g, '-周')}`);
              if (d) d.forEach((x) => set.add(x));
            }
            days = set.size ? [...set].sort((a, b) => a - b) : null;
          }
          if (!days) {
            await telegram.send(chatId, '用法：/weekday 三-五 · /weekday 周末 · /weekday 一,四 · /weekday off');
            return;
          }
          setProfile(chatId, { departWeekdays: days });
          await telegram.send(chatId, `✅ 出发星期偏好：${weekdayLabel(days)}
（出发窗口不变，只在窗口内优先这些星期）`);
          return;
        }

        case 'arrive': {
          const cur = store.profile(chatId);
          if (!args.length || /^(off|clear|不限|取消)$/i.test(args[0] || '')) {
            setProfile(chatId, { arriveAfter: null, arriveBefore: null });
            await telegram.send(chatId, '↺ 已取消到达时间限制');
            return;
          }
          const raw = args.join(' ');
          // 支持 "05:00-08:00" / "5:00 8:00" / "/arrive 6点前"
          // 直接写区间时保留先后顺序，22:00-02:00 表示跨零点
          const m = raw.match(/^(\d{1,2})[:：]?(\d{2})?\s*(?:-|~|到|至)\s*(\d{1,2})[:：]?(\d{2})?$/);
          const valid = m && +m[1] < 24 && +m[3] < 24 && +(m[2] || 0) < 60 && +(m[4] || 0) < 60;
          const parsed = valid
            ? {
                after: `${m[1].padStart(2, '0')}:${m[2] || '00'}`,
                before: `${m[3].padStart(2, '0')}:${m[4] || '00'}`,
              }
            : parseArrivalWindow(`${raw}到`);
          if (!parsed || (!parsed.after && !parsed.before)) {
            await telegram.send(chatId, '用法：/arrive 05:00-08:00 · /arrive 6点前 · /arrive off');
            return;
          }
          setProfile(chatId, { arriveAfter: parsed.after, arriveBefore: parsed.before });
          await telegram.send(
            chatId,
            `✅ 到达时间窗口：${parsed.after ?? '—'} ~ ${parsed.before ?? '—'}（当地时间）
当前设置：${cur.oneWay ? '单程' : '往返'}`,
          );
          return;
        }

        case 'oneway': {
          const on = /^(on|1|true|yes|单程)$/i.test(args[0] || '');
          const off = /^(off|0|false|往返|双程)$/i.test(args[0] || '');
          if (!on && !off) {
            const cur = store.profile(chatId);
            await telegram.send(chatId, `当前：${cur.oneWay ? '单程' : '往返'}
用法：/oneway on 单程 · /oneway off 往返`);
            return;
          }
          setProfile(chatId, { oneWay: on });
          await telegram.send(chatId, on ? '✅ 已切换为单程（只查去程）' : '✅ 已切换为往返');
          return;
        }

        case 'undo': {
          const prev = store.data.meta.prevProfiles?.[chatId];
          if (!prev) {
            await telegram.send(chatId, '没有可回退的修改。');
            return;
          }
          store.data.profiles[chatId] = prev;
          delete store.data.meta.prevProfiles[chatId];
          store.save();
          const p = store.profile(chatId);
          await telegram.send(
            chatId,
            `↩️ 已回退到上一次的设置
· 航线 ${p.origin}→${p.destination}${p.final ? '→' + p.final : ''}
· 出发 ${p.windowStart} ~ ${p.windowEnd}
· 返回 ${p.returnStart ? p.returnStart + ' ~ ' + p.returnEnd : p.tripDays + ' 天'}
· 预算 ${p.maxPrice ? money(p.maxPrice) : '不限'}`,
          );
          return;
        }

        case 'allow': {
          if (String(config.adminChatId || '') !== chatId) {
            await telegram.send(chatId, '只有管理员能用这个指令。');
            return;
          }
          const arg = (args[0] || '').replace(/[^0-9]/g, '');
          if (!arg) {
            const mode = allowList();
            const list = mode.filter((id) => isAllowed(id));
            await telegram.send(
              chatId,
              mode.length
                ? `✅ 白名单（${list.length} 人）：\n${list.map((id) => `• <code>${id}</code>`).join('\n')}`
                : '当前是公开模式（谁都能用）。加人：/allow &lt;chat_id&gt;',
            );
            return;
          }
          store.data.meta.allowedChats = [...new Set([...(store.data.meta.allowedChats || []).map(String), arg])];
          store.data.meta.deniedChats = (store.data.meta.deniedChats || []).map(String).filter((id) => id !== arg);
          // 之前被拒过的人：直接帮他恢复订阅并清除拒绝标记，否则他得再发一次 /start
          const target = store.data.chats[arg];
          if (target) {
            target.subscribed = true;
            delete target.deniedAt;
          }
          store.save();
          await telegram.send(chatId, `✅ 已开通 <code>${arg}</code>（对方直接发 /start 即可）`);
          if (target) {
            await telegram
              .send(
                arg,
                '🎉 管理员已为你开通！\n可以直接发 /digest 看当前方案，或用一句话说需求（例如「春节后从柏林飞北京，待四周」）。',
              )
              .catch(() => {});
          }
          return;
        }

        case 'deny': {
          if (String(config.adminChatId || '') !== chatId) {
            await telegram.send(chatId, '只有管理员能用这个指令。');
            return;
          }
          const arg = (args[0] || '').replace(/[^0-9]/g, '');
          if (!arg) {
            await telegram.send(chatId, '用法：/deny &lt;chat_id&gt;');
            return;
          }
          if (isAdmin(arg)) {
            await telegram.send(chatId, '不能移除管理员自己。');
            return;
          }
          store.data.meta.deniedChats = [...new Set([...(store.data.meta.deniedChats || []).map(String), arg])];
          store.save();
          store.unsubscribe(arg);
          await telegram.send(chatId, `🚫 已移除 <code>${arg}</code>`);
          return;
        }

        case 'chats': {
          if (String(config.adminChatId || '') !== chatId) {
            await telegram.send(chatId, '只有管理员能用这个指令。');
            return;
          }
          const list = Object.entries(store.data.chats);
          const lines = list.map(([id, c]) => {
            const p = store.profile(id);
            return `• <code>${id}</code> ${esc(c.name || '')} · ${p.origin}→${p.destination}${p.final ? '→' + p.final : ''} · ${c.subscribed ? '订阅中' : '已停'}`;
          });
          await telegram.send(chatId, `👥 用户 ${list.length} 人\n${lines.join('\n') || '（还没有）'}`);
          return;
        }

        case 'deals': {
          if (/^(off|stop|关)$/i.test(args[0] || '')) {
            store.setChatFlag(chatId, 'dealsEnabled', false);
            await telegram.send(chatId, '🔕 已关闭折扣票情报（航班日报不受影响）');
            return;
          }
          if (/^(on|开)$/i.test(args[0] || '')) {
            store.setChatFlag(chatId, 'dealsEnabled', true);
            await telegram.send(chatId, '🔔 已开启折扣票情报');
            return;
          }
          await telegram.typing(chatId);
          const deals = await checkDeals({ max: 6, force: true });
          if (!deals.length) {
            await telegram.send(
              chatId,
              `🔍 最近 ${config.deals.maxAgeHours} 小时没有命中你关键词的特价。\n监控源：${config.deals.feeds
                .map((f) => feedLabel(f))
                .join(', ')}\n关键词：${esc(config.deals.keywords.join(' / '))}\n\n（后台每 ${config.deals.checkMinutes} 分钟自动查一次，有新的会主动推）`,
            );
            return;
          }
          for (const deal of deals) await telegram.send(chatId, formatDeal(deal, { feedLabel: feedLabel(deal.feed) }));
          return;
        }

        case 'start':
          store.subscribe(chatId);
          if (config.adminChatId && String(config.adminChatId) !== chatId) {
            await telegram.send(config.adminChatId, `👋 新用户订阅：${esc(msg.from?.username || chatId)}`);
          }
          await telegram.send(chatId, `你好！我是你的柏林→北京→烟台航班助手。\n你的 chat id：<code>${chatId}</code>\n\n${HELP}`);
          // 首次来就立刻跑一份，让人马上看到效果
          await runDigest(chatId);
          return;

        case 'help':
          await telegram.send(chatId, HELP);
          return;

        case 'digest':
        case 'flights':
        case 'check': {
          if (args[0] && Number.isFinite(Number(args[0]))) setProfile(chatId, { topN: Math.min(10, Number(args[0])) });
          await runDigest(chatId);
          return;
        }

        case 'status': {
          const t = store.data.meta.digest || config.digest;
          const today = store.todayApiCalls();
          const month = store.monthApiCalls();
          const quota = {};
          for (const name of new Set([...Object.keys(today), ...Object.keys(month)])) {
            quota[name] = { today: today[name] || 0, month: month[name] || 0 };
          }
          await telegram.send(
            chatId,
            formatStatus(store.profile(chatId), {
              subscribed: store.isSubscribed(chatId),
              tz: config.tz,
              digest: t,
              quota,
              providerName: provider.name,
            }),
          );
          return;
        }

        case 'route': {
          const cur = store.profile(chatId);
          if (!args.length || /^(off|reset|默认)$/i.test(args[0])) {
            setProfile(chatId, {
              origin: DEFAULT_PROFILE.origin,
              destination: DEFAULT_PROFILE.destination,
              final: DEFAULT_PROFILE.final,
            });
            await telegram.send(chatId, `↺ 航线已恢复默认：${DEFAULT_PROFILE.origin} → ${DEFAULT_PROFILE.destination} → ${DEFAULT_PROFILE.final}`);
            return;
          }
          const noConn = args.some((a) => /^(off|none|无|不要)$/i.test(a));
          const codes = args.filter((a) => !/^(off|none|无|不要)$/i.test(a)).map((a) => resolvePlace(a));
          const unknown = args.filter((a, i) => i < codes.length && !codes[i] && !/^(off|none|无|不要)$/i.test(a));
          if (unknown.length) {
            await telegram.send(chatId, `❌ 认不出这些地点：${esc(unknown.join(', '))}\n用法：/route 慕尼黑 北京 烟台（城市名或三字码都行）`);
            return;
          }
          if (codes.length < 2) {
            await telegram.send(chatId, '用法：/route &lt;出发&gt; &lt;到达&gt; [接续城市]\n例：/route 柏林 北京 烟台 · /route MUC PEK off');
            return;
          }
          const patch = { origin: codes[0], destination: codes[1] };
          patch.final = noConn ? '' : codes[2] || cur.final;
          const p = setProfile(chatId, patch);
          const chain = [p.origin, p.destination, p.final || '（无接续）'].join(' → ');
          await telegram.send(chatId, `✅ 新航线：${chain}\n正在查…`);
          await runDigest(chatId);
          return;
        }

        case 'return': {
          const cur = store.profile(chatId);
          if (!args.length || /^(off|clear|不限|取消)$/i.test(args[0])) {
            setProfile(chatId, { returnStart: null, returnEnd: null });
            await telegram.send(chatId, '↺ 返回窗口已取消（改为按停留天数推算回程日）');
            return;
          }
          const range = parseDateIntents(args.join(' '), { year: YEAR_GUESS(), today: localNow(config.tz).date });
          const r = range.returnRange || range.departRange;
          if (!r) {
            await telegram.send(chatId, '用法：/return 2027-02-05 2027-02-15（只给一个日期就同时作为起止）');
            return;
          }
          setProfile(chatId, { returnStart: r[0], returnEnd: r[1], tripDays: cur.tripDays });
          await telegram.send(chatId, `✅ 返回窗口：${r[0]} ~ ${r[1]}`);
          return;
        }

        case 'time': {
          // 推送时间是全局的，只让管理员改，避免别人把所有人的推送时间改掉
          if (config.adminChatId && String(config.adminChatId) !== chatId) {
            await telegram.send(chatId, '⏰ 推送时间是全局设置，只有管理员能改。你可以用 /stop 关掉自己的推送。');
            return;
          }
          const m = (args[0] || '').match(/^(\d{1,2})[:：](\d{2})$/);
          if (!m || +m[1] > 23 || +m[2] > 59) {
            await telegram.send(chatId, '用法：/time 09:00（24 小时制）');
            return;
          }
          store.data.meta.digest = { hour: +m[1], minute: +m[2] };
          store.save();
          await telegram.send(chatId, `✅ 每日推送时间改为 ${String(m[1]).padStart(2, '0')}:${m[2]} (${config.tz})`);
          return;
        }

        case 'range': {
          const [a, b] = args;
          if (!isDateStr(a)) {
            await telegram.send(chatId, '用法：/range 2027-01-10 2027-02-25');
            return;
          }
          const start = a;
          const end = isDateStr(b) ? b : addDays(a, 60);
          if (end < start) {
            await telegram.send(chatId, '结束日期必须晚于开始日期。');
            return;
          }
          setProfile(chatId, { windowStart: start, windowEnd: end });
          await telegram.send(chatId, `✅ 日期窗口已改为 ${start} ~ ${end}`);
          return;
        }

        case 'days': {
          const m = args[0]?.match(/^(\d+)(?:-(\d+))?$/);
          if (!m) {
            await telegram.send(chatId, '用法：/days 29 或 /days 28-30（总行程天数范围）');
            return;
          }
          const lo = Number(m[1]);
          const hi = m[2] ? Number(m[2]) : lo;
          // 统一成「中心值 ± 容差」：28-30 → 29±1
          const days = Math.round((lo + hi) / 2);
          const tol = m[2] ? Math.max(0, Math.ceil((hi - lo) / 2)) : store.profile(chatId).tripTolerance;
          setProfile(chatId, { tripDays: days, tripTolerance: tol });
          await telegram.send(chatId, `✅ 总行程：${days - tol}–${days + tol} 天`);
          return;
        }

        case 'budget': {
          const n = Number(args[0]);
          if (!Number.isFinite(n)) {
            await telegram.send(chatId, '用法：/budget 700（0 表示不限）');
            return;
          }
          setProfile(chatId, { maxPrice: n > 0 ? n : null });
          await telegram.send(chatId, n > 0 ? `✅ 预算上限 ${money(n)}` : '✅ 已取消预算上限');
          return;
        }

        case 'direct': {
          const on = /^(on|1|true|yes|直飞)$/i.test(args[0] || '');
          setProfile(chatId, { directOnly: on });
          await telegram.send(chatId, on ? '✅ 只显示直飞去程' : '✅ 允许中转');
          return;
        }

        case 'top': {
          const n = Number(args[0]);
          if (!Number.isFinite(n) || n < 1) {
            await telegram.send(chatId, '用法：/top 5');
            return;
          }
          setProfile(chatId, { topN: Math.min(10, n) });
          await telegram.send(chatId, `✅ 每次列出 ${Math.min(10, n)} 条`);
          return;
        }

        case 'conn': {
          const n = Number(args[0]);
          if (!Number.isFinite(n) || n < 30) {
            await telegram.send(chatId, '用法：/conn 120（最短衔接分钟数，建议 ≥90）');
            return;
          }
          setProfile(chatId, { minConnectionMinutes: n });
          await telegram.send(chatId, `✅ 北京最短衔接 ${n} 分钟`);
          return;
        }

        case 'subscribe':
        case 'on':
          store.subscribe(chatId);
          await telegram.send(chatId, `✅ 已订阅，每天 ${String(config.digest.hour).padStart(2, '0')}:${String(config.digest.minute).padStart(2, '0')} (${config.tz}) 推送`);
          return;

        case 'unsubscribe':
        case 'stop':
        case 'off':
          store.unsubscribe(chatId);
          await telegram.send(chatId, '⏸ 已停止每日推送。随时 /subscribe 恢复。');
          return;

        case 'reset':
          store.setProfile(chatId, { ...DEFAULT_PROFILE });
          await telegram.send(chatId, '↺ 已恢复默认设置。');
          return;

        case 'id':
          await telegram.send(chatId, `chat id: <code>${chatId}</code>`);
          return;

        default:
          await telegram.send(chatId, `未知指令 /${esc(cmd)}\n\n${HELP}`);
          return;
      }
    }

    // ---- 自然语言 ----
    const patch = {};
    const year = YEAR_GUESS();
    const today = localNow(config.tz).date;

    const intents = parseDateIntents(text, { year, today });
    const mdDate = intents.departRange ? intents.departRange[0] : null;
    if (intents.departRange) {
      const [a, b] = intents.departRange;
      patch.windowStart = a;
      // 只给一个日期时向后展开 21 天找便宜日子（保持原有行为）
      patch.windowEnd = a === b ? addDays(a, 21) : b;
    }
    if (intents.returnRange) {
      const [ra, rb] = intents.returnRange;
      patch.returnStart = ra;
      patch.returnEnd = rb;
    }

    // 航线：按方向词解析「从 X 到 Y 再 Z」
    applyPlaceOrder(chatId, patch, text);

    const daysM = lower.match(/(\d{1,2})\s*(?:天|days?|晚)/);
    if (daysM) patch.tripDays = Number(daysM[1]);

    // 同时给了出发区间和返回区间、又没说天数 → 用两个区间的中点反推停留天数
    if (!daysM && intents.departRange && intents.returnRange) {
      const days = daysBetween(midDate(...intents.departRange), midDate(...intents.returnRange));
      if (days > 0) patch.tripDays = days;
    }

    const budgetM = lower.match(/(?:预算|budget|最多|under|max)\D{0,6}(\d{2,4})/) || lower.match(/(\d{2,4})\s*(?:欧|eur|euro|€)/);
    if (budgetM) patch.maxPrice = Number(budgetM[1]);

    const weekdays = parseWeekdays(text);
    if (weekdays) patch.departWeekdays = weekdays;

    const arr = parseArrivalWindow(text);
    if (arr) {
      patch.arriveAfter = arr.after;
      patch.arriveBefore = arr.before;
    }

    if (/单程|只去|不回来|单飞|\bone\s*-?\s*way/i.test(lower)) patch.oneWay = true;
    if (/往返|来回|双程|\bround\s*-?\s*trip|回程|返程/i.test(lower)) patch.oneWay = false;
    const stay = text.match(/(?:在|去)?(清迈|曼谷|普吉|新加坡|香港)[^，。]{0,6}?(?:待|住|停留|玩)(\d+)\s*(?:晚|天)/);
    if (stay) {
      const code = resolvePlace(stay[1]);
      if (code) patch.stopover = { city: code, nights: Number(stay[2]) };
    }
    if (/不要停留|取消停留/.test(lower)) patch.stopover = null;

    if (/优先直飞|直飞优先|时间要短|时间短|最快|时长优先|优先时间/.test(lower)) patch.sortBy = 'time';
    if (/最便宜|价格优先|便宜优先/.test(lower)) patch.sortBy = 'price';
    if (/直飞|nonstop|direct/.test(lower) && !/优先直飞|直飞优先/.test(lower)) patch.directOnly = true;
    if (/中转|转机|随便|均可|都可以/.test(lower)) patch.directOnly = false;

    const wantsSearch = /查|搜|找|看|便宜|推荐|price|cheap|option|flight|航班|下周|这周|最近/.test(lower) || mdDate;

    // ---- LLM 兜底：只在规则解析不够用时才花一次调用 ----
    let aiNote = '';
    const confidence = ruleConfidence(text, { dates: intents.dates, patch });
    const trigger = needsLlm(text, { patch, dates: intents.dates, wantsSearch }) || confidence.level === 'low';
    if (confidence.level === 'low') log(`[rule] ${chatId} 结果可疑：${confidence.reasons.join('；')}`);
    if (trigger) {
      const now = Date.now();
      const hits = (llmHits.get(chatId) || []).filter((t) => now - t < 3600e3);
      if (hits.length >= (config.llm?.maxPerHour ?? 10)) {
        aiNote = '⚠️ AI 解析次数已达本小时上限';
      } else if (llmClient.enabled) {
        hits.push(now);
        llmHits.set(chatId, hits);
        try {
          await telegram.typing(chatId);
          const ai = await parseWithLlm(llmClient, { text, today, tz: config.tz });
          if (ai) {
            Object.assign(patch, ai);
            applyPlaceOrder(chatId, patch, text); // AI 可能把终点城市错放到 destination
            aiNote = confidence.level === 'low' ? '🤖 AI 复核' : '🤖 AI 解析';
            log(`[llm] ${chatId}: ${JSON.stringify(ai)}`);
          }
        } catch (err) {
          log(`[llm] 调用失败：${err.message}`);
          aiNote = '⚠️ AI 解析失败，已按规则理解';
        }
      }
    }

    if (Object.keys(patch).length) {
      const p = setProfile(chatId, patch);
      const bits = [];
      if (patch.origin) bits.push(`航线 ${p.origin}→${p.destination}${p.final ? '→' + p.final : ''}`);
      if (patch.departWeekdays) bits.push(`出发偏好 ${weekdayLabel(p.departWeekdays)}`);
      if (patch.windowStart) bits.push(`出发 ${p.windowStart} ~ ${p.windowEnd}`);
      if (patch.returnStart) bits.push(`返回 ${p.returnStart} ~ ${p.returnEnd}`);
      if (patch.tripDays) bits.push(`行程 ${p.tripDays - p.tripTolerance}–${p.tripDays + p.tripTolerance} 天`);
      if (patch.maxPrice) bits.push(`预算 ${money(p.maxPrice)}`);
      if (patch.indirectOnly !== undefined) void 0;
      if (patch.directOnly !== undefined) bits.push(p.directOnly ? '仅直飞' : '允许中转');
      if (patch.sortBy) bits.push({ time: '排序：直飞/时长优先', price: '排序：最便宜', score: '排序：综合' }[p.sortBy]);
      if (patch.stopover !== undefined) bits.push(p.stopover ? `第二方案：${p.stopover.city} 停留 ${p.stopover.nights} 晚` : '第二方案已关闭');
      if (patch.arriveAfter !== undefined || patch.arriveBefore !== undefined) {
        bits.push(`到达 ${p.arriveAfter ?? '—'}~${p.arriveBefore ?? '—'}`);
      }
      await telegram.send(chatId, `✅ 已更新：${bits.join(' · ')}${aiNote ? ` · ${aiNote}` : ''}`);
      if (wantsSearch || Object.keys(patch).length) {
        await runDigest(chatId);
        return;
      }
    }

    if (wantsSearch) {
      await runDigest(chatId);
      return;
    }

    await telegram.send(chatId, `我没太懂「${esc(text.slice(0, 40))}」。\n试试 /digest 或看看 /help。`);
  }

  return {
    handle,
    runDigest,
    checkDeals,
    sendDeals,
    /** 每日推送：按 profile 去重，搜一次发多人 */
    async broadcast(runLabel = 'scheduled') {
      const subs = store.subscribers();
      if (!subs.length) {
        log(`broadcast(${runLabel}): 没有订阅者`);
        return 0;
      }
      const groups = new Map();
      const today = localNow(config.tz).date;
      let expired = 0;
      let expiredPending = 0; // 提醒没发出去的，留给下一轮重试
      for (const s of subs) {
        const profile = { ...store.profile(s.chatId), tzName: config.tz };
        // 出发窗口整段过去：同一个窗口只提醒一次，之后跳过，用户改了日期自动恢复
        if (isWindowExpired(profile, today)) {
          expired++;
          if (s.expiredNotified === profile.windowEnd) continue;
          try {
            const r = await telegram.send(s.chatId, formatExpired(profile, { today, paused: true }));
            if (r?.ok) store.setChatFlag(s.chatId, 'expiredNotified', profile.windowEnd);
            else expiredPending++;
          } catch (e) {
            expiredPending++;
            log(`窗口过期提醒 ${s.chatId} 发送失败: ${e.message}`);
          }
          continue;
        }
        const key = JSON.stringify(profile);
        if (!groups.has(key)) groups.set(key, { profile, chats: [] });
        groups.get(key).chats.push(s.chatId);
      }
      log(
        `broadcast(${runLabel}): ${subs.length} 个订阅者 / ${groups.size} 组配置` +
          (expired ? `（${expired} 人窗口已过期，跳过）` : ''),
      );
      // 全员过期：没有可重试的内容，当作今天已处理，免得调度器每 10 分钟空跑一轮
      if (!groups.size) return expired - expiredPending;
      let sentCount = 0;
      for (const [key, group] of groups) {
        let digest;
        try {
          digest = await buildMaybeMultiOrigin(provider, group.profile, { log: (m) => log(`[broadcast] ${m}`) });
        } catch (err) {
          log(`broadcast digest failed: ${err.message}`);
          for (const chatId of group.chats) {
            // 全员失败时调度器每 10 分钟重试一轮，同一天只提醒一次，免得刷屏
            if (store.data.chats[chatId]?.failNotified === today) continue;
            const r = await telegram.send(chatId, `❌ 今日推送失败：${esc(err.message)}`).catch(() => null);
            if (r?.ok) store.setChatFlag(chatId, 'failNotified', today);
          }
          continue;
        }
        const quotes = digest.itineraries.map((it) => ({ key: quoteKey(it), price: it.totalPrice }));
        const diff = store.recordQuotes(quotes);
        const deltas = {};
        for (const it of digest.itineraries) {
          deltas[quoteKey(it)] = diff[quoteKey(it)];
        }
        const text = formatDigest(digest, { tz: config.tz, deltas });
        for (const chatId of group.chats) {
          try {
            const r = await telegram.send(chatId, text);
            if (r?.ok) sentCount++;
            else log(`send to ${chatId} 未成功: ${JSON.stringify(r).slice(0, 300)}`);
          } catch (e) {
            log(`send to ${chatId} 抛错: ${e.message}`);
          }
        }
        // 价格下降提醒（超过阈值）
        for (const it of digest.itineraries) {
          const d = deltas[quoteKey(it)];
          if (d != null && d <= -config.priceDropAlert) {
            const alert =
              `📉 <b>降价提醒</b>\n${it.departDate} ${it.longHaul.outbound.segments[0].flightNumber} ` +
              `降到 ${money(it.totalPrice, it.currency)}（↓${money(Math.abs(d), it.currency)}）\n` +
              `衔接：${it.connection ? it.connection.outbound.segments[0].flightNumber : '无'} · 北京等待 ${
                it.waitMinutes ?? '—'
              } 分钟`;
            for (const chatId of group.chats) await telegram.send(chatId, alert).catch(() => {});
          }
        }
        void key;
      }
      return sentCount;
    },
  };
}
