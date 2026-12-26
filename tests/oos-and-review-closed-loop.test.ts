import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import type { StockItem } from "@/lib/data/types";
import { getStocksSnapshot, mapRawItemToStock } from "@/lib/data/ths-adapter";
import { supabaseRestSelectAll } from "@/lib/supabase/server";
import {
  applyIncrementalRiskRecheckToRecommendations,
  auditStocksCninfoRisk,
  classifyAnnouncementRisk,
  clearRiskGuardCachesForTest,
  collectRecommendationCodes,
  type StockRiskAuditResult,
} from "@/lib/research/risk-guard";
import {
  evalPortfolioByDate,
  isPortfolioEligibleItem,
  pearsonCorrByDate,
  solveActiveSubmatrixKellyWeights,
  solveLinearSystem,
} from "@/lib/research/portfolio-engine";
import {
  fetchFullMarketQuotesWithCoverage,
  runFullMarketDiscoveryScan,
} from "@/lib/research/full-market-scanner";
import {
  buildOosClosedLoopReportFromRows,
  computeOosOutcomeFromBars,
  computeT1MarkToMarketPct,
  getBoardLimitMultipliers,
  type DailyOhlcvWithAdj,
  type DailyOosOutcomeRow,
  type DailySignalSnapshotRow,
} from "@/lib/research/oos-tracker";
import {
  evaluateReviewPickFromBars,
  generatePeriodReview,
} from "@/lib/research/review-engine";
import {
  buildSyntheticProfileForRadar,
  evaluateShortTermSingleCandidate,
  resolveChiNextPatternMatch,
  resolveEffectiveFloatCapBillion,
  type LiveRecommendationItem,
  type MultiSystemRecommendationsResponse,
} from "@/lib/research/recommendation-engine";
import { evaluateShortTermScore, resolveMacroThemeKey } from "@/lib/research/scorers";
import {
  classifyNewHighLiveSignals,
  computeAtrSeries,
  generateSignalsForStockBars,
  type DailyOhlcvBar,
  type EnrichedSignalRow,
  type StockSignalMeta,
} from "@/lib/research/new-high-engine";
import type { ResearchStockProfile } from "@/lib/research/universe";
import {
  classifyDividendSector,
  computeImpliedPayoutRatioPct,
  deriveTtmRoeFromPbPe,
  enrichStockDividendQuality,
  evaluateDividendQuality,
} from "@/lib/data/dividend-quality";
import { buildFreezeDraftFromHighDividend } from "@/lib/research/archive-store";
import {
  computeArchiveLiveTrackingFromBars,
  type ArchiveTrackRequestItem,
} from "@/lib/research/archive-tracker";
import {
  computeAiSummaryCount,
  formatBeijingTimestamp,
  resolveDataSourceBadge,
  resolveStorageBackendBadge,
} from "@/lib/research/ui-status-helpers";

function assertNoNaN(obj: unknown, currentPath = "root"): void {
  if (typeof obj === "number") {
    assert.ok(Number.isFinite(obj), `Found non-finite number ${obj} at ${currentPath}`);
    return;
  }
  if (Array.isArray(obj)) {
    obj.forEach((v, i) => assertNoNaN(v, `${currentPath}[${i}]`));
    return;
  }
  if (obj && typeof obj === "object") {
    for (const [k, v] of Object.entries(obj)) {
      assertNoNaN(v, `${currentPath}.${k}`);
    }
  }
}

function makeBar(
  date: string,
  open: number,
  close: number,
  high: number,
  low: number,
  volume = 100000,
  adjFactor = 1
): DailyOhlcvWithAdj {
  return {
    date,
    open,
    close,
    high,
    low,
    volume,
    qfqOpen: open * adjFactor,
    qfqClose: close * adjFactor,
    qfqHigh: high * adjFactor,
    qfqLow: low * adjFactor,
    adjFactor,
  };
}

function makeStock(overrides: Partial<StockItem> = {}): StockItem {
  return {
    code: "002888.SZ",
    symbol: "002888",
    name: "测试标的",
    pinyin: "csbd",
    board: "MAIN_SZ",
    industry: "半导体",
    latestPrice: 20.0,
    changeAmount: 1.5,
    changePct: 7.5,
    amplitude: 6.0,
    turnoverAmount: 8.5,
    turnoverRate: 12.0,
    marketCap: 260,
    floatMarketCap: 80,
    peTtm: 28,
    pb: 3.1,
    psTtm: 4.0,
    pcfTtm: 22,
    dividendYield: null,
    roe: 12,
    high52w: 35,
    low52w: 12,
    sparkline5d: [18.0, 18.4, 18.6, 18.6, 20.0],
    isSt: false,
    isSuspended: false,
    ...overrides,
  };
}

function makeCleanAudit(code = "002888.SZ"): StockRiskAuditResult {
  return {
    code,
    status: "verified_clean",
    riskCheckedAt: "2026-12-25T13:00:00.000Z",
    riskEvents: [],
  };
}

function makeProfile(overrides: Partial<ResearchStockProfile> = {}): ResearchStockProfile {
  return {
    code: "002888.SZ",
    name: "测试标的",
    board: "MAIN_SZ",
    sector: "半导体",
    hypeLogic: "AI芯片国产替代",
    structuralRisks: "行业周期波动",
    ...overrides,
  };
}

function makeLiveCard(overrides: Partial<LiveRecommendationItem> = {}): LiveRecommendationItem {
  return {
    id: "short-term-300122.SZ",
    systemId: "short-term",
    systemTitle: "体系一 · 最强交易机会",
    code: "300122.SZ",
    symbol: "300122",
    name: "智飞生物",
    boardLabel: "创业板",
    sector: "生物医药",
    matchedModel: "M1 题材龙头",
    pool: "formal",
    score: 86,
    latestClose: 13.16,
    changePct: 3.79,
    turnoverAmountBillion: 4.7,
    turnoverRatePct: 2.54,
    marketCapBillion: 315.02,
    floatMarketCapBillion: 185.0,
    peTtm: -2.2,
    pb: 2.08,
    pos52wPct: 35,
    buyZoneLow: 12.9,
    buyZoneHigh: 13.3,
    maxAcceptablePrice: 13.8,
    takeProfitPrice: 14.8,
    expectedUpsidePct: 12.46,
    stopLossPrice: 12.2,
    expectedDownsidePct: 7.29,
    payoffRatio: 1.71,
    holdHorizon: "T+1~T+3",
    recommendReason: "测试入选依据",
    hypeLogic: "生物医药景气催化",
    riskWarning: "注意基本面与公告风险",
    triggerCondition: "T+1 分时承接企稳",
    evidenceTags: ["K"],
    positionRiskFactor: 1,
    riskCheckedAt: "2026-12-25T13:00:00.000Z",
    riskSourceStatus: "verified_clean",
    tradePlanRevoked: false,
    ...overrides,
  };
}

// =========================================================================
// Batch 2: Anti-Mine, AI Sub-Board Sync, Coverage Gate & No-Mock
// =========================================================================
test("Batch 2: Portfolio eligibility blocks revoked/eliminated/degraded/zero-risk-factor cards", () => {
  const revokedZhifei = makeLiveCard({
    code: "300122.SZ",
    pool: "eliminated",
    score: 86,
    positionRiskFactor: 0,
    riskSourceStatus: "risk_vetoed",
    tradePlanRevoked: true,
  });
  assert.equal(isPortfolioEligibleItem(revokedZhifei), false);
  assert.equal(
    isPortfolioEligibleItem(
      makeLiveCard({
        pool: "formal",
        tradePlanRevoked: false,
        riskSourceStatus: "verified_clean",
        positionRiskFactor: 0,
      })
    ),
    false
  );
  assert.equal(
    isPortfolioEligibleItem(
      makeLiveCard({
        pool: "formal",
        tradePlanRevoked: false,
        riskSourceStatus: "degraded_blocked",
        positionRiskFactor: 1,
      })
    ),
    false
  );
  assert.equal(isPortfolioEligibleItem(makeLiveCard()), true);
});

