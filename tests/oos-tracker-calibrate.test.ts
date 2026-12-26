import test from "node:test";
import assert from "node:assert/strict";
import {
  aggregateStrategyMetrics,
  buildOosCalibrationReport,
  computeGrossAndNetReturn,
  computeLimitPrices,
  computeStrategyOverlapMatrix,
  DEFAULT_CALIBRATOR_CONFIG,
  DEFAULT_TRADING_FRICTION_CONFIG,
  evaluatePickOutOfSample,
  evaluateStrategyLifecycleStatus,
  extractScanPicksFromSnapshotRows,
  formatCalibrationAuditMarkdown,
  resolveTradeFriction,
  type CalibratorConfig,
  type DailyScanSnapshotDbRow,
  type ExtractedScanPick,
  type OosTradeAuditRecord,
  type UnadjustedDailyBar,
} from "@/lib/research/oos-calibrate-engine";
import type {
  LiveRecommendationItem,
  MultiSystemRecommendationsResponse,
  SystemRecommendationGroup,
} from "@/lib/research/recommendation-engine";
import type { SystemId } from "@/lib/research/types";

function makeBar(
  date: string,
  open: number,
  high: number,
  low: number,
  close: number,
  volume = 1_000_000,
  turnover: number | null = null
): UnadjustedDailyBar {
  return {
    date,
    open,
    high,
    low,
    close,
    volume,
    turnover: turnover ?? Math.round(volume * ((open + high + low + close) / 4)),
    source: "hithink_fuyao",
  };
}

function makePick(overrides: Partial<ExtractedScanPick> = {}): ExtractedScanPick {
  return {
    snapshotRowId: "snap-1",
    scanDate: "2026-11-02",
    slot: "21:00",
    strategyId: "short-term",
    strategyTitle: "最强交易机会 V1.1",
    symbol: "000001.SZ",
    stockName: "平安银行",
    board: "MAIN_SZ",
    boardLabel: "深市主板",
    matchedModel: "M1 龙头接力",
    pool: "formal",
    score: 88,
    t0CloseSnapshot: 10.0,
    t0TurnoverYuan: 5e8,
    isRiskRevoked: false,
    isWatchCandidate: false,
    riskAuditSummary: null,
    ...overrides,
  };
}

function makeDummyGroup(
  systemId: SystemId,
  items: Array<Partial<LiveRecommendationItem>>
): SystemRecommendationGroup {
  return {
    systemId,
    title: systemId,
    horizon: "1-5d",
    focusSummary: "",
    scannedCount: 100,
    items: items.map((it, idx) => ({
      id: `${systemId}-${idx}`,
      systemId,
      systemTitle: systemId,
      code: it.code ?? "000001.SZ",
      symbol: (it.code ?? "000001.SZ").split(".")[0],
      name: it.name ?? "测试股",
      boardLabel: it.boardLabel ?? "深市主板",
      sector: "科技",
      matchedModel: "M1",
      pool: it.pool ?? "formal",
      score: it.score ?? 85,
      latestClose: it.latestClose ?? 10,
      changePct: 2,
      turnoverAmountBillion: 5,
      marketCapBillion: 100,
      turnoverRatePct: 3,
      peTtm: 20,
      pb: 2,
      pos52wPct: 50,
      buyZoneLow: 9.8,
      buyZoneHigh: 10.2,
      maxAcceptablePrice: 10.5,
      takeProfitPrice: 12,
      expectedUpsidePct: 20,
      stopLossPrice: 9.2,
      expectedDownsidePct: 8,
      payoffRatio: 2.5,
      holdHorizon: "1-5d",
      recommendReason: "",
      hypeLogic: "",
      riskWarning: "",
      triggerCondition: "",
      evidenceTags: ["K"],
      tradePlanRevoked: it.tradePlanRevoked,
      positionRiskFactor: it.positionRiskFactor,
    })),
    methodologyNote: "",
  };
}

