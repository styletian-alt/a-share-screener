import { readFile } from "node:fs/promises";
import path from "node:path";
import { BOARD_FULL_LABELS } from "@/lib/data/screener";
import { getStocksSnapshot } from "@/lib/data/ths-adapter";
import type { DataSourceMeta, StockItem } from "@/lib/data/types";
import { SENTIMENT_STAGES, SHORT_TERM_MODES } from "./catalog";
import {
  extractExternalRadarSeedCandidates,
  readLatestFullMarketDiscovery,
  type ExternalRadarSeedCandidate,
  type FullMarketDiscoveryReport,
} from "./full-market-scanner";
import {
  calculateThreeScenarioValuation,
  evaluateMarketImpliedAwareness,
  evaluateShortTermScore,
  evaluateValueTrapAndCashQuality,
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

export interface SystemRecommendationGroup {
  systemId: SystemId;
  title: string;
  horizon: string;
  focusSummary: string;
  scannedCount: number;
  items: LiveRecommendationItem[];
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
  capTpBy52w?: boolean;
}) {
  const c = params.close;
  const buyZoneLow = round2(c * params.buyLowFactor);
  const buyZoneHigh = round2(c * params.buyHighFactor);
  const maxAcceptablePrice = round2(c * params.maxAcceptFactor);
  let takeProfitPrice = round2(c * params.tpFactor);
  if (params.capTpBy52w && params.high52w !== null && params.high52w > c * 1.08) {
    takeProfitPrice = round2(Math.min(takeProfitPrice, params.high52w * 1.03));
  }
  const stopLossPrice = round2(c * params.slFactor);
  const midBuy = (buyZoneLow + buyZoneHigh) / 2;
  const expectedUpsidePct = round2(((takeProfitPrice - midBuy) / midBuy) * 100);
  const expectedDownsidePct = round2(((midBuy - stopLossPrice) / midBuy) * 100);
  const payoffRatio =
    expectedDownsidePct > 0 ? round2(expectedUpsidePct / expectedDownsidePct) : 2.0;

  return {
    buyZoneLow,
    buyZoneHigh,
    maxAcceptablePrice,
    takeProfitPrice,
    expectedUpsidePct,
    stopLossPrice,
    expectedDownsidePct,
    payoffRatio,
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
  /AI|算力|芯片|半导体|光模块|光通信|机器人|人形|具身|大模型|液冷|数据中心|固态|储能|低空|商业航天|卫星|量子|脑机|生物制造|新材料|国产替代|高端装备|碳化硅|光电|传感|伺服|智能驾驶|无人机|激光|精密/i;

function buildSyntheticProfileForRadar(
  seed: ExternalRadarSeedCandidate,
  board: StockItem["board"]
): ResearchStockProfile {
  const sector =
    seed.radarType === "catalyst_dark_horse"
      ? `池外公告催化 · ${seed.radarLabel.replace(/\s*\[K\]/, "")}`
      : seed.radarType === "value_inflection"
      ? "池外低估值拐点 · 中小盘"
      : "池外资金异动 · 活跃先锋";

  const combinedText = `${seed.name} ${seed.eventTitle ?? ""} ${seed.reason}`;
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
 * 统一拉取「72 只核心池 + 最多 24 只全市场 5,225 股池外动态雷达标的（总计 ≤96 只，适配单批 100 上限）」实时行情，
 * 接入全市场 5,028 股真实宽度接管体系一三级熔断，并同台运行四大独立选股体系输出可 A/B 对照的冻结信号快照。
 */
export async function generateMultiSystemRecommendations(options?: {
  fullMarket?: FullMarketDiscoveryReport | null;
  includeRadarExternal?: boolean;
}): Promise<MultiSystemRecommendationsResponse> {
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

  const cninfoRiskByCode = new Map<string, string>();
  for (const risk of fullMarket?.riskMineBlacklist ?? []) {
    const c = risk.code.toUpperCase();
    if (!cninfoRiskByCode.has(c)) {
      cninfoRiskByCode.set(c, `巨潮7日排雷(${risk.announcementDate}): ${risk.title.slice(0, 42)}`);
    }
  }

  const coreCodes = RESEARCH_UNIVERSE.map((u) => u.code.toUpperCase());
  const radarCodes = radarSeeds.map((r) => r.code.toUpperCase());
  const targetCodes = [...coreCodes, ...radarCodes];
  const origEnvCodes = process.env.THS_API_STOCK_CODES;

  let snapshot;
  try {
    // 核心 72 股 + 池外雷达 <=24 股，合计 <=96 股，单次批量拉取不超同花顺 100 上限
    process.env.THS_API_STOCK_CODES = targetCodes.join(",");
    snapshot = await getStocksSnapshot({ mode: "auto" });
  } finally {
    if (origEnvCodes === undefined) {
      delete process.env.THS_API_STOCK_CODES;
    } else {
      process.env.THS_API_STOCK_CODES = origEnvCodes;
    }
  }

  const chiNextReport = await readChiNextLatestReport();
  const chiNextScanMap = chiNextReport.candidateMap;

  // 构建合并画像映射（核心池使用人工研究画像，池外雷达构建保守动态画像）
  const profileByCode = new Map<string, ResearchStockProfile>(RESEARCH_PROFILE_BY_CODE);
  for (const s of snapshot.items) {
    const code = s.code.toUpperCase();
    if (!profileByCode.has(code)) {
      const seed = radarSeedByCode.get(code);
      if (seed) {
        profileByCode.set(code, buildSyntheticProfileForRadar(seed, s.board));
      }
    }
  }

  // 通用一票否决硬过滤（ST / 停牌 / 巨潮7日减持立案排雷 / 流动性枯竭 <3,000万）+ 冻结快照记录
  const evaluatedMap = new Map<string, EvaluatedSignalSnapshot>();
  const activeStocks: StockItem[] = [];
  let cninfoRiskVetoedCount = 0;

  for (const s of snapshot.items) {
    if (s.isDemoPlaceholder) continue;
    const code = s.code.toUpperCase();
    const radarSeed = radarSeedByCode.get(code);
    const sourceType: SignalSourceType = radarSeed ? "radar_external" : "core_pool";
    const riskReason = cninfoRiskByCode.get(code);
    const amtBillion = s.turnoverAmount ?? 0;

    let rejectReason: string | null = null;
    if (s.isSt) rejectReason = "ST/*ST或退市风险标的";
    else if (s.isSuspended || s.latestPrice <= 0) rejectReason = "停牌或无有效收盘行情";
    else if (riskReason) {
      rejectReason = riskReason;
      cninfoRiskVetoedCount += 1;
    } else if (amtBillion > 0 && amtBillion < 0.3) {
      rejectReason = `日成交额 ${(amtBillion * 10000).toFixed(0)} 万元低于 3,000 万流动性底线`;
    }

    const passedHardFilter = rejectReason === null;
    evaluatedMap.set(code, {
      symbol: code,
      stockName: s.name,
      board: s.board,
      sourceType,
      radarTag: radarSeed ? `${radarSeed.radarType}:${radarSeed.radarLabel}` : null,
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
  const smallCapStocks = activeStocks.filter((s) => s.marketCap !== null && s.marketCap < 300);
  const largeCapStocks = activeStocks.filter((s) => s.marketCap !== null && s.marketCap >= 800);

  const mainBoardAvgPct = avgOf(mainBoardStocks);
  const growth20cmAvgPct = avgOf(growth20cmStocks);
  const smallCapAvgPct = avgOf(smallCapStocks);
  const largeCapAvgPct = avgOf(largeCapStocks);
  const totalTurnoverBillion = round2(
    activeStocks.reduce((acc, s) => acc + (s.turnoverAmount ?? 0), 0)
  );

  // 第一步：优先使用全市场 5,028 股真实宽度接管情绪周期与三级熔断（缺失时自动回退 72 股样本）
  const hasFullBreadth = Boolean(
    fullMarket?.breadth && fullMarket.breadth.totalActiveNonSt >= 1000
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

  if (hasFullBreadth && fullMarket?.breadth) {
    const b = fullMarket.breadth;
    detectedStage = b.stage;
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

  // 第二步：题材扫描与内部竞争角色梯队定位（TOP5 题材 + 退潮黑名单）
  const themeBuckets = new Map<string, StockItem[]>();
  for (const s of activeStocks) {
    const prof = profileByCode.get(s.code.toUpperCase());
    if (!prof) continue;
    const themeKey = prof.sector.split("·")[0].trim();
    const list = themeBuckets.get(themeKey) ?? [];
    list.push(s);
    themeBuckets.set(themeKey, list);
  }

  const allThemeLadders: ShortTermThemeLadder[] = Array.from(themeBuckets.entries()).map(
    ([themeName, stocks]) => {
      const avgChangePct = avgOf(stocks);
      const themeTurnover = round2(
        stocks.reduce((acc, st) => acc + (st.turnoverAmount ?? 0), 0)
      );
      const maxChg = Math.max(...stocks.map((st) => st.changePct ?? -99));
      const isEbbing = avgChangePct <= -2.0 && maxChg < 3;

      const sortedByStrength = [...stocks].sort(
        (a, b) => (b.changePct ?? -99) - (a.changePct ?? -99)
      );
      const maxAmtCode = [...stocks].sort(
        (a, b) => (b.turnoverAmount ?? 0) - (a.turnoverAmount ?? 0)
      )[0]?.code;

      const leaders = sortedByStrength.slice(0, 3).map((st, idx) => {
        const chg = st.changePct ?? 0;
        const cap = st.marketCap ?? 0;
        let role: ThemeRole = "低位先锋";
        if (idx === 0 && chg >= 7) role = "空间龙头";
        else if (idx === 0 && chg >= 3) role = "情绪龙头";
        else if (st.code === maxAmtCode && cap >= 400) role = "容量中军";
        else if (idx === 0) role = "题材龙头";
        else if (cap >= 400) role = "趋势核心";
        else if ((st.turnoverRate ?? 0) >= 6) role = "换手核心";
        else role = "低位先锋";

        return {
          code: st.code,
          name: st.name,
          role,
          changePct: round2(chg),
          turnoverBillion: round2(st.turnoverAmount ?? 0),
        };
      });

      let categoryHint = "4. 首次分歧后可能回流的题材";
      if (isEbbing) categoryHint = "退潮黑名单（规避）";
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
        leaders,
      };
    }
  );

  const ebbingThemeSet = new Set(
    allThemeLadders.filter((t) => t.isEbbing).map((t) => t.themeName)
  );
  const topThemes = allThemeLadders
    .filter((t) => !t.isEbbing)
    .sort(
      (a, b) =>
        b.avgChangePct * 10 +
        Math.min(20, b.totalTurnoverBillion / 10) -
        (a.avgChangePct * 10 + Math.min(20, a.totalTurnoverBillion / 10))
    )
    .slice(0, 5);
  const topThemeRank = new Map(topThemes.map((t, idx) => [t.themeName, idx + 1]));
  const leaderRoleByCode = new Map<string, ThemeRole>();
  for (const t of allThemeLadders) {
    for (const l of t.leaders) {
      leaderRoleByCode.set(l.code.toUpperCase(), l.role);
    }
  }

  // 第三步：三层筛选架构（一票否决门 × 动态权重100分 × 独立风险仓位系数）
  // 即使触发 2 级空仓熔断，仍向 evaluatedMap 记录潜在得分（便于 OOS 验证熔断是否真实避开负EV），但正式输出严格归零！
  const shortTermCandidates: LiveRecommendationItem[] = [];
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

    const themeName = prof.sector.split("·")[0].trim();
    const chg = s.changePct ?? 0;
    const amp = s.amplitude ?? 0;
    const amt = s.turnoverAmount ?? 0;
    const turn = s.turnoverRate ?? 0;
    const cap = s.marketCap;
    const pos52 = calcPos52w(s);
    const ret5d = calc5dReturnPct(s);
    const is20cm = s.board === "CYB" || s.board === "KCB";
    const is30cm = s.board === "BSE";
    const isOneWordLimitUp = is30cm
      ? chg >= 29.5 && amp <= 0.5
      : is20cm
      ? chg >= 19.5 && amp <= 0.5
      : chg >= 9.8 && amp <= 0.5;
    const isThemeEbbing = ebbingThemeSet.has(themeName);

    // 构建价位预案并提前核验净盈亏比（扣除 0.25% 双边成本后 ≥ 1.5）
    const plan = buildPlanPrices({
      close: s.latestPrice,
      buyLowFactor: chg >= 4 ? 0.975 : 0.985,
      buyHighFactor: chg >= 4 ? 1.012 : 1.008,
      maxAcceptFactor: is20cm ? 1.038 : 1.028,
      tpFactor: is20cm ? 1.14 : 1.105,
      slFactor: is20cm ? 0.94 : 0.952,
      high52w: s.high52w,
      low52w: s.low52w,
    });
    const netUpside = Math.max(0, plan.expectedUpsidePct - 0.25);
    const netDownside = plan.expectedDownsidePct + 0.25;
    const netPayoffRatio = netDownside > 0 ? round2(netUpside / netDownside) : 0;

    // 正交化主策略 M1–M5 归类
    let modeId: ShortTermModeId = "M5";
    if (chg >= (is20cm ? 14 : 8.5) && (ret5d ?? 0) >= (is20cm ? 25 : 15)) {
      modeId = "M2"; // 连板接力
    } else if (chg >= (is20cm ? 9.5 : 6.5)) {
      modeId = "M1"; // 首板启动
    } else if (chg <= -0.5 && (ret5d ?? 0) >= 3 && amp >= 3.5) {
      modeId = "M3"; // 炸板/断板分歧反包观察
    } else if (chg >= 0.8 && (pos52 === null || pos52 <= 65) && (cap === null || cap < 500)) {
      modeId = "M4"; // 低位二次启动
    } else {
      modeId = "M5"; // 非涨停趋势/容量中军
    }

    const modeDef = SHORT_TERM_MODES.find((m) => m.id === modeId)!;
    const boardTag = is30cm
      ? "30CM北交所"
      : is20cm
      ? "20CM创业板与科创板"
      : "10CM主板";
    const awarenessTag = topThemeRank.has(themeName) ? "明线共识" : "暗线潜伏";
    const capTag = cap !== null && cap >= 400 ? "大盘容量" : "小盘情绪";
    const strategyTag = `${modeDef.name} | ${boardTag} | ${awarenessTag} | ${capTag}`;
    const themeRole: ThemeRole =
      leaderRoleByCode.get(codeUpper) ??
      (cap !== null && cap >= 400 ? "容量中军" : "换手核心");

    // 第一层：6 项一票否决门
    const vetoFlags = {
      missingDataOrFalsified: s.latestPrice <= 0,
      complianceOrFundamentalMine: s.isSt || s.isSuspended || cninfoRiskByCode.has(codeUpper),
      regulatoryAnomalySuppression: (ret5d ?? 0) >= (is20cm ? 45 : 30),
      unfillableOrIlliquid: amt < 3 || isOneWordLimitUp,
      ebbingThemeOrCircuitBreaker: isThemeEbbing && chg < 3,
      negativeEvPayoff: netPayoffRatio < 1.5,
    };

    // 第二层：6 维度 0–100 原始分（交由 evaluateShortTermScore 按动态权重精确加权）
    const themeRank = topThemeRank.get(themeName);
    const themeContinuityRaw = themeRank
      ? Math.max(68, 94 - (themeRank - 1) * 5)
      : isThemeEbbing
      ? 25
      : 58;

    const leaderAdvantageRaw =
      themeRole === "空间龙头" || themeRole === "情绪龙头"
        ? 88
        : themeRole === "容量中军" || themeRole === "题材龙头"
        ? 82
        : themeRole === "趋势核心" || themeRole === "换手核心"
        ? 74
        : 66;

    let volumePriceRaw = 60;
    if (turn >= 2 && turn <= 16) volumePriceRaw += 18;
    else if (turn > 0.8 && turn <= 22) volumePriceRaw += 10;
    if (chg >= 1.5 && chg <= 12) volumePriceRaw += 14;
    else if (chg > -3 && chg < 1.5 && (ret5d ?? 0) > 1.5) volumePriceRaw += 12;
    if (amt >= 15) volumePriceRaw += 6;

    let positionAndGapRaw = 68;
    if (pos52 !== null) {
      if (pos52 >= 25 && pos52 <= 68) positionAndGapRaw = 86;
      else if (pos52 > 68 && pos52 <= 82) positionAndGapRaw = 74;
      else if (pos52 < 25) positionAndGapRaw = 78;
      else positionAndGapRaw = 52;
    }

    const sentimentFitRaw = stageDef.recommendedModes.includes(modeId) ? 88 : 62;

    let netPayoffLiquidityRaw = 60;
    if (netPayoffRatio >= 2.0) netPayoffLiquidityRaw += 20;
    else if (netPayoffRatio >= 1.65) netPayoffLiquidityRaw += 14;
    else netPayoffLiquidityRaw += 8;
    if (amt >= 15) netPayoffLiquidityRaw += 14;
    else if (amt >= 6) netPayoffLiquidityRaw += 9;

    // 第三层：独立反向证据与尾部风险仓位系数（绝不混入 100 分总分）
    const distTo52wHighPct =
      s.high52w !== null && s.high52w > s.latestPrice
        ? round2(((s.high52w - s.latestPrice) / s.latestPrice) * 100)
        : null;
    const riskFlags = {
      crowdedHotSeatOrQuant: turn > 22 && chg > 8 && (pos52 ?? 0) > 82,
      abandonDueToCrowding: false,
      styleHeadwindDrain:
        capTag === "小盘情绪" && largeCapAvgPct - smallCapAvgPct >= 1.5,
      heavyOverheadTrappedZone:
        distTo52wHighPct !== null && distTo52wHighPct <= 8 && turn < 3,
    };

    const evalRes = evaluateShortTermScore(
      {
        themeContinuity: Math.min(100, themeContinuityRaw),
        leaderAdvantage: Math.min(100, leaderAdvantageRaw),
        volumePriceSupport: Math.min(100, volumePriceRaw),
        positionAndGap: Math.min(100, positionAndGapRaw),
        sentimentFit: Math.min(100, sentimentFitRaw),
        netPayoffLiquidity: Math.min(100, netPayoffLiquidityRaw),
      },
      vetoFlags,
      {
        weightRegime,
        riskFlags,
        circuitBreakerTriggered: false,
        threshold: 75,
      }
    );

    const evRec = evaluatedMap.get(codeUpper);
    if (evRec && evalRes.passedHardGates && evalRes.totalScore !== null) {
      evRec.engine1Score = round2(evalRes.totalScore);
    }

    // 2级空仓熔断或强制空仓阶段：绝对不输出任何开仓标的（仅留档潜在分供 OOS 复盘验证熔断价值）
    if (sampleCircuitBreaker || stageDef.isForcedEmpty) {
      continue;
    }

    if (!evalRes.passedHardGates || evalRes.totalScore === null || evalRes.totalScore < 72) {
      continue;
    }

    modePoolCounts[modeId] += 1;

    const intradayScenarios: IntradayThreeScenarios = {
      beatExpectation: `若次日 09:25 竞价高开至 ¥${plan.buyZoneHigh.toFixed(2)}–¥${plan.maxAcceptablePrice.toFixed(2)} 且量比明显放大、所属「${themeName}」前排强助攻，严守最高追价上限 ¥${plan.maxAcceptablePrice.toFixed(2)}，仅在回踩分时均价线（VWAP）承接企稳或换手放量封板时切换介入。`,
      meetExpectation: `若平开或小幅波动落入条件买入区间 ¥${plan.buyZoneLow.toFixed(2)}–¥${plan.buyZoneHigh.toFixed(2)}，等待 09:30–10:00 分时不破前收/均价线且出现放量主动拐点后分批介入（遵循情绪总仓位上限 ${effectiveMaxPosLabel} × 单票系数 ${evalRes.positionRiskFactor}）。`,
      missExpectation: `若低开核按钮、开盘 15 分钟放量跌破 ¥${plan.stopLossPrice.toFixed(2)} 或「${themeName}」同梯队前排掉队形成负反馈，直接放弃买入，严禁主观抄底。`,
      invalidationSignals: [
        `次日竞价高开超过最高接受价 ¥${plan.maxAcceptablePrice.toFixed(2)}（盈亏比破坏，自动取消）`,
        `盘中有效跌破硬止损位 ¥${plan.stopLossPrice.toFixed(2)} 或 3–5 个交易日未脱离成本区（时间止损退出）`,
      ],
    };

    shortTermCandidates.push({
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
      weightRegimeLabel,
      positionRiskFactor: evalRes.positionRiskFactor,
      positionRiskNotes: evalRes.positionRiskNotes,
      pool: evalRes.suggestedPool === "formal" ? "formal" : "conditional",
      score: Math.round(evalRes.totalScore),
      latestClose: s.latestPrice,
      changePct: s.changePct,
      turnoverAmountBillion: s.turnoverAmount !== null ? round2(s.turnoverAmount) : null,
      marketCapBillion: cap !== null ? round2(cap) : null,
      turnoverRatePct: s.turnoverRate,
      peTtm: s.peTtm,
      pb: s.pb,
      pos52wPct: pos52,
      ...plan,
      payoffRatio: netPayoffRatio,
      holdHorizon: "1–5 个交易日（3–5日不脱离成本区时间止损，严守 T+1）",
      recommendReason: `【${detectedStage} · ${themeRole}${radarSeed ? " · 池外雷达新发现" : ""}】收盘 ¥${s.latestPrice.toFixed(2)}（${chg >= 0 ? "+" : ""}${chg.toFixed(2)}%），成交额 ${amt.toFixed(1)} 亿、换手 ${turn.toFixed(2)}%${pos52 !== null ? `、52周 ${pos52.toFixed(0)}% 分位` : ""}${ret5d !== null ? `、近5日 ${ret5d >= 0 ? "+" : ""}${ret5d.toFixed(1)}%` : ""}；通过全部 6 项一票否决门，动态加权核心分 ${evalRes.totalScore.toFixed(1)}，扣费净盈亏比 ${netPayoffRatio}:1，独立风险仓位系数 ×${evalRes.positionRiskFactor}。`,
      hypeLogic: prof.hypeLogic,
      riskWarning: `${prof.structuralRisks}${evalRes.positionRiskNotes.length > 0 ? `；【仓位降权提示】${evalRes.positionRiskNotes.join("；")}` : ""}；高开超 ¥${plan.maxAcceptablePrice.toFixed(2)} 自动放弃，跌破 ¥${plan.stopLossPrice.toFixed(2)} 硬止损。`,
      triggerCondition: `09:15–10:00 按三情景执行：不超 ¥${plan.maxAcceptablePrice.toFixed(2)}、回踩 VWAP 承接且「${themeName}」无负反馈；不及预期直接放弃。`,
      evidenceTags: ["K", "C", "I"],
      intradayScenarios,
      sourceType: radarSeed ? "radar_external" : "core_pool",
      radarTag: radarSeed?.radarLabel,
      radarEventUrl: radarSeed?.eventUrl,
    });
  }

  shortTermCandidates.sort(
    (a, b) =>
      b.score * (b.positionRiskFactor ?? 1) - a.score * (a.positionRiskFactor ?? 1) ||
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
      hasFullBreadth && fullMarket?.breadth
        ? {
            totalActiveNonSt: fullMarket.breadth.totalActiveNonSt,
            upRatioPct: fullMarket.breadth.upRatioPct,
            medianReturnPct: fullMarket.breadth.medianReturnPct,
            limitUpCount: fullMarket.breadth.limitUpCount,
            limitDownCount: fullMarket.breadth.limitDownCount,
            blownBoardRatePct: fullMarket.breadth.blownBoardRatePct,
            totalTurnoverBillion: fullMarket.breadth.totalTurnoverBillion,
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
    dataGaps: hasFullBreadth && fullMarket?.breadth
      ? [
          `[K] 已接入沪深全市场 ${fullMarket.breadth.totalActiveNonSt} 只活跃非ST真实宽度（上涨占比 ${fullMarket.breadth.upRatioPct}%、中位数 ${fullMarket.breadth.medianReturnPct >= 0 ? "+" : ""}${fullMarket.breadth.medianReturnPct}%、自然涨停 ${fullMarket.breadth.limitUpCount} / 非ST跌停 ${fullMarket.breadth.limitDownCount}、炸板率 ${fullMarket.breadth.blownBoardRatePct ?? "--"}%）直接接管体系一三级熔断（Level ${circuitBreakerLevel}）。`,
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

    // 第一层：硬价值陷阱否决门 + PE/PCF 净现比含金量 + 左右侧拐点识别
    const trapGate = evaluateValueTrapAndCashQuality({
      peTtm: pe,
      pcfTtm: pcf,
      psTtm: ps,
      pos52wPct: pos52,
      ret5dPct: ret5d,
      changePct: s.changePct,
      marketCapBillion: cap,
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
        score >= 76 && trapGate.positionRiskFactor >= 0.75 && trapGate.inflectionTag !== "左侧寻底谨慎"
          ? "formal"
          : "conditional",
      score,
      positionRiskFactor: trapGate.positionRiskFactor,
      positionRiskNotes: trapGate.riskNotes,
      cashflowToProfitRatio: trapGate.cashflowToProfitRatio,
      inflectionTag: trapGate.inflectionTag,
      probabilityWeightedEvPct: probEv,
      convexityRatio: convexity,
      halfKellyCapPct: halfKelly,
      latestClose: s.latestPrice,
      changePct: s.changePct,
      turnoverAmountBillion: s.turnoverAmount !== null ? round2(s.turnoverAmount) : null,
      marketCapBillion: cap !== null ? round2(cap) : null,
      turnoverRatePct: s.turnoverRate,
      peTtm: pe,
      pb,
      pos52wPct: pos52,
      ...plan,
      holdHorizon: "3–12 个月（按季报净现比与订单节点复核，防死钱）",
      recommendReason: `【${trapGate.inflectionTag}${radarSeed ? " · 池外雷达新发现" : ""}】收盘 ¥${s.latestPrice.toFixed(2)}、总市值 ${cap !== null ? `${cap.toFixed(0)}亿` : "--"}${pos52 !== null ? `、52周 ${pos52.toFixed(0)}% 分位` : ""}、PE ${pe !== null ? pe.toFixed(1) : "--"}、${cashLabel}；通过 5 项价值陷阱硬门，三情景保守先验 EV +${probEv}%、不对称凸性比 ${convexity}:1、半凯利建议单票上限 ${halfKelly ?? "--"}%（独立仓位系数 ×${trapGate.positionRiskFactor}）。`,
      hypeLogic: prof.hypeLogic,
      riskWarning: `${prof.structuralRisks}${trapGate.riskNotes.length > 0 ? `；【仓位风控】${trapGate.riskNotes.join("；")}` : ""}；若季报经营现金流恶化或有效跌破 Bear 安全底 ¥${plan.stopLossPrice.toFixed(2)} 须执行止损退出。`,
      triggerCondition: `在 ¥${plan.buyZoneLow.toFixed(2)}–¥${plan.buyZoneHigh.toFixed(2)} 分批布局，优先确认「${trapGate.inflectionTag}」放量承接与同花顺 ROE/现金流交叉核验。`,
      evidenceTags: trapGate.cashflowToProfitRatio !== null ? ["K", "C", "I"] : ["K", "C", "I", "G"],
      sourceType: radarSeed ? "radar_external" : "core_pool",
      radarTag: radarSeed?.radarLabel,
      radarEventUrl: radarSeed?.eventUrl,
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

    const posRiskNotes: string[] = [];
    if (awarenessEval.driftDirection === "overheated") {
      posRiskNotes.push(awarenessEval.explanation);
    }
    if (pcf !== null && pcf < 0) {
      posRiskNotes.push(`市现率 PCF=${pcf.toFixed(1)} 为负，需警惕高研发/重资本开支现金流承压`);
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
        effAwareness === "M5"
          ? "conditional"
          : tier === "A" || inSweetSpot
          ? "formal"
          : "conditional",
      // 严禁混算：score 仅作展示占位，真正排序严格按三套独立榜分别输出
      score: aiTopScore,
      independentScores: { certainty, highOdds, trading },
      positionRiskFactor: awarenessEval.crowdingRiskFactor,
      positionRiskNotes: posRiskNotes,
      staticAwareness: awarenessStage,
      impliedAwareness: effAwareness,
      awarenessDrift: awarenessEval.driftDirection,
      awarenessExplanation: awarenessEval.explanation,
      cashflowToProfitRatio: cashRatio,
      latestClose: s.latestPrice,
      changePct: s.changePct,
      turnoverAmountBillion: s.turnoverAmount !== null ? round2(s.turnoverAmount) : null,
      marketCapBillion: cap !== null ? round2(cap) : null,
      turnoverRatePct: s.turnoverRate,
      peTtm: s.peTtm,
      pb: s.pb,
      pos52wPct: pos52,
      ...plan,
      holdHorizon: "3–12 个月（按隐含认知漂移与订单里程碑动态再平衡）",
      recommendReason: `${radarSeed ? "【池外雷达新发现】" : ""}卡位瓶颈「${bottleneck}」（${tier}级映射，${evidenceStage}×动态${effAwareness}）；${awarenessEval.explanation}${cashRatio !== null ? `，净现比 ${cashRatio.toFixed(2)}` : ""}。独立三榜分：确定性 ${certainty} ｜ 高赔率 ${highOdds} ｜ 交易 ${trading}（拥挤仓位系数 ×${awarenessEval.crowdingRiskFactor}）。`,
      hypeLogic: prof.hypeLogic,
      riskWarning: `${prof.structuralRisks}${posRiskNotes.length > 0 ? `；【动态纠偏提示】${posRiskNotes.join("；")}` : ""}；若技术替代、客户自研或隐含认知进入 M5 极度拥挤须主动降仓。`,
      triggerCondition: `按独立分榜定位操作：确定性/高赔率标的回踩 ¥${plan.buyZoneLow.toFixed(2)}–¥${plan.buyZoneHigh.toFixed(2)} 承接介入，严禁在 M5 拥挤高位追涨超 ¥${plan.maxAcceptablePrice.toFixed(2)}。`,
      evidenceTags: ["K", "C", "I"],
      sourceType: radarSeed ? "radar_external" : "core_pool",
      radarTag: radarSeed?.radarLabel,
      radarEventUrl: radarSeed?.eventUrl,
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
  // 体系四 V1.1：创业板 20CM 短线正期望（实证 EV 门控 × 体制开关 × Wilson 置信区间 × 半凯利）
  // ==========================================================================
  const rawCybSent = chiNextReport.raw?.chinext_sentiment;
  const cybRegimeOk =
    typeof rawCybSent?.regime_ok === "boolean"
      ? rawCybSent.regime_ok
      : growth20cmAvgPct >= -0.8 && bigLossRatePct < 12;
  const cybRegimeLabel =
    rawCybSent?.regime_label ??
    (cybRegimeOk
      ? "创业板风险可控（允许实证正EV模式开仓）"
      : "创业板弱势/冰点体制（暂停自动开仓，仅极少数观察）");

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

  const chiNextCandidates: LiveRecommendationItem[] = [];
  for (const s of activeStocks) {
    if (s.board !== "CYB") continue;
    const codeUpper = s.code.toUpperCase();
    const prof = profileByCode.get(codeUpper);
    if (!prof) continue;
    const radarSeed = radarSeedByCode.get(codeUpper);

    const scanHit = chiNextScanMap.get(codeUpper);
    const chg = s.changePct ?? 0;
    const amp = s.amplitude ?? 0;
    const amt = s.turnoverAmount ?? 0;
    const turn = s.turnoverRate ?? 0;
    const cap = s.marketCap;
    const pos52 = calcPos52w(s);
    const ret5d = calc5dReturnPct(s);

    // 排除流动性过差（成交额 < 3 亿）与一字涨停
    if (amt < 3 || (chg >= 19.5 && amp <= 0.5)) continue;

    const matchedPid =
      scanHit?.pattern_id ??
      (chg >= 19.2
        ? "P1"
        : chg >= 10 && amp >= 12
        ? "P2"
        : chg >= 2.0 && (ret5d ?? 0) >= 3
        ? "P6"
        : "P3");

    const oosRow = chiNextReport.oosByPattern.get(matchedPid);
    const gateStatus: ChiNextEmpiricalGateStatus =
      scanHit?.empirical_gate_status ??
      oosRow?.empirical_gate_status ??
      (disabledPatterns.includes(matchedPid)
        ? "DISABLED_NEGATIVE_EV"
        : enabledPatterns.includes(matchedPid)
        ? "ENABLED_POSITIVE_EV"
        : "WATCH_LOW_SAMPLE");

    // 核心突破：实证负期望模式直接拦截，严禁再像 V1.0 那样盲目 +16 分推入正式池！
    if (gateStatus === "DISABLED_NEGATIVE_EV") {
      continue;
    }

    let score = 54;
    if (scanHit && gateStatus === "ENABLED_POSITIVE_EV") score += 16;
    else if (scanHit) score += 8;

    if (chg >= 3 && chg <= 18) score += 13;
    else if (chg >= 1.0 && chg < 3) score += 9;
    else if (chg > -3 && chg < 1.0 && (ret5d ?? 0) > 2) score += 6;

    if (amt >= 3 && amt <= 30) score += 10;
    else if (amt > 30) score += 6;
    if (turn >= 3 && turn <= 22) score += 8;
    if (cap !== null && cap >= 30 && cap <= 250) score += 8;
    if (pos52 !== null && pos52 >= 25 && pos52 <= 78) score += 7;
    if (!cybRegimeOk) score -= 8;

    score = Math.min(94, Math.max(45, Math.round(score)));
    const minReqScore = cybRegimeOk ? 74 : 80;
    if (score < minReqScore && !(scanHit && gateStatus === "ENABLED_POSITIVE_EV")) continue;

    const patternLabel = scanHit
      ? `${scanHit.pattern_name}（日K实盘命中 · ${gateStatus === "ENABLED_POSITIVE_EV" ? "实证正EV" : "小样本观察"}）`
      : `${matchedPid} 盘面观察（未触发完整日K硬形态，仅条件观察）`;

    // V1.1 针对 20CM 波动特征设 -10% 灾难左尾硬止损（避开±6%日内噪音同时截断-25%黑天鹅）
    const plan = buildPlanPrices({
      close: s.latestPrice,
      buyLowFactor: 0.975,
      buyHighFactor: 1.015,
      maxAcceptFactor: 1.06,
      tpFactor: 1.18,
      slFactor: 0.90,
      high52w: s.high52w,
      low52w: s.low52w,
    });

    const hkCap = oosRow?.half_kelly_cap_pct ?? 0;
    const posRiskNotes: string[] = [];
    let posRiskFactor = 1.0;
    if (!cybRegimeOk) {
      posRiskFactor = round2(posRiskFactor * 0.5);
      posRiskNotes.push("创业板当前处于弱势/冰点体制，强制降仓 ×0.5 且仅作盘中强弱观察");
    }
    if (gateStatus === "WATCH_LOW_SAMPLE") {
      posRiskFactor = round2(posRiskFactor * 0.5);
      posRiskNotes.push(`模式 ${matchedPid} 样本内有效样本不足（<5笔），Wilson 置信区间极宽（×0.5）`);
    }
    if (!scanHit) {
      posRiskFactor = round2(posRiskFactor * 0.75);
      posRiskNotes.push("非严格日K硬形态命中，仅作次日 09:25–10:00 条件跟踪");
    }

    const oosEvText =
      oosRow && oosRow.net_ev_pct !== null
        ? `OOS净EV ${oosRow.net_ev_pct > 0 ? "+" : ""}${oosRow.net_ev_pct}%（n=${oosRow.valid_sample_count}，Wilson 95%CI ${oosRow.wilson_ci_low_pct ?? "--"}%–${oosRow.wilson_ci_high_pct ?? "--"}%）`
        : "OOS 样本积累中 [G]";

    const evRec4 = evaluatedMap.get(codeUpper);
    if (evRec4) evRec4.engine4Score = score;

    chiNextCandidates.push({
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
        cybRegimeOk && scanHit && gateStatus === "ENABLED_POSITIVE_EV" && score >= 78
          ? "formal"
          : "conditional",
      score,
      positionRiskFactor: posRiskFactor,
      positionRiskNotes: posRiskNotes,
      empiricalGateStatus: gateStatus,
      empiricalOosEvPct: oosRow?.net_ev_pct ?? null,
      empiricalWilsonCi: [oosRow?.wilson_ci_low_pct ?? null, oosRow?.wilson_ci_high_pct ?? null],
      halfKellyCapPct: hkCap > 0 ? hkCap : 10,
      latestClose: s.latestPrice,
      changePct: s.changePct,
      turnoverAmountBillion: s.turnoverAmount !== null ? round2(s.turnoverAmount) : null,
      marketCapBillion: cap !== null ? round2(cap) : null,
      turnoverRatePct: s.turnoverRate,
      peTtm: s.peTtm,
      pb: s.pb,
      pos52wPct: pos52,
      ...plan,
      holdHorizon: "1–2 个交易日（T+1 -10% 灾难左尾硬止损）",
      recommendReason: `【${matchedPid} · ${oosEvText}${radarSeed ? " · 池外雷达新发现" : ""}】现价 ¥${s.latestPrice.toFixed(2)}（${chg >= 0 ? "+" : ""}${chg.toFixed(2)}%），振幅 ${amp.toFixed(2)}%、成交额 ${amt.toFixed(1)} 亿、换手 ${turn.toFixed(2)}%${cap !== null ? `、总市值 ${cap.toFixed(0)} 亿` : ""}；采用 20CM 宽止损(-10%)截断黑天鹅、半凯利建议上限 ${hkCap > 0 ? `${hkCap}%` : "≤10%"}（仓位系数 ×${posRiskFactor}）。`,
      hypeLogic: prof.hypeLogic,
      riskWarning: `${prof.structuralRisks}${posRiskNotes.length > 0 ? `；【实证风控】${posRiskNotes.join("；")}` : ""}；高开超 +6%（¥${plan.maxAcceptablePrice.toFixed(2)}）自动放弃，T+1 触发 -10%（¥${plan.stopLossPrice.toFixed(2)}）无条件左尾截断。`,
      triggerCondition: `09:25 竞价不超 ¥${plan.maxAcceptablePrice.toFixed(2)} + 09:35 站稳 VWAP 且创业板体制转强；若遇大面/核按钮立即撤销。`,
      evidenceTags: scanHit ? ["K", "C", "I"] : ["K", "C", "G"],
      sourceType: radarSeed ? "radar_external" : "core_pool",
      radarTag: radarSeed?.radarLabel,
      radarEventUrl: radarSeed?.eventUrl,
    });
  }
  chiNextCandidates.sort(
    (a, b) =>
      b.score * (b.positionRiskFactor ?? 1) - a.score * (a.positionRiskFactor ?? 1) ||
      (b.empiricalOosEvPct ?? -99) - (a.empiricalOosEvPct ?? -99)
  );

  const chiNextMarketContext: ChiNextMarketContext = {
    version: "V1.1",
    latestTradeDate: chiNextReport.raw?.latest_trade_date ?? null,
    universeScope: chiNextReport.raw?.universe_scope ?? "等待运行去偏差 Python 引擎",
    regimeOk: cybRegimeOk,
    regimeLabel: cybRegimeLabel,
    aboveMa10RatioPct: rawCybSent?.above_ma10_ratio_pct ?? null,
    enabledPatterns,
    disabledPatterns,
    watchPatterns,
    samplingBiasNote:
      "已改用深交所非ST创业板代码等距抽样消除期末成交额前视选择偏差；样本内(Train+Val)负EV模式自动禁用。",
  };

  // V1.1 四大体系宁缺毋滥裁切（退潮/2级熔断严格 0 只，1级警戒收紧门槛）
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
  const topValue = valueCandidates.slice(0, 5);
  const topAi = topAiOrdered;
  const topChiNext = chiNextCandidates.slice(0, cybRegimeOk ? 5 : 2);

  // 回标每个入选标的到 evaluatedMap.recommendedSystems（供 Milestone 3 冻结落库）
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

  // 识别跨模型共振（同时入选 ≥2 个体系 TOP6 推荐的标的）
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

  return {
    generatedAt: new Date().toISOString(),
    dataSource: snapshot.meta,
    universeTotal: activeStocks.length,
    groups: {
      "short-term": {
        systemId: "short-term",
        title: "最强交易机会 V1.1",
        horizon: "1–5 个交易日",
        focusSummary:
          sampleCircuitBreaker || stageDef.isForcedEmpty
            ? `已由${hasFullBreadth ? "全市场 5,028 股真实宽度" : "样本宽度"}判定「${detectedStage}」（Level ${circuitBreakerLevel} 熔断空仓，建议仓位 0%），严格输出 0 只开仓标的`
            : `当前由${hasFullBreadth ? "全市场 5,028 股真实宽度" : "样本宽度"}判定「${detectedStage}」（建议总仓位上限 ${effectiveMaxPosLabel}），同台评估核心池+池外雷达精选 TOP${topShortTerm.length}`,
        scannedCount: activeStocks.length,
        items: topShortTerm,
        methodologyNote:
          "V1.1 量化熔断与动态评分版：由全市场 5,028 股真实宽度接管三级熔断，融合 72 股池外动态雷达与巨潮排雷，每票附次日 09:15–10:00 三情景预案；不足不凑数、允许空仓。",
      },
      "value-reval": {
        systemId: "value-reval",
        title: "未定价价值重估 V1.1",
        horizon: "3–12 个月 / 2–5 年",
        focusSummary: `同台评估核心池 + 池外雷达（通过 5 项价值陷阱硬门，自动否决 ${valueVetoSamples.length} 只），结合 PE/PCF 净现比、右侧拐点与三情景凸性赔率精选 TOP${topValue.length}`,
        scannedCount: valueScannedCount,
        items: topValue,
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
        methodologyNote:
          "V1.1 动态隐含认知版：实时用 52 周分位/PE/换手纠偏静态 M1–M4 认知滞后，严禁三榜混分排序，对 M5 拥挤自动触发 ×0.5 降权。",
      },
      "chinext-20cm": {
        systemId: "chinext-20cm",
        title: "创业板20CM正期望 V1.1",
        horizon: "1–5 个交易日",
        focusSummary: `${cybRegimeLabel} · 实证启用 [${enabledPatterns.join(",") || "无"}] / 自动禁用负EV [${disabledPatterns.join(",") || "无"}]`,
        scannedCount: activeStocks.filter((s) => s.board === "CYB").length,
        items: topChiNext,
        methodologyNote:
          "V1.1 实证门控版：基于去偏差深交所等距抽样 240 日回测，仅开放样本内正 EV 模式，叠加创业板体制过滤、T+1 -10% 左尾止损与 Wilson 置信区间。",
      },
    },
    shortTermMarketContext,
    valueMarketContext,
    aiIndustryRankings,
    chiNextMarketContext,
    dualPoolSummary,
    evaluatedSignals,
    crossSystemResonances,
    disclaimer:
      "以上所有收盘价、涨跌幅、市值、估值与 52 周分位均来自实时行情接口 [K]，买入/止盈/止损为条件研究模型测算 [C]，仅供投研模拟参考，不构成任何实盘投资建议或收益承诺。",
  };
}
