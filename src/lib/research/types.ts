/**
 * 晴盘 · A股多体系投研与交易验证平台 V1.0 核心类型定义
 * 严格遵循《统一研究与交易验证规范》13 条底线：
 * - [K] 已核实事实 / [I] 有证据推断 / [C] 可复算结果 / [G] 假设或证据不足
 * - 三池分层：正式研究池 / 条件观察池 / 潜伏研究池（+ 淘汰）
 * - 不可事后修改预测档案（Append-Only Snapshot + 独立 Verification 追加记录）
 * - 统计口径严格分离：信号成功率 ≠ 模拟成交率 ≠ 交易胜率与净 EV
 */

export type SystemId = "short-term" | "value-reval" | "ai-industry" | "chinext-20cm";

/** 统一规范第 3 条：证据可信度分级 */
export type EvidenceTag = "K" | "I" | "C" | "G";

/** 统一规范第 5 条：三池分类 */
export type ResearchPool = "formal" | "conditional" | "lurking" | "eliminated";

export interface EvidenceItem {
  id: string;
  tag: EvidenceTag;
  title: string;
  detail: string;
  sourceName: string;
  sourceUrl?: string;
  observedDate: string; // YYYY-MM-DD
  isCounterEvidence?: boolean;
}

export interface DataProvenance {
  sourceLabel: string;
  dataDate: string; // YYYY-MM-DD 或 ISO
  scope: string;
  isLiveVerified: boolean;
  dataGaps: string[];
}

/** 统一规范第 6 条 + 体系一/四完整条件交易计划（严守 T+1 与未复权价约束） */
export interface ConditionalTradePlan {
  latestClose: number | null;
  dataDate: string;
  buyZoneLow: number | null;
  buyZoneHigh: number | null;
  maxAcceptablePrice: number | null;
  intradayTrigger: string;
  takeProfit1: number | null;
  takeProfit2: number | null;
  stopLossTrigger: number | null;
  expectedHoldDays: string; // 例如 "1-5个交易日" 或 "3-12个月"
  planValidUntil: string; // YYYY-MM-DD
  cancelConditions: string[];
  maxRisk: string;
}

export interface ScoreBreakdownItem {
  key: string;
  label: string;
  score: number | null;
  maxScore: number;
  weightPct?: number;
}

export interface ScoreEvaluationResult {
  totalScore: number | null;
  maxScore: number;
  factorCoverage: number; // 0 ~ 1
  passedThreshold: boolean;
  passedHardGates: boolean;
  eliminationReasons: string[];
  suggestedPool: ResearchPool;
  breakdown: ScoreBreakdownItem[];
  /** 统一规范第 7 条：显式声明未校准提示 */
  calibrationNotice: string;
}

/** 不可事后修改的预测快照（冻结后严禁修改原始字段） */
export interface PredictionSnapshot {
  readonly id: string;
  readonly frozenAt: string; // ISO 时间戳
  readonly snapshotHash: string; // 防篡改指纹
  readonly immutable: true;
  readonly systemId: SystemId;
  readonly pool: ResearchPool;
  readonly stockCode: string;
  readonly stockName: string;
  readonly modelOrPattern: string;
  readonly initialScore: number | null;
  readonly secondaryScores?: Record<string, number | null>; // 如体系三的三套独立分
  readonly coreThesis: string;
  readonly catalysts: string[];
  readonly counterEvidence: string[];
  readonly invalidationConditions: string[];
  readonly evidences: EvidenceItem[];
  readonly tradePlan: ConditionalTradePlan;
  readonly provenance: DataProvenance;
}

export type VerificationOutcome =
  | "pending"
  | "triggered_win"
  | "triggered_loss"
  | "not_fillable"
  | "cancelled"
  | "invalidated";

/** 每日追加的验证记录（绝不覆盖原始预测快照） */
export interface VerificationEntry {
  id: string;
  snapshotId: string;
  verifiedDate: string; // YYYY-MM-DD
  createdAt: string;
  /** 实际成交可行性（考虑涨跌停一字板与价格上限） */
  entryFeasible: boolean;
  /** 形态信号本身是否走成（与实际成交收益严格区分） */
  signalSucceeded: boolean | null;
  actualEntryPrice: number | null;
  actualExitPrice: number | null;
  t1Close: number | null;
  t5Close: number | null;
  /** 最大有利/不利变化（%） */
  mfePct: number | null;
  maePct: number | null;
  /** 扣除手续费与滑点后的净收益率（%），严禁用次日最高价冒充 */
  netReturnPct: number | null;
  costsIncluded: boolean;
  outcome: VerificationOutcome;
  errorAttribution: string;
  note: string;
}

