import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  isSupabaseServerPersistenceConfigured,
  supabaseRestSelect,
  supabaseRestUpsert,
} from "@/lib/supabase/server";
import { getBeijingNowInfo, type PersistenceBackend } from "./daily-scan-store";
import type { FullMarketDiscoveryReport } from "./full-market-scanner";
import type {
  EvaluatedSignalSnapshot,
  MultiSystemRecommendationsResponse,
  SignalSourceType,
} from "./recommendation-engine";
import type { SystemId } from "./types";

/**
 * Milestone 3：样本外实盘追踪与 A/B 自动校准闭环引擎
 * 对应 Supabase 三张生产表：
 *  1. `market_breadth_daily`      —— 全市场 5,028 股宽度与体系一三级熔断日志（每日 1 行）
 *  2. `daily_signal_snapshots`    —— T 日股票级冻结信号（核心池 core_pool 与 池外雷达 radar_external 同台对照；OOS 回填后由数据库触发器防篡改锁定）
 *  3. `daily_oos_outcomes`        —— 样本外 T+1 可成交性 + T+2 合法最早退出 + T+5 净收益与 MAE/MFE 异步回填
 */

export interface MarketBreadthDailyRow {
  scan_date: string;
  total_stocks: number;
  up_count: number;
  down_count: number;
  up_ratio: number;
  median_return: number;
  limit_up_count: number;
  limit_down_count: number;
  blown_board_count?: number;
  blown_board_rate?: number | null;
  big_loss_count?: number;
  big_loss_rate?: number | null;
  total_turnover_yi: number | null;
  market_stage?: string | null;
  circuit_breaker_level: 0 | 1 | 2;
  breaker_reason: string | null;
  created_at?: string;
}

export interface DailySignalSnapshotRow {
  id: number;
  scan_date: string;
  symbol: string;
  stock_name: string;
  board: string;
  source_type: SignalSourceType;
  radar_tag: string | null;
  passed_hard_filter: boolean;
  filter_reject_reason: string | null;
  engine_1_score: number | null;
  engine_2_score: number | null;
  engine_3_score: number | null;
  engine_4_score: number | null;
  recommended_systems: string[];
  t0_close: number;
  t0_adj_factor: number;
  t0_turnover_wan: number | null;
  circuit_breaker_level: 0 | 1 | 2;
  created_at?: string;
}

export interface DailyOosOutcomeRow {
  snapshot_id: number;
  scan_date: string;
  symbol: string;
  t1_trade_date: string | null;
  t1_open: number | null;
  t1_limit_up_price: number | null;
  t1_open_gap_pct: number | null;
  t1_auction_amount_wan: number | null;
  is_suspended: boolean;
  is_one_word_limit_up: boolean;
  tradable_flag: boolean | null;
  untradable_reason: string | null;
  t1_close: number | null;
  t1_adj_factor: number | null;
  t2_trade_date: string | null;
  t2_open: number | null;
  t2_close: number | null;
  t2_adj_factor: number | null;
  t5_trade_date: string | null;
  t5_close: number | null;
  t5_adj_factor: number | null;
  friction_bps: number | null;
  t1_net_return: number | null;
  t2_net_return: number | null;
  t5_net_return: number | null;
  mae_5d_pct: number | null;
  mfe_5d_pct: number | null;
  updated_at?: string;
}

export interface DailyOhlcvWithAdj {
  date: string;
  open: number;
  close: number;
  high: number;
  low: number;
  volume: number;
  qfqOpen: number;
  qfqClose: number;
  qfqHigh: number;
  qfqLow: number;
  adjFactor: number;
}

export interface FreezeSignalsResult {
  scanDate: string;
  breadthSaved: boolean;
  frozenTotal: number;
  corePoolCount: number;
  radarExternalCount: number;
  passedCount: number;
  rejectedCount: number;
  lockedSkipped: boolean;
  storageBackend: PersistenceBackend;
  persistedToCloud: boolean;
  persistedToLocal?: boolean;
}

export interface BackfillOosResult {
  checkedPendingCount: number;
  updatedOutcomesCount: number;
  resolvedT1Count: number;
  resolvedT5Count: number;
  skippedAwaitingMarketCount: number;
  storageBackend: PersistenceBackend;
  dataGaps: string[];
}

export interface PoolAbStats {
  sourceType: SignalSourceType;
  label: string;
  frozenCount: number;
  passedHardFilterCount: number;
  passRatePct: number;
  recommendedCount: number;
  evaluatedT1Count: number;
  tradableCount: number;
  tradableRatePct: number | null;
  avgT1NetReturnPct: number | null;
  avgT2NetReturnPct: number | null;
  avgT5NetReturnPct: number | null;
  winRateT1Pct: number | null;
  winRateT5Pct: number | null;
  avgFrictionBps: number | null;
  avgMae5dPct: number | null;
  avgMfe5dPct: number | null;
}

export interface EngineOosStats {
  systemId: SystemId;
  label: string;
  recommendedCount: number;
  evaluatedT1Count: number;
  tradableCount: number;
  avgT1NetReturnPct: number | null;
  avgT5NetReturnPct: number | null;
  winRatePct: number | null;
}

