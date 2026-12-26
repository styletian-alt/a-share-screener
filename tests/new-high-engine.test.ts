import test from "node:test";
import assert from "node:assert/strict";
import {
  auditBacktestMetrics,
  buildCrossSectionalSignalPanel,
  buildNewHighCardTradePlan,
  classifyNewHighLiveSignals,
  classifySampleConfidence,
  computeAtrSeries,
  evaluateMarketCircuitBreaker,
  generateSignalsForStockBars,
  studentTTwoSidedPValue,
  type DailyOhlcvBar,
  type EnrichedSignalRow,
  type NewHighAuditReport,
  type StockSignalMeta,
} from "@/lib/research/new-high-engine";
import { saveNewHighAuditSnapshot } from "@/lib/research/new-high-store";
import type { StockRiskAuditResult } from "@/lib/research/risk-guard";

function makeDates(count: number): string[] {
  const out: string[] = [];
  const start = Date.parse("2026-09-01T00:00:00Z");
  for (let i = 0; i < count; i++) {
    out.push(new Date(start + i * 86400_000).toISOString().slice(0, 10));
  }
  return out;
}

function makePlan2BaseBars(): DailyOhlcvBar[] {
  const dates = makeDates(15);
  // 前 10 天宽幅震荡（ATR 较大，约 1.8 元），后 3 天波动大幅压缩（ATR3 约 0.55 元 -> ATR3/ATR10 < 0.75）
  // 第 12 天（idx=12）收盘创 10 日新高，隔夜 3 日累计溢价 > 0.5%，日内温和阳线 ~3%，放量 1.8x
  const specs: Array<[number, number, number, number, number, number]> = [
    // [open, high, low, close, amountYi, turnover]
    [20.0, 21.2, 19.0, 20.1, 4.0, 7.0], // 0
    [20.2, 21.4, 19.2, 20.0, 4.2, 7.2], // 1
    [19.9, 21.3, 19.1, 20.3, 4.1, 7.1], // 2
    [20.4, 21.5, 19.3, 20.2, 4.3, 7.5], // 3
    [20.1, 21.3, 19.2, 20.4, 4.0, 6.8], // 4
    [20.3, 21.4, 19.3, 20.5, 4.1, 7.0], // 5
    [20.5, 21.6, 19.5, 20.6, 4.2, 7.1], // 6
    [20.6, 21.7, 19.6, 20.8, 4.0, 6.9], // 7
    [20.8, 21.8, 19.7, 20.9, 4.2, 7.2], // 8
    [20.9, 21.8, 19.8, 21.0, 4.1, 7.0], // 9
    // 压缩开始：idx 10, 11, 12 极窄振幅 + 连续轻微高开（隔夜正溢价）
    [21.1, 21.4, 21.0, 21.2, 4.0, 6.8], // 10: overnight +0.475%
    [21.3, 21.55, 21.2, 21.4, 4.0, 6.9], // 11: overnight +0.471%
    [21.55, 22.25, 21.5, 22.2, 7.5, 11.5], // 12: overnight +0.698%, 3d sum +1.64%, intraday +2.97%, close>close10prev(21.4), >=0.98*high10prev(21.8), amt/volMa5=7.5/4.06=1.85
    [22.4, 23.1, 22.2, 22.9, 8.0, 12.0], // 13: T+1
    [22.9, 23.8, 22.7, 23.6, 8.2, 12.2], // 14: T+2
  ];

  return specs.map(([open, high, low, close, amtYi, tr], idx) => ({
    tradeDate: dates[idx],
    open,
    high,
    low,
    close,
    preClose: idx > 0 ? specs[idx - 1][3] : open,
    amount: amtYi * 1e8,
    turnoverRate: tr,
    circMv: 120 * 1e8, // 120 亿 <= 300 亿
    hasNegativeEvent: false,
  }));
}

const DEFAULT_META: StockSignalMeta = {
  tsCode: "300888.SZ",
  symbol: "300888",
  name: "测试龙头",
  board: "CYB",
  industry: "通信设备",
  isSt: false,
  listDate: "2020-01-01",
};

