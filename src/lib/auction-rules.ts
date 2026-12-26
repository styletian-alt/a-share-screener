/**
 * 晴盘 · 9:25 瞬时竞价决断引擎核心纯函数规则库（零 Node 专属依赖，前后端 100% 复用）
 *
 * 设计红线：
 * 1. 所有判定阈值（高开放弃 6.0%、低开破位 -3.0%、买点上限乘数 1.015 等）统一抽离为顶部常量；
 * 2. 严格 Fail-Closed：缺失价格、停牌、一字涨停顶死或异常数据时绝不放行买入；
 * 3. 所有价格与涨跌幅严禁产生 NaN / Infinity，统一保留两位小数输出。
 */

// ============================================================================
// 一、顶部可配置硬规则常量（前后端共用）
// ============================================================================

export const AUCTION_DECISION_RULES = {
  /** 默认观察池最大标的数（确保 9:25 瞬时单批并发在 3~5 秒内完成） */
  MAX_WATCHLIST_SIZE: 10,
  /** 后端行情抓取硬超时上限（毫秒），超时即 Fail-Closed 返回 DATA_TIMEOUT */
  FETCH_TIMEOUT_MS: 4500,
  /** 高开放弃红线（%）：高开 > 6.0% 盈亏比恶化，强制 ABORT */
  ABORT_HIGH_OPEN_PCT: 6.0,
  /** 低开破位放弃红线（%）：低开 < -3.0% 破位走弱，强制 ABORT */
  ABORT_LOW_OPEN_PCT: -3.0,
  /** 可买信号最高买入上限乘数：仅 BUY_READY 显示 开盘价 * 1.015 */
  MAX_BUY_PRICE_MULTIPLIER: 1.015,
  /** 常规超预期高开可买区间下限（%）：+1.0% <= 竞价涨幅 <= +6.0% 且未顶死涨停 */
  BUY_READY_MIN_OPEN_PCT: 1.0,
  /** 弱转强判定：前一日收跌/平盘（t0ChangePct <= 0%）且今日竞价转正 >= +0.5% */
  WEAK_TO_STRONG_T0_MAX_PCT: 0.0,
  WEAK_TO_STRONG_MIN_OPEN_PCT: 0.5,
  /** A 股最小变动价位 0.01 元，涨跌停比对容差 */
  LIMIT_PRICE_EPSILON: 0.005,
} as const;

// ============================================================================
// 二、类型定义
// ============================================================================

export type AuctionSignal = "BUY_READY" | "WAIT_PULLBACK" | "ABORT";

export type AuctionFetchMode = "live" | "replay";

export type AuctionPoolSource = "snapshot" | "manual";

export type AuctionTabId = "research" | "radar" | "new-high";

export const AUCTION_TABS_META: ReadonlyArray<{
  id: AuctionTabId;
  label: string;
  shortLabel: string;
  sourceModuleName: string;
  sourceRoute: string;
  accent: "brand" | "emerald" | "violet";
}> = [
  {
    id: "research",
    label: "四大投研（正式建议）",
    shortLabel: "四大投研",
    sourceModuleName: "四大投研",
    sourceRoute: "/research",
    accent: "brand",
  },
  {
    id: "radar",
    label: "全市场雷达（优质精选）",
    shortLabel: "全市场雷达",
    sourceModuleName: "全市场雷达",
    sourceRoute: "/research/discovery",
    accent: "emerald",
  },
  {
    id: "new-high",
    label: "新高审计（突破优选）",
    shortLabel: "新高审计",
    sourceModuleName: "新高审计",
    sourceRoute: "/research/new-high",
    accent: "violet",
  },
];

export interface AuctionTabPoolMeta {
  tabId: AuctionTabId;
  snapshotDate: string | null;
  snapshotSlotOrVersion: string | null;
  /** 本分页限额截取后的实际拉取只数（<= 10） */
  cappedCount: number;
  /** 该数据源通过筛选的原始符合条件总数 */
  totalEligible: number;
  /** 是否存在对应扫描快照 */
  hasSnapshot: boolean;
  /** 筛选口径简述 */
  filterCriteriaNote: string;
}

