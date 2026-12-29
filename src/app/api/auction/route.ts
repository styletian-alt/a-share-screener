import { readFile } from "node:fs/promises";
import path from "node:path";
import { NextRequest, NextResponse } from "next/server";
import {
  AUCTION_DECISION_RULES,
  evaluateAuctionDecision,
  parseManualStockCodes,
  round2,
  selectTopNewHighWatchCandidates,
  selectTopRadarWatchCandidates,
  sortAuctionDecisionRows,
  summarizeAuctionDecisions,
  type AuctionApiResponse,
  type AuctionFetchMode,
  type AuctionPoolSource,
  type AuctionSectorStrength,
  type AuctionTabId,
  type AuctionTabPoolMeta,
  type AuctionWatchCandidate,
} from "@/lib/auction-rules";
import {
  FUYAO_DEFAULT_BASE_URL,
  FUYAO_PRICES_SNAPSHOT_PATH,
  readThsServerConfig,
  validateSafeExternalUrlWithDns,
} from "@/lib/data/ths-config";
import { SYSTEM_META } from "@/lib/research/catalog";
import {
  getPrimaryDataFromDailyFile,
  listAvailableScanDates,
  readDailyScanFile,
  type ScanSlotId,
} from "@/lib/research/daily-scan-store";
import { getAShareMarketSessionStatus } from "@/lib/research/full-market-guard";
import {
  readLatestFullMarketDiscovery,
  type FullMarketDiscoveryReport,
} from "@/lib/research/full-market-scanner";
import type { NewHighAuditReport } from "@/lib/research/new-high-engine";
import { readNewHighAuditSnapshot } from "@/lib/research/new-high-store";
import type {
  LiveRecommendationItem,
  MultiSystemRecommendationsResponse,
} from "@/lib/research/recommendation-engine";
import type { SystemId } from "@/lib/research/types";
import { isSupabaseServerPersistenceConfigured, supabaseRestSelect } from "@/lib/supabase/server";
import { getBeijingClockParts } from "@/lib/time/beijing";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 15;

interface TabPoolBundle {
  candidates: AuctionWatchCandidate[];
  meta: AuctionTabPoolMeta;
  truncated: boolean;
}

interface AllTabsPoolsCacheEntry {
  expiresAtMs: number;
  pools: Record<AuctionTabId, TabPoolBundle>;
}

// 仅缓存 T0 扫描快照解析出的候选池（30 秒），9:25 实时竞价行情每次强制现拉（cache: no-store）
const CANDIDATE_POOL_CACHE_TTL_MS = 30_000;
let candidatePoolsCache: AllTabsPoolsCacheEntry | null = null;

interface LiveAuctionQuote {
  code: string;
  name: string;
  lastPrice: number | null;
  prevClose: number | null;
  openPrice: number | null;
  lowPrice: number | null;
  bid1Price: number | null;
  ask1VolumeLots: number | null;
  limitUpPrice: number | null;
  limitDownPrice: number | null;
  volumeLots: number | null;
  amountWan: number | null;
  isSuspended: boolean;
  quoteTime: string | null;
  source: "tencent_live" | "hithink_fuyao";
}

interface IndustryCatalogCache {
  industryByCode: Map<string, string>;
  peersByIndustry: Map<string, string[]>;
}

let industryCatalogPromise: Promise<IndustryCatalogCache> | null = null;

async function loadIndustryCatalog(): Promise<IndustryCatalogCache> {
  if (industryCatalogPromise) return industryCatalogPromise;
  industryCatalogPromise = (async () => {
    const industryByCode = new Map<string, string>();
    const peersByIndustry = new Map<string, string[]>();
    try {
      const filePath = path.join(process.cwd(), "data", "research", "a-share-industry-map.json");
      const raw = await readFile(filePath, "utf-8");
      const parsed = JSON.parse(raw) as {
        items?: Record<string, { i?: string; l?: string }>;
      };
      for (const [code, meta] of Object.entries(parsed.items ?? {})) {
        const ind = (meta?.i ?? "").trim();
        if (!ind) continue;
        const upper = code.toUpperCase();
        industryByCode.set(upper, ind);
        const list = peersByIndustry.get(ind) ?? [];
        // 优先收集沪深主流板代表股用于快速板块竞价强度估算
        if (list.length < 12 && !upper.endsWith(".BJ")) {
          list.push(upper);
          peersByIndustry.set(ind, list);
        }
      }
    } catch {
      // 行业映射表缺失时降级返回空映射，板块竞价强度标注「暂不可用」
    }
    return { industryByCode, peersByIndustry };
  })();
  return industryCatalogPromise;
}

function toFiniteNum(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string") {
    const cleaned = raw.trim();
    if (!cleaned || cleaned === "--" || cleaned === "-") return null;
    const n = Number(cleaned);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function toQtSymbol(code: string): string {
  const [sym, market] = code.toUpperCase().split(".");
  if (market === "SH") return `sh${sym}`;
  if (market === "BJ") return `bj${sym}`;
  return `sz${sym}`;
}

function formatQtTimestamp(raw: string): string | null {
  const s = raw.trim();
  if (s.length >= 14) {
    return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)} ${s.slice(8, 10)}:${s.slice(10, 12)}:${s.slice(12, 14)}`;
  }
  if (s.length >= 12) {
    return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)} ${s.slice(8, 10)}:${s.slice(10, 12)}`;
  }
  return null;
}

