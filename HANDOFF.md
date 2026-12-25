# 晴盘 · A股多体系投研与交易验证平台 V1.0 — 项目交接与续接文档

> 更新时间：2026-12-25 23:10（北京时间）  
> 本机项目路径：`C:\Users\Administrator\.gemini\antigravity\scratch\a-share-screener`  
> GitHub 仓库：`https://github.com/styletian-alt/a-share-screener`  
> 适用场景：在新对话框中上传或引用本文件，即可无缝接续开发、云端持久化与 Vercel 部署。

---

## 一、项目定位与当前核心能力

已完成从单表选股看板向 **「四大独立投研体系 + 统一研究与交易验证规范 + 定时扫描与周期复盘」** 平台的全面升级，且全站完成**界面简洁化与大字号清晰排版改造**（红涨绿跌、`tabular-nums` 等宽数字、桌面与手机竖屏 5 Tab 导航）：

1. **行情看板（`/`）、滑动对比（`/compare`）、自选策略（`/watchlist`）**：
   - 接入 **同花顺官方免费 API（`fuyao.aicubes.cn`）优先 + 免 Key 公开实时行情交叉补全** 双引擎；
   - 展示实时价、涨跌幅、振幅、成交额、总市值、换手率、PE(TTM)、PB、PS、PCF、同花顺官方 52 周高低点与近 5 日前复权走势（6h 缓存）；
   - 点击个股详情抽屉可按需懒加载同花顺官方单股财务指标（**ROE、扣非 ROE、销售毛利率、销售净利率**，支持 `{yyyy}-{1|2|3|4}` 报告期自动倒序匹配与 12h 缓存）。
2. **四大选股体系实时推荐总控台（`/research`）及四个独立子工作台**：
   - **体系一｜最强交易机会（`/research/short-term`）**：1–5 日短线，资金活跃、量价承接与 10 模式（A–J）；
   - **体系二｜未定价价值重估（`/research/value`）**：3–12 月 / 2–5 年，优先中小市值（≤180亿）与 52 周中低位、E0–E5 证据链与 Bear/Base/Bull 三情景估值；
   - **体系三｜AI+新产业认知差（`/research/ai-industry`）**：3–36 月，第一性原理瓶颈定位，仅推 A/B/C 级真实映射（严禁 F 级纯概念），**确定性 / 高赔率 / 交易价值三套独立 100 分榜严禁混分**；
   - **体系四｜创业板 20CM 正期望（`/research/chinext-20cm`）**：1–5 日创业板专属，联动 Python 240 日真实未复权样本外回测（OOS / 全窗口切换、6×7 差异权重、CLV 与保留率、09:25–10:00 盘中确认与净 EV）。
   - **每张推荐卡片核心 7 要素直出**：最新收盘价、预期买入价格区间（含最高不追上限）、预期止盈价（含空间与盈亏比）、预期止损价、所属板块与细分行业、推荐理由（引用真实量价/估值）、目前炒作逻辑、预期风险提示，并支持 **「查同花顺ROE」** 与 **「一键冻结入档案」**；高级手工打分/测算器收进下方折叠区。
3. **日期选择、每日两次定时扫描与周/月复盘**：
   - **日期选择与场次切换**：支持选择历史已归档日期及当日 `18:00 首扫` / `21:00 复核` 场次（已归档 `2026-12-25` 含 24 条四大体系推荐）；
   - **定时任务三件套**：
     - 交易日（周一至周五）北京时间 **18:00**（`0 10 * * 1-5` UTC）与 **21:00**（`0 13 * * 1-5` UTC）→ `GET /api/cron/daily-scan`
     - 每周六北京时间 **10:00**（`0 2 * * 6` UTC）→ `GET /api/cron/weekly-review`
     - 已同步写入 `vercel.json`、`.github/workflows/scheduled-research.yml` 与本机 `scripts/schedule/install-windows-tasks.ps1`。
   - **周六复盘 & 自然月一键「月复盘」**：点击按钮调用 `POST /api/research/review`，汇总区间内所有扫描日推荐，拉取最新实盘收盘价严格按 **T+1 纪律** 核算胜率、触达止盈/止损次数与扣除 `0.25%` 成本后均净收益，自动给出 **复盘结论**、**下阶段操作与策略建议**、四大体系分项统计与逐条标的追踪明细（未到次日 T+1 严禁虚构收益，显式标注「待 T+1 验证」）。
