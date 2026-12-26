/**
 * 晴盘 · 样本外实盘追踪、扣费净收益（Net EV）与策略自动淘汰核心引擎
 *
 * 设计原则与量化红线：
 * 1. 严禁 Mock 数据与前/后复权事后数据伪造收益：所有建仓、涨跌停校验、平仓均基于交易所真实「不复权」日线行情。
 * 2. 严禁幸存者偏差与停牌错位：使用上证指数（sh000001）真实开市日期序列对齐 T+1 / T+2 / T+5；
 *    缺失、停牌、一字涨停、退市或尚未开盘数据显式标记为 BUY_BLOCKED / UNTRADABLE / DATA_MISSING，绝不静默丢弃或用 0 填充。
 * 3. 交易摩擦透明可配置：双边佣金、最低 5 元佣金折算（或纯比例）、卖出单边印花税与双边滑点全部抽离为可配置常量。
 * 4. 策略间重合度惩罚：计算同日跨策略 Jaccard 相似度与重合率，超过 60% 触发 HIGH_OVERLAP_WARNING 并在建议权重中施加降权惩罚。
 * 5. 自动降权与淘汰（Auto-Elimination）：严格按样本数 N、Net EV、连续负期望及胜率/盈亏比恶化条件输出 ACTIVE / WATCH / DISABLED。
 */

import { SYSTEM_META } from "./catalog";
import type {
  LiveRecommendationItem,
  MultiSystemRecommendationsResponse,
} from "./recommendation-engine";
import { getBoardLimitMultipliers } from "./oos-tracker";
import type { SystemId } from "./types";

// ============================================================================
// 一、顶部可配置常量（交易摩擦、入场口径、重合度阈值与策略淘汰门槛）
// ============================================================================

export type EntryPriceMode = "open" | "vwap";
export type CommissionCalcMode = "min_5_yuan" | "proportional";
export type ExitDeferPolicy = "limit_or_suspended" | "limit_down_or_suspended";
export type PrimaryEvalHorizon = "t5" | "t1";

export interface TradingFrictionConfig {
  /** 佣金费率：默认双边各万分之 2.5（0.00025） */
  commissionRateEachSide: number;
  /** 单笔最低佣金（元）：A 股券商常规为 5 元 */
  commissionMinYuan: number;
  /**
   * 佣金核算模式：
   * - "min_5_yuan"：假设单笔模拟建仓金额为 simulatedOrderNotionalYuan（默认 50,000 元），
   *   实际单边佣金率 = max(commissionRateEachSide, commissionMinYuan / simulatedOrderNotionalYuan)。
   *   当建仓金额 >= 20,000 元时（5 / 20000 = 0.00025），自动等价于万 2.5；小额仓位自动体现最低 5 元摩擦。
   * - "proportional"：纯按比例近似（每边固定 commissionRateEachSide）。
   */
  commissionMode: CommissionCalcMode;
  /** 单笔模拟建仓名义金额（元），仅在 commissionMode = "min_5_yuan" 时用于折算最低 5 元佣金 */
  simulatedOrderNotionalYuan: number;
  /** 印花税费率：卖出单边千分之 0.5（0.0005，2023-08 减半后 A 股现行标准） */
  stampDutySellRate: number;
  /** 默认双边滑点估算：各千分之 1.5（0.0015） */
  slippageRateEachSide: number;
  /** 是否按 T0 日成交额分级微调滑点（高流动大盘降滑点、低流动小盘加滑点） */
  enableLiquiditySlippageAdjust: boolean;
  /** 流动性分级滑点（仅 enableLiquiditySlippageAdjust = true 时生效） */
  liquiditySlippageTiers: {
    /** 日成交额 >= 10 亿元时的单边滑点 */
    highLiquidityRate: number;
    /** 日成交额 3~10 亿元时的单边滑点 */
    mediumLiquidityRate: number;
    /** 日成交额 < 3 亿元时的单边滑点 */
    lowLiquidityRate: number;
  };
}

export interface AutoEliminationConfig {
  /** 进入 ACTIVE 的最低有效已结算样本数 */
  activeMinSamples: number;
  /** 进入 DISABLED 的最低有效已结算样本数 */
  disabledMinSamples: number;
  /** WATCH 观察区间的 Net EV 下界（默认 -0.3% = -0.003；[-0.3%, 0%] 归入 WATCH） */
  watchNetEvFloor: number;
  /** 连续负期望判定所需的滚动子窗口段数（默认连续 2 个时间子段均 Net EV < 0） */
  consecutiveNegativeSegments: number;
  /** 胜率严重恶化阈值（默认 < 35%） */
  severeLowWinRate: number;
  /** 盈亏比严重恶化阈值（默认 < 0.70） */
  severeLowPayoffRatio: number;
  /** 策略间历史平均重合度告警阈值（默认 > 0.60 触发 HIGH_OVERLAP_WARNING） */
  highOverlapThreshold: number;
  /** 触发 HIGH_OVERLAP_WARNING 时对建议权重施加的惩罚乘数 */
  highOverlapWeightPenalty: number;
  /** 单策略建议权重硬上限 */
  maxSingleStrategyWeight: number;
}

export interface CalibratorConfig {
  entryPriceMode: EntryPriceMode;
  exitDeferPolicy: ExitDeferPolicy;
  primaryEvalHorizon: PrimaryEvalHorizon;
  friction: TradingFrictionConfig;
  elimination: AutoEliminationConfig;
}

export const DEFAULT_TRADING_FRICTION_CONFIG: TradingFrictionConfig = {
  commissionRateEachSide: 0.00025, // 万分之 2.5（双边）
  commissionMinYuan: 5, // 最低 5 元
  commissionMode: "min_5_yuan", // 默认按 50,000 元模拟仓位折算最低 5 元佣金（>=2 万元即等价万 2.5）
  simulatedOrderNotionalYuan: 50_000,
  stampDutySellRate: 0.0005, // 卖出单边千分之 0.5
  slippageRateEachSide: 0.0015, // 双边各千分之 1.5
  enableLiquiditySlippageAdjust: false,
  liquiditySlippageTiers: {
    highLiquidityRate: 0.001, // >= 10 亿：单边 0.10%
    mediumLiquidityRate: 0.0015, // 3~10 亿：单边 0.15%
    lowLiquidityRate: 0.0022, // < 3 亿：单边 0.22%
  },
};

export const DEFAULT_AUTO_ELIMINATION_CONFIG: AutoEliminationConfig = {
  activeMinSamples: 15,
  disabledMinSamples: 20,
  watchNetEvFloor: -0.003, // -0.3%
  consecutiveNegativeSegments: 2,
  severeLowWinRate: 0.35, // 35%
  severeLowPayoffRatio: 0.7, // 0.70
  highOverlapThreshold: 0.6, // 60%
  highOverlapWeightPenalty: 0.75,
  maxSingleStrategyWeight: 0.5,
};

export const DEFAULT_CALIBRATOR_CONFIG: CalibratorConfig = {
  entryPriceMode: "open",
  exitDeferPolicy: "limit_or_suspended",
  primaryEvalHorizon: "t5",
  friction: DEFAULT_TRADING_FRICTION_CONFIG,
  elimination: DEFAULT_AUTO_ELIMINATION_CONFIG,
};

export const ALL_STRATEGY_IDS: SystemId[] = [
  "short-term",
  "value-reval",
  "ai-industry",
  "chinext-20cm",
];

// ============================================================================
// 二、数据结构定义
// ============================================================================

export type SnapshotSlot = "18:00" | "21:00" | "manual";

export interface DailyScanSnapshotDbRow {
  id: string;
  scan_date: string;
  slot: SnapshotSlot;
  trigger_type: "scheduled" | "manual";
  source_kind: string;
  total_recommended: number;
  payload_json: MultiSystemRecommendationsResponse;
  saved_at: string;
}

/** 从 daily_scan_snapshots 中展开后的单条策略-标的扫描记录 */
export interface ExtractedScanPick {
  snapshotRowId: string;
  scanDate: string; // T（YYYY-MM-DD）
  slot: SnapshotSlot;
  strategyId: SystemId;
  strategyTitle: string;
  symbol: string; // 如 300454.SZ
  stockName: string;
  board: string; // MAIN_SH / MAIN_SZ / CYB / KCB / BSE
  boardLabel: string;
  matchedModel: string;
  pool: string;
  score: number | null;
  t0CloseSnapshot: number | null;
  t0TurnoverYuan: number | null;
  isRiskRevoked: boolean;
  isWatchCandidate: boolean;
  riskAuditSummary: string | null;
}

/** 不复权日线行情记录（严禁混入前复权或后复权价格） */
export interface UnadjustedDailyBar {
  date: string; // YYYY-MM-DD
  open: number;
  high: number;
  low: number;
  close: number;
  /** 成交量（股） */
  volume: number;
  /** 成交额（元），缺失时为 null */
  turnover: number | null;
  /** 数据来源标识 */
  source: "hithink_fuyao" | "tencent_bfq" | "custom";
}