test("Batch 2: Incremental risk recheck syncs AI sub-boards, purges resonances & deduplicates status", () => {
  const card = (code: string, systemId: LiveRecommendationItem["systemId"]) =>
    makeLiveCard({
      id: `${systemId}-${code}`,
      code,
      symbol: code.split(".")[0],
      name: code,
      systemId,
    });

  const archive: MultiSystemRecommendationsResponse = {
    generatedAt: "2026-12-25T13:00:00.000Z",
    dataSource: {
      source: "ths",
      requestedMode: "auto",
      asOf: "2026-12-25T07:00:00.000Z",
      asOfLabel: "2026-12-25 15:00",
      marketStatusLabel: "已收盘",
      fallbackUsed: false,
      fallbackReason: null,
      totalCount: 3,
      thsEnvConfigured: true,
    },
    universeTotal: 3,
    groups: {
      "short-term": {
        systemId: "short-term",
        title: "体系一",
        horizon: "T+1~T+3",
        focusSummary: "",
        scannedCount: 2,
        methodologyNote: "",
        items: [card("300122.SZ", "short-term"), card("000001.SZ", "short-term")],
      },
      "value-reval": {
        systemId: "value-reval",
        title: "体系二",
        horizon: "中线",
        focusSummary: "",
        scannedCount: 1,
        methodologyNote: "",
        items: [card("300122.SZ", "value-reval")],
      },
      "ai-industry": {
        systemId: "ai-industry",
        title: "体系三",
        horizon: "波段",
        focusSummary: "",
        scannedCount: 1,
        methodologyNote: "",
        items: [card("000001.SZ", "ai-industry")],
      },
      "chinext-20cm": {
        systemId: "chinext-20cm",
        title: "体系四",
        horizon: "T+1~T+3",
        focusSummary: "",
        scannedCount: 0,
        methodologyNote: "",
        items: [],
      },
    },
    aiIndustryRankings: {
      version: "V1.1",
      certaintyTop: [card("300122.SZ", "ai-industry"), card("300999.SZ", "ai-industry")],
      highOddsTop: [card("300999.SZ", "ai-industry")],
      tradingTop: [],
      resonanceItems: [card("300122.SZ", "ai-industry")],
      overheatedDowngradedCount: 0,
      secondaryGapCount: 0,
    },
    crossSystemResonances: [
      {
        code: "300122.SZ",
        name: "智飞生物",
        boardLabel: "创业板",
        sector: "生物医药",
        latestClose: 13.16,
        systems: ["short-term", "value-reval"],
      },
      {
        code: "000001.SZ",
        name: "平安银行",
        boardLabel: "主板",
        sector: "银行",
        latestClose: 11.2,
        systems: ["short-term", "ai-industry"],
      },
    ],
    disclaimer: "",
  };

  const collected = collectRecommendationCodes(archive);
  assert.ok(collected.includes("300999.SZ"));
  assert.equal(collected.length, 3);

  const auditMap = new Map<string, StockRiskAuditResult>([
    [
      "300122.SZ",
      {
        code: "300122.SZ",
        status: "source_unavailable",
        riskCheckedAt: "2026-12-26T01:00:00.000Z",
        riskEvents: [],
        failClosedReason: "测试风控源故障",
      },
    ],
    [
      "300999.SZ",
      {
        code: "300999.SZ",
        status: "risk_vetoed",
        riskCheckedAt: "2026-12-26T01:00:00.000Z",
        riskEvents: [
          {
            title: "警示函",
            category: "regulatory_enforcement",
            categoryLabel: "监管",
            matchedKeyword: "警示函",
            announcementDate: "2026-12-26",
            pdfUrl: "",
          },
        ],
      },
    ],
    [
      "000001.SZ",
      {
        code: "000001.SZ",
        status: "verified_clean",
        riskCheckedAt: "2026-12-26T01:00:00.000Z",
        riskEvents: [],
      },
    ],
  ]);

  const synced = applyIncrementalRiskRecheckToRecommendations(
    archive,
    auditMap,
    "2026-12-26T01:00:00.000Z"
  );
  assert.equal(synced.updated.aiIndustryRankings?.certaintyTop[0].tradePlanRevoked, true);
  assert.equal(synced.updated.aiIndustryRankings?.certaintyTop[1].tradePlanRevoked, true);
  assert.equal(synced.updated.aiIndustryRankings?.highOddsTop[0].positionRiskFactor, 0);
  assert.equal(synced.updated.aiIndustryRankings?.resonanceItems[0].pool, "eliminated");
  assert.equal(synced.updated.crossSystemResonances.length, 1);
  assert.equal(synced.updated.crossSystemResonances[0].code, "000001.SZ");
  assert.equal(synced.updated.riskSourceStatus, "partial_degraded");
});

test("Batch 2: Risk announcement regex, pagination & EastMoney Fail-Closed audit", async () => {
  const mustBlock = [
    "关于持股5%以上股东减持股份的预披露公告",
    "关于股东减持股份超过1%的公告",
    "关于股东询价转让计划书的公告",
    "关于股东减持股份进展公告",
    "关于公司股票被实施退市风险警示暨停牌及复牌的公告",
    "关于公司股票被实施其他风险警示的公告",
    "关于公司股票终止上市暨摘牌的公告",
    "关于2026年度业绩由盈转亏的预告公告",
    "关于股东减持计划届满暨未减持完毕的公告",
    "关于部分股东承诺不减持及部分股东拟减持股份的预披露公告",
    "关于特定股东减持计划暨延长锁定期的公告",
    "关于收到行政处罚决定书及不予行政处罚决定书的公告",
    "关于计提存货减值暨不存在违规担保的公告",
  ];
  for (const title of mustBlock) {
    assert.equal(classifyAnnouncementRisk(title).isRisk, true, `Must block: ${title}`);
  }

  const mustExempt = [
    "股东减持计划期限届满暨未实施减持的公告",
    "关于股东提前终止减持计划的公告",
    "关于控股股东承诺不减持公司股份的公告",
    "关于不存在资金占用及违规担保的专项说明",
    "关于收到不予立案告知书的公告",
  ];
  for (const title of mustExempt) {
    assert.equal(classifyAnnouncementRisk(title).isRisk, false, `Must exempt: ${title}`);
  }

  clearRiskGuardCachesForTest();
  const codes14 = Array.from({ length: 14 }, (_, i) => `${String(600001 + i)}.SH`);
  const emZero = await auditStocksCninfoRisk(codes14, {
    bypassCache: true,
    retries: 0,
    fetchImpl: async (input) => {
      if (String(input).includes("eastmoney.com")) {
        return new Response(JSON.stringify({ success: 0, data: { total_hits: 0, list: [] } }), {
          status: 200,
        });
      }
      return new Response("500", { status: 500 });
    },
  });
  assert.equal(emZero.unavailableCount, 14);

  clearRiskGuardCachesForTest();
  const emPage2Fail = await auditStocksCninfoRisk(codes14, {
    bypassCache: true,
    retries: 0,
    fetchImpl: async (input) => {
      const url = String(input);
      if (url.includes("eastmoney.com")) {
        if (url.includes("page_index=1")) {
          return new Response(
            JSON.stringify({ success: 1, data: { total_hits: 150, list: [] } }),
            { status: 200 }
          );
        }
        return new Response("500", { status: 500 });
      }
      return new Response("500", { status: 500 });
    },
  });
  assert.equal(emPage2Fail.unavailableCount, 14);

  clearRiskGuardCachesForTest();
  const cninfoPaged = await auditStocksCninfoRisk(["300122.SZ", "002999.SZ"], {
    bypassCache: true,
    retries: 0,
    fetchImpl: async (input, init) => {
      const url = String(input);
      if (url.includes("szse_stock.json")) {
        return new Response(
          JSON.stringify({
            stockList: [
              { code: "300122", orgId: "org1" },
              { code: "002999", orgId: "org2" },
            ],
          }),
          { status: 200 }
        );
      }
      const params = new URLSearchParams(String(init?.body ?? ""));
      const stock = params.get("stock") ?? "";
      const pageNum = params.get("pageNum") ?? "1";
      if (stock.startsWith("002999")) {
        return new Response(JSON.stringify({ announcements: null, totalAnnouncement: 0 }), {
          status: 200,
        });
      }
      if (pageNum === "1") {
        return new Response(
          JSON.stringify({
            announcements: [{ announcementTitle: "日常会议公告" }],
            totalAnnouncement: 45,
            hasMore: true,
          }),
          { status: 200 }
        );
      }
      return new Response(
        JSON.stringify({
          announcements: [
            { announcementTitle: "关于收到证监局警示函的公告", announcementTime: Date.now() },
          ],
          totalAnnouncement: 45,
          hasMore: false,
        }),
        { status: 200 }
      );
    },
  });
  assert.equal(cninfoPaged.results.get("300122.SZ")?.status, "risk_vetoed");
  assert.equal(cninfoPaged.results.get("002999.SZ")?.status, "verified_clean");
});