/** 从三大模块统一抽取出的观察池标的项（前后端类型复用） */
export interface AuctionWatchCandidate {
  code: string;
  name: string;
  strategyLabels: string[];
  matchedModel: string | null;
  pool: string | null;
  score: number | null;
  t0ChangePct: number | null;
  sectorHint: string | null;
}

/** 全市场雷达候选精简输入（与 FullMarketCandidate 字段对齐，无 Node 依赖） */
export interface RadarCandidateLike {
  code: string;
  name: string;
  changePct?: number | null;
  turnoverAmountBillion?: number | null;
  peTtm?: number | null;
  pb?: number | null;
  signalLabel?: string | null;
  reason?: string | null;
  targetSystem?: string | null;
  isOutside72?: boolean;
}

/** 新高审计候选精简输入（与 LiveNewHighSignalCard 字段对齐，无 Node 依赖） */
export interface NewHighCardLike {
  code: string;
  name: string;
  industry?: string | null;
  plan?: string | null;
  planLabel?: string | null;
  poolStatus?: string | null;
  riskStatus?: string | null;
  compositeScore?: number | null;
  pctChgPct?: number | null;
  amountBillion?: number | null;
  tradePlan?: {
    payoffRatio?: number | null;
  } | null;
}

export interface AuctionSectorStrength {
  industryName: string;
  avgChangePct: number;
  upCount: number;
  sampleCount: number;
  strengthLabel: "强势共振" | "温和偏强" | "中性分化" | "偏弱承压";
}

export interface AuctionEvaluationInput {
  code: string;
  name: string;
  /** 所属策略标签列表（如 ["价值重估 V1.1"]） */
  strategyLabels: string[];
  /** 前一交易日收盘价（用于计算竞价涨幅与涨跌停价） */
  prevClose: number | null;
  /** 9:25 竞价开盘价（或 9:15-9:24 虚拟匹配参考价） */
  auctionPrice: number | null;
  /** 当日涨停价（优先行情接口直接提供，缺失时按板块规则推算） */
  limitUpPrice?: number | null;
  /** 当日跌停价 */
  limitDownPrice?: number | null;
  /** 竞价/当日最低价（用于辅助确认一字板全天未开板） */
  lowPrice?: number | null;
  /** 卖一挂单量（手；若在涨停价且卖一量为 0 表明涨停封死） */
  ask1VolumeLots?: number | null;
  /** 竞价成交额（万元，不可用时为 null） */
  auctionAmountWan?: number | null;
  /** 竞价成交量（手，不可用时为 null） */
  auctionVolumeLots?: number | null;
  /** 成交额口径说明（如 "9:25竞价" / "全天收盘回放" / null） */
  amountScopeLabel?: string | null;
  /** 是否停牌 */
  isSuspended?: boolean;
  /** 昨日涨跌幅（%，用于辅助识别“弱转强”） */
  t0ChangePct?: number | null;
  /** 同板块竞价强度（不支持或样本不足时为 null） */
  sectorStrength?: AuctionSectorStrength | null;
  /** 策略匹配模式/备注 */
  matchedModel?: string | null;
  /** 扫描池标签 */
  pool?: string | null;
  /** 初始评分 */
  score?: number | null;
  /** 单股行情时间戳 */
  quoteTime?: string | null;
}

export interface AuctionDecisionRow {
  code: string;
  symbol: string;
  name: string;
  strategyLabels: string[];
  matchedModel: string | null;
  pool: string | null;
  score: number | null;
  prevClose: number | null;
  auctionPrice: number | null;
  /** 竞价涨幅（%，例如 2.35 表示 +2.35%） */
  auctionChangePct: number | null;
  limitUpPrice: number | null;
  limitDownPrice: number | null;
  /** 竞价成交额（万元，不可用为 null -> 前端显示 DATA_UNAVAILABLE） */
  auctionAmountWan: number | null;
  /** 竞价成交量（手，不可用为 null） */
  auctionVolumeLots: number | null;
  amountScopeLabel: string | null;
  sectorStrength: AuctionSectorStrength | null;
  signal: AuctionSignal;
  /** 仅 BUY_READY 显示（开盘价 * 1.015，不超过涨停价），其余严格为 null */
  maxBuyPrice: number | null;
  /** 一句话硬规则触发理由 */
  reason: string;
  isOneWordLimitUp: boolean;
  isSuspended: boolean;
  quoteTime: string | null;
}

