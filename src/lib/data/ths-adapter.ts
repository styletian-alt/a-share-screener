import { getBeijingClockParts } from "@/lib/time/beijing";
import { getAShareMarketSessionStatus } from "@/lib/research/full-market-guard";
import { MOCK_SNAPSHOT_ISO, MOCK_SNAPSHOT_LABEL, MOCK_STOCKS } from "./mock-stocks";
import { enrichStocksWithPublicFinancials } from "./public-financials";
import {
  FUYAO_DEFAULT_BASE_URL,
  FUYAO_HISTORICAL_BATCH_PATH,
  FUYAO_PRICES_SNAPSHOT_PATH,
  FUYAO_VALUATIONS_SNAPSHOT_PATH,
  isThsConfigReady,
  normalizeRelativePath,
  readThsServerConfig,
  sanitizeHeaderName,
  validateSafeExternalUrlWithDns,
  type ResolvedThsServerConfig,
} from "./ths-config";
import type {
  BoardType,
  DataMode,
  DataSourceMeta,
  StockItem,
  StockListResponse,
  ThsAuthMode,
} from "./types";

/**
 * 服务端同花顺金融数据服务适配层（仅在 Node.js Route Handler / Server 端调用，严禁被客户端引用）。
 *
 * 官方契约仓库：https://github.com/Hithink-Tech-Org/Financial-API
 * 1. authMode = "fuyao"（默认，推荐）：
 *    - Base URL : https://fuyao.aicubes.cn
 *    - 认证头   : X-api-key: <HITHINK_FINANCE_API_KEY 或 THS_API_TOKEN>
 *    - 主看板并发拉取：
 *        GET /api/a-share/prices/snapshot?thscodes=...
 *        GET /api/a-share/valuations/snapshot?thscodes=...  （单次最多 100 个，自动按 100 分片）
 *      合并后可直接获得：最新价、涨跌额、涨跌幅、振幅((H-L)/Prev*100)、成交额(元→亿)、
 *      股票名称(及精确 ST 识别)、PE(TTM)、PB(MRQ)、PS(TTM)、PCF(TTM)。
 *    - 可选 THS_FETCH_52W_HISTORY=true 时，按 10 个/批调 /api/a-share/prices/historical-batch
 *      计算真实 52 周高/低与近 5 日 Sparkline（进程内缓存 6 小时以保护日额度）。
 *    - 严格遵循官方“null 不得自动补零”约定：公开批量快照未提供的市值/换手率/股息率/ROE 保持 null。
 * 2. 同时保留 bearer / access_token / refresh_token / custom_header，兼容传统 iFinD 或自建网关。
 */

interface TokenCacheEntry {
  token: string;
  expiresAtMs: number;
  cacheKey: string;
}

interface HistoryStatsCacheEntry {
  high52w: number | null;
  low52w: number | null;
  sparkline5d: number[];
  expiresAtMs: number;
}

let cachedTokenEntry: TokenCacheEntry | null = null;
const historyStatsCache = new Map<string, HistoryStatsCacheEntry>();
const HISTORY_CACHE_TTL_MS = 6 * 60 * 60 * 1000;

interface StocksSnapshotCacheEntry {
  data: StockListResponse;
  expiresAtMs: number;
}

const stocksSnapshotCache = new Map<string, StocksSnapshotCacheEntry>();
const SNAPSHOT_CACHE_TRADING_TTL_MS = 45 * 1000; // 交易时段短周期缓存 45 秒
const SNAPSHOT_CACHE_CLOSED_TTL_MS = 15 * 60 * 1000; // 休市时段复用缓存 15 分钟
const THS_FAST_FAIL_COOLDOWN_MS = 3 * 60 * 1000; // 同花顺超时后 3 分钟内直接走公开行情，避免反复卡顿
let thsFastFailUntilMs = 0;

export function clearStocksSnapshotCacheForTest(): void {
  stocksSnapshotCache.clear();
  thsFastFailUntilMs = 0;
}

interface PublicQuoteSupplement {
  code: string;
  symbol: string;
  name: string;
  latestPrice: number;
  changeAmount: number | null;
  changePct: number | null;
  amplitude: number | null;
  turnoverAmount: number | null;
  turnoverRate: number | null;
  peTtm: number | null;
  pb: number | null;
  marketCap: number | null;
  floatMarketCap: number | null;
  dividendYield: number | null;
  asOfLabel: string | null;
  isSuspended: boolean;
}

function toQtSymbol(code: string): string {
  const [sym, exch] = code.toUpperCase().split(".");
  if (exch === "SH") return `sh${sym}`;
  if (exch === "BJ") return `bj${sym}`;
  return `sz${sym}`;
}

/**
 * 免 Key 公开实时 A 股行情源（腾讯行情网关 qt.gtimg.cn）：
 * - 单次请求即可批量拉取 48+ 只沪深京真实行情（最新价、涨跌幅、振幅、成交额、换手率、总市值、PE/PB）
 * - 用途 1：当同花顺官方免费 API 已配置时，用于交叉补齐 fuyao 公开批量快照缺失的总市值与换手率；
 * - 用途 2：当尚未填入同花顺 API Key 时，直接提供真实准确行情，避免展示过期演示数据。
 */