test("Batch 2: Full-market quotes retry, 90% coverage gate & strict no-mock mode", async () => {
  const makeQtLine = (prefix: string, sym: string, name: string) => {
    const f = Array<string>(50).fill("0");
    f[1] = name;
    f[2] = sym;
    f[3] = "15.00";
    f[4] = "14.50";
    f[5] = "14.60";
    f[32] = "3.45";
    f[33] = "15.20";
    f[34] = "14.40";
    f[37] = "50000";
    f[38] = "4.2";
    f[39] = "20.5";
    f[43] = "5.5";
    f[44] = "80";
    f[45] = "100";
    f[46] = "2.1";
    return `v_${prefix}${sym}="${f.join("~")}";`;
  };

  let attempts = 0;
  const retryRes = await fetchFullMarketQuotesWithCoverage(
    [
      { c: "600519.SH", s: "600519", n: "贵州茅台", b: "MAIN_SH" },
      { c: "300750.SZ", s: "300750", n: "宁德时代", b: "CYB" },
    ],
    {
      concurrency: 1,
      retries: 2,
      retryDelayBaseMs: 5,
      fetchImpl: async () => {
        attempts += 1;
        if (attempts === 1) return new Response("503", { status: 503 });
        return new Response(
          [makeQtLine("sh", "600519", "贵州茅台"), makeQtLine("sz", "300750", "宁德时代")].join(
            "\n"
          ),
          { status: 200 }
        );
      },
    }
  );
  assert.equal(attempts, 2);
  assert.equal(retryRes.coverageRatio, 1);
  assert.equal(retryRes.failedBatchCount, 0);

  await assert.rejects(
    () =>
      runFullMarketDiscoveryScan({
        persist: false,
        quoteFetchImpl: async () => new Response("503", { status: 503 }),
      }),
    /全市场行情覆盖率不足/
  );

  await assert.rejects(
    () => getStocksSnapshot({ mode: "mock", allowMockFallback: false }),
    /禁用 MOCK_STOCKS/
  );
});

// =========================================================================
// Batch 3A: Pagination, OOS Closed-Loop, Exit-Day Limit-Down & Review Engine
// =========================================================================
test("Batch 3A: supabaseRestSelectAll paginates >2,500 rows and fails closed on mid-page error", async () => {
  const dataset = Array.from({ length: 2500 }, (_, i) => ({ id: i + 1 }));
  const calls: Array<{ offset: number; limit: number }> = [];
  const res = await supabaseRestSelectAll<{ id: number }>(
    "daily_signal_snapshots",
    "select=*&limit=400&offset=50",
    {
      pageSize: 1000,
      maxRows: 5000,
      fetchPageImpl: async (offset, limit) => {
        calls.push({ offset, limit });
        return dataset.slice(offset, offset + limit);
      },
    }
  );
  assert.ok(Array.isArray(res));
  assert.equal(res.length, 2500);
  assert.deepEqual(calls, [
    { offset: 0, limit: 1000 },
    { offset: 1000, limit: 1000 },
    { offset: 2000, limit: 1000 },
  ]);

  const failMid = await supabaseRestSelectAll<{ id: number }>("daily_oos_outcomes", "select=*", {
    pageSize: 1000,
    maxRows: 5000,
    fetchPageImpl: async (offset, limit) =>
      offset === 0 ? Array.from({ length: limit }, (_, i) => ({ id: i + 1 })) : null,
  });
  assert.equal(failMid, null);
});

