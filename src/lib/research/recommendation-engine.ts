import { readFile } from "node:fs/promises";
import path from "node:path";
import { BOARD_FULL_LABELS } from "@/lib/data/screener";
import { enrichStocksWithPublicFinancials } from "@/lib/data/public-financials";
import { fetchPublicHistoryStats, getStocksSnapshot } from "@/lib/data/ths-adapter";
import type { DataSourceMeta, StockItem } from "@/lib/data/types";
import { getBeijingClockParts, getBeijingDateStr } from "@/lib/time/beijing";
import { SENTIMENT_STAGES, SHORT_TERM_MODES } from "./catalog";
import {
  BREADTH_DATA_UNAVAILABLE_STAGE,
  computeChiNextRealBreadth,
  computeFullMarketBreadth,
  extractExternalRadarSeedCandidates,
  fetchFullMarketQuotesWithCoverage,
  loadAShareCatalog,
  readLatestFullMarketDiscovery,
  type ChiNextFullMarketBreadth,
  type CompactCodeRecord,
  type ExternalRadarSeedCandidate,
  type FullMarketBreadth,
  type FullMarketDiscoveryReport,
  type RawMarketQuote,
} from "./full-market-scanner";
import { evaluateFullMarketSnapshotIntegrity } from "./ui-status-helpers";
import {
  auditStocksCninfoRisk,
  evaluateFinancialHealthGuard,
  fetchBatchFinancialIndicators,
  type FetchLike,
  type FinancialIndicatorsSnapshot,
  type StockRiskAuditResult,
} from "./risk-guard";
import {
  buildDynamicPlanPrices,
  calculateThreeScenarioValuation,
  classifyCapTag,
  classifyShortTermMode,
  classifyThemeRole,
  evaluateMarketImpliedAwareness,
  evaluateShortTermScore,
  evaluateValueTrapAndCashQuality,
  resolveMacroThemeKey,
} from "./scorers";
import {
  RESEARCH_PROFILE_BY_CODE,
  RESEARCH_UNIVERSE,
  type ResearchStockProfile,
} from "./universe";
import type {
  AwarenessStage,
  ChiNextEmpiricalGateStatus,
  EvidenceTag,
  IntradayThreeScenarios,
  ResearchPool,
  SentimentStage,
  ShortTermModeId,
  ShortTermWeightRegime,
  SystemId,
  ThemeRole,
  ValueInflectionTag,
} from "./types";

/**
 * 统一推荐标的模型（严格包含用户要求的全部核心要素 + 统一规范第 6 条）
 */
export interface LiveRecommendationItem {
  id: string;
  systemId: SystemId;
  systemTitle: string;
  code: string;
  symbol: string;
  name: string;
  /** 所属板块（如 创业板 / 科创板 / 沪市主板 / 深市主板） */
  boardLabel: string;
  /** 细分行业 / 赛道 */
  sector: string;
  /** 命中的具体选股模式或模型 */
  matchedModel: string;
  /** 三池建议（正式研究池 / 条件观察池 / 潜伏研究池） */
  pool: ResearchPool;
  /** [C] 量化初始研究评分（0-100，严正声明未校准不等于胜率） */
  score: number;
  /** 体系三专用：三套独立分（确定性 / 高赔率 / 交易价值），严禁混算 */
  independentScores?: {
    certainty: number;
    highOdds: number;
    trading: number;
  };
  /** 真实最新收盘价（未复权，来自同花顺/公开实时行情 [K]） */
  latestClose: number;
  changePct: number | null;
  turnoverAmountBillion: number | null;
  marketCapBillion: number | null;
  /** 流通市值（亿元，来自腾讯 parts[44]；缺失时严格保留 null） */
  floatMarketCapBillion?: number | null;
  turnoverRatePct: number | null;
  peTtm: number | null;
  pb: number | null;
  pos52wPct: number | null;
  /** 预期买入价格区间（元） */
  buyZoneLow: number;
  buyZoneHigh: number;
  maxAcceptablePrice: number;
  /** 预期止盈价格（元）与潜在空间(%) */
  takeProfitPrice: number;
  expectedUpsidePct: number;
  /** 预期止损触发价（元）与潜在回撤(%) */
  stopLossPrice: number;
  expectedDownsidePct: number;
  /** 预期盈亏比（潜在上涨 / 潜在止损） */
  payoffRatio: number;
  /** 预计持有期限 */
  holdHorizon: string;
  /** 核心推荐理由（引用真实行情、估值、量价与52周位置 [K]/[C]） */
  recommendReason: string;
  /** 目前的市场炒作逻辑与催化 [I] */
  hypeLogic: string;
  /** 预期存在的风险提示与取消条件 [G] */
  riskWarning: string;
  /** 次日盘中/条件确认要点 */
  triggerCondition: string;
  /** 证据标签 */
  evidenceTags: EvidenceTag[];
  /** 体系一 V1.1：正交化主策略 ID（M1–M5）与完整标签 */
  strategyModeId?: ShortTermModeId;
  strategyTag?: string;
  themeRole?: ThemeRole;
  /** 体系一 V1.1：动态权重体制说明 */
  weightRegimeLabel?: string;
  /** 体系一 V1.1 第三层：独立反向证据与尾部风险仓位系数（0~1.0，不混入100分总分） */
  positionRiskFactor?: number;
  positionRiskNotes?: string[];
  /** 体系一 V1.1：次日 09:15–10:00 三情景预案（If-Then）与核心反证 */
  intradayScenarios?: IntradayThreeScenarios;
  /** 体系二 V1.1：盈利含金量（PE/PCF 净现比）、拐点标签、三情景概率加权 EV 与凸性比 */
  cashflowToProfitRatio?: number | null;
  inflectionTag?: ValueInflectionTag;
  probabilityWeightedEvPct?: number | null;
  convexityRatio?: number | null;
  halfKellyCapPct?: number | null;
  /** 体系三 V1.1：动态市场隐含认知度纠偏 & 三榜共振归属 */
  staticAwareness?: AwarenessStage;
  impliedAwareness?: AwarenessStage;
  awarenessDrift?: "overheated" | "underpriced_pullback" | "aligned";
  awarenessExplanation?: string;
  aiResonanceBoards?: Array<"确定性榜" | "高赔率榜" | "交易榜">;
  /** 体系四 V1.1：样本内实证 EV 门控状态、OOS 净 EV 与 Wilson 95% 胜率置信区间 */
  empiricalGateStatus?: ChiNextEmpiricalGateStatus;
  empiricalOosEvPct?: number | null;
  empiricalWilsonCi?: [number | null, number | null];
  /** Milestone 3：来源池标记（支持核心池 core_pool 与 72 股池外动态雷达 radar_external 同台 A/B 对照） */
  sourceType?: "core_pool" | "radar_external";
  radarTag?: string;
  radarEventUrl?: string;
  /** P0-1 / P1：风控核验透明化元数据（公告风控核验时间、风控源状态、同花顺财报报告期与预案撤销状态） */
  riskCheckedAt?: string;
  riskSourceStatus?: "verified_clean" | "risk_vetoed" | "degraded_blocked";
  riskAuditSummary?: string;
  financialReportPeriod?: string | null;
  financialSnapshot?: {
    reportPeriod: string | null;
    weightedAvgRoe: number | null;
    deductWeightedAvgRoe: number | null;
    netMargin: number | null;
    isDeepLoss: boolean;
    pcfNegativeWarning: boolean;
  };
  tradePlanRevoked?: boolean;
  /** 熔断解耦标记：当标的是因 Level 2 空仓熔断或体制收紧被拦截、仅作为「观察候选」展示时写入 */
  circuitBlockedByLevel?: 1 | 2;
  circuitBlockedReason?: string;
}

export type SignalSourceType = "core_pool" | "radar_external";

/**
 * Milestone 3：股票级 T0 冻结信号快照（供 daily_signal_snapshots 落库与 T+1/T+5 OOS 实盘对照）
 */
export interface EvaluatedSignalSnapshot {
  symbol: string;
  stockName: string;
  board: string;
  sourceType: SignalSourceType;
  radarTag: string | null;
  passedHardFilter: boolean;
  filterRejectReason: string | null;
  engine1Score: number | null;
  engine2Score: number | null;
  engine3Score: number | null;
  engine4Score: number | null;
  recommendedSystems: SystemId[];
  t0Close: number;
  t0TurnoverWan: number | null;
  circuitBreakerLevel: 0 | 1 | 2;
}

export interface DualPoolClosedLoopSummary {
  corePoolEvaluated: number;
  radarExternalEvaluated: number;
  radarExternalPassedFilter: number;
  radarExternalRecommended: number;
  cninfoRiskVetoedCount: number;
  breadthSource: "full_market_5200" | "sample_72";
  circuitBreakerLevel: 0 | 1 | 2;
}

export interface ValueMarketContext {
  version: "V1.1";
  scannedCount: number;
  vetoedCount: number;
  vetoSamples: Array<{ name: string; code: string; reason: string }>;
  avgCashflowCoverage: number | null;
  rightSideCount: number;
}

export interface AiIndustryRankingsContext {
  version: "V1.1";
  certaintyTop: LiveRecommendationItem[];
  highOddsTop: LiveRecommendationItem[];
  tradingTop: LiveRecommendationItem[];
  resonanceItems: LiveRecommendationItem[];
  overheatedDowngradedCount: number;
  secondaryGapCount: number;
}

export interface ChiNextMarketContext {
  version: "V1.1";
  latestTradeDate: string | null;
  universeScope: string;
  regimeOk: boolean;
  regimeLabel: string;
  aboveMa10RatioPct: number | null;
  enabledPatterns: string[];
  disabledPatterns: string[];
  watchPatterns: string[];
  samplingBiasNote: string;
}

export interface ShortTermThemeLadder {
  themeName: string;
  categoryHint: string;
  avgChangePct: number;
  totalTurnoverBillion: number;
  stockCount: number;
  isEbbing: boolean;
  leaders: Array<{
    code: string;
    name: string;
    role: ThemeRole;
    changePct: number;
    turnoverBillion: number;
  }>;
}

export interface ShortTermMarketContext {
  version: "V1.1";
  stage: SentimentStage;
  maxPositionLabel: string;
  maxPositionPct: number;
  weightRegime: ShortTermWeightRegime;
  weightRegimeLabel: string;
  circuitBreakerTriggered: boolean;
  circuitBreakerLevel?: 0 | 1 | 2;
  breadthSource?: "full_market_5200" | "sample_72";
  fullMarketMetrics?: {
    totalActiveNonSt: number;
    upRatioPct: number;
    medianReturnPct: number;
    limitUpCount: number;
    limitDownCount: number;
    blownBoardRatePct: number | null;
    totalTurnoverBillion: number;
  };
  circuitBreakerSummary: string;
  sampleMetrics: {
    scannedCount: number;
    upCount: number;
    upRatioPct: number;
    strongUpCount: number;
    bigLossCount: number;
    bigLossRatePct: number;
    mainBoardAvgPct: number;
    growth20cmAvgPct: number;
    smallCapAvgPct: number;
    largeCapAvgPct: number;
    totalTurnoverBillion: number;
  };
  topThemes: ShortTermThemeLadder[];
  ebbingThemes: string[];
  modePoolCounts: Record<ShortTermModeId, number>;
  dataGaps: string[];
}

export type EmptyGroupReasonKind =
  | "circuit_breaker_blocked"
  | "no_strategy_match"
  | "risk_source_degraded";

export interface FullMarketFunnelSummary {
  mode: "full_market_2stage" | "dual_pool_legacy";
  /** 全市场目录总家数（如 5,225 只） */
  catalogTotal: number;
  /** 第一阶段实扫有效非ST家数（如 5,028 只） */
  scannedValidCount: number;
  /** 第一阶段全市场粗筛合并核心池后进入第二阶段精算的候选股数 */
  coarseCandidateCount: number;
  /** 第二阶段通过硬过滤并进入四大体系评分引擎的股数 */
  stage2EvaluatedCount: number;
  /** 30 日法定公告排雷一票否决拦截家数 */
  riskVetoedCount: number;
  /** 公告风控源异常 Fail-Closed 拦截家数 */
  riskUnavailableCount: number;
  /** 两阶段全市场扫描总耗时（毫秒） */
  scanDurationMs: number;
  /** 快照完整性校验是否达标（>=85% 且标准目录 >=4,500 只） */
  isComplete: boolean;
  completenessReason: string | null;
  /** 第一阶段各体系按基础门槛在全市场粗筛命中的原始家数 */
  perSystemCoarseCounts: Record<SystemId, number>;
}

export interface SystemRecommendationGroup {
  systemId: SystemId;
  title: string;
  horizon: string;
  focusSummary: string;
  scannedCount: number;
  items: LiveRecommendationItem[];
  /** 忽略熔断拦截，仅按策略本身条件 + 30日公告排雷命中的观察候选列表 */
  watchItems?: LiveRecommendationItem[];
  /** 策略本身原始命中总数（忽略熔断、已过公告排雷） */
  rawMatchedCount?: number;
  /** 因 Level 2 熔断或体制收紧未进入正式建议的标的数 */
  circuitBlockedCount?: number;
  /** 当正式建议为 0 只时的显式根因分类 */
  emptyReasonKind?: EmptyGroupReasonKind | null;
  /** 当正式建议为 0 只时的可读根因说明 */
  emptyReasonDetail?: string | null;
  methodologyNote: string;
}