async function fetchPublicLiveQuotes(
  codes: string[],
  timeoutMs = 7000
): Promise<{
  map: Map<string, PublicQuoteSupplement>;
  latencyMs: number;
  latestTimeLabel: string | null;
}> {
  const startedAt = Date.now();
  const map = new Map<string, PublicQuoteSupplement>();
  let latestTimeLabel: string | null = null;
  const codeBySymbol = new Map<string, string>();
  for (const c of codes) {
    codeBySymbol.set(c.split(".")[0], c.toUpperCase());
  }

  const batches = chunkArray(codes, 50);
  await Promise.all(
    batches.map(async (batch) => {
      const q = batch.map(toQtSymbol).join(",");
      const res = await fetch(`https://qt.gtimg.cn/q=${q}`, {
        method: "GET",
        cache: "no-store",
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) return;
      const buf = await res.arrayBuffer();
      const text = new TextDecoder("gbk").decode(buf);
      for (const line of text.split(";")) {
        const eqIdx = line.indexOf("=");
        if (eqIdx < 0) continue;
        const body = line.slice(eqIdx + 1).trim().replace(/^"|"$/g, "");
        const parts = body.split("~");
        if (parts.length < 47) continue;

        const symbol = (parts[2] ?? "").trim();
        const code = codeBySymbol.get(symbol);
        const latestPrice = toFiniteNumber(parts[3]);
        if (!code || latestPrice === null || latestPrice <= 0) continue;

        const rawTime = (parts[30] ?? "").trim();
        if (rawTime.length >= 12) {
          const formatted = `${rawTime.slice(0, 4)}-${rawTime.slice(4, 6)}-${rawTime.slice(6, 8)} ${rawTime.slice(8, 10)}:${rawTime.slice(10, 12)}`;
          if (!latestTimeLabel || formatted > latestTimeLabel) {
            latestTimeLabel = formatted;
          }
        }

        const amountWan = toFiniteNumber(parts[37]);
        const turnoverAmount = amountWan !== null ? amountWan / 10000 : null;
        const volume = toFiniteNumber(parts[6]);
        const peRaw = toFiniteNumber(parts[39]);
        const pbRaw = toFiniteNumber(parts[46]);
        const floatCapRaw = toFiniteNumber(parts[44]);
        const capRaw = toFiniteNumber(parts[45]);
        // 腾讯实时快照 parts[64] 为 TTM 股息率（%），合理范围 0~40%
        const divRaw = parts.length > 64 ? toFiniteNumber(parts[64]) : null;

        map.set(code, {
          code,
          symbol,
          name: (parts[1] ?? "").trim() || symbol,
          latestPrice,
          changeAmount: toFiniteNumber(parts[31]),
          changePct: toFiniteNumber(parts[32]),
          amplitude: toFiniteNumber(parts[43]),
          turnoverAmount,
          turnoverRate: toFiniteNumber(parts[38]),
          peTtm: peRaw !== null && peRaw !== 0 ? peRaw : null,
          pb: pbRaw !== null && pbRaw !== 0 ? pbRaw : null,
          marketCap: capRaw !== null && capRaw > 0 ? capRaw : null,
          floatMarketCap: floatCapRaw !== null && floatCapRaw > 0 ? floatCapRaw : null,
          dividendYield: divRaw !== null && divRaw >= 0 && divRaw <= 40 ? divRaw : null,
          asOfLabel: latestTimeLabel,
          isSuspended: volume === 0 && (turnoverAmount === 0 || turnoverAmount === null),
        });
      }
    })
  );

  return { map, latencyMs: Date.now() - startedAt, latestTimeLabel };
}

/**
 * 公开前复权日 K 补齐 52 周高低点与近 5 日迷你走势（6 小时进程内缓存，不阻塞主行情）
 */
export async function fetchPublicHistoryStats(
  codes: string[],
  timeoutMs = 4500
): Promise<Map<string, HistoryStatsCacheEntry>> {
  const result = new Map<string, HistoryStatsCacheEntry>();
  const nowMs = Date.now();
  const missing: string[] = [];

  for (const rawCode of codes) {
    const code = rawCode.toUpperCase();
    const cached = historyStatsCache.get(code);
    if (cached && cached.expiresAtMs > nowMs) {
      result.set(code, cached);
    } else {
      missing.push(code);
    }
  }

  if (missing.length === 0) return result;

  // 控制并发分批拉取，仅缓存前复权 250 日 K 统计
  for (const group of chunkArray(missing, 12)) {
    await Promise.all(
      group.map(async (code) => {
        try {
          const qtSym = toQtSymbol(code);
          const url = `https://proxy.finance.qq.com/ifzqgtimg/appstock/app/newfqkline/get?param=${qtSym},day,,,250,qfq`;
          const res = await fetch(url, {
            method: "GET",
            cache: "no-store",
            signal: AbortSignal.timeout(timeoutMs),
          });
          if (!res.ok) return;
          const json = (await res.json()) as {
            data?: Record<string, { qfqday?: unknown[][]; day?: unknown[][] }>;
          };
          const node = json.data?.[qtSym];
          const bars = node?.qfqday ?? node?.day ?? [];
          if (!Array.isArray(bars) || bars.length === 0) return;

          let high52w: number | null = null;
          let low52w: number | null = null;
          for (const bar of bars) {
            if (!Array.isArray(bar) || bar.length < 5) continue;
            const h = toFiniteNumber(bar[3]);
            const l = toFiniteNumber(bar[4]);
            if (h !== null && (high52w === null || h > high52w)) high52w = h;
            if (l !== null && (low52w === null || l < low52w)) low52w = l;
          }
          const sparkline5d = bars
            .slice(-5)
            .map((b) => (Array.isArray(b) ? toFiniteNumber(b[2]) : null))
            .filter((v): v is number => v !== null);

          const entry: HistoryStatsCacheEntry = {
            high52w,
            low52w,
            sparkline5d,
            expiresAtMs: nowMs + HISTORY_CACHE_TTL_MS,
          };
          historyStatsCache.set(code, entry);
          result.set(code, entry);
        } catch {
          // 单只历史日K失败时保留 null
        }
      })
    );
  }

  return result;
}

async function fetchPublicLiveSnapshot(
  codes: string[],
  timeoutMs: number
): Promise<{
  items: StockItem[];
  latencyMs: number;
  asOfLabel: string | null;
}> {
  const startedAt = Date.now();
  const [quoteRes, histMap] = await Promise.all([
    fetchPublicLiveQuotes(codes, timeoutMs),
    fetchPublicHistoryStats(codes, 4000),
  ]);

  const items: StockItem[] = [];
  for (const code of codes) {
    const q = quoteRes.map.get(code.toUpperCase());
    if (!q) continue;
    const localMeta = MOCK_META_BY_CODE.get(code.toUpperCase());
    const hist = histMap.get(code.toUpperCase());

    items.push({
      code: q.code,
      symbol: q.symbol,
      name: q.name || localMeta?.name || q.symbol,
      pinyin: localMeta?.pinyin ?? q.symbol,
      board: inferBoardFromCode(q.code),
      industry: localMeta?.industry ?? "—",
      latestPrice: q.latestPrice,
      changeAmount: q.changeAmount,
      changePct: q.changePct,
      amplitude: q.amplitude,
      high52w: hist?.high52w ?? null,
      low52w: hist?.low52w ?? null,
      turnoverAmount: q.turnoverAmount,
      marketCap: q.marketCap,
      floatMarketCap: q.floatMarketCap,
      peTtm: q.peTtm,
      pb: q.pb,
      turnoverRate: q.turnoverRate,
      dividendYield: q.dividendYield,
      roe: null,
      sparkline5d: hist?.sparkline5d ?? [],
      isSt: q.name.toUpperCase().includes("ST"),
      isSuspended: q.isSuspended,
    });
  }

  if (items.length === 0) {
    throw new Error("公开实时行情接口暂未返回有效记录");
  }

  return {
    items,
    latencyMs: Date.now() - startedAt,
    asOfLabel: quoteRes.latestTimeLabel,
  };
}

// 默认真实股票池（剔除 4 个虚构演示 ST/停牌占位代码，48 只全部为真实 A 股代码，<= valuations/snapshot 100 上限）
const DEFAULT_REAL_STOCK_CODES = MOCK_STOCKS.filter((s) => !s.isDemoPlaceholder).map(
  (s) => s.code
);
const MOCK_META_BY_CODE = new Map(
  MOCK_STOCKS.filter((s) => !s.isDemoPlaceholder).map((s) => [s.code, s])
);

export interface ThsOverrideInput {
  baseUrl?: string;
  quotesPath?: string;
  tokenPath?: string;
  authMode?: ThsAuthMode;
  authHeaderName?: string;
  token?: string;
  enforceAllowlist?: boolean;
  stockCodes?: string[];
}

interface FuyaoEnvelope<T> {
  code?: number;
  message?: string;
  request_id?: string | null;
  data?: T | null;
}

interface FuyaoPriceItem {
  thscode: string;
  ticker?: string;
  last_price?: number | null;
  price_change?: number | null;
  price_change_ratio_pct?: number | null;
  open_price?: number | null;
  high_price?: number | null;
  low_price?: number | null;
  prev_price?: number | null;
  volume?: number | null;
  turnover?: number | null;
}

interface FuyaoPriceSnapshotData {
  timestamp?: number | null;
  total?: number;
  item?: FuyaoPriceItem[];
}

interface FuyaoValuationItem {
  thscode: string;
  ticker?: string;
  name?: string | null;
  pe_ttm?: number | null;
  pe_mrq?: number | null;
  pb_mrq?: number | null;
  ps_ttm?: number | null;
  pcf_ttm?: number | null;
}

interface FuyaoValuationSnapshotData {
  timestamp?: number | null;
  total?: number;
  item?: FuyaoValuationItem[];
}

interface FuyaoHistoricalBar {
  date_ms?: number;
  high_price?: number | null;
  low_price?: number | null;
  close_price?: number | null;
}

interface FuyaoHistoricalBatchData {
  item?: Array<{
    thscode: string;
    timestamp?: number | null;
    item?: FuyaoHistoricalBar[];
  }>;
}

function getBeijingTimeParts(date = new Date()): {
  label: string;
  marketStatusLabel: string;
  cacheSeconds: number;
} {
  const clk = getBeijingClockParts(date);
  const { label, hour, minute, isWeekday } = clk;
  const isWeekend = !isWeekday;
  const hhmm = hour * 100 + minute;

  if (isWeekend) {
    return { label, marketStatusLabel: "休市 · 周末", cacheSeconds: 300 };
  }
  if ((hhmm >= 915 && hhmm <= 1130) || (hhmm >= 1300 && hhmm <= 1500)) {
    return { label, marketStatusLabel: "交易时段", cacheSeconds: 30 };
  }
  if (hhmm > 1500 || hhmm < 915) {
    return { label, marketStatusLabel: "盘后快照", cacheSeconds: 300 };
  }
  return { label, marketStatusLabel: "午间休市", cacheSeconds: 120 };
}

export function getSuggestedCacheSeconds(): number {
  return getBeijingTimeParts().cacheSeconds;
}

function inferBoardFromCode(code: string): BoardType {
  const clean = code.toUpperCase();
  const digits = clean.replace(/\D/g, "");
  if (
    clean.endsWith(".BJ") ||
    digits.startsWith("8") ||
    digits.startsWith("4") ||
    digits.startsWith("920")
  ) {
    return "BSE";
  }
  if (digits.startsWith("688")) return "KCB";
  if (digits.startsWith("300") || digits.startsWith("301")) return "CYB";
  if (digits.startsWith("6")) return "MAIN_SH";
  return "MAIN_SZ";
}

function toFiniteNumber(val: unknown): number | null {
  if (typeof val === "number" && Number.isFinite(val)) return val;
  if (typeof val === "string") {
    const trimmed = val.replace(/[%,]/g, "").trim();
    if (!trimmed || trimmed === "--" || trimmed === "-") return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function pickValue(record: Record<string, unknown>, keys: string[]): unknown {
  for (const key of keys) {
    if (key in record && record[key] !== undefined && record[key] !== null) {
      return record[key];
    }
  }
  return undefined;
}

function chunkArray<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size));
  }
  return out;
}