export interface OosClosedLoopReport {
  generatedAt: string;
  storageBackend: PersistenceBackend;
  totalBreadthDays: number;
  totalFrozenSignals: number;
  totalTrackedOutcomes: number;
  resolvedTradingDays: number;
  calibrationMinDays: number;
  calibrationProgressPct: number;
  kellyCalibrationMode: "REALIZED_OOS_PNL" | "CONSTITUENT_BASKET_PROXY";
  recentBreadth: MarketBreadthDailyRow[];
  abComparison: {
    corePool: PoolAbStats;
    radarExternal: PoolAbStats;
  };
  enginePerformance: EngineOosStats[];
  /** 按交易日聚合的四大体系实盘样本外净收益序列（达到 >=20 天后可直接替换组合层篮子代理协方差） */
  realizedDailyReturnsBySystem: Record<SystemId, Array<{ date: string; netReturn: number }>>;
  circuitBreakerAudit: {
    level2SignalCount: number;
    level2AvgT1NetPct: number | null;
    level0SignalCount: number;
    level0AvgT1NetPct: number | null;
    note: string;
  };
  recentOutcomes: Array<{
    scanDate: string;
    symbol: string;
    stockName: string;
    sourceType: SignalSourceType;
    radarTag: string | null;
    recommendedSystems: string[];
    t0Close: number;
    t1Open: number | null;
    t1OpenGapPct: number | null;
    tradableFlag: boolean | null;
    untradableReason: string | null;
    frictionBps: number | null;
    t1NetReturnPct: number | null;
    t2NetReturnPct: number | null;
    t5NetReturnPct: number | null;
  }>;
  dataGaps: string[];
}

const LOCAL_OOS_DIR = path.join(process.cwd(), "data", "research", "oos-snapshots");

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

function round5(n: number): number {
  return Math.round(n * 100000) / 100000;
}

function round6(n: number): number {
  return Math.round(n * 1000000) / 1000000;
}

function roundHalfUp2(value: number): number {
  return Math.floor(value * 100 + 0.5) / 100;
}

function meanOrNull(nums: number[]): number | null {
  if (nums.length === 0) return null;
  return round2(nums.reduce((a, b) => a + b, 0) / nums.length);
}

/**
 * 分级交易摩擦模型（基点 bps）：
 * - 佣金双边合计 5 bps + 卖出印花税 5 bps（2023-08 减半现行标准）= 固定 10 bps
 * - 流动性冲击滑点按 T0 成交额分级：>=10亿 +10bps、3–10亿 +20bps、<3亿 +35bps
 */
export function estimateTieredFrictionBps(t0TurnoverWan: number | null): number {
  const fixedBps = 10; // 佣金5 + 印花税5
  if (t0TurnoverWan === null || !Number.isFinite(t0TurnoverWan)) return fixedBps + 20;
  if (t0TurnoverWan >= 100_000) return fixedBps + 10; // >= 10亿 -> 20 bps (0.20%)
  if (t0TurnoverWan >= 30_000) return fixedBps + 20; // 3–10亿 -> 30 bps (0.30%)
  return fixedBps + 35; // < 3亿 -> 45 bps (0.45%)
}

/**
 * 并行拉取腾讯不复权（bfq -> day）与后复权（hfq -> hfqday）日K，
 * 精确还原交易所累计复权因子 adjFactor = hfqClose / rawClose（单调不变、冻结后绝不漂移）。
 */
export async function fetchDailyBarsWithAdjFactor(
  symbol: string,
  barCount = 30
): Promise<DailyOhlcvWithAdj[]> {
  const [codeNum, market] = symbol.toUpperCase().split(".");
  if (!codeNum || !market) return [];
  const txCode = `${market.toLowerCase()}${codeNum}`;

  const fetchOne = async (adjust: "bfq" | "hfq"): Promise<Map<string, number[]>> => {
    const map = new Map<string, number[]>();
    const url = `https://proxy.finance.qq.com/ifzqgtimg/appstock/app/newfqkline/get?param=${txCode},day,,,${barCount},${adjust}`;
    try {
      const res = await fetch(url, {
        headers: { "User-Agent": "Mozilla/5.0" },
        cache: "no-store",
        signal: AbortSignal.timeout(7000),
      });
      if (!res.ok) return map;
      const json = (await res.json()) as {
        data?: Record<string, { hfqday?: unknown[][]; day?: unknown[][] }>;
      };
      const node = json.data?.[txCode];
      const rows = (adjust === "hfq" ? node?.hfqday : node?.day) ?? node?.day ?? [];
      for (const r of rows) {
        if (!Array.isArray(r) || r.length < 6) continue;
        const d = String(r[0]).slice(0, 10);
        const o = Number(r[1]);
        const c = Number(r[2]);
        const h = Number(r[3]);
        const l = Number(r[4]);
        const v = Number(r[5]);
        if (/^\d{4}-\d{2}-\d{2}$/.test(d) && Number.isFinite(c) && c > 0) {
          map.set(d, [o, c, h, l, Number.isFinite(v) ? v : 0]);
        }
      }
    } catch {
      // 单票超时忽略
    }
    return map;
  };

  const [rawMap, hfqMap] = await Promise.all([fetchOne("bfq"), fetchOne("hfq")]);
  const dates = Array.from(new Set([...rawMap.keys(), ...hfqMap.keys()])).sort();
  const bars: DailyOhlcvWithAdj[] = [];

  for (const d of dates) {
    const raw = rawMap.get(d);
    const hfq = hfqMap.get(d);
    if (!raw && !hfq) continue;
    const [o, c, h, l, v] = raw ?? hfq!;
    const [ao, ac, ah, al] = hfq ?? raw!;
    const adjFactor = c > 0 && ac > 0 ? round6(ac / c) : 1;
    bars.push({
      date: d,
      open: o,
      close: c,
      high: h,
      low: l,
      volume: v,
      qfqOpen: ao,
      qfqClose: ac,
      qfqHigh: ah,
      qfqLow: al,
      adjFactor,
    });
  }
  return bars;
}