export interface MultiSystemRecommendationsResponse {
  generatedAt: string;
  dataSource: DataSourceMeta;
  universeTotal: number;
  groups: Record<SystemId, SystemRecommendationGroup>;
  shortTermMarketContext?: ShortTermMarketContext;
  valueMarketContext?: ValueMarketContext;
  aiIndustryRankings?: AiIndustryRankingsContext;
  chiNextMarketContext?: ChiNextMarketContext;
  dualPoolSummary?: DualPoolClosedLoopSummary;
  /** 两阶段全市场漏斗扫描统计口径（5,225 全量粗筛 -> 候选精算 -> 排雷拦截） */
  fullMarketFunnel?: FullMarketFunnelSummary;
  /** 同日历史快照版本标识 */
  versionId?: string;
  /** P0-1 / P0-2 / P1：全局风控核验时间与公告源可用状态 */
  riskCheckedAt?: string;
  riskSourceStatus?: "verified_clean" | "partial_degraded" | "degraded_blocked";
  /** 全量（核心池 + 池外雷达）单票打分与过滤快照，供 Milestone 3 冻结落库 */
  evaluatedSignals?: EvaluatedSignalSnapshot[];
  crossSystemResonances: Array<{
    code: string;
    name: string;
    boardLabel: string;
    sector: string;
    latestClose: number;
    systems: SystemId[];
  }>;
  disclaimer: string;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/**
 * Batch 3B 流通市值解析与空值保护：
 * - 优先使用真实流通市值 `floatMarketCap`（腾讯 parts[44]），严禁把 0 / 负数 / NaN 当作有效值；
 * - 若 `floatMarketCap` 缺失，`floatCap` 严格保持 `null`（绝不伪造），体量分档 `capForSizing` 仅在总市值 `marketCap` 有效时做保守回退；
 * - 若两者均缺失/无效，返回 `{ floatCap: null, capForSizing: null }` 触发上游 Fail-Closed 拦截。
 */
export function resolveEffectiveFloatCapBillion(
  s: Pick<StockItem, "floatMarketCap" | "marketCap">
): { floatCap: number | null; capForSizing: number | null } {
  const rawFloat = s.floatMarketCap;
  const validFloat =
    typeof rawFloat === "number" && Number.isFinite(rawFloat) && rawFloat > 0
      ? round2(rawFloat)
      : null;
  const rawTotal = s.marketCap;
  const validTotal =
    typeof rawTotal === "number" && Number.isFinite(rawTotal) && rawTotal > 0
      ? round2(rawTotal)
      : null;
  return {
    floatCap: validFloat,
    capForSizing: validFloat ?? validTotal,
  };
}

function calcPos52w(s: StockItem): number | null {
  if (s.high52w === null || s.low52w === null || s.high52w <= s.low52w) return null;
  return round2(((s.latestPrice - s.low52w) / (s.high52w - s.low52w)) * 100);
}

function buildPlanPrices(params: {
  close: number;
  buyLowFactor: number;
  buyHighFactor: number;
  maxAcceptFactor: number;
  tpFactor: number;
  slFactor: number;
  high52w: number | null;
  low52w: number | null;
  pos52wPct?: number | null;
  capTpBy52w?: boolean;
}) {
  return buildDynamicPlanPrices({
    ...params,
    capTpBy52w: params.capTpBy52w ?? true,
  });
}

/**
 * 体系一单票全链路评估纯函数（供主扫描循环与自动化回归测试共用，杜绝逻辑双份漂移）：
 * 涵盖 P0-1 公告 Fail-Closed、P0-2 财务深度亏损底线（放行季节性负现金流成长股）、
 * P0-3 互斥 capTag、真实板块人数≥3 龙头校验（含缩量涨停豁免）、严格 M4、动态 52 周压力位与零 null 放行。
 */
export interface ShortTermSingleCandidateInput {
  stock: StockItem;
  profile: ResearchStockProfile;
  radarSeed?: ExternalRadarSeedCandidate;
  riskAudit: StockRiskAuditResult | null;
  financials?: FinancialIndicatorsSnapshot | null;
  themeName: string;
  themeStockCount: number;
  themeRank?: number;
  isThemeEbbing: boolean;
  rankInTheme: number;
  isMaxAmtInTheme: boolean;
  detectedStage: SentimentStage;
  recommendedModes: ShortTermModeId[];
  weightRegime: ShortTermWeightRegime;
  weightRegimeLabel: string;
  effectiveMaxPosLabel: string;
  largeCapAvgPct: number;
  smallCapAvgPct: number;
  sampleCircuitBreaker: boolean;
  stageIsForcedEmpty?: boolean;
  volMult5d?: number | null;
}

export interface ShortTermSingleCandidateOutput {
  passed: boolean;
  /** 策略本身全部达标（含 30 日公告排雷），仅被 Level 2 熔断/强制空仓拦截 */
  blockedOnlyByCircuitBreaker?: boolean;
  vetoReasons: string[];
  score: number | null;
  positionRiskFactor: number;
  pool: ResearchPool;
  capTag: ReturnType<typeof classifyCapTag>;
  themeRole: ThemeRole;
  modeId: ShortTermModeId | null;
  riskSourceStatus: "verified_clean" | "risk_vetoed" | "degraded_blocked";
  item: LiveRecommendationItem | null;
  /** 仅当 blockedOnlyByCircuitBreaker 为 true 时输出的降级观察候选卡片 */
  watchItem?: LiveRecommendationItem | null;
}

export function evaluateShortTermSingleCandidate(
  ctx: ShortTermSingleCandidateInput
): ShortTermSingleCandidateOutput {
  const s = ctx.stock;
  const prof = ctx.profile;
  const chg = s.changePct ?? 0;
  const amp = s.amplitude ?? 0;
  const amt =
    s.turnoverAmount !== null && Number.isFinite(s.turnoverAmount)
      ? s.turnoverAmount
      : null;
  const turn =
    s.turnoverRate !== null && Number.isFinite(s.turnoverRate)
      ? s.turnoverRate
      : null;
  const { floatCap, capForSizing: cap } = resolveEffectiveFloatCapBillion(s);
  const validTotalCap =
    s.marketCap !== null && Number.isFinite(s.marketCap) && s.marketCap > 0
      ? round2(s.marketCap)
      : null;
  const pos52 = calcPos52w(s);
  const ret5d = calc5dReturnPct(s);
  const is20cm = s.board === "CYB" || s.board === "KCB";
  const is30cm = s.board === "BSE";

  const isSealedLimitUp = is30cm
    ? chg >= 29.3
    : is20cm
    ? chg >= 19.3
    : chg >= 9.7;
  const isOneWordLimitUp = isSealedLimitUp && amp <= 0.5;

  const capTag = classifyCapTag(cap, turn);
  const themeRole = classifyThemeRole({
    rankInTheme: ctx.rankInTheme,
    themeStockCount: ctx.themeStockCount,
    changePct: chg,
    turnoverRatePct: turn,
    turnoverAmountBillion: amt,
    marketCapBillion: cap,
    is20cm,
    isSealedLimitUp,
    ret5dPct: ret5d,
    isMaxAmtInTheme: ctx.isMaxAmtInTheme,
    capTag,
  });

  const modeId = classifyShortTermMode({
    changePct: chg,
    amplitude: amp,
    ret5dPct: ret5d,
    pos52wPct: pos52,
    marketCapBillion: cap,
    turnoverRatePct: turn,
    turnoverAmountBillion: amt,
    volMult5d: ctx.volMult5d ?? null,
    is20cm,
    isSealedLimitUp,
    capTag,
  });

  // P0-1 Fail-Closed：公告风控核验状态判定
  const riskStatus: "verified_clean" | "risk_vetoed" | "degraded_blocked" = !ctx.riskAudit
    ? "degraded_blocked"
    : ctx.riskAudit.status === "risk_vetoed"
    ? "risk_vetoed"
    : ctx.riskAudit.status === "source_unavailable"
    ? "degraded_blocked"
    : "verified_clean";

  // P0-2 财务底线评估（PE<0 或 扣非ROE<0且净利率<0 -> 深度亏损硬规则；季节性 PCF<0 不一票否决）
  const finGuard = evaluateFinancialHealthGuard({
    peTtm: s.peTtm,
    pcfTtm: s.pcfTtm ?? null,
    weightedAvgRoe: ctx.financials?.weightedAvgRoe ?? null,
    deductWeightedAvgRoe: ctx.financials?.deductWeightedAvgRoe ?? null,
    netMargin: ctx.financials?.netMargin ?? null,
    reportPeriod: ctx.financials?.reportPeriod ?? null,
  });

  // P0-3 动态 52 周/前高强压力位锚定，真实激活 netPayoffRatio < 1.5 否决门
  const plan = buildDynamicPlanPrices({
    close: s.latestPrice,
    buyLowFactor: chg >= 4 ? 0.975 : 0.985,
    buyHighFactor: chg >= 4 ? 1.012 : 1.008,
    maxAcceptFactor: is20cm ? 1.038 : 1.028,
    tpFactor: is20cm ? 1.14 : 1.105,
    slFactor: is20cm ? 0.94 : 0.952,
    high52w: s.high52w,
    low52w: s.low52w,
    pos52wPct: pos52,
    capTpBy52w: true,
  });
  const netUpside = Math.max(0, plan.expectedUpsidePct - 0.25);
  const netDownside = plan.expectedDownsidePct + 0.25;
  const netPayoffRatio = netDownside > 0 ? round2(netUpside / netDownside) : 0;

  // 第一层：策略本身 6 项一票否决门（先与全局 Level 2 熔断解耦，以便准确区分「策略无命中」与「被熔断拦截」）
  const hasMissingCriticalFields =
    s.latestPrice <= 0 ||
    amt === null ||
    turn === null ||
    cap === null ||
    riskStatus === "degraded_blocked";

  const isCircuitBlocked = Boolean(ctx.sampleCircuitBreaker || ctx.stageIsForcedEmpty);

  const strategyVetoFlags = {
    missingDataOrFalsified: hasMissingCriticalFields,
    complianceOrFundamentalMine:
      s.isSt || s.isSuspended || riskStatus === "risk_vetoed",
    regulatoryAnomalySuppression:
      ret5d !== null && ret5d >= (is20cm ? 45 : 30),
    unfillableOrIlliquid: amt === null || amt < 3 || isOneWordLimitUp,
    ebbingThemeOrCircuitBreaker: ctx.isThemeEbbing && !isSealedLimitUp,
    negativeEvPayoff: netPayoffRatio < 1.5,
  };

  // 第二层：6 维度 0–100 原始分（严控假题材/未分类/低换手/暴跌反抽虚高分）
  const hasRealTheme =
    ctx.themeName !== "未分类独立标的" &&
    ctx.themeStockCount >= 3 &&
    ctx.themeRank !== undefined;
  const themeContinuityRaw = hasRealTheme
    ? Math.max(68, 94 - ((ctx.themeRank ?? 5) - 1) * 5)
    : ctx.isThemeEbbing
    ? 25
    : 52;

  const leaderAdvantageRaw =
    themeRole === "空间龙头" || themeRole === "情绪龙头"
      ? 88
      : themeRole === "容量中军" || themeRole === "题材龙头"
      ? 80
      : themeRole === "趋势核心" || themeRole === "换手核心"
      ? 72
      : themeRole === "低位先锋"
      ? 66
      : 54;

  let volumePriceRaw = 56;
  if (isSealedLimitUp) {
    // 有效涨停封板（含缩量加速涨停）给予量价主动进攻高分，不因换手偏低误杀
    volumePriceRaw += 32;
  } else {
    if (turn !== null && turn >= 5 && turn <= 18) volumePriceRaw += 18;
    else if (turn !== null && turn >= 3 && turn < 5) volumePriceRaw += 8;
    else if (turn !== null && turn > 18 && turn <= 25) volumePriceRaw += 10;

    if (chg >= 2 && chg <= 12) volumePriceRaw += 12;
    else if (chg > -3 && chg < 2 && (ret5d ?? -99) > 1.5) volumePriceRaw += 8;

    if (ret5d !== null && ret5d < 0) volumePriceRaw -= 12;
  }
  if ((amt ?? 0) >= 15) volumePriceRaw += 6;
  else if ((amt ?? 0) >= 5) volumePriceRaw += 3;

  let positionAndGapRaw = 60;
  if (pos52 !== null) {
    if (pos52 >= 25 && pos52 <= 68) positionAndGapRaw = ret5d !== null && ret5d > 0 ? 84 : 64;
    else if (pos52 > 68 && pos52 <= 82) positionAndGapRaw = 70;
    else if (pos52 < 25) positionAndGapRaw = ret5d !== null && ret5d > 0 ? 74 : 50;
    else positionAndGapRaw = 48;
  } else {
    positionAndGapRaw = 45;
  }

  const sentimentFitRaw =
    modeId !== null && ctx.recommendedModes.includes(modeId) ? 88 : modeId !== null ? 62 : 40;

  let netPayoffLiquidityRaw = 58;
  if (netPayoffRatio >= 2.0) netPayoffLiquidityRaw += 20;
  else if (netPayoffRatio >= 1.65) netPayoffLiquidityRaw += 14;
  else if (netPayoffRatio >= 1.5) netPayoffLiquidityRaw += 8;
  if ((amt ?? 0) >= 15) netPayoffLiquidityRaw += 14;
  else if ((amt ?? 0) >= 6) netPayoffLiquidityRaw += 9;

  // 第三层：独立反向证据与尾部风险仓位系数（按 10CM/20CM/30CM 板块分档设置拥挤度红线，消灭 10CM chg>15 死代码）
  const distTo52wHighPct =
    s.high52w !== null && s.high52w > s.latestPrice
      ? round2(((s.high52w - s.latestPrice) / s.latestPrice) * 100)
      : null;
  const crowdTurnWarn = is30cm ? 25 : is20cm ? 22 : 18;
  const crowdChgWarn = is30cm ? 15 : is20cm ? 10 : 6;
  const crowdPosWarn = is30cm ? 82 : is20cm ? 82 : 80;
  const crowdTurnAbandon = is30cm ? 32 : is20cm ? 28 : 25;
  const crowdChgAbandon = is30cm ? 20 : is20cm ? 14 : 7.5;
  const crowdPosAbandon = is30cm ? 90 : is20cm ? 90 : 88;

  const abandonDueToCrowding =
    !isSealedLimitUp &&
    (turn ?? 0) > crowdTurnAbandon &&
    chg > crowdChgAbandon &&
    (pos52 ?? 0) > crowdPosAbandon;
  const crowdedHotSeatOrQuant =
    abandonDueToCrowding ||
    (!isSealedLimitUp &&
      (turn ?? 0) > crowdTurnWarn &&
      chg > crowdChgWarn &&
      (pos52 ?? 0) > crowdPosWarn);

  const riskFlags = {
    crowdedHotSeatOrQuant,
    abandonDueToCrowding,
    styleHeadwindDrain:
      capTag === "小盘情绪" && ctx.largeCapAvgPct - ctx.smallCapAvgPct >= 1.5,
    heavyOverheadTrappedZone:
      distTo52wHighPct !== null && distTo52wHighPct <= 8 && (turn ?? 0) < 3 && !isSealedLimitUp,
  };

  const evalRes = evaluateShortTermScore(
    {
      themeContinuity: Math.min(100, Math.max(0, themeContinuityRaw)),
      leaderAdvantage: Math.min(100, Math.max(0, leaderAdvantageRaw)),
      volumePriceSupport: Math.min(100, Math.max(0, volumePriceRaw)),
      positionAndGap: Math.min(100, Math.max(0, positionAndGapRaw)),
      sentimentFit: Math.min(100, Math.max(0, sentimentFitRaw)),
      netPayoffLiquidity: Math.min(100, Math.max(0, netPayoffLiquidityRaw)),
    },
    strategyVetoFlags,
    {
      weightRegime: ctx.weightRegime,
      riskFlags,
      circuitBreakerTriggered: false,
      threshold: 75,
    }
  );

  const extraVetoReasons = [...evalRes.eliminationReasons];
  if (isCircuitBlocked) {
    extraVetoReasons.push("全市场/情绪周期触发 Level 2 空仓熔断防守（建议总仓位上限 0%）");
  }
  if (riskStatus === "risk_vetoed") {
    const hit = ctx.riskAudit?.riskEvents[0];
    extraVetoReasons.push(
      `巨潮法定公告一票否决（${hit?.announcementDate ?? ""} 命中「${hit?.matchedKeyword ?? "监管/减值/减持"}」）：《${hit?.title ?? "重大风险公告"}》`
    );
  } else if (riskStatus === "degraded_blocked") {
    extraVetoReasons.push(
      ctx.riskAudit?.failClosedReason ?? "公告风控源不可用，未通过合规核验"
    );
  }
  if (modeId === null) {
    extraVetoReasons.push("不符合 M1–M5 任一有效交易形态（杜绝把弱反抽强行归类）");
  }

  // 叠加财务底线扣分与仓位系数硬封顶（深度亏损禁入 formal 且仓位 <= 0.5）
  const rawScore =
    evalRes.totalScore !== null && evalRes.passedHardGates
      ? Math.max(0, round2(evalRes.totalScore - finGuard.scorePenalty))
      : 0;
  const finalRiskFactor =
    evalRes.passedHardGates && riskStatus === "verified_clean" && modeId !== null
      ? round2(Math.min(evalRes.positionRiskFactor, finGuard.maxPositionRiskFactor))
      : 0;
  const combinedRiskNotes = [
    ...evalRes.positionRiskNotes,
    ...finGuard.riskNotes,
  ];

  // 决定最终三池归属（深度亏损 / Fail-Closed / 缺字段严禁进入 formal 正式池！）
  let finalPool: ResearchPool = "eliminated";
  const allStrategyGatesPassed =
    evalRes.passedHardGates &&
    riskStatus === "verified_clean" &&
    modeId !== null &&
    finalRiskFactor > 0;

  if (allStrategyGatesPassed) {
    if (
      evalRes.suggestedPool === "formal" &&
      rawScore >= 75 &&
      !finGuard.forbidSystem1Formal &&
      pos52 !== null &&
      ret5d !== null
    ) {
      finalPool = "formal";
    } else if (rawScore >= 72) {
      finalPool = "conditional";
    } else {
      finalPool = "lurking";
    }
  }

  if (!allStrategyGatesPassed || rawScore < 72) {
    return {
      passed: false,
      blockedOnlyByCircuitBreaker: false,
      vetoReasons: extraVetoReasons,
      score: evalRes.passedHardGates && riskStatus === "verified_clean" ? rawScore : 0,
      positionRiskFactor: isCircuitBlocked ? 0 : finalRiskFactor,
      pool: isCircuitBlocked ? "eliminated" : finalPool,
      capTag,
      themeRole,
      modeId,
      riskSourceStatus: riskStatus,
      item: null,
      watchItem: null,
    };
  }

  const modeDef = SHORT_TERM_MODES.find((m) => m.id === modeId)!;
  const boardTag = is30cm
    ? "30CM北交所"
    : is20cm
    ? "20CM创业板与科创板"
    : "10CM主板";
  const awarenessTag = hasRealTheme ? "明线共识" : "暗线潜伏";
  const strategyTag = `${modeDef.name} | ${boardTag} | ${awarenessTag} | ${capTag}`;

  const intradayScenarios: IntradayThreeScenarios = {
    beatExpectation: `若次日 09:25 竞价高开至 ¥${plan.buyZoneHigh.toFixed(2)}–¥${plan.maxAcceptablePrice.toFixed(2)} 且量比明显放大、所属「${ctx.themeName}」前排强助攻，严守最高追价上限 ¥${plan.maxAcceptablePrice.toFixed(2)}，仅在回踩分时均价线（VWAP）承接企稳或换手放量封板时切换介入。`,
    meetExpectation: `若平开或小幅波动落入条件买入区间 ¥${plan.buyZoneLow.toFixed(2)}–¥${plan.buyZoneHigh.toFixed(2)}，等待 09:30–10:00 分时不破前收/均价线且出现放量主动拐点后分批介入（遵循情绪总仓位上限 ${ctx.effectiveMaxPosLabel} × 单票系数 ${finalRiskFactor}）。`,
    missExpectation: `若低开核按钮、开盘 15 分钟放量跌破 ¥${plan.stopLossPrice.toFixed(2)} 或「${ctx.themeName}」同梯队前排掉队形成负反馈，直接放弃买入，严禁主观抄底。`,
    invalidationSignals: [
      `次日竞价高开超过最高接受价 ¥${plan.maxAcceptablePrice.toFixed(2)}（盈亏比破坏，自动取消）`,
      `盘中有效跌破硬止损位 ¥${plan.stopLossPrice.toFixed(2)} 或 3–5 个交易日未脱离成本区（时间止损退出）`,
    ],
  };

  const item: LiveRecommendationItem = {
    id: `ST-${s.code}`,
    systemId: "short-term",
    systemTitle: "最强交易机会 V1.1",
    code: s.code,
    symbol: s.symbol,
    name: s.name,
    boardLabel: BOARD_FULL_LABELS[s.board],
    sector: prof.sector,
    matchedModel: `${modeDef.name} · ${themeRole}`,
    strategyModeId: modeId,
    strategyTag,
    themeRole,
    weightRegimeLabel: ctx.weightRegimeLabel,
    positionRiskFactor: finalRiskFactor,
    positionRiskNotes: combinedRiskNotes,
    pool: finalPool,
    score: Math.round(rawScore),
    latestClose: s.latestPrice,
    changePct: s.changePct,
    turnoverAmountBillion: amt !== null ? round2(amt) : null,
    marketCapBillion: validTotalCap,
    floatMarketCapBillion: floatCap,
    turnoverRatePct: turn,
    peTtm: s.peTtm,
    pb: s.pb,
    pos52wPct: pos52,
    ...plan,
    payoffRatio: netPayoffRatio,
    holdHorizon: "1–5 个交易日（3–5日不脱离成本区时间止损，严守 T+1）",
    recommendReason: `【${ctx.detectedStage} · ${themeRole}${ctx.radarSeed ? " · 池外雷达新发现" : ""}】收盘 ¥${s.latestPrice.toFixed(2)}（${chg >= 0 ? "+" : ""}${chg.toFixed(2)}%），成交额 ${(amt ?? 0).toFixed(1)} 亿、换手 ${(turn ?? 0).toFixed(2)}%${pos52 !== null ? `、52周 ${pos52.toFixed(0)}% 分位` : ""}${ret5d !== null ? `、近5日 ${ret5d >= 0 ? "+" : ""}${ret5d.toFixed(1)}%` : ""}；巨潮近30日公告逐股核验无致命利空，通过全部 6 项一票否决门，动态加权核心分 ${rawScore.toFixed(1)}，动态压力位扣费净盈亏比 ${netPayoffRatio}:1，独立风险仓位系数 ×${finalRiskFactor}。`,
    hypeLogic: prof.hypeLogic,
    riskWarning: `${prof.structuralRisks}${combinedRiskNotes.length > 0 ? `；【风控与财务提示】${combinedRiskNotes.join("；")}` : ""}；高开超 ¥${plan.maxAcceptablePrice.toFixed(2)} 自动放弃，跌破 ¥${plan.stopLossPrice.toFixed(2)} 硬止损。`,
    triggerCondition: `09:15–10:00 按三情景执行：不超 ¥${plan.maxAcceptablePrice.toFixed(2)}、回踩 VWAP 承接且「${ctx.themeName}」无负反馈；不及预期直接放弃。`,
    evidenceTags: ["K", "C", "I"],
    intradayScenarios,
    sourceType: ctx.radarSeed ? "radar_external" : "core_pool",
    radarTag: ctx.radarSeed?.radarLabel,
    radarEventUrl: ctx.radarSeed?.eventUrl,
    riskCheckedAt: ctx.riskAudit?.riskCheckedAt,
    riskSourceStatus: riskStatus,
    riskAuditSummary: "巨潮近30日逐股定向公告核验通过（无监管警示/立案/减值/减持）",
    financialReportPeriod: ctx.financials?.reportPeriod ?? null,
    financialSnapshot: {
      reportPeriod: ctx.financials?.reportPeriod ?? null,
      weightedAvgRoe: ctx.financials?.weightedAvgRoe ?? null,
      deductWeightedAvgRoe: ctx.financials?.deductWeightedAvgRoe ?? null,
      netMargin: ctx.financials?.netMargin ?? null,
      isDeepLoss: finGuard.isDeepLoss,
      pcfNegativeWarning: finGuard.isPcfNegative && !finGuard.isDeepLoss,
    },
    tradePlanRevoked: false,
  };

  if (isCircuitBlocked) {
    const circuitReason = `市场处于「${ctx.detectedStage}」触发 Level 2 空仓熔断（建议短线总仓位 0%），本标的仅满足策略本身量化条件与 30 日法定公告排雷，已降级转入「观察候选」，严禁计入正式仓位。`;
    const watchItem: LiveRecommendationItem = {
      ...item,
      pool: "conditional",
      positionRiskFactor: 0,
      positionRiskNotes: [
        `【熔断观察降级】${circuitReason}（忽略熔断时的策略参考仓位系数 ×${finalRiskFactor}）`,
        ...combinedRiskNotes,
      ],
      recommendReason: `【观察候选·被 Level 2 熔断拦截】${item.recommendReason}`,
      triggerCondition: `【熔断观察模式·严禁直接满仓追高】仅供复盘对照策略有效性；待大盘脱离 Level 2 熔断且情绪转暖后，再参考原条件：${item.triggerCondition}`,
      circuitBlockedByLevel: 2,
      circuitBlockedReason: circuitReason,
    };

    return {
      passed: false,
      blockedOnlyByCircuitBreaker: true,
      vetoReasons: [circuitReason],
      score: rawScore,
      positionRiskFactor: 0,
      pool: "eliminated",
      capTag,
      themeRole,
      modeId,
      riskSourceStatus: riskStatus,
      item: null,
      watchItem,
    };
  }

  return {
    passed: true,
    blockedOnlyByCircuitBreaker: false,
    vetoReasons: [],
    score: rawScore,
    positionRiskFactor: finalRiskFactor,
    pool: finalPool,
    capTag,
    themeRole,
    modeId,
    riskSourceStatus: riskStatus,
    item,
    watchItem: null,
  };
}

function calc5dReturnPct(s: StockItem): number | null {
  if (s.sparkline5d.length < 2) return null;
  const first = s.sparkline5d[0];
  const last = s.sparkline5d[s.sparkline5d.length - 1];
  if (!first || first <= 0) return null;
  return round2(((last - first) / first) * 100);
}

interface RealChiNextJsonCandidate {
  code: string;
  name: string;
  pattern_id: string;
  pattern_name: string;
  empirical_gate_status?: ChiNextEmpiricalGateStatus;
  trade_date: string;
  close_raw: number | null;
  pct_chg: number | null;
  clv: number | null;
  gain_retention_pct: number | null;
}

interface RealChiNextBacktestRow {
  pattern_id: string;
  pattern_name: string;
  valid_sample_count: number;
  trade_win_rate_pct: number | null;
  wilson_ci_low_pct?: number | null;
  wilson_ci_high_pct?: number | null;
  net_ev_pct: number | null;
  max_drawdown_pct: number | null;
  tail_loss_pct: number | null;
  half_kelly_cap_pct?: number;
  empirical_gate_status?: ChiNextEmpiricalGateStatus;
}

interface RealChiNextReportParsed {
  latest_trade_date?: string;
  universe_scope?: string;
  chinext_sentiment?: {
    regime_ok?: boolean;
    regime_label?: string;
    above_ma10_ratio_pct?: number | null;
    up_count?: number | null;
    total_chinext_active?: number | null;
  };
  in_sample_backtest_by_pattern?: RealChiNextBacktestRow[];
  oos_backtest_by_pattern?: RealChiNextBacktestRow[];
  latest_day_candidates?: RealChiNextJsonCandidate[];
}

async function readChiNextLatestReport(): Promise<{
  candidateMap: Map<string, RealChiNextJsonCandidate>;
  oosByPattern: Map<string, RealChiNextBacktestRow>;
  inSampleByPattern: Map<string, RealChiNextBacktestRow>;
  raw: RealChiNextReportParsed | null;
}> {
  const candidateMap = new Map<string, RealChiNextJsonCandidate>();
  const oosByPattern = new Map<string, RealChiNextBacktestRow>();
  const inSampleByPattern = new Map<string, RealChiNextBacktestRow>();
  try {
    const filePath = path.join(process.cwd(), "data", "research", "chinext-20cm-latest.json");
    const rawText = await readFile(filePath, "utf-8");
    const parsed = JSON.parse(rawText) as RealChiNextReportParsed;
    for (const c of parsed.latest_day_candidates ?? []) {
      candidateMap.set(c.code.toUpperCase(), c);
    }
    for (const r of parsed.oos_backtest_by_pattern ?? []) {
      oosByPattern.set(r.pattern_id, r);
    }
    for (const r of parsed.in_sample_backtest_by_pattern ?? []) {
      inSampleByPattern.set(r.pattern_id, r);
    }
    return { candidateMap, oosByPattern, inSampleByPattern, raw: parsed };
  } catch {
    return { candidateMap, oosByPattern, inSampleByPattern, raw: null };
  }
}

const RADAR_AI_INDUSTRY_RE =
  /AI|算力|芯片|半导体|光模块|光通信|机器人|人形|具身|大模型|液冷|数据中心|固态|储能|低空|商业航天|卫星|量子|脑机|生物制造|新材料|国产替代|高端装备|碳化硅|光电|传感|伺服|智能驾驶|无人机|激光|精密|通信设备|计算机设备|软件开发|自动化设备/i;

const INDUSTRY_MAP_PATH = path.join(
  process.cwd(),
  "data",
  "research",
  "a-share-industry-map.json"
);
let cachedOfficialIndustryMap: Map<string, string> | null = null;

async function loadOfficialIndustryMap(): Promise<Map<string, string>> {
  if (cachedOfficialIndustryMap) return cachedOfficialIndustryMap;
  const map = new Map<string, string>();
  try {
    const raw = await readFile(INDUSTRY_MAP_PATH, "utf-8");
    const parsed = JSON.parse(raw) as {
      items?: Record<string, { i?: string; l?: string | null }>;
    };
    for (const [code, entry] of Object.entries(parsed.items ?? {})) {
      const ind = (entry?.i ?? "").trim();
      if (ind) map.set(code.toUpperCase(), ind);
    }
  } catch {
    // 无本地行业表时按未分类独立标的隔离，绝不拼假主线
  }
  cachedOfficialIndustryMap = map;
  return map;
}

/**
 * 为 72 股池外动态雷达标的构造画像：
 * Batch 3B 修复：sector 严格采用东方财富官方 128 细分行业映射（缺失则标为「未分类行业」），
 * 彻底杜绝将「池外公告催化 / 池外资金异动」等合成标签塞进 themeBuckets 拼出假主线与假龙头！
 */
export function buildSyntheticProfileForRadar(
  seed: ExternalRadarSeedCandidate,
  board: StockItem["board"],
  officialIndustry?: string | null
): ResearchStockProfile {
  const cleanIndustry = (officialIndustry ?? "").trim();
  const sector =
    cleanIndustry && cleanIndustry !== "—" ? cleanIndustry : "未分类行业";

  const combinedText = `${seed.name} ${cleanIndustry} ${seed.eventTitle ?? ""} ${seed.reason}`;
  const aiMatch = RADAR_AI_INDUSTRY_RE.test(combinedText);

  return {
    code: seed.code,
    name: seed.name,
    board,
    sector,
    hypeLogic: seed.reason,
    valueAngle:
      seed.radarType === "value_inflection"
        ? "全市场中小盘低估值拐点"
        : seed.radarType === "catalyst_dark_horse"
        ? `法定公告催化（${seed.radarLabel.replace(/\s*\[K\]/, "")}）`
        : undefined,
    aiChain: aiMatch
      ? {
          tier: "B",
          bottleneck: (seed.eventTitle || seed.radarLabel).slice(0, 28),
          evidenceStage: "E3",
          awarenessStage: "M2",
        }
      : undefined,
    structuralRisks:
      "72股核心池外全市场动态雷达发现标的，须结合巨潮原始公告 PDF 与最新季报复核业绩兑现度，警惕题材一日游与流动性收缩风险",
  };
}

/**
 * 体系四（创业板 20CM）形态识别纯函数（Batch 3B：彻底移除单日快照松弛 P6 / P2 兜底）：
 * - P2（炸板反包）、P3/P4/P5（多日分歧）、P6（两日准涨停二次启动：需前日>=10%、收益保留>=50%、CLV>=0.65、量比>=1.8x）
 *   必须由多日未复权日 K 引擎 (`chinext-20cm-latest.json`) 实盘命中且未过期；
 * - 缺失离线 K 线命中时，仅允许在 `sparkline5d` 严格证明昨日非 20CM 涨停的前提下识别当日非一字首板 `P1`，绝不拿单日涨幅冒充 P6/P2！
 */
export function resolveChiNextPatternMatch(params: {
  scanHit?: Pick<RealChiNextJsonCandidate, "pattern_id"> | null;
  scanIsFresh?: boolean;
  changePct: number;
  amplitude: number;
  sparkline5d: number[];
}): { matchedPid: string | null; fromOfflineKline: boolean } {
  if (params.scanHit && params.scanIsFresh !== false) {
    return { matchedPid: params.scanHit.pattern_id, fromOfflineKline: true };
  }

  // 仅允许严格非连板首板 P1：当日非一字 20CM 涨停 + sparkline5d 证明昨日非涨停
  const isNonOneWord20cmLimit =
    Number.isFinite(params.changePct) &&
    Number.isFinite(params.amplitude) &&
    params.changePct >= 19.3 &&
    params.amplitude > 0.5;

  if (isNonOneWord20cmLimit && params.sparkline5d.length >= 3) {
    const n = params.sparkline5d.length;
    const prev2 = params.sparkline5d[n - 3];
    const prev1 = params.sparkline5d[n - 2];
    if (
      Number.isFinite(prev2) &&
      Number.isFinite(prev1) &&
      prev2 > 0 &&
      prev1 > 0
    ) {
      const prevDayPct = ((prev1 - prev2) / prev2) * 100;
      if (prevDayPct < 19.0) {
        return { matchedPid: "P1", fromOfflineKline: false };
      }
    }
  }

  return { matchedPid: null, fromOfflineKline: false };
}

export interface Stage1CoarseScreenInput {
  allQuotes: RawMarketQuote[];
  catalogTotal: number;
  officialIndustryMap: Map<string, string>;
  chiNextScanCodes: Set<string>;
  riskBlacklistCodes: Set<string>;
  radarSeedCodes: Set<string>;
  coreCodes: Set<string>;
  maxPerSystem?: {
    shortTerm?: number;
    valueReval?: number;
    aiIndustry?: number;
    chiNext20cm?: number;
  };
  maxTotalStage2?: number;
}

export interface Stage1CoarseScreenResult {
  catalogTotal: number;
  scannedValidCount: number;
  perSystemCoarseCounts: Record<SystemId, number>;
  /** 第一阶段全市场初筛命中并去重后的外部候选数量（不含仅靠核心池带入的标的） */
  coarseExternalMatchedCount: number;
  /** 合并核心 72 股 + 公告雷达 + 全市场初筛后进入第二阶段精算的代码列表 */
  selectedStage2Codes: string[];
  /** 每只被全市场初筛命中的代码对应的系统标签集合 */
  coarseSystemsByCode: Map<string, SystemId[]>;
}

/**
 * 第一阶段全市场两阶段漏斗粗筛纯函数（遍历全部 ~5,225 只沪深 A 股最新快照）：
 * - 统一剔除 ST/*ST/退市、停牌/无成交、已知全市场排雷黑名单；
 * - 按四大体系各自基础门槛（短线量价异动、中小盘低估值、AI/新产业赛道流动性、创业板20CM活跃/实盘命中）全量粗筛；
 * - 合并 72 只核心池 + 公告雷达种子 + 各体系排名前列全市场候选进入第二阶段精算与 30 日法定公告排雷。
 */
export function coarseScreenFullMarketCandidates(
  input: Stage1CoarseScreenInput
): Stage1CoarseScreenResult {
  const maxSt = input.maxPerSystem?.shortTerm ?? 36;
  const maxVr = input.maxPerSystem?.valueReval ?? 32;
  const maxAi = input.maxPerSystem?.aiIndustry ?? 32;
  const maxCyb = input.maxPerSystem?.chiNext20cm ?? 32;
  const maxTotalStage2 = input.maxTotalStage2 ?? 185;

  const activeNonSt = input.allQuotes.filter(
    (q) => !q.isSt && !q.isSuspended && q.latestPrice > 0 && q.prevClose > 0
  );

  const stHits: Array<{ code: string; rankScore: number }> = [];
  const vrHits: Array<{ code: string; rankScore: number }> = [];
  const aiHits: Array<{ code: string; rankScore: number }> = [];
  const cybHits: Array<{ code: string; rankScore: number }> = [];

  for (const q of activeNonSt) {
    const code = q.code.toUpperCase();
    if (input.riskBlacklistCodes.has(code)) continue;
    if (q.latestPrice < 1.5) continue;

    const is20cm = q.board === "CYB" || q.board === "KCB";
    const isOneWordLimitUp =
      (is20cm ? q.changePct >= 19.5 : q.changePct >= 9.8) && q.amplitude <= 0.5;
    const amt = q.turnoverAmountBillion;
    const turn = q.turnoverRatePct ?? 0;
    const cap = q.totalCapBillion;
    const officialInd = input.officialIndustryMap.get(code) ?? "";

    // 体系一（最强交易机会）全市场粗筛：非一字板、成交额 >= 3亿、具备活跃动能或放量承接
    if (
      !isOneWordLimitUp &&
      amt >= 3 &&
      (q.changePct >= 3 || (q.changePct >= 1 && turn >= 4 && turn <= 30))
    ) {
      const turnBonus = turn >= 5 && turn <= 22 ? 4 : 0;
      stHits.push({
        code,
        rankScore: q.changePct * 1.6 + Math.min(18, amt) + turnBonus,
      });
    }

    // 体系二（未定价价值重估）全市场粗筛：中小盘 25–400 亿、PE(0,28]、PB(0,4.0]、流动性>=1.5亿、右侧企稳
    if (
      cap !== null &&
      cap >= 25 &&
      cap <= 400 &&
      q.peTtm !== null &&
      q.peTtm > 0 &&
      q.peTtm <= 28 &&
      q.pb !== null &&
      q.pb > 0 &&
      q.pb <= 4.0 &&
      amt >= 1.5 &&
      q.changePct >= -1.5 &&
      q.changePct <= 8.5
    ) {
      vrHits.push({
        code,
        rankScore:
          (28 - q.peTtm) * 0.8 +
          (4.0 - q.pb) * 2.5 +
          (cap <= 180 ? 8 : 3) +
          Math.max(0, q.changePct),
      });
    }

    // 体系三（AI+新产业认知差）全市场粗筛：命中官方产业赛道词表、成交额 >= 2亿、总市值 >= 35亿
    if (
      amt >= 2 &&
      (cap === null || cap >= 35) &&
      q.changePct >= -3.5 &&
      RADAR_AI_INDUSTRY_RE.test(`${q.name} ${officialInd}`)
    ) {
      aiHits.push({
        code,
        rankScore:
          Math.min(20, amt) +
          q.changePct * 1.2 +
          (cap !== null && cap <= 350 ? 6 : 2),
      });
    }

    // 体系四（创业板 20CM 正期望）全市场粗筛：创业板非一字、成交额 >= 3亿、实盘形态命中或高弹性动能
    if (
      q.board === "CYB" &&
      !isOneWordLimitUp &&
      amt >= 3 &&
      (input.chiNextScanCodes.has(code) ||
        q.changePct >= 6 ||
        (q.changePct >= 3 && turn >= 6))
    ) {
      cybHits.push({
        code,
        rankScore:
          (input.chiNextScanCodes.has(code) ? 45 : 0) +
          q.changePct * 1.8 +
          Math.min(15, amt),
      });
    }
  }

  stHits.sort((a, b) => b.rankScore - a.rankScore);
  vrHits.sort((a, b) => b.rankScore - a.rankScore);
  aiHits.sort((a, b) => b.rankScore - a.rankScore);
  cybHits.sort((a, b) => b.rankScore - a.rankScore);

  const coarseSystemsByCode = new Map<string, SystemId[]>();
  const registerCoarse = (code: string, sid: SystemId) => {
    const arr = coarseSystemsByCode.get(code) ?? [];
    if (!arr.includes(sid)) arr.push(sid);
    coarseSystemsByCode.set(code, arr);
  };

  for (const h of stHits.slice(0, maxSt)) registerCoarse(h.code, "short-term");
  for (const h of vrHits.slice(0, maxVr)) registerCoarse(h.code, "value-reval");
  for (const h of aiHits.slice(0, maxAi)) registerCoarse(h.code, "ai-industry");
  for (const h of cybHits.slice(0, maxCyb)) registerCoarse(h.code, "chinext-20cm");

  const orderedCodes: string[] = [];
  const seen = new Set<string>();
  const pushCode = (code: string) => {
    const c = code.toUpperCase();
    if (seen.has(c) || orderedCodes.length >= maxTotalStage2) return;
    seen.add(c);
    orderedCodes.push(c);
  };

  // 1. 完整保留核心 72 股与公告催化种子（不丢失核心追踪与 A/B 对照基准）
  for (const c of input.coreCodes) pushCode(c);
  for (const c of input.radarSeedCodes) pushCode(c);

  // 2. 按轮转公平并入四大体系全市场初筛前排标的（防止单一体系占满配额）
  const pools = [
    stHits.slice(0, maxSt),
    vrHits.slice(0, maxVr),
    aiHits.slice(0, maxAi),
    cybHits.slice(0, maxCyb),
  ];
  const maxRound = Math.max(...pools.map((p) => p.length));
  for (let i = 0; i < maxRound && orderedCodes.length < maxTotalStage2; i++) {
    for (const pool of pools) {
      if (i < pool.length) pushCode(pool[i].code);
    }
  }

  let coarseExternalMatchedCount = 0;
  for (const code of coarseSystemsByCode.keys()) {
    if (!input.coreCodes.has(code)) coarseExternalMatchedCount += 1;
  }

  return {
    catalogTotal: input.catalogTotal,
    scannedValidCount: activeNonSt.length,
    perSystemCoarseCounts: {
      "short-term": stHits.length,
      "value-reval": vrHits.length,
      "ai-industry": aiHits.length,
      "chinext-20cm": cybHits.length,
    },
    coarseExternalMatchedCount,
    selectedStage2Codes: orderedCodes,
    coarseSystemsByCode,
  };
}

function buildSyntheticProfileForFullMarketCandidate(
  quote: RawMarketQuote,
  officialIndustry: string | null | undefined,
  matchedSystems: SystemId[]
): ResearchStockProfile {
  const cleanIndustry = (officialIndustry ?? "").trim();
  const sector = cleanIndustry && cleanIndustry !== "—" ? cleanIndustry : "未分类行业";
  const isAi =
    matchedSystems.includes("ai-industry") ||
    RADAR_AI_INDUSTRY_RE.test(`${quote.name} ${cleanIndustry}`);
  const isVal = matchedSystems.includes("value-reval");
  const systemTags = matchedSystems
    .map((sid) =>
      sid === "short-term"
        ? "短线动能"
        : sid === "value-reval"
        ? "低估值拐点"
        : sid === "ai-industry"
        ? "AI新产业"
        : "创业板20CM"
    )
    .join("/");

  return {
    code: quote.code,
    name: quote.name,
    board: quote.board,
    sector,
    hypeLogic: `全市场两阶段漏斗初筛命中（${systemTags || "全市场扫描"} · 所属行业：${sector}）：当日 ${
      quote.changePct >= 0 ? "+" : ""
    }${quote.changePct.toFixed(2)}%、成交额 ${quote.turnoverAmountBillion.toFixed(2)} 亿、换手 ${
      quote.turnoverRatePct !== null ? `${quote.turnoverRatePct.toFixed(2)}%` : "--"
    }。`,
    valueAngle: isVal ? `全市场低估值拐点初筛（${sector}）` : undefined,
    aiChain: isAi
      ? {
          tier: "B",
          bottleneck: `${sector === "未分类行业" ? "产业趋势" : sector}核心环节`.slice(0, 28),
          evidenceStage: "E3",
          awarenessStage: "M2",
        }
      : undefined,
    structuralRisks:
      "全市场 5,225 股两阶段漏斗动态发现标的（72股核心池外），请结合最新季报与巨潮公告原件交叉复核基本面兑现度，严控追高与流动性收缩风险",
  };
}

function buildStockItemsFromRawQuotes(params: {
  codes: string[];
  quotesByCode: Map<string, RawMarketQuote>;
  officialIndustryMap: Map<string, string>;
  historyStatsMap: Map<
    string,
    { high52w: number | null; low52w: number | null; sparkline5d: number[] }
  >;
}): StockItem[] {
  const items: StockItem[] = [];
  for (const rawCode of params.codes) {
    const code = rawCode.toUpperCase();
    const q = params.quotesByCode.get(code);
    if (!q) continue;
    const coreProf = RESEARCH_PROFILE_BY_CODE.get(code);
    const officialInd = params.officialIndustryMap.get(code);
    const hist = params.historyStatsMap.get(code);
    const changeAmount =
      q.prevClose > 0 ? round2(q.latestPrice - q.prevClose) : null;

    items.push({
      code,
      symbol: q.symbol,
      name: q.name,
      pinyin: q.symbol.toLowerCase(),
      board: q.board,
      industry: coreProf?.sector ?? officialInd ?? "—",
      latestPrice: q.latestPrice,
      changeAmount,
      changePct: q.changePct,
      amplitude: q.amplitude,
      high52w: hist?.high52w ?? null,
      low52w: hist?.low52w ?? null,
      turnoverAmount: q.turnoverAmountBillion,
      marketCap: q.totalCapBillion,
      floatMarketCap: q.floatCapBillion,
      peTtm: q.peTtm,
      pb: q.pb,
      psTtm: null,
      pcfTtm: null,
      turnoverRate: q.turnoverRatePct,
      dividendYield: null,
      roe: null,
      sparkline5d: hist?.sparkline5d ?? [],
      isSt: q.isSt,
      isSuspended: q.isSuspended,
    });
  }
  return items;
}

function buildEmptyGroupDiagnostics(params: {
  systemTitle: string;
  formalCount: number;
  watchCount: number;
  globalRiskSourceStatus: "verified_clean" | "partial_degraded" | "degraded_blocked";
  isCircuitBreakerActive: boolean;
  circuitLevelLabel?: string;
}): {
  emptyReasonKind: EmptyGroupReasonKind | null;
  emptyReasonDetail: string | null;
} {
  if (params.formalCount > 0) {
    return { emptyReasonKind: null, emptyReasonDetail: null };
  }
  if (params.globalRiskSourceStatus === "degraded_blocked") {
    return {
      emptyReasonKind: "risk_source_degraded",
      emptyReasonDetail: `${params.systemTitle}：公告风控源全局不可用，已按 Fail-Closed 拦截全部候选（正式建议 0 只）`,
    };
  }
  if (params.watchCount > 0) {
    const lvl = params.circuitLevelLabel || "Level 2 退潮期熔断";
    return {
      emptyReasonKind: "circuit_breaker_blocked",
      emptyReasonDetail: `被 ${lvl} 拦截（原始命中 ${params.watchCount} 只，已归入「观察候选」供复盘对照，严禁直接计入正式仓位）`,
    };
  }
  if (params.isCircuitBreakerActive) {
    const lvl = params.circuitLevelLabel || "Level 2 退潮期熔断";
    return {
      emptyReasonKind: "no_strategy_match",
      emptyReasonDetail: `策略本身无符合条件标的（原始命中 0 只；当前同时处于 ${lvl}）`,
    };
  }
  return {
    emptyReasonKind: "no_strategy_match",
    emptyReasonDetail: "策略本身无符合条件标的（原始命中 0 只，严守宁缺毋滥原则）",
  };
}

/**
 * 两阶段全市场漏斗扫描（默认 full_market_2stage）与四大选股体系精算引擎：
 * - 第一阶段：拉取全市场 ~5,225 只沪深 A 股最新快照，实时计算全市场宽度 + 创业板宽度，按四大体系基础门槛全量粗筛；
 * - 第二阶段：对合并后的核心池 + 公告雷达 + 全市场初筛候选执行 52 周 K 线补全、30 日双源法定公告排雷（Fail-Closed）、
 *   财报健康度校验与四大体系精算评分；
 * - 短线熔断解耦：Level 2 退潮期时正式建议严格保持 0 只（保障组合与 OOS 安全），同时保留忽略熔断后的「观察候选」并明确标出空仓根因。
 */
export async function generateMultiSystemRecommendations(options?: {
  fullMarket?: FullMarketDiscoveryReport | null;
  includeRadarExternal?: boolean;
  cninfoFetchImpl?: FetchLike;
  bypassRiskCache?: boolean;
  fullMarketScanMode?: "full_market_2stage" | "legacy_dual_pool";
  fullMarketQuoteFetchImpl?: FetchLike;
  fullMarketCatalogOverride?: CompactCodeRecord[];
  skipPublicHistoryStats?: boolean;
}): Promise<MultiSystemRecommendationsResponse> {
  const scanStartedAtMs = Date.now();
  const scanMode = options?.fullMarketScanMode ?? "full_market_2stage";

  const fullMarket =
    options && "fullMarket" in options
      ? options.fullMarket ?? null
      : await readLatestFullMarketDiscovery().catch(() => null);

  const includeRadarExternal = options?.includeRadarExternal ?? true;
  const radarSeeds = includeRadarExternal
    ? extractExternalRadarSeedCandidates(fullMarket, 24)
    : [];
  const radarSeedByCode = new Map<string, ExternalRadarSeedCandidate>(
    radarSeeds.map((s) => [s.code.toUpperCase(), s])
  );

  const cninfoGlobalRiskByCode = new Map<string, string>();
  for (const risk of fullMarket?.riskMineBlacklist ?? []) {
    const c = risk.code.toUpperCase();
    if (!cninfoGlobalRiskByCode.has(c)) {
      cninfoGlobalRiskByCode.set(
        c,
        `巨潮全市场排雷(${risk.announcementDate}): ${risk.title.slice(0, 42)}`
      );
    }
  }

  const coreCodes = RESEARCH_UNIVERSE.map((u) => u.code.toUpperCase());
  const coreCodeSet = new Set(coreCodes);
  const radarCodes = radarSeeds.map((r) => r.code.toUpperCase());

  const [chiNextReport, officialIndustryMap] = await Promise.all([
    readChiNextLatestReport(),
    loadOfficialIndustryMap(),
  ]);
  const chiNextScanMap = chiNextReport.candidateMap;
  const chiNextScanCodes = new Set(Array.from(chiNextScanMap.keys()));

  let stage2Items: StockItem[] = [];
  let dataSourceMeta: DataSourceMeta;
  let cninfoAudit: Awaited<ReturnType<typeof auditStocksCninfoRisk>>;
  let liveFullBreadth: FullMarketBreadth | null = fullMarket?.breadth ?? null;
  let liveFullChiNextBreadth: ChiNextFullMarketBreadth | null =
    fullMarket?.chiNextBreadth ?? null;
  let stage1QuoteByCode = new Map<string, RawMarketQuote>();
  let coarseSystemsByCode = new Map<string, SystemId[]>();
  let stage1FunnelMeta: {
    catalogTotal: number;
    scannedValidCount: number;
    coarseCandidateCount: number;
    isComplete: boolean;
    completenessReason: string | null;
    perSystemCoarseCounts: Record<SystemId, number>;
  } | null = null;

  if (scanMode === "full_market_2stage") {
    const catalog = options?.fullMarketCatalogOverride ?? (await loadAShareCatalog());
    const quoteRes = await fetchFullMarketQuotesWithCoverage(catalog, {
      fetchImpl: options?.fullMarketQuoteFetchImpl,
      concurrency: 6,
      retries: 2,
      timeoutMs: 8000,
    });

    stage1QuoteByCode = quoteRes.byCode;
    const allQuotes = Array.from(quoteRes.byCode.values());
    if (allQuotes.length === 0) {
      throw new Error("第一阶段全市场行情抓取返回 0 只股票，按 Fail-Closed 中止扫描");
    }

    const computedBreadth = computeFullMarketBreadth(catalog.length, allQuotes);
    const computedCybBreadth = computeChiNextRealBreadth(
      allQuotes,
      computedBreadth.circuitBreakerLevel
    );
    liveFullBreadth = computedBreadth;
    liveFullChiNextBreadth = computedCybBreadth;

    const integrity = evaluateFullMarketSnapshotIntegrity({
      totalActiveNonSt: computedBreadth.totalActiveNonSt,
      totalListedCatalog: catalog.length,
    });
    const coverageOk = quoteRes.coverageRatio >= 0.85;
    const isComplete = integrity.isComplete && coverageOk;
    const completenessReason = !integrity.isComplete
      ? integrity.reason
      : !coverageOk
      ? `全市场行情覆盖率 ${(quoteRes.coverageRatio * 100).toFixed(1)}% 低于 85% 门槛（失败批次 ${quoteRes.failedBatchCount}/${quoteRes.totalBatches}）`
      : null;

    const coarse = coarseScreenFullMarketCandidates({
      allQuotes,
      catalogTotal: catalog.length,
      officialIndustryMap,
      chiNextScanCodes,
      riskBlacklistCodes: new Set(cninfoGlobalRiskByCode.keys()),
      radarSeedCodes: new Set(radarCodes),
      coreCodes: coreCodeSet,
    });
    coarseSystemsByCode = coarse.coarseSystemsByCode;

    const stage2Codes = coarse.selectedStage2Codes;
    stage1FunnelMeta = {
      catalogTotal: catalog.length,
      scannedValidCount: computedBreadth.totalActiveNonSt,
      coarseCandidateCount: stage2Codes.length,
      isComplete,
      completenessReason,
      perSystemCoarseCounts: coarse.perSystemCoarseCounts,
    };

    // 第二阶段：52周历史区间 + 30日双源法定公告排雷（Fail-Closed）并行拉取
    const [historyStatsMap, auditRes] = await Promise.all([
      options?.skipPublicHistoryStats
        ? Promise.resolve(
            new Map<
              string,
              { high52w: number | null; low52w: number | null; sparkline5d: number[] }
            >()
          )
        : fetchPublicHistoryStats(stage2Codes, 4500),
      auditStocksCninfoRisk(stage2Codes, {
        lookbackDays: 30,
        concurrency: 6,
        timeoutMs: 5500,
        retries: 1,
        fetchImpl: options?.cninfoFetchImpl,
        bypassCache: options?.bypassRiskCache,
      }),
    ]);

    cninfoAudit = auditRes;
    const rawStage2Items = buildStockItemsFromRawQuotes({
      codes: stage2Codes,
      quotesByCode: quoteRes.byCode,
      officialIndustryMap,
      historyStatsMap,
    });
    stage2Items = options?.skipPublicHistoryStats
      ? rawStage2Items
      : await enrichStocksWithPublicFinancials(rawStage2Items, {
          timeoutMs: 3000,
        }).catch(() => rawStage2Items);

    const bjClock = getBeijingClockParts();
    dataSourceMeta = {
      source: "public_live",
      requestedMode: "auto",
      asOf: new Date().toISOString(),
      asOfLabel: `${bjClock.dateStr} ${String(bjClock.hour).padStart(2, "0")}:${String(
        bjClock.minute
      ).padStart(2, "0")}`,
      marketStatusLabel: `全市场两阶段扫描 · 公开实时行情`,
      fallbackUsed: false,
      fallbackReason: null,
      requestId: null,
      partialNotice: `第一阶段已实扫全市场 ${computedBreadth.totalActiveNonSt}/${catalog.length} 只有效非ST标的，粗筛合并 ${stage2Codes.length} 只候选进入第二阶段精算与 30 日法定公告排雷。`,
      totalCount: computedBreadth.totalActiveNonSt,
      thsEnvConfigured: Boolean(
        (process.env.HITHINK_FINANCE_API_KEY ?? process.env.THS_API_TOKEN ?? "").trim()
      ),
      latencyMs: Date.now() - scanStartedAtMs,
    };
  } else {
    const targetCodes = [...coreCodes, ...radarCodes];
    // 兼容旧版双池扫描模式：严禁 MOCK_STOCKS 降级
    const [snapshot, auditRes] = await Promise.all([
      getStocksSnapshot({ mode: "auto", stockCodes: targetCodes, allowMockFallback: false }),
      auditStocksCninfoRisk(targetCodes, {
        lookbackDays: 30,
        concurrency: 6,
        timeoutMs: 5500,
        retries: 1,
        fetchImpl: options?.cninfoFetchImpl,
        bypassCache: options?.bypassRiskCache,
      }),
    ]);
    if (snapshot.meta.source === "mock") {
      throw new Error("投研扫描严禁使用 MOCK_STOCKS 演示行情，已按 Fail-Closed 中止");
    }
    stage2Items = snapshot.items;
    dataSourceMeta = snapshot.meta;
    cninfoAudit = auditRes;
  }

  const riskCheckedAt = cninfoAudit.riskCheckedAt;
  const globalRiskSourceStatus: "verified_clean" | "partial_degraded" | "degraded_blocked" =
    cninfoAudit.unavailableCount === 0
      ? "verified_clean"
      : cninfoAudit.verifiedCount === 0 && cninfoAudit.vetoedCount === 0
      ? "degraded_blocked"
      : "partial_degraded";

  // 构建合并画像映射（核心池用人工研究画像；公告雷达与全市场漏斗新发现严格接入东方财富官方 128 细分行业映射）
  const profileByCode = new Map<string, ResearchStockProfile>(RESEARCH_PROFILE_BY_CODE);
  for (const s of stage2Items) {
    const code = s.code.toUpperCase();
    if (profileByCode.has(code)) continue;
    const officialIndustry =
      officialIndustryMap.get(code) ?? (s.industry !== "—" ? s.industry : null);
    const seed = radarSeedByCode.get(code);
    if (seed) {
      profileByCode.set(code, buildSyntheticProfileForRadar(seed, s.board, officialIndustry));
      continue;
    }
    const rawQ = stage1QuoteByCode.get(code);
    if (rawQ) {
      profileByCode.set(
        code,
        buildSyntheticProfileForFullMarketCandidate(
          rawQ,
          officialIndustry,
          coarseSystemsByCode.get(code) ?? []
        )
      );
    }
  }

  // P0-1 / P0-3 通用一票否决硬过滤（彻底清除 null 静默放行，接入逐股定向巨潮 Fail-Closed 拦截）
  const evaluatedMap = new Map<string, EvaluatedSignalSnapshot>();
  const activeStocks: StockItem[] = [];
  let cninfoRiskVetoedCount = 0;

  for (const s of stage2Items) {
    if (s.isDemoPlaceholder) continue;
    const code = s.code.toUpperCase();
    const radarSeed = radarSeedByCode.get(code);
    const coarseTags = coarseSystemsByCode.get(code);
    const isCore = coreCodeSet.has(code);
    const sourceType: SignalSourceType = isCore ? "core_pool" : "radar_external";
    const targetedAudit = cninfoAudit.results.get(code) ?? null;
    const globalRiskReason = cninfoGlobalRiskByCode.get(code);

    let rejectReason: string | null = null;
    if (s.isSt) {
      rejectReason = "ST/*ST或退市风险标的";
    } else if (s.isSuspended || s.latestPrice <= 0) {
      rejectReason = "停牌或无有效收盘行情";
    } else if (targetedAudit?.status === "risk_vetoed") {
      const hit = targetedAudit.riskEvents[0];
      rejectReason = `巨潮30日定向排雷(${hit?.announcementDate ?? ""} 命中「${hit?.matchedKeyword ?? "风险"}」): ${hit?.title?.slice(0, 48) ?? "重大负面公告"}`;
      cninfoRiskVetoedCount += 1;
    } else if (!targetedAudit || targetedAudit.status === "source_unavailable") {
      // 严格 Fail-Closed：单股或全局巨潮公告源失败/超时 -> 禁止通过硬过滤
      rejectReason =
        targetedAudit?.failClosedReason ?? "公告风控源不可用，未通过合规核验";
    } else if (globalRiskReason) {
      rejectReason = globalRiskReason;
      cninfoRiskVetoedCount += 1;
    } else if (s.turnoverAmount === null || s.turnoverAmount < 0.3) {
      // 消除 amtBillion === null 静默放行
      rejectReason =
        s.turnoverAmount === null
          ? "缺失成交额数据（Fail-Closed 拦截）"
          : `日成交额 ${(s.turnoverAmount * 10000).toFixed(0)} 万元低于 3,000 万流动性底线`;
    }

    const passedHardFilter = rejectReason === null;
    evaluatedMap.set(code, {
      symbol: code,
      stockName: s.name,
      board: s.board,
      sourceType,
      radarTag: radarSeed
        ? `${radarSeed.radarType}:${radarSeed.radarLabel}`
        : coarseTags && coarseTags.length > 0
        ? `full_market_funnel:${coarseTags.join("+")}`
        : null,
      passedHardFilter,
      filterRejectReason: rejectReason,
      engine1Score: null,
      engine2Score: null,
      engine3Score: null,
      engine4Score: null,
      recommendedSystems: [],
      t0Close: s.latestPrice,
      t0TurnoverWan: s.turnoverAmount !== null ? round2(s.turnoverAmount * 10000) : null,
      circuitBreakerLevel: 0,
    });

    if (passedHardFilter) {
      activeStocks.push(s);
    }
  }

  // P0-2：对通过前置风控过滤的标的批量拉取同花顺官方财报（ROE / 扣非 ROE / 净利率 / 报告期，12小时缓存）
  // 优先拉取全部潜在活跃与亏损/价值标的，避免核心引擎脱离官方财报盲跑
  const finLookupCodes = activeStocks
    .filter((s) => {
      const prof = profileByCode.get(s.code.toUpperCase());
      return Boolean(
        (s.peTtm !== null && s.peTtm < 0) ||
          (s.pcfTtm !== undefined && s.pcfTtm !== null && s.pcfTtm < 0) ||
          (s.turnoverAmount ?? 0) >= 3 ||
          prof?.valueAngle ||
          prof?.aiChain
      );
    })
    .slice(0, 48)
    .map((s) => s.code.toUpperCase());
  const financialByCode = await fetchBatchFinancialIndicators(finLookupCodes, {
    concurrency: 6,
    timeoutMs: 4000,
  });

  // ==========================================================================
  // 体系一 V1.1：A股最强交易机会（优先全市场 5,028 股真实宽度接管熔断 -> 题材梯队 -> 三层筛选）
  // ==========================================================================
  const scannedCount = activeStocks.length;
  const upCount = activeStocks.filter((s) => (s.changePct ?? 0) > 0).length;
  const upRatioPct = scannedCount > 0 ? round2((upCount / scannedCount) * 100) : 0;
  const strongUpCount = activeStocks.filter((s) => (s.changePct ?? 0) >= 7).length;
  const bigLossCount = activeStocks.filter((s) => (s.changePct ?? 0) <= -7).length;
  const bigLossRatePct = scannedCount > 0 ? round2((bigLossCount / scannedCount) * 100) : 0;

  const avgOf = (arr: StockItem[]) =>
    arr.length > 0
      ? round2(arr.reduce((acc, s) => acc + (s.changePct ?? 0), 0) / arr.length)
      : 0;

  const mainBoardStocks = activeStocks.filter((s) => s.board === "MAIN_SH" || s.board === "MAIN_SZ");
  const growth20cmStocks = activeStocks.filter((s) => s.board === "CYB" || s.board === "KCB");
  const smallCapStocks = activeStocks.filter((s) => {
    const c = resolveEffectiveFloatCapBillion(s).capForSizing;
    return c !== null && c < 300;
  });
  const largeCapStocks = activeStocks.filter((s) => {
    const c = resolveEffectiveFloatCapBillion(s).capForSizing;
    return c !== null && c >= 800;
  });

  const mainBoardAvgPct = avgOf(mainBoardStocks);
  const growth20cmAvgPct = avgOf(growth20cmStocks);
  const smallCapAvgPct = avgOf(smallCapStocks);
  const largeCapAvgPct = avgOf(largeCapStocks);
  const totalTurnoverBillion = round2(
    activeStocks.reduce((acc, s) => acc + (s.turnoverAmount ?? 0), 0)
  );

  // 第一步：优先使用全市场 ~5,225 股实时宽度接管情绪周期与三级熔断（缺失时自动回退样本）
  const hasFullBreadth = Boolean(
    liveFullBreadth &&
      liveFullBreadth.stage !== BREADTH_DATA_UNAVAILABLE_STAGE &&
      (liveFullBreadth.totalActiveNonSt >= 1000 ||
        Boolean(options?.fullMarketCatalogOverride))
  );
  const breadthSource: "full_market_5200" | "sample_72" = hasFullBreadth
    ? "full_market_5200"
    : "sample_72";

  let detectedStage: SentimentStage = "修复期";
  let circuitBreakerLevel: 0 | 1 | 2 = 0;
  let sampleCircuitBreaker = false;
  let circuitBreakerSummary = "未触碰空仓熔断红线 · 允许按情绪周期总仓位上限执行";
  let effectiveMaxPosPct = 30;
  let effectiveMaxPosLabel = "20%–30%";

  if (hasFullBreadth && liveFullBreadth && liveFullBreadth.stage !== BREADTH_DATA_UNAVAILABLE_STAGE) {
    const b = liveFullBreadth;
    detectedStage = liveFullBreadth.stage;
    circuitBreakerLevel = b.circuitBreakerLevel;
    sampleCircuitBreaker = b.circuitBreakerLevel === 2;
    circuitBreakerSummary = `【全市场 ${b.totalActiveNonSt} 股真实宽度接管】${b.breakerReason}`;
    effectiveMaxPosPct = b.maxPositionPct;
    effectiveMaxPosLabel = b.maxPositionLabel;
  } else {
    if (bigLossRatePct >= 25 || (bigLossRatePct >= 15 && upRatioPct < 20)) {
      detectedStage = "退潮期";
      circuitBreakerLevel = 2;
      sampleCircuitBreaker = true;
      circuitBreakerSummary = `触发样本级退潮熔断（大跌≥7%占比 ${bigLossRatePct}%、上涨占比 ${upRatioPct}%），按空仓优先原则强制 0% 防守、输出 0 只开仓标的。`;
    } else if (upRatioPct < 28 && strongUpCount === 0) {
      detectedStage = "冰点期";
      circuitBreakerLevel = 1;
      circuitBreakerSummary = `样本池处于冰点警戒（上涨占比 ${upRatioPct}%），建议轻仓/减半仓试错。`;
    } else if (upRatioPct >= 75 && strongUpCount >= 8) {
      detectedStage = "高潮期";
    } else if (upRatioPct >= 58 && bigLossCount <= 2) {
      detectedStage = "发酵/主升期";
    } else if (strongUpCount >= 2 && bigLossCount >= 3) {
      detectedStage = "分歧期";
    } else {
      detectedStage = "修复期";
    }
    const fallbackDef =
      SENTIMENT_STAGES.find((d) => d.stage === detectedStage) ?? SENTIMENT_STAGES[1];
    effectiveMaxPosPct = sampleCircuitBreaker ? 0 : fallbackDef.maxPositionPct;
    effectiveMaxPosLabel = sampleCircuitBreaker
      ? "0%（强制熔断空仓）"
      : fallbackDef.maxPositionLabel;
  }

  for (const rec of evaluatedMap.values()) {
    rec.circuitBreakerLevel = circuitBreakerLevel;
  }

  const stageDef =
    SENTIMENT_STAGES.find((d) => d.stage === detectedStage) ?? SENTIMENT_STAGES[1];
  const weightRegime: ShortTermWeightRegime = stageDef.weightRegime;
  const weightRegimeLabel =
    weightRegime === "uptrend"
      ? "主升期权重（龙头25/题材20/量价15/位置15/盈亏15/情绪10）"
      : "分歧/修复期权重（量价25/题材20/位置20/龙头15/情绪10/盈亏10）";

  // 第二步：P0-3 宏行业题材聚合与竞争角色梯队定位（强制 stockCount >= 3 才可评主线/龙头，杜绝单股成桶假主线）
  const themeBuckets = new Map<string, StockItem[]>();
  for (const s of activeStocks) {
    const prof = profileByCode.get(s.code.toUpperCase());
    if (!prof) continue;
    const themeKey = resolveMacroThemeKey(prof.sector);
    const list = themeBuckets.get(themeKey) ?? [];
    list.push(s);
    themeBuckets.set(themeKey, list);
  }

  const themeMetaByCode = new Map<
    string,
    {
      themeName: string;
      themeStockCount: number;
      rankInTheme: number;
      isMaxAmtInTheme: boolean;
      role: ThemeRole;
    }
  >();

  const allThemeLadders: ShortTermThemeLadder[] = Array.from(themeBuckets.entries()).map(
    ([themeName, stocks]) => {
      const isUnclassifiedBucket = themeName === "未分类独立标的";
      const effectiveBucketCount = isUnclassifiedBucket ? 1 : stocks.length;
      const avgChangePct = avgOf(stocks);
      const themeTurnover = round2(
        stocks.reduce((acc, st) => acc + (st.turnoverAmount ?? 0), 0)
      );
      const maxChg = Math.max(...stocks.map((st) => st.changePct ?? -99));
      const isEbbing = !isUnclassifiedBucket && avgChangePct <= -2.0 && maxChg < 3;

      const sortedByStrength = [...stocks].sort(
        (a, b) => (b.changePct ?? -99) - (a.changePct ?? -99)
      );
      const maxAmtCode = [...stocks].sort(
        (a, b) => (b.turnoverAmount ?? 0) - (a.turnoverAmount ?? 0)
      )[0]?.code;

      const leaders = sortedByStrength.map((st, idx) => {
        const chg = st.changePct ?? 0;
        const is20 = st.board === "CYB" || st.board === "KCB";
        const is30 = st.board === "BSE";
        const sealed = is30 ? chg >= 29.3 : is20 ? chg >= 19.3 : chg >= 9.7;
        const capForSizing = resolveEffectiveFloatCapBillion(st).capForSizing;
        const capTag = classifyCapTag(capForSizing, st.turnoverRate);
        const role = classifyThemeRole({
          rankInTheme: isUnclassifiedBucket ? 99 : idx,
          themeStockCount: effectiveBucketCount,
          changePct: chg,
          turnoverRatePct: st.turnoverRate,
          turnoverAmountBillion: st.turnoverAmount,
          marketCapBillion: capForSizing,
          is20cm: is20,
          isSealedLimitUp: sealed,
          ret5dPct: calc5dReturnPct(st),
          isMaxAmtInTheme: !isUnclassifiedBucket && st.code === maxAmtCode,
          capTag,
        });

        themeMetaByCode.set(st.code.toUpperCase(), {
          themeName,
          themeStockCount: effectiveBucketCount,
          rankInTheme: isUnclassifiedBucket ? 99 : idx,
          isMaxAmtInTheme: !isUnclassifiedBucket && st.code === maxAmtCode,
          role,
        });

        return {
          code: st.code,
          name: st.name,
          role,
          changePct: round2(chg),
          turnoverBillion: round2(st.turnoverAmount ?? 0),
        };
      });

      let categoryHint = "4. 首次分歧后可能回流的题材";
      if (isUnclassifiedBucket) categoryHint = "未分类独立标的（不计入主线梯队）";
      else if (isEbbing) categoryHint = "退潮黑名单（规避）";
      else if (stocks.length < 3) categoryHint = "独立零散标的（样本<3家，不计入主线梯队）";
      else if (avgChangePct >= 2.5 && maxChg >= 5) categoryHint = "1. 当前市场最强主线";
      else if (avgChangePct >= 1.0) categoryHint = "2. 正在启动的潜在新主线";
      else if (themeTurnover >= 40) categoryHint = "3. 具有产业催化的暗线题材";

      return {
        themeName,
        categoryHint,
        avgChangePct,
        totalTurnoverBillion: themeTurnover,
        stockCount: stocks.length,
        isEbbing,
        leaders: leaders.slice(0, 3),
      };
    }
  );

  const ebbingThemeSet = new Set(
    allThemeLadders.filter((t) => t.isEbbing).map((t) => t.themeName)
  );
  // 严格要求 stockCount >= 3 且非「未分类独立标的」方可入选 TOP5 主线题材
  const topThemes = allThemeLadders
    .filter((t) => !t.isEbbing && t.stockCount >= 3 && t.themeName !== "未分类独立标的")
    .sort(
      (a, b) =>
        b.avgChangePct * 10 +
        Math.min(20, b.totalTurnoverBillion / 10) -
        (a.avgChangePct * 10 + Math.min(20, a.totalTurnoverBillion / 10))
    )
    .slice(0, 5);
  const topThemeRank = new Map(topThemes.map((t, idx) => [t.themeName, idx + 1]));

  // 第三步：三层筛选架构（调用统一纯函数 evaluateShortTermSingleCandidate，全面执行 P0-1/P0-2/P0-3 并解耦熔断观察候选）
  const shortTermCandidates: LiveRecommendationItem[] = [];
  const shortTermWatchCandidates: LiveRecommendationItem[] = [];
  const modePoolCounts: Record<ShortTermModeId, number> = {
    M1: 0,
    M2: 0,
    M3: 0,
    M4: 0,
    M5: 0,
  };

  for (const s of activeStocks) {
    const codeUpper = s.code.toUpperCase();
    const prof = profileByCode.get(codeUpper);
    if (!prof) continue;
    const radarSeed = radarSeedByCode.get(codeUpper);
    const isExternalSource = !coreCodeSet.has(codeUpper);
    const meta = themeMetaByCode.get(codeUpper);
    const themeName = meta?.themeName ?? resolveMacroThemeKey(prof.sector);
    const themeStockCount = meta?.themeStockCount ?? 1;

    const singleRes = evaluateShortTermSingleCandidate({
      stock: s,
      profile: prof,
      radarSeed:
        radarSeed ??
        (isExternalSource
          ? {
              code: s.code,
              symbol: s.symbol,
              name: s.name,
              radarType: "short_term_breakout",
              radarLabel: "全市场漏斗初筛",
              reason: prof.hypeLogic,
              targetSystem: "最强交易机会 V1.1",
            }
          : undefined),
      riskAudit: cninfoAudit.results.get(codeUpper) ?? null,
      financials: financialByCode.get(codeUpper) ?? null,
      themeName,
      themeStockCount,
      themeRank: topThemeRank.get(themeName),
      isThemeEbbing: ebbingThemeSet.has(themeName),
      rankInTheme: meta?.rankInTheme ?? 99,
      isMaxAmtInTheme: meta?.isMaxAmtInTheme ?? false,
      detectedStage,
      recommendedModes: stageDef.recommendedModes,
      weightRegime,
      weightRegimeLabel,
      effectiveMaxPosLabel,
      largeCapAvgPct,
      smallCapAvgPct,
      sampleCircuitBreaker,
      stageIsForcedEmpty: stageDef.isForcedEmpty,
    });

    const evRec = evaluatedMap.get(codeUpper);
    if (evRec && singleRes.score !== null && singleRes.score > 0) {
      evRec.engine1Score = round2(singleRes.score);
    }

    if (singleRes.passed && singleRes.item && singleRes.modeId) {
      modePoolCounts[singleRes.modeId] += 1;
      shortTermCandidates.push(singleRes.item);
    } else if (singleRes.blockedOnlyByCircuitBreaker && singleRes.watchItem) {
      shortTermWatchCandidates.push(singleRes.watchItem);
    }
  }

  shortTermCandidates.sort(
    (a, b) =>
      b.score * (b.positionRiskFactor ?? 1) - a.score * (a.positionRiskFactor ?? 1) ||
      b.score - a.score ||
      (b.turnoverAmountBillion ?? 0) - (a.turnoverAmountBillion ?? 0)
  );
  shortTermWatchCandidates.sort(
    (a, b) =>
      b.score - a.score ||
      (b.turnoverAmountBillion ?? 0) - (a.turnoverAmountBillion ?? 0)
  );

  const shortTermMarketContext: ShortTermMarketContext = {
    version: "V1.1",
    stage: detectedStage,
    maxPositionLabel: effectiveMaxPosLabel,
    maxPositionPct: effectiveMaxPosPct,
    weightRegime,
    weightRegimeLabel,
    circuitBreakerTriggered: sampleCircuitBreaker,
    circuitBreakerLevel,
    breadthSource,
    fullMarketMetrics:
      hasFullBreadth && liveFullBreadth
        ? {
            totalActiveNonSt: liveFullBreadth.totalActiveNonSt,
            upRatioPct: liveFullBreadth.upRatioPct,
            medianReturnPct: liveFullBreadth.medianReturnPct,
            limitUpCount: liveFullBreadth.limitUpCount,
            limitDownCount: liveFullBreadth.limitDownCount,
            blownBoardRatePct: liveFullBreadth.blownBoardRatePct,
            totalTurnoverBillion: liveFullBreadth.totalTurnoverBillion,
          }
        : undefined,
    circuitBreakerSummary,
    sampleMetrics: {
      scannedCount,
      upCount,
      upRatioPct,
      strongUpCount,
      bigLossCount,
      bigLossRatePct,
      mainBoardAvgPct,
      growth20cmAvgPct,
      smallCapAvgPct,
      largeCapAvgPct,
      totalTurnoverBillion,
    },
    topThemes,
    ebbingThemes: Array.from(ebbingThemeSet),
    modePoolCounts,
    dataGaps:
      hasFullBreadth && liveFullBreadth
        ? [
            `[K] 已接入沪深全市场 ${liveFullBreadth.totalActiveNonSt} 只活跃非ST真实宽度（上涨占比 ${liveFullBreadth.upRatioPct}%、中位数 ${liveFullBreadth.medianReturnPct >= 0 ? "+" : ""}${liveFullBreadth.medianReturnPct}%、自然涨停 ${liveFullBreadth.limitUpCount} / 非ST跌停 ${liveFullBreadth.limitDownCount}、炸板率 ${liveFullBreadth.blownBoardRatePct ?? "--"}%）直接接管体系一三级熔断（Level ${circuitBreakerLevel}）。`,
            "[G] 昨日涨停今日开盘溢价率与连板梯队晋级率仍待跨日连板流水积累后补全。",
          ]
        : [
            "[G] 尚未检测到当日全市场 5,225 股宽度快照，当前暂用核心池样本初判情绪 [C]；请先运行全市场发现扫描以启用 5,028 股精准熔断接管。",
          ],
  };

  // ==========================================================================
  // 体系二 V1.1：A股未定价价值重估（5项硬价值陷阱否决 × PE/PCF净现比 × 三情景凸性赔率 × 半凯利仓位）
  // ==========================================================================
  const valueCandidates: LiveRecommendationItem[] = [];
  const valueVetoSamples: Array<{ name: string; code: string; reason: string }> = [];
  const valueCashRatios: number[] = [];
  let valueScannedCount = 0;

  for (const s of activeStocks) {
    const codeUpper = s.code.toUpperCase();
    const prof = profileByCode.get(codeUpper);
    if (!prof || !prof.valueAngle) continue;
    const radarSeed = radarSeedByCode.get(codeUpper);
    valueScannedCount += 1;

    const cap = s.marketCap;
    const pos52 = calcPos52w(s);
    const pe = s.peTtm;
    const pb = s.pb;
    const ps = s.psTtm ?? null;
    const pcf = s.pcfTtm ?? null;
    const ret5d = calc5dReturnPct(s);

    const fin2 = financialByCode.get(codeUpper) ?? null;

    // 第一层：硬价值陷阱否决门 + PE/PCF 净现比含金量 + 左右侧拐点识别（接入同花顺扣非ROE/净利率，防误杀季节性负PCF成长股）
    const trapGate = evaluateValueTrapAndCashQuality({
      peTtm: pe,
      pcfTtm: pcf,
      psTtm: ps,
      pos52wPct: pos52,
      ret5dPct: ret5d,
      changePct: s.changePct,
      marketCapBillion: cap,
      deductWeightedAvgRoe: fin2?.deductWeightedAvgRoe ?? null,
      netMargin: fin2?.netMargin ?? null,
    });
    const finGuard2 = evaluateFinancialHealthGuard({
      peTtm: pe,
      pcfTtm: pcf,
      weightedAvgRoe: fin2?.weightedAvgRoe ?? null,
      deductWeightedAvgRoe: fin2?.deductWeightedAvgRoe ?? null,
      netMargin: fin2?.netMargin ?? null,
      reportPeriod: fin2?.reportPeriod ?? null,
    });

    if (!trapGate.passed) {
      valueVetoSamples.push({
        name: s.name,
        code: s.code,
        reason: trapGate.vetoReasons[0] ?? "触发价值陷阱否决",
      });
      continue;
    }

    // 第二层：基于真实 52 周区间 + 市值弹性的动态三情景估值与概率加权凸性（严守现实失败率先验 40/45/15）
    const isUnder180 = cap !== null && cap <= 180;
    const isMidCap = cap !== null && cap <= 350;
    // 止损位按 52 周低点或 -12%~-15% 锚定；Bear 情景额外计入逻辑失败的真实左尾回撤（-20% ~ -28%）
    const stopFloor =
      s.low52w !== null && s.low52w > 0 && s.low52w < s.latestPrice
        ? Math.min(s.latestPrice * 0.90, Math.max(s.latestPrice * 0.84, s.low52w * 0.98))
        : s.latestPrice * 0.87;
    const stopFactor = stopFloor / s.latestPrice;
    const bearStressFactor =
      pe !== null && pe <= 0 ? 0.72 : isUnder180 ? 0.76 : isMidCap ? 0.79 : 0.82;

    const baseHeadroomFrom52w =
      s.high52w !== null && s.high52w > s.latestPrice * 1.15
        ? Math.min(1.38, (s.high52w / s.latestPrice) * 0.94)
        : isUnder180
        ? 1.30
        : isMidCap
        ? 1.24
        : 1.18;
    const baseFactor = Math.max(1.15, baseHeadroomFrom52w);
    const bullFactor = round2(baseFactor * 1.24);

    const syntheticCap = cap && cap > 0 ? cap : 100;
    const scenarioVal = calculateThreeScenarioValuation({
      currentMarketCapBillion: syntheticCap,
      bearProfitBillion: syntheticCap * bearStressFactor,
      bearMultiple: 1,
      baseProfitBillion: syntheticCap * baseFactor,
      baseMultiple: 1,
      bullProfitBillion: syntheticCap * bullFactor,
      bullMultiple: 1,
      dilutionPct: 0,
      weights: { bearPct: 40, basePct: 45, bullPct: 15 },
    });

    const probEv = scenarioVal.probabilityWeightedEvPct;
    const convexity = scenarioVal.convexityRatio;
    const halfKelly =
      scenarioVal.halfKellyCapPct !== null
        ? round2(Math.min(20, scenarioVal.halfKellyCapPct * trapGate.positionRiskFactor))
        : null;

    // 凸性硬门：保守先验概率加权期望收益 > 4% 且 不对称凸性比 >= 1.2
    if (probEv === null || probEv <= 4 || convexity === null || convexity < 1.2) {
      valueVetoSamples.push({
        name: s.name,
        code: s.code,
        reason: `三情景凸性赔率不足（保守先验EV ${probEv ?? "--"}%，凸性比 ${convexity ?? "--"}）`,
      });
      continue;
    }

    if (trapGate.cashflowToProfitRatio !== null) {
      valueCashRatios.push(trapGate.cashflowToProfitRatio);
    }

    // 核心质量评分（0–100，拉开梯度防满分钝化）：未定价位置 + 市值弹性 + 现金流含金量 + 右侧拐点 + 估值安全垫
    let score = 36;
    if (cap !== null) {
      if (cap <= 180) score += 14;
      else if (cap <= 350) score += 10;
      else if (cap <= 800) score += 6;
      else score += 2;
    }
    if (pos52 !== null) {
      if (pos52 <= 38) score += 14;
      else if (pos52 <= 58) score += 10;
      else if (pos52 <= 72) score += 5;
      else score += 1;
    } else {
      score += 4;
    }
    if (trapGate.cashflowToProfitRatio !== null) {
      if (trapGate.cashflowToProfitRatio >= 1.2) score += 13;
      else if (trapGate.cashflowToProfitRatio >= 0.8) score += 9;
      else score += 3;
    } else if (pe !== null && pe <= 0) {
      score -= 6;
    }
    if (trapGate.inflectionTag === "右侧止跌拐点") score += 10;
    else if (trapGate.inflectionTag === "低位平稳筑底") score += 6;
    else if (trapGate.inflectionTag === "趋势运行") score += 3;

    if (pe !== null && pe > 0 && pe <= 28) score += 8;
    else if (pe !== null && pe > 28 && pe <= 55) score += 4;
    if (pb !== null && pb > 0 && pb <= 3.5) score += 4;
    if (convexity >= 1.6) score += 4;

    if (finGuard2.isPcfNegative && !finGuard2.isDeepLoss) score -= 4;
    else if (finGuard2.isDeepLoss) score -= 8;

    score = Math.min(94, Math.max(45, Math.round(score)));

    const plan = buildPlanPrices({
      close: s.latestPrice,
      buyLowFactor: trapGate.inflectionTag === "左侧寻底谨慎" ? 0.93 : 0.96,
      buyHighFactor: 1.01,
      maxAcceptFactor: 1.04,
      tpFactor: baseFactor,
      slFactor: stopFactor,
      high52w: s.high52w,
      low52w: s.low52w,
      pos52wPct: pos52,
      capTpBy52w: false,
    });

    const cashLabel =
      trapGate.cashflowToProfitRatio !== null
        ? `净现比(PE/PCF) ${trapGate.cashflowToProfitRatio.toFixed(2)}`
        : "市现率 PCF 待财报核验 [G]";

    const evRec2 = evaluatedMap.get(codeUpper);
    if (evRec2) evRec2.engine2Score = score;

    valueCandidates.push({
      id: `VR-${s.code}`,
      systemId: "value-reval",
      systemTitle: "未定价价值重估 V1.1",
      code: s.code,
      symbol: s.symbol,
      name: s.name,
      boardLabel: BOARD_FULL_LABELS[s.board],
      sector: prof.sector,
      matchedModel: `${prof.valueAngle} · ${trapGate.inflectionTag}`,
      pool:
        score >= 76 &&
        trapGate.positionRiskFactor >= 0.75 &&
        !finGuard2.isDeepLoss &&
        trapGate.inflectionTag !== "左侧寻底谨慎"
          ? "formal"
          : "conditional",
      score,
      positionRiskFactor: round2(
        Math.min(trapGate.positionRiskFactor, finGuard2.maxPositionRiskFactor)
      ),
      positionRiskNotes: Array.from(new Set([...trapGate.riskNotes, ...finGuard2.riskNotes])),
      cashflowToProfitRatio: trapGate.cashflowToProfitRatio,
      inflectionTag: trapGate.inflectionTag,
      probabilityWeightedEvPct: probEv,
      convexityRatio: convexity,
      halfKellyCapPct: halfKelly,
      latestClose: s.latestPrice,
      changePct: s.changePct,
      turnoverAmountBillion: s.turnoverAmount !== null ? round2(s.turnoverAmount) : null,
      marketCapBillion: cap !== null && Number.isFinite(cap) && cap > 0 ? round2(cap) : null,
      floatMarketCapBillion: resolveEffectiveFloatCapBillion(s).floatCap,
      turnoverRatePct: s.turnoverRate,
      peTtm: pe,
      pb,
      pos52wPct: pos52,
      ...plan,
      holdHorizon: "3–12 个月（按季报净现比与订单节点复核，防死钱）",
      recommendReason: `【${trapGate.inflectionTag}${!coreCodeSet.has(codeUpper) ? " · 全市场雷达新发现" : ""}】收盘 ¥${s.latestPrice.toFixed(2)}、总市值 ${cap !== null ? `${cap.toFixed(0)}亿` : "--"}${pos52 !== null ? `、52周 ${pos52.toFixed(0)}% 分位` : ""}、PE ${pe !== null ? pe.toFixed(1) : "--"}、${cashLabel}；巨潮近30日逐股公告核验无致命利空，三情景保守先验 EV +${probEv}%、不对称凸性比 ${convexity}:1、半凯利建议单票上限 ${halfKelly ?? "--"}%（独立仓位系数 ×${round2(Math.min(trapGate.positionRiskFactor, finGuard2.maxPositionRiskFactor))}）。`,
      hypeLogic: prof.hypeLogic,
      riskWarning: `${prof.structuralRisks}${trapGate.riskNotes.length > 0 ? `；【仓位风控】${trapGate.riskNotes.join("；")}` : ""}；若季报经营现金流恶化或有效跌破 Bear 安全底 ¥${plan.stopLossPrice.toFixed(2)} 须执行止损退出。`,
      triggerCondition: `在 ¥${plan.buyZoneLow.toFixed(2)}–¥${plan.buyZoneHigh.toFixed(2)} 分批布局，优先确认「${trapGate.inflectionTag}」放量承接与同花顺 ROE/现金流交叉核验。`,
      evidenceTags: trapGate.cashflowToProfitRatio !== null ? ["K", "C", "I"] : ["K", "C", "I", "G"],
      sourceType: coreCodeSet.has(codeUpper) ? "core_pool" : "radar_external",
      radarTag: radarSeed?.radarLabel ?? (!coreCodeSet.has(codeUpper) ? "全市场漏斗初筛" : undefined),
      radarEventUrl: radarSeed?.eventUrl,
      riskCheckedAt,
      riskSourceStatus: "verified_clean",
      riskAuditSummary: "巨潮近30日逐股定向公告核验通过",
      financialReportPeriod: fin2?.reportPeriod ?? null,
      financialSnapshot: {
        reportPeriod: fin2?.reportPeriod ?? null,
        weightedAvgRoe: fin2?.weightedAvgRoe ?? null,
        deductWeightedAvgRoe: fin2?.deductWeightedAvgRoe ?? null,
        netMargin: fin2?.netMargin ?? null,
        isDeepLoss: finGuard2.isDeepLoss,
        pcfNegativeWarning: finGuard2.isPcfNegative && !finGuard2.isDeepLoss,
      },
      tradePlanRevoked: false,
    });
  }

  valueCandidates.sort(
    (a, b) =>
      b.score * (b.positionRiskFactor ?? 1) - a.score * (a.positionRiskFactor ?? 1) ||
      (b.convexityRatio ?? 0) - (a.convexityRatio ?? 0)
  );

  const valueMarketContext: ValueMarketContext = {
    version: "V1.1",
    scannedCount: valueScannedCount,
    vetoedCount: valueVetoSamples.length,
    vetoSamples: valueVetoSamples.slice(0, 6),
    avgCashflowCoverage:
      valueCashRatios.length > 0
        ? round2(valueCashRatios.reduce((a, b) => a + b, 0) / valueCashRatios.length)
        : null,
    rightSideCount: valueCandidates.filter(
      (c) => c.inflectionTag === "右侧止跌拐点" || c.inflectionTag === "低位平稳筑底"
    ).length,
  };

  // ==========================================================================
  // 体系三 V1.1：AI+新产业认知差（动态隐含认知纠偏 × 瓶颈利润截留 × 真独立三榜 + 三榜共振）
  // ==========================================================================
  const aiCandidates: LiveRecommendationItem[] = [];
  let overheatedDowngradedCount = 0;
  let secondaryGapCount = 0;

  for (const s of activeStocks) {
    const codeUpper = s.code.toUpperCase();
    const prof = profileByCode.get(codeUpper);
    if (!prof || !prof.aiChain) continue;
    const radarSeed = radarSeedByCode.get(codeUpper);

    const { tier, bottleneck, evidenceStage, awarenessStage } = prof.aiChain;
    const cap = s.marketCap;
    const pos52 = calcPos52w(s);
    const amt = s.turnoverAmount ?? 0;
    const turn = s.turnoverRate ?? 0;
    const chg = s.changePct ?? 0;
    const ret5d = calc5dReturnPct(s);
    const pcf = s.pcfTtm ?? null;
    const ps = s.psTtm ?? null;
    const cashRatio =
      s.peTtm !== null && s.peTtm > 0 && pcf !== null && pcf > 0
        ? round2(s.peTtm / pcf)
        : null;

    // 核心突破 1：实时价格/估值/换手动态纠偏市场隐含认知度（消灭静态 M2 滞后偏误）
    const awarenessEval = evaluateMarketImpliedAwareness({
      staticStage: awarenessStage,
      pos52wPct: pos52,
      peTtm: s.peTtm,
      psTtm: ps,
      turnoverRatePct: s.turnoverRate,
      ret5dPct: ret5d,
    });
    if (awarenessEval.driftDirection === "overheated") overheatedDowngradedCount += 1;
    if (awarenessEval.driftDirection === "underpriced_pullback") secondaryGapCount += 1;

    const effAwareness = awarenessEval.impliedStage;

    // A 榜：产业确定性（看真实映射层级 + E 阶段 + 现金流转化定价权 + 估值合理性）
    let certainty = tier === "A" ? 74 : tier === "B" ? 64 : 52;
    if (evidenceStage === "E5") certainty += 13;
    else if (evidenceStage === "E4") certainty += 9;
    else if (evidenceStage === "E3") certainty += 4;
    if (cashRatio !== null && cashRatio >= 0.85) certainty += 6;
    else if (pcf !== null && pcf < 0) certainty -= 8;
    if (s.peTtm !== null && s.peTtm > 0 && s.peTtm <= 45) certainty += 5;
    else if (s.peTtm !== null && s.peTtm > 100) certainty -= 6;

    // B 榜：高赔率认知差（严格使用动态纠偏后的 impliedAwareness，绝不用过时静态 M2！）
    let highOdds =
      effAwareness === "M1"
        ? 85
        : effAwareness === "M2"
        ? 79
        : effAwareness === "M3"
        ? 67
        : effAwareness === "M4"
        ? 54
        : 40; // M5 过度拥挤大幅扣减高赔率分！
    if (cap !== null && cap <= 200) highOdds += 10;
    else if (cap !== null && cap <= 500) highOdds += 6;
    else if (cap !== null && cap >= 1500) highOdds -= 4;
    if (pos52 !== null && pos52 <= 50) highOdds += 7;
    else if (pos52 !== null && pos52 >= 82) highOdds -= 10;
    if (awarenessEval.driftDirection === "underpriced_pullback") highOdds += 6;

    // C 榜：交易价值（量价动量、资金容量、20CM 弹性，但对极端追高设惩罚）
    let trading = 54;
    if (amt >= 20) trading += 14;
    else if (amt >= 8) trading += 10;
    else if (amt >= 3) trading += 5;
    if (turn >= 2 && turn <= 14) trading += 10;
    else if (turn > 18) trading -= 4;
    if (chg >= 1.5 && chg <= 12) trading += 10;
    else if (chg > -2.5 && (ret5d ?? 0) > 1.5) trading += 6;
    if (s.board === "CYB" || s.board === "KCB") trading += 5;

    certainty = Math.min(96, Math.max(35, Math.round(certainty)));
    highOdds = Math.min(96, Math.max(32, Math.round(highOdds)));
    trading = Math.min(96, Math.max(38, Math.round(trading)));

    const inSweetSpot =
      (evidenceStage === "E2" || evidenceStage === "E3" || evidenceStage === "E4") &&
      (effAwareness === "M1" || effAwareness === "M2");

    const fin3 = financialByCode.get(codeUpper) ?? null;
    const finGuard3 = evaluateFinancialHealthGuard({
      peTtm: s.peTtm,
      pcfTtm: pcf,
      weightedAvgRoe: fin3?.weightedAvgRoe ?? null,
      deductWeightedAvgRoe: fin3?.deductWeightedAvgRoe ?? null,
      netMargin: fin3?.netMargin ?? null,
      reportPeriod: fin3?.reportPeriod ?? null,
    });

    const posRiskNotes: string[] = [...finGuard3.riskNotes];
    if (awarenessEval.driftDirection === "overheated") {
      posRiskNotes.push(awarenessEval.explanation);
    }

    const aiRiskFactor = round2(
      Math.min(awarenessEval.crowdingRiskFactor, finGuard3.maxPositionRiskFactor)
    );
    if (finGuard3.isDeepLoss) {
      certainty = Math.max(35, certainty - finGuard3.scorePenalty);
      trading = Math.max(38, trading - Math.round(finGuard3.scorePenalty * 0.7));
    }

    const plan = buildPlanPrices({
      close: s.latestPrice,
      buyLowFactor: awarenessEval.impliedStage === "M5" ? 0.91 : 0.95,
      buyHighFactor: awarenessEval.impliedStage === "M5" ? 0.98 : 1.01,
      maxAcceptFactor: awarenessEval.impliedStage === "M5" ? 1.0 : 1.045,
      tpFactor: inSweetSpot ? 1.34 : effAwareness === "M5" ? 1.15 : 1.24,
      slFactor: effAwareness === "M5" ? 0.91 : 0.89,
      high52w: s.high52w,
      low52w: s.low52w,
      pos52wPct: pos52,
      capTpBy52w: false,
    });

    const aiTopScore = Math.max(certainty, highOdds, trading);
    const evRec3 = evaluatedMap.get(codeUpper);
    if (evRec3) evRec3.engine3Score = aiTopScore;

    aiCandidates.push({
      id: `AI-${s.code}`,
      systemId: "ai-industry",
      systemTitle: "AI+新产业认知差 V1.1",
      code: s.code,
      symbol: s.symbol,
      name: s.name,
      boardLabel: BOARD_FULL_LABELS[s.board],
      sector: prof.sector,
      matchedModel: `${tier}级映射 · ${evidenceStage}×${effAwareness}${
        awarenessEval.drifted ? `（纠偏自${awarenessStage}）` : ""
      }${inSweetSpot ? " · 认知差狙击区" : ""}`,
      pool:
        effAwareness === "M5" || finGuard3.upgradedStrongConstraint
          ? "conditional"
          : tier === "A" || inSweetSpot
          ? "formal"
          : "conditional",
      // 严禁混算：score 仅作展示占位，真正排序严格按三套独立榜分别输出
      score: aiTopScore,
      independentScores: { certainty, highOdds, trading },
      positionRiskFactor: aiRiskFactor,
      positionRiskNotes: posRiskNotes,
      staticAwareness: awarenessStage,
      impliedAwareness: effAwareness,
      awarenessDrift: awarenessEval.driftDirection,
      awarenessExplanation: awarenessEval.explanation,
      cashflowToProfitRatio: cashRatio,
      latestClose: s.latestPrice,
      changePct: s.changePct,
      turnoverAmountBillion: s.turnoverAmount !== null ? round2(s.turnoverAmount) : null,
      marketCapBillion: cap !== null && Number.isFinite(cap) && cap > 0 ? round2(cap) : null,
      floatMarketCapBillion: resolveEffectiveFloatCapBillion(s).floatCap,
      turnoverRatePct: s.turnoverRate,
      peTtm: s.peTtm,
      pb: s.pb,
      pos52wPct: pos52,
      ...plan,
      holdHorizon: "3–12 个月（按隐含认知漂移与订单里程碑动态再平衡）",
      recommendReason: `${!coreCodeSet.has(codeUpper) ? "【全市场雷达新发现】" : ""}卡位瓶颈「${bottleneck}」（${tier}级映射，${evidenceStage}×动态${effAwareness}）；${awarenessEval.explanation}${cashRatio !== null ? `，净现比 ${cashRatio.toFixed(2)}` : ""}。独立三榜分：确定性 ${certainty} ｜ 高赔率 ${highOdds} ｜ 交易 ${trading}（风控仓位系数 ×${aiRiskFactor}）。`,
      hypeLogic: prof.hypeLogic,
      riskWarning: `${prof.structuralRisks}${posRiskNotes.length > 0 ? `；【动态纠偏与财务提示】${posRiskNotes.join("；")}` : ""}；若技术替代、客户自研或隐含认知进入 M5 极度拥挤须主动降仓。`,
      triggerCondition: `按独立分榜定位操作：确定性/高赔率标的回踩 ¥${plan.buyZoneLow.toFixed(2)}–¥${plan.buyZoneHigh.toFixed(2)} 承接介入，严禁在 M5 拥挤高位追涨超 ¥${plan.maxAcceptablePrice.toFixed(2)}。`,
      evidenceTags: ["K", "C", "I"],
      sourceType: coreCodeSet.has(codeUpper) ? "core_pool" : "radar_external",
      radarTag: radarSeed?.radarLabel ?? (!coreCodeSet.has(codeUpper) ? "全市场漏斗初筛" : undefined),
      radarEventUrl: radarSeed?.eventUrl,
      riskCheckedAt,
      riskSourceStatus: "verified_clean",
      riskAuditSummary: "巨潮近30日逐股定向公告核验通过",
      financialReportPeriod: fin3?.reportPeriod ?? null,
      financialSnapshot: {
        reportPeriod: fin3?.reportPeriod ?? null,
        weightedAvgRoe: fin3?.weightedAvgRoe ?? null,
        deductWeightedAvgRoe: fin3?.deductWeightedAvgRoe ?? null,
        netMargin: fin3?.netMargin ?? null,
        isDeepLoss: finGuard3.isDeepLoss,
        pcfNegativeWarning: finGuard3.isPcfNegative && !finGuard3.isDeepLoss,
      },
      tradePlanRevoked: false,
    });
  }

  // 彻底根除混分排序：严格分别独立排序输出 A/B/C 三榜 TOP5 + 交集真共振
  const certaintyTop = [...aiCandidates]
    .sort(
      (a, b) =>
        (b.independentScores?.certainty ?? 0) - (a.independentScores?.certainty ?? 0) ||
        (b.cashflowToProfitRatio ?? 0) - (a.cashflowToProfitRatio ?? 0)
    )
    .slice(0, 5);
  const highOddsTop = [...aiCandidates]
    .sort(
      (a, b) =>
        (b.independentScores?.highOdds ?? 0) - (a.independentScores?.highOdds ?? 0) ||
        (a.pos52wPct ?? 50) - (b.pos52wPct ?? 50)
    )
    .slice(0, 5);
  const tradingTop = [...aiCandidates]
    .sort(
      (a, b) =>
        (b.independentScores?.trading ?? 0) - (a.independentScores?.trading ?? 0) ||
        (b.turnoverAmountBillion ?? 0) - (a.turnoverAmountBillion ?? 0)
    )
    .slice(0, 5);

  const certCodes = new Set(certaintyTop.map((x) => x.code));
  const oddsCodes = new Set(highOddsTop.map((x) => x.code));
  const tradeCodes = new Set(tradingTop.map((x) => x.code));

  for (const item of aiCandidates) {
    const boards: Array<"确定性榜" | "高赔率榜" | "交易榜"> = [];
    if (certCodes.has(item.code)) boards.push("确定性榜");
    if (oddsCodes.has(item.code)) boards.push("高赔率榜");
    if (tradeCodes.has(item.code)) boards.push("交易榜");
    if (boards.length > 0) item.aiResonanceBoards = boards;
  }

  const resonanceItems = aiCandidates
    .filter((x) => (x.aiResonanceBoards?.length ?? 0) >= 2)
    .sort(
      (a, b) =>
        (b.aiResonanceBoards?.length ?? 0) - (a.aiResonanceBoards?.length ?? 0) ||
        (b.independentScores?.highOdds ?? 0) - (a.independentScores?.highOdds ?? 0)
    );

  // 默认汇总展示严格按「三榜真共振 -> 各独立榜前二去重」组织（绝不再相加混分！）
  const seenAi = new Set<string>();
  const topAiOrdered: LiveRecommendationItem[] = [];
  for (const cand of [
    ...resonanceItems,
    ...highOddsTop.slice(0, 2),
    ...certaintyTop.slice(0, 2),
    ...tradingTop.slice(0, 2),
  ]) {
    if (!seenAi.has(cand.code)) {
      seenAi.add(cand.code);
      topAiOrdered.push(cand);
    }
    if (topAiOrdered.length >= 6) break;
  }

  const aiIndustryRankings: AiIndustryRankingsContext = {
    version: "V1.1",
    certaintyTop,
    highOddsTop,
    tradingTop,
    resonanceItems,
    overheatedDowngradedCount,
    secondaryGapCount,
  };

  // ==========================================================================
  // 体系四 V1.1：创业板 20CM 短线正期望（P1 全市场实时创业板宽度 + Level 2 熔断解耦 + 观察候选留痕）
  // ==========================================================================
  const liveCybBreadth = liveFullChiNextBreadth;
  const globalLevel2Breaker = circuitBreakerLevel === 2;
  const cybRegimeOk = globalLevel2Breaker
    ? false
    : liveCybBreadth
    ? liveCybBreadth.regimeOk
    : growth20cmAvgPct >= -0.8 && bigLossRatePct < 12;
  const cybRegimeLabel = globalLevel2Breaker
    ? `【全市场 Level 2 熔断联动空仓】已停止创业板 20CM 新开仓（${liveCybBreadth?.regimeLabel ?? circuitBreakerSummary}）`
    : liveCybBreadth
    ? liveCybBreadth.regimeLabel
    : cybRegimeOk
    ? "创业板实时样本风险可控（允许实证正EV模式开仓）"
    : "创业板实时弱势/冰点体制（暂停正式池开仓）";

  const enabledPatterns: string[] = [];
  const disabledPatterns: string[] = [];
  const watchPatterns: string[] = [];
  for (const pid of ["P1", "P2", "P3", "P4", "P5", "P6"]) {
    const oosRow = chiNextReport.oosByPattern.get(pid);
    const isRow = chiNextReport.inSampleByPattern.get(pid);
    const gate: ChiNextEmpiricalGateStatus =
      oosRow?.empirical_gate_status ??
      isRow?.empirical_gate_status ??
      (oosRow && oosRow.valid_sample_count >= 5 && (oosRow.net_ev_pct ?? -1) > 0
        ? "ENABLED_POSITIVE_EV"
        : oosRow && (oosRow.net_ev_pct ?? 0) < 0
        ? "DISABLED_NEGATIVE_EV"
        : "WATCH_LOW_SAMPLE");
    if (gate === "ENABLED_POSITIVE_EV") enabledPatterns.push(pid);
    else if (gate === "DISABLED_NEGATIVE_EV") disabledPatterns.push(pid);
    else watchPatterns.push(pid);
  }

  const chiNextRefDate = fullMarket?.scanDate ?? getBeijingDateStr();
  const chiNextJsonDate = chiNextReport.raw?.latest_trade_date ?? null;
  const chiNextScanIsFresh = (() => {
    if (!chiNextJsonDate || !/^\d{4}-\d{2}-\d{2}$/.test(chiNextJsonDate)) return false;
    const diffDays = Math.abs(
      (Date.parse(`${chiNextRefDate}T00:00:00Z`) - Date.parse(`${chiNextJsonDate}T00:00:00Z`)) /
        86400_000
    );
    return Number.isFinite(diffDays) && diffDays <= 5;
  })();

  const chiNextCandidates: LiveRecommendationItem[] = [];
  const chiNextWatchCandidates: LiveRecommendationItem[] = [];
  for (const s of activeStocks) {
    if (s.board !== "CYB") continue;
    const codeUpper = s.code.toUpperCase();
    const prof = profileByCode.get(codeUpper);
    if (!prof) continue;
    const radarSeed = radarSeedByCode.get(codeUpper);
    const isExternalSource = !coreCodeSet.has(codeUpper);
    const fin4 = financialByCode.get(codeUpper) ?? null;

    const scanHit = chiNextScanMap.get(codeUpper);
    const chg = s.changePct ?? 0;
    const amp = s.amplitude ?? 0;
    const amt = s.turnoverAmount;
    const turn = s.turnoverRate;
    const { floatCap, capForSizing: cap } = resolveEffectiveFloatCapBillion(s);
    const validTotalCap =
      s.marketCap !== null && Number.isFinite(s.marketCap) && s.marketCap > 0
        ? round2(s.marketCap)
        : null;
    const pos52 = calcPos52w(s);

    // 排除流动性缺失/过差（< 3 亿）与一字涨停（零 null 放行）
    if (
      amt === null ||
      !Number.isFinite(amt) ||
      amt < 3 ||
      turn === null ||
      !Number.isFinite(turn) ||
      (chg >= 19.5 && amp <= 0.5)
    ) {
      continue;
    }

    // Batch 3B P0：彻底移除单日快照松弛 P6 / P2 兜底；仅接受新鲜多日 K 线实盘命中或严格可证非连板首板 P1
    const patternMatch = resolveChiNextPatternMatch({
      scanHit,
      scanIsFresh: chiNextScanIsFresh,
      changePct: chg,
      amplitude: amp,
      sparkline5d: s.sparkline5d,
    });
    const matchedPid = patternMatch.matchedPid;
    if (!matchedPid) continue;
    const verifiedScanHit = patternMatch.fromOfflineKline ? scanHit : undefined;

    const oosRow = chiNextReport.oosByPattern.get(matchedPid);
    const gateStatus: ChiNextEmpiricalGateStatus =
      verifiedScanHit?.empirical_gate_status ??
      oosRow?.empirical_gate_status ??
      (disabledPatterns.includes(matchedPid)
        ? "DISABLED_NEGATIVE_EV"
        : enabledPatterns.includes(matchedPid)
        ? "ENABLED_POSITIVE_EV"
        : "WATCH_LOW_SAMPLE");

    if (gateStatus === "DISABLED_NEGATIVE_EV") {
      continue;
    }

    const finGuard4 = evaluateFinancialHealthGuard({
      peTtm: s.peTtm,
      pcfTtm: s.pcfTtm ?? null,
      weightedAvgRoe: fin4?.weightedAvgRoe ?? null,
      deductWeightedAvgRoe: fin4?.deductWeightedAvgRoe ?? null,
      netMargin: fin4?.netMargin ?? null,
      reportPeriod: fin4?.reportPeriod ?? null,
    });

    // 先计算剥离熔断体制惩罚的纯策略得分，再叠加体制过滤
    let strategyScore = 54;
    if (verifiedScanHit && gateStatus === "ENABLED_POSITIVE_EV") strategyScore += 16;
    else if (verifiedScanHit) strategyScore += 8;

    if (chg >= 10 && chg <= 20) strategyScore += 15;
    else if (chg >= 3 && chg < 10) strategyScore += 10;

    if (amt >= 3 && amt <= 30) strategyScore += 10;
    else if (amt > 30) strategyScore += 6;
    if (turn >= 5 && turn <= 22) strategyScore += 8;
    if (cap !== null && cap >= 20 && cap <= 150) strategyScore += 8;
    else if (cap !== null && cap > 150 && cap <= 250) strategyScore += 4;
    if (pos52 !== null && pos52 >= 25 && pos52 <= 78) strategyScore += 7;
    strategyScore -= finGuard4.scorePenalty;

    const pureStrategyScore = Math.min(94, Math.max(40, Math.round(strategyScore)));
    const formalScore = Math.min(
      94,
      Math.max(40, Math.round(strategyScore - (cybRegimeOk ? 0 : 8)))
    );

    const evRec4 = evaluatedMap.get(codeUpper);
    if (evRec4) evRec4.engine4Score = formalScore;

    const passesPureStrategy =
      pureStrategyScore >= 74 || Boolean(verifiedScanHit && gateStatus === "ENABLED_POSITIVE_EV");
    const minReqScore = cybRegimeOk ? 74 : 80;
    const passesFormal =
      !globalLevel2Breaker &&
      (formalScore >= minReqScore ||
        Boolean(verifiedScanHit && gateStatus === "ENABLED_POSITIVE_EV"));

    if (!passesPureStrategy && !passesFormal) continue;

    const patternLabel = verifiedScanHit
      ? `${verifiedScanHit.pattern_name}（日K实盘命中 · ${gateStatus === "ENABLED_POSITIVE_EV" ? "实证正EV" : "小样本观察"}）`
      : `${matchedPid} 非连板首板实时硬条件命中（待盘后日K核验）`;

    const plan = buildPlanPrices({
      close: s.latestPrice,
      buyLowFactor: 0.975,
      buyHighFactor: 1.015,
      maxAcceptFactor: 1.06,
      tpFactor: 1.18,
      slFactor: 0.90,
      high52w: s.high52w,
      low52w: s.low52w,
      pos52wPct: pos52,
      capTpBy52w: true,
    });

    const hkCap = oosRow?.half_kelly_cap_pct ?? 0;
    const posRiskNotes: string[] = [...finGuard4.riskNotes];
    let posRiskFactor = 1.0;
    if (!cybRegimeOk) {
      posRiskFactor = round2(posRiskFactor * 0.5);
      posRiskNotes.push("创业板当前处于弱势/冰点体制，强制降仓 ×0.5 且仅作盘中强弱观察");
    }
    if (gateStatus === "WATCH_LOW_SAMPLE") {
      posRiskFactor = round2(posRiskFactor * 0.5);
      posRiskNotes.push(`模式 ${matchedPid} 样本内有效样本不足（<5笔），Wilson 置信区间极宽（×0.5）`);
    }
    if (!verifiedScanHit) {
      posRiskFactor = round2(posRiskFactor * 0.75);
      posRiskNotes.push("非离线日K硬形态命中，仅作次日 09:25–10:00 条件跟踪");
    }
    posRiskFactor = round2(Math.min(posRiskFactor, finGuard4.maxPositionRiskFactor));

    const oosEvText =
      oosRow && oosRow.net_ev_pct !== null
        ? `OOS净EV ${oosRow.net_ev_pct > 0 ? "+" : ""}${oosRow.net_ev_pct}%（n=${oosRow.valid_sample_count}，Wilson 95%CI ${oosRow.wilson_ci_low_pct ?? "--"}%–${oosRow.wilson_ci_high_pct ?? "--"}%）`
        : "OOS 样本积累中 [G]";

    const baseCard: LiveRecommendationItem = {
      id: `CYB-${s.code}`,
      systemId: "chinext-20cm",
      systemTitle: "创业板20CM正期望 V1.1",
      code: s.code,
      symbol: s.symbol,
      name: s.name,
      boardLabel: "创业板 (20CM)",
      sector: prof.sector,
      matchedModel: patternLabel,
      pool:
        cybRegimeOk &&
        verifiedScanHit &&
        gateStatus === "ENABLED_POSITIVE_EV" &&
        !finGuard4.isDeepLoss &&
        formalScore >= 78
          ? "formal"
          : "conditional",
      score: passesFormal ? formalScore : pureStrategyScore,
      positionRiskFactor: posRiskFactor,
      positionRiskNotes: posRiskNotes,
      empiricalGateStatus: gateStatus,
      empiricalOosEvPct: oosRow?.net_ev_pct ?? null,
      empiricalWilsonCi: [oosRow?.wilson_ci_low_pct ?? null, oosRow?.wilson_ci_high_pct ?? null],
      halfKellyCapPct: hkCap > 0 ? hkCap : 10,
      latestClose: s.latestPrice,
      changePct: s.changePct,
      turnoverAmountBillion: round2(amt),
      marketCapBillion: validTotalCap,
      floatMarketCapBillion: floatCap,
      turnoverRatePct: turn,
      peTtm: s.peTtm,
      pb: s.pb,
      pos52wPct: pos52,
      ...plan,
      holdHorizon: "1–2 个交易日（T+1 -10% 灾难左尾硬止损）",
      recommendReason: `【${matchedPid} · ${oosEvText}${isExternalSource ? " · 全市场雷达新发现" : ""}】现价 ¥${s.latestPrice.toFixed(2)}（${chg >= 0 ? "+" : ""}${chg.toFixed(2)}%），振幅 ${amp.toFixed(2)}%、成交额 ${amt.toFixed(1)} 亿、换手 ${turn.toFixed(2)}%${floatCap !== null ? `、流通市值 ${floatCap.toFixed(0)} 亿` : validTotalCap !== null ? `、总市值 ${validTotalCap.toFixed(0)} 亿` : ""}；巨潮近30日逐股公告核验无致命利空，采用 20CM 宽止损(-10%)截断黑天鹅、半凯利建议上限 ${hkCap > 0 ? `${hkCap}%` : "≤10%"}（仓位系数 ×${posRiskFactor}）。`,
      hypeLogic: prof.hypeLogic,
      riskWarning: `${prof.structuralRisks}${posRiskNotes.length > 0 ? `；【实证与财务风控】${posRiskNotes.join("；")}` : ""}；高开超 +6%（¥${plan.maxAcceptablePrice.toFixed(2)}）自动放弃，T+1 触发 -10%（¥${plan.stopLossPrice.toFixed(2)}）无条件左尾截断。`,
      triggerCondition: `09:25 竞价不超 ¥${plan.maxAcceptablePrice.toFixed(2)} + 09:35 站稳 VWAP 且创业板体制转强；若遇大面/核按钮立即撤销。`,
      evidenceTags: verifiedScanHit ? ["K", "C", "I"] : ["K", "C", "G"],
      sourceType: isExternalSource ? "radar_external" : "core_pool",
      radarTag: radarSeed?.radarLabel ?? (isExternalSource ? "全市场漏斗初筛" : undefined),
      radarEventUrl: radarSeed?.eventUrl,
      riskCheckedAt,
      riskSourceStatus: "verified_clean",
      riskAuditSummary: "巨潮近30日逐股定向公告核验通过",
      financialReportPeriod: fin4?.reportPeriod ?? null,
      financialSnapshot: {
        reportPeriod: fin4?.reportPeriod ?? null,
        weightedAvgRoe: fin4?.weightedAvgRoe ?? null,
        deductWeightedAvgRoe: fin4?.deductWeightedAvgRoe ?? null,
        netMargin: fin4?.netMargin ?? null,
        isDeepLoss: finGuard4.isDeepLoss,
        pcfNegativeWarning: finGuard4.isPcfNegative && !finGuard4.isDeepLoss,
      },
      tradePlanRevoked: false,
    };

    if (passesFormal) {
      chiNextCandidates.push(baseCard);
    } else if (passesPureStrategy) {
      const blockLevel: 1 | 2 = globalLevel2Breaker ? 2 : 1;
      const blockReason = globalLevel2Breaker
        ? "全市场触发 Level 2 退潮期空仓熔断，创业板 20CM 正式开仓已联动暂停；本标的仅满足策略形态与 30 日公告排雷，已转入「观察候选」。"
        : "创业板处于弱势/冰点体制（正式池门槛提高至 80 分），本标的满足纯策略条件（>=74 分），暂归入「观察候选」。";
      chiNextWatchCandidates.push({
        ...baseCard,
        pool: "conditional",
        positionRiskFactor: 0,
        positionRiskNotes: [`【熔断/体制观察降级】${blockReason}`, ...posRiskNotes],
        recommendReason: `【观察候选·被 ${blockLevel === 2 ? "Level 2 熔断" : "弱势体制"}拦截】${baseCard.recommendReason}`,
        triggerCondition: `【观察候选·严禁直接开仓】仅用于复盘验证 20CM 形态有效性；待全市场脱离熔断且创业板体制转强后再参考：${baseCard.triggerCondition}`,
        circuitBlockedByLevel: blockLevel,
        circuitBlockedReason: blockReason,
      });
    }
  }
  chiNextCandidates.sort(
    (a, b) =>
      b.score * (b.positionRiskFactor ?? 1) - a.score * (a.positionRiskFactor ?? 1) ||
      (b.empiricalOosEvPct ?? -99) - (a.empiricalOosEvPct ?? -99)
  );
  chiNextWatchCandidates.sort(
    (a, b) =>
      b.score - a.score ||
      (b.empiricalOosEvPct ?? -99) - (a.empiricalOosEvPct ?? -99)
  );

  const chiNextMarketContext: ChiNextMarketContext = {
    version: "V1.1",
    latestTradeDate: fullMarket?.scanDate ?? chiNextReport.raw?.latest_trade_date ?? null,
    universeScope: liveCybBreadth
      ? `全市场实时创业板 ${liveCybBreadth.totalActiveNonSt} 只非ST（体制实时计算，取代静态 JSON）`
      : chiNextReport.raw?.universe_scope ?? "等待运行全市场扫描",
    regimeOk: cybRegimeOk,
    regimeLabel: cybRegimeLabel,
    aboveMa10RatioPct: liveCybBreadth?.upRatioPct ?? chiNextReport.raw?.chinext_sentiment?.above_ma10_ratio_pct ?? null,
    enabledPatterns,
    disabledPatterns,
    watchPatterns,
    samplingBiasNote:
      "体制开关已升级为全市场 1,350+ 创业板实时宽度 + 全市场 Level 2 熔断联动；历史形态 EV 门控基于去偏差深交所等距抽样 240 日回测。",
  };

  // V1.1 四大体系宁缺毋滥裁切（退潮/2级熔断严格 0 只正式建议，同时保留观察候选供复盘对照）
  const shortTermLimit =
    sampleCircuitBreaker || stageDef.isForcedEmpty
      ? 0
      : circuitBreakerLevel === 1 || detectedStage === "冰点期" || detectedStage === "高潮期"
      ? 3
      : 5;
  const shortTermMinScore =
    circuitBreakerLevel === 1 || detectedStage === "冰点期" || detectedStage === "高潮期"
      ? 78
      : 72;
  const topShortTerm = shortTermCandidates
    .filter((item) => item.score >= shortTermMinScore)
    .slice(0, shortTermLimit);

  // 若 1 级警戒收紧门槛(78分)导致 72–77 分标的未入正式池，也归入观察候选供溯源
  if (!sampleCircuitBreaker && !stageDef.isForcedEmpty && shortTermMinScore > 72) {
    for (const cand of shortTermCandidates) {
      if (cand.score >= 72 && cand.score < shortTermMinScore) {
        const l1Reason = `当前处于「${detectedStage}」（Level ${circuitBreakerLevel} 警戒），正式池门槛收紧至 ${shortTermMinScore} 分；本标的策略评分 ${cand.score} 分已达常规标准（>=72），归入观察候选。`;
        shortTermWatchCandidates.push({
          ...cand,
          pool: "conditional",
          circuitBlockedByLevel: 1,
          circuitBlockedReason: l1Reason,
          recommendReason: `【观察候选·1级警戒门槛收紧】${cand.recommendReason}`,
        });
      }
    }
  }

  const topShortTermWatch = shortTermWatchCandidates.slice(0, 8);
  const topValue = valueCandidates.slice(0, 5);
  const topAi = topAiOrdered;
  const topChiNext = globalLevel2Breaker ? [] : chiNextCandidates.slice(0, cybRegimeOk ? 5 : 2);
  const topChiNextWatch = chiNextWatchCandidates.slice(0, 8);

  const shortTermDiag = buildEmptyGroupDiagnostics({
    systemTitle: "最强交易机会 V1.1",
    formalCount: topShortTerm.length,
    watchCount: shortTermWatchCandidates.length,
    globalRiskSourceStatus,
    isCircuitBreakerActive: sampleCircuitBreaker || Boolean(stageDef.isForcedEmpty) || circuitBreakerLevel >= 1,
    circuitLevelLabel:
      sampleCircuitBreaker || stageDef.isForcedEmpty
        ? `Level ${circuitBreakerLevel || 2} ${detectedStage}熔断`
        : `Level 1 ${detectedStage}警戒门槛收紧`,
  });
  const valueDiag = buildEmptyGroupDiagnostics({
    systemTitle: "未定价价值重估 V1.1",
    formalCount: topValue.length,
    watchCount: 0,
    globalRiskSourceStatus,
    isCircuitBreakerActive: false,
  });
  const aiDiag = buildEmptyGroupDiagnostics({
    systemTitle: "AI+新产业认知差 V1.1",
    formalCount: topAi.length,
    watchCount: 0,
    globalRiskSourceStatus,
    isCircuitBreakerActive: false,
  });
  const chiNextDiag = buildEmptyGroupDiagnostics({
    systemTitle: "创业板20CM正期望 V1.1",
    formalCount: topChiNext.length,
    watchCount: chiNextWatchCandidates.length,
    globalRiskSourceStatus,
    isCircuitBreakerActive: globalLevel2Breaker || !cybRegimeOk,
    circuitLevelLabel: globalLevel2Breaker
      ? "Level 2 全市场退潮期熔断"
      : "创业板弱势/冰点体制门槛收紧",
  });

  // 回标每个入选标的到 evaluatedMap.recommendedSystems（供 Milestone 3 冻结落库，仅回标正式建议确保 OOS 安全）
  const allRecommended = [...topShortTerm, ...topValue, ...topAi, ...topChiNext];
  for (const item of allRecommended) {
    const rec = evaluatedMap.get(item.code.toUpperCase());
    if (rec && !rec.recommendedSystems.includes(item.systemId)) {
      rec.recommendedSystems.push(item.systemId);
    }
  }

  const evaluatedSignals = Array.from(evaluatedMap.values());
  const dualPoolSummary: DualPoolClosedLoopSummary = {
    corePoolEvaluated: evaluatedSignals.filter((e) => e.sourceType === "core_pool").length,
    radarExternalEvaluated: evaluatedSignals.filter((e) => e.sourceType === "radar_external").length,
    radarExternalPassedFilter: evaluatedSignals.filter(
      (e) => e.sourceType === "radar_external" && e.passedHardFilter
    ).length,
    radarExternalRecommended: new Set(
      allRecommended
        .filter((it) => it.sourceType === "radar_external")
        .map((it) => it.code.toUpperCase())
    ).size,
    cninfoRiskVetoedCount,
    breadthSource,
    circuitBreakerLevel,
  };

  const fullMarketFunnel: FullMarketFunnelSummary = stage1FunnelMeta
    ? {
        mode: "full_market_2stage",
        catalogTotal: stage1FunnelMeta.catalogTotal,
        scannedValidCount: stage1FunnelMeta.scannedValidCount,
        coarseCandidateCount: stage1FunnelMeta.coarseCandidateCount,
        stage2EvaluatedCount: activeStocks.length,
        riskVetoedCount: cninfoRiskVetoedCount,
        riskUnavailableCount: cninfoAudit.unavailableCount,
        scanDurationMs: Date.now() - scanStartedAtMs,
        isComplete: stage1FunnelMeta.isComplete,
        completenessReason: stage1FunnelMeta.completenessReason,
        perSystemCoarseCounts: stage1FunnelMeta.perSystemCoarseCounts,
      }
    : {
        mode: "dual_pool_legacy",
        catalogTotal: stage2Items.length,
        scannedValidCount: activeStocks.length,
        coarseCandidateCount: stage2Items.length,
        stage2EvaluatedCount: activeStocks.length,
        riskVetoedCount: cninfoRiskVetoedCount,
        riskUnavailableCount: cninfoAudit.unavailableCount,
        scanDurationMs: Date.now() - scanStartedAtMs,
        isComplete: false,
        completenessReason: "旧版双池扫描（未覆盖全市场 5,225 只标的）",
        perSystemCoarseCounts: {
          "short-term": activeStocks.length,
          "value-reval": valueScannedCount,
          "ai-industry": aiCandidates.length,
          "chinext-20cm": activeStocks.filter((s) => s.board === "CYB").length,
        },
      };

  // 识别跨模型共振（同时入选 ≥2 个体系 TOP6 正式推荐的标的）
  const codeSystemsMap = new Map<
    string,
    { item: LiveRecommendationItem; systems: Set<SystemId> }
  >();
  for (const item of allRecommended) {
    const existing = codeSystemsMap.get(item.code);
    if (existing) {
      existing.systems.add(item.systemId);
    } else {
      codeSystemsMap.set(item.code, { item, systems: new Set([item.systemId]) });
    }
  }
  const crossSystemResonances = Array.from(codeSystemsMap.values())
    .filter((v) => v.systems.size >= 2)
    .map((v) => ({
      code: v.item.code,
      name: v.item.name,
      boardLabel: v.item.boardLabel,
      sector: v.item.sector,
      latestClose: v.item.latestClose,
      systems: Array.from(v.systems),
    }))
    .sort((a, b) => b.systems.length - a.systems.length);

  const generatedAt = new Date().toISOString();
  const fullBreadthCountLabel = liveFullBreadth?.totalActiveNonSt ?? 5028;

  return {
    generatedAt,
    versionId: generatedAt,
    dataSource: dataSourceMeta,
    universeTotal: activeStocks.length,
    groups: {
      "short-term": {
        systemId: "short-term",
        title: "最强交易机会 V1.1",
        horizon: "1–5 个交易日",
        focusSummary:
          sampleCircuitBreaker || stageDef.isForcedEmpty
            ? `已由${hasFullBreadth ? `全市场 ${fullBreadthCountLabel} 股真实宽度` : "样本宽度"}判定「${detectedStage}」（Level ${circuitBreakerLevel} 熔断空仓，正式建议 0 只${shortTermWatchCandidates.length > 0 ? ` · 忽略熔断原始命中 ${shortTermWatchCandidates.length} 只观察候选` : " · 策略本身亦无命中标的"}）`
            : `当前由${hasFullBreadth ? `全市场 ${fullBreadthCountLabel} 股真实宽度` : "样本宽度"}判定「${detectedStage}」（建议总仓位上限 ${effectiveMaxPosLabel}），全市场两阶段漏斗精选 TOP${topShortTerm.length}`,
        scannedCount: fullMarketFunnel.perSystemCoarseCounts["short-term"],
        items: topShortTerm,
        watchItems: topShortTermWatch,
        rawMatchedCount: topShortTerm.length + shortTermWatchCandidates.length,
        circuitBlockedCount: shortTermWatchCandidates.length,
        emptyReasonKind: shortTermDiag.emptyReasonKind,
        emptyReasonDetail: shortTermDiag.emptyReasonDetail,
        methodologyNote:
          "V1.1 量化熔断与动态评分版：全市场 5,225 股两阶段漏斗粗筛 -> 30日法定公告排雷 -> 三层评分，Level 2 熔断期间正式建议严守 0 只并同步留存「观察候选」供复盘核验。",
      },
      "value-reval": {
        systemId: "value-reval",
        title: "未定价价值重估 V1.1",
        horizon: "3–12 个月 / 2–5 年",
        focusSummary: `全市场漏斗覆盖 ${fullMarketFunnel.scannedValidCount} 股（粗筛候选 ${fullMarketFunnel.perSystemCoarseCounts["value-reval"]} 只，通过 5 项价值陷阱硬门，自动否决 ${valueVetoSamples.length} 只），结合 PE/PCF 净现比、右侧拐点与三情景凸性赔率精选 TOP${topValue.length}`,
        scannedCount: valueScannedCount,
        items: topValue,
        watchItems: [],
        rawMatchedCount: topValue.length,
        circuitBlockedCount: 0,
        emptyReasonKind: valueDiag.emptyReasonKind,
        emptyReasonDetail: valueDiag.emptyReasonDetail,
        methodologyNote:
          "V1.1 反价值陷阱与凸性版：自动纳入全市场 5,225 股低估值拐点与公告催化候选，剔除负现金流/巨潮排雷/高位透支，按保守先验 EV 与半凯利筛选。",
      },
      "ai-industry": {
        systemId: "ai-industry",
        title: "AI+新产业认知差 V1.1",
        horizon: "3–36 个月",
        focusSummary: `动态市场隐含认知纠偏（下调过热拥挤 ${overheatedDowngradedCount} 只，捕捉黄金二次预期差 ${secondaryGapCount} 只），严格独立输出确定性/高赔率/交易三榜及 ${resonanceItems.length} 只共振标的`,
        scannedCount: aiCandidates.length,
        items: topAi,
        watchItems: [],
        rawMatchedCount: topAi.length,
        circuitBlockedCount: 0,
        emptyReasonKind: aiDiag.emptyReasonKind,
        emptyReasonDetail: aiDiag.emptyReasonDetail,
        methodologyNote:
          "V1.1 动态隐含认知版：实时用 52 周分位/PE/换手纠偏静态 M1–M4 认知滞后，严禁三榜混分排序，对 M5 拥挤自动触发 ×0.5 降权。",
      },
      "chinext-20cm": {
        systemId: "chinext-20cm",
        title: "创业板20CM正期望 V1.1",
        horizon: "1–5 个交易日",
        focusSummary: `${cybRegimeLabel}${globalLevel2Breaker ? ` · 忽略熔断原始命中 ${chiNextWatchCandidates.length} 只观察候选` : ""} · 实证启用 [${enabledPatterns.join(",") || "无"}] / 自动禁用负EV [${disabledPatterns.join(",") || "无"}]`,
        scannedCount: fullMarketFunnel.perSystemCoarseCounts["chinext-20cm"],
        items: topChiNext,
        watchItems: topChiNextWatch,
        rawMatchedCount: topChiNext.length + chiNextWatchCandidates.length,
        circuitBlockedCount: chiNextWatchCandidates.length,
        emptyReasonKind: chiNextDiag.emptyReasonKind,
        emptyReasonDetail: chiNextDiag.emptyReasonDetail,
        methodologyNote:
          "V1.1 实证门控版：基于全市场创业板实时宽度与去偏差深交所等距抽样 240 日回测，仅开放样本内正 EV 模式，Level 2 熔断期间正式池归零并留存策略本身观察候选。",
      },
    },
    shortTermMarketContext,
    valueMarketContext,
    aiIndustryRankings,
    chiNextMarketContext,
    dualPoolSummary,
    fullMarketFunnel,
    riskCheckedAt,
    riskSourceStatus: globalRiskSourceStatus,
    evaluatedSignals,
    crossSystemResonances,
    disclaimer:
      "以上所有收盘价、涨跌幅、市值、估值与 52 周分位均来自实时行情接口 [K]，买入/止盈/止损为条件研究模型测算 [C]，仅供投研模拟参考，不构成任何实盘投资建议或收益承诺。",
  };
}