// ============================================================================
// 一、三大分页数据源加载器（均严守单分页 <= 10 只与风控排雷一票否决）
// ============================================================================

/**
 * 分页 1：四大投研（正式建议）
 * 数据源：public.daily_scan_snapshots 最新主槽位（降级本地 daily-scans/*.json）
 */
async function loadResearchTabPool(timeoutMs: number): Promise<TabPoolBundle> {
  interface SnapshotRow {
    scan_date: string;
    slot: ScanSlotId;
    saved_at: string;
    payload_json: MultiSystemRecommendationsResponse;
  }

  let payload: MultiSystemRecommendationsResponse | null = null;
  let snapshotDate: string | null = null;
  let snapshotSlot: ScanSlotId | null = null;

  if (isSupabaseServerPersistenceConfigured()) {
    const rows = await supabaseRestSelect<SnapshotRow>(
      "daily_scan_snapshots",
      "select=scan_date,slot,saved_at,payload_json&order=scan_date.desc,saved_at.desc&limit=6",
      Math.min(timeoutMs, 2400)
    );
    if (rows && rows.length > 0) {
      const latestDate = rows[0].scan_date.slice(0, 10);
      const sameDateRows = rows.filter((r) => r.scan_date.slice(0, 10) === latestDate);
      const slotPrio: Record<string, number> = { "21:00": 3, "18:00": 2, manual: 1 };
      sameDateRows.sort((a, b) => (slotPrio[b.slot] ?? 0) - (slotPrio[a.slot] ?? 0));
      const picked = sameDateRows[0];
      if (picked?.payload_json) {
        payload = picked.payload_json;
        snapshotDate = latestDate;
        snapshotSlot = picked.slot;
      }
    }
  }

  if (!payload) {
    const dates = await listAvailableScanDates();
    if (dates.length > 0) {
      const file = await readDailyScanFile(dates[0].date);
      const primary = file ? getPrimaryDataFromDailyFile(file) : null;
      if (primary?.record?.data) {
        payload = primary.record.data;
        snapshotDate = dates[0].date;
        snapshotSlot = primary.slot;
      }
    }
  }

  const criteria = "daily_scan_snapshots 最新主槽位正式建议（排除风控撤销），按正式池/共振/评分降序取前 10 只";
  if (!payload?.groups) {
    return {
      candidates: [],
      truncated: false,
      meta: {
        tabId: "research",
        snapshotDate,
        snapshotSlotOrVersion: snapshotSlot,
        cappedCount: 0,
        totalEligible: 0,
        hasSnapshot: false,
        filterCriteriaNote: criteria,
      },
    };
  }

  const systemOrder: SystemId[] = ["short-term", "chinext-20cm", "ai-industry", "value-reval"];
  const byCode = new Map<string, AuctionWatchCandidate & { poolRank: number }>();

  const ingest = (sid: SystemId, item: LiveRecommendationItem) => {
    const code = String(item?.code ?? "").trim().toUpperCase();
    if (!/^\d{6}\.(SH|SZ|BJ)$/.test(code)) return;
    if (
      item.tradePlanRevoked === true ||
      item.pool === "eliminated" ||
      item.riskSourceStatus === "risk_vetoed" ||
      item.positionRiskFactor === 0
    ) {
      return;
    }

    const strategyTitle = SYSTEM_META[sid]?.shortTitle || item.systemTitle || sid;
    const poolRank = item.pool === "formal" ? 2 : item.pool === "conditional" ? 1 : 0;
    const existing = byCode.get(code);

    if (!existing) {
      byCode.set(code, {
        code,
        name: String(item.name ?? code).trim(),
        strategyLabels: [strategyTitle],
        matchedModel: item.matchedModel ?? null,
        pool: item.pool ?? "formal",
        score: typeof item.score === "number" && Number.isFinite(item.score) ? item.score : null,
        t0ChangePct:
          typeof item.changePct === "number" && Number.isFinite(item.changePct)
            ? item.changePct
            : null,
        sectorHint: item.sector ?? null,
        poolRank,
      });
    } else {
      if (!existing.strategyLabels.includes(strategyTitle)) {
        existing.strategyLabels.push(strategyTitle);
      }
      if (poolRank > existing.poolRank) {
        existing.poolRank = poolRank;
        existing.pool = item.pool ?? existing.pool;
      }
      if (
        typeof item.score === "number" &&
        Number.isFinite(item.score) &&
        (existing.score === null || item.score > existing.score)
      ) {
        existing.score = item.score;
      }
    }
  };

  for (const sid of systemOrder) {
    const grp = payload.groups[sid];
    for (const item of grp?.items ?? []) {
      ingest(sid, item);
    }
  }

  const sortedAll = Array.from(byCode.values()).sort((a, b) => {
    if (a.poolRank !== b.poolRank) return b.poolRank - a.poolRank;
    if (a.strategyLabels.length !== b.strategyLabels.length) {
      return b.strategyLabels.length - a.strategyLabels.length;
    }
    return (b.score ?? 0) - (a.score ?? 0);
  });

  const maxSize = AUCTION_DECISION_RULES.MAX_WATCHLIST_SIZE;
  const sliced = sortedAll.slice(0, maxSize).map(({ poolRank: _omit, ...rest }) => {
    void _omit;
    return rest;
  });

  return {
    candidates: sliced,
    truncated: sortedAll.length > maxSize,
    meta: {
      tabId: "research",
      snapshotDate,
      snapshotSlotOrVersion: snapshotSlot,
      cappedCount: sliced.length,
      totalEligible: sortedAll.length,
      hasSnapshot: true,
      filterCriteriaNote: criteria,
    },
  };
}