function describeFuyaoError(
  status: number,
  envelope?: FuyaoEnvelope<unknown>
): string {
  const code = envelope?.code;
  const msg = (envelope?.message ?? "").toLowerCase();
  const reqIdSuffix = envelope?.request_id ? ` [request_id: ${envelope.request_id}]` : "";

  if (status === 429 || code === 4001) {
    if (msg.includes("daily_limited")) {
      return `同花顺金融数据今日调用额度已达上限（daily_limited），明日恢复${reqIdSuffix}`;
    }
    return `同花顺金融数据请求过快触发限流（rate_limited），请稍后重试${reqIdSuffix}`;
  }
  if (code === 2001 || status === 401) {
    return `X-api-key 未提供或格式无效（code=2001），请检查 HITHINK_FINANCE_API_KEY / THS_API_TOKEN${reqIdSuffix}`;
  }
  if (code === 2003 || status === 403) {
    return `API Key 无效或无权限（code=2003），请在 fuyao.aicubes.cn/admin/ 核对密钥${reqIdSuffix}`;
  }
  if (code === 2004) {
    return `当前 API Key 未获该接口授权（code=2004）${reqIdSuffix}`;
  }
  if (code === 3001) {
    return `查询股票代码不存在（code=3001），请检查 THS_API_STOCK_CODES 格式（如 600519.SH）${reqIdSuffix}`;
  }
  if (code === 3002) {
    return `上游数据尚未准备就绪（code=3002），请稍后再试${reqIdSuffix}`;
  }
  if (code === 5002) {
    return `同花顺上游数据源超时（code=5002）${reqIdSuffix}`;
  }
  if (code === 5003) {
    return `同花顺上游数据源暂不可用（code=5003）${reqIdSuffix}`;
  }
  if (typeof code === "number" && code !== 0) {
    return `同花顺接口业务错误（code=${code}${envelope?.message ? `, ${envelope.message}` : ""}）${reqIdSuffix}`;
  }
  return `同花顺 API 请求异常（HTTP ${status}）${reqIdSuffix}`;
}

async function fetchFuyaoJson<T>(
  url: URL,
  apiKey: string,
  timeoutMs: number
): Promise<{ data: T; requestId: string | null }> {
  const res = await fetch(url.toString(), {
    method: "GET",
    headers: {
      Accept: "application/json",
      "X-api-key": apiKey,
    },
    redirect: "error",
    cache: "no-store",
    signal: AbortSignal.timeout(timeoutMs),
  });

  let envelope: FuyaoEnvelope<T> | undefined;
  try {
    envelope = (await res.json()) as FuyaoEnvelope<T>;
  } catch {
    throw new Error(`同花顺 API 返回非 JSON 响应（HTTP ${res.status}）`);
  }

  if (!res.ok || envelope.code !== 0 || envelope.data === null || envelope.data === undefined) {
    throw new Error(describeFuyaoError(res.status, envelope));
  }

  return {
    data: envelope.data,
    requestId: envelope.request_id ?? null,
  };
}

/**
 * 可选：按 10 只/批拉取近 1 年前复权日 K 计算真实 52 周高低点与近 5 日收盘序列。
 * 使用进程内 6 小时缓存保护账户日额度；单批失败不影响主快照展示。
 */
