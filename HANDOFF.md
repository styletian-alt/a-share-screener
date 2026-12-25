# 晴盘 · A股选股看板 — 项目交接与续接文档

> 生成时间：2026-12-25  
> 项目路径：`C:\Users\49559\.gemini\antigravity\scratch\a-share-screener`  
> 适用场景：在新对话框中上传或引用本文件，即可无缝接续开发与部署。

---

## 一、核心需求与技术约束

- **应用定位**：纯云端运行、手机竖屏优先（Mobile-First）的 **A股选股看板**，支持左右滑动对比与多维度筛选。
- **视觉主题**：清爽亮色高对比模式（适合手机户外/强光阅读），严格遵循国内 **红涨绿跌** 配色与 `tabular-nums` 等宽数字对齐。
- **部署目标**：推送 GitHub 后直接导入 Vercel 自动部署，生成公网 HTTPS 链接，不依赖本地电脑开机。
- **数据与安全约束**：
  - 首版无本地数据库，默认采用 **A 方案（内置 52 只演示快照）** 保证秒开稳定；自选股与策略暂存浏览器 `localStorage`。
  - 预留 **Supabase** 云端同步接入位与带 RLS 的建表脚本。
  - 已生成 `.gitignore` 防止 `.env*` 等密钥泄露；所有外部 API 密钥仅走 Vercel 环境变量与 Next.js 后端 Route Handler，严禁暴露到前端或 URL 参数。

---

## 二、本机环境与已验证状态

| 项目 | 状态 / 版本 | 备注 |
| :--- | :--- | :--- |
| **Node.js** | `v26.15.1`（已安装） | 满足 Vercel / Next.js 16 要求 |
| **npm** | `11.21.3`（已安装） | Windows PowerShell 默认禁止 `.ps1` 脚本，命令行请使用 `npm.cmd` / `npx.cmd` |
| **Git** | `2.56.1.2`（已安装） | 尚未在项目目录执行 `git init` |
| **依赖安装** | 已完成（366 个包） | `package.json`：Next.js `16.5.3`、React `19.3.1`、TypeScript `5.9.3`、Tailwind CSS `4.3.5`、`lucide-react 1.95.0` |
| **静态检查** | **全部 0 报错 0 警告** | `npx.cmd tsc --noEmit`、`npx.cmd eslint .` 均通过 |
| **生产构建** | **通过** | `npm.cmd run build`（Turbopack）通过 |
| **手机竖屏实机预览** | **已验证（390×844）** | 已在内置浏览器巡检 `/`、`/compare`、`/watchlist`、详情抽屉、筛选抽屉、接口设置抽屉，无控制台报错；并修复了 `/compare` 矩阵首列被 `snap-start` 遮挡的样式问题 |

本地启动预览命令（Windows PowerShell）：

```powershell
Set-Location "C:\Users\49559\.gemini\antigravity\scratch\a-share-screener"
npm.cmd run start -- -p 3000   # 或开发模式：npm.cmd run dev
```

---

## 三、已完成的功能与目录结构