export interface AuctionSummaryStats {
  total: number;
  buyReadyCount: number;
  abortCount: number;
  waitPullbackCount: number;
}

export interface AuctionApiResponse {
  ok: boolean;
  tab: AuctionTabId;
  mode: AuctionFetchMode;
  poolSource: AuctionPoolSource;
  /** 非交易时段回放测试标识：为 true 时页面顶部强制显示黄色 TEST_MODE 徽标 */
  isTestMode: boolean;
  testModeLabel: string | null;
  /** 超时/限流 Fail-Closed 标记 */
  timedOut: boolean;
  errorCode: "DATA_TIMEOUT" | "UPSTREAM_RATE_LIMITED" | "UPSTREAM_ERROR" | "EMPTY_POOL" | null;
  errorMessage: string | null;
  /** 数据源与耗时元信息 */
  fetchedAt: string;
  fetchedAtBeijing: string;
  latencyMs: number;
  timeoutBudgetMs: number;
  dataSourceLabel: string;
  marketSessionLabel: string;
  isTradingSession: boolean;
  isAuctionWindow: boolean;
  snapshotDate: string | null;
  snapshotSlot: string | null;
  snapshotTotalEligible: number;
  truncatedByLimit: boolean;
  invalidInputCodes: string[];
  /** 三个分页各自的限额只数与快照元数据（供 Tab 徽标实时显示） */
  tabCounts: Record<AuctionTabId, number>;
  tabMeta: Record<AuctionTabId, AuctionTabPoolMeta>;
  summary: AuctionSummaryStats;
  rows: AuctionDecisionRow[];
  rules: typeof AUCTION_DECISION_RULES;
}

// ============================================================================
// 三、辅助纯函数（代码规范化、涨跌停推算、优先级排序与汇总）
// ============================================================================

export function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

export function roundHalfUp2(value: number): number {
  return Math.floor(value * 100 + 0.5) / 100;
}

/**
 * 根据股票代码与名称推断 A 股涨跌停幅度倍率（客户端/服务端通用）
 */
export function getAuctionLimitMultipliers(
  code: string,
  name?: string
): { limitUpMult: number; limitDownMult: number } {
  const upper = code.trim().toUpperCase();
  const digits = upper.replace(/\D/g, "");
  if (
    upper.endsWith(".BJ") ||
    digits.startsWith("920") ||
    digits.startsWith("8") ||
    digits.startsWith("4")
  ) {
    return { limitUpMult: 1.3, limitDownMult: 0.7 };
  }
  if (digits.startsWith("300") || digits.startsWith("301") || digits.startsWith("688") || digits.startsWith("689")) {
    return { limitUpMult: 1.2, limitDownMult: 0.8 };
  }
  const trimmedName = (name ?? "").trim();
  if (/^(?:\*ST|S\*ST|SST|ST)/i.test(trimmedName)) {
    return { limitUpMult: 1.05, limitDownMult: 0.95 };
  }
  return { limitUpMult: 1.1, limitDownMult: 0.9 };
}

/**
 * 解析用户手动输入的股票代码列表（支持逗号/中文逗号/空格/换行分隔，自动补全 .SH/.SZ/.BJ 后缀，最多 10 只）
 */
export function parseManualStockCodes(
  rawInput: string,
  maxCount: number = AUCTION_DECISION_RULES.MAX_WATCHLIST_SIZE
): { codes: string[]; invalidTokens: string[]; truncated: boolean } {
  const tokens = rawInput
    .split(/[\s,，、;；|]+/)
    .map((t) => t.trim().toUpperCase())
    .filter(Boolean);

  const codes: string[] = [];
  const seen = new Set<string>();
  const invalidTokens: string[] = [];
  let truncated = false;

  for (const token of tokens) {
    let normalized: string | null = null;

    if (/^\d{6}\.(SH|SZ|BJ)$/.test(token)) {
      normalized = token;
    } else if (/^(SH|SZ|BJ)\d{6}$/.test(token)) {
      normalized = `${token.slice(2)}.${token.slice(0, 2)}`;
    } else if (/^\d{6}$/.test(token)) {
      if (token.startsWith("6")) {
        normalized = `${token}.SH`;
      } else if (token.startsWith("8") || token.startsWith("4") || token.startsWith("920")) {
        normalized = `${token}.BJ`;
      } else if (token.startsWith("0") || token.startsWith("3")) {
        normalized = `${token}.SZ`;
      }
    }

    if (!normalized) {
      invalidTokens.push(token);
      continue;
    }
    if (seen.has(normalized)) continue;

    if (codes.length >= maxCount) {
      truncated = true;
      continue;
    }

    seen.add(normalized);
    codes.push(normalized);
  }

  return { codes, invalidTokens, truncated };
}