function makeSnapshotRow(params: {
  id: string;
  scanDate: string;
  slot: "18:00" | "21:00" | "manual";
  savedAt: string;
  bySystem: Partial<Record<SystemId, Array<Partial<LiveRecommendationItem>>>>;
}): DailyScanSnapshotDbRow {
  const payload: MultiSystemRecommendationsResponse = {
    generatedAt: params.savedAt,
    dataSource: {
      source: "ths",
      requestedMode: "auto",
      asOf: params.savedAt,
      asOfLabel: params.savedAt,
      marketStatusLabel: "盘后",
      fallbackUsed: false,
      fallbackReason: null,
      totalCount: 5000,
      thsEnvConfigured: true,
      latencyMs: 100,
    },
    universeTotal: 5000,
    groups: {
      "short-term": makeDummyGroup("short-term", params.bySystem["short-term"] ?? []),
      "value-reval": makeDummyGroup("value-reval", params.bySystem["value-reval"] ?? []),
      "ai-industry": makeDummyGroup("ai-industry", params.bySystem["ai-industry"] ?? []),
      "chinext-20cm": makeDummyGroup("chinext-20cm", params.bySystem["chinext-20cm"] ?? []),
    },
    crossSystemResonances: [],
    disclaimer: "",
  };

  return {
    id: params.id,
    scan_date: params.scanDate,
    slot: params.slot,
    trigger_type: "scheduled",
    source_kind: "ths",
    total_recommended: Object.values(params.bySystem).reduce(
      (sum, arr) => sum + (arr?.length ?? 0),
      0
    ),
    payload_json: payload,
    saved_at: params.savedAt,
  };
}

test("交易摩擦参数：默认万2.5佣金+最低5元+千0.5印花税+双边千1.5滑点精确扣费", () => {
  // 默认 50,000 元仓位：5 / 50000 = 0.0001 < 0.00025，按万 2.5 计费
  const fDefault = resolveTradeFriction(DEFAULT_TRADING_FRICTION_CONFIG, 5e8);
  assert.equal(fDefault.buyCommissionRate, 0.00025);
  assert.equal(fDefault.sellCommissionRate, 0.00025);
  assert.equal(fDefault.stampDutySellRate, 0.0005);
  assert.equal(fDefault.buySlippageRate, 0.0015);
  assert.equal(fDefault.sellSlippageRate, 0.0015);
  assert.equal(fDefault.roundTripCostBps, 40);

  // 小额仓位 10,000 元：自动触发最低 5 元佣金（单边 0.0005 = 5 bps）
  const fSmall = resolveTradeFriction(
    { ...DEFAULT_TRADING_FRICTION_CONFIG, simulatedOrderNotionalYuan: 10_000 },
    5e8
  );
  assert.equal(fSmall.buyCommissionRate, 0.0005);
  assert.equal(fSmall.roundTripCostBps, 45);

  // 买入 10.00 卖出 11.00（毛收益 +10%）：精确扣费净收益应略低于 10% - 0.40%
  const ret = computeGrossAndNetReturn(10.0, 11.0, fDefault);
  assert.ok(ret !== null);
  assert.equal(ret.grossReturn, 0.1);
  assert.ok(ret.netReturn > 0.095 && ret.netReturn < 0.096);
});

