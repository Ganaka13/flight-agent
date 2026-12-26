# flight-agent ✈️ 柏林 → 北京 → 烟台

一个跑在自己电脑/服务器上的小机器人：

- 每天定时（默认 08:30 Europe/Berlin）在 **Telegram** 给你推 3–5 个「柏林 BER → 北京 PEK 往返 + 北京 → 烟台 YNT 衔接」方案，含**价格、航班号、起降时间、北京中转等待时长**
- 每天记录报价，出现**降价**（默认 ≥€40）额外推一条提醒
- 可以在 Telegram 里**直接聊**：改日期窗口、改天数、设预算、只看直飞、立刻重查
- 每个方案自带 **Skyscanner 深链**，点开就是对应日期的比价页

零 npm 依赖，只用 Node 20+ 内置能力（`fetch`、`node:test`、`process.loadEnvFile`）。

---

## 先说清楚：数据源的现状（2026-11 核实）

两个坑，先避掉：

1. **Skyscanner 官方 API 拿不到**：Partner API 是邀请制，个人/小团队申请不下来。
2. **Amadeus Self-Service 已于 2026-07-17 下线**：`developers.amadeus.com` 现在只服务企业合同客户。很多教程还在推荐它，已经失效。

所以现实里能用的有三条：SerpAPI（免费 250 次/月，数据最全）、Travelpayouts（免费但只有缓存价）、Sky Scrapper（$9.99/月，Skyscanner 实时）。三个都接好了，`auto` 优先级：`RAPIDAPI_KEY` → skyscanner，`SERPAPI_KEY` → serpapi，`TRAVELPAYOUTS_TOKEN` → travelpayouts，都没有 → mock。

| 数据源 | 价格真实度 | 成本 | 说明 |
|---|---|---|---|
| `serpapi`（**推荐**） | Google Flights 实时报价 | **免费 250 次/月** | 注册只要邮箱，不要网站不要卡；带起降时间/航班号/经停地 |
| `travelpayouts` | 真实搜索缓存价 | **免费** | Aviasales 数据；有航班号，无经停地 |
| `skyscanner` | Skyscanner 实时搜索结果 | PRO **$9.99/月** | RapidAPI 上的 Sky Scrapper：<https://rapidapi.com/apiheya/api/sky-scrapper> |
| `mock` | 假数据 | 免费 | 没配任何 key 时自动使用，用于演示/测试 |
| `amadeus` | 官方 GDS | 需企业合同 | Self-Service 已下线，代码保留但不可用 |

无论用哪个源，**下单链接都指向 Skyscanner / Aviasales 的搜索页**，点开就是实时比价。

## Travelpayouts 的限制（先看清再决定）

- 价格是**缓存报价**：来自其他用户真实搜过的票，带 `expires_at`，可能比现价旧几小时到几天
- **不返回经停机场**：只知道「中转 1 次」，不知道在哪儿转（显示为 ┄）
- 冷门航线或远期日期可能**完全没有缓存数据**，那天就查不出票
- 不含行李额、不含税费明细（price 是含税总价）

对「每天看几趟 + 盯降价」够用；要「这个价今天一定能下单」，就得用 skyscanner 那条。

## 它到底多少钱（真实抓自 RapidAPI 页面）

Sky Scrapper 的订阅档位：

| 档位 | 月费 | 每月请求数 | 超量单价 |
|---|---|---|---|
| BASIC | 免费 | **20** | 硬上限，超了直接报错 |
| PRO | **$9.99** | 10,600 | $0.002/次 |
| ULTRA | $49 | 55,000 | $0.0015/次 |
| MEGA | $120 | 140,000 | $0.001/次 |

**本项目的实际用量**：每次日报 ≈ 12–16 次请求（价格日历 1–2 次、3 个日期各 1 次搜索、incomplete 轮询 2–4 次、北京衔接 3–6 次），每天一次 → **≈400–500 次/月**。