/**
 * 分页 2：全市场雷达（优质精选）
 * 数据源：public.market_discovery_snapshots 最新快照（降级本地 market-discovery/*.json）
 * 筛选：三路优质候选（catalystDarkHorses / shortTermBreakouts / valueInflectionScreen）
 *       强制排除 riskMineBlacklist，按多路共振与量化流动性/催化评分降序取前 10 只。
 */
async function loadRadarTabPool(timeoutMs: number): Promise<TabPoolBundle> {
  interface DiscoveryRow {
    scan_date: string;
    saved_at: string | null;
    payload_json: FullMarketDiscoveryReport;
  }

  let report: FullMarketDiscoveryReport | null = null;
  let snapshotDate: string | null = null;
  let snapshotVersion: string | null = null;

  if (isSupabaseServerPersistenceConfigured()) {
    const rows = await supabaseRestSelect<DiscoveryRow>(
      "market_discovery_snapshots",
      "select=scan_date,saved_at,payload_json&total_scanned=gt.0&order=scan_date.desc,saved_at.desc&limit=1",
      Math.min(timeoutMs, 2400)
    );
    if (rows && rows.length > 0 && rows[0]?.payload_json) {
      report = rows[0].payload_json;
      snapshotDate = rows[0].scan_date.slice(0, 10);
      snapshotVersion = report.versionId || rows[0].saved_at || null;
    }
  }

  if (!report) {
    try {
      const localLatest = await readLatestFullMarketDiscovery();
      if (localLatest) {
        report = localLatest;
        snapshotDate = localLatest.scanDate;
        snapshotVersion = localLatest.versionId || localLatest.generatedAt || null;
      }
    } catch {
      // 忽略本地降级读取异常
    }
  }

  const criteria =
    "market_discovery_snapshots 三路候选（公告催化黑马 / 资金突破先锋 / 低估值右侧企稳），剔除 riskMineBlacklist 后按共振与综合分取前 10 只";

  if (!report) {
    return {
      candidates: [],
      truncated: false,
      meta: {
        tabId: "radar",
        snapshotDate,
        snapshotSlotOrVersion: snapshotVersion,
        cappedCount: 0,
        totalEligible: 0,
        hasSnapshot: false,
        filterCriteriaNote: criteria,
      },
    };
  }

  const selected = selectTopRadarWatchCandidates({
    catalystDarkHorses: report.catalystDarkHorses,
    shortTermBreakouts: report.shortTermBreakouts,
    valueInflectionScreen: report.valueInflectionScreen,
    riskBlacklistCodes: (report.riskMineBlacklist ?? []).map((e) => e.code),
    maxCount: AUCTION_DECISION_RULES.MAX_WATCHLIST_SIZE,
  });

  return {
    candidates: selected.candidates,
    truncated: selected.truncated,
    meta: {
      tabId: "radar",
      snapshotDate,
      snapshotSlotOrVersion: snapshotVersion ? snapshotVersion.slice(11, 16) || snapshotVersion : null,
      cappedCount: selected.candidates.length,
      totalEligible: selected.totalEligible,
      hasSnapshot: true,
      filterCriteriaNote: criteria,
    },
  };
}

/**
 * 分页 3：新高审计（突破优选）
 * 数据源：public.new_high_audit_snapshots 最新完整快照（降级本地 new-high-snapshots/*.json）
 * 筛选：byStrictness.standard 下 formalPlan3Signals / formalPlan2Signals / resonanceLeaderSignals，
 *       严守 poolStatus === "formal" && riskStatus === "verified_clean"，按 compositeScore 降序取前 10 只。
 */