test("Batch 3A: 20-day OOS (2,016 rows) unlocks REALIZED_OOS_PNL; 19-day + MTM stays proxy; breaker excludes untradable", () => {
  const snapshots: DailySignalSnapshotRow[] = [];
  const outcomes: DailyOosOutcomeRow[] = [];
  let id = 1;
  for (let d = 1; d <= 21; d++) {
    const scanDate = `2026-11-${String(d).padStart(2, "0")}`;
    const t1Date = `2026-11-${String(d + 1).padStart(2, "0")}`;
    const t2Date = d <= 20 ? `2026-11-${String(d + 2).padStart(2, "0")}` : null;
    for (let s = 0; s < 96; s++) {
      const snapId = id++;
      const sym = `${String(600000 + s).padStart(6, "0")}.SH`;
      const sysId = ["short-term", "value-reval", "ai-industry", "chinext-20cm"][s % 4];
      snapshots.push({
        id: snapId,
        scan_date: scanDate,
        symbol: sym,
        stock_name: `测试${s}`,
        board: "MAIN_SH",
        source_type: s < 72 ? "core_pool" : "radar_external",
        radar_tag: s < 72 ? null : "雷达",
        passed_hard_filter: true,
        filter_reject_reason: null,
        engine_1_score: 75,
        engine_2_score: 70,
        engine_3_score: 70,
        engine_4_score: 70,
        recommended_systems: s < 4 ? [sysId] : [],
        t0_close: 10,
        t0_adj_factor: 1,
        t0_turnover_wan: 50000,
        circuit_breaker_level: 0,
      });
      outcomes.push({
        snapshot_id: snapId,
        scan_date: scanDate,
        symbol: sym,
        t1_trade_date: t1Date,
        t1_open: 10.0,
        t1_limit_up_price: 11.0,
        t1_open_gap_pct: 0,
        t1_auction_amount_wan: null,
        is_suspended: false,
        is_one_word_limit_up: false,
        tradable_flag: true,
        untradable_reason: null,
        t1_close: 10.4,
        t1_adj_factor: 1,
        t2_trade_date: t2Date,
        t2_open: t2Date ? 10.3 : null,
        t2_close: t2Date ? 10.35 : null,
        t2_adj_factor: t2Date ? 1 : null,
        t5_trade_date: null,
        t5_close: null,
        t5_adj_factor: null,
        friction_bps: 30,
        t1_net_return: t2Date ? 0.027 : null,
        t2_net_return: t2Date ? 0.032 : null,
        t5_net_return: null,
        mae_5d_pct: -0.01,
        mfe_5d_pct: 0.04,
      });
    }
  }

  const report = buildOosClosedLoopReportFromRows({
    storageBackend: "supabase",
    recentBreadth: [],
    snapshots: [...snapshots].reverse(),
    outcomes: [...outcomes].reverse(),
  });
  assert.equal(report.totalFrozenSignals, 2016);
  assert.equal(report.resolvedTradingDays, 20);
  assert.equal(report.kellyCalibrationMode, "REALIZED_OOS_PNL");
  assert.equal(report.recentOutcomes[0].t1NetReturnPct, null);
  assert.equal(report.recentOutcomes[0].t1MtmReturnPct, 4);
  assertNoNaN(report);

  // 19 realized days + 1 legacy MTM-only row stays CONSTITUENT_BASKET_PROXY
  const proxySnaps: DailySignalSnapshotRow[] = [];
  const proxyOuts: DailyOosOutcomeRow[] = [];
  for (let d = 1; d <= 20; d++) {
    const isRealized = d <= 19;
    proxySnaps.push({
      id: d,
      scan_date: `2026-11-${String(d).padStart(2, "0")}`,
      symbol: "000001.SZ",
      stock_name: "测试",
      board: "MAIN_SZ",
      source_type: "core_pool",
      radar_tag: null,
      passed_hard_filter: true,
      filter_reject_reason: null,
      engine_1_score: 80,
      engine_2_score: null,
      engine_3_score: null,
      engine_4_score: null,
      recommended_systems: ["short-term"],
      t0_close: 10,
      t0_adj_factor: 1,
      t0_turnover_wan: 50000,
      circuit_breaker_level: 0,
    });
    proxyOuts.push({
      snapshot_id: d,
      scan_date: `2026-11-${String(d).padStart(2, "0")}`,
      symbol: "000001.SZ",
      t1_trade_date: `2026-11-${String(d + 1).padStart(2, "0")}`,
      t1_open: 10,
      t1_limit_up_price: 11,
      t1_open_gap_pct: 0,
      t1_auction_amount_wan: null,
      is_suspended: false,
      is_one_word_limit_up: false,
      tradable_flag: true,
      untradable_reason: null,
      t1_close: 10.5,
      t1_adj_factor: 1,
      t2_trade_date: isRealized ? `2026-11-${String(d + 2).padStart(2, "0")}` : null,
      t2_open: isRealized ? 10.2 : null,
      t2_close: isRealized ? 10.2 : null,
      t2_adj_factor: isRealized ? 1 : null,
      t5_trade_date: null,
      t5_close: null,
      t5_adj_factor: null,
      friction_bps: 30,
      t1_net_return: isRealized ? 0.017 : 0.047,
      t2_net_return: isRealized ? 0.017 : null,
      t5_net_return: null,
      mae_5d_pct: null,
      mfe_5d_pct: null,
    });
  }
  const proxyReport = buildOosClosedLoopReportFromRows({
    storageBackend: "supabase",
    recentBreadth: [],
    snapshots: proxySnaps,
    outcomes: proxyOuts,
  });
  assert.equal(proxyReport.resolvedTradingDays, 19);
  assert.equal(proxyReport.kellyCalibrationMode, "CONSTITUENT_BASKET_PROXY");
  assert.equal(proxyReport.recentOutcomes[19].t1NetReturnPct, null);
  assert.equal(proxyReport.recentOutcomes[19].t1MtmReturnPct, 5);

  // Breaker audit excludes tradable_flag = false
  const brReport = buildOosClosedLoopReportFromRows({
    storageBackend: "supabase",
    recentBreadth: [],
    snapshots: [
      { ...proxySnaps[0], id: 1, circuit_breaker_level: 2 },
      { ...proxySnaps[0], id: 2, symbol: "000002.SZ", circuit_breaker_level: 2 },
    ],
    outcomes: [
      { ...proxyOuts[0], snapshot_id: 1, tradable_flag: false, t1_net_return: 0.5 },
      { ...proxyOuts[0], snapshot_id: 2, symbol: "000002.SZ", tradable_flag: true, t1_net_return: -0.04 },
    ],
  });
  assert.equal(brReport.circuitBreakerAudit.level2AvgT1NetPct, -4);
});

test("Batch 3A: OOS exit-day limit-down deferral, split adjustment, and board limit multipliers", () => {
  const baseSnap = {
    id: 101,
    scan_date: "2026-12-21",
    symbol: "000001.SZ",
    board: "MAIN_SZ",
    t0_close: 10.0,
    t0_adj_factor: 1,
    t0_turnover_wan: 50000,
  };

  // T+1-only bar -> t1_net_return = null, MTM = +5%
  const t1Only = computeOosOutcomeFromBars(baseSnap, [
    makeBar("2026-12-21", 9.8, 10.0, 10.1, 9.7),
    makeBar("2026-12-22", 10.0, 10.5, 10.6, 9.95),
  ]);
  assert.ok(t1Only);
  assert.equal(t1Only.t1_net_return, null);
  assert.equal(computeT1MarkToMarketPct(t1Only.t1_open, t1Only.t1_close), 5);

  // T+2 one-word limit-down defers to T+3 open
  const deferred = computeOosOutcomeFromBars(baseSnap, [
    makeBar("2026-12-21", 9.9, 10.0, 10.1, 9.8),
    makeBar("2026-12-22", 10.0, 10.0, 10.2, 9.9),
    makeBar("2026-12-23", 9.0, 9.0, 9.0, 9.0),
    makeBar("2026-12-24", 8.5, 8.6, 8.7, 8.4),
  ]);
  assert.ok(deferred);
  assert.equal(deferred.t2_trade_date, "2026-12-24");
  assert.equal(deferred.t1_net_return, -0.153);
  assert.equal(deferred.t2_net_return, -0.153);

  // Still-locked consecutive limit-down -> null
  const trapped = computeOosOutcomeFromBars(baseSnap, [
    makeBar("2026-12-21", 9.9, 10.0, 10.1, 9.8),
    makeBar("2026-12-22", 10.0, 10.0, 10.1, 9.9),
    makeBar("2026-12-23", 9.0, 9.0, 9.0, 9.0),
    makeBar("2026-12-24", 8.1, 8.1, 8.1, 8.1),
  ]);
  assert.ok(trapped);
  assert.equal(trapped.t1_net_return, null);
  assert.equal(trapped.t2_net_return, null);

  // 10-for-10 split accuracy
  const splitOut = computeOosOutcomeFromBars(
    { ...baseSnap, t0_close: 20.0, t0_turnover_wan: 100000 },
    [
      makeBar("2026-12-21", 19.8, 20.0, 20.2, 19.6, 100000, 1.0),
      makeBar("2026-12-22", 10.0, 10.2, 10.3, 9.9, 100000, 2.0),
      makeBar("2026-12-23", 10.5, 10.6, 10.7, 10.4, 100000, 2.0),
    ]
  );
  assert.ok(splitOut);
  assert.equal(splitOut.t1_open_gap_pct, 0);
  assert.equal(splitOut.t1_net_return, 0.048);

  assert.equal(getBoardLimitMultipliers("BSE", "830001.BJ", "北交测试").limitUpMult, 1.3);
  assert.equal(getBoardLimitMultipliers("CYB", "300001.SZ", "ST创业").limitUpMult, 1.2);
  assert.equal(getBoardLimitMultipliers("MAIN_SH", "600001.SH", "*ST示例").limitUpMult, 1.05);
  assert.equal(getBoardLimitMultipliers("MAIN_SZ", "000001.SZ", "平安银行").limitUpMult, 1.1);
});

