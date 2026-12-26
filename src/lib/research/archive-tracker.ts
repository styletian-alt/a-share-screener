import type { DailyOhlcvWithAdj } from "./oos-tracker";

export type ArchiveReviewStatus =
  | "holding"
  | "take_profit"
  | "stop_loss"
  | "unfilled"
  | "falsified";

export const ARCHIVE_REVIEW_STATUS_META: Record<
  ArchiveReviewStatus,
  { label: string; toneClass: string }
> = {
  holding: {
    label: "持有中",
    toneClass: "border-blue-200 bg-blue-50 text-blue-800",
  },
  take_profit: {
    label: "止盈",
    toneClass: "border-rose-200 bg-rose-50 text-[var(--up)]",
  },
  stop_loss: {
    label: "止损",
    toneClass: "border-emerald-200 bg-emerald-50 text-[var(--down)]",
  },
  unfilled: {
    label: "未成交",
    toneClass: "border-slate-200 bg-slate-100 text-slate-600",
  },
  falsified: {
    label: "已证伪",
    toneClass: "border-amber-300 bg-amber-50 text-amber-900",
  },
};

export interface ArchiveTrackRequestItem {
  snapshotId: string;
  stockCode: string;
  stockName?: string;
  scanDate: string; // YYYY-MM-DD
  latestCloseAtFreeze: number | null;
  buyZoneLow: number | null;
  buyZoneHigh: number | null;
  maxAcceptablePrice: number | null;
  takeProfit1: number | null;
  stopLossTrigger: number | null;
}

export interface ArchiveLiveTrackResult {
  snapshotId: string;
  stockCode: string;
  scanDate: string;
  /** 是否已有 T+1 及之后的真实交易日 K 线 */
  hasPostT0Bars: boolean;
  t1TradeDate: string | null;
  t1Open: number | null;
  t1Close: number | null;
  latestTradeDate: string | null;
  latestClose: number | null;
  /** 冻结日之后（T+1~最新）区间最高/最低价（未复权，按同口径对照） */
  periodHigh: number | null;
  periodLow: number | null;
  /** 是否触发买入（null 表示尚待 T+1 开盘） */
  buyTriggered: boolean | null;
  buyTriggerReason: string;
  entryPrice: number | null;
  exitPrice: number | null;
  exitTradeDate: string | null;
  /** 扣除 25bps 摩擦成本后的复权净收益率（%） */
  netReturnPct: number | null;
  /** 期间最大有利/不利波动（相对入场价，%） */
  mfePct: number | null;
  maePct: number | null;
  /** 根据实盘 K 线自动推断的状态 */
  autoStatus: ArchiveReviewStatus;
  frictionBps: number;
}

const DEFAULT_FRICTION_BPS = 25; // 0.25% 双边佣金+印花税+滑点

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function inferBoardFromCode(code: string): string {
  const upper = code.toUpperCase();
  if (upper.endsWith(".BJ")) return "BSE";
  if (upper.startsWith("300") || upper.startsWith("301")) return "CYB";
  if (upper.startsWith("688") || upper.startsWith("689")) return "KCB";
  if (upper.endsWith(".SH")) return "MAIN_SH";
  return "MAIN_SZ";
}

function getBoardLimitMultipliersPure(
  board: string,
  symbol: string,
  stockName?: string
): {
  limitUpMult: number;
  limitDownMult: number;
  maxChaseGap: number;
  maxDropGap: number;
} {
  const sym = (symbol || "").toUpperCase();
  const normalizedBoard = (board || "").toUpperCase();
  const isBse = normalizedBoard === "BSE" || sym.endsWith(".BJ");
  if (isBse) {
    return { limitUpMult: 1.3, limitDownMult: 0.7, maxChaseGap: 0.06, maxDropGap: -0.07 };
  }
  const is20cm =
    normalizedBoard === "CYB" ||
    normalizedBoard === "KCB" ||
    /^(30|68)/.test(sym);
  if (is20cm) {
    return { limitUpMult: 1.2, limitDownMult: 0.8, maxChaseGap: 0.06, maxDropGap: -0.07 };
  }
  const trimmedName = (stockName ?? "").trim();
  const isSt = /^(?:\*ST|S\*ST|SST|ST)/i.test(trimmedName);
  if (isSt) {
    return { limitUpMult: 1.05, limitDownMult: 0.95, maxChaseGap: 0.03, maxDropGap: -0.04 };
  }
  return { limitUpMult: 1.1, limitDownMult: 0.9, maxChaseGap: 0.05, maxDropGap: -0.07 };
}