test("1. ATR(3)/ATR(10) 与精确双侧 Student-t p值匹配统计理论值", () => {
  const bars = makePlan2BaseBars();
  const atr3 = computeAtrSeries(bars, 3);
  const atr10 = computeAtrSeries(bars, 10);

  assert.equal(atr3[0], null);
  assert.equal(atr3[1], null);
  assert.ok(atr3[2] !== null && atr3[2] > 0);
  assert.equal(atr10[8], null);
  assert.ok(atr10[9] !== null && atr10[9] > 0);

  // idx=12 处于压缩态：TR[10]=0.4, TR[11]=0.35, TR[12]=0.85 -> ATR3 = (0.4+0.35+0.85)/3 = 0.5333...
  assert.ok(Math.abs((atr3[12] as number) - (0.4 + 0.35 + 0.85) / 3) < 1e-6);
  assert.ok((atr3[12] as number) / (atr10[12] as number) < 0.75);

  // Student-t 精确对照：t=2.04523, df=29 => p ≈ 0.05；t=2.85, df=50 => p ≈ 0.006338
  assert.ok(Math.abs(studentTTwoSidedPValue(2.04523, 29) - 0.05) < 1e-4);
  assert.ok(Math.abs(studentTTwoSidedPValue(2.85, 50) - 0.006338) < 1e-4);
  assert.equal(studentTTwoSidedPValue(0, 30), 1);
});

test("2. 方案二正例触发与全部一票否决硬过滤（ST/次新/利空/流动性/市值/一字板/低价/跑输行业）", () => {
  const bars = makePlan2BaseBars();
  const indRetMap = new Map<string, number>([[bars[12].tradeDate, 0.02]]); // 行业10日涨 2%，个股10日涨 (22.2/20.3-1)=9.36% -> 超额 +7.36% > 2%

  const okRows = generateSignalsForStockBars(bars, DEFAULT_META, indRetMap);
  assert.equal(okRows[12].sigPlan2, true, "满足全部方案二条件时 idx=12 必须触发 sigPlan2");
  assert.equal(okRows[12].isNewHigh10d, true);
  assert.equal(okRows[12].isNewHigh7d, true);
  assert.equal(okRows[12].isNewHigh3d, true);

  // (a) ST 否决
  assert.equal(
    generateSignalsForStockBars(bars, { ...DEFAULT_META, isSt: true }, indRetMap)[12].sigPlan2,
    false
  );
  // (b) 次新 < 60日 否决
  assert.equal(
    generateSignalsForStockBars(bars, { ...DEFAULT_META, listDaysOverride: 45 }, indRetMap)[12]
      .sigPlan2,
    false
  );
  // (c) has_negative_event 公告利空否决
  const negBars = bars.map((b, i) => (i === 12 ? { ...b, hasNegativeEvent: true } : b));
  assert.equal(generateSignalsForStockBars(negBars, DEFAULT_META, indRetMap)[12].sigPlan2, false);

  // (d) 成交额 < 3亿 否决
  const lowAmtBars = bars.map((b, i) => (i === 12 ? { ...b, amount: 2.8e8 } : b));
  assert.equal(
    generateSignalsForStockBars(lowAmtBars, DEFAULT_META, indRetMap)[12].sigPlan2,
    false
  );

  // (e) 流通市值 > 300亿 否决
  const megaCapBars = bars.map((b, i) => (i === 12 ? { ...b, circMv: 3.2e10 } : b));
  assert.equal(
    generateSignalsForStockBars(megaCapBars, DEFAULT_META, indRetMap)[12].sigPlan2,
    false
  );

  // (f) 一字涨停不可买 否决
  const oneWordBars = bars.map((b, i) =>
    i === 12 ? { ...b, open: 23.54, high: 23.54, low: 23.54, close: 23.54 } : b
  );
  assert.equal(
    generateSignalsForStockBars(oneWordBars, DEFAULT_META, indRetMap)[12].sigPlan2,
    false
  );

  // (g) 低价股 (<15元) 否决
  const cheapBars = bars.map((b) => ({
    ...b,
    open: b.open * 0.5,
    high: b.high * 0.5,
    low: b.low * 0.5,
    close: b.close * 0.5,
    preClose: b.preClose * 0.5,
  }));
  assert.equal(generateSignalsForStockBars(cheapBars, DEFAULT_META, indRetMap)[12].sigPlan2, false);

  // (h) 行业涨幅高于个股（无特质超额 <= 2%）否决
  const hotIndMap = new Map<string, number>([[bars[12].tradeDate, 0.12]]);
  assert.equal(generateSignalsForStockBars(bars, DEFAULT_META, hotIndMap)[12].sigPlan2, false);
});