export type TradabilityStatus =
  | "TRADABLE"
  | "BUY_BLOCKED"
  | "UNTRADABLE"
  | "DATA_MISSING";

export type ExitResolutionStatus =
  | "SETTLED"
  | "SETTLED_DEFERRED"
  | "PENDING_FUTURE"
  | "UNTRADABLE_TRAPPED"
  | "NOT_APPLICABLE";

export interface TradeFrictionBreakdown {
  buyCommissionRate: number;
  sellCommissionRate: number;
  stampDutySellRate: number;
  buySlippageRate: number;
  sellSlippageRate: number;
  roundTripCostBps: number;
}

/** 单条扫描记录的完整样本外追踪与净收益核算结果 */
export interface OosTradeAuditRecord {
  snapshotRowId: string;
  scanDate: string; // T
  slot: SnapshotSlot;
  strategyId: SystemId;
  strategyTitle: string;
  symbol: string;
  stockName: string;
  board: string;
  matchedModel: string;
  pool: string;
  score: number | null;
  isWatchCandidate: boolean;

  /** T 日实际收盘（用于推导 T+1 理论涨跌停价） */
  t0RefClose: number | null;
  t0TurnoverYuan: number | null;

  /** T+1 真实行情与可交易性 */
  t1ExpectedDate: string | null;
  t1TradeDate: string | null;
  t1Open: number | null;
  t1High: number | null;
  t1Low: number | null;
  t1Close: number | null;
  t1Vwap: number | null;
  t1Volume: number | null;
  t1LimitUpPrice: number | null;
  t1LimitDownPrice: number | null;
  isT1Suspended: boolean;
  isT1OneWordLimitUp: boolean;

  /** 可交易性最终标签（绝不静默丢弃或用 0 填充） */
  tradabilityStatus: TradabilityStatus;
  statusReason: string;
  entryPriceMode: EntryPriceMode;
  entryPrice: number | null;

  /** 交易摩擦明细 */
  friction: TradeFrictionBreakdown;

  /** T+1 收盘核算（注：A 股 T+1 交收，T+1 收盘供同日盯市/假设扣费参考） */
  t1GrossReturn: number | null;
  t1NetReturn: number | null;

  /** T+2 收盘核算（A 股最早合法次日卖出参考） */
  t2ExpectedDate: string | null;
  t2TradeDate: string | null;
  t2Close: number | null;
  t2GrossReturn: number | null;
  t2NetReturn: number | null;

  /** T+5 收盘核算（若遇涨跌停/停牌自动顺延至首个可卖出日） */
  t5ExpectedDate: string | null;
  t5ExitDate: string | null;
  t5ExitPrice: number | null;
  t5ExitStatus: ExitResolutionStatus;
  t5DeferredDays: number;
  t5DeferReasons: string[];
  t5GrossReturn: number | null;
  t5NetReturn: number | null;

  /** 5 日持有窗口盘中最大不利波动 MAE（相对 entryPrice） */
  mae5dReturn: number | null;
  dataSource: string | null;
}

export interface EquityCurvePoint {
  date: string;
  tradeCount: number;
  avgNetReturn: number;
  cumulativeNav: number;
  drawdownFromPeak: number;
}

export type StrategyLifecycleStatus = "ACTIVE" | "WATCH" | "DISABLED";

export interface StrategyOosMetrics {
  strategyId: SystemId;
  strategyTitle: string;
  /** 样本分布 */
  totalSignals: number;
  tradableCount: number;
  buyBlockedCount: number;
  untradableCount: number;
  dataMissingCount: number;
  /** 不可成交率 = buyBlockedCount / (tradableCount + buyBlockedCount) */
  buyBlockedRate: number | null;
  /** T+1 口径指标（可成交且 T+1 有效） */
  t1SettledCount: number;
  t1WinRate: number | null;
  t1AvgGrossReturn: number | null;
  t1NetEv: number | null;
  /** T+5 口径指标（可成交且 T+5/顺延合法退出完成） */
  t5SettledCount: number;
  t5PendingCount: number;
  t5TrappedCount: number;
  t5WinRate: number | null;
  t5AvgGrossReturn: number | null;
  t5NetEv: number | null;
  /** 主评估窗口（默认 T+5，可通过 --eval-horizon 切换）核心指标 */
  primaryHorizon: PrimaryEvalHorizon;
  effectiveSamples: number;
  winCount: number;
  lossCount: number;
  winRate: number | null;
  avgWin: number | null;
  avgLoss: number | null;
  /** 盈亏比 = avgWin / |avgLoss| */
  payoffRatio: number | null;
  /** 单笔平均净期望值（Net EV，小数形式如 0.0125 = +1.25%） */
  netEv: number | null;
  /** 单笔最大回撤（最差单笔扣费净收益率，负数表示亏损） */
  maxSingleDrawdown: number | null;
  /** 累计净值曲线最大回撤（峰谷回撤，负数表示回撤） */
  equityCurveMaxDrawdown: number | null;
  /** 期末累计净值（初始 1.0000） */
  finalNav: number;
  equityCurve: EquityCurvePoint[];
  /** 是否存在连续负期望（按时间分段连续段 Net EV < 0） */
  consecutiveNegativeEv: boolean;
  /** 重合度告警与降权惩罚 */
  hasHighOverlapWarning: boolean;
  overlapWarningPeers: string[];
  /** 自动淘汰判定与建议权重 */
  status: StrategyLifecycleStatus;
  statusReason: string;
  suggestedWeight: number;
}

export interface StrategyPairOverlap {
  strategyA: SystemId;
  strategyB: SystemId;
  comparedDays: number;
  coActiveDays: number;
  avgJaccard: number;
  maxJaccard: number;
  avgOverlapRate: number;
  sharedPickInstances: number;
  sampleSharedSymbols: string[];
  warning: "HIGH_OVERLAP_WARNING" | "OK";
}

export interface OosCalibrationReport {
  generatedAt: string;
  auditDate: string;
  windowStart: string;
  windowEnd: string;
  latestMarketTradingDate: string | null;
  slotPolicy: string;
  config: CalibratorConfig;
  snapshotRowsLoaded: number;
  totalExtractedSignals: number;
  strategyMetrics: StrategyOosMetrics[];
  overlapMatrix: StrategyPairOverlap[];
  highOverlapWarnings: StrategyPairOverlap[];
  tradeRecords: OosTradeAuditRecord[];
  warnings: string[];
}

// ============================================================================
// 三、基础数学与 A 股涨跌停/板块辅助函数
// ============================================================================

export function roundHalfUp2(value: number): number {
  return Math.floor(value * 100 + 0.5) / 100;
}

export function round4(value: number): number {
  return Math.round(value * 10000) / 10000;
}

export function round6(value: number): number {
  return Math.round(value * 1000000) / 1000000;
}

export function inferBoardCodeFromItem(boardLabel: string | undefined, symbol: string): string {
  const label = (boardLabel ?? "").trim();
  const sym = symbol.trim().toUpperCase();
  const digits = sym.replace(/\D/g, "");
  if (label.includes("北交所") || sym.endsWith(".BJ") || digits.startsWith("920") || digits.startsWith("8") || digits.startsWith("4")) {
    return "BSE";
  }
  if (label.includes("科创板") || digits.startsWith("688") || digits.startsWith("689")) {
    return "KCB";
  }
  if (label.includes("创业板") || digits.startsWith("300") || digits.startsWith("301")) {
    return "CYB";
  }
  if (sym.endsWith(".SH") || digits.startsWith("6")) {
    return "MAIN_SH";
  }
  return "MAIN_SZ";
}

export function computeLimitPrices(
  prevClose: number | null,
  board: string,
  symbol: string,
  stockName?: string
): { limitUpPrice: number | null; limitDownPrice: number | null } {
  if (prevClose === null || !Number.isFinite(prevClose) || prevClose <= 0) {
    return { limitUpPrice: null, limitDownPrice: null };
  }
  const { limitUpMult, limitDownMult } = getBoardLimitMultipliers(board, symbol, stockName);
  return {
    limitUpPrice: roundHalfUp2(prevClose * limitUpMult),
    limitDownPrice: roundHalfUp2(prevClose * limitDownMult),
  };
}

export function computeBarVwap(bar: UnadjustedDailyBar): number | null {
  if (
    bar.turnover !== null &&
    Number.isFinite(bar.turnover) &&
    bar.turnover > 0 &&
    Number.isFinite(bar.volume) &&
    bar.volume > 0
  ) {
    const vwap = bar.turnover / bar.volume;
    // 校验真实成交均价应处于当日 [low, high] 合理范围（允许 1% 极端精度容差）
    if (
      Number.isFinite(vwap) &&
      vwap > 0 &&
      bar.low > 0 &&
      bar.high > 0 &&
      vwap >= bar.low * 0.99 &&
      vwap <= bar.high * 1.01
    ) {
      return round4(vwap);
    }
  }
  // 无成交额字段时退化为典型四价均值 (O+H+L+C)/4
  if (
    Number.isFinite(bar.open) &&
    Number.isFinite(bar.high) &&
    Number.isFinite(bar.low) &&
    Number.isFinite(bar.close) &&
    bar.open > 0 &&
    bar.high > 0 &&
    bar.low > 0 &&
    bar.close > 0
  ) {
    return round4((bar.open + bar.high + bar.low + bar.close) / 4);
  }
  return null;
}