/**
 * 纯函数核心核算引擎（便于单元/端到端精确核验）：
 * 依据冻结的 T0 信号与真实不复权+前复权日K序列，计算 T+1 可成交性、分级摩擦成本、
 * T+2 最早合法卖出净收益、T+5 持有净收益与 5 日 MAE/MFE。
 */
export function computeOosOutcomeFromBars(
  snapshot: Pick<
    DailySignalSnapshotRow,
    "id" | "scan_date" | "symbol" | "board" | "t0_close" | "t0_adj_factor" | "t0_turnover_wan"
  >,
  bars: DailyOhlcvWithAdj[]
): DailyOosOutcomeRow | null {
  const sorted = [...bars].sort((a, b) => (a.date < b.date ? -1 : 1));
  const futureBars = sorted.filter((b) => b.date > snapshot.scan_date);
  if (futureBars.length === 0) return null;

  const prevBars = sorted.filter((b) => b.date <= snapshot.scan_date);
  const barT0 = prevBars.length > 0 ? prevBars[prevBars.length - 1] : null;
  const barT1 = futureBars[0];
  const barT2 = futureBars.length >= 2 ? futureBars[1] : null;
  const barT5 = futureBars.length >= 5 ? futureBars[4] : null;

  const is20cm =
    snapshot.board === "CYB" ||
    snapshot.board === "KCB" ||
    /^(30|68)/.test(snapshot.symbol);

  // 除权除息校正后的 T+1 理论昨收（防止分红/送转在 T+1 造成假低开）
  const adjRatioT0ToT1 =
    barT0 && barT0.adjFactor > 0 && barT1.adjFactor > 0
      ? barT0.adjFactor / barT1.adjFactor
      : 1;
  const baseT0Close = snapshot.t0_close > 0 ? snapshot.t0_close : barT0?.close ?? 0;
  const adjustedPrevClose = baseT0Close > 0 ? roundHalfUp2(baseT0Close * adjRatioT0ToT1) : 0;
  const t1LimitUpPrice =
    adjustedPrevClose > 0 ? roundHalfUp2(adjustedPrevClose * (is20cm ? 1.2 : 1.1)) : null;

  const isSuspended = barT1.open <= 0 || barT1.volume <= 0;
  const isOneWordLimitUp =
    !isSuspended &&
    t1LimitUpPrice !== null &&
    barT1.open >= t1LimitUpPrice - 0.005 &&
    barT1.low >= t1LimitUpPrice - 0.005;

  const t1OpenGapPct =
    !isSuspended && adjustedPrevClose > 0
      ? round4(barT1.open / adjustedPrevClose - 1)
      : null;

  const maxChaseGap = is20cm ? 0.06 : 0.05;
  let tradableFlag = true;
  let untradableReason: string | null = null;

  if (isSuspended) {
    tradableFlag = false;
    untradableReason = "T+1停牌无成交";
  } else if (isOneWordLimitUp) {
    tradableFlag = false;
    untradableReason = "T+1一字涨停无法买入";
  } else if (t1OpenGapPct !== null && t1OpenGapPct > maxChaseGap) {
    tradableFlag = false;
    untradableReason = `T+1高开+${(t1OpenGapPct * 100).toFixed(2)}%超追价红线`;
  } else if (t1OpenGapPct !== null && t1OpenGapPct < -0.07) {
    tradableFlag = false;
    untradableReason = `T+1低开${(t1OpenGapPct * 100).toFixed(2)}%核按钮自动放弃`;
  }

  const frictionBps = estimateTieredFrictionBps(snapshot.t0_turnover_wan);
  const costFrac = frictionBps / 10000;

  // 严格使用前复权价核算收益，彻底规避分红除权失真
  const entryAdj = barT1.qfqOpen > 0 ? barT1.qfqOpen : barT1.open * barT1.adjFactor;
  const t1CloseAdj = barT1.qfqClose > 0 ? barT1.qfqClose : barT1.close * barT1.adjFactor;
  const t2OpenAdj = barT2
    ? barT2.qfqOpen > 0
      ? barT2.qfqOpen
      : barT2.open * barT2.adjFactor
    : null;
  const t2CloseAdj = barT2
    ? barT2.qfqClose > 0
      ? barT2.qfqClose
      : barT2.close * barT2.adjFactor
    : null;
  const t5CloseAdj = barT5
    ? barT5.qfqClose > 0
      ? barT5.qfqClose
      : barT5.close * barT5.adjFactor
    : null;

  // A 股严格 T+1 交收：有 T+2 数据时以 T+2 开盘为最早可合法成交退出，尚无 T+2 时暂以 T+1 收盘盯市浮动计
  const t1NetReturn =
    !isSuspended && entryAdj > 0
      ? t2OpenAdj !== null
        ? round5(t2OpenAdj / entryAdj - 1 - costFrac)
        : round5(t1CloseAdj / entryAdj - 1 - costFrac)
      : null;

  const t2NetReturn =
    !isSuspended && entryAdj > 0 && t2CloseAdj !== null
      ? round5(t2CloseAdj / entryAdj - 1 - costFrac)
      : null;

  const t5NetReturn =
    !isSuspended && entryAdj > 0 && t5CloseAdj !== null
      ? round5(t5CloseAdj / entryAdj - 1 - costFrac)
      : null;

  const windowBars = futureBars.slice(0, 5);
  let mae5d: number | null = null;
  let mfe5d: number | null = null;
  if (!isSuspended && entryAdj > 0 && windowBars.length > 0) {
    let minLow = Infinity;
    let maxHigh = -Infinity;
    for (const wb of windowBars) {
      const ql = wb.qfqLow > 0 ? wb.qfqLow : wb.low * wb.adjFactor;
      const qh = wb.qfqHigh > 0 ? wb.qfqHigh : wb.high * wb.adjFactor;
      if (ql > 0 && ql < minLow) minLow = ql;
      if (qh > maxHigh) maxHigh = qh;
    }
    if (Number.isFinite(minLow)) mae5d = round5(minLow / entryAdj - 1);
    if (Number.isFinite(maxHigh)) mfe5d = round5(maxHigh / entryAdj - 1);
  }

  return {
    snapshot_id: snapshot.id,
    scan_date: snapshot.scan_date,
    symbol: snapshot.symbol,
    t1_trade_date: barT1.date,
    t1_open: round4(barT1.open),
    t1_limit_up_price: t1LimitUpPrice,
    t1_open_gap_pct: t1OpenGapPct,
    t1_auction_amount_wan: null, // 日K回填不含 09:25 竞价快照，绝不虚构
    is_suspended: isSuspended,
    is_one_word_limit_up: isOneWordLimitUp,
    tradable_flag: tradableFlag,
    untradable_reason: untradableReason,
    t1_close: round4(barT1.close),
    t1_adj_factor: barT1.adjFactor,
    t2_trade_date: barT2 ? barT2.date : null,
    t2_open: barT2 ? round4(barT2.open) : null,
    t2_close: barT2 ? round4(barT2.close) : null,
    t2_adj_factor: barT2 ? barT2.adjFactor : null,
    t5_trade_date: barT5 ? barT5.date : null,
    t5_close: barT5 ? round4(barT5.close) : null,
    t5_adj_factor: barT5 ? barT5.adjFactor : null,
    friction_bps: frictionBps,
    t1_net_return: t1NetReturn,
    t2_net_return: t2NetReturn,
    t5_net_return: t5NetReturn,
    mae_5d_pct: mae5d,
    mfe_5d_pct: mfe5d,
    updated_at: new Date().toISOString(),
  };
}