// ============================================================================
// 四、9:25 竞价决断核心纯函数
// ============================================================================

export function evaluateAuctionDecision(input: AuctionEvaluationInput): AuctionDecisionRow {
  const code = input.code.trim().toUpperCase();
  const symbol = code.split(".")[0] || code;
  const name = input.name.trim() || symbol;
  const prevClose =
    typeof input.prevClose === "number" && Number.isFinite(input.prevClose) && input.prevClose > 0
      ? round2(input.prevClose)
      : null;
  const auctionPrice =
    typeof input.auctionPrice === "number" &&
    Number.isFinite(input.auctionPrice) &&
    input.auctionPrice > 0
      ? round2(input.auctionPrice)
      : null;

  const { limitUpMult, limitDownMult } = getAuctionLimitMultipliers(code, name);
  const limitUpPrice =
    typeof input.limitUpPrice === "number" &&
    Number.isFinite(input.limitUpPrice) &&
    input.limitUpPrice > 0
      ? round2(input.limitUpPrice)
      : prevClose !== null
      ? roundHalfUp2(prevClose * limitUpMult)
      : null;
  const limitDownPrice =
    typeof input.limitDownPrice === "number" &&
    Number.isFinite(input.limitDownPrice) &&
    input.limitDownPrice > 0
      ? round2(input.limitDownPrice)
      : prevClose !== null
      ? roundHalfUp2(prevClose * limitDownMult)
      : null;

  const isSuspended = Boolean(input.isSuspended);
  const auctionAmountWan =
    typeof input.auctionAmountWan === "number" &&
    Number.isFinite(input.auctionAmountWan) &&
    input.auctionAmountWan > 0
      ? round2(input.auctionAmountWan)
      : null;
  const auctionVolumeLots =
    typeof input.auctionVolumeLots === "number" &&
    Number.isFinite(input.auctionVolumeLots) &&
    input.auctionVolumeLots > 0
      ? Math.round(input.auctionVolumeLots)
      : null;

  const baseRow: Omit<AuctionDecisionRow, "signal" | "maxBuyPrice" | "reason" | "isOneWordLimitUp"> =
    {
      code,
      symbol,
      name,
      strategyLabels: input.strategyLabels.length > 0 ? input.strategyLabels : ["手动观察"],
      matchedModel: input.matchedModel ?? null,
      pool: input.pool ?? null,
      score: typeof input.score === "number" && Number.isFinite(input.score) ? input.score : null,
      prevClose,
      auctionPrice,
      auctionChangePct:
        prevClose !== null && auctionPrice !== null
          ? round2(((auctionPrice - prevClose) / prevClose) * 100)
          : null,
      limitUpPrice,
      limitDownPrice,
      auctionAmountWan,
      auctionVolumeLots,
      amountScopeLabel: auctionAmountWan !== null ? input.amountScopeLabel ?? null : null,
      sectorStrength: input.sectorStrength ?? null,
      isSuspended,
      quoteTime: input.quoteTime ?? null,
    };

  // 规则 0：停牌或缺少有效竞价行情（Fail-Closed）
  if (isSuspended) {
    return {
      ...baseRow,
      signal: "ABORT",
      maxBuyPrice: null,
      reason: "标的停牌无竞价成交，直接放弃",
      isOneWordLimitUp: false,
    };
  }
  if (baseRow.auctionChangePct === null || auctionPrice === null || prevClose === null) {
    return {
      ...baseRow,
      signal: "ABORT",
      maxBuyPrice: null,
      reason: "竞价价格缺失（DATA_UNAVAILABLE），禁止盲目挂单",
      isOneWordLimitUp: false,
    };
  }

  const pct = baseRow.auctionChangePct;
  const eps = AUCTION_DECISION_RULES.LIMIT_PRICE_EPSILON;

  // 规则 1：一字涨停顶死买不进 -> ABORT
  const atLimitUp = limitUpPrice !== null && auctionPrice >= limitUpPrice - eps;
  const lowLockedAtLimitUp =
    typeof input.lowPrice === "number" &&
    Number.isFinite(input.lowPrice) &&
    input.lowPrice > 0 &&
    limitUpPrice !== null &&
    input.lowPrice >= limitUpPrice - eps;
  const noAskLeft = input.ask1VolumeLots === 0;
  const isOneWordLimitUp = atLimitUp && (lowLockedAtLimitUp || noAskLeft || input.lowPrice == null);

  if (isOneWordLimitUp) {
    return {
      ...baseRow,
      signal: "ABORT",
      maxBuyPrice: null,
      reason: `竞价一字涨停顶死（¥${auctionPrice.toFixed(2)} ≈ 涨停价 ¥${limitUpPrice?.toFixed(2)}），买不进放弃`,
      isOneWordLimitUp: true,
    };
  }

  // 规则 2：一字跌停或低开 < -3.0% 破位 -> ABORT
  const atLimitDown = limitDownPrice !== null && auctionPrice <= limitDownPrice + eps;
  if (atLimitDown) {
    return {
      ...baseRow,
      signal: "ABORT",
      maxBuyPrice: null,
      reason: `竞价封死跌停（${pct.toFixed(2)}%），情绪冰点破位放弃`,
      isOneWordLimitUp: false,
    };
  }
  if (pct < AUCTION_DECISION_RULES.ABORT_LOW_OPEN_PCT) {
    return {
      ...baseRow,
      signal: "ABORT",
      maxBuyPrice: null,
      reason: `低开 ${pct.toFixed(2)}% < ${AUCTION_DECISION_RULES.ABORT_LOW_OPEN_PCT.toFixed(1)}%，破位走弱放弃`,
      isOneWordLimitUp: false,
    };
  }

  // 规则 3：高开 > +6.0% 盈亏比恶化 -> ABORT
  if (pct > AUCTION_DECISION_RULES.ABORT_HIGH_OPEN_PCT) {
    return {
      ...baseRow,
      signal: "ABORT",
      maxBuyPrice: null,
      reason: `高开 +${pct.toFixed(2)}% > +${AUCTION_DECISION_RULES.ABORT_HIGH_OPEN_PCT.toFixed(1)}%，盈亏比恶化放弃`,
      isOneWordLimitUp: false,
    };
  }

  // 规则 4：BUY_READY（弱转强 或 超预期高开 >= +1.0% 但未顶死、未超 +6.0%）
  const isWeakYesterday =
    typeof input.t0ChangePct === "number" &&
    Number.isFinite(input.t0ChangePct) &&
    input.t0ChangePct <= AUCTION_DECISION_RULES.WEAK_TO_STRONG_T0_MAX_PCT;

  const isWeakToStrong =
    isWeakYesterday && pct >= AUCTION_DECISION_RULES.WEAK_TO_STRONG_MIN_OPEN_PCT;
  const isStrongExpectedOpen = pct >= AUCTION_DECISION_RULES.BUY_READY_MIN_OPEN_PCT;

  if (isStrongExpectedOpen || isWeakToStrong) {
    const rawCap = round2(auctionPrice * AUCTION_DECISION_RULES.MAX_BUY_PRICE_MULTIPLIER);
    const maxBuyPrice =
      limitUpPrice !== null ? round2(Math.min(rawCap, limitUpPrice)) : rawCap;

    const sectorSuffix =
      input.sectorStrength && input.sectorStrength.avgChangePct >= 0.5
        ? `，${input.sectorStrength.industryName}板块共振(${input.sectorStrength.avgChangePct >= 0 ? "+" : ""}${input.sectorStrength.avgChangePct.toFixed(2)}%)`
        : "";

    const reason = isWeakToStrong
      ? `弱转强高开 +${pct.toFixed(2)}%（前日 ${input.t0ChangePct?.toFixed(2)}% 今转强且未顶死）${sectorSuffix}`
      : `超预期高开 +${pct.toFixed(2)}%（≤ +${AUCTION_DECISION_RULES.ABORT_HIGH_OPEN_PCT.toFixed(1)}% 且未顶死），严守上限 ¥${maxBuyPrice.toFixed(2)}${sectorSuffix}`;

    return {
      ...baseRow,
      signal: "BUY_READY",
      maxBuyPrice,
      reason,
      isOneWordLimitUp: false,
    };
  }

  // 规则 5：其余介于 [-3.0%, +1.0%) 之间 -> WAIT_PULLBACK（观望/等回踩，不建议直接追高）
  const reason =
    pct >= 0
      ? `平开/小幅高开 +${pct.toFixed(2)}%（位于 [-3.0%, +1.0%) 中性区），暂不追高待回踩承接`
      : `小幅低开 ${pct.toFixed(2)}%（未破 -3.0% 止损红线），观望等待分时回踩转强`;

  return {
    ...baseRow,
    signal: "WAIT_PULLBACK",
    maxBuyPrice: null,
    reason,
    isOneWordLimitUp: false,
  };
}