// ============================================================================
// 四、从 daily_scan_snapshots 展开策略推荐标的（含主槽位去重）
// ============================================================================

const SLOT_PRIORITY: Record<SnapshotSlot, number> = {
  "21:00": 3,
  "18:00": 2,
  manual: 1,
};

export function selectSnapshotRowsBySlotPolicy(
  rows: DailyScanSnapshotDbRow[],
  slotPolicy: "primary" | SnapshotSlot | "all" = "primary"
): DailyScanSnapshotDbRow[] {
  const validRows = rows.filter(
    (r) =>
      r &&
      typeof r.scan_date === "string" &&
      /^\d{4}-\d{2}-\d{2}/.test(r.scan_date) &&
      r.payload_json &&
      typeof r.payload_json === "object"
  );

  if (slotPolicy === "all") {
    return [...validRows].sort((a, b) =>
      a.scan_date !== b.scan_date
        ? a.scan_date < b.scan_date
          ? -1
          : 1
        : (SLOT_PRIORITY[b.slot] ?? 0) - (SLOT_PRIORITY[a.slot] ?? 0)
    );
  }

  if (slotPolicy !== "primary") {
    return validRows
      .filter((r) => r.slot === slotPolicy)
      .sort((a, b) => (a.scan_date < b.scan_date ? -1 : 1));
  }

  // primary 模式：同一 scan_date 仅取优先级最高的主场次（21:00 > 18:00 > manual），防同日重扫重复计样
  const bestByDate = new Map<string, DailyScanSnapshotDbRow>();
  for (const row of validRows) {
    const dateKey = row.scan_date.slice(0, 10);
    const existing = bestByDate.get(dateKey);
    if (!existing) {
      bestByDate.set(dateKey, row);
      continue;
    }
    const curPrio = SLOT_PRIORITY[row.slot] ?? 0;
    const prevPrio = SLOT_PRIORITY[existing.slot] ?? 0;
    if (curPrio > prevPrio || (curPrio === prevPrio && row.saved_at > existing.saved_at)) {
      bestByDate.set(dateKey, row);
    }
  }

  return Array.from(bestByDate.entries())
    .sort((a, b) => (a[0] < b[0] ? -1 : 1))
    .map(([, row]) => row);
}

export function extractScanPicksFromSnapshotRows(
  rows: DailyScanSnapshotDbRow[],
  options?: {
    slotPolicy?: "primary" | SnapshotSlot | "all";
    includeWatchCandidates?: boolean;
  }
): { selectedRows: DailyScanSnapshotDbRow[]; picks: ExtractedScanPick[] } {
  const selectedRows = selectSnapshotRowsBySlotPolicy(rows, options?.slotPolicy ?? "primary");
  const includeWatch = options?.includeWatchCandidates ?? false;
  const picks: ExtractedScanPick[] = [];
  const seenKeys = new Set<string>();

  for (const row of selectedRows) {
    const scanDate = row.scan_date.slice(0, 10);
    const groups = row.payload_json?.groups;
    if (!groups || typeof groups !== "object") continue;

    for (const strategyId of ALL_STRATEGY_IDS) {
      const grp = groups[strategyId];
      if (!grp) continue;
      const strategyTitle = grp.title || SYSTEM_META[strategyId].shortTitle;

      const appendItems = (items: LiveRecommendationItem[] | undefined, isWatch: boolean) => {
        if (!Array.isArray(items)) return;
        for (const item of items) {
          const rawCode = String(item?.code ?? "").trim().toUpperCase();
          if (!rawCode || !/^\d{6}\.(SH|SZ|BJ)$/.test(rawCode)) continue;

          const dedupKey = `${scanDate}::${row.slot}::${strategyId}::${rawCode}::${isWatch ? "w" : "f"}`;
          if (seenKeys.has(dedupKey)) continue;
          seenKeys.add(dedupKey);

          const isRiskRevoked =
            item.tradePlanRevoked === true ||
            item.pool === "eliminated" ||
            item.riskSourceStatus === "risk_vetoed" ||
            item.positionRiskFactor === 0;

          const turnoverBillion =
            typeof item.turnoverAmountBillion === "number" &&
            Number.isFinite(item.turnoverAmountBillion) &&
            item.turnoverAmountBillion > 0
              ? item.turnoverAmountBillion
              : null;

          picks.push({
            snapshotRowId: row.id,
            scanDate,
            slot: row.slot,
            strategyId,
            strategyTitle,
            symbol: rawCode,
            stockName: String(item.name ?? rawCode).trim(),
            board: inferBoardCodeFromItem(item.boardLabel, rawCode),
            boardLabel: String(item.boardLabel ?? "").trim(),
            matchedModel: String(item.matchedModel ?? "").trim(),
            pool: String(item.pool ?? "formal"),
            score:
              typeof item.score === "number" && Number.isFinite(item.score) ? item.score : null,
            t0CloseSnapshot:
              typeof item.latestClose === "number" &&
              Number.isFinite(item.latestClose) &&
              item.latestClose > 0
                ? item.latestClose
                : null,
            t0TurnoverYuan: turnoverBillion !== null ? turnoverBillion * 1e8 : null,
            isRiskRevoked,
            isWatchCandidate: isWatch,
            riskAuditSummary: item.riskAuditSummary ?? null,
          });
        }
      };

      appendItems(grp.items, false);
      if (includeWatch) {
        appendItems(grp.watchItems, true);
      }
    }
  }

  return { selectedRows, picks };
}

// ============================================================================
// 五、真实交易摩擦成本与扣费净收益核心计算
// ============================================================================

export function resolveTradeFriction(
  config: TradingFrictionConfig,
  t0TurnoverYuan: number | null
): TradeFrictionBreakdown {
  const notional =
    Number.isFinite(config.simulatedOrderNotionalYuan) && config.simulatedOrderNotionalYuan > 0
      ? config.simulatedOrderNotionalYuan
      : 50_000;

  const effectiveCommissionRate =
    config.commissionMode === "min_5_yuan"
      ? Math.max(config.commissionRateEachSide, config.commissionMinYuan / notional)
      : config.commissionRateEachSide;

  let slippage = config.slippageRateEachSide;
  if (config.enableLiquiditySlippageAdjust && t0TurnoverYuan !== null && Number.isFinite(t0TurnoverYuan)) {
    if (t0TurnoverYuan >= 1e9) {
      slippage = config.liquiditySlippageTiers.highLiquidityRate;
    } else if (t0TurnoverYuan >= 3e8) {
      slippage = config.liquiditySlippageTiers.mediumLiquidityRate;
    } else {
      slippage = config.liquiditySlippageTiers.lowLiquidityRate;
    }
  }

  const buyCommissionRate = round6(effectiveCommissionRate);
  const sellCommissionRate = round6(effectiveCommissionRate);
  const stampDutySellRate = round6(config.stampDutySellRate);
  const buySlippageRate = round6(slippage);
  const sellSlippageRate = round6(slippage);

  const roundTripCostBps = round4(
    (buyCommissionRate +
      sellCommissionRate +
      stampDutySellRate +
      buySlippageRate +
      sellSlippageRate) *
      10_000
  );

  return {
    buyCommissionRate,
    sellCommissionRate,
    stampDutySellRate,
    buySlippageRate,
    sellSlippageRate,
    roundTripCostBps,
  };
}

/**
 * 精确乘性摩擦扣费收益率：
 * - 买入成本价 = entryPrice * (1 + buySlippage) * (1 + buyCommission)
 * - 卖出净到手 = exitPrice * (1 - sellSlippage) * (1 - sellCommission - stampDutySell)
 * - 扣费净收益率 = (卖出净到手 - 买入成本价) / 买入成本价
 */
export function computeGrossAndNetReturn(
  entryPrice: number,
  exitPrice: number,
  friction: TradeFrictionBreakdown
): { grossReturn: number; netReturn: number } | null {
  if (
    !Number.isFinite(entryPrice) ||
    !Number.isFinite(exitPrice) ||
    entryPrice <= 0 ||
    exitPrice <= 0
  ) {
    return null;
  }
  const grossReturn = (exitPrice - entryPrice) / entryPrice;
  const effectiveBuy =
    entryPrice * (1 + friction.buySlippageRate) * (1 + friction.buyCommissionRate);
  const effectiveSell =
    exitPrice *
    (1 - friction.sellSlippageRate) *
    (1 - friction.sellCommissionRate - friction.stampDutySellRate);
  const netReturn = (effectiveSell - effectiveBuy) / effectiveBuy;
  if (!Number.isFinite(grossReturn) || !Number.isFinite(netReturn)) return null;
  return {
    grossReturn: round6(grossReturn),
    netReturn: round6(netReturn),
  };
}

