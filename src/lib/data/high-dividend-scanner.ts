import { readFile } from "node:fs/promises";
import path from "node:path";
import { getAShareMarketSessionStatus } from "@/lib/research/full-market-guard";
import { getBeijingClockParts } from "@/lib/time/beijing";
import { MOCK_STOCKS } from "./mock-stocks";
import { enrichStocksWithPublicFinancials } from "./public-financials";
import { fetchPublicHistoryStats, getStocksSnapshot } from "./ths-adapter";
import type { BoardType, DataSourceMeta, StockItem } from "./types";

/**
 * 独立「高股息筛选」样本池数据服务：
 * - `scope = "bluechip"`：基础蓝筹池（48 只），复走短周期缓存 + 休市复用 + 公开财报 ROE/分红连续性补齐；
 * - `scope = "all_market"`：全市场高股息扫描（基于 5,225 只沪深 A 股目录 + 腾讯实时 TTM 股息率 parts[64] ≥ 3%），
 *   叠加官方 128 行业映射、东财加权 ROE、近 5 年连续分红与红利质量标签（交易时段 5 分钟缓存 / 休市 20 分钟缓存）。
 */

export type HighDividendPoolScope = "bluechip" | "all_market";

export interface HighDividendPoolResponse {
  scope: HighDividendPoolScope;
  items: StockItem[];
  meta: DataSourceMeta;
  totalCatalogScanned: number;
  roeCoverageCount: number;
  dividendCoverageCount: number;
}

interface CompactCodeRecord {
  c: string;
  s: string;
  n: string;
  b: BoardType;
}

interface IndustryMapFile {
  items: Record<string, { i: string; l: string | null }>;
}

const CODES_FILE = path.join(process.cwd(), "data", "research", "a-share-codes.json");
const INDUSTRY_MAP_FILE = path.join(
  process.cwd(),
  "data",
  "research",
  "a-share-industry-map.json"
);

const MOCK_PINYIN_BY_CODE = new Map(
  MOCK_STOCKS.filter((s) => !s.isDemoPlaceholder).map((s) => [s.code.toUpperCase(), s.pinyin])
);

let cachedCatalog: CompactCodeRecord[] | null = null;
let cachedIndustryMap: IndustryMapFile | null = null;

interface AllMarketCacheEntry {
  response: HighDividendPoolResponse;
  expiresAtMs: number;
}

let allMarketHighDivCache: AllMarketCacheEntry | null = null;
const ALL_MARKET_TRADING_TTL_MS = 5 * 60_000; // 交易时段 5 分钟
const ALL_MARKET_CLOSED_TTL_MS = 20 * 60_000; // 休市时段 20 分钟
const ALL_MARKET_MIN_YIELD_PCT = 3.0;
const ALL_MARKET_MAX_RETURN_COUNT = 200;

function parseFinite(raw: string | undefined): number | null {
  if (!raw) return null;
  const n = Number(raw.trim());
  return Number.isFinite(n) ? n : null;
}

async function loadCatalogAndIndustryMap(): Promise<{
  catalog: CompactCodeRecord[];
  industryMap: IndustryMapFile;
}> {
  if (!cachedCatalog) {
    const raw = await readFile(CODES_FILE, "utf-8");
    const parsed = JSON.parse(raw) as { items?: CompactCodeRecord[] };
    cachedCatalog = parsed.items ?? [];
  }
  if (!cachedIndustryMap) {
    const raw = await readFile(INDUSTRY_MAP_FILE, "utf-8");
    cachedIndustryMap = JSON.parse(raw) as IndustryMapFile;
  }
  return { catalog: cachedCatalog, industryMap: cachedIndustryMap };
}