结论：**BASIC 的 20 次/月只够跑 1 天**，要用就必须上 PRO 的 $9.99/月 —— 这个额度对个人用是 20 倍富余，超量计费也几乎不可能触发。

如果 $10/月也不想花，备选：

- 把频率降到「每周一次」：4 次/月 × 16 = 64 次 → 仍然超过 20 次/月，BASIC 还是不够
- **Travelpayouts / Aviasales 数据 API**：免费，但价格是缓存票、需联盟账号审核，命中率不如 Skyscanner
- **SerpAPI 的 Google Flights**：$75/月 5,000 次，贵但稳

要我接其中任一个，说一声，`src/providers/` 加一个文件就行。

---

## 手机上怎么收到消息

手机侧**不需要任何设置或编程**，只有一个前提：**机器人不能主动加你，你必须先给它发一条 `/start`**。

1. 手机装 Telegram 并登录（和电脑同一个账号即可，多端消息同步）
2. 电脑上跑起 `npm start`（要求这台机器一直开着 + 联网）
3. 手机 Telegram 搜索框输入 bot 的 username（BotFather 建号时给你的，形如 `@my_flight_bot`），或在电脑上看启动日志里的 `telegram bot @xxx 就绪`
4. 点进去发 `/start` → 它会回你 chat id，并自动订阅每日推送
5. 之后每天 08:30 就会收到消息；手机系统通知里确认 Telegram 的通知权限是开的、这个对话没被静音

**如果电脑会关机**：机器人就停了（它跑在你机器上，不是我这里）。想让它在关机时也推送，二选一：

- 找台常开的机器：家里旧笔电/树莓派/NAS，或 €4–5/月的 VPS（Hetzner CX22、Netcup 等）
- 用 Windows 任务计划程序开机自启，保证电脑不睡眠（电源设置里关掉休眠）

> 想换手机/多人收：每个人在自己的 Telegram 里给同一个 bot 发 `/start` 即可，各自独立配置、独立推送。

---

## 快速开始（3 步）

```bash
cd flight-agent
cp .env.example .env        # 已经帮你建好了 .env，直接编辑即可
node src/cli.js demo        # 不需要任何 key，先看效果
```

