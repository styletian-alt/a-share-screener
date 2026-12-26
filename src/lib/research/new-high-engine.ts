import { readFile } from "node:fs/promises";
import path from "node:path";
import type { BoardType } from "@/lib/data/types";
import { BOARD_FULL_LABELS } from "@/lib/data/screener";
import {
  auditStocksCninfoRisk,
  type RiskAnnouncementHit,
  type RiskAuditStatus,
  type StockRiskAuditResult,
} from "./risk-guard";

/**
 * A股 3/7/10日新高异构选股与 T+1 净期望审计独立引擎
 *
 * 严格实现两套异构信号策略与独立核验审计口径：
 * - 方案二（Plan 2）：隔夜强势 × 波动压缩 × 特质新高
 * - 方案三（Plan 3）：二阶新高（首破唤醒 → 1~3日缩量洗盘 → 3日新高反包穿透10日新高）
 * - 截面硬约束：同官方细分行业当日创 10 日新高家数 >= 3（板块共振）
 * - 严格 P0-1 Fail-Closed 排雷：实时 T0 候选强制过 30 日巨潮/东财双源法定公告核验，源不可用一律拦截
 * - 透明量化审计：同步输出模板默认口径（T0收盘买→T+1收盘卖 & -6%日线近似止损）与严格可执行口径
 *   （T+1开盘买→T+2收盘卖、剔除T+1一字涨停不可买、不截断跳空缺口），并用精确双侧 Student-t 检验 t > 2.85 多重检验门槛。
 */

export const DEFAULT_FRICTION_COST = 0.0025; // 0.05%印花税 + 0.04%双边佣金 + 0.16%双边冲击滑点
export const MULTIPLE_TESTING_T_HURDLE = 2.85;
export const MIN_AUDIT_SAMPLE_SIZE = 30;
export const INDUSTRY_RESONANCE_MIN_COUNT = 3;

export interface DailyOhlcvBar {
  tradeDate: string; // YYYY-MM-DD
  open: number;
  high: number;
  low: number;
  close: number;
  preClose: number;
  amount: number; // 元
  turnoverRate: number; // 百分比（如 8.5 代表 8.5%）
  circMv: number; // 流通市值（元）
  hasNegativeEvent?: boolean;
}

export interface StockSignalMeta {
  tsCode: string;
  symbol: string;
  name: string;
  board: BoardType;
  industry: string;
  isSt: boolean;
  listDate: string | null; // YYYY-MM-DD
  /** 可选直接覆盖每根 K 线的上市天数（用于确定性单元测试） */
  listDaysOverride?: number;
}

export interface EnrichedSignalRow {
  tsCode: string;
  symbol: string;
  name: string;
  board: BoardType;
  industry: string;
  tradeDate: string;
  open: number;
  high: number;
  low: number;
  close: number;
  preClose: number;
  amount: number;
  turnoverRate: number;
  circMv: number;
  isSt: boolean;
  listDays: number;
  hasNegativeEvent: boolean;
  pctChg: number;
  isOneWordLimit: boolean;
  baseValid: boolean;
  high3Prev: number | null;
  high7Prev: number | null;
  high10Prev: number | null;
  close10Prev: number | null;
  atr3: number | null;
  atr10: number | null;
  atrCompressionRatio: number | null; // atr3 / atr10
  volMa5Prev: number | null;
  volumeRatio5d: number | null; // amount / vol_ma5_prev
  overnightRet: number | null;
  intradayRet: number | null;
  overnight3dSum: number | null;
  stockRet10d: number | null;
  industryRet10d: number | null;
  excessRet10d: number | null;
  ma10: number | null;
  bodyRatio: number | null;
  wakeUpDay: boolean;
  wakeInWindow: boolean;
  healthyPullback: boolean;
  isNewHigh3d: boolean;
  isNewHigh7d: boolean;
  isNewHigh10d: boolean;
  sigPlan2: boolean;
  sigPlan3: boolean;
  /** 截面当日同行业创 10 日新高家数 */
  industryNewHigh10dCount: number;
  /** T日收盘买 → T+1收盘卖 */
  retT0cToT1c: number | null;
  /** T+1开盘买 → T+2收盘卖 */
  retT1oToT2c: number | null;
  /** T+1 是否一字涨停无法买入 */
  t1IsOneWordLimitUp: boolean;
}

export type BacktestReturnHorizon = "ret_t0c_to_t1c" | "ret_t1o_to_t2c";

export interface BacktestAuditMetrics {
  status: "OK" | "INSUFFICIENT_SAMPLES";
  sigCol: "sig_plan2" | "sig_plan3";
  retCol: BacktestReturnHorizon;
  clipStopLoss: number | null;
  excludeUntradableT1: boolean;
  frictionCost: number;
  minIndustryNewHighCount: number;
  nTrades: number;
  excludedUntradableCount: number;
  winRate: number | null;
  avgGain: number | null;
  avgLoss: number | null;
  profitLossRatio: number | null;
  netEvPerTrade: number | null;
  tStat: number | null;
  pVal: number | null;
  maxDrawdownSingle: number | null;
  passMultipleTestingHurdle285: boolean;
}

export interface PlanAuditBundle {
  /** 模板原版口径：T0收盘买→T+1收盘卖，-6%日线止损截断 */
  templateT0cClipped: BacktestAuditMetrics;
  /** 模板不截断口径：T0收盘买→T+1收盘卖，暴露真实跳空尾部 */
  templateT0cUnclipped: BacktestAuditMetrics;
  /** 严格次日竞价可执行口径（带-6%近似止损，剔除T+1一字涨停不可买） */
  strictT1oClipped: BacktestAuditMetrics;
  /** 严格次日竞价最严口径（不截断跳空，剔除T+1一字涨停不可买） */
  strictT1oUnclipped: BacktestAuditMetrics;
}

export interface LiveNewHighSignalCard {
  code: string;
  symbol: string;
  name: string;
  board: BoardType;
  boardLabel: string;
  industry: string;
  tradeDate: string;
  plan: "plan2" | "plan3" | "both";
  planLabel: string;
  poolStatus: "formal" | "near_miss_no_resonance" | "risk_vetoed";
  close: number;
  open: number;
  preClose: number;
  pctChgPct: number;
  intradayRetPct: number;
  overnight3dSumPct: number;
  atrCompressionRatio: number | null;
  stockRet10dPct: number | null;
  industryRet10dPct: number | null;
  excessRet10dPct: number | null;
  volumeRatio5d: number | null;
  turnoverRatePct: number;
  amountBillion: number;
  circMvBillion: number;
  listDays: number;
  bodyRatio: number | null;
  isNewHigh3d: boolean;
  isNewHigh7d: boolean;
  isNewHigh10d: boolean;
  industryNewHigh10dCount: number;
  industryPeerSampleCount: number;
  riskStatus: RiskAuditStatus;
  riskCheckedAt: string;
  riskEvents: RiskAnnouncementHit[];
  failClosedReason?: string;
  triggerReasons: string[];
}

export interface IndustryResonanceSummary {
  industry: string;
  newHigh10dCount: number;
  samplePeerCount: number;
  newHighRatioPct: number;
  industryRet10dPct: number | null;
  plan2Count: number;
  plan3Count: number;
  passedResonanceGate: boolean;
  leaders: Array<{
    code: string;
    name: string;
    pctChgPct: number;
    amountBillion: number;
  }>;
}

export interface MarketCircuitSnapshot {
  totalCatalog: number;
  totalActiveNonSt: number;
  upCount: number;
  downCount: number;
  upRatioPct: number;
  medianReturnPct: number;
  limitUpCount: number;
  limitDownCount: number;
  totalTurnoverBillion: number;
  circuitBreakerLevel: 0 | 1 | 2;
  breakerReason: string;
}

export interface FunnelStep {
  step: string;
  count: number;
  note?: string;
}

export interface NewHighAuditReport {
  generatedAt: string;
  asOfDate: string;
  scanDurationMs: number;
  universeStats: {
    totalCatalog: number;
    industryMapCoverage: number;
    distinctIndustries: number;
    liquidBaseEligibleT0: number;
    klinePanelStocks: number;
    klineTradingDays: number;
    totalPanelObservations: number;
  };
  marketCircuit: MarketCircuitSnapshot;
  riskGuardSummary: {
    riskCheckedAt: string;
    auditedCandidates: number;
    verifiedCleanCount: number;
    riskVetoedCount: number;
    sourceUnavailableCount: number;
    overallStatus: "verified" | "partial_degraded" | "unavailable";
  };
  backtestAudit: {
    lookbackTradingDays: number;
    sampleStartDate: string | null;
    sampleEndDate: string | null;
    frictionCostBps: number;
    tStatHurdle: number;
    minSamplesRequired: number;
    plan2: PlanAuditBundle;
    plan3: PlanAuditBundle;
    /** 真实历史面板逐步条件漏斗（暴露过度约束或公式冲突，如 atr_3 未 shift(1)） */
    plan2Funnel: FunnelStep[];
    plan3Funnel: FunnelStep[];
    /** 诊断对比：将方案二 atr_3/atr_10 改为突破前 shift(1) 后的全样本命中数 */
    plan2Shift1AtrMatchCount: number;
    plan2Shift1AtrWithResonanceCount: number;
  };
  industryResonanceTop: IndustryResonanceSummary[];
  formalPlan2Signals: LiveNewHighSignalCard[];
  formalPlan3Signals: LiveNewHighSignalCard[];
  nearMissSingleStockSignals: LiveNewHighSignalCard[];
  riskVetoedSignals: LiveNewHighSignalCard[];
  dataSources: string[];
  dataGaps: string[];
}

