# 晴盘 · A股多体系投研与交易验证平台 V2.2 — 项目交接与续接文档

> 更新时间：2026-12-26 02:30（北京时间）  
> 本机项目路径：`C:\Users\Administrator\.gemini\antigravity\scratch\a-share-screener`  
> GitHub 仓库：`https://github.com/styletian-alt/a-share-screener`（分支 `main`）  
> 线上生产地址：`https://a-share-screener-chi.vercel.app`（Vercel 节点 `hkg1`）  
> 适用场景：在新对话框直接粘贴文末「开场提示词」或引用本文件，即可零信息丢失继续迭代。

---

## 一、已完成的核心里程碑与线上验证状态

截至当前提交（最新功能提交 `cece3ae`，Vercel 生产部署 `dpl_C8PBCfuMyV4TKE7gg2zadx3bTaon` 状态 **`READY`**），以下全部模块均已上线并通过生产环境实测：

| 里程碑 / 模块 | 核心路由 / 文件 | 当前状态 |
| :--- | :--- | :--- |
| **1. 行情看板 / 滑动对比 / 自选策略** | `/`, `/compare`, `/watchlist`, `src/lib/data/ths-adapter.ts` | 同花顺官方 API（`fuyao.aicubes.cn`）优先 + 免 Key 公开行情交叉补全；支持 52 周走势与个股单股 ROE/扣非ROE/净利率按需懒加载 |
| **2. 四大独立投研体系 V1.1** | `/research`, `/research/short-term`, `/research/value`, `/research/ai-industry`, `/research/chinext-20cm` | 体系一（量化情绪周期+三级熔断+动态评分+三情景预案）、体系二（反价值陷阱凸性）、体系三（AI产业瓶颈+动态认知差）、体系四（创业板20CM实时宽度+去偏正期望+Level 2熔断联动） |
| **3. 全市场 5,225 股雷达 & 组合凯利** | `/research/discovery`, `/api/research/full-market`, `/api/research/portfolio`, `/api/research/oos-tracker` | 扫描沪深全部 5,225 只 A 股实时宽度 + 巨潮法定公告催化/排雷 + 四大体系 60 日 Pearson 相关性与动态半凯利资金分配 + 核心池 vs 池外雷达 A/B 样本外 T+1/T+2/T+5 追踪闭环 |
| **4. 全链路 P0-1 ~ P1 风控加固（`0ce8a90`）** | `src/lib/research/risk-guard.ts`, `src/app/api/cron/risk-recheck/route.ts`, `tests/research-risk-regression.test.ts` | ① 30日定向双源法定公告排雷（巨潮限流 + 东财6股批量镜像，**严格 Fail-Closed**，命中 `不减持/承诺不减持/终止减持` 利好豁免不误杀）；② `08:45` 盘前 + `21:30` 晚间双节点复检 + `/api/research/recommendations` 读取时过18:00自动增量复检（已实测拦截 `300122.SZ` 智飞生物存货减值警示函并翻红归零）；③ 深度亏损底线（`peTtm < 0` 或 `deductRoe < 0 && netMargin < 0` 禁入体系一正式池，不因季节性 `pcfTtm < 0` 误杀盈利成长股）；④ `capTag` 全覆盖互斥五分区；⑤ `stockCount >= 3` 板块宽度 + `情绪龙头` 缩量封板豁免；⑥ `buildDynamicPlanPrices` 锚定 52 周压力位激活 `netPayoffRatio < 1.5` 否决门；⑦ 卡片透明展示 `riskCheckedAt` / 风控源状态 / 财报报告期 |
| **5. 独立模块：3/7/10日新高异构选股与 T+1 净期望审计（`cece3ae`）** | `/research/new-high`, `/api/research/new-high`, `src/lib/research/new-high-engine.ts`, `data/research/a-share-industry-map.json`, `tests/new-high-engine.test.ts` | 完整实现方案二（隔夜强势×波动压缩×特质新高）与方案三（二阶新高：首破唤醒→1~3日缩量洗盘→3日新高穿透10日高点），接入 5,225 股官方 128 细分行业 + IPO 上市日期映射表、前复权 105 日 K 线面板、P0-1 Fail-Closed 实时排雷、四口径（`T+1开盘→T+2收盘` vs `T0收盘→T+1收盘` × 不截断 vs `-6%` 截断）精确双侧 Student-t（`t > 2.85`）检验与逐层条件漏斗诊断 |
| **6. Supabase 云端持久化与防篡改闭环** | `src/lib/supabase/server.ts`, `src/lib/supabase/schema.sql`, `src/lib/research/oos-tracker.ts` | 6 张核心云端表全量上线（启用 RLS，0 安全告警），支持本地 JSON 优雅降级 |

---

## 二、云端基础设施与定时任务配置（生产实况）