test("Batch 3A: Review engine eliminates Saturday fake loss, T0 look-ahead, and NaN leaks", async () => {
  const basePick = makeLiveCard({
    code: "000001.SZ",
    boardLabel: "主板",
    latestClose: 10.0,
    takeProfitPrice: 10.8,
    stopLossPrice: 9.5,
    maxAcceptablePrice: 10.5,
    turnoverAmountBillion: 5.0,
  });

  // Friday pick reviewed on Saturday -> pending_t1 with null netReturnPct
  const satDetail = evaluateReviewPickFromBars(
    { scanDate: "2026-12-25", slot: "21:00", item: basePick },
    [makeBar("2026-12-24", 9.8, 9.9, 10.0, 9.7), makeBar("2026-12-25", 9.9, 10.0, 10.1, 9.85)],
    "2026-12-25"
  );
  assert.equal(satDetail.status, "pending_t1");
  assert.equal(satDetail.netReturnPct, null);

  // T+1 +8% gap-up -> untradable
  const gapReject = evaluateReviewPickFromBars(
    { scanDate: "2026-12-21", slot: "21:00", item: basePick },
    [
      makeBar("2026-12-21", 9.8, 10.0, 10.1, 9.7),
      makeBar("2026-12-22", 10.8, 10.5, 10.9, 10.4),
      makeBar("2026-12-23", 10.4, 10.3, 10.6, 10.2),
    ],
    "2026-12-23"
  );
  assert.equal(gapReject.status, "untradable");
  assert.equal(gapReject.netReturnPct, null);

  // T+1 +4% open -> T+2 +1% vs T0 -> realized_loss (negative vs T+1 open!)
  const realLoss = evaluateReviewPickFromBars(
    { scanDate: "2026-12-21", slot: "21:00", item: basePick },
    [
      makeBar("2026-12-21", 9.9, 10.0, 10.1, 9.8),
      makeBar("2026-12-22", 10.4, 10.2, 10.5, 10.1),
      makeBar("2026-12-23", 10.1, 10.1, 10.2, 10.0),
    ],
    "2026-12-23"
  );
  assert.equal(realLoss.status, "realized_loss");
  assert.ok(realLoss.netReturnPct !== null && realLoss.netReturnPct < -3.0);

  // Corrupted/NaN input -> zero NaN leakage
  const corrupted = evaluateReviewPickFromBars(
    {
      scanDate: "2026-12-21",
      slot: "21:00",
      item: makeLiveCard({
        code: "000001.SZ",
        latestClose: 0,
        takeProfitPrice: Number.NaN,
        stopLossPrice: Number.NaN,
        maxAcceptablePrice: Number.NaN,
        turnoverAmountBillion: Number.NaN,
      }),
    },
    [makeBar("2026-12-22", 0, 0, 0, 0, 0, 0), makeBar("2026-12-23", Number.NaN, Number.NaN, Number.NaN, Number.NaN, Number.NaN, Number.NaN)],
    "2026-12-23"
  );
  assertNoNaN(corrupted);

  const satWeekly = await generatePeriodReview({
    periodKind: "weekly",
    referenceDate: "2026-12-26",
    persist: false,
    barsFetcher: async () => [
      makeBar("2026-12-24", 9.8, 10.0, 10.1, 9.7),
      makeBar("2026-12-25", 10.0, 10.2, 10.3, 9.95),
    ],
  });
  assertNoNaN(satWeekly);
});

// =========================================================================
// Batch 3B: Float Cap, 10CM Crowding, 128 Industries, ChiNext, Kelly & New-High
// =========================================================================
test("Batch 3B: floatMarketCap priority, missing Fail-Closed guard & mapRawItemToStock normalization", () => {
  const s = makeStock({ marketCap: 260, floatMarketCap: 80, turnoverRate: 12 });
  assert.equal(resolveEffectiveFloatCapBillion(s).capForSizing, 80);

  const okOut = evaluateShortTermSingleCandidate({
    stock: s,
    profile: makeProfile(),
    riskAudit: makeCleanAudit(),
    themeName: "AI算力与半导体",
    themeStockCount: 5,
    themeRank: 1,
    isThemeEbbing: false,
    rankInTheme: 0,
    isMaxAmtInTheme: true,
    detectedStage: "发酵/主升期",
    recommendedModes: ["M1", "M2", "M4", "M5"],
    weightRegime: "uptrend",
    weightRegimeLabel: "主升期权重",
    effectiveMaxPosLabel: "50%-80%",
    largeCapAvgPct: 0.5,
    smallCapAvgPct: 1.5,
    sampleCircuitBreaker: false,
  });
  assert.equal(okOut.capTag, "小盘情绪");
  assert.equal(okOut.item?.floatMarketCapBillion, 80);

  const missingOut = evaluateShortTermSingleCandidate({
    stock: makeStock({ floatMarketCap: Number.NaN, marketCap: null }),
    profile: makeProfile(),
    riskAudit: makeCleanAudit(),
    themeName: "AI算力与半导体",
    themeStockCount: 5,
    themeRank: 1,
    isThemeEbbing: false,
    rankInTheme: 0,
    isMaxAmtInTheme: true,
    detectedStage: "发酵/主升期",
    recommendedModes: ["M1", "M4"],
    weightRegime: "uptrend",
    weightRegimeLabel: "主升期权重",
    effectiveMaxPosLabel: "50%-80%",
    largeCapAvgPct: 0.5,
    smallCapAvgPct: 1.5,
    sampleCircuitBreaker: false,
  });
  assert.equal(missingOut.passed, false);
  assert.equal(missingOut.pool, "eliminated");
  assert.equal(missingOut.positionRiskFactor, 0);

  const mapped = mapRawItemToStock({
    code: "000001.SZ",
    name: "测试A",
    latestPrice: 12,
    marketCap: 200e8,
    circ_mv: 85e8,
  });
  assert.equal(mapped?.marketCap, 200);
  assert.equal(mapped?.floatMarketCap, 85);
});

test("Batch 3B: 10CM crowding thresholds enforce ×0 abandon & ×0.5 halve", () => {
  const extreme = evaluateShortTermSingleCandidate({
    stock: makeStock({
      board: "MAIN_SZ",
      latestPrice: 28.4,
      high52w: 30.0,
      low52w: 10.0,
      changePct: 8.5,
      turnoverRate: 26.0,
      turnoverAmount: 15.0,
      floatMarketCap: 90,
      marketCap: 120,
      sparkline5d: [24.0, 24.5, 25.0, 26.18, 28.4],
    }),
    profile: makeProfile(),
    riskAudit: makeCleanAudit(),
    themeName: "AI算力与半导体",
    themeStockCount: 5,
    themeRank: 1,
    isThemeEbbing: false,
    rankInTheme: 0,
    isMaxAmtInTheme: true,
    detectedStage: "发酵/主升期",
    recommendedModes: ["M1", "M2", "M4", "M5"],
    weightRegime: "uptrend",
    weightRegimeLabel: "主升期权重",
    effectiveMaxPosLabel: "50%-80%",
    largeCapAvgPct: 0.5,
    smallCapAvgPct: 1.5,
    sampleCircuitBreaker: false,
  });
  assert.equal(extreme.passed, false);
  assert.equal(extreme.positionRiskFactor, 0);

  const moderate = evaluateShortTermSingleCandidate({
    stock: makeStock({
      board: "MAIN_SZ",
      latestPrice: 26.8,
      high52w: 30.0,
      low52w: 10.0,
      changePct: 6.8,
      turnoverRate: 20.0,
      turnoverAmount: 12.0,
      floatMarketCap: 160,
      marketCap: 180,
      sparkline5d: [24.0, 24.3, 24.8, 25.09, 26.8],
    }),
    profile: makeProfile(),
    riskAudit: makeCleanAudit(),
    themeName: "AI算力与半导体",
    themeStockCount: 5,
    themeRank: 1,
    isThemeEbbing: false,
    rankInTheme: 0,
    isMaxAmtInTheme: true,
    detectedStage: "发酵/主升期",
    recommendedModes: ["M1", "M5"],
    weightRegime: "uptrend",
    weightRegimeLabel: "主升期权重",
    effectiveMaxPosLabel: "50%-80%",
    largeCapAvgPct: 0.5,
    smallCapAvgPct: 1.5,
    sampleCircuitBreaker: false,
  });
  assert.ok(moderate.positionRiskFactor <= 0.5);

  const direct = evaluateShortTermScore(
    {
      themeContinuity: 85,
      leaderAdvantage: 85,
      volumePriceSupport: 85,
      positionAndGap: 80,
      sentimentFit: 85,
      netPayoffLiquidity: 85,
    },
    {
      missingDataOrFalsified: false,
      complianceOrFundamentalMine: false,
      regulatoryAnomalySuppression: false,
      unfillableOrIlliquid: false,
      ebbingThemeOrCircuitBreaker: false,
      negativeEvPayoff: false,
    },
    {
      riskFlags: {
        crowdedHotSeatOrQuant: false,
        abandonDueToCrowding: true,
        styleHeadwindDrain: false,
        heavyOverheadTrappedZone: false,
      },
    }
  );
  assert.equal(direct.positionRiskFactor, 0);
  assert.equal(direct.suggestedPool, "eliminated");
});