// ============================================================================
// 1. 精确数值与统计纯函数（零外部依赖，匹配 scipy.stats.ttest_1samp）
// ============================================================================

function roundN(val: number, digits: number): number {
  const m = 10 ** digits;
  return Math.round(val * m) / m;
}

function round2(n: number): number {
  return roundN(n, 2);
}

function round4(n: number): number {
  return roundN(n, 4);
}

function round5(n: number): number {
  return roundN(n, 5);
}

function medianOf(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** Lanczos 近似 ln(Gamma(z))，15 位有效数字精度 */
function logGamma(z: number): number {
  const g = 7;
  const c = [
    0.99999999999980993,
    676.5203681218851,
    -1259.1392167224028,
    771.32342877765313,
    -176.61502916214059,
    12.507343278686905,
    -0.13857109526572012,
    9.9843695780195716e-6,
    1.5056327351493116e-7,
  ];
  if (z < 0.5) {
    return Math.log(Math.PI / Math.sin(Math.PI * z)) - logGamma(1 - z);
  }
  const zm1 = z - 1;
  let x = c[0];
  for (let i = 1; i < g + 2; i++) {
    x += c[i] / (zm1 + i);
  }
  const t = zm1 + g + 0.5;
  return 0.5 * Math.log(2 * Math.PI) + (zm1 + 0.5) * Math.log(t) - t + Math.log(x);
}

/** Lentz 连分式计算正则化不完全 Beta 函数 I_x(a, b) */
function betacf(x: number, a: number, b: number): number {
  const maxIter = 200;
  const eps = 3e-12;
  const fpMin = 1e-30;
  const qab = a + b;
  const qap = a + 1;
  const qam = a - 1;
  let c = 1;
  let d = 1 - (qab * x) / qap;
  if (Math.abs(d) < fpMin) d = fpMin;
  d = 1 / d;
  let h = d;

  for (let m = 1; m <= maxIter; m++) {
    const m2 = 2 * m;
    let aa = (m * (b - m) * x) / ((qam + m2) * (a + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < fpMin) d = fpMin;
    c = 1 + aa / c;
    if (Math.abs(c) < fpMin) c = fpMin;
    d = 1 / d;
    h *= d * c;

    aa = (-(a + m) * (qab + m) * x) / ((a + m2) * (qap + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < fpMin) d = fpMin;
    c = 1 + aa / c;
    if (Math.abs(c) < fpMin) c = fpMin;
    d = 1 / d;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) < eps) break;
  }
  return h;
}

export function regularizedIncompleteBeta(x: number, a: number, b: number): number {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const bt = Math.exp(
    logGamma(a + b) - logGamma(a) - logGamma(b) + a * Math.log(x) + b * Math.log(1 - x)
  );
  if (x < (a + 1) / (a + b + 2)) {
    return (bt * betacf(x, a, b)) / a;
  }
  return 1 - (bt * betacf(1 - x, b, a)) / b;
}

/**
 * 精确双侧单样本 Student-t 检验 p 值，匹配 scipy.stats.ttest_1samp(sample, 0.0)
 * 恒等式：P(|T_df| >= |t|) = I_{df / (df + t^2)}(df / 2, 1 / 2)
 */
export function studentTTwoSidedPValue(tStat: number, df: number): number {
  if (!Number.isFinite(tStat) || df <= 0) return 1;
  if (tStat === 0) return 1;
  const x = df / (df + tStat * tStat);
  return Math.max(0, Math.min(1, regularizedIncompleteBeta(x, df / 2, 0.5)));
}

/** 计算两个 YYYY-MM-DD 日期之间的自然日差（用于精确 list_days） */
export function diffCalendarDays(laterDate: string, earlierDate: string): number {
  const t1 = Date.parse(`${laterDate}T00:00:00Z`);
  const t0 = Date.parse(`${earlierDate}T00:00:00Z`);
  if (!Number.isFinite(t1) || !Number.isFinite(t0)) return 0;
  return Math.floor((t1 - t0) / 86400_000);
}

// ============================================================================
// 2. 核心量化信号引擎（纯函数，严格按模板公式实现，零前视偏差）
// ============================================================================

/**
 * 严格匹配模板 compute_atr(df, window)：
 * prev_close = close.shift(1)
 * tr = max(high - low, |high - prev_close|, |low - prev_close|)
 * return tr.rolling(window).mean()
 */
export function computeAtrSeries(bars: DailyOhlcvBar[], window: number): Array<number | null> {
  const n = bars.length;
  const tr = new Array<number>(n);
  for (let i = 0; i < n; i++) {
    const hl = bars[i].high - bars[i].low;
    if (i === 0) {
      tr[i] = hl;
    } else {
      const prevClose = bars[i - 1].close;
      tr[i] = Math.max(hl, Math.abs(bars[i].high - prevClose), Math.abs(bars[i].low - prevClose));
    }
  }

  const atr = new Array<number | null>(n).fill(null);
  if (window <= 0) return atr;
  let runningSum = 0;
  for (let i = 0; i < n; i++) {
    runningSum += tr[i];
    if (i >= window) {
      runningSum -= tr[i - window];
    }
    if (i >= window - 1) {
      atr[i] = runningSum / window;
    }
  }
  return atr;
}

/**
 * 第一阶段：按单只股票时间序列计算全部公共技术特征与 10 日收益率（无截面依赖部分）
 * 第二阶段（computePanelSignals）统一计算截面 industry_ret_10d 与 industryNewHigh10dCount，
 * 随后回填 Plan 2 / Plan 3 最终信号，保证杜绝任何前视偏差。
 */
export function generateSignalsForStockBars(
  rawBars: DailyOhlcvBar[],
  meta: StockSignalMeta,
  industryRet10dByDate?: Map<string, number>
): EnrichedSignalRow[] {
  const bars = [...rawBars].sort((a, b) => a.tradeDate.localeCompare(b.tradeDate));
  const n = bars.length;
  if (n === 0) return [];

  const atr3 = computeAtrSeries(bars, 3);
  const atr10 = computeAtrSeries(bars, 10);

  const overnightRets = new Array<number | null>(n).fill(null);
  const intradayRets = new Array<number | null>(n).fill(null);
  const ma10Series = new Array<number | null>(n).fill(null);
  const wakeUpDays = new Array<boolean>(n).fill(false);

  // 先计算基础逐日序列
  let closeSum10 = 0;
  for (let i = 0; i < n; i++) {
    const b = bars[i];
    const effPreClose = i > 0 ? bars[i - 1].close : b.preClose;
    if (b.open > 0 && effPreClose > 0) {
      overnightRets[i] = Math.log(b.open / effPreClose);
    }
    if (b.close > 0 && b.open > 0) {
      intradayRets[i] = Math.log(b.close / b.open);
    }

    closeSum10 += b.close;
    if (i >= 10) closeSum10 -= bars[i - 10].close;
    if (i >= 9) ma10Series[i] = closeSum10 / 10;
  }

  // 逐日构造完整特征
  const rows: EnrichedSignalRow[] = [];
  for (let i = 0; i < n; i++) {
    const b = bars[i];
    const effPreClose = i > 0 ? bars[i - 1].close : b.preClose;
    const pctChg = effPreClose > 0 ? b.close / effPreClose - 1.0 : 0;
    const isOneWordLimit = Math.abs(b.high - b.low) < 1e-6 && pctChg > 0.095;
    const listDays =
      typeof meta.listDaysOverride === "number"
        ? meta.listDaysOverride
        : meta.listDate
        ? Math.max(0, diffCalendarDays(b.tradeDate, meta.listDate))
        : 0;
    const hasNegativeEvent = Boolean(b.hasNegativeEvent);

    // 0. 基础一票否决过滤
    const baseValid =
      !meta.isSt &&
      listDays >= 60 &&
      !hasNegativeEvent &&
      b.amount >= 3e8 &&
      b.circMv > 0 &&
      b.circMv <= 3e10 &&
      !isOneWordLimit;

    // 公共历史窗口极值（严格 shift(1)）
    let high3Prev: number | null = null;
    if (i >= 3) {
      high3Prev = Math.max(bars[i - 3].high, bars[i - 2].high, bars[i - 1].high);
    }
    let high7Prev: number | null = null;
    if (i >= 7) {
      let mx = -Infinity;
      for (let k = i - 7; k < i; k++) mx = Math.max(mx, bars[k].high);
      high7Prev = mx;
    }
    let high10Prev: number | null = null;
    let close10Prev: number | null = null;
    if (i >= 10) {
      let mh = -Infinity;
      let mc = -Infinity;
      for (let k = i - 10; k < i; k++) {
        mh = Math.max(mh, bars[k].high);
        mc = Math.max(mc, bars[k].close);
      }
      high10Prev = mh;
      close10Prev = mc;
    }

    let volMa5Prev: number | null = null;
    let maxAmt5Prev: number | null = null;
    if (i >= 5) {
      let sumAmt = 0;
      let maxAmt = -Infinity;
      for (let k = i - 5; k < i; k++) {
        sumAmt += bars[k].amount;
        maxAmt = Math.max(maxAmt, bars[k].amount);
      }
      volMa5Prev = sumAmt / 5;
      maxAmt5Prev = maxAmt;
    }

    const volumeRatio5d =
      volMa5Prev !== null && volMa5Prev > 0 ? b.amount / volMa5Prev : null;

    // Batch 3B 修复：突破前波动压缩严格采用 shift(1)（atr3[i - 1] / atr10[i - 1]），
    // 仅使用突破日之前（≤ t-1）的历史波动率，彻底消除当日突破K线前视与放量突破自相矛盾。
    const atrCompressionRatio =
      i >= 1 &&
      atr3[i - 1] !== null &&
      atr10[i - 1] !== null &&
      Number.isFinite(atr3[i - 1]) &&
      Number.isFinite(atr10[i - 1]) &&
      (atr10[i - 1] as number) > 0
        ? (atr3[i - 1] as number) / (atr10[i - 1] as number)
        : null;

    let overnight3dSum: number | null = null;
    if (
      i >= 2 &&
      overnightRets[i - 2] !== null &&
      overnightRets[i - 1] !== null &&
      overnightRets[i] !== null
    ) {
      overnight3dSum =
        (overnightRets[i - 2] as number) +
        (overnightRets[i - 1] as number) +
        (overnightRets[i] as number);
    }

    const stockRet10d =
      i >= 10 && bars[i - 10].close > 0 ? b.close / bars[i - 10].close - 1.0 : null;
    const industryRet10d = industryRet10dByDate?.get(b.tradeDate) ?? null;
    const excessRet10d =
      stockRet10d !== null && industryRet10d !== null ? stockRet10d - industryRet10d : null;

    const isNewHigh3d = high3Prev !== null && b.close > high3Prev;
    const isNewHigh7d = high7Prev !== null && b.close > high7Prev;
    const isNewHigh10d = close10Prev !== null && b.close > close10Prev;

    // 方案三：股性唤醒日定义
    const wakeUpDay =
      close10Prev !== null &&
      volMa5Prev !== null &&
      b.close > close10Prev &&
      pctChg >= 0.07 &&
      b.amount >= 1.5 * volMa5Prev;
    wakeUpDays[i] = wakeUpDay;

    // 唤醒日发生在过去 t-4 到 t-2 日之间（精确对应 wake_up_day.shift(2).rolling(3).max() == 1）
    const wakeInWindow =
      i >= 4 && (wakeUpDays[i - 4] || wakeUpDays[i - 3] || wakeUpDays[i - 2]);

    // 洗盘期验证：昨日相对过去5日最大成交额缩量 <= 75%，且近2日(t-2,t-1)最低价未破昨日MA10 * 0.985
    const healthyPullback =
      i >= 2 &&
      maxAmt5Prev !== null &&
      ma10Series[i - 1] !== null &&
      bars[i - 1].amount <= 0.75 * maxAmt5Prev &&
      Math.min(bars[i - 2].low, bars[i - 1].low) >= (ma10Series[i - 1] as number) * 0.985;

    const bodyRatio = (b.close - b.open) / (b.high - b.low + 1e-8);

    // 方案二：隔夜强势 × 波动压缩 × 特质新高
    const sigPlan2 =
      baseValid &&
      close10Prev !== null &&
      high10Prev !== null &&
      atrCompressionRatio !== null &&
      overnight3dSum !== null &&
      intradayRets[i] !== null &&
      excessRet10d !== null &&
      volumeRatio5d !== null &&
      b.close > close10Prev &&
      b.close >= 0.98 * high10Prev &&
      atrCompressionRatio < 0.75 &&
      overnight3dSum > 0.005 &&
      (intradayRets[i] as number) > 0.01 &&
      (intradayRets[i] as number) < 0.085 &&
      excessRet10d > 0.02 &&
      b.close >= 15.0 &&
      volumeRatio5d >= 1.3 &&
      volumeRatio5d <= 3.2;

    // 方案三：二阶新高
    const sigPlan3 =
      baseValid &&
      wakeInWindow &&
      healthyPullback &&
      high3Prev !== null &&
      high10Prev !== null &&
      i >= 1 &&
      b.close > high3Prev &&
      b.close >= 0.99 * high10Prev &&
      pctChg >= 0.03 &&
      bodyRatio >= 0.55 &&
      b.amount > bars[i - 1].amount * 1.15 &&
      b.turnoverRate >= 6.0 &&
      b.turnoverRate <= 28.0;

    // 前瞻收益（仅用于历史回测审计，严禁进入任何信号特征）
    const retT0cToT1c =
      i + 1 < n && b.close > 0 ? bars[i + 1].close / b.close - 1.0 : null;
    const retT1oToT2c =
      i + 2 < n && bars[i + 1].open > 0
        ? bars[i + 2].close / bars[i + 1].open - 1.0
        : null;
    const t1IsOneWordLimitUp =
      i + 1 < n &&
      Math.abs(bars[i + 1].high - bars[i + 1].low) < 1e-6 &&
      b.close > 0 &&
      bars[i + 1].close / b.close - 1.0 > 0.095;

    rows.push({
      tsCode: meta.tsCode,
      symbol: meta.symbol,
      name: meta.name,
      board: meta.board,
      industry: meta.industry,
      tradeDate: b.tradeDate,
      open: b.open,
      high: b.high,
      low: b.low,
      close: b.close,
      preClose: effPreClose,
      amount: b.amount,
      turnoverRate: b.turnoverRate,
      circMv: b.circMv,
      isSt: meta.isSt,
      listDays,
      hasNegativeEvent,
      pctChg,
      isOneWordLimit,
      baseValid,
      high3Prev,
      high7Prev,
      high10Prev,
      close10Prev,
      atr3: atr3[i],
      atr10: atr10[i],
      atrCompressionRatio,
      volMa5Prev,
      volumeRatio5d,
      overnightRet: overnightRets[i],
      intradayRet: intradayRets[i],
      overnight3dSum,
      stockRet10d,
      industryRet10d,
      excessRet10d,
      ma10: ma10Series[i],
      bodyRatio,
      wakeUpDay,
      wakeInWindow,
      healthyPullback,
      isNewHigh3d,
      isNewHigh7d,
      isNewHigh10d,
      sigPlan2,
      sigPlan3,
      industryNewHigh10dCount: 0,
      retT0cToT1c,
      retT1oToT2c,
      t1IsOneWordLimitUp,
    });
  }

  return rows;
}

/**
 * 截面面板整合器：
 * 1. 先计算全市场面板每交易日、每个官方行业的等权 10 日收益率 `industry_ret_10d`
 *    和当日创 10 日新高家数 `industryNewHigh10dCount`；
 * 2. 回填每只股票的 `excessRet10d` 并重新精确求值 `sigPlan2`；
 * 3. 返回全量截面 EnrichedSignalRow[] 供实时展示与 T+1 审计。
 */
export function buildCrossSectionalSignalPanel(
  stocks: Array<{ meta: StockSignalMeta; bars: DailyOhlcvBar[] }>
): EnrichedSignalRow[] {
  // 第一遍：仅算出每只股票的 stockRet10d 和 isNewHigh10d，用于构建无前视偏差的截面行业基准
  const firstPassRows: EnrichedSignalRow[] = [];
  const indRetAgg = new Map<string, { sum: number; count: number }>();
  const indNewHighAgg = new Map<string, number>();

  for (const item of stocks) {
    const rows = generateSignalsForStockBars(item.bars, item.meta);
    for (const r of rows) {
      const key = `${r.tradeDate}::${r.industry}`;
      if (r.stockRet10d !== null && Number.isFinite(r.stockRet10d)) {
        const cur = indRetAgg.get(key) ?? { sum: 0, count: 0 };
        cur.sum += r.stockRet10d;
        cur.count += 1;
        indRetAgg.set(key, cur);
      }
      if (r.isNewHigh10d) {
        indNewHighAgg.set(key, (indNewHighAgg.get(key) ?? 0) + 1);
      }
      firstPassRows.push(r);
    }
  }

  // 第二遍：回填截面 industryRet10d、excessRet10d、industryNewHigh10dCount 并重算 sigPlan2
  for (const r of firstPassRows) {
    const key = `${r.tradeDate}::${r.industry}`;
    const agg = indRetAgg.get(key);
    const indRet = agg && agg.count > 0 ? agg.sum / agg.count : null;
    r.industryRet10d = indRet;
    r.excessRet10d =
      r.stockRet10d !== null && indRet !== null ? r.stockRet10d - indRet : null;
    r.industryNewHigh10dCount = indNewHighAgg.get(key) ?? 0;

    r.sigPlan2 =
      r.baseValid &&
      r.close10Prev !== null &&
      r.high10Prev !== null &&
      r.atrCompressionRatio !== null &&
      r.overnight3dSum !== null &&
      r.intradayRet !== null &&
      r.excessRet10d !== null &&
      r.volumeRatio5d !== null &&
      r.close > r.close10Prev &&
      r.close >= 0.98 * r.high10Prev &&
      r.atrCompressionRatio < 0.75 &&
      r.overnight3dSum > 0.005 &&
      r.intradayRet > 0.01 &&
      r.intradayRet < 0.085 &&
      r.excessRet10d > 0.02 &&
      r.close >= 15.0 &&
      r.volumeRatio5d >= 1.3 &&
      r.volumeRatio5d <= 3.2;
  }

  return firstPassRows;
}

/**
 * 独立核验审计函数（严格匹配模板 audit_backtest_metrics）：
 * - 截面硬约束：同行业当日创 10 日新高家数 >= minIndustryNewHighCount（默认 3）
 * - 样本量 < 30 强制返回 INSUFFICIENT_SAMPLES 且 passMultipleTestingHurdle285 = false
 * - 显式扣除真实摩擦成本 frictionCost（默认 0.0025 = 25 bps）
 * - 计算胜率、平均盈利、平均亏损、盈亏比、单笔净期望 EV、单样本 t 统计量、精确双侧 p 值与 t > 2.85 门槛
 */
export function auditBacktestMetrics(
  panelRows: EnrichedSignalRow[],
  sigCol: "sig_plan2" | "sig_plan3",
  options?: {
    retCol?: BacktestReturnHorizon;
    frictionCost?: number;
    clipStopLoss?: number | null;
    excludeUntradableT1?: boolean;
    minIndustryNewHighCount?: number;
    minSampleSize?: number;
  }
): BacktestAuditMetrics {
  const retCol: BacktestReturnHorizon = options?.retCol ?? "ret_t0c_to_t1c";
  const frictionCost = options?.frictionCost ?? DEFAULT_FRICTION_COST;
  const clipStopLoss =
    options?.clipStopLoss === undefined ? -0.06 : options.clipStopLoss;
  const excludeUntradableT1 =
    options?.excludeUntradableT1 ?? (retCol === "ret_t1o_to_t2c");
  const minIndustryNewHighCount =
    options?.minIndustryNewHighCount ?? INDUSTRY_RESONANCE_MIN_COUNT;
  const minSampleSize = options?.minSampleSize ?? MIN_AUDIT_SAMPLE_SIZE;

  const netReturns: number[] = [];
  let excludedUntradableCount = 0;

  for (const r of panelRows) {
    const matched = sigCol === "sig_plan2" ? r.sigPlan2 : r.sigPlan3;
    if (!matched) continue;
    if (r.industryNewHigh10dCount < minIndustryNewHighCount) continue;

    const raw = retCol === "ret_t0c_to_t1c" ? r.retT0cToT1c : r.retT1oToT2c;
    if (raw === null || !Number.isFinite(raw)) continue;

    if (excludeUntradableT1 && r.t1IsOneWordLimitUp) {
      excludedUntradableCount += 1;
      continue;
    }

    const clipped = clipStopLoss !== null ? Math.max(raw, clipStopLoss) : raw;
    netReturns.push(clipped - frictionCost);
  }

  const nTrades = netReturns.length;
  if (nTrades === 0) {
    return {
      status: "INSUFFICIENT_SAMPLES",
      sigCol,
      retCol,
      clipStopLoss,
      excludeUntradableT1,
      frictionCost,
      minIndustryNewHighCount,
      nTrades: 0,
      excludedUntradableCount,
      winRate: null,
      avgGain: null,
      avgLoss: null,
      profitLossRatio: null,
      netEvPerTrade: null,
      tStat: null,
      pVal: null,
      maxDrawdownSingle: null,
      passMultipleTestingHurdle285: false,
    };
  }

  const wins = netReturns.filter((x) => x > 0);
  const losses = netReturns.filter((x) => x <= 0);
  const winRate = wins.length / nTrades;
  const avgGain = wins.length > 0 ? wins.reduce((a, b) => a + b, 0) / wins.length : 0;
  const avgLoss =
    losses.length > 0 ? Math.abs(losses.reduce((a, b) => a + b, 0) / losses.length) : 0;
  const ev = netReturns.reduce((a, b) => a + b, 0) / nTrades;
  const maxDrawdownSingle = Math.min(...netReturns);

  let tStat = 0;
  let pVal = 1;
  if (nTrades >= 2) {
    let sumSq = 0;
    for (const x of netReturns) {
      const diff = x - ev;
      sumSq += diff * diff;
    }
    const sampleVar = sumSq / (nTrades - 1);
    const se = Math.sqrt(sampleVar / nTrades);
    if (se > 1e-12) {
      tStat = ev / se;
      pVal = studentTTwoSidedPValue(tStat, nTrades - 1);
    } else if (ev > 0) {
      tStat = 999;
      pVal = 0;
    } else if (ev < 0) {
      tStat = -999;
      pVal = 0;
    }
  }

  const status: "OK" | "INSUFFICIENT_SAMPLES" =
    nTrades >= minSampleSize ? "OK" : "INSUFFICIENT_SAMPLES";

  return {
    status,
    sigCol,
    retCol,
    clipStopLoss,
    excludeUntradableT1,
    frictionCost,
    minIndustryNewHighCount,
    nTrades,
    excludedUntradableCount,
    winRate: round4(winRate),
    avgGain: round4(avgGain),
    avgLoss: round4(avgLoss),
    profitLossRatio: avgLoss > 0 ? roundN(avgGain / avgLoss, 3) : null,
    netEvPerTrade: round5(ev),
    tStat: roundN(tStat, 3),
    pVal: roundN(pVal, 6),
    maxDrawdownSingle: round4(maxDrawdownSingle),
    passMultipleTestingHurdle285:
      status === "OK" && tStat > MULTIPLE_TESTING_T_HURDLE && ev > 0,
  };
}

export function buildPlanAuditBundle(
  panelRows: EnrichedSignalRow[],
  sigCol: "sig_plan2" | "sig_plan3",
  frictionCost = DEFAULT_FRICTION_COST
): PlanAuditBundle {
  return {
    templateT0cClipped: auditBacktestMetrics(panelRows, sigCol, {
      retCol: "ret_t0c_to_t1c",
      frictionCost,
      clipStopLoss: -0.06,
      excludeUntradableT1: false,
    }),
    templateT0cUnclipped: auditBacktestMetrics(panelRows, sigCol, {
      retCol: "ret_t0c_to_t1c",
      frictionCost,
      clipStopLoss: null,
      excludeUntradableT1: false,
    }),
    strictT1oClipped: auditBacktestMetrics(panelRows, sigCol, {
      retCol: "ret_t1o_to_t2c",
      frictionCost,
      clipStopLoss: -0.06,
      excludeUntradableT1: true,
    }),
    strictT1oUnclipped: auditBacktestMetrics(panelRows, sigCol, {
      retCol: "ret_t1o_to_t2c",
      frictionCost,
      clipStopLoss: null,
      excludeUntradableT1: true,
    }),
  };
}

// ============================================================================
// 3. 免费实时行情 + 官方行业映射 + 105日前复权日线 + P0-1 Fail-Closed 实盘扫描器
// ============================================================================

interface CompactCodeRecord {
  c: string;
  s: string;
  n: string;
  b: BoardType;
}

interface IndustryMapFile {
  updatedAt: string;
  totalCatalog: number;
  matchedCount: number;
  distinctIndustries: number;
  items: Record<string, { i: string; l: string | null }>;
}

interface QuickQuote {
  code: string;
  symbol: string;
  name: string;
  board: BoardType;
  latestPrice: number;
  prevClose: number;
  openPrice: number;
  highPrice: number;
  lowPrice: number;
  changePct: number;
  amountYuan: number;
  turnoverRatePct: number;
  circMvYuan: number;
  isSt: boolean;
  isSuspended: boolean;
}

const CODES_FILE = path.join(process.cwd(), "data", "research", "a-share-codes.json");
const INDUSTRY_MAP_FILE = path.join(
  process.cwd(),
  "data",
  "research",
  "a-share-industry-map.json"
);

let cachedCatalog: CompactCodeRecord[] | null = null;
let cachedIndustryMap: IndustryMapFile | null = null;

interface KlineCacheEntry {
  bars: DailyOhlcvBar[];
  expiresAtMs: number;
}
const klineMemoryCache = new Map<string, KlineCacheEntry>();
const KLINE_CACHE_TTL_MS = 30 * 60 * 1000;

interface ReportCacheEntry {
  report: NewHighAuditReport;
  expiresAtMs: number;
}
let latestReportCache: ReportCacheEntry | null = null;
const REPORT_CACHE_TTL_MS = 10 * 60 * 1000;

function parseNum(raw: string | undefined): number {
  if (!raw) return 0;
  const n = Number(raw.trim());
  return Number.isFinite(n) ? n : 0;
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

async function fetchAllMarketQuickQuotes(
  catalog: CompactCodeRecord[]
): Promise<Map<string, QuickQuote>> {
  const byCode = new Map<string, QuickQuote>();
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
  const concurrency = 8;
  let cursor = 0;

  async function fetchBatchText(batch: string[]): Promise<string | null> {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await fetch(`https://qt.gtimg.cn/q=${batch.join(",")}`, {
          headers: { "User-Agent": "Mozilla/5.0" },
          cache: "no-store",
          signal: AbortSignal.timeout(6000),
        });
        if (!res.ok) continue;
        return gbkDecoder.decode(await res.arrayBuffer());
      } catch {
        // 瞬时超时重试 1 次
      }
    }
    return null;
  }

  async function worker() {
    while (cursor < batches.length) {
      const batch = batches[cursor++];
      const text = await fetchBatchText(batch);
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
        if (f.length < 48) continue;

        const name = (f[1] || meta.n).trim();
        const latestPrice = parseNum(f[3]);
        const prevClose = parseNum(f[4]);
        const openPrice = parseNum(f[5]);
        const highPrice = parseNum(f[33]);
        const lowPrice = parseNum(f[34]);
        const changePct = parseNum(f[32]);
        const amtWan = parseNum(f[37]);
        const turnoverRatePct = parseNum(f[38]);
        const floatCapBillion = parseNum(f[44]);

        const isSt = /ST|退/i.test(name);
        const isSuspended = latestPrice <= 0 || amtWan <= 0;
        const amountYuan = amtWan * 10_000;
        const circMvYuan =
          floatCapBillion > 0
            ? floatCapBillion * 1e8
            : turnoverRatePct > 0
            ? amountYuan / (turnoverRatePct / 100)
            : 0;

        byCode.set(meta.c, {
          code: meta.c,
          symbol: meta.s,
          name,
          board: meta.b,
          latestPrice,
          prevClose,
          openPrice,
          highPrice,
          lowPrice,
          changePct,
          amountYuan,
          turnoverRatePct,
          circMvYuan,
          isSt,
          isSuspended,
        });
      }
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  return byCode;
}

function roundHalfUp2(value: number): number {
  return Math.floor(value * 100 + 0.5) / 100;
}

function computeMarketCircuitFromQuotes(
  quotes: Map<string, QuickQuote>,
  totalCatalog: number
): MarketCircuitSnapshot {
  const active: QuickQuote[] = [];
  let upCount = 0;
  let downCount = 0;
  let limitUpCount = 0;
  let limitDownCount = 0;
  let totalTurnoverYuan = 0;

  for (const q of quotes.values()) {
    if (q.isSuspended) continue;
    totalTurnoverYuan += q.amountYuan;
    if (q.isSt) continue;
    active.push(q);
    if (q.changePct > 0.001) upCount += 1;
    else if (q.changePct < -0.001) downCount += 1;

    const ratio =
      q.board === "CYB" || q.board === "KCB" ? 0.2 : q.board === "BSE" ? 0.3 : 0.1;
    if (q.prevClose > 0) {
      const luPrice = roundHalfUp2(q.prevClose * (1 + ratio));
      const ldPrice = roundHalfUp2(q.prevClose * (1 - ratio));
      if (q.latestPrice >= luPrice - 0.001) limitUpCount += 1;
      if (q.latestPrice <= ldPrice + 0.001) limitDownCount += 1;
    }
  }

  const totalActiveNonSt = active.length;
  const upRatioPct = totalActiveNonSt > 0 ? round2((upCount / totalActiveNonSt) * 100) : 0;
  const medianReturnPct = round2(medianOf(active.map((q) => q.changePct)));
  const totalTurnoverBillion = round2(totalTurnoverYuan / 1e8);

  const reasons: string[] = [];
  let level: 0 | 1 | 2 = 0;
  if (limitDownCount >= 15) {
    level = 2;
    reasons.push(`非ST跌停 ${limitDownCount} 家（≥15红线）`);
  }
  if (upRatioPct < 20) {
    level = 2;
    reasons.push(`全市场上涨占比仅 ${upRatioPct}%（<20%红线）`);
  }
  if (level < 2 && (limitDownCount >= 8 || upRatioPct < 30 || medianReturnPct <= -1.2)) {
    level = 1;
    reasons.push(
      `情绪偏弱（上涨占比 ${upRatioPct}% / 中位数 ${medianReturnPct}% / 跌停 ${limitDownCount} 家）`
    );
  }

  return {
    totalCatalog,
    totalActiveNonSt,
    upCount,
    downCount,
    upRatioPct,
    medianReturnPct,
    limitUpCount,
    limitDownCount,
    totalTurnoverBillion,
    circuitBreakerLevel: level,
    breakerReason:
      reasons.length > 0
        ? reasons.join("；")
        : `全市场 ${totalActiveNonSt} 只非ST标的情绪正常（上涨占比 ${upRatioPct}%，中位数 ${medianReturnPct}%）`,
  };
}

/**
 * 拉取单只股票近 N 个交易日前复权（qfq）日线，含精确换手率与成交额（元）
 * 并在历史每个交易日使用 point-in-time `amount / (turnover_rate / 100)` 还原当日真实流通市值（零前视偏差）
 */
async function fetchQfqDailyBars(
  quote: QuickQuote,
  days = 105,
  bypassCache = false
): Promise<DailyOhlcvBar[]> {
  const nowMs = Date.now();
  if (!bypassCache) {
    const cached = klineMemoryCache.get(quote.code);
    if (cached && cached.expiresAtMs > nowMs) {
      return cached.bars;
    }
  }

  const prefix = quote.code.endsWith(".SH") ? "sh" : "sz";
  const txCode = `${prefix}${quote.symbol}`;
  const url = `https://proxy.finance.qq.com/ifzqgtimg/appstock/app/newfqkline/get?param=${txCode},day,,,${days},qfq`;

  const res = await fetch(url, {
    headers: { "User-Agent": "Mozilla/5.0" },
    cache: "no-store",
    signal: AbortSignal.timeout(7000),
  });
  if (!res.ok) return [];

  const json = (await res.json()) as {
    code?: number;
    data?: Record<string, { qfqday?: unknown[][]; day?: unknown[][] }>;
  };
  const node = json?.data?.[txCode];
  const rawRows = node?.qfqday ?? node?.day ?? [];
  if (!Array.isArray(rawRows) || rawRows.length === 0) return [];

  const bars: DailyOhlcvBar[] = [];
  for (let i = 0; i < rawRows.length; i++) {
    const row = rawRows[i];
    if (!Array.isArray(row) || row.length < 6) continue;
    const tradeDate = String(row[0] ?? "").trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(tradeDate)) continue;

    const open = Number(row[1]);
    const close = Number(row[2]);
    const high = Number(row[3]);
    const low = Number(row[4]);
    const volHands = Number(row[5]);
    if (!Number.isFinite(open) || !Number.isFinite(close) || open <= 0 || close <= 0) {
      continue;
    }

    const turnoverRate = Number(row[7] ?? 0);
    const amountWan = Number(row[8] ?? 0);
    const amount =
      Number.isFinite(amountWan) && amountWan > 0
        ? amountWan * 10_000
        : Number.isFinite(volHands) && volHands > 0
        ? volHands * 100 * ((open + close) / 2)
        : 0;

    const prevClose = bars.length > 0 ? bars[bars.length - 1].close : open;
    let circMv = 0;
    if (Number.isFinite(turnoverRate) && turnoverRate > 0 && amount > 0) {
      circMv = amount / (turnoverRate / 100);
    } else if (quote.circMvYuan > 0 && quote.latestPrice > 0) {
      circMv = quote.circMvYuan * (close / quote.latestPrice);
    }

    bars.push({
      tradeDate,
      open,
      high: Number.isFinite(high) ? high : Math.max(open, close),
      low: Number.isFinite(low) ? low : Math.min(open, close),
      close,
      preClose: prevClose,
      amount,
      turnoverRate: Number.isFinite(turnoverRate) ? turnoverRate : 0,
      circMv,
      hasNegativeEvent: false,
    });
  }

  // 最新一根 K 线若与实时快照一致，采用实时快照官方流通市值校准
  if (bars.length > 0 && quote.circMvYuan > 0) {
    const last = bars[bars.length - 1];
    if (Math.abs(last.close - quote.latestPrice) / Math.max(quote.latestPrice, 0.01) < 0.02) {
      last.circMv = quote.circMvYuan;
      if (quote.turnoverRatePct > 0) last.turnoverRate = quote.turnoverRatePct;
      if (quote.amountYuan > 0) last.amount = quote.amountYuan;
    }
  }

  klineMemoryCache.set(quote.code, {
    bars,
    expiresAtMs: nowMs + KLINE_CACHE_TTL_MS,
  });
  return bars;
}