test("3. 方案三（二阶新高：首破唤醒 -> 1~3日缩量洗盘 -> 3日新高反包穿透10日新高）正反例验证", () => {
  const dates = makeDates(16);
  const specs: Array<[number, number, number, number, number, number]> = [
    [18.0, 18.4, 17.7, 18.0, 3.5, 5.0], // 0
    [18.0, 18.3, 17.8, 18.1, 3.6, 5.2], // 1
    [18.1, 18.4, 17.9, 18.2, 3.4, 5.0], // 2
    [18.2, 18.5, 18.0, 18.3, 3.5, 5.1], // 3
    [18.3, 18.6, 18.1, 18.4, 3.6, 5.2], // 4
    [18.4, 18.6, 18.2, 18.5, 3.5, 5.1], // 5
    [18.5, 18.7, 18.3, 18.5, 3.6, 5.2], // 6
    [18.5, 18.8, 18.3, 18.6, 3.5, 5.0], // 7
    [18.6, 18.8, 18.4, 18.6, 3.6, 5.1], // 8
    [18.6, 18.9, 18.4, 18.7, 3.5, 5.0], // 9
    // idx=10 股性唤醒日：创10日新高，涨幅 +8.02% (>=7%)，成交额 8.0亿 (>= 1.5 * 3.54 = 5.31)
    [18.8, 20.4, 18.75, 20.2, 8.0, 14.5], // 10: wake_up_day = true
    // idx=11, 12 缩量洗盘 2 日：不破 MA10(~18.8) * 0.985，且 idx=12 成交额 4.2亿 <= 0.75 * 8.0亿 (6.0亿)
    [20.1, 20.3, 19.6, 19.9, 5.6, 10.0], // 11
    [19.8, 20.0, 19.4, 19.7, 4.2, 7.5], // 12
    // idx=13 二阶点火：t-3 有唤醒日；close 20.6 > high_3_prev(20.4) & >= 0.99*high_10_prev(20.4)
    // pct_chg = 20.6/19.7 - 1 = +4.57% (>=3%), bodyRatio=(20.6-19.8)/(20.7-19.7)=0.80 (>=0.55)
    // amount 6.8亿 > 4.2*1.15 (4.83亿), turnover 12.8% ∈ [6, 28]
    [19.8, 20.7, 19.7, 20.6, 6.8, 12.8], // 13: sigPlan3 = true!
    [20.8, 21.5, 20.6, 21.3, 7.5, 13.5], // 14: T+1
    [21.4, 22.1, 21.1, 21.9, 7.2, 13.0], // 15: T+2
  ];

  const bars: DailyOhlcvBar[] = specs.map(([open, high, low, close, amtYi, tr], idx) => ({
    tradeDate: dates[idx],
    open,
    high,
    low,
    close,
    preClose: idx > 0 ? specs[idx - 1][3] : open,
    amount: amtYi * 1e8,
    turnoverRate: tr,
    circMv: 90 * 1e8,
    hasNegativeEvent: false,
  }));

  const rows = generateSignalsForStockBars(bars, DEFAULT_META);
  assert.equal(rows[10].wakeUpDay, true, "idx=10 应被识别为股性唤醒日");
  assert.equal(rows[13].wakeInWindow, true, "idx=13 时 t-3 唤醒日应落在 t-4~t-2 窗口内");
  assert.equal(rows[13].healthyPullback, true, "idx=13 前缩量回踩应通过健康洗盘检验");
  assert.equal(rows[13].sigPlan3, true, "idx=13 必须触发方案三二阶新高信号");

  // 反例：若昨日未缩量（idx=12 成交额 7.0亿 > 0.75 * 8.0亿），必须拦截
  const unshrunkBars = bars.map((b, i) => (i === 12 ? { ...b, amount: 7.0e8 } : b));
  assert.equal(generateSignalsForStockBars(unshrunkBars, DEFAULT_META)[13].sigPlan3, false);

  // 反例：若昨日跌破 MA10 * 0.985，必须拦截
  const brokenMaBars = bars.map((b, i) => (i === 12 ? { ...b, low: 17.5 } : b));
  assert.equal(generateSignalsForStockBars(brokenMaBars, DEFAULT_META)[13].sigPlan3, false);
});