test("Batch 3B: Official 128-industry radar bucket mapping & ChiNext strict pattern matching", () => {
  const seed = {
    code: "002371.SZ",
    symbol: "002371",
    name: "测试雷达股",
    radarType: "catalyst_dark_horse" as const,
    radarLabel: "重大合同/中标 [K]",
    reason: "签订重大订单",
    targetSystem: "未定价价值重估",
  };
  assert.equal(
    resolveMacroThemeKey(buildSyntheticProfileForRadar(seed, "MAIN_SZ", "半导体").sector),
    "AI算力与半导体"
  );
  assert.equal(
    resolveMacroThemeKey(buildSyntheticProfileForRadar(seed, "MAIN_SZ", null).sector),
    "未分类独立标的"
  );
  assert.equal(resolveMacroThemeKey("池外公告催化 · 重大合同/中标"), "未分类独立标的");

  const mapPath = path.join(process.cwd(), "data", "research", "a-share-industry-map.json");
  const parsed = JSON.parse(fs.readFileSync(mapPath, "utf-8")) as {
    items: Record<string, { i: string }>;
  };
  const industries = Array.from(new Set(Object.values(parsed.items).map((x) => x.i)));
  assert.ok(industries.length >= 100);
  for (const ind of industries) {
    const bucket = resolveMacroThemeKey(ind);
    if (ind !== "综合Ⅱ") {
      assert.notEqual(bucket, "未分类独立标的", `Industry ${ind} fell into 未分类独立标的`);
    }
  }

  // ChiNext strict patterns: reject loose single-day P2/P6, consecutive 2-board & stale scanHit
  assert.equal(
    resolveChiNextPatternMatch({
      scanHit: null,
      changePct: 11.2,
      amplitude: 14.5,
      sparkline5d: [10, 10.2, 10.4, 10.5, 11.68],
    }).matchedPid,
    null
  );
  assert.equal(
    resolveChiNextPatternMatch({
      scanHit: null,
      changePct: 20.0,
      amplitude: 5.0,
      sparkline5d: [10.0, 10.0, 12.0, 14.4],
    }).matchedPid,
    null
  );
  assert.equal(
    resolveChiNextPatternMatch({
      scanHit: null,
      changePct: 20.0,
      amplitude: 6.5,
      sparkline5d: [10.0, 10.2, 10.4, 12.48],
    }).matchedPid,
    "P1"
  );
  assert.equal(
    resolveChiNextPatternMatch({
      scanHit: { pattern_id: "P6" },
      scanIsFresh: true,
      changePct: 3.5,
      amplitude: 5.0,
      sparkline5d: [],
    }).matchedPid,
    "P6"
  );
  assert.equal(
    resolveChiNextPatternMatch({
      scanHit: { pattern_id: "P6" },
      scanIsFresh: false,
      changePct: 11.0,
      amplitude: 13.0,
      sparkline5d: [10, 10.2, 10.4, 11.54],
    }).matchedPid,
    null
  );
});

test("Batch 3B: Portfolio date-axis alignment & active submatrix Kelly stability", () => {
  const mapA = new Map<string, number>();
  const mapB = new Map<string, number>();
  const vals = [0.02, -0.03, 0.04, -0.01, 0.03, -0.04, 0.02, 0.05, -0.02, 0.01, -0.03, 0.04, -0.02, 0.03, 0.01];
  vals.forEach((v, i) => {
    const d = `2026-11-${String(i + 1).padStart(2, "0")}`;
    mapA.set(d, v);
    if (i !== 1) mapB.set(d, v);
  });
  assert.equal(pearsonCorrByDate(mapA, mapB), 1.0);

  const hedgeA = new Map<string, number>();
  const hedgeB = new Map<string, number>();
  for (let i = 1; i <= 15; i++) {
    const d = `2026-11-${String(i).padStart(2, "0")}`;
    const r = i % 2 === 0 ? 0.02 : -0.02;
    hedgeA.set(d, r);
    hedgeB.set(d, -r);
  }
  const hedgeRes = evalPortfolioByDate([0.5, 0.5], [hedgeA, hedgeB], [0.02, 0.02], 1.0);
  assert.equal(hedgeRes.annVolPct, 0);
  assert.equal(hedgeRes.maxDdPct, 0);

  const w1 = solveActiveSubmatrixKellyWeights({
    activeMask: [false, true, true, false],
    correlationMatrix: [
      [1, 0.99, -0.99, 0.5],
      [0.99, 1, 0.2, 0.5],
      [-0.99, 0.2, 1, 0.5],
      [0.5, 0.5, 0.5, 1],
    ],
    annStds: [0.3, 0.25, 0.35, 0.4],
    edgePrior: [0, 0.12, 0.08, 0],
    riskParityWeights: [0, 0.58, 0.42, 0],
  });
  const w2 = solveActiveSubmatrixKellyWeights({
    activeMask: [false, true, true, false],
    correlationMatrix: [
      [1, -0.99, 0.99, -0.5],
      [-0.99, 1, 0.2, -0.5],
      [0.99, 0.2, 1, -0.5],
      [-0.5, -0.5, -0.5, 1],
    ],
    annStds: [0.9, 0.25, 0.35, 0.01],
    edgePrior: [0, 0.12, 0.08, 0],
    riskParityWeights: [0, 0.58, 0.42, 0],
  });
  assert.ok(Math.abs(w1[1] - w2[1]) < 1e-12);

  const wSingular = solveActiveSubmatrixKellyWeights({
    activeMask: [true, true, true, true],
    correlationMatrix: [
      [1, 1, 1, 1],
      [1, 1, 1, 1],
      [1, 1, 1, 1],
      [1, 1, 1, 1],
    ],
    annStds: [0, Number.NaN, -1, 0],
    edgePrior: [0.1, 0.1, 0.1, 0.1],
    riskParityWeights: [0.25, 0.25, 0.25, 0.25],
  });
  assertNoNaN(wSingular);
  assert.ok(Math.abs(wSingular.reduce((a, b) => a + b, 0) - 1) < 1e-9);
  assert.equal(solveLinearSystem([[1, 1], [1, 1]], [1, 2]), null);
});