function buildSignalReasons(row: EnrichedSignalRow, plan: "plan2" | "plan3" | "both"): string[] {
  const reasons: string[] = [];
  if (plan === "plan2" || plan === "both") {
    reasons.push(
      `方案二命中：收盘价 ¥${row.close.toFixed(2)} 创10日新高且站稳10日高点锚定区，突破前 ATR3(t-1)/ATR10(t-1)=${row.atrCompressionRatio?.toFixed(2) ?? "--"} (<0.75严格shift(1)波动压缩)`
    );
    reasons.push(
      `隔夜与相对强弱：近3日隔夜对数收益 +${((row.overnight3dSum ?? 0) * 100).toFixed(2)}%，日内温和阳线 +${((row.intradayRet ?? 0) * 100).toFixed(2)}%，10日跑赢「${row.industry}」+${((row.excessRet10d ?? 0) * 100).toFixed(2)}%，量比 ${row.volumeRatio5d?.toFixed(2) ?? "--"}x`
    );
  }
  if (plan === "plan3" || plan === "both") {
    reasons.push(
      `方案三二阶新高命中：t-4~t-2 曾出现放量长阳股性唤醒，昨日缩量回踩守住MA10，今日3日新高反包穿透10日高点`
    );
    reasons.push(
      `二阶点火质量：当日涨幅 +${(row.pctChg * 100).toFixed(2)}%，实体占比 ${((row.bodyRatio ?? 0) * 100).toFixed(0)}% (≥55%)，换手率 ${row.turnoverRate.toFixed(2)}% (6%~28%)，二次放量转一致`
    );
  }
  if (row.industryNewHigh10dCount >= INDUSTRY_RESONANCE_MIN_COUNT) {
    reasons.push(
      `板块共振达标：「${row.industry}」当日创 10 日新高 ${row.industryNewHigh10dCount} 家（≥3家硬约束）`
    );
  } else {
    reasons.push(
      `未达板块共振硬约束：「${row.industry}」当日仅 ${row.industryNewHigh10dCount} 家创 10 日新高（<3家），仅列观察池`
    );
  }
  return reasons;
}