// ============================================================================
// 六、单条记录 T+1 可交易性校验 + T+1/T+2/T+5 收益核算（含跌停/涨停/停牌顺延）
// ============================================================================

function findPrevValidCloseBeforeDate(
  sortedBars: UnadjustedDailyBar[],
  targetDate: string
): number | null {
  for (let i = sortedBars.length - 1; i >= 0; i--) {
    const b = sortedBars[i];
    if (b.date < targetDate && Number.isFinite(b.close) && b.close > 0) {
      return b.close;
    }
  }
  return null;
}

function isBarValidOhlc(bar: UnadjustedDailyBar): boolean {
  return (
    Number.isFinite(bar.open) &&
    Number.isFinite(bar.high) &&
    Number.isFinite(bar.low) &&
    Number.isFinite(bar.close) &&
    bar.open > 0 &&
    bar.high > 0 &&
    bar.low > 0 &&
    bar.close > 0 &&
    bar.high >= bar.low
  );
}

/**
 * 评估单条扫描记录的样本外真实表现。
 *
 * @param pick 扫描快照中提取的策略推荐记录
 * @param stockBars 该股票的真实「不复权」日线行情列表（任意顺序，内部会升序整理）
 * @param marketTradingDates 全市场真实开市交易日升序列表（来自上证指数 sh000001），用于精准识别停牌 vs 尚未开盘
 * @param config 摩擦与评估参数配置
 */
export function evaluatePickOutOfSample(
  pick: ExtractedScanPick,
  stockBars: UnadjustedDailyBar[],
  marketTradingDates: string[],
  config: CalibratorConfig = DEFAULT_CALIBRATOR_CONFIG
): OosTradeAuditRecord {
  const sortedBars = [...stockBars]
    .filter((b) => b && /^\d{4}-\d{2}-\d{2}$/.test(b.date))
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));

  const barByDate = new Map<string, UnadjustedDailyBar>();
  for (const b of sortedBars) {
    barByDate.set(b.date, b);
  }

  const sortedMarketDates = Array.from(
    new Set(marketTradingDates.filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)))
  ).sort();
  const latestMarketDate =
    sortedMarketDates.length > 0 ? sortedMarketDates[sortedMarketDates.length - 1] : null;
  const futureMarketDates = sortedMarketDates.filter((d) => d > pick.scanDate);

  const t1ExpectedDate = futureMarketDates.length >= 1 ? futureMarketDates[0] : null;
  const t2ExpectedDate = futureMarketDates.length >= 2 ? futureMarketDates[1] : null;
  const t5ExpectedDate = futureMarketDates.length >= 5 ? futureMarketDates[4] : null;

  // T 日参考收盘价：优先取真实不复权日线 <= T 的最近收盘价，缺失则取快照冻结收盘价
  let t0RefClose: number | null = null;
  for (let i = sortedBars.length - 1; i >= 0; i--) {
    if (sortedBars[i].date <= pick.scanDate && sortedBars[i].close > 0) {
      t0RefClose = sortedBars[i].close;
      break;
    }
  }
  if (t0RefClose === null) {
    t0RefClose = pick.t0CloseSnapshot;
  }

  const friction = resolveTradeFriction(config.friction, pick.t0TurnoverYuan);
  const dataSource = sortedBars.length > 0 ? sortedBars[sortedBars.length - 1].source : null;

  const baseRecord: OosTradeAuditRecord = {
    snapshotRowId: pick.snapshotRowId,
    scanDate: pick.scanDate,
    slot: pick.slot,
    strategyId: pick.strategyId,
    strategyTitle: pick.strategyTitle,
    symbol: pick.symbol,
    stockName: pick.stockName,
    board: pick.board,
    matchedModel: pick.matchedModel,
    pool: pick.pool,
    score: pick.score,
    isWatchCandidate: pick.isWatchCandidate,
    t0RefClose,
    t0TurnoverYuan: pick.t0TurnoverYuan,
    t1ExpectedDate,
    t1TradeDate: null,
    t1Open: null,
    t1High: null,
    t1Low: null,
    t1Close: null,
    t1Vwap: null,
    t1Volume: null,
    t1LimitUpPrice: null,
    t1LimitDownPrice: null,
    isT1Suspended: false,
    isT1OneWordLimitUp: false,
    tradabilityStatus: "DATA_MISSING",
    statusReason: "",
    entryPriceMode: config.entryPriceMode,
    entryPrice: null,
    friction,
    t1GrossReturn: null,
    t1NetReturn: null,
    t2ExpectedDate,
    t2TradeDate: null,
    t2Close: null,
    t2GrossReturn: null,
    t2NetReturn: null,
    t5ExpectedDate,
    t5ExitDate: null,
    t5ExitPrice: null,
    t5ExitStatus: "NOT_APPLICABLE",
    t5DeferredDays: 0,
    t5DeferReasons: [],
    t5GrossReturn: null,
    t5NetReturn: null,
    mae5dReturn: null,
    dataSource,
  };

  // 0. 若该标的在扫描/增量复检时已被风控一票否决撤销，显式标 UNTRADABLE（禁止混入实盘成交）
  if (pick.isRiskRevoked) {
    return {
      ...baseRecord,
      tradabilityStatus: "UNTRADABLE",
      statusReason: `RISK_VETOED: 盘前/增量公告排雷已撤销预案（${pick.riskAuditSummary ?? "pool=eliminated"}）`,
    };
  }

  // 1. 尚无 T+1 市场交易日（例如周五收盘后或周六执行，周一 T+1 尚未开市）
  if (!t1ExpectedDate) {
    return {
      ...baseRecord,
      tradabilityStatus: "DATA_MISSING",
      statusReason: latestMarketDate
        ? `AWAITING_T1_OPEN: 交易所最新真实交易日为 ${latestMarketDate}，扫描日 ${pick.scanDate} 的 T+1 尚未开市`
        : "MARKET_CALENDAR_MISSING: 无法获取交易所基准交易日历（sh000001）",
    };
  }

  // 2. 个股完全无不复权日线返回（接口失败或代码异常/退市）
  if (sortedBars.length === 0) {
    return {
      ...baseRecord,
      tradabilityStatus: "DATA_MISSING",
      statusReason: `MARKET_DATA_FETCH_FAILED: 未能拉取到 ${pick.symbol} 的不复权日线行情`,
    };
  }

  // 计算 T+1 理论涨跌停价（基于 T+1 之前最近一根有效不复权收盘价）
  const prevCloseForT1 = findPrevValidCloseBeforeDate(sortedBars, t1ExpectedDate) ?? t0RefClose;
  const { limitUpPrice: t1LimitUpPrice, limitDownPrice: t1LimitDownPrice } = computeLimitPrices(
    prevCloseForT1,
    pick.board,
    pick.symbol,
    pick.stockName
  );
  baseRecord.t1LimitUpPrice = t1LimitUpPrice;
  baseRecord.t1LimitDownPrice = t1LimitDownPrice;

  // 3. 核验 T+1 当天是否存在有效不复权日线（利用全市场交易日历精准区分停牌/退市）
  const barT1 = barByDate.get(t1ExpectedDate);
  if (!barT1) {
    const hasAnyLaterBar = sortedBars.some((b) => b.date > t1ExpectedDate);
    if (!hasAnyLaterBar && futureMarketDates.length >= 5) {
      // T+1 起连续 >= 5 个交易日无任何成交记录：大概率退市或长期停牌
      return {
        ...baseRecord,
        isT1Suspended: true,
        tradabilityStatus: "UNTRADABLE",
        statusReason: `SUSPENDED_OR_DELISTED: 自 T+1(${t1ExpectedDate}) 起连续 ${futureMarketDates.length} 个交易日无行情，疑似长期停牌或退市`,
      };
    }
    return {
      ...baseRecord,
      isT1Suspended: true,
      tradabilityStatus: "BUY_BLOCKED",
      statusReason: `T+1(${t1ExpectedDate}) 停牌无交易记录（当日交易所已开市）`,
    };
  }

  // 检查 T+1 行情完整性与成交量
  const hasInvalidPrices = !isBarValidOhlc(barT1);
  const isZeroVolume = !Number.isFinite(barT1.volume) || barT1.volume <= 0;

  baseRecord.t1TradeDate = barT1.date;
  baseRecord.t1Open = Number.isFinite(barT1.open) ? round4(barT1.open) : null;
  baseRecord.t1High = Number.isFinite(barT1.high) ? round4(barT1.high) : null;
  baseRecord.t1Low = Number.isFinite(barT1.low) ? round4(barT1.low) : null;
  baseRecord.t1Close = Number.isFinite(barT1.close) ? round4(barT1.close) : null;
  baseRecord.t1Volume = Number.isFinite(barT1.volume) ? barT1.volume : null;
  baseRecord.t1Vwap = computeBarVwap(barT1);

  if (isZeroVolume) {
    return {
      ...baseRecord,
      isT1Suspended: true,
      tradabilityStatus: "BUY_BLOCKED",
      statusReason: `T+1(${t1ExpectedDate}) 停牌或零成交量（volume=${barT1.volume}）`,
    };
  }

  if (hasInvalidPrices) {
    return {
      ...baseRecord,
      tradabilityStatus: "DATA_MISSING",
      statusReason: `T+1(${t1ExpectedDate}) 日线价格异常（O=${barT1.open}, H=${barT1.high}, L=${barT1.low}, C=${barT1.close}）`,
    };
  }

  // 4. 一字涨停判定：开盘价 == 涨停价 且 全天最低价 == 涨停价（全天未开板，实盘买不进）
  const isOneWordLimitUp =
    t1LimitUpPrice !== null &&
    barT1.open >= t1LimitUpPrice - 0.005 &&
    barT1.low >= t1LimitUpPrice - 0.005;
  baseRecord.isT1OneWordLimitUp = isOneWordLimitUp;

  if (isOneWordLimitUp) {
    return {
      ...baseRecord,
      tradabilityStatus: "BUY_BLOCKED",
      statusReason: `T+1(${t1ExpectedDate}) 一字涨停全天未开板（开盘 ${barT1.open.toFixed(2)} = 最低 ${barT1.low.toFixed(2)} ≈ 涨停价 ${t1LimitUpPrice?.toFixed(2)}）`,
    };
  }

  // 5. T+1 确认可正常买入，按配置决定建仓基准价（开盘价或均价）
  const entryPrice =
    config.entryPriceMode === "vwap"
      ? baseRecord.t1Vwap ?? barT1.open
      : barT1.open;

  if (!Number.isFinite(entryPrice) || entryPrice <= 0) {
    return {
      ...baseRecord,
      tradabilityStatus: "DATA_MISSING",
      statusReason: `T+1(${t1ExpectedDate}) 无法确定有效建仓价格`,
    };
  }

  baseRecord.tradabilityStatus = "TRADABLE";
  baseRecord.statusReason = `T+1(${t1ExpectedDate}) 正常可成交（建仓基准=${config.entryPriceMode === "vwap" ? "均价" : "开盘价"} ¥${entryPrice.toFixed(2)}）`;
  baseRecord.entryPrice = round4(entryPrice);

  // 6. 计算 T+1 收盘毛收益与扣费净收益（注：A 股 T+1 交收，此值为 T+1 盘尾盯市扣费参考）
  const t1Ret = computeGrossAndNetReturn(entryPrice, barT1.close, friction);
  if (t1Ret) {
    baseRecord.t1GrossReturn = t1Ret.grossReturn;
    baseRecord.t1NetReturn = t1Ret.netReturn;
  }

  // 7. 计算 T+2 收盘参考（若 T+2 已开市且个股正常交易）
  if (t2ExpectedDate) {
    const barT2 = barByDate.get(t2ExpectedDate);
    if (barT2 && isBarValidOhlc(barT2) && barT2.volume > 0) {
      baseRecord.t2TradeDate = barT2.date;
      baseRecord.t2Close = round4(barT2.close);
      const t2Ret = computeGrossAndNetReturn(entryPrice, barT2.close, friction);
      if (t2Ret) {
        baseRecord.t2GrossReturn = t2Ret.grossReturn;
        baseRecord.t2NetReturn = t2Ret.netReturn;
      }
    }
  }

  // 8. 计算 T+5 收盘毛收益与扣费净收益（遇涨跌停/停牌自动顺延至首个可卖出日）
  if (!t5ExpectedDate) {
    baseRecord.t5ExitStatus = "PENDING_FUTURE";
  } else {
    const deferReasons: string[] = [];
    let resolvedBar: UnadjustedDailyBar | null = null;
    let deferredDays = 0;

    for (let idx = 4; idx < futureMarketDates.length; idx++) {
      const mDate = futureMarketDates[idx];
      const bar = barByDate.get(mDate);

      // 停牌 / 缺失 bar / 零成交量：顺延至下一交易日
      if (!bar || !isBarValidOhlc(bar) || bar.volume <= 0) {
        deferReasons.push(`${mDate}停牌/无成交`);
        deferredDays += 1;
        continue;
      }

      const prevClose = findPrevValidCloseBeforeDate(sortedBars, mDate);
      const { limitUpPrice, limitDownPrice } = computeLimitPrices(
        prevClose,
        pick.board,
        pick.symbol,
        pick.stockName
      );

      const closeAtLimitDown =
        limitDownPrice !== null && bar.close <= limitDownPrice + 0.005;
      const closeAtLimitUp =
        limitUpPrice !== null && bar.close >= limitUpPrice - 0.005;

      if (closeAtLimitDown) {
        deferReasons.push(`${mDate}收盘封死跌停(${bar.close.toFixed(2)}<=${limitDownPrice?.toFixed(2)})`);
        deferredDays += 1;
        continue;
      }

      if (config.exitDeferPolicy === "limit_or_suspended" && closeAtLimitUp) {
        deferReasons.push(`${mDate}收盘封涨停(${bar.close.toFixed(2)}>=${limitUpPrice?.toFixed(2)})顺延`);
        deferredDays += 1;
        continue;
      }

      resolvedBar = bar;
      break;
    }

    baseRecord.t5DeferredDays = deferredDays;
    baseRecord.t5DeferReasons = deferReasons;

    if (resolvedBar) {
      baseRecord.t5ExitDate = resolvedBar.date;
      baseRecord.t5ExitPrice = round4(resolvedBar.close);
      baseRecord.t5ExitStatus = deferredDays > 0 ? "SETTLED_DEFERRED" : "SETTLED";
      const t5Ret = computeGrossAndNetReturn(entryPrice, resolvedBar.close, friction);
      if (t5Ret) {
        baseRecord.t5GrossReturn = t5Ret.grossReturn;
        baseRecord.t5NetReturn = t5Ret.netReturn;
      }
    } else {
      // 截至最新交易日仍处于停牌或连续涨跌停无法卖出状态：绝不虚构逃生价
      baseRecord.t5ExitStatus = "UNTRADABLE_TRAPPED";
      baseRecord.t5GrossReturn = null;
      baseRecord.t5NetReturn = null;
    }
  }

  // 9. 计算 T+1 ~ T+5 窗口内最大不利波动（MAE，相对入场价）
  let minLow = Infinity;
  for (const mDate of futureMarketDates.slice(0, 5)) {
    const b = barByDate.get(mDate);
    if (b && isBarValidOhlc(b) && b.volume > 0 && b.low < minLow) {
      minLow = b.low;
    }
  }
  if (Number.isFinite(minLow) && minLow > 0) {
    baseRecord.mae5dReturn = round6((minLow - entryPrice) / entryPrice);
  }

  return baseRecord;
}