async function loadNewHighTabPool(timeoutMs: number): Promise<TabPoolBundle> {
  interface NewHighRow {
    scan_date: string;
    version_id: string;
    scan_status: "complete" | "incomplete";
    payload_json: NewHighAuditReport;
  }

  let report: NewHighAuditReport | null = null;
  let snapshotDate: string | null = null;
  let versionLabel: string | null = null;

  if (isSupabaseServerPersistenceConfigured()) {
    // 优先读取最新完整快照，若无完整快照再读最新快照
    const completeRows = await supabaseRestSelect<NewHighRow>(
      "new_high_audit_snapshots",
      "select=scan_date,version_id,scan_status,payload_json&scan_status=eq.complete&order=scan_date.desc,saved_at.desc&limit=1",
      Math.min(timeoutMs, 2400)
    );
    const chosen =
      completeRows && completeRows.length > 0
        ? completeRows[0]
        : (
            await supabaseRestSelect<NewHighRow>(
              "new_high_audit_snapshots",
              "select=scan_date,version_id,scan_status,payload_json&order=scan_date.desc,saved_at.desc&limit=1",
              Math.min(timeoutMs, 2000)
            )
          )?.[0];

    if (chosen?.payload_json) {
      report = chosen.payload_json;
      snapshotDate = chosen.scan_date.slice(0, 10);
      versionLabel = chosen.scan_status === "complete" ? "完整标准版" : "部分快照";
    }
  }

  if (!report) {
    try {
      const loaded = await readNewHighAuditSnapshot();
      if (loaded.report) {
        report = loaded.report;
        snapshotDate = loaded.report.asOfDate;
        versionLabel = loaded.integrity?.isComplete ? "完整标准版" : "本地快照";
      }
    } catch {
      // 忽略本地降级读取异常
    }
  }

  const criteria =
    "new_high_audit_snapshots 最新完整快照标准池（方案三/方案二/行业共振标杆），严守 formal + verified_clean 按综合评分降序取前 10 只";

  if (!report) {
    return {
      candidates: [],
      truncated: false,
      meta: {
        tabId: "new-high",
        snapshotDate,
        snapshotSlotOrVersion: versionLabel,
        cappedCount: 0,
        totalEligible: 0,
        hasSnapshot: false,
        filterCriteriaNote: criteria,
      },
    };
  }

  const std = report.byStrictness?.standard;
  const riskVetoedCodes = [
    ...(std?.riskVetoedSignals ?? []),
    ...(report.riskVetoedSignals ?? []),
  ].map((c) => c.code);

  const selected = selectTopNewHighWatchCandidates({
    formalPlan3Signals: std?.formalPlan3Signals ?? report.formalPlan3Signals,
    formalPlan2Signals: std?.formalPlan2Signals ?? report.formalPlan2Signals,
    resonanceLeaderSignals: std?.resonanceLeaderSignals ?? report.resonanceLeaderSignals,
    riskVetoedCodes,
    maxCount: AUCTION_DECISION_RULES.MAX_WATCHLIST_SIZE,
  });

  return {
    candidates: selected.candidates,
    truncated: selected.truncated,
    meta: {
      tabId: "new-high",
      snapshotDate,
      snapshotSlotOrVersion: versionLabel,
      cappedCount: selected.candidates.length,
      totalEligible: selected.totalEligible,
      hasSnapshot: true,
      filterCriteriaNote: criteria,
    },
  };
}

/**
 * 并发加载三个分页的候选池（单个分页失败独立降级为空池，绝不阻塞主分页），30 秒内切分页零数据库等待。
 */
async function loadAllTabPools(
  timeoutMs: number,
  forceRefreshPools = false
): Promise<Record<AuctionTabId, TabPoolBundle>> {
  const nowMs = Date.now();
  if (!forceRefreshPools && candidatePoolsCache && candidatePoolsCache.expiresAtMs > nowMs) {
    return candidatePoolsCache.pools;
  }

  const safeLoad = async (
    tabId: AuctionTabId,
    fn: () => Promise<TabPoolBundle>
  ): Promise<TabPoolBundle> => {
    try {
      return await fn();
    } catch {
      return {
        candidates: [],
        truncated: false,
        meta: {
          tabId,
          snapshotDate: null,
          snapshotSlotOrVersion: null,
          cappedCount: 0,
          totalEligible: 0,
          hasSnapshot: false,
          filterCriteriaNote: "快照读取异常，请稍后重试",
        },
      };
    }
  };

  const [research, radar, newHigh] = await Promise.all([
    safeLoad("research", () => loadResearchTabPool(timeoutMs)),
    safeLoad("radar", () => loadRadarTabPool(timeoutMs)),
    safeLoad("new-high", () => loadNewHighTabPool(timeoutMs)),
  ]);

  const pools: Record<AuctionTabId, TabPoolBundle> = {
    research,
    radar,
    "new-high": newHigh,
  };

  // 只要至少一个分页读到了快照才写入短缓存，避免全空失败被缓存
  if (research.meta.hasSnapshot || radar.meta.hasSnapshot || newHigh.meta.hasSnapshot) {
    candidatePoolsCache = {
      expiresAtMs: nowMs + CANDIDATE_POOL_CACHE_TTL_MS,
      pools,
    };
  }

  return pools;
}

// ============================================================================
// 二、实时竞价行情抓取（腾讯主源 + 同花顺备源，4.5s 硬超时）
// ============================================================================