test("T+1 可交易性校验：一字涨停、停牌、零成交量、未开盘与数据缺失均显式标记且不补零", () => {
  const marketDates = [
    "2026-11-02",
    "2026-11-03",
    "2026-11-04",
    "2026-11-05",
    "2026-11-06",
    "2026-11-09",
  ];
  const pick = makePick({ scanDate: "2026-11-02", t0CloseSnapshot: 10.0 });

  // 1. 一字涨停（主板 +10% -> 11.00，开盘=最低=11.00）-> BUY_BLOCKED
  const limitUpRes = evaluatePickOutOfSample(
    pick,
    [
      makeBar("2026-11-02", 9.8, 10.1, 9.7, 10.0),
      makeBar("2026-11-03", 11.0, 11.0, 11.0, 11.0, 50_000),
      makeBar("2026-11-04", 11.2, 11.5, 11.1, 11.4),
    ],
    marketDates
  );
  assert.equal(limitUpRes.tradabilityStatus, "BUY_BLOCKED");
  assert.equal(limitUpRes.isT1OneWordLimitUp, true);
  assert.equal(limitUpRes.t1NetReturn, null);
  assert.equal(limitUpRes.t5NetReturn, null);

  // 2. T+1 停牌缺失（有 T0 和 T+2，独缺 T+1），严禁错把 T+2 当 T+1！
  const suspendedRes = evaluatePickOutOfSample(
    pick,
    [
      makeBar("2026-11-02", 9.8, 10.1, 9.7, 10.0),
      makeBar("2026-11-04", 10.2, 10.6, 10.1, 10.5),
    ],
    marketDates
  );
  assert.equal(suspendedRes.tradabilityStatus, "BUY_BLOCKED");
  assert.equal(suspendedRes.isT1Suspended, true);
  assert.equal(suspendedRes.t1TradeDate, null);

  // 3. T+1 起连续 >= 5 个交易日无成交（疑似退市/长期停牌）-> UNTRADABLE
  const delistedRes = evaluatePickOutOfSample(
    pick,
    [makeBar("2026-11-02", 9.8, 10.1, 9.7, 10.0)],
    marketDates
  );
  assert.equal(delistedRes.tradabilityStatus, "UNTRADABLE");

  // 4. 拉取不到行情（空数组）-> DATA_MISSING
  const missingDataRes = evaluatePickOutOfSample(pick, [], marketDates);
  assert.equal(missingDataRes.tradabilityStatus, "DATA_MISSING");
  assert.ok(missingDataRes.statusReason.startsWith("MARKET_DATA_FETCH_FAILED"));

  // 5. T+1 尚未开市（扫描日已是交易所最新交易日）-> DATA_MISSING (AWAITING_T1_OPEN)
  const awaitingRes = evaluatePickOutOfSample(
    makePick({ scanDate: "2026-11-09" }),
    [makeBar("2026-11-09", 10.0, 10.2, 9.9, 10.1)],
    marketDates
  );
  assert.equal(awaitingRes.tradabilityStatus, "DATA_MISSING");
  assert.ok(awaitingRes.statusReason.startsWith("AWAITING_T1_OPEN"));

  // 6. 盘前/增量风控撤销 -> UNTRADABLE (RISK_VETOED)
  const revokedRes = evaluatePickOutOfSample(
    makePick({ isRiskRevoked: true, riskAuditSummary: "行政监管措施" }),
    [
      makeBar("2026-11-02", 9.8, 10.1, 9.7, 10.0),
      makeBar("2026-11-03", 10.0, 10.5, 9.9, 10.4),
    ],
    marketDates
  );
  assert.equal(revokedRes.tradabilityStatus, "UNTRADABLE");
  assert.ok(revokedRes.statusReason.startsWith("RISK_VETOED"));
});