async function fetchFuyaoHistoryStats(
  cfg: ResolvedThsServerConfig,
  codes: string[],
  enforceAllowlist: boolean
): Promise<Map<string, HistoryStatsCacheEntry>> {
  const result = new Map<string, HistoryStatsCacheEntry>();
  const nowMs = Date.now();
  const missing: string[] = [];

  for (const rawCode of codes) {
    const code = rawCode.toUpperCase();
    const cached = historyStatsCache.get(code);
    if (cached && cached.expiresAtMs > nowMs) {
      result.set(code, cached);
    } else {
      missing.push(code);
    }
  }

  if (missing.length === 0) return result;

  const baseRaw = `${cfg.baseUrl}${FUYAO_HISTORICAL_BATCH_PATH}`;
  const check = await validateSafeExternalUrlWithDns(baseRaw, {
    allowedPatterns: cfg.allowedHostPatterns,
    enforceAllowlist,
  });
  if (!check.ok) return result;

  const startMs = nowMs - 365 * 24 * 60 * 60 * 1000;
  const batches = chunkArray(missing, 10);

  // 控制并发为 2 批一组，避免触发秒级 rate_limited
  for (const batchGroup of chunkArray(batches, 2)) {
    await Promise.all(
      batchGroup.map(async (batch) => {
        try {
          const url = new URL(check.url.toString());
          url.searchParams.set("thscodes", batch.join(","));
          url.searchParams.set("interval", "1d");
          url.searchParams.set("start", String(startMs));
          url.searchParams.set("end", String(nowMs));
          url.searchParams.set("adjust", "forward");

          const { data } = await fetchFuyaoJson<FuyaoHistoricalBatchData>(
            url,
            cfg.apiToken,
            cfg.timeoutMs
          );
          for (const group of data.item ?? []) {
            const bars = group.item ?? [];
            if (bars.length === 0) continue;
            let high52w: number | null = null;
            let low52w: number | null = null;
            for (const bar of bars) {
              const h = toFiniteNumber(bar.high_price);
              const l = toFiniteNumber(bar.low_price);
              if (h !== null && (high52w === null || h > high52w)) high52w = h;
              if (l !== null && (low52w === null || l < low52w)) low52w = l;
            }
            const sparkline5d = bars
              .slice(-5)
              .map((b) => toFiniteNumber(b.close_price))
              .filter((v): v is number => v !== null);
            const entry: HistoryStatsCacheEntry = {
              high52w,
              low52w,
              sparkline5d,
              expiresAtMs: nowMs + HISTORY_CACHE_TTL_MS,
            };
            historyStatsCache.set(group.thscode, entry);
            result.set(group.thscode, entry);
          }
        } catch {
          // 历史批补全失败时保持 null，绝不阻塞主看板快照
        }
      })
    );
  }

  return result;
}

async function fetchFromFuyaoOfficial(
  cfg: ResolvedThsServerConfig,
  enforceAllowlist: boolean,
  explicitStockCodes?: string[]
): Promise<{
  items: StockItem[];
  sampleKeys: string[];
  latencyMs: number;
  requestId: string | null;
  asOfMs: number | null;
  partialNotice: string;
}> {
  if (!cfg.apiToken) {
    throw new Error(
      "未配置同花顺金融数据 API Key（自定义接口地址/路径/鉴权方式时须显式提供密钥，或在 Vercel 配置 HITHINK_FINANCE_API_KEY / THS_API_TOKEN）"
    );
  }

  const baseUrl = cfg.baseUrl || FUYAO_DEFAULT_BASE_URL;
  const priceCheck = await validateSafeExternalUrlWithDns(
    `${baseUrl}${FUYAO_PRICES_SNAPSHOT_PATH}`,
    {
      allowedPatterns: cfg.allowedHostPatterns,
      enforceAllowlist,
    }
  );
  if (!priceCheck.ok) throw new Error(priceCheck.reason);

  const valuationCheck = await validateSafeExternalUrlWithDns(
    `${baseUrl}${FUYAO_VALUATIONS_SNAPSHOT_PATH}`,
    {
      allowedPatterns: cfg.allowedHostPatterns,
      enforceAllowlist,
    }
  );
  if (!valuationCheck.ok) throw new Error(valuationCheck.reason);

  const normalizedExplicit = normalizeStockCodesInput(explicitStockCodes);
  const codes =
    normalizedExplicit.length > 0
      ? normalizedExplicit
      : cfg.stockCodes.length > 0
      ? cfg.stockCodes
      : DEFAULT_REAL_STOCK_CODES;
  const startedAt = Date.now();

  // prices/snapshot 支持逗号批量，valuations/snapshot 单次上限 100 个，统一按 100 分片并发
  const codeChunks = chunkArray(codes, 100);
  const priceItems: FuyaoPriceItem[] = [];
  const valuationMap = new Map<string, FuyaoValuationItem>();
  let latestTimestamp: number | null = null;
  let lastRequestId: string | null = null;

  // 并发拉取：同花顺官方价格与估值快照 + 52周/5日历史日K + 公开行情补齐总市值/换手率
  const historyPromise = cfg.fetch52wHistory
    ? fetchFuyaoHistoryStats(cfg, codes, enforceAllowlist)
    : fetchPublicHistoryStats(codes, 6000);
  const publicSuppPromise = fetchPublicLiveQuotes(codes, 6000).catch(() => ({
    map: new Map<string, PublicQuoteSupplement>(),
    latencyMs: 0,
    latestTimeLabel: null,
  }));

  await Promise.all(
    codeChunks.map(async (chunk) => {
      const pUrl = new URL(priceCheck.url.toString());
      pUrl.searchParams.set("thscodes", chunk.join(","));

      const vUrl = new URL(valuationCheck.url.toString());
      vUrl.searchParams.set("thscodes", chunk.join(","));

      const [priceRes, valuationRes] = await Promise.allSettled([
        fetchFuyaoJson<FuyaoPriceSnapshotData>(pUrl, cfg.apiToken, cfg.timeoutMs),
        fetchFuyaoJson<FuyaoValuationSnapshotData>(vUrl, cfg.apiToken, cfg.timeoutMs),
      ]);

      if (priceRes.status === "rejected") {
        throw priceRes.reason;
      }

      lastRequestId = priceRes.value.requestId ?? lastRequestId;
      const pTs = toFiniteNumber(priceRes.value.data.timestamp);
      if (pTs !== null && (latestTimestamp === null || pTs > latestTimestamp)) {
        latestTimestamp = pTs;
      }
      priceItems.push(...(priceRes.value.data.item ?? []));

      if (valuationRes.status === "fulfilled") {
        for (const v of valuationRes.value.data.item ?? []) {
          valuationMap.set(v.thscode.toUpperCase(), v);
        }
      }
    })
  );

  const [historyMap, publicSupp] = await Promise.all([historyPromise, publicSuppPromise]);

  const items: StockItem[] = [];
  for (const p of priceItems) {
    const code = (p.thscode ?? "").toUpperCase();
    const latestPrice = toFiniteNumber(p.last_price);
    if (!code || latestPrice === null) continue;

    const val = valuationMap.get(code);
    const localMeta = MOCK_META_BY_CODE.get(code);
    const hist = historyMap.get(code);
    const supp = publicSupp.map.get(code);

    const symbol = p.ticker?.trim() || code.split(".")[0];
    const name = val?.name?.trim() || supp?.name || localMeta?.name || symbol;
    const highPrice = toFiniteNumber(p.high_price);
    const lowPrice = toFiniteNumber(p.low_price);
    const prevPrice = toFiniteNumber(p.prev_price);

    // 精确计算振幅：(当日最高 - 当日最低) / 前收盘价 * 100
    const amplitude =
      highPrice !== null && lowPrice !== null && prevPrice !== null && prevPrice > 0
        ? ((highPrice - lowPrice) / prevPrice) * 100
        : supp?.amplitude ?? null;

    const rawTurnover = toFiniteNumber(p.turnover);
    const turnoverAmount =
      rawTurnover !== null ? rawTurnover / 1e8 : supp?.turnoverAmount ?? null;
    const volume = toFiniteNumber(p.volume);

    const changeAmount = toFiniteNumber(p.price_change) ?? supp?.changeAmount ?? null;
    const changePct = toFiniteNumber(p.price_change_ratio_pct) ?? supp?.changePct ?? null;

    items.push({
      code,
      symbol,
      name,
      pinyin: localMeta?.pinyin ?? symbol,
      board: inferBoardFromCode(code),
      industry: localMeta?.industry ?? "—",
      latestPrice,
      changeAmount,
      changePct,
      amplitude,
      high52w: hist?.high52w ?? null,
      low52w: hist?.low52w ?? null,
      turnoverAmount,
      marketCap: supp?.marketCap ?? null,
      floatMarketCap: supp?.floatMarketCap ?? null,
      peTtm: toFiniteNumber(val?.pe_ttm) ?? supp?.peTtm ?? null,
      pb: toFiniteNumber(val?.pb_mrq) ?? supp?.pb ?? null,
      psTtm: toFiniteNumber(val?.ps_ttm),
      pcfTtm: toFiniteNumber(val?.pcf_ttm),
      turnoverRate: supp?.turnoverRate ?? null,
      dividendYield: supp?.dividendYield ?? null,
      roe: null,
      sparkline5d: hist?.sparkline5d ?? [],
      isSt: name.toUpperCase().includes("ST"),
      isSuspended: (turnoverAmount === 0 && volume === 0) || false,
    });
  }

  if (items.length === 0) {
    throw new Error("同花顺金融数据接口已连通，但未返回有效行情记录");
  }

  const partialNotice =
    "已接入同花顺官方免费 API（行情与估值）+ 公开行情交叉补全总市值、换手率、股息率与 52 周区间；点开个股可懒加载同花顺官方 ROE 与毛利率。";

  return {
    items,
    sampleKeys: [
      "last_price",
      "price_change_ratio_pct",
      "turnover",
      "pe_ttm",
      "pb_mrq",
      "ps_ttm",
      "pcf_ttm",
    ],
    latencyMs: Date.now() - startedAt,
    requestId: lastRequestId,
    asOfMs: latestTimestamp,
    partialNotice,
  };
}