test("Batch 3B: New-high Plan 2 strict shift(1) invariance & Level 2 breaker hard block", () => {
  const startMs = Date.parse("2026-09-01T00:00:00Z");
  const specs: Array<[number, number, number, number, number, number]> = [
    [20.0, 21.2, 19.0, 20.1, 4.0, 7.0],
    [20.2, 21.4, 19.2, 20.0, 4.2, 7.2],
    [19.9, 21.3, 19.1, 20.3, 4.1, 7.1],
    [20.4, 21.5, 19.3, 20.2, 4.3, 7.5],
    [20.1, 21.3, 19.2, 20.4, 4.0, 6.8],
    [20.3, 21.4, 19.3, 20.5, 4.1, 7.0],
    [20.5, 21.6, 19.5, 20.6, 4.2, 7.1],
    [20.6, 21.7, 19.6, 20.8, 4.0, 6.9],
    [20.8, 21.8, 19.7, 20.9, 4.2, 7.2],
    [20.9, 21.8, 19.8, 21.0, 4.1, 7.0],
    [21.1, 21.4, 21.0, 21.2, 4.0, 6.8],
    [21.3, 21.55, 21.2, 21.4, 4.0, 6.9],
    [21.55, 24.2, 20.0, 23.1, 7.5, 11.5],
    [23.2, 24.0, 23.0, 23.8, 8.0, 12.0],
  ];
  const toBars = (arr: Array<[number, number, number, number, number, number]>): DailyOhlcvBar[] =>
    arr.map(([open, high, low, close, amtYi, tr], idx) => ({
      tradeDate: new Date(startMs + idx * 86400_000).toISOString().slice(0, 10),
      open,
      high,
      low,
      close,
      preClose: idx > 0 ? arr[idx - 1][3] : open,
      amount: amtYi * 1e8,
      turnoverRate: tr,
      circMv: 120 * 1e8,
      hasNegativeEvent: false,
    }));

  const barsBig = toBars(specs);
  const meta: StockSignalMeta = {
    tsCode: "300888.SZ",
    symbol: "300888",
    name: "突破测试",
    board: "CYB",
    industry: "通信设备",
    isSt: false,
    listDate: "2020-01-01",
  };
  const indRetMap = new Map<string, number>([[barsBig[12].tradeDate, 0.02]]);
  const atr3 = computeAtrSeries(barsBig, 3);
  const atr10 = computeAtrSeries(barsBig, 10);
  const a3Prev = atr3[11];
  const a10Prev = atr10[11];
  assert.ok(a3Prev !== null && a10Prev !== null && a3Prev / a10Prev < 0.75);

  const rowsBig = generateSignalsForStockBars(barsBig, meta, indRetMap);
  assert.equal(rowsBig[12].sigPlan2, true);
  assert.ok(Math.abs((rowsBig[12].atrCompressionRatio ?? 0) - a3Prev / a10Prev) < 1e-12);

  const narrowSpecs = specs.map((r, i): [number, number, number, number, number, number] =>
    i === 12 ? [21.55, 23.15, 21.5, 23.1, 7.5, 11.5] : r
  );
  const rowsNarrow = generateSignalsForStockBars(toBars(narrowSpecs), meta, indRetMap);
  assert.equal(rowsBig[12].atrCompressionRatio, rowsNarrow[12].atrCompressionRatio);

  // Level 2 breaker empties formal pools
  const cleanRow: EnrichedSignalRow = {
    tsCode: "300888.SZ",
    symbol: "300888",
    name: "共振龙头",
    board: "CYB",
    industry: "通信设备",
    tradeDate: "2026-12-25",
    open: 21.5,
    high: 22.4,
    low: 21.4,
    close: 22.3,
    preClose: 21.4,
    amount: 7.5e8,
    turnoverRate: 11.5,
    circMv: 120e8,
    isSt: false,
    listDays: 1000,
    hasNegativeEvent: false,
    pctChg: 0.042,
    isOneWordLimit: false,
    baseValid: true,
    high3Prev: 21.6,
    high7Prev: 21.7,
    high10Prev: 21.8,
    close10Prev: 21.4,
    atr3: 0.5,
    atr10: 1.2,
    atrCompressionRatio: 0.42,
    volMa5Prev: 4.0e8,
    volumeRatio5d: 1.88,
    overnightRet: 0.005,
    intradayRet: 0.036,
    overnight3dSum: 0.015,
    stockRet10d: 0.09,
    industryRet10d: 0.02,
    excessRet10d: 0.07,
    ma10: 20.9,
    bodyRatio: 0.8,
    wakeUpDay: false,
    wakeInWindow: true,
    healthyPullback: true,
    isNewHigh3d: true,
    isNewHigh7d: true,
    isNewHigh10d: true,
    sigPlan2: true,
    sigPlan3: true,
    industryNewHigh10dCount: 5,
    retT0cToT1c: null,
    retT1oToT2c: null,
    t1IsOneWordLimitUp: false,
  };
  const riskMap = new Map<string, StockRiskAuditResult>([["300888.SZ", makeCleanAudit("300888.SZ")]]);
  const indSummaryMap = new Map([["通信设备", { samplePeerCount: 12 }]]);

  const l2 = classifyNewHighLiveSignals({
    t0SignalRows: [cleanRow],
    strictness: "strict",
    riskMap,
    riskCheckedAt: "2026-12-25T13:00:00.000Z",
    indSummaryMap,
    marketCircuit: {
      totalCatalog: 5225,
      totalActiveNonSt: 5000,
      upCount: 700,
      downCount: 4200,
      upRatioPct: 14,
      medianReturnPct: -3.2,
      limitUpCount: 18,
      limitDownCount: 80,
      limitDownRatioPct: 1.6,
      resonantIndustryCount: 1,
      totalTurnoverBillion: 9000,
      circuitBreakerLevel: 2,
      circuitStatusLabel: "Level 2 · 系统性风险降级",
      positionCapPct: 0,
      positionAdvice: "系统性恐慌降级（建议总仓位 0%）",
      breakerReason: "Level 2 极端弱势",
    },
  });
  // V2.3 熔断与选股解耦：不清空筛选列表，改由卡片级风控降级徽章提示控仓 0%
  assert.equal(l2.formalPlan2Signals.length, 1);
  assert.equal(l2.formalPlan3Signals.length, 1);
  assert.equal(l2.formalPlan2Signals[0].circuitRiskBadge.level, 2);
  assert.equal(l2.formalPlan2Signals[0].circuitRiskBadge.degraded, true);
  assert.equal(l2.formalPlan2Signals[0].circuitRiskBadge.positionCapPct, 0);
});

// =========================================================================
// Batch 4: Frontend Anti-Deception Pure Status Helpers
// =========================================================================
test("Batch 4: UI status helpers forbid mock green badges, flag stale dates & compute real AI counts", () => {
  const mockBadge = resolveDataSourceBadge(
    { source: "mock", fallbackUsed: true, asOfLabel: "2026-12-26 14:00" },
    "2026-12-26",
    "2026-12-26"
  );
  assert.equal(mockBadge.tone, "danger");
  assert.equal(mockBadge.isMock, true);
  assert.ok(!mockBadge.label.includes("实时"));
  assert.ok(mockBadge.staleWarning !== null);

  const staleThs = resolveDataSourceBadge(
    { source: "ths", fallbackUsed: false, asOfLabel: "2026-12-25 15:00" },
    "2026-12-25",
    "2026-12-26"
  );
  assert.equal(staleThs.tone, "warn");
  assert.equal(staleThs.isStaleDate, true);

  const freshThs = resolveDataSourceBadge(
    { source: "ths", fallbackUsed: false, asOfLabel: "2026-12-26 14:00" },
    "2026-12-26",
    "2026-12-26"
  );
  assert.equal(freshThs.tone, "ok");
  assert.equal(freshThs.staleWarning, null);

  assert.equal(resolveStorageBackendBadge("none").tone, "danger");
  assert.equal(resolveStorageBackendBadge("supabase").tone, "ok");
  assert.equal(formatBeijingTimestamp("invalid-date"), "未记录");
  assert.ok(formatBeijingTimestamp("2026-12-25T16:05:00.000Z").includes("00:05"));
  assert.equal(computeAiSummaryCount(0, { resonanceItems: [] }), 0);
  assert.equal(
    computeAiSummaryCount(undefined, {
      resonanceItems: [],
      highOddsTop: [],
      certaintyTop: [],
      tradingTop: [],
    }),
    0
  );
});