// ============================================================================
// 七、策略间标的重合度惩罚（Jaccard 相似度 & 重合率）
// ============================================================================

export function computeStrategyOverlapMatrix(
  picks: ExtractedScanPick[],
  highOverlapThreshold = DEFAULT_AUTO_ELIMINATION_CONFIG.highOverlapThreshold
): StrategyPairOverlap[] {
  // 按 (scanDate, strategyId) 归集有效（非风控撤销）的去重标的集合
  const byDateAndStrategy = new Map<string, Map<SystemId, Set<string>>>();
  for (const p of picks) {
    if (p.isRiskRevoked) continue;
    let dateMap = byDateAndStrategy.get(p.scanDate);
    if (!dateMap) {
      dateMap = new Map<SystemId, Set<string>>();
      byDateAndStrategy.set(p.scanDate, dateMap);
    }
    let symSet = dateMap.get(p.strategyId);
    if (!symSet) {
      symSet = new Set<string>();
      dateMap.set(p.strategyId, symSet);
    }
    symSet.add(p.symbol);
  }

  const allDates = Array.from(byDateAndStrategy.keys()).sort();
  const pairs: StrategyPairOverlap[] = [];

  for (let i = 0; i < ALL_STRATEGY_IDS.length; i++) {
    for (let j = i + 1; j < ALL_STRATEGY_IDS.length; j++) {
      const strategyA = ALL_STRATEGY_IDS[i];
      const strategyB = ALL_STRATEGY_IDS[j];

      let comparedDays = 0;
      let coActiveDays = 0;
      let jaccardSum = 0;
      let maxJaccard = 0;
      let overlapRateSum = 0;
      let sharedPickInstances = 0;
      const sharedSymbolCounter = new Map<string, number>();

      for (const date of allDates) {
        const dateMap = byDateAndStrategy.get(date);
        const setA = dateMap?.get(strategyA) ?? new Set<string>();
        const setB = dateMap?.get(strategyB) ?? new Set<string>();
        if (setA.size === 0 && setB.size === 0) continue;

        comparedDays += 1;
        const intersection: string[] = [];
        for (const sym of setA) {
          if (setB.has(sym)) {
            intersection.push(sym);
            sharedSymbolCounter.set(sym, (sharedSymbolCounter.get(sym) ?? 0) + 1);
          }
        }
        const unionSize = setA.size + setB.size - intersection.length;
        const jaccard = unionSize > 0 ? intersection.length / unionSize : 0;
        jaccardSum += jaccard;
        if (jaccard > maxJaccard) maxJaccard = jaccard;
        sharedPickInstances += intersection.length;

        if (setA.size > 0 && setB.size > 0) {
          coActiveDays += 1;
          const overlapRate = intersection.length / Math.min(setA.size, setB.size);
          overlapRateSum += overlapRate;
        }
      }

      const avgJaccard = comparedDays > 0 ? round4(jaccardSum / comparedDays) : 0;
      const avgOverlapRate = coActiveDays > 0 ? round4(overlapRateSum / coActiveDays) : 0;
      const sampleSharedSymbols = Array.from(sharedSymbolCounter.entries())
        .sort((a, b) => b[1] - a[1])
        .slice(0, 6)
        .map(([sym]) => sym);

      const triggeredWarning =
        (comparedDays > 0 && avgJaccard > highOverlapThreshold) ||
        (coActiveDays > 0 && avgOverlapRate > highOverlapThreshold);

      pairs.push({
        strategyA,
        strategyB,
        comparedDays,
        coActiveDays,
        avgJaccard,
        maxJaccard: round4(maxJaccard),
        avgOverlapRate,
        sharedPickInstances,
        sampleSharedSymbols,
        warning: triggeredWarning ? "HIGH_OVERLAP_WARNING" : "OK",
      });
    }
  }

  return pairs;
}