test("T+5 平仓顺延：遇跌停与停牌顺延至首个可卖出日；支持开盘价与均价(VWAP)建仓切换", () => {
  const marketDates = [
    "2026-11-02", // T
    "2026-11-03", // T+1
    "2026-11-04", // T+2
    "2026-11-05", // T+3
    "2026-11-06", // T+4
    "2026-11-09", // T+5（收盘封死跌停）
    "2026-11-10", // T+6（停牌无成交）
    "2026-11-11", // T+7（正常可卖出）
  ];

  // T+4 收盘 10.00 -> T+5 主板跌停价 9.00
  const { limitDownPrice } = computeLimitPrices(10.0, "MAIN_SZ", "000001.SZ");
  assert.equal(limitDownPrice, 9.0);

  const bars: UnadjustedDailyBar[] = [
    makeBar("2026-11-02", 9.8, 10.1, 9.7, 10.0),
    makeBar("2026-11-03", 10.2, 10.8, 10.1, 10.5, 1_000_000, 10_400_000), // VWAP = 10.40
    makeBar("2026-11-04", 10.5, 10.7, 10.2, 10.3),
    makeBar("2026-11-05", 10.3, 10.4, 9.9, 10.1),
    makeBar("2026-11-06", 10.1, 10.2, 9.9, 10.0),
    makeBar("2026-11-09", 9.5, 9.6, 9.0, 9.0, 200_000), // T+5 封死跌停
    // 2026-11-10 缺失（停牌）
    makeBar("2026-11-11", 8.8, 9.3, 8.7, 9.2, 800_000), // T+7 首个可卖日
  ];

  const openRes = evaluatePickOutOfSample(makePick(), bars, marketDates, {
    ...DEFAULT_CALIBRATOR_CONFIG,
    entryPriceMode: "open",
  });
  assert.equal(openRes.tradabilityStatus, "TRADABLE");
  assert.equal(openRes.entryPrice, 10.2);
  assert.equal(openRes.t5ExitStatus, "SETTLED_DEFERRED");
  assert.equal(openRes.t5ExitDate, "2026-11-11");
  assert.equal(openRes.t5DeferredDays, 2);
  assert.equal(openRes.t5ExitPrice, 9.2);
  assert.ok(openRes.t5NetReturn !== null && openRes.t5NetReturn < -0.098);

  // 切换为均价(VWAP)建仓：应取 10.40 而非开盘价 10.20
  const vwapRes = evaluatePickOutOfSample(makePick(), bars, marketDates, {
    ...DEFAULT_CALIBRATOR_CONFIG,
    entryPriceMode: "vwap",
  });
  assert.equal(vwapRes.entryPrice, 10.4);
  assert.ok(
    vwapRes.t5NetReturn !== null &&
      openRes.t5NetReturn !== null &&
      vwapRes.t5NetReturn < openRes.t5NetReturn
  );
});

test("策略重合度惩罚：Jaccard > 0.60 触发 HIGH_OVERLAP_WARNING 并施加权重惩罚", () => {
  const rows: DailyScanSnapshotDbRow[] = [
    makeSnapshotRow({
      id: "r1",
      scanDate: "2026-11-02",
      slot: "21:00",
      savedAt: "2026-11-02T13:05:00Z",
      bySystem: {
        "short-term": [{ code: "300454.SZ" }, { code: "300308.SZ" }, { code: "300502.SZ" }],
        "chinext-20cm": [{ code: "300454.SZ" }, { code: "300308.SZ" }, { code: "300502.SZ" }],
        "value-reval": [{ code: "600909.SH" }],
      },
    }),
    // 同日 manual 槽位在 primary 模式下应被自动去重，不重复计样
    makeSnapshotRow({
      id: "r1-manual",
      scanDate: "2026-11-02",
      slot: "manual",
      savedAt: "2026-11-02T12:00:00Z",
      bySystem: {
        "short-term": [{ code: "999999.SZ" }],
      },
    }),
  ];

  const { selectedRows, picks } = extractScanPicksFromSnapshotRows(rows, {
    slotPolicy: "primary",
  });
  assert.equal(selectedRows.length, 1);
  assert.equal(selectedRows[0].slot, "21:00");

  const matrix = computeStrategyOverlapMatrix(picks, 0.6);
  const pair = matrix.find(
    (p) =>
      (p.strategyA === "short-term" && p.strategyB === "chinext-20cm") ||
      (p.strategyA === "chinext-20cm" && p.strategyB === "short-term")
  );
  assert.ok(pair);
  assert.equal(pair.avgJaccard, 1);
  assert.equal(pair.warning, "HIGH_OVERLAP_WARNING");

  const lowPair = matrix.find(
    (p) => p.strategyA === "short-term" && p.strategyB === "value-reval"
  );
  assert.ok(lowPair);
  assert.equal(lowPair.avgJaccard, 0);
  assert.equal(lowPair.warning, "OK");
});