test("Archive expected-vs-actual tracker enforces T+1 buy rules, T+2 take-profit/stop-loss & zero NaN", () => {
  const baseReq: ArchiveTrackRequestItem = {
    snapshotId: "SNAP-1",
    stockCode: "000001.SZ",
    stockName: "平安银行",
    scanDate: "2026-12-21",
    latestCloseAtFreeze: 10.0,
    buyZoneLow: 9.8,
    buyZoneHigh: 10.2,
    maxAcceptablePrice: 10.4,
    takeProfit1: 10.8,
    stopLossTrigger: 9.4,
  };

  // 1) No T+1 bar yet -> waiting_t1 (holding, buyTriggered=null, netReturnPct=null)
  const pending = computeArchiveLiveTrackingFromBars(baseReq, [
    makeBar("2026-12-21", 9.9, 10.0, 10.1, 9.8),
  ]);
  assert.equal(pending.hasPostT0Bars, false);
  assert.equal(pending.buyTriggered, null);
  assert.equal(pending.netReturnPct, null);
  assert.equal(pending.autoStatus, "holding");

  // 2) T+1 gaps above maxAcceptablePrice (10.7 > 10.4) and never pulls back -> unfilled
  const unfilled = computeArchiveLiveTrackingFromBars(baseReq, [
    makeBar("2026-12-21", 9.9, 10.0, 10.1, 9.8),
    makeBar("2026-12-22", 10.7, 10.9, 10.95, 10.5),
    makeBar("2026-12-23", 10.8, 10.6, 11.0, 10.4),
  ]);
  assert.equal(unfilled.buyTriggered, false);
  assert.equal(unfilled.autoStatus, "unfilled");
  assert.equal(unfilled.netReturnPct, null);

  // 3) T+1 fills at 10.0, T+2 hits takeProfit1 (10.8) -> take_profit & netReturn = +8% - 0.25% = +7.75%
  const tp = computeArchiveLiveTrackingFromBars(baseReq, [
    makeBar("2026-12-21", 9.9, 10.0, 10.1, 9.8),
    makeBar("2026-12-22", 10.0, 10.3, 10.9, 9.95), // T+1 high touches 10.9, must NOT exit on T+1!
    makeBar("2026-12-23", 10.4, 10.7, 10.85, 10.35), // T+2 triggers takeProfit1 @ 10.80
  ]);
  assert.equal(tp.buyTriggered, true);
  assert.equal(tp.entryPrice, 10);
  assert.equal(tp.autoStatus, "take_profit");
  assert.equal(tp.exitTradeDate, "2026-12-23");
  assert.equal(tp.netReturnPct, 7.75);
  assertNoNaN(tp);

  // 4) T+1 fills at 10.0, T+2 gaps down below stopLossTrigger (9.1 < 9.4) -> exits at real gap open 9.1 (-9.25%, not fake -6.25%)
  const sl = computeArchiveLiveTrackingFromBars(baseReq, [
    makeBar("2026-12-21", 9.9, 10.0, 10.1, 9.8),
    makeBar("2026-12-22", 10.0, 9.7, 10.1, 9.6),
    makeBar("2026-12-23", 9.1, 9.2, 9.3, 9.0),
  ]);
  assert.equal(sl.autoStatus, "stop_loss");
  assert.equal(sl.exitPrice, 9.1);
  assert.equal(sl.netReturnPct, -9.25);
  assertNoNaN(sl);

  // 5) Corrupted zero/NaN bars -> zero NaN leakage
  const corrupted = computeArchiveLiveTrackingFromBars(
    { ...baseReq, latestCloseAtFreeze: 0, maxAcceptablePrice: Number.NaN },
    [makeBar("2026-12-22", 0, 0, 0, 0, 0, 0)]
  );
  assert.equal(corrupted.buyTriggered, false);
  assertNoNaN(corrupted);
});

test("High-dividend polish: sector classifier, ROE fallback, dividend trap detection & watch-pool freeze draft", () => {
  // 1) 四大行业快捷分类覆盖蓝筹池与 128 官方行业
  assert.equal(classifyDividendSector("银行"), "finance");
  assert.equal(classifyDividendSector("保险Ⅱ"), "finance");
  assert.equal(classifyDividendSector("煤炭开采"), "energy");
  assert.equal(classifyDividendSector("石油石化"), "energy");
  assert.equal(classifyDividendSector("白色家电"), "consumer");
  assert.equal(classifyDividendSector("白酒饮料"), "consumer");
  assert.equal(classifyDividendSector("公用事业"), "utility");
  assert.equal(classifyDividendSector("铁路公路"), "utility");
  assert.equal(classifyDividendSector("航运港口"), "utility");
  assert.equal(classifyDividendSector("半导体"), "other");

  // 2) PB/PE(TTM) ROE 恒等式回填与异常边界防护
  assert.equal(deriveTtmRoeFromPbPe(6.2, 0.62), 10);
  assert.equal(deriveTtmRoeFromPbPe(13.8, 2.02), 14.6);
  assert.equal(deriveTtmRoeFromPbPe(-5, 1.2), null);
  assert.equal(deriveTtmRoeFromPbPe(0, 1.2), null);
  assert.equal(deriveTtmRoeFromPbPe(Number.NaN, 1.2), null);

  // 3) 隐含支付率与红利质量标签（识别一次性高派息/周期陷阱 vs 稳健红利）
  assert.equal(computeImpliedPayoutRatioPct(4.89, 6.2), 30);
  const stableBank = evaluateDividendQuality({
    industry: "银行",
    dividendYield: 5.05,
    peTtm: 6.7,
    roe: 14.4,
    consecutiveDividendYears: 5,
  });
  assert.equal(stableBank.tone, "ok");
  assert.ok(stableBank.tag?.includes("稳健"));

  const payoutTrap = evaluateDividendQuality({
    industry: "银行",
    dividendYield: 9.0,
    peTtm: 12.0, // payout 108% > 95%
    roe: 10.0,
    consecutiveDividendYears: 4,
  });
  assert.equal(payoutTrap.tone, "warn");
  assert.equal(payoutTrap.tag, "派息偏高");

  const oneOffTrap = evaluateDividendQuality({
    industry: "家电",
    dividendYield: 5.2,
    peTtm: 10.0,
    roe: 12.0,
    consecutiveDividendYears: 1,
  });
  assert.equal(oneOffTrap.tone, "warn");
  assert.equal(oneOffTrap.tag, "偶发分红");

  const cyclicalHighPayout = evaluateDividendQuality({
    industry: "煤炭开采",
    dividendYield: 6.5,
    peTtm: 13.5, // payout 88% > 80%
    roe: 14.0,
    consecutiveDividendYears: 5,
  });
  assert.equal(cyclicalHighPayout.tone, "warn");
  assert.equal(cyclicalHighPayout.tag, "周期高派息");

  const cyclicalNormal = evaluateDividendQuality({
    industry: "煤炭能源",
    dividendYield: 5.4,
    peTtm: 13.0, // payout 70%
    roe: 14.6,
    consecutiveDividendYears: 5,
  });
  assert.equal(cyclicalNormal.tone, "caution");
  assert.equal(cyclicalNormal.tag, "周期红利");

  // 4) enrichStockDividendQuality 自动回填缺失 ROE 并写入红利质量字段
  const enriched = enrichStockDividendQuality({
    code: "601398.SH",
    symbol: "601398",
    name: "工商银行",
    pinyin: "gsyh",
    board: "MAIN_SH",
    industry: "银行",
    latestPrice: 6.38,
    changeAmount: 0.08,
    changePct: 1.27,
    amplitude: 1.43,
    high52w: 6.62,
    low52w: 4.86,
    turnoverAmount: 24.5,
    marketCap: 22738.7,
    peTtm: 6.2,
    pb: 0.62,
    turnoverRate: 0.14,
    dividendYield: 4.89,
    roe: null,
    sparkline5d: [6.22, 6.25, 6.28, 6.3, 6.38],
    isSt: false,
    isSuspended: false,
  });
  assert.equal(enriched.roe, 10);
  assert.equal(enriched.roeSource, "derived_pb_pe");
  assert.equal(enriched.payoutRatioPct, 30);
  assert.equal(enriched.dividendQualityTone, "ok");

  // 5) buildFreezeDraftFromHighDividend 准确生成「条件观察池」冻结草稿（含现价/股息率/52周锚点，无 NaN）
  const draft = buildFreezeDraftFromHighDividend(enriched, { scanDate: "2026-12-26" });
  assert.equal(draft.pool, "conditional");
  assert.equal(draft.systemId, "value-reval");
  assert.equal(draft.stockCode, "601398.SH");
  assert.equal(draft.tradePlan.latestClose, 6.38);
  assert.ok(draft.coreThesis.includes("4.89%"));
  assert.ok(draft.coreThesis.includes("52周分位"));
  assertNoNaN(draft);
});
