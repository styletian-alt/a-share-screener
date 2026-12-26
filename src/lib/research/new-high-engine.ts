import { readFile } from "node:fs/promises";
import path from "node:path";
import type { BoardType } from "@/lib/data/types";
import { BOARD_FULL_LABELS } from "@/lib/data/screener";
import { isSupabaseServerPersistenceConfigured, supabaseRestSelect } from "@/lib/supabase/server";
import { getBeijingDateStr } from "@/lib/time/beijing";
import {
  auditStocksCninfoRisk,
  type RiskAnnouncementHit,
  type RiskAuditStatus,
  type StockRiskAuditResult,
} from "./risk-guard";
import { resolveMacroThemeKey } from "./scorers";

/**
 * A股 3/7/10日新高异构选股与 T+1 净期望审计独立引擎（V2.3 结构重构版）
 *
 * 核心升级：
 * 1. 熔断风控与选股信号解耦：
 *    - 绝对跌停家数红线改为动态占比（非ST跌停占比 >= 1.5% 且全市场中位数 <= -3.0%）；
 *    - 新增 Level 1.5「结构性分化」状态：上涨占比 < 20% 但存在 >= 3 个行业 10 日新高家数达标时，
 *      不触发清仓，提示「主线抱团试错（建议总仓位 ≤ 20%）」；
 *    - 任何熔断状态下均不再强行清空合规筛选列表，仅通过顶部与标的卡片风控降级徽章提示控仓。
 * 2. 策略宽松度（严格 / 标准默认 / 宽松）与加权评分制（0–100分）：
 *    - 将方案二 `ATR3/ATR10 < 0.75` 与方案三 `实体>=55% / 换手6~28%` 从硬一票否决升级为加权评分项，
 *      标准模式 >= 70 分即可入池排序，缓解极低频过拟合导致的样本不足（N < 30）问题。
 * 3. 预留 Supabase 全市场历史滚动快照（>= 1 年，表 `new_high_daily_panel_snapshots`）读取接口。
 * 4. 每只优选标的完整生成交易锚点 + 投研逻辑 8 大结构化字段，并预留 AI 总结/手动编辑扩展口。
 */

export const DEFAULT_FRICTION_COST = 0.0025; // 0.05%印花税 + 0.04%双边佣金 + 0.16%双边冲击滑点
export const MULTIPLE_TESTING_T_HURDLE = 2.85;
export const MIN_AUDIT_SAMPLE_SIZE = 30;
export const INDUSTRY_RESONANCE_MIN_COUNT = 3;

export type StrategyStrictness = "strict" | "standard" | "loose";
export type CircuitBreakerLevel = 0 | 1 | 1.5 | 2;
export type SampleConfidenceLevel = "high" | "medium" | "low" | "insufficient";

export const STRICTNESS_CONFIG: Record<
  StrategyStrictness,
  {
    id: StrategyStrictness;
    label: string;
    shortLabel: string;
    minScore: number;
    description: string;
  }
> = {
  strict: {
    id: "strict",
    label: "严格（原版硬门控）",
    shortLabel: "严格",
    minScore: 80,
    description: "保留 ATR3/ATR10<0.75 与实体≥55%/换手6~28% 全部硬过滤，信号稀缺、精度优先",
  },
  standard: {
    id: "standard",
    label: "标准（加权评分≥70·默认）",
    shortLabel: "标准",
    minScore: 70,
    description: "ATR压缩、实体占比与换手率改为百分支加权评分，综合分≥70即可入池，兼顾样本量与胜率",
  },
  loose: {
    id: "loose",
    label: "宽松（扩大样本探索≥58）",
    shortLabel: "宽松",
    minScore: 58,
    description: "放宽唤醒窗口与回踩容忍度，综合分≥58入池，适合弱势结构探索与大样本回测对照",
  },
};

export interface SampleConfidenceBadge {
  level: SampleConfidenceLevel;
  label: string;
  note: string;
}

export interface SupabaseRollingHistoryMeta {
  source: "supabase_rolling_1y" | "live_panel_fallback";
  /** 预留 Supabase 全市场 >= 1 年（250+ 交易日）历史滚动日线快照表名 */
  tableName: "new_high_daily_panel_snapshots";
  configured: boolean;
  available: boolean;
  targetLookbackDays: number;
  actualTradingDays: number;
  actualStockCoverage: number;
  note: string;
}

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
  wakeInWindowLoose?: boolean;
  healthyPullback: boolean;
  isNewHigh3d: boolean;
  isNewHigh7d: boolean;
  isNewHigh10d: boolean;
  /** 严格模式布尔命中（兼容既有逻辑与严格对比） */
  sigPlan2: boolean;
  sigPlan3: boolean;
  /** 方案二 / 方案三加权评分（0–100，ATR 压缩 / 实体占比 / 换手率纳入加权评分项） */
  plan2Score?: number;
  plan3Score?: number;
  /** 标准模式（默认，加权评分 >= 70）命中标记 */
  sigPlan2Standard?: boolean;
  sigPlan3Standard?: boolean;
  /** 宽松模式（加权评分 >= 58）命中标记 */
  sigPlan2Loose?: boolean;
  sigPlan3Loose?: boolean;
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
  strictness?: StrategyStrictness;
  sampleConfidence: SampleConfidenceBadge;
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

export interface NewHighCardTradePlan {
  /** 预期买入区间下沿（元） */
  buyZoneLow: number;
  /** 预期买入区间上沿（元） */
  buyZoneHigh: number;
  /** 放弃追高上限（元） */
  chaseAbortPrice: number;
  /** 放弃追高涨幅红线（%） */
  chaseAbortGapPct: number;
  /** -6% 硬止损价（元） */
  hardStopLossPrice: number;
  /** 结构止损价（MA10/回踩支撑位，元） */
  structuralStopLossPrice: number;
  /** 生效止损价（取结构止损与 -6% 硬止损中更保守的有效位，元） */
  stopLossPrice: number;
  stopLossPct: number;
  /** 分批止盈第一目标价（减半锁利，元） */
  takeProfitPartialPrice: number;
  takeProfitPartialPct: number;
  /** 主止盈目标价（元） */
  takeProfitTargetPrice: number;
  takeProfitTargetPct: number;
  /** 预期盈亏比（主目标空间 / 有效止损空间） */
  payoffRatio: number;
  /** 持有周期标签 */
  holdingHorizon: string;
  holdingHorizonNote: string;
}

export interface NewHighQualitativeThesis {
  /** 推荐原因：命中量化因子与共振评分摘要 */
  recommendReason: string;
  /** 炒作逻辑：行业共振与核心驱动题材（模板占位，预留 AI 总结/手动编辑） */
  hypeLogic: string;
  /** 预期差：市场未充分定价的增量信息/微观结构逻辑 */
  expectationGap: string;
  /** 存在的风险：技术面抛压、板块退潮及 P0-1 公告核验提示 */
  riskFactors: string;
  /** 内容来源标记（预留后续接入 AI 总结或前端手动编辑覆盖） */
  source: "rule_template" | "ai_summary" | "manual_override";
  editable: boolean;
}

export interface CardCircuitRiskBadge {
  level: CircuitBreakerLevel;
  label: string;
  positionCapPct: number;
  degraded: boolean;
}

export interface LiveNewHighSignalCard {
  code: string;
  symbol: string;
  name: string;
  board: BoardType;
  boardLabel: string;
  industry: string;
  tradeDate: string;
  plan: "plan2" | "plan3" | "both" | "resonance_leader";
  planLabel: string;
  poolStatus: "formal" | "near_miss_no_resonance" | "risk_vetoed";
  /** 当前宽松度下的综合加权评分（0–100） */
  compositeScore: number;
  plan2Score: number;
  plan3Score: number;
  scoreBreakdown: string;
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
  /** 解耦后的卡片级风控降级徽章（不因全局熔断清空列表） */
  circuitRiskBadge: CardCircuitRiskBadge;
  /** 结构化交易锚点（买入区间/追高上限/止盈止损/盈亏比/持有周期） */
  tradePlan: NewHighCardTradePlan;
  /** 结构化投研逻辑（推荐原因/炒作逻辑/预期差/存在风险，预留 AI & 手动编辑） */
  researchThesis: NewHighQualitativeThesis;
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
  /** 非ST跌停占全市场活跃非ST标的动态比例（%） */
  limitDownRatioPct: number;
  /** 当日创 10 日新高家数 >= 3 的达标行业数量（用于判断 Level 1.5 结构性分化） */
  resonantIndustryCount: number;
  totalTurnoverBillion: number;
  circuitBreakerLevel: CircuitBreakerLevel;
  circuitStatusLabel: string;
  positionCapPct: number;
  positionAdvice: string;
  breakerReason: string;
}

export interface FunnelStep {
  step: string;
  count: number;
  note?: string;
}

export interface StrictnessModeSnapshot {
  strictness: StrategyStrictness;
  label: string;
  minScore: number;
  plan2: PlanAuditBundle;
  plan3: PlanAuditBundle;
  plan2Funnel: FunnelStep[];
  plan3Funnel: FunnelStep[];
  formalPlan2Signals: LiveNewHighSignalCard[];
  formalPlan3Signals: LiveNewHighSignalCard[];
  resonanceLeaderSignals: LiveNewHighSignalCard[];
  nearMissSingleStockSignals: LiveNewHighSignalCard[];
  riskVetoedSignals: LiveNewHighSignalCard[];
}