/**
 * 冻结 T 日宽度日志与全部股票级信号快照（core_pool + radar_external 同台落库）。
 * 若该日期已产生 OOS 实盘回填记录，则尊重数据库级防篡改规则直接跳过覆盖。
 */
export async function freezeDailySignalSnapshots(params: {
  scanDate?: string;
  recommendations: MultiSystemRecommendationsResponse;
  fullMarket?: FullMarketDiscoveryReport | null;
}): Promise<FreezeSignalsResult> {
  const bj = getBeijingNowInfo();
  const scanDate =
    params.scanDate && /^\d{4}-\d{2}-\d{2}$/.test(params.scanDate)
      ? params.scanDate
      : bj.dateStr;

  const signals: EvaluatedSignalSnapshot[] = params.recommendations.evaluatedSignals ?? [];
  const corePoolCount = signals.filter((s) => s.sourceType === "core_pool").length;
  const radarExternalCount = signals.filter((s) => s.sourceType === "radar_external").length;
  const passedCount = signals.filter((s) => s.passedHardFilter).length;
  const rejectedCount = signals.length - passedCount;

  let breadthSaved = false;
  let persistedToCloud = false;
  let lockedSkipped = false;

  const supabaseReady = isSupabaseServerPersistenceConfigured();

  // 1. 写入/更新当日全市场宽度日志（每日 1 行）
  if (supabaseReady && params.fullMarket?.breadth) {
    const b = params.fullMarket.breadth;
    breadthSaved = await supabaseRestUpsert(
      "market_breadth_daily",
      {
        scan_date: scanDate,
        total_stocks: b.totalActiveNonSt,
        up_count: b.upCount,
        down_count: b.downCount,
        up_ratio: round4(b.upRatioPct / 100),
        median_return: round4(b.medianReturnPct / 100),
        limit_up_count: b.limitUpCount,
        limit_down_count: b.limitDownCount,
        blown_board_count: b.blownBoardCount,
        blown_board_rate:
          b.blownBoardRatePct !== null ? round4(b.blownBoardRatePct / 100) : null,
        big_loss_count: b.bigLossCount,
        big_loss_rate: round4(b.bigLossRatePct / 100),
        total_turnover_yi: b.totalTurnoverBillion,
        market_stage: b.stage,
        circuit_breaker_level: b.circuitBreakerLevel,
        breaker_reason: b.breakerReason,
        updated_at: new Date().toISOString(),
      },
      "scan_date"
    );
  }

  // 2. 写入股票级信号冻结快照（先检查是否已有 OOS 结果锁定）
  const rowsToUpsert = signals
    .filter((s) => s.t0Close > 0)
    .map((s) => ({
      scan_date: scanDate,
      symbol: s.symbol.toUpperCase(),
      stock_name: s.stockName,
      board: s.board,
      source_type: s.sourceType,
      radar_tag: s.radarTag,
      passed_hard_filter: s.passedHardFilter,
      filter_reject_reason: s.filterRejectReason,
      engine_1_score: s.engine1Score,
      engine_2_score: s.engine2Score,
      engine_3_score: s.engine3Score,
      engine_4_score: s.engine4Score,
      recommended_systems: s.recommendedSystems,
      t0_close: round4(s.t0Close),
      t0_adj_factor: 1.0,
      t0_turnover_wan: s.t0TurnoverWan,
      circuit_breaker_level: s.circuitBreakerLevel,
    }));

  if (supabaseReady && rowsToUpsert.length > 0) {
    const existingOutcomes = await supabaseRestSelect<{ snapshot_id: number }>(
      "daily_oos_outcomes",
      `select=snapshot_id&scan_date=eq.${encodeURIComponent(scanDate)}&limit=1`
    );
    if (existingOutcomes && existingOutcomes.length > 0) {
      lockedSkipped = true;
      persistedToCloud = true;
    } else {
      persistedToCloud = await supabaseRestUpsert(
        "daily_signal_snapshots",
        rowsToUpsert,
        "scan_date,symbol"
      );
    }
  }

  // 本地 JSON 降级同步备份（严格追踪真实写盘结果，避免只读盘伪报 local_json）
  let persistedToLocal = false;
  try {
    await mkdir(LOCAL_OOS_DIR, { recursive: true });
    await writeFile(
      path.join(LOCAL_OOS_DIR, `${scanDate}.json`),
      JSON.stringify(
        {
          scanDate,
          savedAt: new Date().toISOString(),
          breadth: params.fullMarket?.breadth ?? null,
          signals: rowsToUpsert,
        },
        null,
        2
      ),
      "utf-8"
    );
    persistedToLocal = true;
  } catch (err) {
    if (!persistedToCloud) {
      console.error(
        `[oos-tracker] OOS 冻结快照云端与本地双写均失败 (${scanDate}):`,
        err instanceof Error ? err.message : String(err)
      );
    }
  }

  return {
    scanDate,
    breadthSaved,
    frozenTotal: rowsToUpsert.length,
    corePoolCount,
    radarExternalCount,
    passedCount,
    rejectedCount,
    lockedSkipped,
    storageBackend: persistedToCloud
      ? "supabase"
      : persistedToLocal
      ? "local_json"
      : "none",
    persistedToCloud,
    persistedToLocal,
  };
}