test("4. 截面板块共振(>=3)硬约束、样本不足(<30)拦截、T+1一字涨停剔除与 t>2.85 多重检验", () => {
  // 4a) 验证 buildCrossSectionalSignalPanel 截面计数：同行业仅 2 只创 10 日新高 -> auditBacktestMetrics 必须排除
  const baseBars = makePlan2BaseBars();
  const peerFlatBars = baseBars.map((b) => ({
    ...b,
    open: 20.0,
    high: 20.3,
    low: 19.7,
    close: 20.0,
    preClose: 20.0,
  }));

  const panelOnly2NewHigh = buildCrossSectionalSignalPanel([
    { meta: { ...DEFAULT_META, tsCode: "300001.SZ", symbol: "300001" }, bars: baseBars },
    { meta: { ...DEFAULT_META, tsCode: "300002.SZ", symbol: "300002" }, bars: baseBars },
    { meta: { ...DEFAULT_META, tsCode: "300003.SZ", symbol: "300003" }, bars: peerFlatBars },
  ]);
  const auditOnly2 = auditBacktestMetrics(panelOnly2NewHigh, "sig_plan2");
  assert.equal(auditOnly2.nTrades, 0, "同行业仅2只创10日新高时不得进入截面审计");

  // 4b) 构造合成截面结果测试 <30 样本拦截、>=30 且 t>2.85 达标、以及 T+1 一字涨停剔除与 -6% 截断差异
  const mkRow = (
    idx: number,
    retT0c: number,
    retT1o: number,
    opts?: { indCount?: number; t1OneWord?: boolean }
  ): EnrichedSignalRow => ({
    tsCode: `300${String(idx).padStart(3, "0")}.SZ`,
    symbol: `300${String(idx).padStart(3, "0")}`,
    name: `样本${idx}`,
    board: "CYB",
    industry: "通信设备",
    tradeDate: `2026-10-${String((idx % 28) + 1).padStart(2, "0")}`,
    open: 20,
    high: 21,
    low: 19.8,
    close: 20.8,
    preClose: 20,
    amount: 6e8,
    turnoverRate: 10,
    circMv: 100e8,
    isSt: false,
    listDays: 500,
    hasNegativeEvent: false,
    pctChg: 0.04,
    isOneWordLimit: false,
    baseValid: true,
    high3Prev: 20.5,
    high7Prev: 20.5,
    high10Prev: 20.6,
    close10Prev: 20.4,
    atr3: 0.5,
    atr10: 1.0,
    atrCompressionRatio: 0.5,
    volMa5Prev: 3.5e8,
    volumeRatio5d: 1.71,
    overnightRet: 0.005,
    intradayRet: 0.039,
    overnight3dSum: 0.015,
    stockRet10d: 0.08,
    industryRet10d: 0.02,
    excessRet10d: 0.06,
    ma10: 19.9,
    bodyRatio: 0.67,
    wakeUpDay: false,
    wakeInWindow: false,
    healthyPullback: false,
    isNewHigh3d: true,
    isNewHigh7d: true,
    isNewHigh10d: true,
    sigPlan2: true,
    sigPlan3: false,
    industryNewHigh10dCount: opts?.indCount ?? 4,
    retT0cToT1c: retT0c,
    retT1oToT2c: retT1o,
    t1IsOneWordLimitUp: opts?.t1OneWord ?? false,
  });

  // 20 笔高胜率交易：因 < 30，必须返回 INSUFFICIENT_SAMPLES 且 passMultipleTestingHurdle285 = false
  const twentyRows = Array.from({ length: 20 }, (_, i) =>
    mkRow(i, i % 4 === 0 ? -0.01 : 0.035, i % 4 === 0 ? -0.01 : 0.035)
  );
  const res20 = auditBacktestMetrics(twentyRows, "sig_plan2");
  assert.equal(res20.status, "INSUFFICIENT_SAMPLES");
  assert.equal(res20.nTrades, 20);
  assert.equal(res20.passMultipleTestingHurdle285, false);

  // 36 笔样本（含 2 笔 T+1 一字涨停不可买，及 1 笔 -12% 跳空跌停）：
  const thirtySixRows: EnrichedSignalRow[] = [];
  for (let i = 0; i < 36; i++) {
    if (i === 0 || i === 1) {
      thirtySixRows.push(mkRow(i, 0.1, 0.12, { t1OneWord: true }));
    } else if (i === 2) {
      thirtySixRows.push(mkRow(i, -0.12, -0.12));
    } else if (i % 5 === 0) {
      thirtySixRows.push(mkRow(i, -0.015, -0.015));
    } else {
      thirtySixRows.push(mkRow(i, 0.038, 0.038));
    }
  }

  const clippedAudit = auditBacktestMetrics(thirtySixRows, "sig_plan2", {
    retCol: "ret_t0c_to_t1c",
    clipStopLoss: -0.06,
    excludeUntradableT1: false,
  });
  assert.equal(clippedAudit.status, "OK");
  assert.equal(clippedAudit.nTrades, 36);
  assert.equal(clippedAudit.maxDrawdownSingle, -0.0625); // -0.06 - 0.0025 摩擦
  assert.ok((clippedAudit.tStat ?? 0) > 2.85);
  assert.equal(clippedAudit.passMultipleTestingHurdle285, true);

  const strictAudit = auditBacktestMetrics(thirtySixRows, "sig_plan2", {
    retCol: "ret_t1o_to_t2c",
    clipStopLoss: null,
    excludeUntradableT1: true,
  });
  assert.equal(strictAudit.status, "OK");
  assert.equal(strictAudit.nTrades, 34, "严格次日竞价口径必须剔除 2 笔 T+1 一字涨停不可买样本");
  assert.equal(strictAudit.excludedUntradableCount, 2);
  assert.equal(strictAudit.maxDrawdownSingle, -0.1225, "不截断口径必须完整暴露 -12% 跳空 + 0.25% 摩擦");
  assert.ok((strictAudit.netEvPerTrade ?? 0) < (clippedAudit.netEvPerTrade ?? 0));
});