/**
 * 兼容通用网关或传统 iFinD HTTP API 的单条记录映射
 */
export function mapRawItemToStock(raw: unknown): StockItem | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;

  const rawCode = String(
    pickValue(r, ["thscode", "code", "ts_code", "stockCode", "股票代码", "代码"]) ?? ""
  ).trim();
  const rawName = String(
    pickValue(r, ["name", "stockName", "securityName", "股票简称", "名称"]) ?? ""
  ).trim();

  if (!rawCode) return null;

  const normalizedCode = rawCode.includes(".")
    ? rawCode.toUpperCase()
    : `${rawCode.replace(/\D/g, "")}.${
        rawCode.startsWith("6")
          ? "SH"
          : rawCode.startsWith("8") || rawCode.startsWith("4") || rawCode.startsWith("920")
          ? "BJ"
          : "SZ"
      }`;
  const symbol = normalizedCode.split(".")[0];
  const name = rawName || MOCK_META_BY_CODE.get(normalizedCode)?.name || symbol;

  const latestPrice = toFiniteNumber(
    pickValue(r, ["last_price", "latest", "latestPrice", "price", "close", "最新价", "现价"])
  );
  if (latestPrice === null) return null;

  const highPrice = toFiniteNumber(pickValue(r, ["high_price", "high"]));
  const lowPrice = toFiniteNumber(pickValue(r, ["low_price", "low"]));
  const prevPrice = toFiniteNumber(pickValue(r, ["prev_price", "preClose", "prevClose"]));
  const derivedAmp =
    highPrice !== null && lowPrice !== null && prevPrice !== null && prevPrice > 0
      ? ((highPrice - lowPrice) / prevPrice) * 100
      : null;

  const rawAmount = toFiniteNumber(
    pickValue(r, ["turnover", "turnoverAmount", "amount", "成交额"])
  );
  const turnoverAmount =
    rawAmount === null ? null : rawAmount > 1_000_000 ? rawAmount / 1e8 : rawAmount;

  const rawMarketCap = toFiniteNumber(
    pickValue(r, ["marketCap", "totalMarketValue", "total_mv", "总市值"])
  );
  const marketCap =
    rawMarketCap === null || rawMarketCap <= 0
      ? null
      : rawMarketCap > 1_000_000
      ? rawMarketCap / 1e8
      : rawMarketCap;

  const rawFloatCap = toFiniteNumber(
    pickValue(r, ["floatMarketCap", "circMarketCap", "circ_mv", "float_mv", "流通市值"])
  );
  const floatMarketCap =
    rawFloatCap === null || rawFloatCap <= 0
      ? null
      : rawFloatCap > 1_000_000
      ? rawFloatCap / 1e8
      : rawFloatCap;

  const rawSpark = pickValue(r, ["sparkline5d", "history5d", "trend5d"]);
  const sparkline5d = Array.isArray(rawSpark)
    ? rawSpark.map((v) => toFiniteNumber(v)).filter((v): v is number => v !== null)
    : [];

  return {
    code: normalizedCode,
    symbol,
    name,
    pinyin: String(pickValue(r, ["pinyin", "abbr", "简拼"]) ?? symbol).toLowerCase(),
    board: inferBoardFromCode(normalizedCode),
    industry: String(pickValue(r, ["industry", "sector", "所属行业", "行业"]) ?? "—"),
    latestPrice,
    changeAmount: toFiniteNumber(
      pickValue(r, ["price_change", "change", "changeAmount", "涨跌额", "涨跌"])
    ),
    changePct: toFiniteNumber(
      pickValue(r, ["price_change_ratio_pct", "changeRatio", "changePct", "pct_chg", "涨跌幅"])
    ),
    amplitude:
      toFiniteNumber(pickValue(r, ["amplitude", "amp", "swing", "振幅"])) ?? derivedAmp,
    high52w: toFiniteNumber(
      pickValue(r, ["high52w", "high_52w", "week52High", "52周最高", "52周高"])
    ),
    low52w: toFiniteNumber(
      pickValue(r, ["low52w", "low_52w", "week52Low", "52周最低", "52周低"])
    ),
    turnoverAmount,
    marketCap,
    floatMarketCap,
    peTtm: toFiniteNumber(pickValue(r, ["pe_ttm", "peTtm", "pe", "市盈率(TTM)", "市盈率"])),
    pb: toFiniteNumber(pickValue(r, ["pb_mrq", "pb", "市净率"])),
    psTtm: toFiniteNumber(pickValue(r, ["ps_ttm", "psTtm", "市销率"])),
    pcfTtm: toFiniteNumber(pickValue(r, ["pcf_ttm", "pcfTtm", "市现率"])),
    turnoverRate: toFiniteNumber(pickValue(r, ["turnoverRate", "turnoverRatio", "换手率"])),
    dividendYield: toFiniteNumber(
      pickValue(r, ["dividendYield", "dividend_yield", "dv_ratio", "股息率"])
    ),
    roe: toFiniteNumber(pickValue(r, ["roe", "roe_ttm", "ROE", "净资产收益率"])),
    sparkline5d,
    isSt: Boolean(r.isSt) || name.toUpperCase().includes("ST"),
    isSuspended:
      Boolean(r.isSuspended) ||
      String(pickValue(r, ["tradeStatus", "status", "交易状态"]) ?? "").includes("停牌"),
  };
}