4. **三池管理与不可篡改预测档案（`/archive`）**：
   - 遵循《统一研究与交易验证规范》13 条底线：`[K]/[I]/[C]/[G]` 证据分级、正式/条件观察/潜伏三池、防篡改快照指纹、只追加 T+1 实盘验证、5/20/60/120 日分口径绩效（区分信号成功率、模拟成交率、交易胜率与扣费净 EV）、JSON 导出备份。

---

## 二、本机环境与已验证状态

| 项目 | 状态 / 版本 | 备注 |
| :--- | :--- | :--- |
| **Node.js / npm** | `v26.15.1` / `11.21.3` | Windows PowerShell 请统一使用 `npm.cmd` / `npx.cmd` |
| **Git** | `2.56.1.2` | 仓库位于 `C:\Users\Administrator\.gemini\antigravity\scratch\a-share-screener` |
| **Python 管道** | `Python 3.12.10` + `scripts/pipeline/.venv` | 已装 `akshare`、`pandas`、`numpy`、`requests`、`python-dotenv`（`.venv` 已被 `.gitignore` 忽略） |
| **本地 `.env.local`** | **已配置且未入库** | 已填好用户真实 `HITHINK_FINANCE_API_KEY`（`THS_DATA_MODE=auto`、`THS_FETCH_52W_HISTORY=true`）；**切勿提交到 Git** |
| **静态检查与构建** | **全部 0 报错 0 警告** | `npm.cmd run typecheck`、`npm.cmd run lint`、`npm.cmd run build` 全部通过（19 个路由与 API） |
| **浏览器实机复检** | **已全链路实测通过** | 已实测 `/`（绿色「同花顺实时」+ 52周/5日走势 + 福耀玻璃 `2026三季报` ROE 15.7% / 毛利率 38.6%）、`/research`（四大体系各 6 只实时推荐 + 5 只跨体系共振 + 单卡查 ROE）、`/research/value`、`/research/ai-industry`、`/research/chinext-20cm`（真实 240 日 OOS 回测）、`/archive` 以及「周六复盘」与「2026-12 自然月复盘」弹窗，全程 0 控制台报错 |

本地启动命令（Windows PowerShell）：
```powershell
Set-Location "C:\Users\Administrator\.gemini\antigravity\scratch\a-share-screener"
npm.cmd run start -- -p 3000   # 或开发模式：npm.cmd run dev
```

---

## 三、核心目录与关键文件地图

```text
a-share-screener/
├── .env.local                          # 本地真实密钥（已被 .gitignore 忽略）
├── .env.example                        # 环境变量模板
├── vercel.json                         # 香港节点 hkg1 + 3 项定时 Cron（18:00/21:00/周六）
├── .github/workflows/scheduled-research.yml  # GitHub Actions 备用定时触发
├── HANDOFF.md                          # 本交接文档
├── data/research/
│   ├── chinext-20cm-latest.json        # 创业板 20CM 真实 240 日样本外回测与扫描结果
│   ├── daily-scans/2026-12-25.json     # 每日 18:00/21:00 扫描归档快照
│   └── reviews/                        # 周六复盘与自然月复盘归档 JSON
├── scripts/
│   ├── pipeline/chinext_20cm_engine.py # Python 创业板未复权日K扫描与样本外净EV回测引擎
│   └── schedule/install-windows-tasks.ps1 # Windows 本地计划任务一键注册脚本
└── src/
    ├── app/
    │   ├── page.tsx / compare / watchlist
    │   ├── research/                   # /research + short-term / value / ai-industry / chinext-20cm
    │   ├── archive/page.tsx            # 三池与不可篡改预测档案页
    │   └── api/
    │       ├── stocks/route.ts & test/route.ts & [code]/financials/route.ts
    │       ├── research/recommendations/route.ts   # 四大体系按日/实时推荐（自动落盘）
    │       ├── research/review/route.ts            # 周六复盘 & 自然月复盘计算接口
    │       ├── research/chinext-20cm/route.ts      # 读取 Python 240 日 OOS 回测结果
    │       ├── research/archive/route.ts           # 预测档案指纹与云同步状态
    │       └── cron/daily-scan/route.ts & weekly-review/route.ts
    ├── components/
    │   ├── AppShell.tsx / StockTable.tsx / StockDetailSheet.tsx / DataSettingsSheet.tsx
    │   └── research/
    │       ├── ResearchCommon.tsx / ResearchHubView.tsx / RecommendationPanel.tsx
    │       ├── ReviewReportPanel.tsx / ArchiveView.tsx
    │       └── ShortTermSystemView.tsx / ValueRevalSystemView.tsx / AiIndustrySystemView.tsx / ChiNext20cmSystemView.tsx
    └── lib/
        ├── data/ths-adapter.ts         # 同花顺官方优先 + 免Key公开行情交叉补全双引擎
        ├── research/
        │   ├── types.ts / catalog.ts / scorers.ts / archive-store.ts
        │   ├── universe.ts             # 72 只跨行业真实 A 股研究池
        │   ├── recommendation-engine.ts# 四大体系统一实时推荐与价位测算引擎
        │   ├── daily-scan-store.ts     # 每日 18:00/21:00 快照归档读写
        │   └── review-engine.ts        # 周六与自然月 T+1 实盘复盘与建议生成引擎
        └── supabase/schema.sql         # 完整 Postgres 表结构 + RLS + 防篡改触发器
```