// ============================================================================
// 八、策略维度聚合统计与自动降权/淘汰判定（Auto-Elimination）
// ============================================================================

function meanOrNull(values: number[]): number | null {
  if (values.length === 0) return null;
  const sum = values.reduce((a, b) => a + b, 0);
  return round6(sum / values.length);
}

/**
 * 判定“连续净期望为负”：
 * 将已结算样本按扫描日期升序排列，切分为 K 个连续等量时间子段（默认 K=2，每段至少 >= 10 笔）；
 * 当全窗口 Net EV < 0 且全部 K 个连续时间子段均 Net EV < 0 时，判定为连续负期望（非单次偶发黑天鹅回撤）。
 */
export function hasConsecutiveNegativeNetEv(
  orderedNetReturns: number[],
  segments = 2,
  minPerSegment = 10
): boolean {
  const k = Math.max(2, Math.round(segments));
  if (orderedNetReturns.length < k * minPerSegment) return false;
  const overall = meanOrNull(orderedNetReturns);
  if (overall === null || overall >= 0) return false;

  const segSize = Math.floor(orderedNetReturns.length / k);
  for (let i = 0; i < k; i++) {
    const start = i * segSize;
    const end = i === k - 1 ? orderedNetReturns.length : (i + 1) * segSize;
    const slice = orderedNetReturns.slice(start, end);
    const segMean = meanOrNull(slice);
    if (segMean === null || segMean >= 0) {
      return false;
    }
  }
  return true;
}

export function buildEquityCurve(
  settledTrades: Array<{ date: string; netReturn: number }>
): {
  curve: EquityCurvePoint[];
  finalNav: number;
  maxCurveDrawdown: number | null;
} {
  if (settledTrades.length === 0) {
    return { curve: [], finalNav: 1, maxCurveDrawdown: null };
  }

  // 按扫描日期等权聚合当日该策略的组合单期净收益，避免同日多票重复复利放大
  const byDate = new Map<string, number[]>();
  for (const t of settledTrades) {
    const list = byDate.get(t.date) ?? [];
    list.push(t.netReturn);
    byDate.set(t.date, list);
  }

  const dates = Array.from(byDate.keys()).sort();
  let nav = 1;
  let peakNav = 1;
  let maxDd = 0;
  const curve: EquityCurvePoint[] = [];

  for (const date of dates) {
    const rets = byDate.get(date) ?? [];
    const avgRet = rets.reduce((a, b) => a + b, 0) / rets.length;
    nav = nav * (1 + avgRet);
    if (nav > peakNav) peakNav = nav;
    const dd = peakNav > 0 ? (nav - peakNav) / peakNav : 0;
    if (dd < maxDd) maxDd = dd;

    curve.push({
      date,
      tradeCount: rets.length,
      avgNetReturn: round6(avgRet),
      cumulativeNav: round6(nav),
      drawdownFromPeak: round6(dd),
    });
  }

  return {
    curve,
    finalNav: round6(nav),
    maxCurveDrawdown: round6(maxDd),
  };
}

export function evaluateStrategyLifecycleStatus(params: {
  effectiveSamples: number;
  netEv: number | null;
  winRate: number | null;
  payoffRatio: number | null;
  consecutiveNegativeEv: boolean;
  config: AutoEliminationConfig;
}): { status: StrategyLifecycleStatus; reason: string } {
  const {
    effectiveSamples,
    netEv,
    winRate,
    payoffRatio,
    consecutiveNegativeEv,
    config,
  } = params;

  // 1. 样本不足 < 15 -> WATCH
  if (effectiveSamples < config.activeMinSamples || netEv === null) {
    return {
      status: "WATCH",
      reason: `有效已结算样本不足（N=${effectiveSamples} < ${config.activeMinSamples}），继续样本外观察`,
    };
  }

  // 2. N >= 20 且满足连续 Net EV < 0 或胜率/盈亏比严重恶化 -> DISABLED
  if (effectiveSamples >= config.disabledMinSamples && netEv < 0) {
    const severeWinRateDeterioration =
      winRate !== null && winRate < config.severeLowWinRate;
    const severePayoffDeterioration =
      payoffRatio !== null && payoffRatio < config.severeLowPayoffRatio;
    const severeCombinedDeterioration =
      (severeWinRateDeterioration || severePayoffDeterioration) &&
      netEv < config.watchNetEvFloor;

    if (consecutiveNegativeEv) {
      return {
        status: "DISABLED",
        reason: `N=${effectiveSamples} >= ${config.disabledMinSamples} 且连续分段 Net EV < 0（整体 ${(netEv * 100).toFixed(2)}%），触发自动淘汰`,
      };
    }
    if (severeCombinedDeterioration) {
      const detailParts: string[] = [];
      if (severeWinRateDeterioration && winRate !== null) {
        detailParts.push(`胜率 ${(winRate * 100).toFixed(1)}% < ${(config.severeLowWinRate * 100).toFixed(0)}%`);
      }
      if (severePayoffDeterioration && payoffRatio !== null) {
        detailParts.push(`盈亏比 ${payoffRatio.toFixed(2)} < ${config.severeLowPayoffRatio.toFixed(2)}`);
      }
      return {
        status: "DISABLED",
        reason: `N=${effectiveSamples} >= ${config.disabledMinSamples} 且 Net EV ${(netEv * 100).toFixed(2)}% 叠加结构恶化（${detailParts.join("，")}），触发自动淘汰`,
      };
    }
    if (netEv < config.watchNetEvFloor) {
      return {
        status: "DISABLED",
        reason: `N=${effectiveSamples} >= ${config.disabledMinSamples} 且 Net EV ${(netEv * 100).toFixed(2)}% 低于淘汰阈值 ${(config.watchNetEvFloor * 100).toFixed(1)}%，触发自动淘汰`,
      };
    }
  }

  // 3. N >= 15 且 Net EV > 0 -> ACTIVE
  if (netEv > 0) {
    return {
      status: "ACTIVE",
      reason: `有效样本充足（N=${effectiveSamples} >= ${config.activeMinSamples}）且扣费 Net EV 为正（+${(netEv * 100).toFixed(2)}%）`,
    };
  }

  // 4. Net EV 在 [-0.3%, 0%] 区间或 15 <= N < 20 暂未达淘汰样本门槛 -> WATCH
  if (netEv >= config.watchNetEvFloor && netEv <= 0) {
    return {
      status: "WATCH",
      reason: `Net EV 处于临界观察区 [${(config.watchNetEvFloor * 100).toFixed(1)}%, 0%]（当前 ${(netEv * 100).toFixed(2)}%），降权观察`,
    };
  }

  return {
    status: "WATCH",
    reason: `Net EV 为负（${(netEv * 100).toFixed(2)}%），但样本 N=${effectiveSamples} 尚未满 ${config.disabledMinSamples} 笔淘汰门槛，先降权严密观察`,
  };
}