function extractRawRecords(payload: unknown): { records: unknown[]; sampleKeys: string[] } {
  if (Array.isArray(payload)) {
    const first = payload[0];
    return {
      records: payload,
      sampleKeys: first && typeof first === "object" ? Object.keys(first as object).slice(0, 18) : [],
    };
  }

  if (!payload || typeof payload !== "object") {
    return { records: [], sampleKeys: [] };
  }

  const obj = payload as Record<string, unknown>;
  const candidates = [obj.items, obj.list, obj.records, obj.data, obj.tables];

  for (const candidate of candidates) {
    if (Array.isArray(candidate)) {
      const first = candidate[0];
      if (
        first &&
        typeof first === "object" &&
        "table" in first &&
        typeof (first as Record<string, unknown>).table === "object"
      ) {
        const flattened = candidate.map((row) => {
          const r = row as Record<string, unknown>;
          const tbl = (r.table ?? {}) as Record<string, unknown>;
          const out: Record<string, unknown> = { thscode: r.thscode };
          for (const [k, v] of Object.entries(tbl)) {
            out[k] = Array.isArray(v) ? v[v.length - 1] : v;
          }
          return out;
        });
        return {
          records: flattened,
          sampleKeys: Object.keys(flattened[0] ?? {}).slice(0, 18),
        };
      }

      return {
        records: candidate,
        sampleKeys: first && typeof first === "object" ? Object.keys(first as object).slice(0, 18) : [],
      };
    }

    if (candidate && typeof candidate === "object") {
      const nested = candidate as Record<string, unknown>;
      for (const nestedKey of ["item", "items", "list", "records", "rows"]) {
        if (Array.isArray(nested[nestedKey])) {
          const arr = nested[nestedKey] as unknown[];
          const first = arr[0];
          return {
            records: arr,
            sampleKeys: first && typeof first === "object" ? Object.keys(first as object).slice(0, 18) : [],
          };
        }
      }
    }
  }

  return { records: [], sampleKeys: Object.keys(obj).slice(0, 18) };
}

function makeMockMeta(params: {
  requestedMode: DataMode;
  fallbackUsed: boolean;
  fallbackReason: string | null;
  thsEnvConfigured: boolean;
  latencyMs?: number;
}): DataSourceMeta {
  return {
    source: "mock",
    requestedMode: params.requestedMode,
    asOf: MOCK_SNAPSHOT_ISO,
    asOfLabel: MOCK_SNAPSHOT_LABEL,
    marketStatusLabel: "演示快照 · 非实时",
    fallbackUsed: params.fallbackUsed,
    fallbackReason: params.fallbackReason,
    requestId: null,
    partialNotice: null,
    totalCount: MOCK_STOCKS.length,
    thsEnvConfigured: params.thsEnvConfigured,
    latencyMs: params.latencyMs,
  };
}

function normalizeStockCodesInput(raw?: string[]): string[] {
  if (!Array.isArray(raw) || raw.length === 0) return [];
  return Array.from(
    new Set(raw.map((c) => c.trim().toUpperCase()).filter(Boolean))
  );
}

function buildEffectiveConfig(
  base: ResolvedThsServerConfig,
  override?: ThsOverrideInput,
  explicitStockCodes?: string[]
): {
  config: ResolvedThsServerConfig;
  enforceAllowlist: boolean;
} {
  const mergedCodes = normalizeStockCodesInput(explicitStockCodes ?? override?.stockCodes);
  const stockCodes = mergedCodes.length > 0 ? mergedCodes : base.stockCodes;

  if (!override) {
    return {
      config: stockCodes === base.stockCodes ? base : { ...base, stockCodes },
      enforceAllowlist: false,
    };
  }

  const nextAuthMode = override.authMode ?? base.authMode;
  const rawBaseUrl = override.baseUrl?.trim().replace(/\/+$/, "") ?? "";
  const nextBaseUrl =
    rawBaseUrl || (nextAuthMode === "fuyao" ? FUYAO_DEFAULT_BASE_URL : base.baseUrl);
  const nextQuotesPath = normalizeRelativePath(override.quotesPath, base.quotesPath);
  const nextTokenPath = normalizeRelativePath(override.tokenPath, base.tokenPath);
  const nextAuthHeaderName = sanitizeHeaderName(override.authHeaderName || base.authHeaderName);
  const nextToken = override.token?.trim() ?? "";

  // Batch 1 P0 防服务端私钥外泄：
  // 只要调用方修改了目标地址、路径、鉴权模式或请求头名（与服务端环境变量不同），
  // 严格禁止回退复用服务端 base.apiToken / base.refreshToken，必须由调用方自行提供密钥。
  const hasCustomRoutingOrAuth =
    Boolean(rawBaseUrl && rawBaseUrl.toLowerCase() !== base.baseUrl.toLowerCase()) ||
    nextQuotesPath !== base.quotesPath ||
    nextTokenPath !== base.tokenPath ||
    nextAuthMode !== base.authMode ||
    nextAuthHeaderName.toLowerCase() !== base.authHeaderName.toLowerCase();

  const effectiveApiToken = hasCustomRoutingOrAuth
    ? nextAuthMode === "refresh_token"
      ? ""
      : nextToken
    : nextAuthMode === "refresh_token"
    ? base.apiToken
    : nextToken || base.apiToken;

  const effectiveRefreshToken = hasCustomRoutingOrAuth
    ? nextAuthMode === "refresh_token"
      ? nextToken
      : ""
    : nextAuthMode === "refresh_token"
    ? nextToken || base.refreshToken
    : base.refreshToken;

  return {
    config: {
      ...base,
      baseUrl: nextBaseUrl,
      quotesPath: nextQuotesPath,
      tokenPath: nextTokenPath,
      authMode: nextAuthMode,
      authHeaderName: nextAuthHeaderName,
      apiToken: effectiveApiToken,
      refreshToken: effectiveRefreshToken,
      stockCodes,
    },
    enforceAllowlist: override.enforceAllowlist ?? !base.allowCustomHost,
  };
}