test("5. 动态跌停占比熔断与新增 Level 1.5 结构性分化状态判定", () => {
  // 5a) 仅 18 家跌停但占 5000 股比例 0.36% (<1.5%) 且上涨占比 48% -> Level 0 正常（旧绝对15家红线已移除）
  const normal = evaluateMarketCircuitBreaker({
    totalCatalog: 5225,
    totalActiveNonSt: 5000,
    upCount: 2400,
    downCount: 2500,
    upRatioPct: 48,
    medianReturnPct: -0.2,
    limitUpCount: 55,
    limitDownCount: 18,
    totalTurnoverBillion: 13500,
    resonantIndustryCount: 4,
  });
  assert.equal(normal.circuitBreakerLevel, 0);
  assert.equal(normal.limitDownRatioPct, 0.36);

  // 5b) 全市场上涨占比 16% (<20%) 但存在 4 个行业 10 日新高家数达标 (>=3) 且未触及 1.5% 跌停恐慌 -> Level 1.5 结构性分化
  const level15 = evaluateMarketCircuitBreaker({
    totalCatalog: 5225,
    totalActiveNonSt: 5000,
    upCount: 800,
    downCount: 4100,
    upRatioPct: 16,
    medianReturnPct: -1.8,
    limitUpCount: 42,
    limitDownCount: 30, // 0.60% < 1.5%
    totalTurnoverBillion: 11200,
    resonantIndustryCount: 4,
  });
  assert.equal(level15.circuitBreakerLevel, 1.5);
  assert.equal(level15.positionCapPct, 20);
  assert.ok(level15.positionAdvice.includes("主线抱团试错"));
  assert.ok(level15.positionAdvice.includes("20%"));

  // 5c) 动态跌停占比 >= 1.5%（80/5000=1.60%）且中位数 <= -3.0% -> Level 2 系统性风险降级
  const level2Crash = evaluateMarketCircuitBreaker({
    totalCatalog: 5225,
    totalActiveNonSt: 5000,
    upCount: 450,
    downCount: 4500,
    upRatioPct: 9,
    medianReturnPct: -3.4,
    limitUpCount: 12,
    limitDownCount: 80,
    totalTurnoverBillion: 9800,
    resonantIndustryCount: 3,
  });
  assert.equal(level2Crash.circuitBreakerLevel, 2);
  assert.equal(level2Crash.limitDownRatioPct, 1.6);
  assert.equal(level2Crash.positionCapPct, 0);

  // 5d) 上涨占比 < 20% 且达标行业 < 3 -> Level 2 普跌无主线
  const level2NoMainline = evaluateMarketCircuitBreaker({
    totalCatalog: 5225,
    totalActiveNonSt: 5000,
    upCount: 750,
    downCount: 4200,
    upRatioPct: 15,
    medianReturnPct: -2.1,
    limitUpCount: 15,
    limitDownCount: 25,
    totalTurnoverBillion: 8800,
    resonantIndustryCount: 2,
  });
  assert.equal(level2NoMainline.circuitBreakerLevel, 2);
  assert.equal(level2NoMainline.positionCapPct, 0);
});

