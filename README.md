# 晴盘 · A股选股看板

纯云端部署、手机竖屏优先（Mobile-First）的 A股选股筛选与左右滑动对比网页应用。

## 核心特性

- **清爽亮色高对比主题**：户外强光下数字清晰可读，严格遵循 A股红涨绿跌与 `tabular-nums` 等宽对齐。
- **双模式左右滑动对比**：
  - 选股看板（`/`）：首列冻结「名称 / 代码 / 板块」，右侧横滑对比 **最新价、涨跌幅、振幅、52周高低点区间条、成交额、总市值、PE(TTM)、PB、换手率、股息率、ROE、近5日走势**，支持切换卡片列表视图。
  - 滑动对比页（`/compare`）：支持 2～5 只股票同屏 **横滑矩阵**（自动高亮相对优势值）或 **卡片滑屏** 翻页 PK。
- **一键过滤**：默认支持一键开关 **剔除 ST / \*ST、剔除北交所、剔除停牌**，筛选条件实时同步 URL 便于分享。
- **双轨数据源 + 自动降级**：
  - 首版默认 **A 方案（52 只内置演示快照）**，零外部依赖、秒开可用。
  - 预留 **同花顺 API 服务端适配层**（`src/lib/data/ths-adapter.ts`），仅走 Next.js 后端 Route Handler（`/api/stocks`、`/api/stocks/test`），当未配置、超时或限流（HTTP 429）时自动降级回演示快照。
- **预留 Supabase 云同步**：`src/lib/supabase/` 已预留客户端/服务端入口与 Postgres RLS 建表脚本 `schema.sql`，未配置时自动使用本机 `localStorage`。

## 本地运行（需 Node.js >= 22）

```bash
npm install
cp .env.example .env.local   # 可选，首版不填也可直接运行演示快照
npm run dev
```

验证构建与类型检查：

```bash
npm run typecheck
npm run lint
npm run build
```

## 部署到 Vercel

1. 将项目推送到 GitHub 仓库（`.gitignore` 已自动排除 `.env*`、`.next/`、`.vercel/`）。
2. 在 Vercel Dashboard 导入该 GitHub 仓库，保持默认 Next.js 配置即可自动部署并生成公网 HTTPS 链接。
3. （可选）如需接入同花顺 API，在 **Vercel → Settings → Environment Variables** 添加 `.env.example` 中列出的 `THS_*` 变量（密钥类型请选择 **Secret**），再触发 Redeploy。

## 同花顺金融数据服务（fuyao.aicubes.cn）对接说明

已按官方仓库 [Hithink-Tech-Org/Financial-API](https://github.com/Hithink-Tech-Org/Financial-API) 契约完成服务端适配（[ths-adapter.ts](src/lib/data/ths-adapter.ts)）：

- Base URL：`https://fuyao.aicubes.cn`（鉴权头：`X-api-key: <HITHINK_FINANCE_API_KEY>`）。
- 推荐在 **Vercel → Settings → Environment Variables** 配置：
  - `THS_DATA_MODE=auto`（Config）
  - `THS_AUTH_MODE=fuyao`（Config）
  - `HITHINK_FINANCE_API_KEY=<你的 Key>`（**Secret**，兼容别名 `THS_API_TOKEN`）
  - `THS_FETCH_52W_HISTORY=true`（可选 Config，开启后按 10 只/批调用 `historical-batch` 补全真实 52 周高低点与近 5 日走势，默认 `false` 节省日额度）
- **实时接口字段覆盖口径**（严格遵循官方 `null` 不得自动补零约定）：
  - 直接返回/精确计算：最新价、涨跌额、涨跌幅、振幅（`(high-low)/prev*100`）、成交额、股票名称（含 ST 识别）、`PE(TTM)`、`PB(MRQ)`、`PS(TTM)`、`PCF(TTM)`。
  - 可选开启补全：52 周最高/最低、近 5 日前复权走势（`THS_FETCH_52W_HISTORY=true`）。
  - 官方公开批量快照暂未返回：总市值、换手率、股息率、ROE（界面显示 `--`）。
- 页面右上角 **接口设置** 面板支持查看环境变量就绪状态及临时会话联调（默认开启 HTTPS + 防 SSRF + 域名白名单校验，密钥仅通过 POST 请求体发送，绝不写入 URL 参数或回显给前端）。