/**
 * 异步回填 T+1 可成交性 + T+2 合法退出 + T+5 持有净收益至 `daily_oos_outcomes`。
 * 仅对已走完对应真实交易日的数据回填，未开盘/未来日期绝不虚构。
 */
export async function backfillOosOutcomes(options?: {
  lookbackDays?: number;
  maxSnapshots?: number;
}): Promise<BackfillOosResult> {
  const lookbackDays = options?.lookbackDays ?? 21;
  const maxSnapshots = options?.maxSnapshots ?? 400;

  if (!isSupabaseServerPersistenceConfigured()) {
    return {
      checkedPendingCount: 0,
      updatedOutcomesCount: 0,
      resolvedT1Count: 0,
      resolvedT5Count: 0,
      skippedAwaitingMarketCount: 0,
      storageBackend: "local_json",
      dataGaps: ["未配置 Supabase 服务端持久化密钥，无法云端回填 daily_oos_outcomes。"],
    };
  }

  const startDate = new Date(Date.now() - lookbackDays * 86400_000)
    .toISOString()
    .slice(0, 10);

  const [snapshots, existingOutcomes] = await Promise.all([
    supabaseRestSelect<DailySignalSnapshotRow>(
      "daily_signal_snapshots",
      `select=*&scan_date=gte.${encodeURIComponent(startDate)}&order=scan_date.desc&limit=${maxSnapshots}`
    ),
    supabaseRestSelect<DailyOosOutcomeRow>(
      "daily_oos_outcomes",
      `select=snapshot_id,t5_net_return&scan_date=gte.${encodeURIComponent(startDate)}&limit=${maxSnapshots}`
    ),
  ]);

  const snapList = snapshots ?? [];
  const completedT5Ids = new Set<number>(
    (existingOutcomes ?? [])
      .filter((o) => o.t5_net_return !== null)
      .map((o) => o.snapshot_id)
  );

  // 只处理尚未完成 T+5 回填的记录
  const pending = snapList.filter((s) => !completedT5Ids.has(s.id));
  if (pending.length === 0) {
    return {
      checkedPendingCount: 0,
      updatedOutcomesCount: 0,
      resolvedT1Count: 0,
      resolvedT5Count: 0,
      skippedAwaitingMarketCount: 0,
      storageBackend: "supabase",
      dataGaps: [],
    };
  }

  const distinctSymbols = Array.from(new Set(pending.map((p) => p.symbol.toUpperCase())));
  const barsBySymbol = new Map<string, DailyOhlcvWithAdj[]>();
  let cursor = 0;
  const concurrency = 8;

  async function worker() {
    while (cursor < distinctSymbols.length) {
      const sym = distinctSymbols[cursor++];
      const bars = await fetchDailyBarsWithAdjFactor(sym, 35);
      if (bars.length > 0) barsBySymbol.set(sym, bars);
    }
  }
  await Promise.all(Array.from({ length: concurrency }, () => worker()));

  const outcomesToUpsert: DailyOosOutcomeRow[] = [];
  let skippedAwaitingMarketCount = 0;

  for (const snap of pending) {
    const bars = barsBySymbol.get(snap.symbol.toUpperCase());
    if (!bars || bars.length === 0) {
      skippedAwaitingMarketCount += 1;
      continue;
    }
    const computed = computeOosOutcomeFromBars(snap, bars);
    if (!computed) {
      skippedAwaitingMarketCount += 1;
      continue;
    }
    outcomesToUpsert.push(computed);
  }

  let updatedOutcomesCount = 0;
  if (outcomesToUpsert.length > 0) {
    const ok = await supabaseRestUpsert(
      "daily_oos_outcomes",
      outcomesToUpsert as unknown as Array<Record<string, unknown>>,
      "snapshot_id"
    );
    if (ok) updatedOutcomesCount = outcomesToUpsert.length;
  }

  return {
    checkedPendingCount: pending.length,
    updatedOutcomesCount,
    resolvedT1Count: outcomesToUpsert.filter((o) => o.t1_net_return !== null).length,
    resolvedT5Count: outcomesToUpsert.filter((o) => o.t5_net_return !== null).length,
    skippedAwaitingMarketCount,
    storageBackend: "supabase",
    dataGaps: [
      "[G] 盘后日K回填暂无法回溯历史 09:25 集合竞价单笔成交额（t1_auction_amount_wan 置空），T+1 可成交性严格按停牌 / 一字涨停 / 高开超限 / 低开核按钮四重硬门核验。",
    ],
  };
}