/**
 * 纯函数：依据冻结锚点与真实复权/不复权日 K 线核算单条档案的「预期 vs 实盘」跟踪结果
 * - 严守 A 股 T+1 交收：T+1 日仅判断是否可触发买入，止盈/止损/退出最早从 T+2 日起核算；
 * - 自动处理送转除权（通过 adjFactor 校正触发价与收益）；
 * - 严格防护 0 / NaN / 空 K 线，杜绝 NaN 泄漏。
 */
export function computeArchiveLiveTrackingFromBars(
  item: ArchiveTrackRequestItem,
  bars: DailyOhlcvWithAdj[]
): ArchiveLiveTrackResult {
  const sorted = [...bars]
    .filter((b) => Boolean(b && typeof b.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(b.date)))
    .sort((a, b) => (a.date < b.date ? -1 : 1));

  const preOrAtScan = sorted.filter((b) => b.date <= item.scanDate);
  const futureBars = sorted.filter((b) => b.date > item.scanDate);
  const barT0 = preOrAtScan.length > 0 ? preOrAtScan[preOrAtScan.length - 1] : null;
  const lastAnyBar = sorted.length > 0 ? sorted[sorted.length - 1] : null;

  if (futureBars.length === 0) {
    const fallbackClose =
      lastAnyBar && Number.isFinite(lastAnyBar.close) && lastAnyBar.close > 0
        ? round2(lastAnyBar.close)
        : item.latestCloseAtFreeze;
    return {
      snapshotId: item.snapshotId,
      stockCode: item.stockCode,
      scanDate: item.scanDate,
      hasPostT0Bars: false,
      t1TradeDate: null,
      t1Open: null,
      t1Close: null,
      latestTradeDate: lastAnyBar?.date ?? item.scanDate,
      latestClose: fallbackClose,
      periodHigh: null,
      periodLow: null,
      buyTriggered: null,
      buyTriggerReason: "待 T+1 交易日开盘验证",
      entryPrice: null,
      exitPrice: null,
      exitTradeDate: null,
      netReturnPct: null,
      mfePct: null,
      maePct: null,
      autoStatus: "holding",
      frictionBps: DEFAULT_FRICTION_BPS,
    };
  }

  const barT1 = futureBars[0];
  const latestBar = futureBars[futureBars.length - 1];

  // 计算除权校正系数（T0 -> T+1）
  const t0Adj =
    barT0 && Number.isFinite(barT0.adjFactor) && barT0.adjFactor > 0 ? barT0.adjFactor : 1;
  const t1Adj =
    Number.isFinite(barT1.adjFactor) && barT1.adjFactor > 0 ? barT1.adjFactor : t0Adj;
  const adjScaleT0ToT1 = t0Adj / t1Adj;

  const baseT0Close =
    item.latestCloseAtFreeze !== null &&
    Number.isFinite(item.latestCloseAtFreeze) &&
    item.latestCloseAtFreeze > 0
      ? item.latestCloseAtFreeze
      : barT0 && Number.isFinite(barT0.close) && barT0.close > 0
      ? barT0.close
      : 0;
  const adjPrevClose = baseT0Close > 0 ? round2(baseT0Close * adjScaleT0ToT1) : 0;

  const board = inferBoardFromCode(item.stockCode);
  const { limitUpMult, maxChaseGap } = getBoardLimitMultipliersPure(
    board,
    item.stockCode,
    item.stockName
  );
  const t1LimitUpPrice = adjPrevClose > 0 ? round2(adjPrevClose * limitUpMult) : null;

  const isSuspendedT1 =
    !Number.isFinite(barT1.open) ||
    !Number.isFinite(barT1.close) ||
    barT1.open <= 0 ||
    barT1.close <= 0 ||
    !Number.isFinite(barT1.volume) ||
    barT1.volume <= 0;

  const isOneWordLimitUpT1 =
    !isSuspendedT1 &&
    t1LimitUpPrice !== null &&
    barT1.open >= t1LimitUpPrice - 0.005 &&
    barT1.low >= t1LimitUpPrice - 0.005;

  const adjMaxAccept =
    item.maxAcceptablePrice !== null &&
    Number.isFinite(item.maxAcceptablePrice) &&
    item.maxAcceptablePrice > 0
      ? round2(item.maxAcceptablePrice * adjScaleT0ToT1)
      : null;
  const adjBuyHigh =
    item.buyZoneHigh !== null &&
    Number.isFinite(item.buyZoneHigh) &&
    item.buyZoneHigh > 0
      ? round2(item.buyZoneHigh * adjScaleT0ToT1)
      : adjMaxAccept;

  // 统计 T+1 ~ 最新交易日区间最高/最低价
  let periodHigh: number | null = null;
  let periodLow: number | null = null;
  for (const b of futureBars) {
    if (Number.isFinite(b.high) && b.high > 0) {
      periodHigh = periodHigh === null ? b.high : Math.max(periodHigh, b.high);
    }
    if (Number.isFinite(b.low) && b.low > 0) {
      periodLow = periodLow === null ? b.low : Math.min(periodLow, b.low);
    }
  }

  let buyTriggered = true;
  let buyTriggerReason = `T+1 开盘 ¥${barT1.open.toFixed(2)} 触发计划介入`;
  let entryPrice: number | null = round2(barT1.open);
  let entryQfqPrice: number | null =
    Number.isFinite(barT1.qfqOpen) && barT1.qfqOpen > 0 ? barT1.qfqOpen : barT1.open * t1Adj;

  const t1OpenGap = adjPrevClose > 0 ? barT1.open / adjPrevClose - 1 : 0;

  if (isSuspendedT1) {
    buyTriggered = false;
    buyTriggerReason = "T+1 停牌未成交";
    entryPrice = null;
    entryQfqPrice = null;
  } else if (isOneWordLimitUpT1) {
    buyTriggered = false;
    buyTriggerReason = "T+1 一字涨停无法买入";
    entryPrice = null;
    entryQfqPrice = null;
  } else if (adjMaxAccept !== null && barT1.open > adjMaxAccept + 0.005) {
    if (adjBuyHigh !== null && Number.isFinite(barT1.low) && barT1.low <= adjBuyHigh) {
      buyTriggered = true;
      entryPrice = round2(adjBuyHigh);
      entryQfqPrice = adjBuyHigh * t1Adj;
      buyTriggerReason = `T+1 回踩买入区间上沿 ¥${adjBuyHigh.toFixed(2)} 触发介入`;
    } else {
      buyTriggered = false;
      buyTriggerReason = `T+1 开盘 ¥${barT1.open.toFixed(2)} 超最高接受价 ¥${adjMaxAccept.toFixed(2)} 放弃追高`;
      entryPrice = null;
      entryQfqPrice = null;
    }
  } else if (adjMaxAccept === null && t1OpenGap > maxChaseGap) {
    buyTriggered = false;
    buyTriggerReason = `T+1 高开 +${(t1OpenGap * 100).toFixed(1)}% 超追价红线未成交`;
    entryPrice = null;
    entryQfqPrice = null;
  }

  if (!buyTriggered || entryPrice === null || entryQfqPrice === null || entryQfqPrice <= 0) {
    return {
      snapshotId: item.snapshotId,
      stockCode: item.stockCode,
      scanDate: item.scanDate,
      hasPostT0Bars: true,
      t1TradeDate: barT1.date,
      t1Open: Number.isFinite(barT1.open) && barT1.open > 0 ? round2(barT1.open) : null,
      t1Close: Number.isFinite(barT1.close) && barT1.close > 0 ? round2(barT1.close) : null,
      latestTradeDate: latestBar.date,
      latestClose:
        Number.isFinite(latestBar.close) && latestBar.close > 0 ? round2(latestBar.close) : null,
      periodHigh: periodHigh !== null ? round2(periodHigh) : null,
      periodLow: periodLow !== null ? round2(periodLow) : null,
      buyTriggered: false,
      buyTriggerReason,
      entryPrice: null,
      exitPrice: null,
      exitTradeDate: null,
      netReturnPct: null,
      mfePct: null,
      maePct: null,
      autoStatus: "unfilled",
      frictionBps: DEFAULT_FRICTION_BPS,
    };
  }

  // 计算 MFE / MAE 与 T+2 起止盈/止损触发判定（严格遵守 T+1 卖出限制）
  const tpQfq =
    item.takeProfit1 !== null && Number.isFinite(item.takeProfit1) && item.takeProfit1 > 0
      ? item.takeProfit1 * t0Adj
      : null;
  const slQfq =
    item.stopLossTrigger !== null &&
    Number.isFinite(item.stopLossTrigger) &&
    item.stopLossTrigger > 0
      ? item.stopLossTrigger * t0Adj
      : null;

  let maxQfq = entryQfqPrice;
  let minQfq = entryQfqPrice;
  for (const b of futureBars) {
    const bAdj = Number.isFinite(b.adjFactor) && b.adjFactor > 0 ? b.adjFactor : t1Adj;
    const bh = Number.isFinite(b.qfqHigh) && b.qfqHigh > 0 ? b.qfqHigh : b.high * bAdj;
    const bl = Number.isFinite(b.qfqLow) && b.qfqLow > 0 ? b.qfqLow : b.low * bAdj;
    if (Number.isFinite(bh) && bh > maxQfq) maxQfq = bh;
    if (Number.isFinite(bl) && bl > 0 && bl < minQfq) minQfq = bl;
  }

  let autoStatus: ArchiveReviewStatus = "holding";
  let exitPrice: number | null = null;
  let exitQfqPrice: number | null = null;
  let exitTradeDate: string | null = null;

  // T+2 起按顺序检查止损（优先风控）或止盈触发
  for (let i = 1; i < futureBars.length; i++) {
    const b = futureBars[i];
    if (!Number.isFinite(b.open) || b.open <= 0 || !Number.isFinite(b.volume) || b.volume <= 0) {
      continue;
    }
    const bAdj = Number.isFinite(b.adjFactor) && b.adjFactor > 0 ? b.adjFactor : t1Adj;
    const bOpenQ = Number.isFinite(b.qfqOpen) && b.qfqOpen > 0 ? b.qfqOpen : b.open * bAdj;
    const bHighQ = Number.isFinite(b.qfqHigh) && b.qfqHigh > 0 ? b.qfqHigh : b.high * bAdj;
    const bLowQ = Number.isFinite(b.qfqLow) && b.qfqLow > 0 ? b.qfqLow : b.low * bAdj;

    if (slQfq !== null && bLowQ <= slQfq) {
      autoStatus = "stop_loss";
      // 若开盘即跳空低于止损价，按真实开盘价成交（防虚高截断）
      exitQfqPrice = Math.min(bOpenQ, slQfq);
      exitPrice = round2(exitQfqPrice / bAdj);
      exitTradeDate = b.date;
      break;
    }
    if (tpQfq !== null && bHighQ >= tpQfq) {
      autoStatus = "take_profit";
      exitQfqPrice = Math.max(bOpenQ, tpQfq);
      exitPrice = round2(exitQfqPrice / bAdj);
      exitTradeDate = b.date;
      break;
    }
  }

  const latestAdj =
    Number.isFinite(latestBar.adjFactor) && latestBar.adjFactor > 0 ? latestBar.adjFactor : t1Adj;
  const markQfqPrice =
    exitQfqPrice !== null
      ? exitQfqPrice
      : Number.isFinite(latestBar.qfqClose) && latestBar.qfqClose > 0
      ? latestBar.qfqClose
      : latestBar.close * latestAdj;

  const grossRetPct = ((markQfqPrice - entryQfqPrice) / entryQfqPrice) * 100;
  const netReturnPct = Number.isFinite(grossRetPct)
    ? round2(grossRetPct - DEFAULT_FRICTION_BPS / 100)
    : null;
  const mfePct = round2(((maxQfq - entryQfqPrice) / entryQfqPrice) * 100);
  const maePct = round2(((minQfq - entryQfqPrice) / entryQfqPrice) * 100);

  return {
    snapshotId: item.snapshotId,
    stockCode: item.stockCode,
    scanDate: item.scanDate,
    hasPostT0Bars: true,
    t1TradeDate: barT1.date,
    t1Open: round2(barT1.open),
    t1Close: round2(barT1.close),
    latestTradeDate: latestBar.date,
    latestClose: round2(latestBar.close),
    periodHigh: periodHigh !== null ? round2(periodHigh) : null,
    periodLow: periodLow !== null ? round2(periodLow) : null,
    buyTriggered: true,
    buyTriggerReason,
    entryPrice,
    exitPrice,
    exitTradeDate,
    netReturnPct,
    mfePct,
    maePct,
    autoStatus,
    frictionBps: DEFAULT_FRICTION_BPS,
  };
}