/**
 * 实时 T0 信号分层归类纯函数（Batch 3B：补齐 Level 2 全局空仓熔断硬拦截）：
 * - 任一未通过 P0-1 公告核验（risk_vetoed / source_unavailable）的标的强制进 riskVetoedSignals；
 * - 当全市场触发 Level 2 熔断（circuitBreakerLevel === 2）时，强制清空 formalPlan2Signals 与 formalPlan3Signals，
 *   所有合规候选一律降级至观察区（nearMissSingleStockSignals），严禁放行至正式池！
 */
export function classifyNewHighLiveSignals(params: {
  t0SignalRows: EnrichedSignalRow[];
  riskMap: Map<string, StockRiskAuditResult>;
  riskCheckedAt: string;
  indSummaryMap: Map<string, { samplePeerCount: number }>;
  marketCircuit: MarketCircuitSnapshot;
}): {
  formalPlan2Signals: LiveNewHighSignalCard[];
  formalPlan3Signals: LiveNewHighSignalCard[];
  nearMissSingleStockSignals: LiveNewHighSignalCard[];
  riskVetoedSignals: LiveNewHighSignalCard[];
} {
  const formalPlan2Signals: LiveNewHighSignalCard[] = [];
  const formalPlan3Signals: LiveNewHighSignalCard[] = [];
  const nearMissSingleStockSignals: LiveNewHighSignalCard[] = [];
  const riskVetoedSignals: LiveNewHighSignalCard[] = [];
  const level2Blocked = params.marketCircuit.circuitBreakerLevel === 2;

  for (const r of params.t0SignalRows) {
    const plan: "plan2" | "plan3" | "both" =
      r.sigPlan2 && r.sigPlan3 ? "both" : r.sigPlan2 ? "plan2" : "plan3";
    const planLabel =
      plan === "both"
        ? "方案二 + 方案三双共振"
        : plan === "plan2"
        ? "方案二 · 隔夜强势×波动压缩×特质新高"
        : "方案三 · 二阶新高（唤醒→缩量洗盘→反包穿透）";

    const risk = params.riskMap.get(r.tsCode);
    // 严格 Fail-Closed：无结果或 source_unavailable 一律拦截，禁止静默放行
    const riskStatus: RiskAuditStatus = risk?.status ?? "source_unavailable";
    const failClosedReason =
      riskStatus === "source_unavailable"
        ? risk?.failClosedReason || "公告风控源不可用，未通过合规核验（Fail-Closed 拦截）"
        : riskStatus === "risk_vetoed"
        ? `近30日法定公告命中排雷红线：${(risk?.riskEvents ?? [])
            .map((e) => `${e.categoryLabel}「${e.matchedKeyword}」`)
            .join(" / ")}`
        : undefined;

    const passedResonance = r.industryNewHigh10dCount >= INDUSTRY_RESONANCE_MIN_COUNT;
    const poolStatus: LiveNewHighSignalCard["poolStatus"] =
      riskStatus !== "verified_clean"
        ? "risk_vetoed"
        : level2Blocked
        ? "near_miss_no_resonance"
        : passedResonance
        ? "formal"
        : "near_miss_no_resonance";

    const triggerReasons = buildSignalReasons(r, plan);
    if (level2Blocked && riskStatus === "verified_clean") {
      triggerReasons.unshift(
        `【Level 2 熔断硬拦截】全市场触发 2 级空仓熔断（${params.marketCircuit.breakerReason}），强制清空正式池、仅列研究观察`
      );
    }

    const indSummary = params.indSummaryMap.get(r.industry);
    const card: LiveNewHighSignalCard = {
      code: r.tsCode,
      symbol: r.symbol,
      name: r.name,
      board: r.board,
      boardLabel: BOARD_FULL_LABELS[r.board] ?? r.board,
      industry: r.industry,
      tradeDate: r.tradeDate,
      plan,
      planLabel,
      poolStatus,
      close: round2(r.close),
      open: round2(r.open),
      preClose: round2(r.preClose),
      pctChgPct: round2(r.pctChg * 100),
      intradayRetPct: round2((r.intradayRet ?? 0) * 100),
      overnight3dSumPct: round2((r.overnight3dSum ?? 0) * 100),
      atrCompressionRatio:
        r.atrCompressionRatio !== null && Number.isFinite(r.atrCompressionRatio)
          ? roundN(r.atrCompressionRatio, 3)
          : null,
      stockRet10dPct:
        r.stockRet10d !== null && Number.isFinite(r.stockRet10d)
          ? round2(r.stockRet10d * 100)
          : null,
      industryRet10dPct:
        r.industryRet10d !== null && Number.isFinite(r.industryRet10d)
          ? round2(r.industryRet10d * 100)
          : null,
      excessRet10dPct:
        r.excessRet10d !== null && Number.isFinite(r.excessRet10d)
          ? round2(r.excessRet10d * 100)
          : null,
      volumeRatio5d:
        r.volumeRatio5d !== null && Number.isFinite(r.volumeRatio5d)
          ? round2(r.volumeRatio5d)
          : null,
      turnoverRatePct: round2(r.turnoverRate),
      amountBillion: round2(r.amount / 1e8),
      circMvBillion: round2(r.circMv / 1e8),
      listDays: r.listDays,
      bodyRatio:
        r.bodyRatio !== null && Number.isFinite(r.bodyRatio) ? round2(r.bodyRatio) : null,
      isNewHigh3d: r.isNewHigh3d,
      isNewHigh7d: r.isNewHigh7d,
      isNewHigh10d: r.isNewHigh10d,
      industryNewHigh10dCount: r.industryNewHigh10dCount,
      industryPeerSampleCount: indSummary?.samplePeerCount ?? 1,
      riskStatus,
      riskCheckedAt: risk?.riskCheckedAt ?? params.riskCheckedAt,
      riskEvents: risk?.riskEvents ?? [],
      failClosedReason,
      triggerReasons,
    };

    if (poolStatus === "risk_vetoed") {
      riskVetoedSignals.push(card);
    } else if (poolStatus === "near_miss_no_resonance") {
      nearMissSingleStockSignals.push(card);
    } else {
      if (plan === "plan2" || plan === "both") formalPlan2Signals.push(card);
      if (plan === "plan3" || plan === "both") formalPlan3Signals.push(card);
    }
  }

  return {
    formalPlan2Signals,
    formalPlan3Signals,
    nearMissSingleStockSignals,
    riskVetoedSignals,
  };
}