---

## 四、下阶段待继续的核心任务

1. **云端持久化改造（Vercel 部署前最重要一步）**：
   - **关键提醒**：Vercel Serverless 的本地磁盘（`data/research/daily-scans/` 与 `reviews/`）在函数重启后会清空，无法跨天保留每日 18:00 / 21:00 定时扫描结果供周六/月复盘使用。
   - **方案**：开通免费 **Supabase**，执行 [schema.sql](file:///C:/Users/Administrator/.gemini/antigravity/scratch/a-share-screener/src/lib/supabase/schema.sql)（并补加一张 `daily_scan_snapshots` 和 `period_reviews` 表），让 `daily-scan-store.ts` 与 `review-engine.ts` 在配置了 Supabase 时自动读写云端 Postgres、本地未配置时仍优雅回退本机 JSON 文件。
2. **推送 GitHub 并部署到 Vercel**：
   - 将最新本地提交推送到 `https://github.com/styletian-alt/a-share-screener`；
   - 在 Vercel 环境变量配置 `THS_DATA_MODE=auto`、`HITHINK_FINANCE_API_KEY`、`THS_FETCH_52W_HISTORY=true`、`CRON_SECRET` 及 Supabase 凭证，使每天 18:00 / 21:00 定时扫描与周六自动复盘真正在云端无人值守运行。
3. **（可选深化）扩大全市场扫描与本地定时**：
   - 若也在本机跑，可执行 `scripts/schedule/install-windows-tasks.ps1` 注册 Windows 本地定时任务；
   - 可运行 `scripts/pipeline/chinext_20cm_engine.py --mode run --limit 200`（已修复 AKShare 新浪接口名 `stock_zh_a_spot_sina`）扩大创业板样本外回测覆盖面。

---

## 五、新对话框直接复制的开场白

```text
请先阅读交接文档：
C:\Users\Administrator\.gemini\antigravity\scratch\a-share-screener\HANDOFF.md

项目路径在：C:\Users\Administrator\.gemini\antigravity\scratch\a-share-screener
注意：Windows PowerShell 下请用 npm.cmd / npx.cmd 执行 npm 命令；本地 .env.local 已填好同花顺免费 API Key，切勿提交到 Git。

目前「晴盘 V1.0」四大投研体系实时推荐、同花顺官方 API（含 52 周走势与单股 ROE 懒加载）、日期选择（18:00/21:00 场次）、周六复盘与自然月一键复盘均已跑通并通过构建与浏览器验证。

请帮我继续完成下一步：
1. 将每日扫描快照（daily-scans）与周期复盘报告（reviews）接入 Supabase 云端持久化（兼容本地 JSON 降级），确保部署到 Vercel 后 18:00/21:00 定时扫描与周六/月复盘数据不丢失；
2. 协助我将全部代码推送到 GitHub 并部署到 Vercel 生产环境。
```