/** 统一规范第 9、10 条：严格分口径的统计绩效 */
export interface SeparatedPerformanceMetrics {
  windowLabel: string;
  totalSnapshots: number;
  verifiedCount: number;
  /** 信号成功率（形态走成比例，不等同于交易胜率） */
  signalSuccessRate: number | null;
  /** 实际模拟成交率 */
  simulatedFillRate: number | null;
  /** 可成交样本的交易胜率 */
  tradeWinRate: number | null;
  avgWinPct: number | null;
  avgLossPct: number | null;
  netPayoffRatio: number | null;
  /** 扣除成本后的净期望收益 EV（%） */
  netEvPct: number | null;
  maxDrawdownPct: number | null;
  tailLossPct: number | null;
  note: string;
}

// ============================================================================
// 体系一：A股最强交易机会选股体系 V1.0
// ============================================================================

export type SentimentStage =
  | "冰点"
  | "修复"
  | "发酵"
  | "主升"
  | "高潮"
  | "分歧"
  | "退潮"
  | "新旧周期切换";

export type ShortTermModeId = "A" | "B" | "C" | "D" | "E" | "F" | "G" | "H" | "I" | "J";

export type ThemeRole =
  | "空间龙头"
  | "情绪龙头"
  | "题材龙头"
  | "低位先锋"
  | "换手核心"
  | "容量中军"
  | "趋势核心"
  | "补涨龙头"
  | "潜在卡位龙头";

export interface MarketSentimentMetrics {
  dataDate: string;
  limitUpCount: number | null;
  blownBoardCount: number | null;
  limitDownCount: number | null;
  brokenStreakCount: number | null;
  highestBoard: number | null;
  promotionRatePct: number | null;
  prevLimitUpOpenPremiumPct: number | null;
  prevLimitUpClosePremiumPct: number | null;
  marketTurnoverBillion: number | null;
  turnoverDeltaBillion: number | null;
  stage: SentimentStage | null;
  mainVs20cmNote: string;
  provenance: DataProvenance;
}

export interface ShortTermScoreInput {
  themeContinuity: number | null; // 0-20
  leaderAdvantage: number | null; // 0-20
  volumePriceSupport: number | null; // 0-15
  positionAndGap: number | null; // 0-15
  sentimentFit: number | null; // 0-10
  netPayoffLiquidity: number | null; // 0-15
  counterEvidenceRisk: number | null; // 0-5
}

export interface ShortTermEliminationFlags {
  missingRealDataOrAnnouncement: boolean;
  themeEbbingNoIndependence: boolean;
  highCrowdedMalignantDivergence: boolean;
  unreasonablePayoffRatio: boolean;
  majorRiskOrDelistingOrIlliquid: boolean;
  unfillableOneWordLimitUp: boolean;
  thesisFalsifiedByNewEvidence: boolean;
}

// ============================================================================
// 体系二：A股未定价价值重估选股体系 V1.0
// ============================================================================

export type ValueModelId = "A" | "B" | "C" | "D" | "E" | "F" | "G" | "H";

export type EvidenceStage = "E0" | "E1" | "E2" | "E3" | "E4" | "E5";

export interface ProfitElasticityInput {
  tamBillion: number | null; // 潜在市场规模（亿元）
  achievableSharePct: number | null; // 可实现市占率（%）
  netMarginPct: number | null; // 新业务净利率（%）
  originalProfitBillion: number | null; // 原有主业净利润（亿元）
  dilutionPct: number | null; // 股本摊薄比例（%）
  incrementalCapexBillion: number | null; // 增量资本开支（亿元）
}

export interface ProfitElasticityResult {
  projectedRevenueBillion: number | null;
  incrementalNetProfitBillion: number | null;
  profitElasticityRatioPct: number | null; // 增量利润 / 原有利润（%）
  dilutedProfitImpactPct: number | null;
  capexToProfitRatio: number | null;
}

export interface ScenarioValuationInput {
  currentMarketCapBillion: number | null;
  bearProfitBillion: number | null;
  bearMultiple: number | null;
  baseProfitBillion: number | null;
  baseMultiple: number | null;
  bullProfitBillion: number | null;
  bullMultiple: number | null;
  dilutionPct: number | null;
}

export interface ScenarioValuationResult {
  bearTargetCapBillion: number | null;
  baseTargetCapBillion: number | null;
  bullTargetCapBillion: number | null;
  bearReturnPct: number | null;
  baseReturnPct: number | null;
  bullReturnPct: number | null;
  /** 反推 3x / 5x / 10x 所需利润（按 Base 估值倍数） */
  requiredProfitFor3x: number | null;
  requiredProfitFor5x: number | null;
  requiredProfitFor10x: number | null;
}

export interface ValueScoreInput {
  unpricedDegree: number | null; // 0-25
  profitElasticity: number | null; // 0-20
  evidenceStrength: number | null; // 0-20
  catalystTiming: number | null; // 0-15
  industryMoat: number | null; // 0-10
  valuationMargin: number | null; // 0-5
  downsideRisk: number | null; // 0-5
}

export interface ValueEliminationFlags {
  noEvidenceOfBenefit: boolean;
  insufficientProfitElasticity: boolean;
  bullScenarioPricedIn: boolean;
  heavyFinancingDependence: boolean;
  arCashflowDivergence: boolean;
  rumorOnlyAssetInjection: boolean;
  noMoatOrProfitability: boolean;
  majorFinancialOrDilutionRisk: boolean;
  commercializationFalsified: boolean;
}