/**
 * 执行完整的全市场 3/7/10 日新高异构扫描 + 105 日截面 T+1 净期望审计 + P0-1 Fail-Closed 实时排雷
 */
export async function runNewHighHeteroScan(options?: {
  force?: boolean;
  maxKlineStocks?: number;
  lookbackTradingDays?: number;
}): Promise<NewHighAuditReport> {
  const force = Boolean(options?.force);
  const nowMs = Date.now();
  if (!force && latestReportCache && latestReportCache.expiresAtMs > nowMs) {
    return latestReportCache.report;
  }

  const startedAt = Date.now();
  const maxKlineStocks = Math.max(120, Math.min(360, options?.maxKlineStocks ?? 280));
  const lookbackTradingDays = Math.max(45, Math.min(120, options?.lookbackTradingDays ?? 105));

  // 1. 加载 5,225 只沪深 A 股基础代码 + 官方 128 细分行业与 IPO 上市日期映射
  const { catalog, industryMap } = await loadCatalogAndIndustryMap();

  // 2. 全市场 5,225 股极速实时快照（约 1.2s；覆盖率不足时 Fail-Fast，防止残缺样本误判 Level 2 熔断）
  const quotes = await fetchAllMarketQuickQuotes(catalog);
  const minQuotesRequired = Math.max(100, Math.floor(catalog.length * 0.5));
  if (quotes.size < minQuotesRequired) {
    throw new Error(
      `全市场实时行情源（qt.gtimg.cn）响应异常，仅获取到 ${quotes.size}/${catalog.length} 只行情（低于 50% 最低门控），请稍后重试`
    );
  }
  const marketCircuit = computeMarketCircuitFromQuotes(quotes, catalog.length);

  // 确定全市场最新日期参考（先用北京时间日期，待 K 线拉回后以真实交易日覆盖）
  const todayIso = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());

  // 3. 构造【零漏检实时候选 + 无方向偏误行业同业样本池】
  // 3a) 先精确筛出全市场满足 T0 流动性/市值/次新/非ST/非一字基础门的标的
  const baseEligibleQuotes: Array<{ quote: QuickQuote; industry: string; listDate: string | null }> = [];
  const t0StrictPriority = new Map<string, QuickQuote>();
  const activeIndustries = new Set<string>();

  for (const q of quotes.values()) {
    if (q.isSuspended || q.isSt) continue;
    const indInfo = industryMap.items[q.code];
    const industry = indInfo?.i || "未分类";
    const listDate = indInfo?.l || null;
    const listDays = listDate ? diffCalendarDays(todayIso, listDate) : 0;
    const isOneWord =
      Math.abs(q.highPrice - q.lowPrice) < 1e-6 &&
      q.prevClose > 0 &&
      q.latestPrice / q.prevClose - 1 > 0.095;

    if (
      listDays >= 60 &&
      q.amountYuan >= 3e8 &&
      q.circMvYuan > 0 &&
      q.circMvYuan <= 3e10 &&
      !isOneWord
    ) {
      baseEligibleQuotes.push({ quote: q, industry, listDate });

      // T0 无漏检预筛选：只要可能触发 Plan 2 或 Plan 3 的当日价格/换手条件，全部强制纳入 K 线拉取！
      const intradayRet =
        q.openPrice > 0 && q.latestPrice > 0 ? Math.log(q.latestPrice / q.openPrice) : 0;
      const bodyRatio =
        (q.latestPrice - q.openPrice) / (q.highPrice - q.lowPrice + 1e-8);
      const couldBePlan2 =
        q.latestPrice >= 15.0 && intradayRet > 0.01 && intradayRet < 0.085;
      const couldBePlan3 =
        q.changePct >= 3.0 &&
        bodyRatio >= 0.55 &&
        q.turnoverRatePct >= 6.0 &&
        q.turnoverRatePct <= 28.0;

      if (couldBePlan2 || couldBePlan3) {
        t0StrictPriority.set(q.code, q);
        activeIndustries.add(industry);
      }
    }
  }

  // 3b) 补充无方向偏误的同行业高流动性同业（无论当日涨跌！确保 industry_ret_10d 与 ind_counts >= 3 真实且无方向偏差）
  const selectedQuotes = new Map<string, QuickQuote>(t0StrictPriority);

  // 按行业聚合所有活跃非ST股票（按成交额降序，不看当日涨跌）
  const peersByIndustry = new Map<string, QuickQuote[]>();
  for (const q of quotes.values()) {
    if (q.isSuspended || q.isSt) continue;
    const industry = industryMap.items[q.code]?.i || "未分类";
    const arr = peersByIndustry.get(industry) ?? [];
    arr.push(q);
    peersByIndustry.set(industry, arr);
  }
  for (const arr of peersByIndustry.values()) {
    arr.sort((a, b) => b.amountYuan - a.amountYuan);
  }

  // 为所有存在 T0 候选的行业各补齐最多 8 只成交额头部同业
  for (const ind of activeIndustries) {
    const peers = peersByIndustry.get(ind) ?? [];
    let added = 0;
    for (const peer of peers) {
      if (selectedQuotes.size >= maxKlineStocks || added >= 8) break;
      if (!selectedQuotes.has(peer.code)) {
        selectedQuotes.set(peer.code, peer);
        added += 1;
      }
    }
  }

  // 再按全市场流动性（amount >= 3亿 & circMv <= 300亿，按成交额降序，不看当日涨跌）填满剩余面板名额
  const sortedBaseByTurnover = [...baseEligibleQuotes].sort(
    (a, b) => b.quote.amountYuan - a.quote.amountYuan
  );
  for (const item of sortedBaseByTurnover) {
    if (selectedQuotes.size >= maxKlineStocks) break;
    if (!selectedQuotes.has(item.quote.code)) {
      selectedQuotes.set(item.quote.code, item.quote);
    }
  }

  // 4. 并发拉取面板前复权日线（24 并发，~1.8-2.5 秒）
  const selectedList = Array.from(selectedQuotes.values());
  const stockInputs: Array<{ meta: StockSignalMeta; bars: DailyOhlcvBar[] }> = [];
  const klineConcurrency = 24;
  let kCursor = 0;

  async function klineWorker() {
    while (kCursor < selectedList.length) {
      const q = selectedList[kCursor++];
      try {
        const bars = await fetchQfqDailyBars(q, lookbackTradingDays, force);
        if (bars.length < 15) continue;
        const indInfo = industryMap.items[q.code];
        stockInputs.push({
          meta: {
            tsCode: q.code,
            symbol: q.symbol,
            name: q.name,
            board: q.board,
            industry: indInfo?.i || "未分类",
            isSt: q.isSt,
            listDate: indInfo?.l || null,
          },
          bars,
        });
      } catch {
        // 单股 K 线拉取异常跳过
      }
    }
  }

  await Promise.all(Array.from({ length: klineConcurrency }, () => klineWorker()));

  // 5. 构建完整截面信号面板（零前视偏差）
  const panelRows = buildCrossSectionalSignalPanel(stockInputs);

  // 确定最新真实交易日 asOfDate（取面板中出现频次最高的最新日期）
  const dateCounts = new Map<string, number>();
  for (const r of panelRows) {
    dateCounts.set(r.tradeDate, (dateCounts.get(r.tradeDate) ?? 0) + 1);
  }
  const sortedDates = Array.from(dateCounts.keys()).sort();
  const asOfDate = sortedDates.length > 0 ? sortedDates[sortedDates.length - 1] : todayIso;
  const sampleStartDate = sortedDates.length > 0 ? sortedDates[0] : null;
  const sampleEndDate = sortedDates.length > 0 ? sortedDates[sortedDates.length - 1] : null;

  // 6. 计算 Plan 2 & Plan 3 四口径 T+1 净期望与 t > 2.85 审计矩阵 + 逐条件漏斗诊断
  const plan2Audit = buildPlanAuditBundle(panelRows, "sig_plan2", DEFAULT_FRICTION_COST);
  const plan3Audit = buildPlanAuditBundle(panelRows, "sig_plan3", DEFAULT_FRICTION_COST);

  let baseValidCnt = 0;
  let p2Close10Cnt = 0;
  let p2High10AnchorCnt = 0;
  let p2AtrCnt = 0;
  let p2OvernightCnt = 0;
  let p2IntradayCnt = 0;
  let p2ExcessCnt = 0;
  let p2Price15Cnt = 0;
  let p2AllSingleCnt = 0;
  let p2ResonanceCnt = 0;

  let p3WakeWinCnt = 0;
  let p3PullbackCnt = 0;
  let p3BreakoutCnt = 0;
  let p3AllSingleCnt = 0;
  let p3ResonanceCnt = 0;

  // Batch 3B：方案二主引擎已全面切换为严格 shift(1) 突破前波动压缩（atr3[t-1]/atr10[t-1]），
  // 保留 plan2Shift1AtrMatchCount / plan2Shift1AtrWithResonanceCount 指标与主漏斗一致以兼容前端展示。
  for (const r of panelRows) {
    if (!r.baseValid) continue;
    baseValidCnt += 1;

    // Plan 2 funnel (strict shift(1) ATR compression)
    if (r.close10Prev !== null && r.close > r.close10Prev) {
      p2Close10Cnt += 1;
      if (r.high10Prev !== null && r.close >= 0.98 * r.high10Prev) {
        p2High10AnchorCnt += 1;
        if (r.atrCompressionRatio !== null && r.atrCompressionRatio < 0.75) {
          p2AtrCnt += 1;
          if (r.overnight3dSum !== null && r.overnight3dSum > 0.005) {
            p2OvernightCnt += 1;
            if (r.intradayRet !== null && r.intradayRet > 0.01 && r.intradayRet < 0.085) {
              p2IntradayCnt += 1;
              if (r.excessRet10d !== null && r.excessRet10d > 0.02) {
                p2ExcessCnt += 1;
                if (r.close >= 15.0) {
                  p2Price15Cnt += 1;
                  if (r.sigPlan2) {
                    p2AllSingleCnt += 1;
                    if (r.industryNewHigh10dCount >= INDUSTRY_RESONANCE_MIN_COUNT) {
                      p2ResonanceCnt += 1;
                    }
                  }
                }
              }
            }
          }
        }
      }
    }

    // Plan 3 funnel
    if (r.wakeInWindow) {
      p3WakeWinCnt += 1;
      if (r.healthyPullback) {
        p3PullbackCnt += 1;
        if (
          r.high3Prev !== null &&
          r.high10Prev !== null &&
          r.close > r.high3Prev &&
          r.close >= 0.99 * r.high10Prev
        ) {
          p3BreakoutCnt += 1;
          if (r.sigPlan3) {
            p3AllSingleCnt += 1;
            if (r.industryNewHigh10dCount >= INDUSTRY_RESONANCE_MIN_COUNT) {
              p3ResonanceCnt += 1;
            }
          }
        }
      }
    }
  }

  const plan2Shift1AtrMatchCount = p2AllSingleCnt;
  const plan2Shift1AtrWithResonanceCount = p2ResonanceCnt;

  const plan2Funnel: FunnelStep[] = [
    { step: "全量面板观测数", count: panelRows.length },
    { step: "基础门 base_valid（非ST/次新≥60/额≥3亿/流值≤300亿/非一字）", count: baseValidCnt },
    { step: "+ 收盘创10日新高 (close > close_10_prev)", count: p2Close10Cnt },
    { step: "+ 站稳10日高点锚定区 (close ≥ 0.98 × high_10_prev)", count: p2High10AnchorCnt },
    {
      step: "+ 突破前波动压缩 ATR3(t-1)/ATR10(t-1) < 0.75（严格 shift(1)）",
      count: p2AtrCnt,
      note: "已严格 shift(1) 仅使用突破日之前的历史波动率，消除当日突破K线前视与放量自相矛盾",
    },
    { step: "+ 近3日隔夜收益 > +0.5%", count: p2OvernightCnt },
    { step: "+ 日内温和阳线 (1% < intraday_ret < 8.5%)", count: p2IntradayCnt },
    { step: "+ 10日跑赢行业 > +2%", count: p2ExcessCnt },
    { step: "+ 中高价过滤 (close ≥ 15元)", count: p2Price15Cnt },
    { step: "+ 量比 1.3x~3.2x（单股方案二命中）", count: p2AllSingleCnt },
    { step: "+ 截面板块共振（同行业10日新高 ≥ 3家）", count: p2ResonanceCnt },
  ];

  const plan3Funnel: FunnelStep[] = [
    { step: "基础门 base_valid", count: baseValidCnt },
    { step: "+ t-4~t-2 存在放量长阳唤醒日 (wake_in_window)", count: p3WakeWinCnt },
    { step: "+ 昨日缩量≤75%且守住MA10 (healthy_pullback)", count: p3PullbackCnt },
    { step: "+ 创3日新高并穿透/逼近10日高点 (≥0.99×high10)", count: p3BreakoutCnt },
    { step: "+ 涨幅≥3% & 实体≥55% & 二次放量 & 换手6~28%（单股方案三）", count: p3AllSingleCnt },
    { step: "+ 截面板块共振（同行业10日新高 ≥ 3家）", count: p3ResonanceCnt },
  ];

  // 7. 提取 T0（最新交易日）截面行业共振榜与候选信号
  const t0Rows = panelRows.filter((r) => r.tradeDate === asOfDate);

  const indSummaryMap = new Map<
    string,
    {
      newHigh10dCount: number;
      samplePeerCount: number;
      industryRet10d: number | null;
      plan2Count: number;
      plan3Count: number;
      leaders: Array<{ code: string; name: string; pctChgPct: number; amountBillion: number }>;
    }
  >();

  for (const r of t0Rows) {
    const cur = indSummaryMap.get(r.industry) ?? {
      newHigh10dCount: 0,
      samplePeerCount: 0,
      industryRet10d: r.industryRet10d,
      plan2Count: 0,
      plan3Count: 0,
      leaders: [],
    };
    cur.samplePeerCount += 1;
    if (r.industryRet10d !== null) cur.industryRet10d = r.industryRet10d;
    if (r.isNewHigh10d) {
      cur.newHigh10dCount += 1;
      cur.leaders.push({
        code: r.tsCode,
        name: r.name,
        pctChgPct: round2(r.pctChg * 100),
        amountBillion: round2(r.amount / 1e8),
      });
    }
    if (r.sigPlan2) cur.plan2Count += 1;
    if (r.sigPlan3) cur.plan3Count += 1;
    indSummaryMap.set(r.industry, cur);
  }

  const industryResonanceTop: IndustryResonanceSummary[] = Array.from(indSummaryMap.entries())
    .map(([industry, v]) => ({
      industry,
      newHigh10dCount: v.newHigh10dCount,
      samplePeerCount: v.samplePeerCount,
      newHighRatioPct:
        v.samplePeerCount > 0 ? round2((v.newHigh10dCount / v.samplePeerCount) * 100) : 0,
      industryRet10dPct:
        v.industryRet10d !== null ? round2(v.industryRet10d * 100) : null,
      plan2Count: v.plan2Count,
      plan3Count: v.plan3Count,
      passedResonanceGate: v.newHigh10dCount >= INDUSTRY_RESONANCE_MIN_COUNT,
      leaders: v.leaders.sort((a, b) => b.amountBillion - a.amountBillion).slice(0, 4),
    }))
    .filter((x) => x.newHigh10dCount > 0 || x.plan2Count > 0 || x.plan3Count > 0)
    .sort((a, b) => {
      if (b.newHigh10dCount !== a.newHigh10dCount) {
        return b.newHigh10dCount - a.newHigh10dCount;
      }
      return (b.industryRet10dPct ?? -999) - (a.industryRet10dPct ?? -999);
    })
    .slice(0, 15);

  // 8. 对 T0 全部技术面命中的候选执行 P0-1 Fail-Closed 30日法定公告排雷（has_negative_event）
  const t0SignalRows = t0Rows
    .filter((r) => r.sigPlan2 || r.sigPlan3)
    .sort((a, b) => {
      // 优先审核满足板块共振且超额收益最高的候选
      const aRes = a.industryNewHigh10dCount >= INDUSTRY_RESONANCE_MIN_COUNT ? 1 : 0;
      const bRes = b.industryNewHigh10dCount >= INDUSTRY_RESONANCE_MIN_COUNT ? 1 : 0;
      if (bRes !== aRes) return bRes - aRes;
      return (b.excessRet10d ?? 0) - (a.excessRet10d ?? 0);
    })
    .slice(0, 48);

  const riskAuditCodes = t0SignalRows.map((r) => r.tsCode);
  let riskMap = new Map<string, StockRiskAuditResult>();
  let riskCheckedAt = new Date().toISOString();
  let verifiedCleanCount = 0;
  let riskVetoedCount = 0;
  let sourceUnavailableCount = 0;

  if (riskAuditCodes.length > 0) {
    const riskAudit = await auditStocksCninfoRisk(riskAuditCodes, {
      lookbackDays: 30,
      concurrency: 6,
      bypassCache: force,
    });
    riskMap = riskAudit.results;
    riskCheckedAt = riskAudit.riskCheckedAt;
    verifiedCleanCount = riskAudit.verifiedCount;
    riskVetoedCount = riskAudit.vetoedCount;
    sourceUnavailableCount = riskAudit.unavailableCount;
  }

  const {
    formalPlan2Signals,
    formalPlan3Signals,
    nearMissSingleStockSignals,
    riskVetoedSignals,
  } = classifyNewHighLiveSignals({
    t0SignalRows,
    riskMap,
    riskCheckedAt,
    indSummaryMap,
    marketCircuit,
  });

  const overallRiskStatus: "verified" | "partial_degraded" | "unavailable" =
    riskAuditCodes.length === 0
      ? "verified"
      : sourceUnavailableCount === 0
      ? "verified"
      : sourceUnavailableCount < riskAuditCodes.length
      ? "partial_degraded"
      : "unavailable";

  const dataGaps: string[] = [
    `在线面板覆盖：受 Serverless 单次 60 秒响应限制，历史 ${sortedDates.length} 日截面回测基于 ${stockInputs.length} 只高流动性活跃及同业标的（实时 T0 候选先过全市场 5,225 股零漏检初筛）；如需全市场 5,000 股 × 3~5 年含退市股的完全无幸存者偏差回测，建议结合本地离线全量日线库跑批。`,
    "历史事件排雷边界：实时 T0 信号已强制通过 P0-1 近 30 日巨潮/东财双源法定公告 Fail-Closed 核验（含立案/警示函/减持/减值及不减持利好豁免）；但过去 105 个交易日的历史回测 K 线无法免费逐日回溯历史公告时点，历史回测未剔除历史当日突发利空。",
    "执行口径差异警示：模板默认 `ret_t0c_to_t1c`（T日收盘买→T+1收盘卖）需在 14:55 盘尾发单，盘后无法按收盘价成交；且 `-6%` 截断为日线近似止损，无法覆盖 T+1 开盘跳空跌停。本模块已同步展示严格次日竞价 `ret_t1o_to_t2c`（剔除T+1一字涨停不可买）与不截断跳空口径对照。",
  ];

  if (marketCircuit.circuitBreakerLevel === 2) {
    dataGaps.unshift(
      `【全局熔断红线硬拦截】当前全市场触发 Level 2 熔断（${marketCircuit.breakerReason}），已强制清空方案二/方案三正式池（formal=0），所有合规候选仅降级至观察区供研究！`
    );
  }

  const report: NewHighAuditReport = {
    generatedAt: new Date().toISOString(),
    asOfDate,
    scanDurationMs: Date.now() - startedAt,
    universeStats: {
      totalCatalog: catalog.length,
      industryMapCoverage: industryMap.matchedCount,
      distinctIndustries: industryMap.distinctIndustries,
      liquidBaseEligibleT0: baseEligibleQuotes.length,
      klinePanelStocks: stockInputs.length,
      klineTradingDays: sortedDates.length,
      totalPanelObservations: panelRows.length,
    },
    marketCircuit,
    riskGuardSummary: {
      riskCheckedAt,
      auditedCandidates: riskAuditCodes.length,
      verifiedCleanCount,
      riskVetoedCount,
      sourceUnavailableCount,
      overallStatus: overallRiskStatus,
    },
    backtestAudit: {
      lookbackTradingDays: sortedDates.length,
      sampleStartDate,
      sampleEndDate,
      frictionCostBps: Math.round(DEFAULT_FRICTION_COST * 10_000),
      tStatHurdle: MULTIPLE_TESTING_T_HURDLE,
      minSamplesRequired: MIN_AUDIT_SAMPLE_SIZE,
      plan2: plan2Audit,
      plan3: plan3Audit,
      plan2Funnel,
      plan3Funnel,
      plan2Shift1AtrMatchCount,
      plan2Shift1AtrWithResonanceCount,
    },
    industryResonanceTop,
    formalPlan2Signals,
    formalPlan3Signals,
    nearMissSingleStockSignals,
    riskVetoedSignals,
    dataSources: [
      "腾讯财经全市场 5,225 股实时快照（qt.gtimg.cn）",
      "腾讯财经前复权日线 + 换手率 + 成交额（proxy.finance.qq.com newfqkline qfq）",
      `东方财富官方 128 细分行业与 IPO 上市日期映射（5,225/5,225，更新于 ${industryMap.updatedAt.slice(0, 10)}）`,
      "P0-1 巨潮资讯 + 东方财富双源法定公告 30 日 Fail-Closed 风控守卫",
    ],
    dataGaps,
  };

  if (stockInputs.length > 0) {
    latestReportCache = {
      report,
      expiresAtMs: Date.now() + REPORT_CACHE_TTL_MS,
    };
  }
  return report;
}