test("6. 熔断与选股解耦：Level 1.5/2 不再清空合规列表，仅挂接卡片风控降级徽章（P0-1公告排雷仍严格拦截）", () => {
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
    plan2Score: 92,
    plan3Score: 96,
    sigPlan2Standard: true,
    sigPlan3Standard: true,
    sigPlan2Loose: true,
    sigPlan3Loose: true,
    industryNewHigh10dCount: 5,
    retT0cToT1c: null,
    retT1oToT2c: null,
    t1IsOneWordLimitUp: false,
  };

  const vetoedRow: EnrichedSignalRow = {
    ...cleanRow,
    tsCode: "300999.SZ",
    symbol: "300999",
    name: "踩雷标的",
  };

  const riskMap = new Map<string, StockRiskAuditResult>([
    [
      "300888.SZ",
      {
        code: "300888.SZ",
        status: "verified_clean",
        riskCheckedAt: "2026-12-25T13:00:00.000Z",
        riskEvents: [],
      },
    ],
    [
      "300999.SZ",
      {
        code: "300999.SZ",
        status: "risk_vetoed",
        riskCheckedAt: "2026-12-25T13:00:00.000Z",
        riskEvents: [
          {
            title: "关于收到证监局警示函的公告",
            category: "regulatory_enforcement",
            categoryLabel: "监管立案/警示",
            matchedKeyword: "警示函",
            announcementDate: "2026-12-24",
            pdfUrl: "https://static.cninfo.com.cn/test.pdf",
          },
        ],
      },
    ],
  ]);

  const l2Market = evaluateMarketCircuitBreaker({
    totalCatalog: 5225,
    totalActiveNonSt: 5000,
    upCount: 450,
    downCount: 4500,
    upRatioPct: 9,
    medianReturnPct: -3.5,
    limitUpCount: 10,
    limitDownCount: 85,
    totalTurnoverBillion: 9200,
    resonantIndustryCount: 1,
  });
  const res = classifyNewHighLiveSignals({
    t0SignalRows: [cleanRow, vetoedRow],
    strictness: "standard",
    riskMap,
    riskCheckedAt: "2026-12-25T13:00:00.000Z",
    indSummaryMap: new Map([["通信设备", { samplePeerCount: 12 }]]),
    marketCircuit: l2Market,
  });

  // 合规标的保留在正式优选池，不清空，并挂接 L2 降级徽章
  assert.equal(res.formalPlan2Signals.length, 1);
  assert.equal(res.formalPlan3Signals.length, 1);
  assert.equal(res.formalPlan2Signals[0].circuitRiskBadge.level, 2);
  assert.equal(res.formalPlan2Signals[0].circuitRiskBadge.degraded, true);
  assert.equal(res.formalPlan2Signals[0].circuitRiskBadge.positionCapPct, 0);
  // 公告踩雷标的仍严格被 P0-1 拦截至 riskVetoedSignals
  assert.equal(res.riskVetoedSignals.length, 1);
  assert.equal(res.riskVetoedSignals[0].code, "300999.SZ");
});

test("7. 三档宽松度与加权评分制：ATR/实体/换手转为加权项后标准模式 (>=70) 有效释放样本量", () => {
  // 7a) 方案二：前 10 日温和波动、突破前 ATR3/ATR10 ≈ 0.85（>0.75，严格模式拦截但标准模式加权分>=70应放行！）
  const bars = makePlan2BaseBars().map((b, i) =>
    i === 10 || i === 11
      ? { ...b, high: b.open + 1.15, low: b.open - 0.55 }
      : b
  );
  const indRetMap = new Map<string, number>([[bars[12].tradeDate, 0.01]]);
  const rows = generateSignalsForStockBars(bars, DEFAULT_META, indRetMap);
  const r12 = rows[12];
  assert.ok(
    r12.atrCompressionRatio !== null && r12.atrCompressionRatio >= 0.75,
    `Expected ATR ratio >= 0.75, got ${r12.atrCompressionRatio}`
  );
  assert.equal(r12.sigPlan2, false, "严格模式仍拦截 ATR3/ATR10 >= 0.75");
  assert.ok((r12.plan2Score ?? 0) >= 70, `标准模式加权分应 >=70，实际 ${r12.plan2Score}`);
  assert.equal(r12.sigPlan2Standard, true, "标准模式（加权评分>=70）应允许该优质新高入池");

  // 7b) 方案三：实体占比 0.45 (<0.55) 且换手率 4.5% (<6%)，严格模式拦截，标准模式加权分>=70应放行
  const dates = makeDates(16);
  const specs: Array<[number, number, number, number, number, number]> = [
    [18.0, 18.4, 17.7, 18.0, 3.5, 5.0],
    [18.0, 18.3, 17.8, 18.1, 3.6, 5.2],
    [18.1, 18.4, 17.9, 18.2, 3.4, 5.0],
    [18.2, 18.5, 18.0, 18.3, 3.5, 5.1],
    [18.3, 18.6, 18.1, 18.4, 3.6, 5.2],
    [18.4, 18.6, 18.2, 18.5, 3.5, 5.1],
    [18.5, 18.7, 18.3, 18.5, 3.6, 5.2],
    [18.5, 18.8, 18.3, 18.6, 3.5, 5.0],
    [18.6, 18.8, 18.4, 18.6, 3.6, 5.1],
    [18.6, 18.9, 18.4, 18.7, 3.5, 5.0],
    [18.8, 20.4, 18.75, 20.2, 8.0, 14.5],
    [20.1, 20.3, 19.6, 19.9, 5.6, 10.0],
    [19.8, 20.0, 19.4, 19.7, 4.2, 7.5],
    // idx=13: bodyRatio = (20.6 - 20.15) / (20.9 - 19.9) = 0.45 (<0.55), turnover = 4.5% (<6%)
    [20.15, 20.9, 19.9, 20.6, 6.8, 4.5],
    [20.8, 21.5, 20.6, 21.3, 7.5, 8.5],
    [21.4, 22.1, 21.1, 21.9, 7.2, 8.0],
  ];
  const p3Bars: DailyOhlcvBar[] = specs.map(([open, high, low, close, amtYi, tr], idx) => ({
    tradeDate: dates[idx],
    open,
    high,
    low,
    close,
    preClose: idx > 0 ? specs[idx - 1][3] : open,
    amount: amtYi * 1e8,
    turnoverRate: tr,
    circMv: 90 * 1e8,
    hasNegativeEvent: false,
  }));
  const p3Rows = generateSignalsForStockBars(p3Bars, DEFAULT_META);
  assert.equal(p3Rows[13].sigPlan3, false, "严格模式拦截实体<55%及换手<6%");
  assert.ok((p3Rows[13].plan3Score ?? 0) >= 70, `方案三加权分应>=70，实际 ${p3Rows[13].plan3Score}`);
  assert.equal(p3Rows[13].sigPlan3Standard, true, "标准模式应放行该二阶新高标的");

  // 7c) 样本置信度分层标签核验
  assert.equal(classifySampleConfidence(65).level, "high");
  assert.equal(classifySampleConfidence(35).level, "medium");
  assert.equal(classifySampleConfidence(20).level, "low");
  assert.equal(classifySampleConfidence(5).level, "insufficient");
});