// ============================================================================
// 体系三：AI+新产业认知预期差选股体系 V1.0
// ============================================================================

export type AiModelId = "A" | "B" | "C" | "D" | "E" | "F" | "G" | "H" | "I";

export type AwarenessStage = "M0" | "M1" | "M2" | "M3" | "M4" | "M5" | "M6";

export type MappingTier = "A" | "B" | "C" | "D" | "E" | "F";

/** 体系三：三套严格独立 100 分榜（禁止混算为单一总分） */
export interface AiCertaintyScoreInput {
  techMaturity: number | null; // 15
  customerValidation: number | null; // 20
  ordersCommercialization: number | null; // 20
  competitiveMoat: number | null; // 15
  profitability: number | null; // 15
  valuationReasonableness: number | null; // 15
}

export interface AiHighOddsScoreInput {
  industryDisruption: number | null; // 15
  marketSpace: number | null; // 15
  unitValueLift: number | null; // 10
  chainScarcity: number | null; // 15
  profitElasticity: number | null; // 15
  awarenessGap: number | null; // 15
  residualValue: number | null; // 10
  nearTermCatalyst: number | null; // 5
}

export interface AiTradingScoreInput {
  themeNovelty: number | null; // 15
  narrativeSpread: number | null; // 15
  realMapping: number | null; // 15
  floatMarketCap: number | null; // 10
  pricePosition: number | null; // 10
  stockCharacter: number | null; // 10
  capitalBehavior: number | null; // 15
  themeLinkage: number | null; // 10
}

// ============================================================================
// 体系四：创业板 20CM 短线正期望选股体系 V1.0
// ============================================================================

export type ChiNextPatternId = "P1" | "P2" | "P3" | "P4" | "P5" | "P6";

export interface ChiNextVolumePriceInput {
  /** 启动前一日未复权收盘价 */
  preStartCloseRaw: number | null;
  /** 启动日（D0）未复权收盘价 */
  startCloseRaw: number | null;
  /** 当日/整理日未复权最高价 */
  highRaw: number | null;
  /** 当日/整理日未复权最低价 */
  lowRaw: number | null;
  /** 当日/整理日未复权收盘价 */
  closeRaw: number | null;
  /** 启动日成交量 */
  startVolume: number | null;
  /** 近 5 日均量 */
  avgVolume5d: number | null;
  /** 整理日成交量 */
  consolidationVolume: number | null;
  /** 换手率（%） */
  turnoverRatePct: number | null;
  /** 流通市值（亿元） */
  floatMarketCapBillion: number | null;
  /** 总市值（亿元） */
  totalMarketCapBillion: number | null;
  /** 日成交额（亿元） */
  dailyTurnoverBillion: number | null;
}

export interface ChiNextVolumePriceFactors {
  /** CLV = (收盘 - 最低) / (最高 - 最低)，区间为 0 时保持 null */
  clv: number | null;
  /** 日内高点至收盘回撤（%） */
  pullbackFromHighPct: number | null;
  /** 启动日涨幅（%） */
  startGainPct: number | null;
  /** 启动涨幅保留率（%），分母无效时保持 null */
  gainRetentionPct: number | null;
  /** 启动放量倍数（相对 5 日均量） */
  startVolumeMultiple: number | null;
  /** 整理日量比（整理日量 / 启动日量） */
  consolidationVolRatio: number | null;
  /** 初始偏好区间命中情况（仅供参考，不机械淘汰） */
  preferenceChecks: Array<{
    label: string;
    valueLabel: string;
    targetLabel: string;
    inRange: boolean | null;
  }>;
}

/** 体系四七大评分维度（每项按 0-100 原始分输入，按模式权重表加权） */
export interface ChiNextDimensionScores {
  marketSentiment: number | null;
  themeStatus: number | null;
  launchQuality: number | null;
  divergenceSupport: number | null;
  activeAttack: number | null;
  expectationGap: number | null;
  positionRisk: number | null;
}

export interface ChiNextHardGates {
  normalTradingStatus: boolean; // 非 ST、非特殊状态、非上市初期无涨跌幅
  realPriceEvidence: boolean; // 有真实未复权行情
  realThemeCatalyst: boolean; // 有真实题材/产业/事件催化
  noMajorRisk: boolean; // 无重大利空/监管/退市风险
  executableLiquidity: boolean; // 排除无法成交的一字加速
}

export interface IntradayChecklistState {
  checkpoint: "09:25" | "09:30" | "09:35" | "10:00";
  auctionMatchesPlan: boolean;
  openingLiquidityOk: boolean;
  activeAttackSeen: boolean;
  aboveVwap: boolean;
  brokeKeyPrice: boolean;
  themeLeadersStrong: boolean;
  supportAfterDivergence: boolean;
  vetoHighOpenExceeded: boolean;
  vetoBrokeStructure: boolean;
  vetoThemeCollapse: boolean;
  vetoDistributionVolume: boolean;
}