async function exchangeAccessToken(
  cfg: ResolvedThsServerConfig,
  enforceAllowlist: boolean,
  forceRefresh = false
): Promise<string> {
  if (!cfg.refreshToken) {
    if (cfg.apiToken) return cfg.apiToken;
    throw new Error("未配置 THS_REFRESH_TOKEN");
  }

  const cacheKey = `${cfg.baseUrl}:${cfg.refreshToken.slice(-8)}`;
  if (
    !forceRefresh &&
    cachedTokenEntry &&
    cachedTokenEntry.cacheKey === cacheKey &&
    cachedTokenEntry.expiresAtMs > Date.now()
  ) {
    return cachedTokenEntry.token;
  }

  const check = await validateSafeExternalUrlWithDns(`${cfg.baseUrl}${cfg.tokenPath}`, {
    allowedPatterns: cfg.allowedHostPatterns,
    enforceAllowlist,
  });
  if (!check.ok) throw new Error(check.reason);

  const res = await fetch(check.url.toString(), {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      refresh_token: cfg.refreshToken,
    },
    redirect: "error",
    cache: "no-store",
    signal: AbortSignal.timeout(cfg.timeoutMs),
  });

  if (!res.ok) {
    throw new Error(`换取 access_token 失败（HTTP ${res.status}）`);
  }

  const json = (await res.json()) as Record<string, unknown>;
  const dataObj = (json.data ?? {}) as Record<string, unknown>;
  const accessToken = String(dataObj.access_token ?? json.access_token ?? "").trim();

  if (!accessToken) {
    const errCode = json.errorcode ?? json.code;
    throw new Error(`换取 access_token 失败${errCode ? `（错误码 ${String(errCode)}）` : ""}`);
  }

  cachedTokenEntry = {
    token: accessToken,
    expiresAtMs: Date.now() + 6 * 24 * 60 * 60 * 1000,
    cacheKey,
  };
  return accessToken;
}

function buildAuthHeaders(
  cfg: ResolvedThsServerConfig,
  resolvedToken: string
): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: "application/json",
  };

  if (cfg.authMode === "fuyao") {
    headers["X-api-key"] = resolvedToken;
  } else if (cfg.authMode === "bearer") {
    headers.Authorization = `Bearer ${resolvedToken}`;
  } else if (cfg.authMode === "access_token" || cfg.authMode === "refresh_token") {
    headers.access_token = resolvedToken;
  } else {
    headers[sanitizeHeaderName(cfg.authHeaderName)] = resolvedToken;
  }

  return headers;
}

export async function fetchFromThsApi(
  override?: ThsOverrideInput,
  options?: { stockCodes?: string[]; timeoutMsOverride?: number }
): Promise<{
  items: StockItem[];
  sampleKeys: string[];
  latencyMs: number;
  requestId: string | null;
  asOfMs: number | null;
  partialNotice: string | null;
}> {
  const baseCfg = readThsServerConfig();
  const { config: rawConfig, enforceAllowlist } = buildEffectiveConfig(
    baseCfg,
    override,
    options?.stockCodes
  );
  const config =
    options?.timeoutMsOverride && options.timeoutMsOverride > 0
      ? { ...rawConfig, timeoutMs: Math.min(rawConfig.timeoutMs, options.timeoutMsOverride) }
      : rawConfig;

  // 1) 官方同花顺金融数据服务（fuyao.aicubes.cn）专属路径
  if (config.authMode === "fuyao") {
    return fetchFromFuyaoOfficial(config, enforceAllowlist, options?.stockCodes);
  }

  // 2) 兼容自定义网关 / 传统 iFinD HTTP API
  if (!config.baseUrl) {
    throw new Error("未配置同花顺 API 地址（THS_API_BASE_URL）");
  }

  const urlCheck = await validateSafeExternalUrlWithDns(
    `${config.baseUrl}${config.quotesPath}`,
    {
      allowedPatterns: config.allowedHostPatterns,
      enforceAllowlist,
    }
  );
  if (!urlCheck.ok) throw new Error(urlCheck.reason);

  const startedAt = Date.now();
  const performRequest = async (forceRefreshToken: boolean): Promise<Response> => {
    const resolvedToken =
      config.authMode === "refresh_token"
        ? await exchangeAccessToken(config, enforceAllowlist, forceRefreshToken)
        : config.apiToken;

    if (!resolvedToken) {
      throw new Error("未配置同花顺 API 密钥（HITHINK_FINANCE_API_KEY / THS_API_TOKEN）");
    }

    const requestUrl = new URL(urlCheck.url.toString());
    if (config.stockCodes.length > 0) {
      requestUrl.searchParams.set("codes", config.stockCodes.join(","));
    }

    return fetch(requestUrl.toString(), {
      method: "GET",
      headers: buildAuthHeaders(config, resolvedToken),
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(config.timeoutMs),
    });
  };

  let res = await performRequest(false);
  if (res.status === 401 && config.authMode === "refresh_token") {
    res = await performRequest(true);
  }

  if (res.status === 429) {
    throw new Error("同花顺 API 触发限流（HTTP 429），已自动降级");
  }
  if (res.status === 401 || res.status === 403) {
    throw new Error(`同花顺 API 鉴权失败（HTTP ${res.status}），请检查密钥与权限`);
  }
  if (!res.ok) {
    throw new Error(`同花顺 API 请求异常（HTTP ${res.status}）`);
  }

  const payload = (await res.json()) as unknown;

  if (payload && typeof payload === "object") {
    const errCode = Number((payload as Record<string, unknown>).errorcode ?? NaN);
    if ((errCode === -1005 || errCode === -4100) && config.authMode === "refresh_token") {
      const retryRes = await performRequest(true);
      if (!retryRes.ok) {
        throw new Error(`刷新令牌后重试失败（HTTP ${retryRes.status}）`);
      }
      const retryPayload = (await retryRes.json()) as unknown;
      const { records, sampleKeys } = extractRawRecords(retryPayload);
      const items = records.map(mapRawItemToStock).filter((x): x is StockItem => x !== null);
      if (items.length === 0) {
        throw new Error(`接口已连通，但未解析出标准股票字段（返回键名：${sampleKeys.join(", ") || "空响应"}）`);
      }
      return { items, sampleKeys, latencyMs: Date.now() - startedAt, requestId: null, asOfMs: null, partialNotice: null };
    }
    if (Number.isFinite(errCode) && errCode !== 0) {
      throw new Error(`同花顺接口返回业务错误码 ${errCode}`);
    }
  }

  const { records, sampleKeys } = extractRawRecords(payload);
  const items = records.map(mapRawItemToStock).filter((x): x is StockItem => x !== null);

  if (items.length === 0) {
    throw new Error(
      `接口已连通，但未解析出标准股票字段（返回键名：${sampleKeys.join(", ") || "空响应"}）`
    );
  }

  return {
    items,
    sampleKeys,
    latencyMs: Date.now() - startedAt,
    requestId: null,
    asOfMs: null,
    partialNotice: null,
  };
}

/**
 * 统一获取选股快照：
 * - allowMockFallback=true（默认，供主看板演示）：异常优雅降级回 MOCK_STOCKS；
 * - allowMockFallback=false（投研/复盘/Cron 强制）：双源失败直接抛出异常，严禁用假数据兜底！
 */