export function aggregateStrategyMetrics(
  records: OosTradeAuditRecord[],
  overlapMatrix: StrategyPairOverlap[],
  config: CalibratorConfig = DEFAULT_CALIBRATOR_CONFIG
): StrategyOosMetrics[] {
  const highOverlapPeersByStrategy = new Map<SystemId, Set<string>>();
  for (const sid of ALL_STRATEGY_IDS) {
    highOverlapPeersByStrategy.set(sid, new Set<string>());
  }
  for (const pair of overlapMatrix) {
    if (pair.warning === "HIGH_OVERLAP_WARNING") {
      highOverlapPeersByStrategy.get(pair.strategyA)?.add(pair.strategyB);
      highOverlapPeersByStrategy.get(pair.strategyB)?.add(pair.strategyA);
    }
  }

  const rawMetrics: StrategyOosMetrics[] = ALL_STRATEGY_IDS.map((strategyId) => {
    const subset = records
      .filter((r) => r.strategyId === strategyId)
      .sort((a, b) =>
        a.scanDate !== b.scanDate
          ? a.scanDate < b.scanDate
            ? -1
            : 1
          : a.symbol < b.symbol
          ? -1
          : 1
      );

    const strategyTitle = subset[0]?.strategyTitle || SYSTEM_META[strategyId].shortTitle;
    const totalSignals = subset.length;
    const tradable = subset.filter((r) => r.tradabilityStatus === "TRADABLE");
    const buyBlocked = subset.filter((r) => r.tradabilityStatus === "BUY_BLOCKED");
    const untradable = subset.filter((r) => r.tradabilityStatus === "UNTRADABLE");
    const dataMissing = subset.filter((r) => r.tradabilityStatus === "DATA_MISSING");

    const t1CheckedCount = tradable.length + buyBlocked.length;
    const buyBlockedRate =
      t1CheckedCount > 0 ? round4(buyBlocked.length / t1CheckedCount) : null;

    // T+1 口径统计
    const t1Settled = tradable.filter(
      (r) => r.t1NetReturn !== null && Number.isFinite(r.t1NetReturn)
    );
    const t1NetRets = t1Settled.map((r) => r.t1NetReturn as number);
    const t1GrossRets = t1Settled
      .map((r) => r.t1GrossReturn)
      .filter((v): v is number => v !== null && Number.isFinite(v));
    const t1WinRate =
      t1NetRets.length > 0
        ? round4(t1NetRets.filter((v) => v > 0).length / t1NetRets.length)
        : null;

    // T+5 口径统计
    const t5Settled = tradable.filter(
      (r) =>
        (r.t5ExitStatus === "SETTLED" || r.t5ExitStatus === "SETTLED_DEFERRED") &&
        r.t5NetReturn !== null &&
        Number.isFinite(r.t5NetReturn)
    );
    const t5PendingCount = tradable.filter((r) => r.t5ExitStatus === "PENDING_FUTURE").length;
    const t5TrappedCount = tradable.filter(
      (r) => r.t5ExitStatus === "UNTRADABLE_TRAPPED"
    ).length;
    const t5NetRets = t5Settled.map((r) => r.t5NetReturn as number);
    const t5GrossRets = t5Settled
      .map((r) => r.t5GrossReturn)
      .filter((v): v is number => v !== null && Number.isFinite(v));
    const t5WinRate =
      t5NetRets.length > 0
        ? round4(t5NetRets.filter((v) => v > 0).length / t5NetRets.length)
        : null;

    // 主评估口径（默认 T+5，可通过 --eval-horizon=t1 切换）
    const primarySettled = config.primaryEvalHorizon === "t1" ? t1Settled : t5Settled;
    const primaryNetRets = primarySettled.map((r) =>
      config.primaryEvalHorizon === "t1"
        ? (r.t1NetReturn as number)
        : (r.t5NetReturn as number)
    );

    const wins = primaryNetRets.filter((v) => v > 0);
    const losses = primaryNetRets.filter((v) => v < 0);
    const winRate =
      primaryNetRets.length > 0 ? round4(wins.length / primaryNetRets.length) : null;
    const avgWin = meanOrNull(wins);
    const avgLoss = meanOrNull(losses);
    const payoffRatio =
      avgWin !== null && avgLoss !== null && Math.abs(avgLoss) > 1e-9
        ? round4(avgWin / Math.abs(avgLoss))
        : null;
    const netEv = meanOrNull(primaryNetRets);
    const maxSingleDrawdown =
      primaryNetRets.length > 0 ? round6(Math.min(...primaryNetRets)) : null;

    const { curve, finalNav, maxCurveDrawdown } = buildEquityCurve(
      primarySettled.map((r) => ({
        date: r.scanDate,
        netReturn:
          config.primaryEvalHorizon === "t1"
            ? (r.t1NetReturn as number)
            : (r.t5NetReturn as number),
      }))
    );

    const consecutiveNegativeEv = hasConsecutiveNegativeNetEv(
      primaryNetRets,
      config.elimination.consecutiveNegativeSegments
    );

    const { status, reason } = evaluateStrategyLifecycleStatus({
      effectiveSamples: primaryNetRets.length,
      netEv,
      winRate,
      payoffRatio,
      consecutiveNegativeEv,
      config: config.elimination,
    });

    const overlapPeers = Array.from(highOverlapPeersByStrategy.get(strategyId) ?? []);
    const hasHighOverlapWarning = overlapPeers.length > 0;

    return {
      strategyId,
      strategyTitle,
      totalSignals,
      tradableCount: tradable.length,
      buyBlockedCount: buyBlocked.length,
      untradableCount: untradable.length,
      dataMissingCount: dataMissing.length,
      buyBlockedRate,
      t1SettledCount: t1Settled.length,
      t1WinRate,
      t1AvgGrossReturn: meanOrNull(t1GrossRets),
      t1NetEv: meanOrNull(t1NetRets),
      t5SettledCount: t5Settled.length,
      t5PendingCount,
      t5TrappedCount,
      t5WinRate,
      t5AvgGrossReturn: meanOrNull(t5GrossRets),
      t5NetEv: meanOrNull(t5NetRets),
      primaryHorizon: config.primaryEvalHorizon,
      effectiveSamples: primaryNetRets.length,
      winCount: wins.length,
      lossCount: losses.length,
      winRate,
      avgWin,
      avgLoss,
      payoffRatio,
      netEv,
      maxSingleDrawdown,
      equityCurveMaxDrawdown: maxCurveDrawdown,
      finalNav,
      equityCurve: curve,
      consecutiveNegativeEv,
      hasHighOverlapWarning,
      overlapWarningPeers: overlapPeers,
      status,
      statusReason: hasHighOverlapWarning
        ? `${reason}；[HIGH_OVERLAP_WARNING] 与 ${overlapPeers.join("/")} 历史重合度 > ${(config.elimination.highOverlapThreshold * 100).toFixed(0)}%，建议权重已施加惩罚`
        : reason,
      suggestedWeight: 0,
    };
  });

  // 分配建议权重：
  // - DISABLED -> 0
  // - WATCH -> 0（样本不足或负边缘暂不分配正式仓位；若仅用于轻仓观测可在报告备注说明）
  // - ACTIVE -> 按正 Net EV 加权并叠加高重合惩罚，单策略封顶 maxSingleStrategyWeight（默认 50%）
  const activeMetrics = rawMetrics.filter((m) => m.status === "ACTIVE" && (m.netEv ?? 0) > 0);
  if (activeMetrics.length > 0) {
    const rawScores = activeMetrics.map((m) => {
      const base = Math.max(0.0001, m.netEv ?? 0.0001);
      const penalty = m.hasHighOverlapWarning
        ? config.elimination.highOverlapWeightPenalty
        : 1;
      return { id: m.strategyId, score: base * penalty };
    });
    const totalScore = rawScores.reduce((acc, s) => acc + s.score, 0);
    const weightCap = config.elimination.maxSingleStrategyWeight;

    for (const m of activeMetrics) {
      const entry = rawScores.find((s) => s.id === m.strategyId);
      const rawW = totalScore > 0 && entry ? entry.score / totalScore : 0;
      m.suggestedWeight = round4(Math.min(weightCap, rawW));
    }
  }

  return rawMetrics;
}

// ============================================================================
// 九、端到端报告生成与 Markdown / 终端表格格式化
// ============================================================================