async function fetchTencentAuctionQuotes(
  codes: string[],
  timeoutMs: number
): Promise<{ quotes: Map<string, LiveAuctionQuote>; rateLimited: boolean }> {
  const quotes = new Map<string, LiveAuctionQuote>();
  if (codes.length === 0) return { quotes, rateLimited: false };

  const codeBySymbol = new Map<string, string>();
  for (const c of codes) {
    codeBySymbol.set(c.split(".")[0], c.toUpperCase());
  }

  const query = codes.map(toQtSymbol).join(",");
  const res = await fetch(`https://qt.gtimg.cn/q=${query}`, {
    method: "GET",
    cache: "no-store",
    headers: { "User-Agent": "Mozilla/5.0" },
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (res.status === 429) {
    return { quotes, rateLimited: true };
  }
  if (!res.ok) {
    throw new Error(`实时行情网关 HTTP ${res.status}`);
  }

  const buf = await res.arrayBuffer();
  const text = new TextDecoder("gbk").decode(buf);

  for (const line of text.split(";")) {
    const eqIdx = line.indexOf("=");
    if (eqIdx < 0) continue;
    const body = line.slice(eqIdx + 1).trim().replace(/^"|"$/g, "");
    const parts = body.split("~");
    if (parts.length < 49) continue;

    const sym = (parts[2] ?? "").trim();
    const code = codeBySymbol.get(sym);
    if (!code) continue;

    const name = (parts[1] ?? "").trim() || sym;
    const lastPrice = toFiniteNum(parts[3]);
    const prevClose = toFiniteNum(parts[4]);
    const openPrice = toFiniteNum(parts[5]);
    const volumeLots = toFiniteNum(parts[6]);
    const bid1Price = toFiniteNum(parts[9]);
    const ask1VolumeLots = toFiniteNum(parts[20]);
    const quoteTime = formatQtTimestamp(parts[30] ?? "");
    const lowPrice = toFiniteNum(parts[34]);
    const amountWan = toFiniteNum(parts[37]);
    const limitUpPrice = toFiniteNum(parts[47]);
    const limitDownPrice = toFiniteNum(parts[48]);

    const isSuspended =
      (openPrice === null || openPrice <= 0) &&
      (volumeLots === null || volumeLots <= 0) &&
      (amountWan === null || amountWan <= 0) &&
      (bid1Price === null || bid1Price <= 0);

    quotes.set(code, {
      code,
      name,
      lastPrice: lastPrice !== null && lastPrice > 0 ? lastPrice : null,
      prevClose: prevClose !== null && prevClose > 0 ? prevClose : null,
      openPrice: openPrice !== null && openPrice > 0 ? openPrice : null,
      lowPrice: lowPrice !== null && lowPrice > 0 ? lowPrice : null,
      bid1Price: bid1Price !== null && bid1Price > 0 ? bid1Price : null,
      ask1VolumeLots: ask1VolumeLots !== null && ask1VolumeLots >= 0 ? ask1VolumeLots : null,
      limitUpPrice: limitUpPrice !== null && limitUpPrice > 0 ? limitUpPrice : null,
      limitDownPrice: limitDownPrice !== null && limitDownPrice > 0 ? limitDownPrice : null,
      volumeLots: volumeLots !== null && volumeLots > 0 ? volumeLots : null,
      amountWan: amountWan !== null && amountWan > 0 ? amountWan : null,
      isSuspended,
      quoteTime,
      source: "tencent_live",
    });
  }

  return { quotes, rateLimited: false };
}

async function fetchHithinkAuctionFallback(
  codes: string[],
  timeoutMs: number
): Promise<{ quotes: Map<string, LiveAuctionQuote>; rateLimited: boolean }> {
  const quotes = new Map<string, LiveAuctionQuote>();
  const cfg = readThsServerConfig();
  if (!cfg.apiToken || codes.length === 0 || timeoutMs < 800) {
    return { quotes, rateLimited: false };
  }

  const baseUrl = cfg.baseUrl || FUYAO_DEFAULT_BASE_URL;
  const check = await validateSafeExternalUrlWithDns(
    `${baseUrl}${FUYAO_PRICES_SNAPSHOT_PATH}`,
    {
      allowedPatterns: cfg.allowedHostPatterns,
      enforceAllowlist: !cfg.allowCustomHost,
    }
  );
  if (!check.ok) return { quotes, rateLimited: false };

  const url = new URL(check.url.toString());
  url.searchParams.set("thscodes", codes.join(","));

  const res = await fetch(url.toString(), {
    method: "GET",
    headers: { Accept: "application/json", "X-api-key": cfg.apiToken },
    redirect: "error",
    cache: "no-store",
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (res.status === 429) return { quotes, rateLimited: true };
  if (!res.ok) return { quotes, rateLimited: false };

  const json = (await res.json()) as {
    code?: number;
    data?: {
      item?: Array<{
        thscode?: string;
        last_price?: number | null;
        prev_price?: number | null;
        open_price?: number | null;
        low_price?: number | null;
        volume?: number | null;
        turnover?: number | null;
      }>;
    };
  };
  if (json.code === 4001) return { quotes, rateLimited: true };
  if (json.code !== 0) return { quotes, rateLimited: false };

  for (const item of json.data?.item ?? []) {
    const code = String(item.thscode ?? "").trim().toUpperCase();
    if (!code) continue;
    const openPrice = toFiniteNum(item.open_price);
    const lastPrice = toFiniteNum(item.last_price);
    const prevClose = toFiniteNum(item.prev_price);
    const lowPrice = toFiniteNum(item.low_price);
    const volumeShares = toFiniteNum(item.volume);
    const turnoverYuan = toFiniteNum(item.turnover);

    quotes.set(code, {
      code,
      name: code.split(".")[0],
      lastPrice: lastPrice !== null && lastPrice > 0 ? lastPrice : null,
      prevClose: prevClose !== null && prevClose > 0 ? prevClose : null,
      openPrice: openPrice !== null && openPrice > 0 ? openPrice : null,
      lowPrice: lowPrice !== null && lowPrice > 0 ? lowPrice : null,
      bid1Price: null,
      ask1VolumeLots: null,
      limitUpPrice: null,
      limitDownPrice: null,
      volumeLots: volumeShares !== null && volumeShares > 0 ? Math.round(volumeShares / 100) : null,
      amountWan: turnoverYuan !== null && turnoverYuan > 0 ? round2(turnoverYuan / 10_000) : null,
      isSuspended:
        (openPrice === null || openPrice <= 0) && (volumeShares === null || volumeShares <= 0),
      quoteTime: null,
      source: "hithink_fuyao",
    });
  }

  return { quotes, rateLimited: false };
}

function buildSectorStrengthMap(
  industryNames: string[],
  peersByIndustry: Map<string, string[]>,
  quotes: Map<string, LiveAuctionQuote>
): Map<string, AuctionSectorStrength> {
  const out = new Map<string, AuctionSectorStrength>();

  for (const ind of industryNames) {
    const peers = peersByIndustry.get(ind) ?? [];
    const openPcts: number[] = [];
    for (const peerCode of peers) {
      const q = quotes.get(peerCode);
      if (!q || q.prevClose === null || q.prevClose <= 0) continue;
      const px = q.openPrice ?? q.bid1Price ?? q.lastPrice;
      if (px === null || px <= 0) continue;
      openPcts.push(((px - q.prevClose) / q.prevClose) * 100);
    }
    if (openPcts.length < 3) continue;
    const avgChangePct = round2(openPcts.reduce((a, b) => a + b, 0) / openPcts.length);
    const upCount = openPcts.filter((p) => p > 0).length;
    const strengthLabel: AuctionSectorStrength["strengthLabel"] =
      avgChangePct >= 1.0
        ? "强势共振"
        : avgChangePct >= 0.2
        ? "温和偏强"
        : avgChangePct >= -0.5
        ? "中性分化"
        : "偏弱承压";

    out.set(ind, {
      industryName: ind,
      avgChangePct,
      upCount,
      sampleCount: openPcts.length,
      strengthLabel,
    });
  }

  return out;
}

function isAbortTimeoutError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return (
    err.name === "TimeoutError" ||
    err.name === "AbortError" ||
    /timeout|aborted/i.test(err.message)
  );
}

function parseTabParam(raw: string | null): AuctionTabId {
  const v = (raw ?? "").trim().toLowerCase();
  if (v === "radar") return "radar";
  if (v === "new-high") return "new-high";
  return "research";
}

function emptyTabMetaMap(): Record<AuctionTabId, AuctionTabPoolMeta> {
  return {
    research: {
      tabId: "research",
      snapshotDate: null,
      snapshotSlotOrVersion: null,
      cappedCount: 0,
      totalEligible: 0,
      hasSnapshot: false,
      filterCriteriaNote: "",
    },
    radar: {
      tabId: "radar",
      snapshotDate: null,
      snapshotSlotOrVersion: null,
      cappedCount: 0,
      totalEligible: 0,
      hasSnapshot: false,
      filterCriteriaNote: "",
    },
    "new-high": {
      tabId: "new-high",
      snapshotDate: null,
      snapshotSlotOrVersion: null,
      cappedCount: 0,
      totalEligible: 0,
      hasSnapshot: false,
      filterCriteriaNote: "",
    },
  };
}

/**
 * GET /api/auction?tab=research|radar|new-high&mode=live|replay&symbols=...
 * 9:25 瞬时竞价决断引擎（三大分页共享同一套硬规则与 4.5s 超时 Fail-Closed 保护，单分页限额 <= 10 只）
 */
export async function GET(request: NextRequest) {
  const startedAt = Date.now();
  const timeoutBudgetMs = AUCTION_DECISION_RULES.FETCH_TIMEOUT_MS;
  const now = new Date();
  const bj = getBeijingClockParts(now);
  const session = getAShareMarketSessionStatus(now);
  const isAuctionWindow =
    !session.isClosed && bj.minutesOfDay >= 9 * 60 + 15 && bj.minutesOfDay <= 9 * 60 + 30;

  const tab = parseTabParam(request.nextUrl.searchParams.get("tab"));
  const modeParam = (request.nextUrl.searchParams.get("mode") ?? "live").trim().toLowerCase();
  const mode: AuctionFetchMode = modeParam === "replay" ? "replay" : "live";
  const isTestMode = mode === "replay";
  const rawSymbols = (request.nextUrl.searchParams.get("symbols") ?? "").trim();
  const poolSource: AuctionPoolSource = rawSymbols.length > 0 ? "manual" : "snapshot";
  const forceRefreshPools = request.nextUrl.searchParams.get("refreshPools") === "true";

  const baseMeta = {
    tab,
    mode,
    poolSource,
    isTestMode,
    testModeLabel: isTestMode ? "TEST_MODE / 非交易时段演示数据" : null,
    fetchedAt: now.toISOString(),
    fetchedAtBeijing: `${bj.dateStr} ${String(bj.hour).padStart(2, "0")}:${String(bj.minute).padStart(2, "0")}:${String(bj.second).padStart(2, "0")}`,
    timeoutBudgetMs,
    marketSessionLabel: session.sessionLabel,
    isTradingSession: !session.isClosed,
    isAuctionWindow,
    rules: AUCTION_DECISION_RULES,
  };

  try {
    const [industryCatalog, allPools] = await Promise.all([
      loadIndustryCatalog(),
      loadAllTabPools(timeoutBudgetMs, forceRefreshPools),
    ]);

    const tabCounts: Record<AuctionTabId, number> = {
      research: allPools.research.meta.cappedCount,
      radar: allPools.radar.meta.cappedCount,
      "new-high": allPools["new-high"].meta.cappedCount,
    };
    const tabMeta: Record<AuctionTabId, AuctionTabPoolMeta> = {
      research: allPools.research.meta,
      radar: allPools.radar.meta,
      "new-high": allPools["new-high"].meta,
    };

    let candidates: AuctionWatchCandidate[] = [];
    let snapshotDate: string | null = null;
    let snapshotSlot: string | null = null;
    let snapshotTotalEligible = 0;
    let truncatedByLimit = false;
    let invalidInputCodes: string[] = [];

    if (poolSource === "manual") {
      const parsed = parseManualStockCodes(rawSymbols, AUCTION_DECISION_RULES.MAX_WATCHLIST_SIZE);
      invalidInputCodes = parsed.invalidTokens;
      truncatedByLimit = parsed.truncated;
      snapshotTotalEligible = parsed.codes.length;
      candidates = parsed.codes.map((code) => ({
        code,
        name: code.split(".")[0],
        strategyLabels: ["手动覆盖"],
        matchedModel: null,
        pool: "manual",
        score: null,
        t0ChangePct: null,
        sectorHint: industryCatalog.industryByCode.get(code) ?? null,
      }));
    } else {
      const activePool = allPools[tab];
      candidates = activePool.candidates;
      snapshotDate = activePool.meta.snapshotDate;
      snapshotSlot = activePool.meta.snapshotSlotOrVersion;
      snapshotTotalEligible = activePool.meta.totalEligible;
      truncatedByLimit = activePool.truncated;
    }

    if (candidates.length === 0) {
      const emptyResp: AuctionApiResponse = {
        ...baseMeta,
        ok: true,
        timedOut: false,
        errorCode: "EMPTY_POOL",
        errorMessage:
          poolSource === "manual"
            ? "未解析到有效的 6 位 A 股代码（示例：300454.SZ, 603005.SH）"
            : "暂无最新优质标的 / 请先执行对应模块扫描",
        latencyMs: Date.now() - startedAt,
        dataSourceLabel: "无拉取目标",
        snapshotDate,
        snapshotSlot,
        snapshotTotalEligible,
        truncatedByLimit,
        invalidInputCodes,
        tabCounts,
        tabMeta,
        summary: { total: 0, buyReadyCount: 0, abortCount: 0, waitPullbackCount: 0 },
        rows: [],
      };
      return NextResponse.json(emptyResp, { headers: { "Cache-Control": "no-store" } });
    }

    // 仅拉取当前激活分页的 <=10 只标的 + 对应申万同板块代表股（总计 <=46 只，单请求 ~150ms）
    const targetCodes = candidates.map((c) => c.code);
    const neededIndustries = new Set<string>();
    const peerCodesSet = new Set<string>();

    for (const c of candidates) {
      const ind = industryCatalog.industryByCode.get(c.code);
      if (!ind) continue;
      neededIndustries.add(ind);
      const peers = industryCatalog.peersByIndustry.get(ind) ?? [];
      for (const peer of peers.slice(0, 5)) {
        if (peerCodesSet.size < 36) peerCodesSet.add(peer);
      }
    }

    const allFetchCodes = Array.from(new Set([...targetCodes, ...peerCodesSet]));
    const remainingBudgetMs = Math.max(1200, timeoutBudgetMs - (Date.now() - startedAt));

    let quotes = new Map<string, LiveAuctionQuote>();
    let dataSourceLabel = "腾讯实时竞价网关";
    let rateLimited = false;

    try {
      const primaryRes = await fetchTencentAuctionQuotes(allFetchCodes, remainingBudgetMs);
      quotes = primaryRes.quotes;
      rateLimited = primaryRes.rateLimited;
    } catch (primaryErr) {
      const leftMs = timeoutBudgetMs - (Date.now() - startedAt);
      if (leftMs >= 1000) {
        const fallbackRes = await fetchHithinkAuctionFallback(targetCodes, leftMs);
        if (fallbackRes.quotes.size > 0) {
          quotes = fallbackRes.quotes;
          dataSourceLabel = "同花顺官方快照（备源）";
          rateLimited = fallbackRes.rateLimited;
        } else {
          throw primaryErr;
        }
      } else {
        throw primaryErr;
      }
    }

    if (rateLimited && quotes.size === 0) {
      const rateLimitResp: AuctionApiResponse = {
        ...baseMeta,
        ok: false,
        timedOut: false,
        errorCode: "UPSTREAM_RATE_LIMITED",
        errorMessage: "UPSTREAM_RATE_LIMITED / 行情接口限流，请稍后重试或人工盯盘",
        latencyMs: Date.now() - startedAt,
        dataSourceLabel,
        snapshotDate,
        snapshotSlot,
        snapshotTotalEligible,
        truncatedByLimit,
        invalidInputCodes,
        tabCounts,
        tabMeta,
        summary: { total: candidates.length, buyReadyCount: 0, abortCount: 0, waitPullbackCount: 0 },
        rows: [],
      };
      return NextResponse.json(rateLimitResp, { headers: { "Cache-Control": "no-store" } });
    }

    const sectorStrengthMap = buildSectorStrengthMap(
      Array.from(neededIndustries),
      industryCatalog.peersByIndustry,
      quotes
    );

    const amountScopeLabel = isTestMode
      ? "回放全天额"
      : isAuctionWindow
      ? "9:25竞价额"
      : session.isClosed
      ? "最近收盘额"
      : "当日累计额";

    const evaluatedRows = candidates.map((cand) => {
      const q = quotes.get(cand.code);
      const ind = industryCatalog.industryByCode.get(cand.code);
      const sectorStrength = ind ? sectorStrengthMap.get(ind) ?? null : null;

      const auctionPrice = q
        ? isTestMode
          ? q.openPrice ?? q.lastPrice
          : q.openPrice ?? q.bid1Price ?? q.lastPrice
        : null;

      return evaluateAuctionDecision({
        code: cand.code,
        name: q?.name && q.name !== cand.code.split(".")[0] ? q.name : cand.name,
        strategyLabels: cand.strategyLabels,
        prevClose: q?.prevClose ?? null,
        auctionPrice,
        limitUpPrice: q?.limitUpPrice ?? null,
        limitDownPrice: q?.limitDownPrice ?? null,
        lowPrice: isTestMode ? q?.lowPrice ?? null : isAuctionWindow ? null : q?.lowPrice ?? null,
        ask1VolumeLots: q?.ask1VolumeLots ?? null,
        auctionAmountWan: q?.amountWan ?? null,
        auctionVolumeLots: q?.volumeLots ?? null,
        amountScopeLabel,
        isSuspended: q?.isSuspended ?? false,
        t0ChangePct: cand.t0ChangePct,
        sectorStrength,
        matchedModel: cand.matchedModel,
        pool: cand.pool,
        score: cand.score,
        quoteTime: q?.quoteTime ?? null,
      });
    });

    const sortedRows = sortAuctionDecisionRows(evaluatedRows);
    const summary = summarizeAuctionDecisions(sortedRows);

    const responsePayload: AuctionApiResponse = {
      ...baseMeta,
      ok: true,
      timedOut: false,
      errorCode: null,
      errorMessage: null,
      latencyMs: Date.now() - startedAt,
      dataSourceLabel: isTestMode ? `${dataSourceLabel}（最近交易日真实开盘回放）` : dataSourceLabel,
      snapshotDate,
      snapshotSlot,
      snapshotTotalEligible,
      truncatedByLimit,
      invalidInputCodes,
      tabCounts,
      tabMeta,
      summary,
      rows: sortedRows,
    };

    return NextResponse.json(responsePayload, {
      headers: { "Cache-Control": "no-store" },
    });
  } catch (err) {
    const timedOut = isAbortTimeoutError(err);
    const failClosedResp: AuctionApiResponse = {
      ...baseMeta,
      ok: false,
      timedOut,
      errorCode: timedOut ? "DATA_TIMEOUT" : "UPSTREAM_ERROR",
      errorMessage: timedOut
        ? "DATA_TIMEOUT / 请人工盯盘（行情拉取超过 4.5 秒阈值，已按 Fail-Closed 熔断保护）"
        : `DATA_TIMEOUT / 请人工盯盘（${err instanceof Error ? err.message : "上游行情异常"}）`,
      latencyMs: Date.now() - startedAt,
      dataSourceLabel: "上游异常/超时",
      snapshotDate: null,
      snapshotSlot: null,
      snapshotTotalEligible: 0,
      truncatedByLimit: false,
      invalidInputCodes: [],
      tabCounts: { research: 0, radar: 0, "new-high": 0 },
      tabMeta: emptyTabMetaMap(),
      summary: { total: 0, buyReadyCount: 0, abortCount: 0, waitPullbackCount: 0 },
      rows: [],
    };
    return NextResponse.json(failClosedResp, {
      status: timedOut ? 504 : 502,
      headers: { "Cache-Control": "no-store" },
    });
  }
}