test("8. 优选标的卡片 8 大字段（交易锚点与投研逻辑）完整生成且无 NaN", () => {
  const sampleRow: EnrichedSignalRow = {
    tsCode: "300888.SZ",
    symbol: "300888",
    name: "测试主升",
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
    ma10: 21.4,
    bodyRatio: 0.8,
    wakeUpDay: false,
    wakeInWindow: true,
    healthyPullback: true,
    isNewHigh3d: true,
    isNewHigh7d: true,
    isNewHigh10d: true,
    sigPlan2: true,
    sigPlan3: false,
    plan2Score: 90,
    plan3Score: 60,
    sigPlan2Standard: true,
    sigPlan3Standard: false,
    industryNewHigh10dCount: 4,
    retT0cToT1c: null,
    retT1oToT2c: null,
    t1IsOneWordLimitUp: false,
  };

  const tp = buildNewHighCardTradePlan(sampleRow, "plan2");
  assert.ok(tp.buyZoneLow <= sampleRow.close && sampleRow.close <= tp.buyZoneHigh);
  assert.ok(tp.chaseAbortPrice > tp.buyZoneHigh);
  assert.equal(tp.hardStopLossPrice, Math.round(sampleRow.close * 0.94 * 100) / 100);
  assert.ok(tp.stopLossPrice >= tp.hardStopLossPrice && tp.stopLossPrice < sampleRow.close);
  assert.ok(tp.takeProfitPartialPrice > sampleRow.close);
  assert.ok(tp.takeProfitTargetPrice > tp.takeProfitPartialPrice);
  assert.ok(Number.isFinite(tp.payoffRatio) && tp.payoffRatio > 1);
  assert.ok(tp.holdingHorizon.length > 0);

  // 极端损坏价格输入不产生 NaN
  const weirdPlan = buildNewHighCardTradePlan(
    { ...sampleRow, close: 0, atr3: Number.NaN, ma10: Number.NaN },
    "plan3"
  );
  assert.ok(Number.isFinite(weirdPlan.payoffRatio));
  assert.ok(Number.isFinite(weirdPlan.stopLossPrice));

  // 通过 classifyNewHighLiveSignals 检查完整 8 字段投研逻辑与预留可编辑标记
  const live = classifyNewHighLiveSignals({
    t0SignalRows: [sampleRow],
    strictness: "standard",
    riskMap: new Map([
      [
        "300888.SZ",
        {
          code: "300888.SZ",
          status: "verified_clean",
          riskCheckedAt: "2026-12-25T13:00:00.000Z",
          riskEvents: [],
        },
      ],
    ]),
    riskCheckedAt: "2026-12-25T13:00:00.000Z",
    indSummaryMap: new Map([["通信设备", { samplePeerCount: 10 }]]),
    marketCircuit: evaluateMarketCircuitBreaker({
      totalCatalog: 5225,
      totalActiveNonSt: 5000,
      upCount: 3000,
      downCount: 1900,
      upRatioPct: 60,
      medianReturnPct: 0.6,
      limitUpCount: 65,
      limitDownCount: 3,
      totalTurnoverBillion: 14000,
      resonantIndustryCount: 5,
    }),
  });
  const card = live.formalPlan2Signals[0];
  assert.ok(card);
  assert.equal(card.researchThesis.source, "rule_template");
  assert.equal(card.researchThesis.editable, true);
  assert.ok(card.researchThesis.recommendReason.includes("综合评分"));
  assert.ok(card.researchThesis.hypeLogic.includes("通信设备"));
  assert.ok(card.researchThesis.expectationGap.length > 10);
  assert.ok(card.researchThesis.riskFactors.includes("P0-1"));
});