```text
a-share-screener/
├── .gitignore                        # 忽略 .env*、.next/、.vercel/、node_modules、本地 DB 等
├── .env.example                      # 完整环境变量模板（同花顺 + Supabase）
├── package.json / tsconfig.json / next.config.ts / postcss.config.mjs / eslint.config.mjs
├── vercel.json                       # 指定香港节点 hkg1 + 安全响应头
├── README.md                         # 项目说明与部署指引
└── src/
    ├── app/
    │   ├── layout.tsx                # 移动端 viewport / 安全区 / 服务端首屏取数
    │   ├── globals.css               # Tailwind v4 + 红涨绿跌主题变量 + 安全区样式
    │   ├── manifest.ts / icon.svg    # PWA 添加到主屏幕配置与矢量图标
    │   ├── page.tsx                  # 选股看板主页（Suspense 包裹 URL 参数同步）
    │   ├── compare/page.tsx          # 左右滑动 PK 对比页（2～5 只标的）
    │   ├── watchlist/page.tsx        # 我的自选与保存策略页
    │   └── api/
    │       ├── stocks/route.ts       # GET /api/stocks（Node.js Runtime，动态缓存，带降级）
    │       ├── stocks/test/route.ts  # POST /api/stocks/test（临时联调测试，防 SSRF，不回显密钥）
    │       └── config/status/route.ts# GET /api/config/status（只读脱敏环境变量状态）
    ├── components/
    │   ├── AppShell.tsx              # 吸顶顶栏 + 手机底部 3 Tab 导航 + Toast + 全局抽屉
    │   ├── AppStateProvider.tsx      # 全局状态（基于 useSyncExternalStore，无 SSR 水合冲突）
    │   ├── ScreenerDashboard.tsx     # 看板主页（搜索、预设策略、一键剔除 ST/北交所/停牌、URL 同步、悬浮对比篮）
    │   ├── StockTable.tsx            # 首列锁定 + 右侧横滑指标表（含振幅、52周区间条、5日走势）
    │   ├── StockCardList.tsx         # 手机端卡片列表视图
    │   ├── CompareView.tsx           # 横滑矩阵（自动高亮最优值）+ 卡片滑屏翻页 PK
    │   ├── WatchlistView.tsx         # 自选列表 + 常用策略一键跳回看板
    │   ├── StockDetailSheet.tsx      # 个股详情底部抽屉（52周滑尺、振幅、估值/财务九宫格）
    │   ├── FilterSheet.tsx           # 高级筛选底部抽屉（板块、行业、全部指标区间、保存策略）
    │   ├── DataSettingsSheet.tsx     # 数据源与同花顺接口设置抽屉（支持 fuyao 与临时会话测试）
    │   ├── RangeBar52w.tsx           # 52周高低点可视滑尺（支持空值占位）
    │   └── Sparkline.tsx             # 轻量纯 SVG 近 5 日趋势图（支持空值占位）
    └── lib/
        ├── utils.ts
        ├── persistent-store.ts       # useSyncExternalStore 封装 localStorage / sessionStorage
        ├── data/
        │   ├── types.ts              # 统一类型定义（可空指标严格支持 null）
        │   ├── mock-stocks.ts        # 52 只演示快照（沪深主板/创业板/科创板 + 4北交所 + 3ST + 1停牌）
        │   ├── screener.ts           # 筛选、排序、预设策略、A股格式化工具
        │   ├── url-params.ts         # 筛选条件与 URL 查询参数双向同步
        │   ├── ths-config.ts         # 服务端环境变量解析 + HTTPS/防 SSRF/白名单校验
        │   └── ths-adapter.ts        # 同花顺官方 REST API 服务端适配层（含超时/限流自动降级）
        └── supabase/
            ├── client.ts             # 浏览器端预留入口（无环境变量时静默降级）
            ├── server.ts             # 服务端环境变量状态检测
            └── schema.sql            # watchlists / saved_screeners 建表与 RLS 策略
```

---

## 四、同花顺官方 API 对接契约（已完成主看板适配）

已对照官方仓库 `https://github.com/Hithink-Tech-Org/Financial-API` 完成服务端适配：

- **Base URL**：`https://fuyao.aicubes.cn`
- **认证请求头**：`X-api-key: <HITHINK_FINANCE_API_KEY>`（API Key 管理页：`https://fuyao.aicubes.cn/admin/`）
- **主看板批量拉取**（`authMode = "fuyao"`，默认 48 只真实 A 股核心池，单次仅消耗 2 次请求）：
  1. `GET /api/a-share/prices/snapshot?thscodes=...` → 最新价、涨跌额、涨跌幅、成交额（元→亿）、**振幅**（`(high - low) / prev * 100`）、停牌判定。
  2. `GET /api/a-share/valuations/snapshot?thscodes=...`（单次上限 100 只，已自动分片）→ 中文简称 `name`（含精确 ST 识别）、`PE(TTM)`、`PB(MRQ)`、`PS(TTM)`、`PCF(TTM)`。