const SIGNAL_SORT_PRIORITY: Record<AuctionSignal, number> = {
  BUY_READY: 0,
  WAIT_PULLBACK: 1,
  ABORT: 2,
};

/**
 * 按决断优先级排序（BUY_READY 在最前，WAIT_PULLBACK 居中，ABORT 在最后）；
 * 同级别内按竞价涨幅降序排列，缺失涨幅置后。
 */
export function sortAuctionDecisionRows(rows: AuctionDecisionRow[]): AuctionDecisionRow[] {
  return [...rows].sort((a, b) => {
    const rankDiff = SIGNAL_SORT_PRIORITY[a.signal] - SIGNAL_SORT_PRIORITY[b.signal];
    if (rankDiff !== 0) return rankDiff;
    const pctA = a.auctionChangePct ?? -999;
    const pctB = b.auctionChangePct ?? -999;
    if (pctA !== pctB) return pctB - pctA;
    return a.code.localeCompare(b.code);
  });
}

export function summarizeAuctionDecisions(rows: AuctionDecisionRow[]): AuctionSummaryStats {
  let buyReadyCount = 0;
  let abortCount = 0;
  let waitPullbackCount = 0;
  for (const r of rows) {
    if (r.signal === "BUY_READY") buyReadyCount += 1;
    else if (r.signal === "ABORT") abortCount += 1;
    else waitPullbackCount += 1;
  }
  return {
    total: rows.length,
    buyReadyCount,
    abortCount,
    waitPullbackCount,
  };
}