### 1. Vercel 生产环境
- **生产域名**：`https://a-share-screener-chi.vercel.app`
- **Project ID**：`prj_X4UZt4LSTL43cSYhwrDHrNeSFcGr`（Team：`team_iuByk7q0vmlMppT0vF8dk1xw`，Region：`hkg1`）
- **自动化 Cron（[vercel.json](file:///C:/Users/Administrator/.gemini/antigravity/scratch/a-share-screener/vercel.json)）**：
  - 交易日北京时间 `08:45`（`45 0 * * 1-5` UTC）→ `/api/cron/risk-recheck?slot=08:45`（盘前公告黑天鹅复检）
  - 交易日北京时间 `18:00`（`0 10 * * 1-5` UTC）→ `/api/cron/daily-scan?slot=18:00`（盘后首扫 + 全市场宽度 + OOS 回填）
  - 交易日北京时间 `21:00`（`0 13 * * 1-5` UTC）→ `/api/cron/daily-scan?slot=21:00`（晚间复核）
  - 交易日北京时间 `21:30`（`30 13 * * 1-5` UTC）→ `/api/cron/risk-recheck?slot=21:30`（晚间公告高峰后复检）
  - 每周六北京时间 `10:00`（`0 2 * * 6` UTC）→ `/api/cron/weekly-review`（周度复盘）

### 2. Supabase 生产数据库
- **Project Ref**：`dwfpigaqphvgotzjweqx`
- **线上已验证 6 张核心表**（全部启用 RLS，0 安全告警）：
  1. `daily_scan_snapshots`（每日 `18:00 / 21:00 / manual` 四大体系完整归档 JSON）
  2. `period_reviews`（周六周报 & 自然月复盘报告）
  3. `market_discovery_snapshots`（全市场 5,225 股宽度与巨潮法定公告雷达快照）
  4. `market_breadth_daily`（每日 1 行全市场宽度 + Level 0/1/2 熔断日志）
  5. `daily_signal_snapshots`（股票级 T0 冻结信号：`core_pool` vs `radar_external`，含防篡改触发器 `trg_daily_signal_snapshots_lock_after_oos`）
  6. `daily_oos_outcomes`（严格 A 股 T+1 可成交性 + T+2 最早合法卖出 + T+5 净收益回填表）

---

## 三、开发与运维必备命令（Windows PowerShell 5.1 规范）

> **重要环境约束**：
> - 本机为 Windows PowerShell 5.1，**禁止使用 `&&`/`||`**（改用 `;` 并检查 `$LASTEXITCODE`）；
> - npm/npx 请统一用 **`npm.cmd` / `npx.cmd`**；
> - 若新 shell 找不到 `git`/`node`，先执行：`$env:Path = "C:\Program Files\Git\cmd;C:\Program Files\nodejs;$env:APPDATA\npm;" + $env:Path;`
> - 本机访问 GitHub / Vercel HTTPS 需走本地代理 `http://127.0.0.1:7890`，`curl.exe` 访问 HTTPS 需加 `--ssl-no-revoke`；
> - **绝对禁止提交**：`.env.local`（含同花顺 API Key 与 Supabase 密钥）以及本地运行产生的临时缓存文件（`data/research/daily-scans/`、`data/research/market-discovery/`、`data/research/oos-snapshots/`）。

```powershell
# 1. 进入项目并运行全量自动化校验（10/10 单测 + 类型检查 + ESLint + 生产构建）
Set-Location "C:\Users\Administrator\.gemini\antigravity\scratch\a-share-screener"
npm.cmd run test:risk; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
npm.cmd run test:new-high; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
npm.cmd run typecheck; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
npm.cmd run lint; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
npm.cmd run build

# 2. 更新全市场 5,225 股官方 128 行业与 IPO 上市日期静态映射（建议每季度运行一次）
node scripts/pipeline/refresh_ashare_industry.mjs

# 3. 推送 GitHub 自动触发 Vercel 生产部署（走本地代理）
git -c http.proxy=http://127.0.0.1:7890 -c https.proxy=http://127.0.0.1:7890 push origin main

# 4. 本地验证线上接口（Windows curl.exe）
curl.exe -sS --ssl-no-revoke -x http://127.0.0.1:7890 "https://a-share-screener-chi.vercel.app/api/research/new-high"
```

---

## 四、关键技术细节与已知边界（供新对话避坑）

1. **巨潮（CNINFO）WAF 限流防护**：单进程并发过多 POST 会被巨潮返回 `403`。`src/lib/research/risk-guard.ts` 已落地双源切换（巨潮低并发 + 东财官方法定公告接口 6 股批量 GET 镜像），双源皆失败时严格 **Fail-Closed** 拦截（`status: "source_unavailable"`）。
2. **腾讯前复权日线接口**：`proxy.finance.qq.com/ifzqgtimg/appstock/app/newfqkline/get?param=${txCode},day,,,105,qfq` **必须带第 6 个参数 `qfq`**（省略会报 `bad params`），且需同时兼容 `qfqday ?? day`（无除权股返回 `day`）。
3. **Node 26 原生跑 TypeScript 单测**：通过 `tests/alias-loader.mjs`（`module.registerHooks`）解析 `@/*` 路径别名；执行方式见 `package.json` 中的 `test:risk` 与 `test:new-high`。
4. **React 19 ESLint 规则**：`react-hooks/set-state-in-effect` 禁止在 `useEffect` 同步体内直接调用 `setState`，务必放在异步 `.then/.catch/.finally` 或用户点击事件中。
5. **新高模块实证发现（重要）**：
   - 在 `2026-12-25`（全市场中位数 `-3.19%`，69 家跌停，Level 2 熔断）实跑 `277 股 × 115 日 = 29,084` 条真实观测发现：原版方案二模板中 `atr_3 / atr_10 < 0.75` **未做 `.shift(1)`**，导致突破日阳线拉高当日 TR 反而误杀 `98.0%` 候选（1,326 → 26 → 共振 0 笔）；改用突破前 `shift(1)` 后单股命中增至 `12` 笔（行业≥3共振 `7` 笔）。
   - 当前在线 Serverless 115 日样本下，方案二/方案三均未满 `N >= 30` 且未过 `t > 2.85` 检验，严禁将其宣称为已验证正期望策略。

---

## 五、核心目录地图

```text
a-share-screener/
├── HANDOFF.md                                  # 本交接文档
├── vercel.json                                 # hkg1 区域 + 5 项云端定时 Cron
├── package.json                                # test:risk / test:new-high / typecheck / lint / build
├── data/research/
│   ├── a-share-codes.json                      # 全市场 5,225 沪深 A 股基础代码表
│   ├── a-share-industry-map.json               # 全市场 5,225 股官方 128 细分行业 + IPO 上市日期（已提交）
│   └── chinext-20cm-latest.json                # 创业板 20CM 240 日回测基线
├── scripts/pipeline/
│   ├── refresh_ashare_industry.mjs             # 刷新 5,225 股官方行业与 IPO 日期脚本
│   └── chinext_20cm_engine.py                  # Python 创业板未复权回测管道
├── tests/
│   ├── alias-loader.mjs                        # Node 26 TS @/* 路径加载器
│   ├── research-risk-regression.test.ts        # 6/6 P0-1~P1 风控回归测试（含智飞生物必败反例）
│   └── new-high-engine.test.ts                 # 4/4 3/7/10日新高与 T+1 Student-t 审计测试
└── src/
    ├── app/
    │   ├── research/                           # /research, /short-term, /value, /ai-industry, /chinext-20cm, /discovery, /new-high
    │   ├── archive/ / compare/ / watchlist/
    │   └── api/
    │       ├── cron/                           # daily-scan, risk-recheck, weekly-review
    │       └── research/                       # recommendations, review, full-market, portfolio, oos-tracker, new-high, chinext-20cm, archive
    ├── components/research/                    # ResearchHubView, RecommendationPanel, FullMarketPortfolioView, NewHighSystemView 等
    └── lib/
        ├── data/                               # ths-adapter, ths-config, screener, types
        ├── supabase/                           # server.ts, schema.sql
        └── research/                           # recommendation-engine, risk-guard, full-market-scanner, new-high-engine, oos-tracker, portfolio-engine, daily-scan-store, review-engine
```

---

## 六、后续可选迭代方向

1. **新高模块参数化与升级**：将方案二正式切换/开放开关支持突破前 `atr_3.shift(1) / atr_10.shift(1) < 0.75` 与可调阈值面板，或接入 3–5 年全市场离线日线库完成 `N >= 30` 样本外定型回测。
2. **新高模块接入 Supabase OOS 样本外闭环**：将每日 `/research/new-high` 扫描信号同步冻结进 `daily_signal_snapshots` 并由现有 `oos-tracker.ts` 自动回填 T+1/T+2/T+5 实盘收益。
3. **20 日实盘样本满后凯利自动校准验证**：待 `daily_oos_outcomes` 累计满 20 个交易日后，观察 `/research/discovery` 组合凯利权重自动切换为「实盘驱动校准」。

---

## 七、新对话框直接复制的开场提示词

```text
请先阅读最新交接文档：
C:\Users\Administrator\.gemini\antigravity\scratch\a-share-screener\HANDOFF.md

项目路径：C:\Users\Administrator\.gemini\antigravity\scratch\a-share-screener
线上地址：https://a-share-screener-chi.vercel.app
注意：Windows PowerShell 5.1 下请用 npm.cmd / npx.cmd，禁止使用 &&；git push 走本地代理 http://127.0.0.1:7890；本地 .env.local 与临时缓存文件严禁提交到 Git。

目前平台已上线至 V2.2（四大投研 V1.1、全市场 5,225 股雷达与凯利组合、Supabase 6 表样本外闭环、P0-1~P1 Fail-Closed 双源公告风控、独立模块 /research/new-high 3/7/10日新高与 T+1 净期望审计均已通过 10/10 自动化测试并在 Vercel 生产环境运行）。

我接下来想继续做的是：
【在这里填写你的下一个需求】
```