- **可选 52 周日 K 补全**：设 `THS_FETCH_52W_HISTORY=true` 时，按 10 只/批调 `GET /api/a-share/prices/historical-batch` 计算真实 52 周高低点与近 5 日前复权走势（进程内缓存 6 小时以保护日额度）。
- **字段口径**：严格遵守官方「`null` 不得自动补零」约定；公开批量快照未返回的总市值、换手率、股息率、ROE 在实时模式下保持 `null` 并显示 `--`。
- **错误与降级**：精确识别 `HTTP 429 / code=4001`（区分 `rate_limited` 与 `daily_limited`）、`2001/2003/2004`、`3001/3002`、`5002/5003`，未配置、超时或限流时自动降级回演示快照。

### Vercel 环境变量清单（详见 `.env.example`）

| 变量名 | 类型 | 说明 |
| :--- | :--- | :--- |
| `THS_DATA_MODE` | Config | 首版默认 `mock`；有 Key 后改为 `auto` |
| `THS_AUTH_MODE` | Config | 默认 `fuyao` |
| `HITHINK_FINANCE_API_KEY` | **Secret** | 官方 API Key（兼容别名 `THS_API_TOKEN`） |
| `THS_API_BASE_URL` | Config | 默认 `https://fuyao.aicubes.cn` |
| `THS_FETCH_52W_HISTORY` | Config | 可选 `true` / `false`（默认 `false` 省额度） |
| `THS_API_STOCK_CODES` | Config | 可选，自定义 `thscode` 列表（逗号分隔） |

---

## 五、待继续的下一步任务

1. **个股详情抽屉按需懒加载 ROE（及核心盈利能力指标）**：
   - 新增服务端 Route Handler（如 `GET /api/stocks/[code]/financials`），仅在用户点开个股详情抽屉且处于实时模式时，按需调用官方单股财务指标接口 `GET /api/a-share/financials/indicators?thscode=<CODE>&report=<最新报告期>`（带进程内长缓存与失败静默兜底），提取 `index_weighted_avg_roe`（净资产收益率）、`index_deduct_weighted_avg_roe`、`sale_gross_margin` 等展示在 `StockDetailSheet`。
2. **推送到 GitHub 并部署到 Vercel**：
   - 在项目目录初始化 Git（确认 `.env.local` 未被跟踪），推送到用户的 GitHub 仓库。
   - 导入 Vercel 完成云端部署，验证公网 HTTPS 链接在手机浏览器正常打开（并测试「添加到主屏幕」）。
3. **（后续阶段）接入 Supabase**：
   - 如需多端同步自选股与筛选策略，在 Supabase 执行 `src/lib/supabase/schema.sql`，安装 `@supabase/supabase-js` 并在 Vercel 配置 `NEXT_PUBLIC_SUPABASE_URL` / `NEXT_PUBLIC_SUPABASE_ANON_KEY`。

---

## 六、新对话框直接复制的开场白

```text
请先阅读我附带的交接文档，并把工作目录定位到：
C:\Users\49559\.gemini\antigravity\scratch\a-share-screener

目前基础版 A 股选股看板已经安装好本机 Node.js v26 / Git，通过了 tsc、eslint 和 npm run build，并在手机竖屏（390×844）验证通过。
注意：Windows PowerShell 下请用 npm.cmd / npx.cmd 执行 npm 命令。

请帮我继续完成下一步：
1. 实现个股详情抽屉的 ROE 按需懒加载（对接同花顺官方 GET /api/a-share/financials/indicators，带缓存与降级兜底），并重新跑通 typecheck、lint 和 build；
2. 引导或协助我将项目推送到我的 GitHub 仓库，并部署到 Vercel 生成公网 HTTPS 链接。
```