function summarizePoolAb(
  sourceType: SignalSourceType,
  label: string,
  snaps: DailySignalSnapshotRow[],
  outcomeById: Map<number, DailyOosOutcomeRow>
): PoolAbStats {
  const subset = snaps.filter((s) => s.source_type === sourceType);
  const passed = subset.filter((s) => s.passed_hard_filter);
  const recommended = subset.filter((s) => (s.recommended_systems?.length ?? 0) > 0);

  const outcomes = recommended
    .map((s) => outcomeById.get(s.id))
    .filter((o): o is DailyOosOutcomeRow => Boolean(o && o.t1_trade_date));

  const tradable = outcomes.filter((o) => o.tradable_flag === true);
  const t1Rets = tradable
    .map((o) => o.t1_net_return)
    .filter((v): v is number => typeof v === "number")
    .map((v) => v * 100);
  const t2Rets = tradable
    .map((o) => o.t2_net_return)
    .filter((v): v is number => typeof v === "number")
    .map((v) => v * 100);
  const t5Rets = tradable
    .map((o) => o.t5_net_return)
    .filter((v): v is number => typeof v === "number")
    .map((v) => v * 100);
  const frictions = tradable
    .map((o) => o.friction_bps)
    .filter((v): v is number => typeof v === "number");
  const maes = tradable
    .map((o) => o.mae_5d_pct)
    .filter((v): v is number => typeof v === "number")
    .map((v) => v * 100);
  const mfes = tradable
    .map((o) => o.mfe_5d_pct)
    .filter((v): v is number => typeof v === "number")
    .map((v) => v * 100);

  return {
    sourceType,
    label,
    frozenCount: subset.length,
    passedHardFilterCount: passed.length,
    passRatePct: subset.length > 0 ? round2((passed.length / subset.length) * 100) : 0,
    recommendedCount: recommended.length,
    evaluatedT1Count: outcomes.length,
    tradableCount: tradable.length,
    tradableRatePct:
      outcomes.length > 0 ? round2((tradable.length / outcomes.length) * 100) : null,
    avgT1NetReturnPct: meanOrNull(t1Rets),
    avgT2NetReturnPct: meanOrNull(t2Rets),
    avgT5NetReturnPct: meanOrNull(t5Rets),
    winRateT1Pct:
      t1Rets.length > 0
        ? round2((t1Rets.filter((r) => r > 0).length / t1Rets.length) * 100)
        : null,
    winRateT5Pct:
      t5Rets.length > 0
        ? round2((t5Rets.filter((r) => r > 0).length / t5Rets.length) * 100)
        : null,
    avgFrictionBps: meanOrNull(frictions),
    avgMae5dPct: meanOrNull(maes),
    avgMfe5dPct: meanOrNull(mfes),
  };
}