export async function getStocksSnapshot(options?: {
  mode?: DataMode;
  override?: ThsOverrideInput;
  stockCodes?: string[];
  allowMockFallback?: boolean;
  bypassCache?: boolean;
}): Promise<StockListResponse> {
  const envCfg = readThsServerConfig();
  const thsEnvConfigured = isThsConfigReady(envCfg);
  const requestedMode = options?.mode ?? envCfg.defaultDataMode;
  const allowMockFallback = options?.allowMockFallback ?? true;

  if (requestedMode === "mock") {
    if (!allowMockFallback) {
      throw new Error(
        "当前投研/复盘/定时任务已按 Fail-Closed 策略禁用 MOCK_STOCKS 演示数据（请检查 THS_DATA_MODE 配置）"
      );
    }
    return {
      items: MOCK_STOCKS,
      meta: makeMockMeta({
        requestedMode,
        fallbackUsed: false,
        fallbackReason: null,
        thsEnvConfigured,
      }),
    };
  }

  const hasOverride = Boolean(options?.override);
  const hasOverrideToken = Boolean(options?.override?.token?.trim());
  const explicitCodes = normalizeStockCodesInput(
    options?.stockCodes ?? options?.override?.stockCodes
  );
  const codes =
    explicitCodes.length > 0
      ? explicitCodes
      : envCfg.stockCodes.length > 0
      ? envCfg.stockCodes
      : DEFAULT_REAL_STOCK_CODES;

  const session = getAShareMarketSessionStatus();
  const snapshotTtlMs = session.isClosed
    ? SNAPSHOT_CACHE_CLOSED_TTL_MS
    : SNAPSHOT_CACHE_TRADING_TTL_MS;
  const cacheKey = `${requestedMode}::${allowMockFallback ? "1" : "0"}::${codes.join(",")}`;
  const nowMs = Date.now();

  if (!hasOverride && !options?.bypassCache) {
    const cached = stocksSnapshotCache.get(cacheKey);
    if (cached && cached.expiresAtMs > nowMs) {
      return {
        items: cached.data.items,
        meta: {
          ...cached.data.meta,
          cached: true,
        },
      };
    }
  }

  const cacheAndReturn = (res: StockListResponse): StockListResponse => {
    if (!hasOverride && res.meta.source !== "mock") {
      stocksSnapshotCache.set(cacheKey, {
        data: res,
        expiresAtMs: Date.now() + snapshotTtlMs,
      });
    }
    return res;
  };

  // 若尚未填入同花顺免费 Key，或同花顺刚触发超时处于 3 分钟快速降级窗口内 -> 直接走公开实时行情（免反复超时等待）
  const inThsFastFailWindow = !hasOverride && thsEnvConfigured && nowMs < thsFastFailUntilMs;
  if ((!thsEnvConfigured && !hasOverrideToken) || inThsFastFailWindow) {
    try {
      const live = await fetchPublicLiveSnapshot(codes, Math.min(envCfg.timeoutMs, 4500));
      const enrichedItems = await enrichStocksWithPublicFinancials(live.items, { timeoutMs: 2800 });
      const bj = getBeijingTimeParts();
      return cacheAndReturn({
        items: enrichedItems,
        meta: {
          source: "public_live",
          requestedMode,
          asOf: new Date().toISOString(),
          asOfLabel: live.asOfLabel ?? bj.label,
          marketStatusLabel: `${bj.marketStatusLabel} · 公开实时行情`,
          fallbackUsed: inThsFastFailWindow,
          fallbackReason: inThsFastFailWindow
            ? "同花顺接口近期响应超时，已快速复用公开实时行情与财报 ROE（3分钟后自动重探）"
            : null,
          requestId: null,
          partialNotice:
            "当前为公开实时行情 + 公开财报 ROE 与红利质量补齐（含实时价、涨跌、振幅、成交额、换手率、总市值、PE/PB、TTM 股息率、ROE 与 52 周区间）。",
          totalCount: enrichedItems.length,
          thsEnvConfigured,
          latencyMs: live.latencyMs,
          cached: false,
        },
      });
    } catch (pubErr) {
      const pubMsg = pubErr instanceof Error ? pubErr.message : String(pubErr);
      console.warn(`[ths-adapter] 公开实时行情获取失败: ${pubMsg}`);
      if (!allowMockFallback) {
        throw new Error(
          `公开实时行情接口不可用（${pubMsg}），按 Fail-Closed 策略禁止降级至 MOCK_STOCKS 演示快照`
        );
      }
      return {
        items: MOCK_STOCKS,
        meta: makeMockMeta({
          requestedMode,
          fallbackUsed: true,
          fallbackReason: "当前网络无法访问公开实时行情，已自动降级为内置演示快照",
          thsEnvConfigured,
        }),
      };
    }
  }

  try {
    // 非手动测联场景采用 3.5 秒快速超时，防止慢接口阻塞首屏
    const fastTimeoutMs = hasOverride ? envCfg.timeoutMs : Math.min(envCfg.timeoutMs, 3500);
    const result = await fetchFromThsApi(options?.override, {
      stockCodes: explicitCodes.length > 0 ? explicitCodes : undefined,
      timeoutMsOverride: fastTimeoutMs,
    });
    const enrichedItems = await enrichStocksWithPublicFinancials(result.items, { timeoutMs: 2800 });
    const asOfDate = result.asOfMs ? new Date(result.asOfMs) : new Date();
    const bj = getBeijingTimeParts(asOfDate);
    return cacheAndReturn({
      items: enrichedItems,
      meta: {
        source: "ths",
        requestedMode,
        asOf: asOfDate.toISOString(),
        asOfLabel: bj.label,
        marketStatusLabel: `${bj.marketStatusLabel} · 同花顺金融数据`,
        fallbackUsed: false,
        fallbackReason: null,
        requestId: result.requestId,
        partialNotice: result.partialNotice,
        totalCount: enrichedItems.length,
        thsEnvConfigured,
        latencyMs: result.latencyMs,
        cached: false,
      },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "未知接口异常";
    const isTimeout =
      error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
    if (!hasOverride) {
      thsFastFailUntilMs = Date.now() + THS_FAST_FAIL_COOLDOWN_MS;
    }
    const reason = isTimeout
      ? "同花顺 API 响应超时，已快速切换公开实时行情并自动回填 ROE"
      : `${message}（已快速切换公开实时行情并自动回填 ROE）`;
    console.warn(`[ths-adapter] 同花顺接口异常，尝试切换公开行情: ${message}`);

    try {
      const live = await fetchPublicLiveSnapshot(codes, Math.min(envCfg.timeoutMs, 4500));
      const enrichedItems = await enrichStocksWithPublicFinancials(live.items, { timeoutMs: 2800 });
      const bj = getBeijingTimeParts();
      return cacheAndReturn({
        items: enrichedItems,
        meta: {
          source: "public_live",
          requestedMode,
          asOf: new Date().toISOString(),
          asOfLabel: live.asOfLabel ?? bj.label,
          marketStatusLabel: `${bj.marketStatusLabel} · 公开实时行情`,
          fallbackUsed: true,
          fallbackReason: reason,
          requestId: null,
          partialNotice: null,
          totalCount: enrichedItems.length,
          thsEnvConfigured,
          latencyMs: live.latencyMs,
          cached: false,
        },
      });
    } catch (pubErr) {
      const pubMsg = pubErr instanceof Error ? pubErr.message : String(pubErr);
      console.error(`[ths-adapter] 同花顺与公开实时行情双源失败: ${message} | ${pubMsg}`);
      if (!allowMockFallback) {
        throw new Error(
          `同花顺（${message}）与公开实时行情（${pubMsg}）双源均不可用，按 Fail-Closed 禁止降级至 MOCK_STOCKS 演示快照`
        );
      }
      return {
        items: MOCK_STOCKS,
        meta: makeMockMeta({
          requestedMode,
          fallbackUsed: true,
          fallbackReason: `${message}（已自动降级为演示快照）`,
          thsEnvConfigured,
        }),
      };
    }
  }
}
