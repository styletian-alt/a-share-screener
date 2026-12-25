import test from "node:test";
import assert from "node:assert/strict";
import {
  auditBacktestMetrics,
  buildCrossSectionalSignalPanel,
  computeAtrSeries,
  generateSignalsForStockBars,
  studentTTwoSidedPValue,
  type DailyOhlcvBar,
  type EnrichedSignalRow,
  type StockSignalMeta,
} from "@/lib/research/new-high-engine";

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