test("9. 新高快照持久化守卫：残缺快照绝不覆盖云端完整快照，完整快照正常落库", async () => {
  const makeMinimalReport = (activeNonSt: number): NewHighAuditReport => {
    const circuit = evaluateMarketCircuitBreaker({
      totalCatalog: 5225,
      totalActiveNonSt: activeNonSt,
      upCount: Math.round(activeNonSt * 0.5),
      downCount: Math.round(activeNonSt * 0.5),
      upRatioPct: 50,
      medianReturnPct: 0.1,
      limitUpCount: 40,
      limitDownCount: 5,
      totalTurnoverBillion: 11000,
      resonantIndustryCount: 3,
    });
    return {
      generatedAt: "2026-12-26T12:55:00.000Z",
      asOfDate: "2026-12-25",
      scanDurationMs: 5200,
      activeStrictness: "standard",
      rollingHistoryMeta: {
        source: "live_panel_fallback",
        tableName: "new_high_daily_panel_snapshots",
        configured: true,
        available: false,
        targetLookbackDays: 250,
        actualTradingDays: 105,
        actualStockCoverage: 280,
        note: "test",
      },
      universeStats: {
        totalCatalog: 5225,
        industryMapCoverage: 5225,
        distinctIndustries: 128,
        liquidBaseEligibleT0: 600,
        klinePanelStocks: 280,
        klineTradingDays: 105,
        totalPanelObservations: 28000,
      },
      marketCircuit: circuit,
      riskGuardSummary: {
        riskCheckedAt: "2026-12-26T12:55:00.000Z",
        auditedCandidates: 12,
        verifiedCleanCount: 11,
        riskVetoedCount: 1,
        sourceUnavailableCount: 0,
        overallStatus: "verified",
      },
      backtestAudit: {
        lookbackTradingDays: 105,
        sampleStartDate: "2026-07-01",
        sampleEndDate: "2026-12-25",
        frictionCostBps: 25,
        tStatHurdle: 2.85,
        minSamplesRequired: 30,
        plan2: {} as NewHighAuditReport["backtestAudit"]["plan2"],
        plan3: {} as NewHighAuditReport["backtestAudit"]["plan3"],
        plan2Funnel: [],
        plan3Funnel: [],
        plan2Shift1AtrMatchCount: 0,
        plan2Shift1AtrWithResonanceCount: 0,
      },
      byStrictness: {} as NewHighAuditReport["byStrictness"],
      industryResonanceTop: [],
      formalPlan2Signals: [],
      formalPlan3Signals: [],
      resonanceLeaderSignals: [],
      nearMissSingleStockSignals: [],
      riskVetoedSignals: [],
      dataSources: [],
      dataGaps: [],
    };
  };

  let upsertCalls = 0;
  let lastRow: Record<string, unknown> | null = null;
  const mockUpsert = async (
    _table: string,
    row: Record<string, unknown>,
    _onConflict: string
  ): Promise<boolean> => {
    upsertCalls += 1;
    lastRow = row;
    return true;
  };

  // 残缺快照（2262/5225 < 85%/4500）绝不写入云端覆盖完整快照
  const incRes = await saveNewHighAuditSnapshot(makeMinimalReport(2262), {
    supabaseUpsertImpl: mockUpsert,
    writeLocal: false,
  });
  assert.equal(incRes.saved, false);
  assert.equal(incRes.skippedIncomplete, true);
  assert.equal(incRes.scanOutcome, "incomplete");
  assert.equal(incRes.integrity.isComplete, false);
  assert.equal(upsertCalls, 0);

  // 完整快照（5028/5225 >= 4500）正常落库至 new_high_audit_snapshots
  const okRes = await saveNewHighAuditSnapshot(makeMinimalReport(5028), {
    supabaseUpsertImpl: mockUpsert,
    writeLocal: false,
  });
  assert.equal(okRes.saved, true);
  assert.equal(okRes.skippedIncomplete, false);
  assert.equal(okRes.scanOutcome, "success");
  assert.equal(okRes.storageBackend, "supabase");
  assert.equal(upsertCalls, 1);
  assert.equal((lastRow as Record<string, unknown> | null)?.scan_date, "2026-12-25");
  assert.equal((lastRow as Record<string, unknown> | null)?.scan_status, "complete");
  assert.equal((lastRow as Record<string, unknown> | null)?.total_active_non_st, 5028);
});