async function scanAllMarketHighDividendPool(): Promise<HighDividendPoolResponse> {
  const startedAt = Date.now();
  const { catalog, industryMap } = await loadCatalogAndIndustryMap();

  const metaByQuery = new Map<string, CompactCodeRecord>();
  const queryCodes: string[] = [];
  for (const item of catalog) {
    const prefix = item.c.endsWith(".SH") ? "sh" : "sz";
    const q = `${prefix}${item.s}`;
    metaByQuery.set(q, item);
    queryCodes.push(q);
  }

  const batchSize = 80;
  const batches: string[][] = [];
  for (let i = 0; i < queryCodes.length; i += batchSize) {
    batches.push(queryCodes.slice(i, i + batchSize));
  }

  const gbkDecoder = new TextDecoder("gbk");
  const concurrency = 6;
  let cursor = 0;
  let latestTimeLabel: string | null = null;
  let totalQuoted = 0;
  const rawHighDiv: StockItem[] = [];

  async function worker() {
    while (cursor < batches.length) {
      const batch = batches[cursor++];
      let text: string | null = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const res = await fetch(`https://qt.gtimg.cn/q=${batch.join(",")}`, {
            headers: { "User-Agent": "Mozilla/5.0" },
            cache: "no-store",
            signal: AbortSignal.timeout(7000),
          });
          if (!res.ok) continue;
          text = gbkDecoder.decode(await res.arrayBuffer());
          break;
        } catch {
          if (attempt === 0) await new Promise((r) => setTimeout(r, 200));
        }
      }
      if (!text) continue;

      for (const line of text.split("\n")) {
        const eqIdx = line.indexOf("=");
        if (eqIdx < 0) continue;
        const qKey = line.slice(0, eqIdx).trim().replace(/^v_/, "");
        const meta = metaByQuery.get(qKey);
        if (!meta) continue;

        const firstQ = line.indexOf('"');
        const lastQ = line.lastIndexOf('"');
        if (firstQ < 0 || lastQ <= firstQ) continue;
        const f = line.slice(firstQ + 1, lastQ).split("~");
        if (f.length < 65) continue;

        const latestPrice = parseFinite(f[3]);
        if (latestPrice === null || latestPrice <= 0) continue;
        totalQuoted += 1;

        const rawTime = (f[30] ?? "").trim();
        if (rawTime.length >= 12) {
          const formatted = `${rawTime.slice(0, 4)}-${rawTime.slice(4, 6)}-${rawTime.slice(
            6,
            8
          )} ${rawTime.slice(8, 10)}:${rawTime.slice(10, 12)}`;
          if (!latestTimeLabel || formatted > latestTimeLabel) {
            latestTimeLabel = formatted;
          }
        }

        const divRaw = parseFinite(f[64]);
        if (divRaw === null || divRaw < ALL_MARKET_MIN_YIELD_PCT || divRaw > 40) continue;

        const name = (f[1] || meta.n).trim();
        const amtWan = parseFinite(f[37]);
        const turnoverAmount = amtWan !== null ? Math.round((amtWan / 10000) * 100) / 100 : null;
        const volume = parseFinite(f[6]);
        const isSuspended = volume === 0 && (turnoverAmount === null || turnoverAmount <= 0);
        const peRaw = parseFinite(f[39]);
        const pbRaw = parseFinite(f[46]);
        const floatCapRaw = parseFinite(f[44]);
        const capRaw = parseFinite(f[45]);
        const industry = industryMap.items[meta.c]?.i || "—";

        rawHighDiv.push({
          code: meta.c,
          symbol: meta.s,
          name,
          pinyin: MOCK_PINYIN_BY_CODE.get(meta.c.toUpperCase()) ?? meta.s,
          board: meta.b,
          industry,
          latestPrice,
          changeAmount: parseFinite(f[31]),
          changePct: parseFinite(f[32]),
          amplitude: parseFinite(f[43]),
          high52w: null,
          low52w: null,
          turnoverAmount,
          marketCap: capRaw !== null && capRaw > 0 ? capRaw : null,
          floatMarketCap: floatCapRaw !== null && floatCapRaw > 0 ? floatCapRaw : null,
          peTtm: peRaw !== null && peRaw !== 0 ? peRaw : null,
          pb: pbRaw !== null && pbRaw !== 0 ? pbRaw : null,
          turnoverRate: parseFinite(f[38]),
          dividendYield: Math.round(divRaw * 100) / 100,
          roe: null,
          sparkline5d: [],
          isSt: /ST|退/i.test(name),
          isSuspended,
        });
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, batches.length) }, () => worker()));

  // 按股息率降序，优先保留流动性较好的前 200 只全市场高股息标的（避免极小微盘噪音）
  rawHighDiv.sort((a, b) => {
    const capBoostA = (a.marketCap ?? 0) >= 30 ? 1 : 0;
    const capBoostB = (b.marketCap ?? 0) >= 30 ? 1 : 0;
    if (capBoostB !== capBoostA) return capBoostB - capBoostA;
    return (b.dividendYield ?? 0) - (a.dividendYield ?? 0);
  });
  const topCandidates = rawHighDiv.slice(0, ALL_MARKET_MAX_RETURN_COUNT);

  // 并发补齐：东财公开 ROE + 近 5 年分红连续性 + 前 48 只 52 周区间与 5 日走势（均带长缓存）
  const [enriched, histMap] = await Promise.all([
    enrichStocksWithPublicFinancials(topCandidates, { timeoutMs: 3600 }),
    fetchPublicHistoryStats(
      topCandidates.slice(0, 48).map((s) => s.code),
      3500
    ).catch(() => new Map()),
  ]);

  const finalItems = enriched.map((item) => {
    const hist = histMap.get(item.code.toUpperCase());
    if (!hist) return item;
    return {
      ...item,
      high52w: hist.high52w ?? item.high52w,
      low52w: hist.low52w ?? item.low52w,
      sparkline5d: hist.sparkline5d.length > 0 ? hist.sparkline5d : item.sparkline5d,
    };
  });

  const bj = getBeijingClockParts();
  const session = getAShareMarketSessionStatus();
  const response: HighDividendPoolResponse = {
    scope: "all_market",
    items: finalItems,
    meta: {
      source: "public_live",
      requestedMode: "auto",
      asOf: new Date().toISOString(),
      asOfLabel: latestTimeLabel ?? bj.label,
      marketStatusLabel: `${session.isClosed ? "休市复用" : "实时"} · 全市场高股息`,
      fallbackUsed: false,
      fallbackReason: null,
      requestId: null,
      partialNotice: null,
      totalCount: finalItems.length,
      thsEnvConfigured: true,
      latencyMs: Date.now() - startedAt,
      cached: false,
    },
    totalCatalogScanned: totalQuoted,
    roeCoverageCount: finalItems.filter((s) => s.roe !== null).length,
    dividendCoverageCount: finalItems.filter(
      (s) => s.dividendYield !== null && s.dividendYield > 0
    ).length,
  };

  allMarketHighDivCache = {
    response,
    expiresAtMs:
      Date.now() + (session.isClosed ? ALL_MARKET_CLOSED_TTL_MS : ALL_MARKET_TRADING_TTL_MS),
  };

  return response;
}

export async function getHighDividendPool(options?: {
  scope?: HighDividendPoolScope;
  force?: boolean;
}): Promise<HighDividendPoolResponse> {
  const scope: HighDividendPoolScope =
    options?.scope === "all_market" ? "all_market" : "bluechip";

  if (scope === "all_market") {
    if (!options?.force && allMarketHighDivCache && allMarketHighDivCache.expiresAtMs > Date.now()) {
      return {
        ...allMarketHighDivCache.response,
        meta: {
          ...allMarketHighDivCache.response.meta,
          cached: true,
        },
      };
    }
    return scanAllMarketHighDividendPool();
  }

  const snap = await getStocksSnapshot({ mode: "auto", bypassCache: options?.force });
  return {
    scope: "bluechip",
    items: snap.items,
    meta: snap.meta,
    totalCatalogScanned: snap.items.length,
    roeCoverageCount: snap.items.filter((s) => s.roe !== null).length,
    dividendCoverageCount: snap.items.filter(
      (s) => s.dividendYield !== null && s.dividendYield > 0
    ).length,
  };
}