test("策略自动降权与淘汰（Auto-Elimination）：精确验证 ACTIVE / WATCH / DISABLED 边界与净值曲线", () => {
  const cfg = DEFAULT_CALIBRATOR_CONFIG.elimination;

  // 1. N=16 且 Net EV > 0 -> ACTIVE
  const active = evaluateStrategyLifecycleStatus({
    effectiveSamples: 16,
    netEv: 0.012,
    winRate: 0.56,
    payoffRatio: 1.4,
    consecutiveNegativeEv: false,
    config: cfg,
  });
  assert.equal(active.status, "ACTIVE");

  // 2. N=12 (<15) 即便正收益 -> WATCH
  const lowSample = evaluateStrategyLifecycleStatus({
    effectiveSamples: 12,
    netEv: 0.03,
    winRate: 0.75,
    payoffRatio: 2.0,
    consecutiveNegativeEv: false,
    config: cfg,
  });
  assert.equal(lowSample.status, "WATCH");

  // 3. N=18 且 Net EV = -0.2%（处于 [-0.3%, 0%]）-> WATCH
  const borderline = evaluateStrategyLifecycleStatus({
    effectiveSamples: 18,
    netEv: -0.002,
    winRate: 0.45,
    payoffRatio: 0.95,
    consecutiveNegativeEv: false,
    config: cfg,
  });
  assert.equal(borderline.status, "WATCH");

  // 4. N=22 且连续分段 Net EV < 0 -> DISABLED
  const disabledConsec = evaluateStrategyLifecycleStatus({
    effectiveSamples: 22,
    netEv: -0.008,
    winRate: 0.41,
    payoffRatio: 0.85,
    consecutiveNegativeEv: true,
    config: cfg,
  });
  assert.equal(disabledConsec.status, "DISABLED");

  // 5. 聚合验证：同时包含 ACTIVE、WATCH、DISABLED 与高重合降权
  const syntheticRecords: OosTradeAuditRecord[] = [];
  const makeSettledRecord = (
    strategyId: SystemId,
    idx: number,
    netRet: number
  ): OosTradeAuditRecord => ({
    snapshotRowId: `s-${idx}`,
    scanDate: `2026-11-${String((idx % 25) + 1).padStart(2, "0")}`,
    slot: "21:00",
    strategyId,
    strategyTitle: strategyId,
    symbol: `0000${String(idx).padStart(2, "0")}.SZ`,
    stockName: `样本${idx}`,
    board: "MAIN_SZ",
    matchedModel: "M1",
    pool: "formal",
    score: 85,
    isWatchCandidate: false,
    t0RefClose: 10,
    t0TurnoverYuan: 5e8,
    t1ExpectedDate: "2026-11-02",
    t1TradeDate: "2026-11-02",
    t1Open: 10,
    t1High: 10.5,
    t1Low: 9.8,
    t1Close: 10.1,
    t1Vwap: 10.1,
    t1Volume: 1_000_000,
    t1LimitUpPrice: 11,
    t1LimitDownPrice: 9,
    isT1Suspended: false,
    isT1OneWordLimitUp: false,
    tradabilityStatus: "TRADABLE",
    statusReason: "OK",
    entryPriceMode: "open",
    entryPrice: 10,
    friction: resolveTradeFriction(DEFAULT_TRADING_FRICTION_CONFIG, 5e8),
    t1GrossReturn: netRet + 0.004,
    t1NetReturn: netRet,
    t2ExpectedDate: "2026-11-03",
    t2TradeDate: "2026-11-03",
    t2Close: 10.2,
    t2GrossReturn: netRet + 0.004,
    t2NetReturn: netRet,
    t5ExpectedDate: "2026-11-06",
    t5ExitDate: "2026-11-06",
    t5ExitPrice: 10 * (1 + netRet + 0.004),
    t5ExitStatus: "SETTLED",
    t5DeferredDays: 0,
    t5DeferReasons: [],
    t5GrossReturn: netRet + 0.004,
    t5NetReturn: netRet,
    mae5dReturn: Math.min(0, netRet),
    dataSource: "hithink_fuyao",
  });

  // short-term: 16 笔稳健正 EV (+2% / -1% 交替 -> Net EV = +0.5%) -> ACTIVE
  for (let i = 0; i < 16; i++) {
    syntheticRecords.push(makeSettledRecord("short-term", i, i % 2 === 0 ? 0.02 : -0.01));
  }
  // value-reval: 22 笔持续负 EV (-1.5%) -> DISABLED
  for (let i = 0; i < 22; i++) {
    syntheticRecords.push(makeSettledRecord("value-reval", i, i % 4 === 0 ? 0.005 : -0.02));
  }
  // ai-industry: 8 笔 (<15) -> WATCH
  for (let i = 0; i < 8; i++) {
    syntheticRecords.push(makeSettledRecord("ai-industry", i, 0.01));
  }

  const metrics = aggregateStrategyMetrics(syntheticRecords, [], DEFAULT_CALIBRATOR_CONFIG);
  const st = metrics.find((m) => m.strategyId === "short-term")!;
  const vr = metrics.find((m) => m.strategyId === "value-reval")!;
  const ai = metrics.find((m) => m.strategyId === "ai-industry")!;

  assert.equal(st.status, "ACTIVE");
  assert.equal(st.winRate, 0.5);
  assert.equal(st.payoffRatio, 2);
  assert.equal(st.netEv, 0.005);
  assert.equal(st.maxSingleDrawdown, -0.01);
  assert.ok(st.finalNav > 1);
  assert.ok(st.suggestedWeight > 0 && st.suggestedWeight <= 0.5);

  assert.equal(vr.status, "DISABLED");
  assert.equal(vr.consecutiveNegativeEv, true);
  assert.equal(vr.suggestedWeight, 0);
  assert.ok(vr.finalNav < 1);

  assert.equal(ai.status, "WATCH");
  assert.equal(ai.suggestedWeight, 0);
});