export function buildOosCalibrationReport(params: {
  auditDate: string;
  windowStart: string;
  windowEnd: string;
  slotPolicy: string;
  snapshotRows: DailyScanSnapshotDbRow[];
  barsBySymbol: Map<string, UnadjustedDailyBar[]>;
  marketTradingDates: string[];
  config?: CalibratorConfig;
  includeWatchCandidates?: boolean;
  extraWarnings?: string[];
}): OosCalibrationReport {
  const config = params.config ?? DEFAULT_CALIBRATOR_CONFIG;
  const { selectedRows, picks } = extractScanPicksFromSnapshotRows(params.snapshotRows, {
    slotPolicy: params.slotPolicy as "primary" | SnapshotSlot | "all",
    includeWatchCandidates: params.includeWatchCandidates ?? false,
  });

  const sortedMarketDates = Array.from(new Set(params.marketTradingDates)).sort();
  const latestMarketTradingDate =
    sortedMarketDates.length > 0 ? sortedMarketDates[sortedMarketDates.length - 1] : null;

  const tradeRecords = picks.map((pick) =>
    evaluatePickOutOfSample(
      pick,
      params.barsBySymbol.get(pick.symbol) ?? [],
      sortedMarketDates,
      config
    )
  );

  const overlapMatrix = computeStrategyOverlapMatrix(
    picks,
    config.elimination.highOverlapThreshold
  );
  const highOverlapWarnings = overlapMatrix.filter((p) => p.warning === "HIGH_OVERLAP_WARNING");
  const strategyMetrics = aggregateStrategyMetrics(tradeRecords, overlapMatrix, config);

  const warnings: string[] = [...(params.extraWarnings ?? [])];
  if (selectedRows.length === 0) {
    warnings.push("查询区间内未找到任何 daily_scan_snapshots 快照记录。");
  }
  const awaitingCount = tradeRecords.filter(
    (r) => r.tradabilityStatus === "DATA_MISSING" && r.statusReason.startsWith("AWAITING_T1_OPEN")
  ).length;
  if (awaitingCount > 0) {
    warnings.push(
      `共有 ${awaitingCount} 条推荐记录的 T+1 交易日尚未开市（最新真实行情日 ${latestMarketTradingDate ?? "未知"}），已严格标记为 DATA_MISSING，绝不补零或虚构收益。`
    );
  }
  const fetchFailedCount = tradeRecords.filter(
    (r) =>
      r.tradabilityStatus === "DATA_MISSING" &&
      r.statusReason.startsWith("MARKET_DATA_FETCH_FAILED")
  ).length;
  if (fetchFailedCount > 0) {
    warnings.push(
      `共有 ${fetchFailedCount} 条推荐记录未能拉取到不复权日线行情，已标记为 DATA_MISSING。`
    );
  }
  for (const w of highOverlapWarnings) {
    warnings.push(
      `[HIGH_OVERLAP_WARNING] 策略 ${w.strategyA} 与 ${w.strategyB} 历史平均 Jaccard=${(w.avgJaccard * 100).toFixed(1)}% / 重合率=${(w.avgOverlapRate * 100).toFixed(1)}%（>${(config.elimination.highOverlapThreshold * 100).toFixed(0)}%），实际组合存在高度同源集中风险。`
    );
  }

  return {
    generatedAt: new Date().toISOString(),
    auditDate: params.auditDate,
    windowStart: params.windowStart,
    windowEnd: params.windowEnd,
    latestMarketTradingDate,
    slotPolicy: params.slotPolicy,
    config,
    snapshotRowsLoaded: selectedRows.length,
    totalExtractedSignals: picks.length,
    strategyMetrics,
    overlapMatrix,
    highOverlapWarnings,
    tradeRecords,
    warnings,
  };
}

function fmtPct(v: number | null, digits = 2, signed = false): string {
  if (v === null || !Number.isFinite(v)) return "N/A";
  const pct = v * 100;
  const sign = signed && pct > 0 ? "+" : "";
  return `${sign}${pct.toFixed(digits)}%`;
}

function fmtNum(v: number | null, digits = 2): string {
  if (v === null || !Number.isFinite(v)) return "N/A";
  return v.toFixed(digits);
}

/**
 * 输出完整 Markdown 格式《策略样本外净收益与淘汰审计表》，适用于终端展示与 .tmp/ 落盘存档。
 */
export function formatCalibrationAuditMarkdown(report: OosCalibrationReport): string {
  const f = report.config.friction;
  const horizonLabel = report.config.primaryEvalHorizon === "t5" ? "T+5（遇涨跌停/停牌顺延）" : "T+1 收盘";
  const lines: string[] = [];

  lines.push("# 策略样本外净收益与淘汰审计表（OOS Net EV & Auto-Elimination Audit）");
  lines.push("");
  lines.push(`- **审计日期（北京时间）**：${report.auditDate}`);
  lines.push(`- **扫描快照窗口**：${report.windowStart} ~ ${report.windowEnd}（主槽位策略：\`${report.slotPolicy}\`，已读取 ${report.snapshotRowsLoaded} 条快照 / 展开 ${report.totalExtractedSignals} 条标的信号）`);
  lines.push(`- **交易所最新真实交易日**：${report.latestMarketTradingDate ?? "未知"}`);
  lines.push(`- **主评估持有窗口**：${horizonLabel} ｜ **建仓基准价**：${report.config.entryPriceMode === "vwap" ? "T+1 日内均价 (VWAP)" : "T+1 不复权开盘价"}`);
  lines.push(
    `- **交易摩擦参数**：双边佣金 ${(f.commissionRateEachSide * 10000).toFixed(2)} bps（模式 \`${f.commissionMode}\`，最低 ¥${f.commissionMinYuan} / 模拟单笔 ¥${f.simulatedOrderNotionalYuan.toLocaleString("en-US")}） + 卖出印花税 ${(f.stampDutySellRate * 10000).toFixed(1)} bps + 双边滑点 ${(f.slippageRateEachSide * 10000).toFixed(1)} bps`
  );
  lines.push("");

  // 表 1：策略样本外核心审计表
  lines.push("## 一、策略维度样本外净收益与自动淘汰判定");
  lines.push("");
  lines.push(
    "| 策略ID | 策略名称 | 总推荐 | 可成交 | 买不进(不可成交率) | 不可交易/缺数 | 有效结算N | 胜率 | 盈亏比 | T+1 Net EV | T+5 Net EV | 主口径 Net EV | 单笔最大回撤 | 累计净值 | 状态判定 | 建议权重 |"
  );
  lines.push(
    "| :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :---: | ---: |"
  );

  for (const m of report.strategyMetrics) {
    const blockedText = `${m.buyBlockedCount} (${fmtPct(m.buyBlockedRate, 1)})`;
    const missingText = `${m.untradableCount} / ${m.dataMissingCount}`;
    lines.push(
      `| \`${m.strategyId}\` | ${m.strategyTitle} | ${m.totalSignals} | ${m.tradableCount} | ${blockedText} | ${missingText} | ${m.effectiveSamples} | ${fmtPct(m.winRate, 1)} | ${fmtNum(m.payoffRatio, 2)} | ${fmtPct(m.t1NetEv, 2, true)} | ${fmtPct(m.t5NetEv, 2, true)} | ${fmtPct(m.netEv, 2, true)} | ${fmtPct(m.maxSingleDrawdown, 2, true)} | ${m.finalNav.toFixed(4)} | **${m.status}** | ${fmtPct(m.suggestedWeight, 1)} |`
    );
  }
  lines.push("");

  // 状态判定明细说明
  lines.push("### 状态判定依据（Dry-Run 拟变更，未覆盖生产配置）");
  for (const m of report.strategyMetrics) {
    lines.push(`- \`${m.strategyId}\` → **${m.status}**（建议权重 ${fmtPct(m.suggestedWeight, 1)}）：${m.statusReason}`);
  }
  lines.push("");

  // 表 2：策略间标的重合度矩阵
  lines.push("## 二、策略间同日标的重合度审计（Jaccard 相似度 & 重合率）");
  lines.push("");
  lines.push("| 策略对 | 对比天数 | 同活跃天数 | 平均 Jaccard | 峰值 Jaccard | 平均重合率 | 重合人次 | 代表重合标的 | 告警状态 |");
  lines.push("| :--- | ---: | ---: | ---: | ---: | ---: | ---: | :--- | :---: |");

  for (const p of report.overlapMatrix) {
    const sharedText = p.sampleSharedSymbols.length > 0 ? p.sampleSharedSymbols.join(", ") : "—";
    lines.push(
      `| \`${p.strategyA}\` vs \`${p.strategyB}\` | ${p.comparedDays} | ${p.coActiveDays} | ${fmtPct(p.avgJaccard, 1)} | ${fmtPct(p.maxJaccard, 1)} | ${fmtPct(p.avgOverlapRate, 1)} | ${p.sharedPickInstances} | ${sharedText} | ${p.warning === "HIGH_OVERLAP_WARNING" ? "**HIGH_OVERLAP_WARNING**" : "OK"} |`
    );
  }
  lines.push("");

  // 表 3：逐笔样本明细（最多展示前 50 条，全量保存在 .tmp/ JSON 中）
  lines.push("## 三、样本外标的追踪明细（展示最近 50 条，全量见同目录 JSON）");
  lines.push("");
  lines.push("| 扫描日(T) | 策略 | 股票代码 | 名称 | T日收盘 | T+1预期日 | T+1开盘 | 状态标签 | T+1净收益 | T+5退出日 | T+5净收益 | 原因说明 |");
  lines.push("| :--- | :--- | :--- | :--- | ---: | :--- | ---: | :---: | ---: | :--- | ---: | :--- |");

  for (const r of report.tradeRecords.slice(0, 50)) {
    lines.push(
      `| ${r.scanDate} | \`${r.strategyId}\` | ${r.symbol} | ${r.stockName} | ${fmtNum(r.t0RefClose, 2)} | ${r.t1ExpectedDate ?? "待开市"} | ${fmtNum(r.t1Open, 2)} | \`${r.tradabilityStatus}\` | ${fmtPct(r.t1NetReturn, 2, true)} | ${r.t5ExitDate ?? r.t5ExitStatus} | ${fmtPct(r.t5NetReturn, 2, true)} | ${r.statusReason} |`
    );
  }
  lines.push("");

  // 风险提示与数据缺口
  if (report.warnings.length > 0) {
    lines.push("## 四、风险告警与数据完整性声明");
    lines.push("");
    for (const w of report.warnings) {
      lines.push(`- ${w}`);
    }
    lines.push("");
  }

  return lines.join("\n");
}