1. **建 bot**：Telegram 找 [@BotFather](https://t.me/BotFather) → `/newbot` → 复制 token
2. **填 .env**：`TELEGRAM_BOT_TOKEN=...`，数据源填 `RAPIDAPI_KEY=...`
3. **启动**：`npm start`，然后在 Telegram 里给 bot 发 `/start`（它会回显你的 chat id）

```bash
npm start                     # 常驻：每日推送 + 交互
npm start -- --digest-now    # 启动时立刻先推一次
node src/cli.js probe        # 用真 key 打三个接口，打印原始返回（校准用）
npm run digest               # 命令行预览摘要（不推 Telegram）
npm run digest -- --json     # 原始 JSON
node src/cli.js search --from 2027-01-10 --to 2027-01-20 --days 29 --budget 800
npm test                     # 74 个测试
```

---

## 拿 key

### A. SerpAPI / Google Flights（免费 250 次/月，推荐）

1. 注册：<https://serpapi.com/> → 右上 **Sign Up**（邮箱或 Google 即可，**不用网站、不用卡**）
2. 登录后 Dashboard 首页就有 **Your Private API Key**
3. 填进 `.env`：

   ```
   SERPAPI_KEY=你的key
   DATE_STEP=7        # 建议：它没有价格日历，采样间隔放稀一点
   ```

4. 验证：`node src/cli.js probe` → `npm run digest`

**配额账**（免费 250 次/月）：一天一次 + `DATE_STEP=7` ≈ 6 次/天 ≈ 180 次/月 ✅；`DATE_STEP=3` ≈ 11 次/天 ≈ 330 次/月 ❌ 会超。

### B. Travelpayouts / Aviasales（免费，缓存价）

1. 注册：<https://passport.travelpayouts.com/registration?client_id=b0e02fcc-0ab4-4b2c-a164-742762783a4e>
   只要邮箱 + 密码，**不需要信用卡**；如果让选项目/联盟，挑 Aviasales 相关的即可
2. 登录后进 **Profile 个人资料 → API token**（部分界面在「Tools 工具 → API」），复制那一串
3. 填进 `.env`：

   ```
   TRAVELPAYOUTS_TOKEN=你的token
   TRAVELPAYOUTS_BASE=https://api.travelpayouts.com
   ```

4. 验证：

   ```bash
   node src/cli.js probe      # 打价格日历 + 报价接口，看原始返回
   npm run digest             # 真实（缓存）报价
   ```

> token 只能查数据、动不了你账户的钱，但仍别提交到公开仓库。报 `401 Unauthorized` 就是 token 不对或没复制全。

### C. Sky Scrapper（$9.99/月，实时数据）

1. <https://rapidapi.com> 注册（邮箱即可，不用信用卡）
2. 打开 <https://rapidapi.com/apiheya/api/sky-scrapper> → **Pricing** → 选 **PRO $9.99/月**（BASIC 20 次/月不够一天）
3. 在页面的 **Endpoints → Code Snippets** 里能看到你专属的 `X-RapidAPI-Key`，形如 `a1b2c3...`
4. 填进 `.env`：

   ```
   RAPIDAPI_KEY=你的key
   RAPIDAPI_HOST=sky-scrapper.p.rapidapi.com
   RAPIDAPI_BASE=https://sky-scrapper.p.rapidapi.com
   ```

5. 验证：

   ```bash
   node src/cli.js probe     # 会依次打 searchAirport / getPriceCalendar / searchFlights
   npm run digest            # 真实报价
   ```

`probe` 是给这套非官方接口留的保险：如果某天 vendor 改了字段导致解析失败，跑它就能看到原始 JSON，我再按实际结构调整 `src/providers/skyscanner.js`（通常改几行）。

机场的 `skyId` / `entityId` 会自动查询并缓存到 `data/airports.json`，只消耗一次请求。

## Telegram 指令

| 指令 | 作用 |
|---|---|
| `/digest`（或 `/flights`） | 立刻查询并列出 Top N |
| `/deals` | 看最近的特价情报（`/deals off` 关闭） |
| `/route 柏林 北京 烟台` | 换航线（中文/英文/三字码都行） |
| `/route 慕尼黑 上海 off` | 只飞两段，不要国内接续 |
| `/route` | 航线恢复默认 |
| `/time 09:00` | 改每日推送时间（全局） |
| `/status` | 看当前所有设置 |
| `/range 2027-01-05 2027-01-25` | 出发日期窗口 |
| `/days 29` · `/days 28-30` | 总行程天数 / 天数范围 |
| `/budget 700` · `/budget 0` | 预算上限 / 取消 |
| `/direct on\|off` | 只显示直飞 / 允许中转 |
| `/top 5` | 每次列几条（1–10） |
| `/conn 120` | 北京最短衔接分钟数（行李重挂建议 ≥120） |
| `/subscribe` `/stop` | 开/关每日推送 |
| `/reset` | 恢复默认 |
| `/help` `/id` | 帮助 / 回显 chat id |

也支持说人话：

```
1月20日出发待10天，预算600
这周最便宜的是哪天
直飞有哪些
2月1号到2月10号，最多800欧
慕尼黑飞北京再到烟台        ← 出现两个以上城市就自动换航线
2027-01-08 出发待29天
```

---

## 推送长这样

```
✈️ BER → PEK → YNT
出发窗口 2027-01-05 ~ 2027-01-25 · 行程 28–30 天 · 1 成人
更新 2027-01-05 08:30 (Europe/Berlin) · 数据源 amadeus

1. 1/14 周四 → 1/24 周日 · 合计 €687 ↓€45
✈️ 往返 卡塔尔航空 1次中转·DOH · €634
   去程 14小时57分
   QR82 BER→DOH 1/14 15:55→21:22
   QR892 DOH→PEK 1/15 00:10→06:52
🛫 衔接 山东航空 直飞 1小时45分 · €53
   SC4712 PEK→YNT 1/15 13:20→15:05
   ↳ 北京中转等待 6小时28分
↩️ 回程 卡塔尔航空 1次中转 15小时28分
   QR893 PEK→DOH 1/24 12:30→19:35
   QR81 DOH→BER 1/24 22:08→03:58
🔗 Skyscanner 比价
```

排序不是单纯按价格，而是 `分数 = 总价 + 中转次数×45 + 绕飞时长惩罚 + 北京等待超 3 小时的惩罚 + 无衔接罚 70`，避免推荐「便宜但等 11 小时」的票。

---

## 配置项（.env）

| 变量 | 默认 | 说明 |
|---|---|---|
| `TELEGRAM_BOT_TOKEN` | — | 必填 |
| `TELEGRAM_CHAT_ID` | — | 可选，你的 id 会被自动订阅 |
| `FLIGHT_PROVIDER` | `auto` | `auto` / `serpapi` / `travelpayouts` / `skyscanner` / `mock` |
| `DATE_STEP` | 3 | 无价格日历的源采样间隔（SerpAPI 建议 7） |
| `CANDIDATE_DATES` | 3 | 每次最多对比几个出发日 |
| `DEFAULT_WINDOW_START/END` | 2027-01-05 / 2027-01-25 | 出发日期窗口 |
| `DEFAULT_TRIP_DAYS` | 29 | 总行程天数（中心值，±1 = 28–30） |
| `DEFAULT_TRIP_TOLERANCE` | 1 | 容差 → 实际 28–30 天 |
| `DIGEST_HOUR/MINUTE` | 8 / 30 | 每日推送时刻 |
| `TZ_NAME` | Europe/Berlin | 推送时区 |
| `MIN_CONNECTION_MINUTES` | 120 | 北京最短衔接 |
| `MAX_CONNECTION_HOURS` | 30 | 最长允许等多久（超了换次日） |
| `PRICE_DROP_ALERT_EUR` | 40 | 降价提醒阈值 |
| `ADULTS` `CURRENCY` | 1 / EUR | 人数、币种 |
| `DEBUG` | 0 | 1 = 打印供应商原始响应 |

---

## 部署

**Windows（开机自启）** — 放进任务计划程序：

```bat
程序:   C:\Program Files\nodejs\node.exe
参数:   src\index.js
起始于: <项目所在目录>
```

**Linux / 树莓派**

```ini
# /etc/systemd/system/flight-agent.service
[Unit]
Description=flight-agent
After=network-online.target

[Service]
WorkingDirectory=/opt/flight-agent
ExecStart=/usr/bin/node src/index.js
Restart=always
EnvironmentFile=/opt/flight-agent/.env

[Install]
WantedBy=multi-user.target
```

注意：**同一个 token 只能有一个实例在轮询**，否则 Telegram 会返回 409 Conflict（代码里会自动退避重试）。

---

## 结构

```
src/
  index.js              启动：Telegram 轮询 + 每日调度
  cli.js                digest / search / demo / selftest
  bot.js                指令路由 + 自然语言解析 + 广播/降价提醒
  places.js             城市别名解析（柏林 / 慕尼黑 / münchen / BER）
  deals.js              折扣站 RSS 抓取 + 关键词过滤
  dealwatcher.js        折扣情报轮询器
  search.js             候选日期 → 往返报价 → 北京衔接 → 打分排序
  format.js             Telegram HTML 文案
  schedule.js           极简定时（按本地时间 + 日期去重，重启不重跑）
  store.js              data/state.json（订阅者、每人设置、报价历史）
  telegram.js           Bot API 长轮询客户端（零依赖）
  providers/
    index.js            auto 选择数据源
    offer.js            标准化行程结构
    amadeus.js          Amadeus（Self-Service 已下线，仅企业）
    serpapi.js          Google Flights（免费 250 次/月）
    travelpayouts.js    Aviasales 数据 API（免费，缓存价）
    skyscanner.js       RapidAPI Sky Scrapper（$9.99/月，实时）
    mock.js             确定性假数据（演示/测试）
test/                   node:test，74 个用例
```

数据只在本地 `data/state.json`，不经过任何第三方服务器。

---

## 已知限制 / 下一步

- 目前只做**去程**的北京→烟台衔接。回程（YNT→PEK→BER）需要单独买国内段，约 ¥400–900 / 1.5 小时；要一并算进来可以扩展 `search.js` 的 `combine()`
- 行李：国际转国内**需在北京提取行李重新托运**，所以最短衔接默认 120 分钟；有联程票（同一订单）时才可以放宽
- Sky Scrapper 的「价格日历」能一次扫整月，是最省配额的方式；如果它哪天挂了，会自动退化为逐日采样（`dateStep` 控制间隔）
- Amadeus 适配器保留但不可用（Self-Service 2026-07-17 下线），除非你有企业合同
- 想加「比价网站 N 家最低价」或「微信/邮件推送」，在 `bot.js` 的 `broadcast()` 里加一个 sender 即可

---

## 折扣票情报（不消耗航班 API 配额）

航班 API 只能告诉你「现在的价」，真正便宜到离谱的票（闪促、错价）是折扣站发出来的。所以机器人在后台每 60 分钟抓一次这些站的 RSS：

| 源 | 说明 |
|---|---|
| `fly4free.com` | 欧洲出发特价，含亚洲线 |
| `holidaypirates.com` | 德国市场 |
| `urlaubspiraten.de` | 德国市场（德语） |

命中规则（两道过滤，避免噪音）：

1. **目的地关键词**必须出现在**标题**里（`北京 / beijing / pek / peking / 烟台 / yantai / ynt / 中国 / china / 上海 / 青岛`）
2. 标题里必须有**航班词或价格**（`flug / flüge / flight / fares / 机票 / 往返`，或 `€xxx`）

两条都满足才推。酒店、跟团游、滑雪套餐会被第 2 条挡掉；描述里出现的航司名（如 "China Airlines"）不会被当成命中，因为只匹配标题。

推送长这样：

```
🔥 特价情报 · fly4free.com
Cheap flights from Berlin to Beijing for €388
命中：beijing
2 小时前 · 查看详情
```

相关指令与配置：

| 指令 | 作用 |
|---|---|
| `/deals` | 立刻查一次，列出最近命中（忽略已读） |
| `/deals off` | 关闭折扣票推送（航班日报不受影响） |
| `/deals on` | 重新开启 |

| 变量 | 默认 | 说明 |
|---|---|---|
| `DEAL_WATCH` | 1 | `0` 关闭整个功能 |
| `DEAL_FEEDS` | 上面三个 | 逗号分隔的 RSS |
| `DEAL_KEYWORDS` | 中国相关目的地 | 只匹配标题 |
| `DEAL_FLIGHT_HINTS` | 航班词 | 保证是机票不是套餐 |
| `DEAL_CHECK_MINUTES` | 60 | 轮询间隔 |
| `DEAL_MAX_AGE_HOURS` | 36 | 只推这个时间内的新条目 |
| `DEAL_MAX_PER_RUN` | 5 | 每次最多推几条 |

去重靠 `data/state.json` 里的 `dealsSeen`（最多存 800 条），同一条不会重复推。

---

## 多人使用（每个 chat 一套独立配置）

**给第二个人的操作**：把 `https://t.me/<你的 bot 用户名>` 发给他 → 点 **START** → 发 `/start`。就这三步，不需要任何技术操作。

发 `/start` 会立刻收到：欢迎说明 + 他的 chat id + 一份**按他自己的配置**生成的航班报告。

### 各自独立的（互不影响）

`/route`、`/range`、`/days`、`/budget`、`/direct`、`/top`、`/conn`、`/stop`、`/deals on|off`

例：A 盯「柏林→北京→烟台 28–30 天」，B 想要「慕尼黑→上海 20 天」——同一台 bot 上同时成立，各自收各自的推送。

### 全局共享的（只有管理员能改）

| 项 | 说明 |
|---|---|
| `/time` | 每日推送时间（**仅管理员**，否则一改影响所有人） |
| `DEAL_*` | 折扣源和关键词 |
| 数据源与 API key | 所有人共用你的 Sky Scrapper / SerpAPI 配额 |

### 配额怎么被影响

| 订阅人数 | 配置是否相同 | 每天 API 调用 | 每月（30 天） |
|---|---|---|---|
| 1 人 | — | ≈8 次 | ≈240 次 |
| 3 人 | 都不同 | ≈24 次 | ≈720 次 |
| 3 人 | 完全相同 | ≈8 次（自动合并） | ≈240 次 |
| 10 人 | 都不同 | ≈80 次 | ≈2400 次（PRO 的 23%） |

**相同配置的订阅者会被合并成一次查询**（`broadcast()` 里按 profile 分组），所以第二个人如果接受默认设置，几乎不增加开销。

### 三个防滥用开关（默认已开）

| 配置 | 默认 | 作用 |
|---|---|---|
| `RATE_LIMIT_DIGESTS_PER_HOUR` | 6 | 每人每小时最多查几次 |
| `CACHE_TTL_MINUTES` | 60 | 相同查询 60 分钟内只打一次数据源（跨用户共享，省配额） |
| `ALLOWED_CHAT_IDS` | 空（所有人可用） | 填了就只服务名单内的人；陌生人只能看到一句"只对指定用户开放" |

> 想变私人 bot：把每个人的 chat id 用逗号填进 `ALLOWED_CHAT_IDS`（`/id` 可以查自己的 id），然后重启。

### 管理员专属

- `/chats` — 列出所有用户、各自航线、订阅状态
- 有新用户 `/start` 时会推给你一条 `👋 新用户：xxx（chat 123456）`

---

## AI 兜底解析（可选）

规则解析（正则 + 关键词）覆盖常见说法且免费、0 延迟；但它认不出「过完年回来」「春节前后」这类表达。所以加了**只在规则失败时才触发**的 LLM 兜底：

```
消息进来
  ├─ 是 /指令 → 直接执行
  ├─ 规则能解析出日期/航线/天数 → 直接用（不花 AI）
  └─ 规则解析不出（有"春节/月底/下个月/前后"等模糊词，或想查但什么都没提取到）
       └─ 调 LLM 输出严格 JSON → 逐字段校验 → 套用
```

关键设计：

| 点 | 做法 |
|---|---|
| 成本 | 只有含糊消息才调用（闲聊、正常指令不调用） |
| 频次 | 每人每小时最多 `LLM_MAX_PER_HOUR`（默认 10）次 |
| 安全 | 输出必须通过 JSON 校验：日期必须合法且不在过去、机场必须是 3 位码、区间顺序自动纠正、非法字段直接丢弃 |
| 透明 | 采用 AI 解析时回复会带 `🤖 AI 解析`，日志里记录抽出的 JSON |
| 失败 | LLM 超时/报错 → 退回规则结果，不会卡住 |
| 兼容 | OpenAI 兼容的 `/chat/completions`：OpenAI、DeepSeek、Moonshot、Groq、OpenRouter、本地 Ollama |

配置：

```
LLM_FALLBACK=1
LLM_BASE_URL=https://api.openai.com/v1     # 或 https://api.deepseek.com/v1
LLM_MODEL=gpt-4o-mini                      # 或 deepseek-chat
LLM_API_KEY=sk-...
LLM_MAX_PER_HOUR=10
```

本地免费方案（不需要网络、不花钱，但要电脑上跑模型）：

```
LLM_BASE_URL=http://localhost:11434/v1
LLM_MODEL=qwen2.5:7b
LLM_API_KEY=ollama
```

`LLM_FALLBACK=0` 可完全关掉，回到纯规则解析。

> 提示词里硬编码了「今天日期 + 时区 + 2027 春节是 2/6」，所以「春节后」能被算成 2027-02-10 左右。

### AI 复核（规则"自以为懂"时）

规则解析出结果，但结果**看起来可疑**时，也会请 AI 复核一次。可疑判定：

| 信号 | 例子 |
|---|---|
| 有区间连接符（到/至/~/-）但只解析出 1 个日期 | `12月19到22` 只拿到 12/19 |
| 提到的「日号」数量 > 解析出的日期数 | `1月7号到9号` 只拿到 1/7 |
| 同时说了「出发」和「回」，却只有 1 个日期 | `1月5号出发，2月5号回` |
| 返回日早于出发日 | `1月10号出发，1月5号回` |

命中任一条 → 追加一次 DeepSeek 调用，回复标注 `🤖 AI 复核`（与纯 AI 解析的 `🤖 AI 解析` 区分）。日志会打印可疑原因：

```
[rule] 12345 结果可疑：返回日早于出发日
```

### `/ai` 强制解析

```
/ai 春节后从柏林飞北京，待四周
```

或**回复某条消息**发 `/ai`，直接解析那条。它会显示 AI 抽出的字段原文，然后套用并立即查询：

```
🤖 AI 解析结果
origin=BER · destination=CTU · windowStart=2026-12-19 …

· 航线 BER→CTU→YNT
· 出发 2026-12-19 ~ 2026-12-22
· 返回 2027-01-07 ~ 2027-01-09
· 预算 不限
正在查…
```

### 城市与方向解析

城市别名表覆盖 50+ 城市（中/英/三字码），例如 `新加坡 · singapore · SIN`、`香港 · hkg`、`东京 · tokyo · NRT`。

航线按**方向词**解析，不靠猜顺序：

| 说法 | 解析 |
|---|---|
| 从新加坡到烟台 | origin=SIN, destination=YNT |
| 柏林出发到北京 | origin=BER, destination=PEK |
| 慕尼黑飞北京再到烟台 | origin=MUC, destination=PEK, final=YNT |
| 上海出发，待30天 | origin=PVG |

### 单程

```
/oneway on       # 只查去程
/oneway off      # 回到往返
/oneway          # 查看当前
```

自然语言也会识别：`单程 / 只去 / 不回来 / one way` → 单程；`往返 / 来回 / 回程` → 往返。

单程模式下：不查回程、不显示返回日期，标题显示「单程」，输出里会注明「单程（不需要回程）」。

### 到达时间窗口

支持「要 1/4 早上 6 点前后到」这类约束：

```
/arrive 05:00-08:00     # 只看到达时间在这段内的
/arrive 6点前            # 只看 06:00 前落地
/arrive off             # 取消
```

自然语言也能听懂：

| 说法 | 解析 |
|---|---|
| 1.4早上6点前后到达 | 04:30 ~ 07:30 |
| 6点前落地 | ..06:00 |
| 下午3点以后到 | 15:00.. |
| 10点到12点之间抵达 | 10:00 ~ 12:00 |

判定用的是**最后一段的到达时间**（有国内接续时看落地烟台的时间，否则看落北京的时间）。设了到达窗口后会从同一次响应里多取几条候选来筛（不增加 API 调用），筛完仍无结果时不会空手而归，而是提示「没有航班在这个时段到达，下面是最接近的报价」。