test("端到端报告与 Markdown 审计表生成：无 NaN/Infinity 且输出关键字段", () => {
  const row = makeSnapshotRow({
    id: "snap-e2e",
    scanDate: "2026-11-02",
    slot: "21:00",
    savedAt: "2026-11-02T13:10:00Z",
    bySystem: {
      "short-term": [{ code: "000001.SZ", name: "平安银行", latestClose: 10 }],
    },
  });
  const marketDates = [
    "2026-11-02",
    "2026-11-03",
    "2026-11-04",
    "2026-11-05",
    "2026-11-06",
    "2026-11-09",
  ];
  const barsBySymbol = new Map<string, UnadjustedDailyBar[]>([
    [
      "000001.SZ",
      [
        makeBar("2026-11-02", 9.9, 10.1, 9.8, 10.0),
        makeBar("2026-11-03", 10.1, 10.5, 10.0, 10.4),
        makeBar("2026-11-04", 10.4, 10.6, 10.2, 10.5),
        makeBar("2026-11-05", 10.5, 10.8, 10.4, 10.7),
        makeBar("2026-11-06", 10.7, 10.9, 10.5, 10.6),
        makeBar("2026-11-09", 10.6, 11.0, 10.5, 10.9),
      ],
    ],
  ]);

  const config: CalibratorConfig = DEFAULT_CALIBRATOR_CONFIG;
  const report = buildOosCalibrationReport({
    auditDate: "2026-11-10",
    windowStart: "2026-11-01",
    windowEnd: "2026-11-10",
    slotPolicy: "primary",
    snapshotRows: [row],
    barsBySymbol,
    marketTradingDates: marketDates,
    config,
  });

  const md = formatCalibrationAuditMarkdown(report);
  assert.ok(md.includes("策略样本外净收益与淘汰审计表"));
  assert.ok(md.includes("`short-term`"));
  assert.ok(!md.includes("NaN"));
  assert.ok(!md.includes("Infinity"));
});