/**
 * 汇总 Milestone 3 样本外实盘追踪与核心池 vs 池外雷达 A/B 对照报告（支持直接驱动组合凯利校准开关）。
 */
export async function getOosClosedLoopReport(days = 45): Promise<OosClosedLoopReport> {
  const startDate = new Date(Date.now() - days * 86400_000).toISOString().slice(0, 10);
  const supabaseReady = isSupabaseServerPersistenceConfigured();

  let recentBreadth: MarketBreadthDailyRow[] = [];
  let snapshots: DailySignalSnapshotRow[] = [];
  let outcomes: DailyOosOutcomeRow[] = [];
  let storageBackend: PersistenceBackend = supabaseReady ? "supabase" : "local_json";

  if (supabaseReady) {
    const [bRows, sRows, oRows] = await Promise.all([
      supabaseRestSelect<MarketBreadthDailyRow>(
        "market_breadth_daily",
        `select=*&order=scan_date.desc&limit=30`
      ),
      supabaseRestSelect<DailySignalSnapshotRow>(
        "daily_signal_snapshots",
        `select=*&scan_date=gte.${encodeURIComponent(startDate)}&order=scan_date.desc,id.desc&limit=1500`
      ),
      supabaseRestSelect<DailyOosOutcomeRow>(
        "daily_oos_outcomes",
        `select=*&scan_date=gte.${encodeURIComponent(startDate)}&order=scan_date.desc&limit=1500`
      ),
    ]);
    recentBreadth = bRows ?? [];
    snapshots = sRows ?? [];
    outcomes = oRows ?? [];
  } else {
    storageBackend = "local_json";
    try {
      const files = (await readdir(LOCAL_OOS_DIR))
        .filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f))
        .sort()
        .reverse()
        .slice(0, 15);
      let synthId = 1;
      for (const f of files) {
        const parsed = JSON.parse(await readFile(path.join(LOCAL_OOS_DIR, f), "utf-8")) as {
          signals?: Array<Omit<DailySignalSnapshotRow, "id">>;
        };
        for (const row of parsed.signals ?? []) {
          snapshots.push({ ...row, id: synthId++ });
        }
      }
    } catch {
      // 无本地缓存时返回空态
    }
  }

  const outcomeById = new Map<number, DailyOosOutcomeRow>(
    outcomes.map((o) => [o.snapshot_id, o])
  );
  const snapById = new Map<number, DailySignalSnapshotRow>(
    snapshots.map((s) => [s.id, s])
  );

  const corePool = summarizePoolAb("core_pool", "72股静态核心池（对照组）", snapshots, outcomeById);
  const radarExternal = summarizePoolAb(
    "radar_external",
    "5,225股池外动态雷达（实验组）",
    snapshots,
    outcomeById
  );

  const engineMeta: Array<{ id: SystemId; label: string }> = [
    { id: "short-term", label: "体系一 · 最强交易机会" },
    { id: "value-reval", label: "体系二 · 未定价价值重估" },
    { id: "ai-industry", label: "体系三 · AI+新产业认知差" },
    { id: "chinext-20cm", label: "体系四 · 创业板20CM正期望" },
  ];

  const realizedDailyReturnsBySystem: Record<
    SystemId,
    Array<{ date: string; netReturn: number }>
  > = {
    "short-term": [],
    "value-reval": [],
    "ai-industry": [],
    "chinext-20cm": [],
  };

  const resolvedDateSet = new Set<string>();

  const enginePerformance: EngineOosStats[] = engineMeta.map(({ id, label }) => {
    const recSnaps = snapshots.filter((s) => (s.recommended_systems ?? []).includes(id));
    const evOuts = recSnaps
      .map((s) => ({ snap: s, out: outcomeById.get(s.id) }))
      .filter((x): x is { snap: DailySignalSnapshotRow; out: DailyOosOutcomeRow } =>
        Boolean(x.out && x.out.t1_trade_date)
      );
    const tradableOuts = evOuts.filter((x) => x.out.tradable_flag === true);

    const byDate = new Map<string, number[]>();
    for (const { out } of tradableOuts) {
      if (typeof out.t1_net_return === "number" && out.t1_trade_date) {
        resolvedDateSet.add(out.t1_trade_date);
        const list = byDate.get(out.t1_trade_date) ?? [];
        list.push(out.t1_net_return);
        byDate.set(out.t1_trade_date, list);
      }
    }
    realizedDailyReturnsBySystem[id] = Array.from(byDate.entries())
      .sort((a, b) => (a[0] < b[0] ? -1 : 1))
      .map(([date, rets]) => ({
        date,
        netReturn: round5(rets.reduce((a, b) => a + b, 0) / rets.length),
      }));

    const t1Pct = tradableOuts
      .map((x) => x.out.t1_net_return)
      .filter((v): v is number => typeof v === "number")
      .map((v) => v * 100);
    const t5Pct = tradableOuts
      .map((x) => x.out.t5_net_return)
      .filter((v): v is number => typeof v === "number")
      .map((v) => v * 100);

    return {
      systemId: id,
      label,
      recommendedCount: recSnaps.length,
      evaluatedT1Count: evOuts.length,
      tradableCount: tradableOuts.length,
      avgT1NetReturnPct: meanOrNull(t1Pct),
      avgT5NetReturnPct: meanOrNull(t5Pct),
      winRatePct:
        t1Pct.length > 0
          ? round2((t1Pct.filter((v) => v > 0).length / t1Pct.length) * 100)
          : null,
    };
  });

  // 熔断保护审计：对比 Level 2 被拦截的高分体系一候选 vs Level 0 正常日候选的真实次日净收益
  const level2Snaps = snapshots.filter(
    (s) => s.circuit_breaker_level === 2 && (s.engine_1_score ?? 0) >= 72
  );
  const level0Snaps = snapshots.filter(
    (s) => s.circuit_breaker_level === 0 && (s.engine_1_score ?? 0) >= 72
  );
  const level2Rets = level2Snaps
    .map((s) => outcomeById.get(s.id)?.t1_net_return)
    .filter((v): v is number => typeof v === "number")
    .map((v) => v * 100);
  const level0Rets = level0Snaps
    .map((s) => outcomeById.get(s.id)?.t1_net_return)
    .filter((v): v is number => typeof v === "number")
    .map((v) => v * 100);

  const resolvedTradingDays = resolvedDateSet.size;
  const calibrationMinDays = 20;
  const kellyCalibrationMode: "REALIZED_OOS_PNL" | "CONSTITUENT_BASKET_PROXY" =
    resolvedTradingDays >= calibrationMinDays
      ? "REALIZED_OOS_PNL"
      : "CONSTITUENT_BASKET_PROXY";

  const recentOutcomes = outcomes.slice(0, 30).map((o) => {
    const snap = snapById.get(o.snapshot_id);
    return {
      scanDate: o.scan_date,
      symbol: o.symbol,
      stockName: snap?.stock_name ?? o.symbol,
      sourceType: snap?.source_type ?? "core_pool",
      radarTag: snap?.radar_tag ?? null,
      recommendedSystems: snap?.recommended_systems ?? [],
      t0Close: snap?.t0_close ?? 0,
      t1Open: o.t1_open,
      t1OpenGapPct: o.t1_open_gap_pct !== null ? round2(o.t1_open_gap_pct * 100) : null,
      tradableFlag: o.tradable_flag,
      untradableReason: o.untradable_reason,
      frictionBps: o.friction_bps,
      t1NetReturnPct: o.t1_net_return !== null ? round2(o.t1_net_return * 100) : null,
      t2NetReturnPct: o.t2_net_return !== null ? round2(o.t2_net_return * 100) : null,
      t5NetReturnPct: o.t5_net_return !== null ? round2(o.t5_net_return * 100) : null,
    };
  });

  const dataGaps: string[] = [];
  if (resolvedTradingDays < calibrationMinDays) {
    dataGaps.push(
      `[G] 当前已积累 ${resolvedTradingDays}/${calibrationMinDays} 个真实样本外已结算交易日；达到 20 个交易日后，组合层将自动由“60日成分股篮子代理相关性”切换为“真实实盘策略 OOS 净值相关性与经验凯利校准”。`
    );
  }
  dataGaps.push(
    "[K] 一旦 T+1 实盘回填写入 `daily_oos_outcomes`，PostgreSQL 触发器 `trg_daily_signal_snapshots_lock_after_oos` 将永久锁定对应 `daily_signal_snapshots` 行，杜绝任何事后篡改打分。"
  );

  return {
    generatedAt: new Date().toISOString(),
    storageBackend,
    totalBreadthDays: recentBreadth.length,
    totalFrozenSignals: snapshots.length,
    totalTrackedOutcomes: outcomes.length,
    resolvedTradingDays,
    calibrationMinDays,
    calibrationProgressPct: Math.min(
      100,
      Math.round((resolvedTradingDays / calibrationMinDays) * 100)
    ),
    kellyCalibrationMode,
    recentBreadth,
    abComparison: {
      corePool,
      radarExternal,
    },
    enginePerformance,
    realizedDailyReturnsBySystem,
    circuitBreakerAudit: {
      level2SignalCount: level2Snaps.length,
      level2AvgT1NetPct: meanOrNull(level2Rets),
      level0SignalCount: level0Snaps.length,
      level0AvgT1NetPct: meanOrNull(level0Rets),
      note:
        level2Rets.length > 0
          ? `已实盘验证 ${level2Rets.length} 笔 2 级熔断拦截信号（次日均净收益 ${meanOrNull(level2Rets)}%）`
          : `已留档 ${level2Snaps.length} 笔 2 级熔断拦截信号（等待 T+1/T+2 真实开盘后自动核算避险价值）`,
    },
    recentOutcomes,
    dataGaps,
  };
}