// ============================================================================
// 五、全市场雷达 & 新高审计优质标的纯函数筛选排序器（零 Mock、严守风控门禁）
// ============================================================================

/**
 * 从「全市场雷达」快照（catalystDarkHorses / shortTermBreakouts / valueInflectionScreen）
 * 筛选通过排雷的优质标的，按客观量化优先级综合评分降序截取前 maxCount（默认 10）只：
 * 1. 强制剔除 riskMineBlacklist 中的全部排雷黑名单代码；
 * 2. 跨三路去重并合并策略标签（同股命中多路给予共振加分）；
 * 3. 排序打分严格基于真实扫描字段（公告催化类别权重 + 成交额流动性 + 当日动量/低估值安全边际），绝不编造字段。
 */
export function selectTopRadarWatchCandidates(params: {
  catalystDarkHorses?: RadarCandidateLike[] | null;
  shortTermBreakouts?: RadarCandidateLike[] | null;
  valueInflectionScreen?: RadarCandidateLike[] | null;
  riskBlacklistCodes?: string[] | null;
  maxCount?: number;
}): { candidates: AuctionWatchCandidate[]; totalEligible: number; truncated: boolean } {
  const maxCount = params.maxCount ?? AUCTION_DECISION_RULES.MAX_WATCHLIST_SIZE;
  const riskSet = new Set(
    (params.riskBlacklistCodes ?? []).map((c) => String(c ?? "").trim().toUpperCase())
  );

  interface ScoredRadarEntry {
    candidate: AuctionWatchCandidate;
    rankScore: number;
    hitBuckets: number;
    turnoverBillion: number;
  }

  const byCode = new Map<string, ScoredRadarEntry>();

  const ingest = (
    items: RadarCandidateLike[] | null | undefined,
    bucketTag: string,
    basePriority: number
  ) => {
    if (!Array.isArray(items)) return;
    items.forEach((item, idx) => {
      const code = String(item?.code ?? "").trim().toUpperCase();
      if (!/^\d{6}\.(SH|SZ|BJ)$/.test(code) || riskSet.has(code)) return;

      const turnover =
        typeof item.turnoverAmountBillion === "number" &&
        Number.isFinite(item.turnoverAmountBillion) &&
        item.turnoverAmountBillion > 0
          ? item.turnoverAmountBillion
          : 0;
      const pct =
        typeof item.changePct === "number" && Number.isFinite(item.changePct)
          ? item.changePct
          : null;

      // 客观可复算排序分：来源基础权重 + 列表位次衰减 + 流动性加分 + 适度动量加分
      const rankDecay = Math.max(0, 12 - idx) * 0.8;
      const liquidityBonus = Math.min(12, Math.log10(1 + turnover) * 8);
      const momentumBonus =
        pct !== null && pct >= 0 && pct <= 12 ? Math.min(8, pct * 0.7) : pct !== null && pct < -5 ? -4 : 0;
      const itemScore = round2(basePriority + rankDecay + liquidityBonus + momentumBonus);

      const label = (item.signalLabel ?? "").trim() || bucketTag;
      const existing = byCode.get(code);

      if (!existing) {
        byCode.set(code, {
          candidate: {
            code,
            name: String(item.name ?? code).trim(),
            strategyLabels: [label],
            matchedModel: item.targetSystem?.trim() || bucketTag,
            pool: "radar_top",
            score: itemScore,
            t0ChangePct: pct,
            sectorHint: null,
          },
          rankScore: itemScore,
          hitBuckets: 1,
          turnoverBillion: turnover,
        });
      } else {
        if (!existing.candidate.strategyLabels.includes(label)) {
          existing.candidate.strategyLabels.push(label);
        }
        existing.hitBuckets += 1;
        // 跨路共振加分（同时命中公告催化 + 突破/低估值拐点）
        existing.rankScore = round2(Math.max(existing.rankScore, itemScore) + 15);
        existing.candidate.score = existing.rankScore;
        existing.turnoverBillion = Math.max(existing.turnoverBillion, turnover);
      }
    });
  };

  // 三路基础权重：公告催化黑马(78) > 资金活跃突破(74) > 低估值右侧企稳(72)
  ingest(params.catalystDarkHorses, "公告催化黑马", 78);
  ingest(params.shortTermBreakouts, "资金活跃突破", 74);
  ingest(params.valueInflectionScreen, "低估值右侧企稳", 72);

  const sorted = Array.from(byCode.values()).sort((a, b) => {
    if (a.hitBuckets !== b.hitBuckets) return b.hitBuckets - a.hitBuckets;
    if (a.rankScore !== b.rankScore) return b.rankScore - a.rankScore;
    if (a.turnoverBillion !== b.turnoverBillion) return b.turnoverBillion - a.turnoverBillion;
    return a.candidate.code.localeCompare(b.candidate.code);
  });

  return {
    candidates: sorted.slice(0, maxCount).map((e) => e.candidate),
    totalEligible: sorted.length,
    truncated: sorted.length > maxCount,
  };
}