export interface NewHighAuditReport {
  generatedAt: string;
  asOfDate: string;
  scanDurationMs: number;
  activeStrictness: StrategyStrictness;
  rollingHistoryMeta: SupabaseRollingHistoryMeta;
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
  /** 三档宽松度即时切换快照（严格 / 标准默认 / 宽松） */
  byStrictness: Record<StrategyStrictness, StrictnessModeSnapshot>;
  industryResonanceTop: IndustryResonanceSummary[];
  formalPlan2Signals: LiveNewHighSignalCard[];
  formalPlan3Signals: LiveNewHighSignalCard[];
  /** 高共振行业核心标杆（同行业10日新高>=3且通过P0-1公告排雷，与方案二/三合并在首屏置顶展示） */
  resonanceLeaderSignals: LiveNewHighSignalCard[];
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

export function classifySampleConfidence(nTrades: number): SampleConfidenceBadge {
  if (nTrades >= 60) {
    return {
      level: "high",
      label: `高置信度 (N=${nTrades}≥60)`,
      note: "有效交易笔数充足，单样本 t 检验与净期望具备较高统计代表性",
    };
  }
  if (nTrades >= MIN_AUDIT_SAMPLE_SIZE) {
    return {
      level: "medium",
      label: `达标样本 (N=${nTrades}≥30)`,
      note: "已达到最小统计门槛（N≥30），建议结合 Supabase ≥1年全市场滚动快照进一步验证跨周期稳健性",
    };
  }
  if (nTrades >= 15) {
    return {
      level: "low",
      label: `样本偏少 (N=${nTrades}<30·参考)`,
      note: "样本低于 30 笔稳健门槛，可切换至「标准/宽松」模式或接入 Supabase 1年全市场滚动库扩容",
    };
  }
  return {
    level: "insufficient",
    label: `样本不足 (N=${nTrades}<15)`,
    note: "当前口径触发极低频，统计检验暂不具显著性，不建议单独凭此 EV 做实盘仓位决策",
  };
}

/**
 * 方案二加权评分（0–100分）：
 * 将原硬过滤 `ATR3(t-1)/ATR10(t-1) < 0.75` 转为 20 分加权项，避免突破前轻微波动波动误杀全部高质标的；
 * 标准模式 >= 70 分即可入池排序，严格模式仍保留全部原版硬约束。
 */
export function computePlan2WeightedScore(input: {
  close: number;
  close10Prev: number | null;
  high10Prev: number | null;
  atrCompressionRatio: number | null;
  overnight3dSum: number | null;
  intradayRet: number | null;
  excessRet10d: number | null;
  volumeRatio5d: number | null;
}): number {
  let score = 0;

  // 1. 10日新高突破与高点锚定（20分）
  if (input.close10Prev !== null && input.close > input.close10Prev) {
    score += 10;
  }
  if (input.high10Prev !== null && input.high10Prev > 0) {
    const ratio = input.close / input.high10Prev;
    if (ratio >= 0.98) score += 10;
    else if (ratio >= 0.97) score += 7;
    else if (ratio >= 0.955) score += 4;
  }

  // 2. 突破前波动压缩 ATR3(t-1)/ATR10(t-1)（20分 — 由硬否决改为加权评分项）
  if (input.atrCompressionRatio !== null && Number.isFinite(input.atrCompressionRatio)) {
    if (input.atrCompressionRatio < 0.75) score += 20;
    else if (input.atrCompressionRatio < 0.90) score += 14;
    else if (input.atrCompressionRatio < 1.05) score += 9;
    else if (input.atrCompressionRatio < 1.20) score += 5;
    else score += 2;
  }

  // 3. 近 3 日隔夜溢价（18分）
  if (input.overnight3dSum !== null && Number.isFinite(input.overnight3dSum)) {
    if (input.overnight3dSum > 0.015) score += 18;
    else if (input.overnight3dSum > 0.005) score += 14;
    else if (input.overnight3dSum > 0) score += 9;
    else if (input.overnight3dSum > -0.005) score += 4;
  }

  // 4. 10日跑赢行业超额收益（18分）
  if (input.excessRet10d !== null && Number.isFinite(input.excessRet10d)) {
    if (input.excessRet10d > 0.06) score += 18;
    else if (input.excessRet10d > 0.02) score += 14;
    else if (input.excessRet10d > 0) score += 9;
    else if (input.excessRet10d > -0.02) score += 4;
  }

  // 5. 日内温和阳线 + 中高价质量（12分）
  if (input.intradayRet !== null && Number.isFinite(input.intradayRet)) {
    if (input.intradayRet > 0.01 && input.intradayRet < 0.085) score += 8;
    else if (input.intradayRet > 0 && input.intradayRet < 0.10) score += 5;
    else if (input.intradayRet > -0.005 && input.intradayRet < 0.12) score += 2;
  }
  if (input.close >= 15.0) score += 4;
  else if (input.close >= 10.0) score += 2;
  else if (input.close >= 6.0) score += 1;

  // 6. 5日量比健康度（12分）
  if (input.volumeRatio5d !== null && Number.isFinite(input.volumeRatio5d)) {
    if (input.volumeRatio5d >= 1.3 && input.volumeRatio5d <= 3.2) score += 12;
    else if (input.volumeRatio5d >= 1.1 && input.volumeRatio5d <= 4.0) score += 8;
    else if (input.volumeRatio5d >= 0.9 && input.volumeRatio5d <= 5.0) score += 4;
  }

  return Math.max(0, Math.min(100, Math.round(score)));
}

/**
 * 方案三（二阶新高）加权评分（0–100分）：
 * 将原硬过滤 `实体占比 >= 55%`（15分）与 `换手率 6%~28%`（13分）转为加权评分项，
 * 标准模式 >= 70 分即可入池排序，严格模式仍保留原版全硬过滤。
 */
export function computePlan3WeightedScore(input: {
  wakeInWindow: boolean;
  wakeInWindowLoose: boolean;
  healthyPullback: boolean;
  aboveMa10: boolean;
  close: number;
  high3Prev: number | null;
  high10Prev: number | null;
  pctChg: number;
  bodyRatio: number | null;
  amount: number;
  prevAmount: number | null;
  turnoverRate: number;
}): number {
  let score = 0;

  // 1. 股性唤醒日质量（20分）
  if (input.wakeInWindow) score += 20;
  else if (input.wakeInWindowLoose) score += 13;

  // 2. 缩量洗盘与 MA10 支撑（20分）
  if (input.healthyPullback) score += 20;
  else if (input.aboveMa10) score += 10;

  // 3. 3日新高反包穿透 10 日高点（20分）
  if (input.high3Prev !== null && input.close > input.high3Prev) score += 10;
  if (input.high10Prev !== null && input.high10Prev > 0) {
    const ratio = input.close / input.high10Prev;
    if (ratio >= 0.99) score += 10;
    else if (ratio >= 0.97) score += 7;
    else if (ratio >= 0.95) score += 4;
  }

  // 4. 阳线实体占比 bodyRatio（15分 — 由硬否决改为加权评分项）
  if (input.bodyRatio !== null && Number.isFinite(input.bodyRatio)) {
    if (input.bodyRatio >= 0.55) score += 15;
    else if (input.bodyRatio >= 0.40) score += 10;
    else if (input.bodyRatio >= 0.25) score += 6;
    else if (input.bodyRatio >= 0.10) score += 2;
  }

  // 5. 换手率区间 turnoverRate（13分 — 由硬否决改为加权评分项）
  if (Number.isFinite(input.turnoverRate)) {
    if (input.turnoverRate >= 6.0 && input.turnoverRate <= 28.0) score += 13;
    else if (
      (input.turnoverRate >= 3.5 && input.turnoverRate < 6.0) ||
      (input.turnoverRate > 28.0 && input.turnoverRate <= 35.0)
    ) {
      score += 8;
    } else if (
      (input.turnoverRate >= 2.0 && input.turnoverRate < 3.5) ||
      (input.turnoverRate > 35.0 && input.turnoverRate <= 42.0)
    ) {
      score += 4;
    }
  }

  // 6. 二次放量 + 当日涨幅强度（12分）
  if (input.prevAmount !== null && input.prevAmount > 0) {
    if (input.amount > input.prevAmount * 1.15) score += 6;
    else if (input.amount > input.prevAmount * 1.0) score += 3;
  }
  if (input.pctChg >= 0.03) score += 6;
  else if (input.pctChg >= 0.02) score += 4;
  else if (input.pctChg >= 0.01) score += 2;

  return Math.max(0, Math.min(100, Math.round(score)));
}

export function isRowMatchedByStrictness(
  row: EnrichedSignalRow,
  sigCol: "sig_plan2" | "sig_plan3",
  strictness: StrategyStrictness = "strict"
): boolean {
  if (sigCol === "sig_plan2") {
    if (strictness === "strict") return row.sigPlan2;
    if (strictness === "standard") return row.sigPlan2Standard ?? row.sigPlan2;
    return row.sigPlan2Loose ?? row.sigPlan2Standard ?? row.sigPlan2;
  }
  if (strictness === "strict") return row.sigPlan3;
  if (strictness === "standard") return row.sigPlan3Standard ?? row.sigPlan3;
  return row.sigPlan3Loose ?? row.sigPlan3Standard ?? row.sigPlan3;
}

/**
 * 第一阶段：按单只股票时间序列计算全部公共技术特征与 10 日收益率（无截面依赖部分）
 * 第二阶段（buildCrossSectionalSignalPanel）统一计算截面 industry_ret_10d 与 industryNewHigh10dCount，
 * 随后回填 Plan 2 / Plan 3 严格/标准/宽松三档信号与 0–100 加权评分，保证杜绝任何前视偏差。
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
  const wakeUpDaysLoose = new Array<boolean>(n).fill(false);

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

    // 突破前波动压缩严格采用 shift(1)（atr3[i - 1] / atr10[i - 1]）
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

    // 方案三：股性唤醒日定义（严格版 + 宽松版）
    const wakeUpDay =
      close10Prev !== null &&
      volMa5Prev !== null &&
      b.close > close10Prev &&
      pctChg >= 0.07 &&
      b.amount >= 1.5 * volMa5Prev;
    wakeUpDays[i] = wakeUpDay;

    const wakeUpDayLoose =
      (isNewHigh7d || isNewHigh10d) &&
      volMa5Prev !== null &&
      pctChg >= 0.05 &&
      b.amount >= 1.25 * volMa5Prev;
    wakeUpDaysLoose[i] = wakeUpDay || wakeUpDayLoose;

    // 唤醒日发生在过去 t-4 到 t-2 日之间（严格）或 t-5 到 t-1 日之间（宽松）
    const wakeInWindow =
      i >= 4 && (wakeUpDays[i - 4] || wakeUpDays[i - 3] || wakeUpDays[i - 2]);
    const wakeInWindowLoose =
      wakeInWindow ||
      (i >= 5 &&
        (wakeUpDaysLoose[i - 5] ||
          wakeUpDaysLoose[i - 4] ||
          wakeUpDaysLoose[i - 3] ||
          wakeUpDaysLoose[i - 2] ||
          wakeUpDaysLoose[i - 1]));

    // 洗盘期验证：昨日相对过去5日最大成交额缩量 <= 75%，且近2日(t-2,t-1)最低价未破昨日MA10 * 0.985
    const healthyPullback =
      i >= 2 &&
      maxAmt5Prev !== null &&
      ma10Series[i - 1] !== null &&
      bars[i - 1].amount <= 0.75 * maxAmt5Prev &&
      Math.min(bars[i - 2].low, bars[i - 1].low) >= (ma10Series[i - 1] as number) * 0.985;
    const aboveMa10 =
      i >= 1 && ma10Series[i - 1] !== null && b.close >= (ma10Series[i - 1] as number) * 0.99;

    const bodyRatio = (b.close - b.open) / (b.high - b.low + 1e-8);

    // 方案二：0–100 加权评分 + 三档命中（strict / standard>=70 / loose>=58）
    const plan2Score = computePlan2WeightedScore({
      close: b.close,
      close10Prev,
      high10Prev,
      atrCompressionRatio,
      overnight3dSum,
      intradayRet: intradayRets[i],
      excessRet10d,
      volumeRatio5d,
    });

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

    const sigPlan2Standard =
      sigPlan2 ||
      (baseValid &&
        close10Prev !== null &&
        high10Prev !== null &&
        intradayRets[i] !== null &&
        b.close > close10Prev &&
        b.close >= 0.97 * high10Prev &&
        b.close >= 10.0 &&
        (intradayRets[i] as number) > 0 &&
        (intradayRets[i] as number) < 0.095 &&
        plan2Score >= STRICTNESS_CONFIG.standard.minScore);

    const sigPlan2Loose =
      sigPlan2Standard ||
      (baseValid &&
        close10Prev !== null &&
        high10Prev !== null &&
        intradayRets[i] !== null &&
        b.close > close10Prev &&
        b.close >= 0.955 * high10Prev &&
        (intradayRets[i] as number) > -0.005 &&
        (intradayRets[i] as number) < 0.11 &&
        plan2Score >= STRICTNESS_CONFIG.loose.minScore);

    // 方案三：0–100 加权评分 + 三档命中（strict / standard>=70 / loose>=58）
    const prevAmount = i >= 1 ? bars[i - 1].amount : null;
    const plan3Score = computePlan3WeightedScore({
      wakeInWindow,
      wakeInWindowLoose,
      healthyPullback,
      aboveMa10,
      close: b.close,
      high3Prev,
      high10Prev,
      pctChg,
      bodyRatio,
      amount: b.amount,
      prevAmount,
      turnoverRate: b.turnoverRate,
    });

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

    const sigPlan3Standard =
      sigPlan3 ||
      (baseValid &&
        wakeInWindow &&
        healthyPullback &&
        high3Prev !== null &&
        high10Prev !== null &&
        b.close > high3Prev &&
        b.close >= 0.97 * high10Prev &&
        pctChg >= 0.02 &&
        plan3Score >= STRICTNESS_CONFIG.standard.minScore);

    const sigPlan3Loose =
      sigPlan3Standard ||
      (baseValid &&
        wakeInWindowLoose &&
        (healthyPullback || aboveMa10) &&
        high3Prev !== null &&
        high10Prev !== null &&
        b.close > high3Prev &&
        b.close >= 0.95 * high10Prev &&
        pctChg >= 0.015 &&
        plan3Score >= STRICTNESS_CONFIG.loose.minScore);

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
      wakeInWindowLoose,
      healthyPullback,
      isNewHigh3d,
      isNewHigh7d,
      isNewHigh10d,
      sigPlan2,
      sigPlan3,
      plan2Score,
      plan3Score,
      sigPlan2Standard,
      sigPlan3Standard,
      sigPlan2Loose,
      sigPlan3Loose,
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
 * 2. 回填每只股票的 `excessRet10d` 并重新精确求值 `plan2Score` 与三档 `sigPlan2*`；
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

  // 第二遍：回填截面 industryRet10d、excessRet10d、industryNewHigh10dCount 并重算 plan2Score 与三档 sigPlan2
  for (const r of firstPassRows) {
    const key = `${r.tradeDate}::${r.industry}`;
    const agg = indRetAgg.get(key);
    const indRet = agg && agg.count > 0 ? agg.sum / agg.count : null;
    r.industryRet10d = indRet;
    r.excessRet10d =
      r.stockRet10d !== null && indRet !== null ? r.stockRet10d - indRet : null;
    r.industryNewHigh10dCount = indNewHighAgg.get(key) ?? 0;

    r.plan2Score = computePlan2WeightedScore({
      close: r.close,
      close10Prev: r.close10Prev,
      high10Prev: r.high10Prev,
      atrCompressionRatio: r.atrCompressionRatio,
      overnight3dSum: r.overnight3dSum,
      intradayRet: r.intradayRet,
      excessRet10d: r.excessRet10d,
      volumeRatio5d: r.volumeRatio5d,
    });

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

    r.sigPlan2Standard =
      r.sigPlan2 ||
      (r.baseValid &&
        r.close10Prev !== null &&
        r.high10Prev !== null &&
        r.intradayRet !== null &&
        r.close > r.close10Prev &&
        r.close >= 0.97 * r.high10Prev &&
        r.close >= 10.0 &&
        r.intradayRet > 0 &&
        r.intradayRet < 0.095 &&
        r.plan2Score >= STRICTNESS_CONFIG.standard.minScore);

    r.sigPlan2Loose =
      r.sigPlan2Standard ||
      (r.baseValid &&
        r.close10Prev !== null &&
        r.high10Prev !== null &&
        r.intradayRet !== null &&
        r.close > r.close10Prev &&
        r.close >= 0.955 * r.high10Prev &&
        r.intradayRet > -0.005 &&
        r.intradayRet < 0.11 &&
        r.plan2Score >= STRICTNESS_CONFIG.loose.minScore);
  }

  return firstPassRows;
}

/**
 * 独立核验审计函数（支持 strict / standard / loose 三档策略宽松度）：
 * - 截面硬约束：同行业当日创 10 日新高家数 >= minIndustryNewHighCount（默认 3）
 * - 样本量 < 30 强制返回 INSUFFICIENT_SAMPLES 且 passMultipleTestingHurdle285 = false，并附样本置信度标签
 * - 显式扣除真实摩擦成本 frictionCost（默认 0.0025 = 25 bps）
 * - 计算胜率、平均盈利、平均亏损、盈亏比、单笔净期望 EV、单样本 t 统计量、精确双侧 p 值与 t > 2.85 门槛
 */
export function auditBacktestMetrics(
  panelRows: EnrichedSignalRow[],
  sigCol: "sig_plan2" | "sig_plan3",
  options?: {
    strictness?: StrategyStrictness;
    retCol?: BacktestReturnHorizon;
    frictionCost?: number;
    clipStopLoss?: number | null;
    excludeUntradableT1?: boolean;
    minIndustryNewHighCount?: number;
    minSampleSize?: number;
  }
): BacktestAuditMetrics {
  const strictness: StrategyStrictness = options?.strictness ?? "strict";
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
    const matched = isRowMatchedByStrictness(r, sigCol, strictness);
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
  const sampleConfidence = classifySampleConfidence(nTrades);
  if (nTrades === 0) {
    return {
      status: "INSUFFICIENT_SAMPLES",
      strictness,
      sampleConfidence,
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
    strictness,
    sampleConfidence,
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
  frictionCost = DEFAULT_FRICTION_COST,
  strictness: StrategyStrictness = "strict"
): PlanAuditBundle {
  return {
    templateT0cClipped: auditBacktestMetrics(panelRows, sigCol, {
      strictness,
      retCol: "ret_t0c_to_t1c",
      frictionCost,
      clipStopLoss: -0.06,
      excludeUntradableT1: false,
    }),
    templateT0cUnclipped: auditBacktestMetrics(panelRows, sigCol, {
      strictness,
      retCol: "ret_t0c_to_t1c",
      frictionCost,
      clipStopLoss: null,
      excludeUntradableT1: false,
    }),
    strictT1oClipped: auditBacktestMetrics(panelRows, sigCol, {
      strictness,
      retCol: "ret_t1o_to_t2c",
      frictionCost,
      clipStopLoss: -0.06,
      excludeUntradableT1: true,
    }),
    strictT1oUnclipped: auditBacktestMetrics(panelRows, sigCol, {
      strictness,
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
  const concurrency = 6;
  let cursor = 0;

  async function fetchBatchText(batch: string[]): Promise<string | null> {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const res = await fetch(`https://qt.gtimg.cn/q=${batch.join(",")}`, {
          headers: { "User-Agent": "Mozilla/5.0" },
          cache: "no-store",
          signal: AbortSignal.timeout(8000),
        });
        if (!res.ok) {
          if (attempt < 2) {
            await new Promise((r) => setTimeout(r, 250 * Math.pow(2.4, attempt)));
            continue;
          }
          return null;
        }
        return gbkDecoder.decode(await res.arrayBuffer());
      } catch {
        if (attempt < 2) {
          await new Promise((r) => setTimeout(r, 250 * Math.pow(2.4, attempt)));
        }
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

/**
 * 动态熔断风控纯函数（解耦信号与仓位）：
 * 1. 动态跌停占比红线：非ST跌停占比 >= 1.5% 且全市场中位数 <= -3.0% -> Level 2（系统性恐慌，建议总仓位 0%）
 * 2. 新增「Level 1.5 结构性分化」：全市场上涨占比 < 20% 但存在 >= 3 个行业 10 日新高家数达标时，
 *    不触发全市场清仓，提示「主线抱团试错（建议总仓位 ≤ 20%）」
 * 3. 全市场上涨占比 < 20% 且达标行业 < 3 个 -> Level 2（无主线普跌，建议总仓位 0%）
 * 4. 跌停占比 >= 0.8% 或上涨占比 < 30% 或中位数 <= -1.2% -> Level 1（情绪偏弱警戒，建议总仓位 ≤ 40%）
 * 注：任何熔断级别下均不再强行清空合规标的池，仅通过顶部与卡片风控降级徽章提示控仓。
 */
export function evaluateMarketCircuitBreaker(input: {
  totalCatalog: number;
  totalActiveNonSt: number;
  upCount: number;
  downCount: number;
  upRatioPct: number;
  medianReturnPct: number;
  limitUpCount: number;
  limitDownCount: number;
  totalTurnoverBillion: number;
  resonantIndustryCount: number;
}): MarketCircuitSnapshot {
  const limitDownRatioPct =
    input.totalActiveNonSt > 0
      ? round2((input.limitDownCount / input.totalActiveNonSt) * 100)
      : 0;
  const resonantCount = Math.max(0, Math.round(input.resonantIndustryCount));

  let level: CircuitBreakerLevel = 0;
  let circuitStatusLabel = "Level 0 · 情绪正常";
  let positionCapPct = 80;
  let positionAdvice = "市场宽度正常，可按单票计划与板块共振纪律正常执行";
  const reasons: string[] = [];

  const hitDynamicCrash = limitDownRatioPct >= 1.5 && input.medianReturnPct <= -3.0;
  const hitLowBreadth = input.upRatioPct < 20;

  if (hitDynamicCrash) {
    level = 2;
    circuitStatusLabel = "Level 2 · 系统性风险降级";
    positionCapPct = 0;
    positionAdvice = "系统性恐慌降级（建议总仓位 0%，标的仅作结构观察与复盘，严禁逆势追高）";
    reasons.push(
      `非ST跌停占比 ${limitDownRatioPct.toFixed(2)}%（${input.limitDownCount}家 ≥ 1.5%动态红线）且中位数 ${input.medianReturnPct.toFixed(2)}%（≤ -3.0%）`
    );
  } else if (hitLowBreadth && resonantCount >= 3) {
    level = 1.5;
    circuitStatusLabel = "Level 1.5 · 结构性分化";
    positionCapPct = 20;
    positionAdvice = "主线抱团试错（建议总仓位 ≤ 20%，仅聚焦高共振主线核心标杆、快进快出）";
    reasons.push(
      `全市场上涨占比 ${input.upRatioPct.toFixed(1)}%（<20%），但存在 ${resonantCount} 个行业 10 日新高家数达标（≥3），判定为结构性分化主线抱团`
    );
  } else if (hitLowBreadth) {
    level = 2;
    circuitStatusLabel = "Level 2 · 普跌无主线降级";
    positionCapPct = 0;
    positionAdvice = "全市场普跌且缺乏主线共振（建议总仓位 0%，标的仅列研究复盘）";
    reasons.push(
      `全市场上涨占比仅 ${input.upRatioPct.toFixed(1)}%（<20%），且 10 日新高共振达标行业仅 ${resonantCount} 个（<3）`
    );
  } else if (
    limitDownRatioPct >= 0.8 ||
    input.upRatioPct < 30 ||
    input.medianReturnPct <= -1.2
  ) {
    level = 1;
    circuitStatusLabel = "Level 1 · 情绪偏弱警戒";
    positionCapPct = 40;
    positionAdvice = "情绪偏弱警戒（建议总仓位 ≤ 40%，严格精选高分共振标的、严控追高）";
    reasons.push(
      `情绪偏弱（上涨占比 ${input.upRatioPct.toFixed(1)}% / 中位数 ${input.medianReturnPct.toFixed(2)}% / 跌停占比 ${limitDownRatioPct.toFixed(2)}%）`
    );
  }

  return {
    totalCatalog: input.totalCatalog,
    totalActiveNonSt: input.totalActiveNonSt,
    upCount: input.upCount,
    downCount: input.downCount,
    upRatioPct: input.upRatioPct,
    medianReturnPct: input.medianReturnPct,
    limitUpCount: input.limitUpCount,
    limitDownCount: input.limitDownCount,
    limitDownRatioPct,
    resonantIndustryCount: resonantCount,
    totalTurnoverBillion: input.totalTurnoverBillion,
    circuitBreakerLevel: level,
    circuitStatusLabel,
    positionCapPct,
    positionAdvice,
    breakerReason:
      reasons.length > 0
        ? reasons.join("；")
        : `全市场 ${input.totalActiveNonSt} 只非ST标的情绪正常（上涨占比 ${input.upRatioPct.toFixed(1)}%，中位数 ${input.medianReturnPct.toFixed(2)}%，跌停占比 ${limitDownRatioPct.toFixed(2)}%）`,
  };
}

function computeMarketCircuitFromQuotes(
  quotes: Map<string, QuickQuote>,
  totalCatalog: number,
  resonantIndustryCount = 0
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

  return evaluateMarketCircuitBreaker({
    totalCatalog,
    totalActiveNonSt,
    upCount,
    downCount,
    upRatioPct,
    medianReturnPct,
    limitUpCount,
    limitDownCount,
    totalTurnoverBillion,
    resonantIndustryCount,
  });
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

export function buildCardCircuitRiskBadge(
  marketCircuit: MarketCircuitSnapshot
): CardCircuitRiskBadge {
  const lvl = marketCircuit.circuitBreakerLevel;
  if (lvl === 2) {
    return {
      level: 2,
      label: "L2 风控降级 · 建议 0% 仓",
      positionCapPct: 0,
      degraded: true,
    };
  }
  if (lvl === 1.5) {
    return {
      level: 1.5,
      label: "L1.5 结构分化 · 抱团试错 ≤20%",
      positionCapPct: 20,
      degraded: true,
    };
  }
  if (lvl === 1) {
    return {
      level: 1,
      label: "L1 情绪警戒 · 控仓 ≤40%",
      positionCapPct: 40,
      degraded: true,
    };
  }
  return {
    level: 0,
    label: "L0 情绪正常 · 正常执行",
    positionCapPct: marketCircuit.positionCapPct ?? 80,
    degraded: false,
  };
}

/**
 * 生成结构化交易锚点（买入区间/追高上限/-6%硬止损与结构止损/分批止盈位/盈亏比/持有周期）
 * 严格防护零值与 NaN，确保任意异常输入均输出有限有效价格与正盈亏比。
 */
export function buildNewHighCardTradePlan(
  row: EnrichedSignalRow,
  plan: LiveNewHighSignalCard["plan"]
): NewHighCardTradePlan {
  const close = Number.isFinite(row.close) && row.close > 0 ? row.close : 1;
  const is20cm = row.board === "CYB" || row.board === "KCB" || row.board === "BSE";
  const atrRef =
    row.atr3 !== null && Number.isFinite(row.atr3) && row.atr3 > 0
      ? row.atr3
      : close * (is20cm ? 0.045 : 0.03);
  const ma10 =
    row.ma10 !== null && Number.isFinite(row.ma10) && row.ma10 > 0 ? row.ma10 : null;

  // 1. 预期买入价格区间 + 放弃追高上限
  const rawBuyLow = Math.max(
    ma10 !== null ? ma10 * 1.005 : close * 0.965,
    close - atrRef * 0.45,
    close * (is20cm ? 0.97 : 0.98)
  );
  const buyZoneLow = round2(Math.min(close, Math.max(close * 0.95, rawBuyLow)));
  const buyZoneHigh = round2(close * (is20cm ? 1.025 : 1.018));
  const chaseAbortGapPct = is20cm ? 4.5 : 3.5;
  const chaseAbortPrice = round2(close * (1 + chaseAbortGapPct / 100));

  // 2. -6% 硬止损 + MA10 结构止损（取较保守且合理落在 [-6%, -2.5%] 的生效止损位）
  const hardStopLossPrice = round2(close * 0.94);
  const rawStructStop =
    ma10 !== null && ma10 >= close * 0.945 && ma10 <= close * 0.98
      ? round2(ma10 * 0.995)
      : hardStopLossPrice;
  const structuralStopLossPrice = round2(
    Math.max(hardStopLossPrice, Math.min(round2(close * 0.975), rawStructStop))
  );
  const stopLossPrice = structuralStopLossPrice;
  const stopLossPct = round2(((stopLossPrice - close) / close) * 100);

  // 3. 分批止盈位（第一减半锁利位 + 主止盈目标位）
  const partialMult = plan === "plan3" || plan === "both" ? (is20cm ? 1.10 : 1.08) : is20cm ? 1.085 : 1.07;
  const targetMult = plan === "plan3" || plan === "both" ? (is20cm ? 1.18 : 1.14) : is20cm ? 1.15 : 1.12;
  const takeProfitPartialPrice = round2(close * partialMult);
  const takeProfitPartialPct = round2((partialMult - 1) * 100);
  const takeProfitTargetPrice = round2(close * targetMult);
  const takeProfitTargetPct = round2((targetMult - 1) * 100);

  const riskDenom = Math.max(0.015, (close - stopLossPrice) / close);
  const rewardNum = Math.max(0.01, (takeProfitTargetPrice - close) / close);
  const payoffRatio = round2(rewardNum / riskDenom);

  // 4. 持有周期
  let holdingHorizon = "T+1~T+2 超短博弈";
  let holdingHorizonNote = "次日竞价承接偏强择机持有，冲高分批兑现，转弱不恋战";
  if (plan === "both") {
    holdingHorizon = "T+1~T+5 主升波段";
    holdingHorizonNote = "双策略共振标的：T+1 冲高减半锁利，剩余底仓沿 5 日/10 日均线博弈主升";
  } else if (plan === "plan3") {
    holdingHorizon = "T+2~T+5 波段趋势";
    holdingHorizonNote = "二阶新高反包穿透后易走趋势延续，不破 MA10 支撑线可滚动持有";
  } else if (plan === "resonance_leader") {
    holdingHorizon = "T+2~T+5 主线趋势";
    holdingHorizonNote = "高共振行业核心标杆，紧跟板块 10 日新高家数与龙头接力节奏";
  }

  return {
    buyZoneLow,
    buyZoneHigh,
    chaseAbortPrice,
    chaseAbortGapPct,
    hardStopLossPrice,
    structuralStopLossPrice,
    stopLossPrice,
    stopLossPct,
    takeProfitPartialPrice,
    takeProfitPartialPct,
    takeProfitTargetPrice,
    takeProfitTargetPct,
    payoffRatio,
    holdingHorizon,
    holdingHorizonNote,
  };
}

/**
 * 生成结构化投研逻辑（推荐原因 / 炒作逻辑 / 预期差 / 存在的风险）
 * 定性字段基于行业共振与真实行情特征生成结构化占位数据，并标记 `source: "rule_template", editable: true`，
 * 预留后续无缝接入 AI 总结或前端手动编辑覆盖。
 */
export function buildNewHighCardResearchThesis(params: {
  row: EnrichedSignalRow;
  plan: LiveNewHighSignalCard["plan"];
  compositeScore: number;
  strictness: StrategyStrictness;
  industryPeerSampleCount: number;
  industryLeaderNames?: string[];
  marketCircuit: MarketCircuitSnapshot;
  riskStatus: RiskAuditStatus;
  riskCheckedAt: string;
  riskEvents: RiskAnnouncementHit[];
  failClosedReason?: string;
}): NewHighQualitativeThesis {
  const { row, plan, compositeScore, strictness, marketCircuit } = params;
  const macroTheme = resolveMacroThemeKey(row.industry);
  const strictLabel = STRICTNESS_CONFIG[strictness].shortLabel;
  const atrTxt =
    row.atrCompressionRatio !== null && Number.isFinite(row.atrCompressionRatio)
      ? row.atrCompressionRatio.toFixed(2)
      : "--";
  const ovnTxt = `${(row.overnight3dSum ?? 0) >= 0 ? "+" : ""}${((row.overnight3dSum ?? 0) * 100).toFixed(2)}%`;
  const excTxt =
    row.excessRet10d !== null && Number.isFinite(row.excessRet10d)
      ? `${row.excessRet10d >= 0 ? "+" : ""}${(row.excessRet10d * 100).toFixed(2)}%`
      : "--";
  const volTxt =
    row.volumeRatio5d !== null && Number.isFinite(row.volumeRatio5d)
      ? `${row.volumeRatio5d.toFixed(2)}x`
      : "--";
  const bodyTxt =
    row.bodyRatio !== null && Number.isFinite(row.bodyRatio)
      ? `${(row.bodyRatio * 100).toFixed(0)}%`
      : "--";

  // 1. 推荐原因（命中量化因子与共振评分）
  const reasonParts: string[] = [
    `[${strictLabel}模式 · 综合评分 ${compositeScore}/100]`,
  ];
  if (plan === "plan2" || plan === "both") {
    reasonParts.push(
      `方案二命中：10日新高锚定，ATR3/ATR10=${atrTxt}，3日隔夜溢价 ${ovnTxt}，10日跑赢行业 ${excTxt}，量比 ${volTxt}`
    );
  }
  if (plan === "plan3" || plan === "both") {
    reasonParts.push(
      `方案三二阶新高：前期放量唤醒→缩量守MA10→今日3日新高穿透，实体占比 ${bodyTxt}，换手 ${row.turnoverRate.toFixed(1)}%`
    );
  }
  if (plan === "resonance_leader") {
    reasonParts.push(
      `高共振行业核心标杆：创10日新高且成交额 ${(row.amount / 1e8).toFixed(2)} 亿，10日超额 ${excTxt}，量比 ${volTxt}`
    );
  }
  reasonParts.push(
    row.industryNewHigh10dCount >= INDUSTRY_RESONANCE_MIN_COUNT
      ? `板块共振达标：「${row.industry}」当日 ${row.industryNewHigh10dCount} 家创10日新高（≥3）`
      : `单股观察：「${row.industry}」当日 ${row.industryNewHigh10dCount} 家创10日新高（暂未满3家共振）`
  );

  // 2. 炒作逻辑（行业共振与核心驱动题材）
  const indRetTxt =
    row.industryRet10d !== null && Number.isFinite(row.industryRet10d)
      ? `近10日行业均收益 ${row.industryRet10d >= 0 ? "+" : ""}${(row.industryRet10d * 100).toFixed(1)}%`
      : "行业资金活跃度提升";
  const peersTxt =
    params.industryLeaderNames && params.industryLeaderNames.length > 0
      ? `，同板块标杆联动（${params.industryLeaderNames.slice(0, 3).join(" / ")}）`
      : "";
  const hypeLogic = `归属「${macroTheme} → ${row.industry}」方向，当前细分行业共有 ${row.industryNewHigh10dCount}/${params.industryPeerSampleCount} 只活跃样本创 10 日新高（${indRetTxt}${peersTxt}）；个股成交额 ${(row.amount / 1e8).toFixed(2)} 亿元、流通市值 ${(row.circMv / 1e8).toFixed(0)} 亿元，具备板块主线容量与资金辨识度。`;

  // 3. 预期差（市场未充分定价的增量信息/微观结构逻辑）
  const gapNotes: string[] = [];
  if (row.atrCompressionRatio !== null && row.atrCompressionRatio < 0.85) {
    gapNotes.push(
      `突破前波动率收敛至 ATR3/ATR10=${atrTxt}，筹码经过充分换手锁仓后首次放量向上突破，市场尚未进入一致加速阶段`
    );
  }
  if ((row.overnight3dSum ?? 0) > 0.005) {
    gapNotes.push(
      `连续 3 日集合竞价隔夜溢价累计 ${ovnTxt}，反映主力/机构隔夜定价意愿强于盘中散户情绪`
    );
  }
  if ((row.excessRet10d ?? 0) > 0.03) {
    gapNotes.push(
      `近 10 日显著跑赢「${row.industry}」行业均值 ${excTxt}，存在个股基本面/订单或细分卡位的特质 Alpha 预期差`
    );
  }
  if (row.wakeInWindow && row.healthyPullback) {
    gapNotes.push(
      `前期放量长阳唤醒后缩量回踩不破 MA10，洗盘出清浮筹后再度反包，二次启动往往强于首次脉冲`
    );
  }
  if (gapNotes.length === 0) {
    gapNotes.push(
      `在「${row.industry}」主线轮动中率先站上 10 日新高，日内涨幅 ${(row.pctChg * 100).toFixed(2)}% 未达极端过热，存在情绪补涨与资金接力预期差`
    );
  }

  // 4. 存在的风险（技术面抛压、板块退潮及 P0-1 公告核验提示）
  const riskNotes: string[] = [];
  if (row.turnoverRate >= 22) {
    riskNotes.push(`高换手分歧风险：当日换手率 ${row.turnoverRate.toFixed(1)}%，警惕次日获利盘集中兑现`);
  } else if (row.pctChg >= 0.07) {
    riskNotes.push(`短期追高风险：当日涨幅 +${(row.pctChg * 100).toFixed(2)}%，次日高开超放弃追高上限严禁追单`);
  } else {
    riskNotes.push("技术面抛压：新高突破若次日缩量滞涨或跌破 MA10/结构止损位，需防范假突破回撤");
  }
  if (row.industryNewHigh10dCount < INDUSTRY_RESONANCE_MIN_COUNT) {
    riskNotes.push(`板块退潮/孤军风险：「${row.industry}」仅 ${row.industryNewHigh10dCount} 家创10日新高，缺乏同业梯队掩护`);
  } else {
    riskNotes.push(`板块退潮风险：若「${row.industry}」次日核心标杆分歧掉队，需果断降仓防守`);
  }
  if (marketCircuit.circuitBreakerLevel >= 1.5) {
    riskNotes.push(
      `大盘风控降级：当前处于 ${marketCircuit.circuitStatusLabel}（建议总仓位 ≤ ${marketCircuit.positionCapPct}%）`
    );
  }
  if (params.riskStatus === "verified_clean") {
    riskNotes.push("P0-1 公告核验：近 30 日双源法定公告核验无雷（仍需盘前复查突发晚间公告）");
  } else {
    riskNotes.push(
      `P0-1 公告硬拦截：${params.failClosedReason ?? "存在法定公告风险或风控源不可用，严禁实盘介入"}`
    );
  }

  return {
    recommendReason: reasonParts.join("；"),
    hypeLogic,
    expectationGap: gapNotes.join("；"),
    riskFactors: riskNotes.join("；"),
    source: "rule_template",
    editable: true,
  };
}

function buildSignalReasons(
  row: EnrichedSignalRow,
  plan: LiveNewHighSignalCard["plan"],
  strictness: StrategyStrictness,
  compositeScore: number
): string[] {
  const reasons: string[] = [];
  const strictLabel = STRICTNESS_CONFIG[strictness].shortLabel;
  if (plan === "plan2" || plan === "both") {
    reasons.push(
      `方案二命中（${strictLabel}模式 · ${row.plan2Score ?? compositeScore}分）：收盘价 ¥${row.close.toFixed(2)} 创10日新高，突破前 ATR3(t-1)/ATR10(t-1)=${row.atrCompressionRatio?.toFixed(2) ?? "--"}`
    );
    reasons.push(
      `隔夜与特质强弱：近3日隔夜对数收益 ${(row.overnight3dSum ?? 0) >= 0 ? "+" : ""}${((row.overnight3dSum ?? 0) * 100).toFixed(2)}%，日内对数收益 ${(row.intradayRet ?? 0) >= 0 ? "+" : ""}${((row.intradayRet ?? 0) * 100).toFixed(2)}%，10日跑赢「${row.industry}」${(row.excessRet10d ?? 0) >= 0 ? "+" : ""}${((row.excessRet10d ?? 0) * 100).toFixed(2)}%，量比 ${row.volumeRatio5d?.toFixed(2) ?? "--"}x`
    );
  }
  if (plan === "plan3" || plan === "both") {
    reasons.push(
      `方案三二阶新高命中（${strictLabel}模式 · ${row.plan3Score ?? compositeScore}分）：前期放量唤醒→缩量回踩守住MA10→今日3日新高反包穿透10日高点`
    );
    reasons.push(
      `二阶点火质量：当日涨幅 +${(row.pctChg * 100).toFixed(2)}%，实体占比 ${((row.bodyRatio ?? 0) * 100).toFixed(0)}%，换手率 ${row.turnoverRate.toFixed(2)}%，二次放量转一致`
    );
  }
  if (plan === "resonance_leader") {
    reasons.push(
      `高共振行业核心标杆（综合分 ${compositeScore}）：「${row.industry}」当日 ${row.industryNewHigh10dCount} 家创10日新高，个股成交 ${(row.amount / 1e8).toFixed(2)} 亿领涨领跑`
    );
  }
  if (row.industryNewHigh10dCount >= INDUSTRY_RESONANCE_MIN_COUNT) {
    reasons.push(
      `板块共振达标：「${row.industry}」当日创 10 日新高 ${row.industryNewHigh10dCount} 家（≥3家共振约束）`
    );
  } else {
    reasons.push(
      `未达板块共振约束：「${row.industry}」当日仅 ${row.industryNewHigh10dCount} 家创 10 日新高（<3家），列单股观察池`
    );
  }
  return reasons;
}

/**
 * 实时 T0 信号分层归类纯函数（V2.3 熔断与选股解耦版）：
 * - P0-1 法定公告排雷严格保持 Fail-Closed：任何 risk_vetoed / source_unavailable 标的强制进入 riskVetoedSignals；
 * - 熔断解耦铁律：无论全市场处于 Level 0 / 1 / 1.5 / 2，均不再强行清空合规筛选列表，
 *   而是在每张标的卡片上挂接 `circuitRiskBadge` 风控降级徽章与仓位上限提示；
 * - 同步生成 8 大结构化交易锚点与投研逻辑字段，并支持高共振行业核心标杆入池展示。
 */
export function classifyNewHighLiveSignals(params: {
  t0SignalRows: EnrichedSignalRow[];
  t0ResonanceLeaderRows?: EnrichedSignalRow[];
  strictness?: StrategyStrictness;
  riskMap: Map<string, StockRiskAuditResult>;
  riskCheckedAt: string;
  indSummaryMap: Map<
    string,
    {
      samplePeerCount: number;
      leaders?: Array<{ code: string; name: string; pctChgPct: number; amountBillion: number }>;
    }
  >;
  marketCircuit: MarketCircuitSnapshot;
}): {
  formalPlan2Signals: LiveNewHighSignalCard[];
  formalPlan3Signals: LiveNewHighSignalCard[];
  resonanceLeaderSignals: LiveNewHighSignalCard[];
  nearMissSingleStockSignals: LiveNewHighSignalCard[];
  riskVetoedSignals: LiveNewHighSignalCard[];
} {
  const strictness: StrategyStrictness = params.strictness ?? "standard";
  const formalPlan2Signals: LiveNewHighSignalCard[] = [];
  const formalPlan3Signals: LiveNewHighSignalCard[] = [];
  const resonanceLeaderSignals: LiveNewHighSignalCard[] = [];
  const nearMissSingleStockSignals: LiveNewHighSignalCard[] = [];
  const riskVetoedSignals: LiveNewHighSignalCard[] = [];
  const circuitRiskBadge = buildCardCircuitRiskBadge(params.marketCircuit);

  const buildCard = (
    r: EnrichedSignalRow,
    plan: LiveNewHighSignalCard["plan"]
  ): LiveNewHighSignalCard => {
    const plan2Score = r.plan2Score ?? computePlan2WeightedScore({
      close: r.close,
      close10Prev: r.close10Prev,
      high10Prev: r.high10Prev,
      atrCompressionRatio: r.atrCompressionRatio,
      overnight3dSum: r.overnight3dSum,
      intradayRet: r.intradayRet,
      excessRet10d: r.excessRet10d,
      volumeRatio5d: r.volumeRatio5d,
    });
    const plan3Score = r.plan3Score ?? 0;

    let compositeScore = 0;
    if (plan === "both") {
      compositeScore = Math.min(100, Math.round(Math.max(plan2Score, plan3Score) + 4));
    } else if (plan === "plan2") {
      compositeScore = plan2Score;
    } else if (plan === "plan3") {
      compositeScore = plan3Score;
    } else {
      // 高共振行业核心标杆：结合主策略最高分 + 板块共振深度
      const resBonus = Math.min(18, r.industryNewHigh10dCount * 4);
      const excBonus =
        r.excessRet10d !== null && r.excessRet10d > 0
          ? Math.min(12, Math.round(r.excessRet10d * 150))
          : 0;
      compositeScore = Math.min(
        96,
        Math.max(66, Math.round(Math.max(plan2Score, plan3Score) * 0.72 + resBonus + excBonus))
      );
    }

    const planLabel =
      plan === "both"
        ? "方案二 + 方案三双共振"
        : plan === "plan2"
        ? "方案二 · 隔夜强势×波动压缩×特质新高"
        : plan === "plan3"
        ? "方案三 · 二阶新高（唤醒→缩量洗盘→反包穿透）"
        : "高共振行业核心标杆";

    const risk = params.riskMap.get(r.tsCode);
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
    // 解耦核心：仅 P0-1 公告风险拦截至 risk_vetoed，绝不因大盘熔断清空 formal 筛选列表！
    const poolStatus: LiveNewHighSignalCard["poolStatus"] =
      riskStatus !== "verified_clean"
        ? "risk_vetoed"
        : passedResonance
        ? "formal"
        : "near_miss_no_resonance";

    const triggerReasons = buildSignalReasons(r, plan, strictness, compositeScore);
    if (circuitRiskBadge.degraded && riskStatus === "verified_clean") {
      triggerReasons.unshift(
        `【${circuitRiskBadge.label}】${params.marketCircuit.positionAdvice}`
      );
    }

    const indSummary = params.indSummaryMap.get(r.industry);
    const industryPeerSampleCount = indSummary?.samplePeerCount ?? 1;
    const industryLeaderNames = (indSummary?.leaders ?? [])
      .filter((l) => l.code !== r.tsCode)
      .map((l) => l.name);

    const scoreBreakdown =
      plan === "both"
        ? `方案二 ${plan2Score}分 + 方案三 ${plan3Score}分 + 双共振加权`
        : plan === "plan2"
        ? `方案二加权 ${plan2Score}/100（ATR压缩/隔夜/超额/量比）`
        : plan === "plan3"
        ? `方案三加权 ${plan3Score}/100（唤醒/缩量回踩/实体/换手）`
        : `行业共振标杆 ${compositeScore}/100（同业10日新高 ${r.industryNewHigh10dCount} 家）`;

    const tradePlan = buildNewHighCardTradePlan(r, plan);
    const researchThesis = buildNewHighCardResearchThesis({
      row: r,
      plan,
      compositeScore,
      strictness,
      industryPeerSampleCount,
      industryLeaderNames,
      marketCircuit: params.marketCircuit,
      riskStatus,
      riskCheckedAt: risk?.riskCheckedAt ?? params.riskCheckedAt,
      riskEvents: risk?.riskEvents ?? [],
      failClosedReason,
    });

    return {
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
      compositeScore,
      plan2Score,
      plan3Score,
      scoreBreakdown,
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
      industryPeerSampleCount,
      riskStatus,
      riskCheckedAt: risk?.riskCheckedAt ?? params.riskCheckedAt,
      riskEvents: risk?.riskEvents ?? [],
      failClosedReason,
      triggerReasons,
      circuitRiskBadge,
      tradePlan,
      researchThesis,
    };
  };

  const seenStrategyCodes = new Set<string>();
  for (const r of params.t0SignalRows) {
    const m2 = isRowMatchedByStrictness(r, "sig_plan2", strictness);
    const m3 = isRowMatchedByStrictness(r, "sig_plan3", strictness);
    if (!m2 && !m3) continue;
    seenStrategyCodes.add(r.tsCode);

    const plan: LiveNewHighSignalCard["plan"] = m2 && m3 ? "both" : m2 ? "plan2" : "plan3";
    const card = buildCard(r, plan);

    if (card.poolStatus === "risk_vetoed") {
      riskVetoedSignals.push(card);
    } else if (card.poolStatus === "near_miss_no_resonance") {
      nearMissSingleStockSignals.push(card);
    } else {
      if (plan === "plan2" || plan === "both") formalPlan2Signals.push(card);
      if (plan === "plan3" || plan === "both") formalPlan3Signals.push(card);
    }
  }

  // 高共振行业核心标杆（排除已命中策略二/三的重复代码，必须同样通过 P0-1 公告核验！）
  for (const r of params.t0ResonanceLeaderRows ?? []) {
    if (seenStrategyCodes.has(r.tsCode)) continue;
    if (r.industryNewHigh10dCount < INDUSTRY_RESONANCE_MIN_COUNT) continue;
    const card = buildCard(r, "resonance_leader");
    if (card.poolStatus === "risk_vetoed") {
      riskVetoedSignals.push(card);
    } else {
      resonanceLeaderSignals.push(card);
    }
  }

  const byScoreDesc = (a: LiveNewHighSignalCard, b: LiveNewHighSignalCard) => {
    if (b.compositeScore !== a.compositeScore) return b.compositeScore - a.compositeScore;
    if (b.industryNewHigh10dCount !== a.industryNewHigh10dCount) {
      return b.industryNewHigh10dCount - a.industryNewHigh10dCount;
    }
    return b.amountBillion - a.amountBillion;
  };

  formalPlan2Signals.sort(byScoreDesc);
  formalPlan3Signals.sort(byScoreDesc);
  resonanceLeaderSignals.sort(byScoreDesc);
  nearMissSingleStockSignals.sort(byScoreDesc);
  riskVetoedSignals.sort(byScoreDesc);

  return {
    formalPlan2Signals,
    formalPlan3Signals,
    resonanceLeaderSignals,
    nearMissSingleStockSignals,
    riskVetoedSignals,
  };
}

function buildFunnelsForStrictness(
  panelRows: EnrichedSignalRow[],
  strictness: StrategyStrictness
): {
  plan2Funnel: FunnelStep[];
  plan3Funnel: FunnelStep[];
  plan2AllSingleCnt: number;
  plan2ResonanceCnt: number;
} {
  let baseValidCnt = 0;
  let p2Close10Cnt = 0;
  let p2High10AnchorCnt = 0;
  let p2AtrOrScoreGateCnt = 0;
  let p2AllSingleCnt = 0;
  let p2ResonanceCnt = 0;

  let p3WakeWinCnt = 0;
  let p3PullbackCnt = 0;
  let p3BreakoutCnt = 0;
  let p3AllSingleCnt = 0;
  let p3ResonanceCnt = 0;

  const minScore = STRICTNESS_CONFIG[strictness].minScore;

  for (const r of panelRows) {
    if (!r.baseValid) continue;
    baseValidCnt += 1;

    if (r.close10Prev !== null && r.close > r.close10Prev) {
      p2Close10Cnt += 1;
      const anchorMult = strictness === "strict" ? 0.98 : strictness === "standard" ? 0.97 : 0.955;
      if (r.high10Prev !== null && r.close >= anchorMult * r.high10Prev) {
        p2High10AnchorCnt += 1;
        const passMid =
          strictness === "strict"
            ? r.atrCompressionRatio !== null && r.atrCompressionRatio < 0.75
            : (r.plan2Score ?? 0) >= minScore;
        if (passMid) {
          p2AtrOrScoreGateCnt += 1;
        }
        if (isRowMatchedByStrictness(r, "sig_plan2", strictness)) {
          p2AllSingleCnt += 1;
          if (r.industryNewHigh10dCount >= INDUSTRY_RESONANCE_MIN_COUNT) {
            p2ResonanceCnt += 1;
          }
        }
      }
    }

    const wakeOk = strictness === "loose" ? Boolean(r.wakeInWindowLoose) : r.wakeInWindow;
    if (wakeOk) {
      p3WakeWinCnt += 1;
      const pullOk =
        strictness === "loose"
          ? r.healthyPullback || (r.ma10 !== null && r.close >= r.ma10 * 0.99)
          : r.healthyPullback;
      if (pullOk) {
        p3PullbackCnt += 1;
        const p3Anchor = strictness === "strict" ? 0.99 : strictness === "standard" ? 0.97 : 0.95;
        if (
          r.high3Prev !== null &&
          r.high10Prev !== null &&
          r.close > r.high3Prev &&
          r.close >= p3Anchor * r.high10Prev
        ) {
          p3BreakoutCnt += 1;
          if (isRowMatchedByStrictness(r, "sig_plan3", strictness)) {
            p3AllSingleCnt += 1;
            if (r.industryNewHigh10dCount >= INDUSTRY_RESONANCE_MIN_COUNT) {
              p3ResonanceCnt += 1;
            }
          }
        }
      }
    }
  }

  const plan2Funnel: FunnelStep[] = [
    { step: "全量面板观测数", count: panelRows.length },
    { step: "基础门 base_valid（非ST/次新≥60/额≥3亿/流值≤300亿/非一字）", count: baseValidCnt },
    { step: "+ 收盘创10日新高 (close > close_10_prev)", count: p2Close10Cnt },
    {
      step:
        strictness === "strict"
          ? "+ 站稳10日高点锚定区 (≥0.98×high10)"
          : strictness === "standard"
          ? "+ 站稳10日高点锚定区 (≥0.97×high10)"
          : "+ 逼近10日高点锚定区 (≥0.955×high10)",
      count: p2High10AnchorCnt,
    },
    {
      step:
        strictness === "strict"
          ? "+ 突破前硬过滤 ATR3(t-1)/ATR10(t-1) < 0.75（严格 shift(1)）"
          : `+ 方案二加权综合评分 ≥ ${minScore} 分（ATR压缩转为20分权重项）`,
      count: p2AtrOrScoreGateCnt,
    },
    {
      step: `+ 单股方案二命中（${STRICTNESS_CONFIG[strictness].shortLabel}模式）`,
      count: p2AllSingleCnt,
    },
    { step: "+ 截面板块共振（同行业10日新高 ≥ 3家）", count: p2ResonanceCnt },
  ];

  const plan3Funnel: FunnelStep[] = [
    { step: "基础门 base_valid", count: baseValidCnt },
    {
      step:
        strictness === "loose"
          ? "+ t-5~t-1 存在放量唤醒日（宽松窗口）"
          : "+ t-4~t-2 存在放量长阳唤醒日 (wake_in_window)",
      count: p3WakeWinCnt,
    },
    {
      step:
        strictness === "loose"
          ? "+ 缩量洗盘或站稳MA10支撑"
          : "+ 昨日缩量≤75%且守住MA10 (healthy_pullback)",
      count: p3PullbackCnt,
    },
    { step: "+ 创3日新高并穿透/逼近10日高点", count: p3BreakoutCnt },
    {
      step:
        strictness === "strict"
          ? "+ 硬过滤：涨幅≥3% & 实体≥55% & 换手6~28% & 二次放量"
          : `+ 方案三加权综合评分 ≥ ${minScore} 分（实体占比/换手率改为加权评分项）`,
      count: p3AllSingleCnt,
    },
    { step: "+ 截面板块共振（同行业10日新高 ≥ 3家）", count: p3ResonanceCnt },
  ];

  return {
    plan2Funnel,
    plan3Funnel,
    plan2AllSingleCnt: p2AllSingleCnt,
    plan2ResonanceCnt: p2ResonanceCnt,
  };
}

/**
 * 预留接口：探测并读取 Supabase 全市场历史滚动快照（>= 1 年，250+ 交易日）
 * 表名约定：`public.new_high_daily_panel_snapshots`（按 trade_date, symbol 滚动落库），
 * 当表未部署或尚无满 1 年快照时，优雅回退至当前实时拉取的高流动性面板并透出透明状态说明。
 */
async function probeSupabaseRollingHistoryMeta(params: {
  actualTradingDays: number;
  actualStockCoverage: number;
  historySource?: "auto" | "live" | "supabase";
}): Promise<SupabaseRollingHistoryMeta> {
  const configured = isSupabaseServerPersistenceConfigured();
  const tableName = "new_high_daily_panel_snapshots" as const;

  if (configured && params.historySource === "supabase") {
    try {
      const probe = await supabaseRestSelect<{ trade_date?: string }>(
        tableName,
        "select=trade_date&order=trade_date.desc&limit=1"
      );
      if (Array.isArray(probe) && probe.length > 0) {
        return {
          source: "supabase_rolling_1y",
          tableName,
          configured: true,
          available: true,
          targetLookbackDays: 250,
          actualTradingDays: params.actualTradingDays,
          actualStockCoverage: params.actualStockCoverage,
          note: `已探测到 Supabase 历史滚动快照表 ${tableName}，支持接入全市场 ≥1 年（250+ 交易日）全样本审计。`,
        };
      }
    } catch {
      // 表尚未创建或无数据，透明降级至实时面板
    }
  }

  return {
    source: "live_panel_fallback",
    tableName,
    configured,
    available: false,
    targetLookbackDays: 250,
    actualTradingDays: params.actualTradingDays,
    actualStockCoverage: params.actualStockCoverage,
    note: configured
      ? `当前使用实时高流动性截面（${params.actualStockCoverage} 股 × ${params.actualTradingDays} 交易日）；已预留 Supabase 滚动历史快照接口（表 ${tableName}，目标 ≥250 交易日 / 1 年全市场覆盖），落库后传 ?historySource=supabase 即可无缝切换。`
      : `当前使用实时高流动性截面（${params.actualStockCoverage} 股 × ${params.actualTradingDays} 交易日）；待配置 Supabase 并定时写入 ${tableName}（≥1年全市场滚动快照）后即可解除前端面板样本数限制。`,
  };
}

export function projectNewHighReportForStrictness(
  report: NewHighAuditReport,
  strictness: StrategyStrictness
): NewHighAuditReport {
  const snap = report.byStrictness[strictness];
  if (!snap) return report;
  return {
    ...report,
    activeStrictness: strictness,
    backtestAudit: {
      ...report.backtestAudit,
      plan2: snap.plan2,
      plan3: snap.plan3,
      plan2Funnel: snap.plan2Funnel,
      plan3Funnel: snap.plan3Funnel,
    },
    formalPlan2Signals: snap.formalPlan2Signals,
    formalPlan3Signals: snap.formalPlan3Signals,
    resonanceLeaderSignals: snap.resonanceLeaderSignals,
    nearMissSingleStockSignals: snap.nearMissSingleStockSignals,
    riskVetoedSignals: snap.riskVetoedSignals,
  };
}

/**
 * 执行完整的全市场 3/7/10 日新高异构扫描 + 105 日截面 T+1 净期望审计 + P0-1 Fail-Closed 实时排雷
 * - 默认宽松度：`standard`（加权评分 ≥ 70 分），单次扫描预计算 `strict` / `standard` / `loose` 三档快照以实现前端零延迟切换。
 */
export async function runNewHighHeteroScan(options?: {
  force?: boolean;
  strictness?: StrategyStrictness;
  historySource?: "auto" | "live" | "supabase";
  maxKlineStocks?: number;
  lookbackTradingDays?: number;
}): Promise<NewHighAuditReport> {
  const force = Boolean(options?.force);
  const strictness: StrategyStrictness = options?.strictness ?? "standard";
  const nowMs = Date.now();
  if (!force && latestReportCache && latestReportCache.expiresAtMs > nowMs) {
    return projectNewHighReportForStrictness(latestReportCache.report, strictness);
  }

  const startedAt = Date.now();
  const maxKlineStocks = Math.max(120, Math.min(360, options?.maxKlineStocks ?? 280));
  const lookbackTradingDays = Math.max(45, Math.min(120, options?.lookbackTradingDays ?? 105));

  // 1. 加载 5,225 只沪深 A 股基础代码 + 官方 128 细分行业与 IPO 上市日期映射
  const { catalog, industryMap } = await loadCatalogAndIndustryMap();

  // 2. 全市场 5,225 股极速实时快照（覆盖率不足时 Fail-Fast，防止残缺样本误判市场宽度）
  const quotes = await fetchAllMarketQuickQuotes(catalog);
  const minQuotesRequired = Math.max(100, Math.floor(catalog.length * 0.5));
  if (quotes.size < minQuotesRequired) {
    throw new Error(
      `全市场实时行情源（qt.gtimg.cn）响应异常，仅获取到 ${quotes.size}/${catalog.length} 只行情（低于 50% 最低门控），请稍后重试`
    );
  }
  const baseMarketCircuit = computeMarketCircuitFromQuotes(quotes, catalog.length, 0);

  // 统一北京时间日期（严格 h23，无 UTC 漂移）
  const todayIso = getBeijingDateStr();

  // 3. 构造【零漏检实时候选 + 无方向偏误行业同业样本池】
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

      // T0 无漏检预筛选（覆盖标准与宽松模式候选）：
      const intradayRet =
        q.openPrice > 0 && q.latestPrice > 0 ? Math.log(q.latestPrice / q.openPrice) : 0;
      const bodyRatio =
        (q.latestPrice - q.openPrice) / (q.highPrice - q.lowPrice + 1e-8);
      const couldBePlan2 =
        q.latestPrice >= 10.0 && intradayRet > 0.002 && intradayRet < 0.095;
      const couldBePlan3 =
        q.changePct >= 2.0 &&
        bodyRatio >= 0.30 &&
        q.turnoverRatePct >= 3.5 &&
        q.turnoverRatePct <= 35.0;

      if (couldBePlan2 || couldBePlan3) {
        t0StrictPriority.set(q.code, q);
        activeIndustries.add(industry);
      }
    }
  }

  // 3b) 补充无方向偏误的同行业高流动性同业（无论当日涨跌！确保 industry_ret_10d 与 ind_counts >= 3 真实且无方向偏差）
  const selectedQuotes = new Map<string, QuickQuote>(t0StrictPriority);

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

  const sortedBaseByTurnover = [...baseEligibleQuotes].sort(
    (a, b) => b.quote.amountYuan - a.quote.amountYuan
  );
  for (const item of sortedBaseByTurnover) {
    if (selectedQuotes.size >= maxKlineStocks) break;
    if (!selectedQuotes.has(item.quote.code)) {
      selectedQuotes.set(item.quote.code, item.quote);
    }
  }

  // 4. 并发拉取面板前复权日线（24 并发）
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

  // 5. 构建完整截面信号面板（零前视偏差，含三档评分与命中标记）
  const panelRows = buildCrossSectionalSignalPanel(stockInputs);

  const dateCounts = new Map<string, number>();
  for (const r of panelRows) {
    dateCounts.set(r.tradeDate, (dateCounts.get(r.tradeDate) ?? 0) + 1);
  }
  const sortedDates = Array.from(dateCounts.keys()).sort();
  const asOfDate = sortedDates.length > 0 ? sortedDates[sortedDates.length - 1] : todayIso;
  const sampleStartDate = sortedDates.length > 0 ? sortedDates[0] : null;
  const sampleEndDate = sortedDates.length > 0 ? sortedDates[sortedDates.length - 1] : null;

  // 6. 提取 T0（最新交易日）截面行业共振榜，并以真实达标行业数完成动态熔断（含 Level 1.5 结构性分化）判定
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
    if (isRowMatchedByStrictness(r, "sig_plan2", "standard")) cur.plan2Count += 1;
    if (isRowMatchedByStrictness(r, "sig_plan3", "standard")) cur.plan3Count += 1;
    indSummaryMap.set(r.industry, cur);
  }

  const allIndustrySummaries: IndustryResonanceSummary[] = Array.from(indSummaryMap.entries())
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
    });

  const resonantIndustryCount = allIndustrySummaries.filter((x) => x.passedResonanceGate).length;
  const industryResonanceTop = allIndustrySummaries.slice(0, 15);

  // 使用真实 10 日新高共振达标行业数完成动态熔断判定（含 Level 1.5 结构性分化）
  const marketCircuit = evaluateMarketCircuitBreaker({
    totalCatalog: baseMarketCircuit.totalCatalog,
    totalActiveNonSt: baseMarketCircuit.totalActiveNonSt,
    upCount: baseMarketCircuit.upCount,
    downCount: baseMarketCircuit.downCount,
    upRatioPct: baseMarketCircuit.upRatioPct,
    medianReturnPct: baseMarketCircuit.medianReturnPct,
    limitUpCount: baseMarketCircuit.limitUpCount,
    limitDownCount: baseMarketCircuit.limitDownCount,
    totalTurnoverBillion: baseMarketCircuit.totalTurnoverBillion,
    resonantIndustryCount,
  });

  // 7. 汇集 T0 全部策略候选（覆盖严格/标准/宽松三档）+ 高共振行业核心标杆，统一执行 P0-1 Fail-Closed 排雷
  const t0AllStrategyCandidates = t0Rows
    .filter(
      (r) =>
        r.sigPlan2 ||
        r.sigPlan3 ||
        r.sigPlan2Standard ||
        r.sigPlan3Standard ||
        r.sigPlan2Loose ||
        r.sigPlan3Loose
    )
    .sort((a, b) => {
      const aRes = a.industryNewHigh10dCount >= INDUSTRY_RESONANCE_MIN_COUNT ? 1 : 0;
      const bRes = b.industryNewHigh10dCount >= INDUSTRY_RESONANCE_MIN_COUNT ? 1 : 0;
      if (bRes !== aRes) return bRes - aRes;
      const aScore = Math.max(a.plan2Score ?? 0, a.plan3Score ?? 0);
      const bScore = Math.max(b.plan2Score ?? 0, b.plan3Score ?? 0);
      if (bScore !== aScore) return bScore - aScore;
      return (b.excessRet10d ?? 0) - (a.excessRet10d ?? 0);
    })
    .slice(0, 56);

  // 高共振行业核心标杆：每个达标行业最多取 2 只创 10 日新高且满足 baseValid 的核心领涨股（按成交额与超额排序）
  const t0ResonanceLeaderRows: EnrichedSignalRow[] = [];
  const leaderPerIndCount = new Map<string, number>();
  const sortedT0Leaders = t0Rows
    .filter(
      (r) =>
        r.baseValid &&
        r.isNewHigh10d &&
        r.industryNewHigh10dCount >= INDUSTRY_RESONANCE_MIN_COUNT
    )
    .sort((a, b) => {
      if (b.industryNewHigh10dCount !== a.industryNewHigh10dCount) {
        return b.industryNewHigh10dCount - a.industryNewHigh10dCount;
      }
      return b.amount - a.amount;
    });
  for (const r of sortedT0Leaders) {
    if (t0ResonanceLeaderRows.length >= 16) break;
    const cnt = leaderPerIndCount.get(r.industry) ?? 0;
    if (cnt >= 2) continue;
    leaderPerIndCount.set(r.industry, cnt + 1);
    t0ResonanceLeaderRows.push(r);
  }

  const riskAuditCodeSet = new Set<string>();
  for (const r of t0AllStrategyCandidates) riskAuditCodeSet.add(r.tsCode);
  for (const r of t0ResonanceLeaderRows) riskAuditCodeSet.add(r.tsCode);
  const riskAuditCodes = Array.from(riskAuditCodeSet).slice(0, 64);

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

  // 8. 一次性构建三档宽松度（strict / standard / loose）的回测审计、漏斗与实时标的池
  const modes: StrategyStrictness[] = ["strict", "standard", "loose"];
  const byStrictness = {} as Record<StrategyStrictness, StrictnessModeSnapshot>;
  let strictShift1MatchCount = 0;
  let strictShift1ResonanceCount = 0;

  for (const mode of modes) {
    const plan2Bundle = buildPlanAuditBundle(panelRows, "sig_plan2", DEFAULT_FRICTION_COST, mode);
    const plan3Bundle = buildPlanAuditBundle(panelRows, "sig_plan3", DEFAULT_FRICTION_COST, mode);
    const funnels = buildFunnelsForStrictness(panelRows, mode);
    if (mode === "strict") {
      strictShift1MatchCount = funnels.plan2AllSingleCnt;
      strictShift1ResonanceCount = funnels.plan2ResonanceCnt;
    }

    const classified = classifyNewHighLiveSignals({
      t0SignalRows: t0AllStrategyCandidates,
      t0ResonanceLeaderRows,
      strictness: mode,
      riskMap,
      riskCheckedAt,
      indSummaryMap,
      marketCircuit,
    });

    byStrictness[mode] = {
      strictness: mode,
      label: STRICTNESS_CONFIG[mode].label,
      minScore: STRICTNESS_CONFIG[mode].minScore,
      plan2: plan2Bundle,
      plan3: plan3Bundle,
      plan2Funnel: funnels.plan2Funnel,
      plan3Funnel: funnels.plan3Funnel,
      formalPlan2Signals: classified.formalPlan2Signals,
      formalPlan3Signals: classified.formalPlan3Signals,
      resonanceLeaderSignals: classified.resonanceLeaderSignals,
      nearMissSingleStockSignals: classified.nearMissSingleStockSignals,
      riskVetoedSignals: classified.riskVetoedSignals,
    };
  }

  const overallRiskStatus: "verified" | "partial_degraded" | "unavailable" =
    riskAuditCodes.length === 0
      ? "verified"
      : sourceUnavailableCount === 0
      ? "verified"
      : sourceUnavailableCount < riskAuditCodes.length
      ? "partial_degraded"
      : "unavailable";

  const rollingHistoryMeta = await probeSupabaseRollingHistoryMeta({
    actualTradingDays: sortedDates.length,
    actualStockCoverage: stockInputs.length,
    historySource: options?.historySource,
  });

  const dataGaps: string[] = [
    rollingHistoryMeta.note,
    "历史事件排雷边界：实时 T0 信号与高共振核心标杆均已强制通过 P0-1 近 30 日巨潮/东财双源法定公告 Fail-Closed 核验；历史回测 K 线无法免费逐日回溯历史公告时点。",
    "执行口径差异警示：模板默认 `ret_t0c_to_t1c`（T日收盘买→T+1收盘卖）需在 14:55 盘尾发单；本模块已同步展示严格次日竞价 `ret_t1o_to_t2c`（剔除 T+1 一字涨停不可买）与不截断跳空口径对照。",
    "定性投研说明：标的卡片中的「炒作逻辑 / 预期差 / 存在的风险」默认由行业共振与真实行情特征模板生成，已预留 `researchThesis.source` 与前端手动编辑草稿接口，后续可无缝接入 AI 研报总结。",
  ];

  if (marketCircuit.circuitBreakerLevel === 1.5) {
    dataGaps.unshift(
      `【Level 1.5 结构性分化】${marketCircuit.breakerReason}。已解耦风控与选股：保留标的池并挂接降级徽章，建议主线抱团试错总仓位 ≤ 20%。`
    );
  } else if (marketCircuit.circuitBreakerLevel === 2) {
    dataGaps.unshift(
      `【Level 2 系统性风控降级】${marketCircuit.breakerReason}。已解耦风控与选股：不再清空筛选列表，但在顶部与卡片挂接降级徽章（建议总仓位 0%，仅作复盘研究）。`
    );
  }

  const activeSnap = byStrictness[strictness];
  const baseReport: NewHighAuditReport = {
    generatedAt: new Date().toISOString(),
    asOfDate,
    scanDurationMs: Date.now() - startedAt,
    activeStrictness: strictness,
    rollingHistoryMeta,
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
      plan2: activeSnap.plan2,
      plan3: activeSnap.plan3,
      plan2Funnel: activeSnap.plan2Funnel,
      plan3Funnel: activeSnap.plan3Funnel,
      plan2Shift1AtrMatchCount: strictShift1MatchCount,
      plan2Shift1AtrWithResonanceCount: strictShift1ResonanceCount,
    },
    byStrictness,
    industryResonanceTop,
    formalPlan2Signals: activeSnap.formalPlan2Signals,
    formalPlan3Signals: activeSnap.formalPlan3Signals,
    resonanceLeaderSignals: activeSnap.resonanceLeaderSignals,
    nearMissSingleStockSignals: activeSnap.nearMissSingleStockSignals,
    riskVetoedSignals: activeSnap.riskVetoedSignals,
    dataSources: [
      "腾讯财经全市场 5,225 股实时快照（qt.gtimg.cn）",
      "腾讯财经前复权日线 + 换手率 + 成交额（proxy.finance.qq.com newfqkline qfq）",
      `东方财富官方 128 细分行业与 IPO 上市日期映射（5,225/5,225，更新于 ${industryMap.updatedAt.slice(0, 10)}）`,
      "P0-1 巨潮资讯 + 东方财富双源法定公告 30 日 Fail-Closed 风控守卫",
      `Supabase 滚动历史快照预留接口（表 ${rollingHistoryMeta.tableName}，目标 ≥250 交易日 / 1 年全市场）`,
    ],
    dataGaps,
  };

  if (stockInputs.length > 0) {
    latestReportCache = {
      report: baseReport,
      expiresAtMs: Date.now() + REPORT_CACHE_TTL_MS,
    };
  }
  return baseReport;
}