function formatNewHighShortPlanLabel(card: NewHighCardLike): string {
  const scorePart =
    typeof card.compositeScore === "number" && Number.isFinite(card.compositeScore)
      ? ` ${Math.round(card.compositeScore)}分`
      : "";
  if (card.plan === "plan3") return `二阶新高${scorePart}`;
  if (card.plan === "plan2") return `特质新高${scorePart}`;
  if (card.plan === "both") return `双方案共振${scorePart}`;
  if (card.plan === "resonance_leader") return `行业共振标杆${scorePart}`;
  return `${(card.planLabel ?? "新高突破").slice(0, 10)}${scorePart}`;
}

/**
 * 从「新高审计」最新完整快照（标准宽松度 formalPlan3Signals / formalPlan2Signals / resonanceLeaderSignals）
 * 筛选符合突破标准且通过 P0-1 双源公告排雷（riskStatus === "verified_clean" 且 poolStatus === "formal"）的优质标的，
 * 按综合加权评分（compositeScore）→ 预期盈亏比（payoffRatio）→ 成交额降序截取前 maxCount（默认 10）只。
 */
export function selectTopNewHighWatchCandidates(params: {
  formalPlan3Signals?: NewHighCardLike[] | null;
  formalPlan2Signals?: NewHighCardLike[] | null;
  resonanceLeaderSignals?: NewHighCardLike[] | null;
  riskVetoedCodes?: string[] | null;
  maxCount?: number;
}): { candidates: AuctionWatchCandidate[]; totalEligible: number; truncated: boolean } {
  const maxCount = params.maxCount ?? AUCTION_DECISION_RULES.MAX_WATCHLIST_SIZE;
  const vetoSet = new Set(
    (params.riskVetoedCodes ?? []).map((c) => String(c ?? "").trim().toUpperCase())
  );

  interface ScoredNewHighEntry {
    candidate: AuctionWatchCandidate;
    planPriority: number;
    compositeScore: number;
    payoffRatio: number;
    amountBillion: number;
  }

  const byCode = new Map<string, ScoredNewHighEntry>();

  const ingest = (cards: NewHighCardLike[] | null | undefined, planPriority: number) => {
    if (!Array.isArray(cards)) return;
    for (const card of cards) {
      const code = String(card?.code ?? "").trim().toUpperCase();
      if (!/^\d{6}\.(SH|SZ|BJ)$/.test(code) || vetoSet.has(code)) continue;
      // 严守风控与正式突破池门禁：仅放行 formal 且 verified_clean
      if (card.poolStatus !== "formal" || card.riskStatus !== "verified_clean") continue;

      const compositeScore =
        typeof card.compositeScore === "number" && Number.isFinite(card.compositeScore)
          ? card.compositeScore
          : 0;
      const payoffRatio =
        typeof card.tradePlan?.payoffRatio === "number" &&
        Number.isFinite(card.tradePlan.payoffRatio)
          ? card.tradePlan.payoffRatio
          : 0;
      const amountBillion =
        typeof card.amountBillion === "number" && Number.isFinite(card.amountBillion)
          ? card.amountBillion
          : 0;
      const t0ChangePct =
        typeof card.pctChgPct === "number" && Number.isFinite(card.pctChgPct)
          ? card.pctChgPct
          : null;

      const label = formatNewHighShortPlanLabel(card);
      const existing = byCode.get(code);

      if (!existing) {
        byCode.set(code, {
          candidate: {
            code,
            name: String(card.name ?? code).trim(),
            strategyLabels: [label],
            matchedModel: card.planLabel ?? null,
            pool: "formal",
            score: compositeScore,
            t0ChangePct,
            sectorHint: card.industry ?? null,
          },
          planPriority,
          compositeScore,
          payoffRatio,
          amountBillion,
        });
      } else {
        if (!existing.candidate.strategyLabels.includes(label)) {
          existing.candidate.strategyLabels.push(label);
        }
        if (compositeScore > existing.compositeScore) {
          existing.compositeScore = compositeScore;
          existing.candidate.score = compositeScore;
        }
        existing.planPriority = Math.max(existing.planPriority, planPriority);
        existing.payoffRatio = Math.max(existing.payoffRatio, payoffRatio);
        existing.amountBillion = Math.max(existing.amountBillion, amountBillion);
      }
    }
  };

  // 优先级：方案三(二阶新高) >= 方案二(特质新高) > 行业共振核心标杆
  ingest(params.formalPlan3Signals, 3);
  ingest(params.formalPlan2Signals, 2);
  ingest(params.resonanceLeaderSignals, 1);

  const sorted = Array.from(byCode.values()).sort((a, b) => {
    if (a.compositeScore !== b.compositeScore) return b.compositeScore - a.compositeScore;
    if (a.planPriority !== b.planPriority) return b.planPriority - a.planPriority;
    if (a.payoffRatio !== b.payoffRatio) return b.payoffRatio - a.payoffRatio;
    if (a.amountBillion !== b.amountBillion) return b.amountBillion - a.amountBillion;
    return a.candidate.code.localeCompare(b.candidate.code);
  });

  return {
    candidates: sorted.slice(0, maxCount).map((e) => e.candidate),
    totalEligible: sorted.length,
    truncated: sorted.length > maxCount,
  };
}
