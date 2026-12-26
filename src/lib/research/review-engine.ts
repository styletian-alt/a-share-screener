import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  isSupabaseServerPersistenceConfigured,
  supabaseRestSelect,
  supabaseRestUpsert,
} from "@/lib/supabase/server";
import { SYSTEM_META } from "./catalog";
import {
  getBeijingNowInfo,
  getPrimaryDataFromDailyFile,
  readDailyScansInRange,
  type DailyScanFile,
  type PersistenceBackend,
} from "./daily-scan-store";
import {
  computeOosOutcomeFromBars,
  computeT1MarkToMarketPct,
  fetchDailyBarsWithAdjFactor,
  type DailyOhlcvWithAdj,
} from "./oos-tracker";
import type { LiveRecommendationItem } from "./recommendation-engine";
import type { SystemId } from "./types";

export type ReviewPeriodKind = "weekly" | "monthly";

export type ReviewItemStatus =
  | "hit_take_profit"
  | "hit_stop_loss"
  | "realized_gain"
  | "realized_loss"
  | "untradable"
  | "pending_t1";

export interface ReviewedPickDetail {
  scanDate: string;
  slot: string;
  systemId: SystemId;
  systemTitle: string;
  code: string;
  name: string;
  boardLabel: string;
  sector: string;
  scanClose: number;
  takeProfitPrice: number;
  stopLossPrice: number;
  latestPrice: number | null;
  latestMarketDate: string;
  /** 真实 T+1 开盘入场价（元） */
  t1Open?: number | null;
  /** T+1 盘尾浮动盯市收益（%），仅参考不计入已实现胜率/均净收益 */
  t1MtmReturnPct?: number | null;
  /** 分级交易摩擦成本（bps） */
  frictionBps?: number | null;
  /** 合法实际退出交易日（T+2 或顺延非跌停日） */
  exitTradeDate?: string | null;
  tradableFlag?: boolean | null;
  untradableReason?: string | null;
  /** 严格 T+1 开盘买 -> T+2+ 合法卖出并扣除分级摩擦成本后的复权净收益率(%)；不可成交或未满 T+2 时严格为 null */
  netReturnPct: number | null;
  status: ReviewItemStatus;
  statusLabel: string;
}

export interface SystemReviewSummary {
  systemId: SystemId;
  title: string;
  totalPicks: number;
  verifiedT1Count: number;
  pendingT1Count: number;
  untradableCount?: number;
  winCount: number;
  hitTpCount: number;
  hitSlCount: number;
  winRatePct: number | null;
  avgNetReturnPct: number | null;
}

export interface PeriodReviewReport {
  id: string;
  periodKind: ReviewPeriodKind;
  periodLabel: string; // 如 "2026-12 月度复盘" 或 "2026-12-21 ~ 2026-12-26 周六复盘"
  startDate: string;
  endDate: string;
  generatedAt: string;
  latestMarketDate: string;
  scannedDaysCount: number;
  scannedDates: string[];
  totalPicks: number;
  verifiedT1Count: number;
  pendingT1Count: number;
  untradableCount?: number;
  overallWinRatePct: number | null;
  overallAvgNetReturnPct: number | null;
  hitTakeProfitTotal: number;
  hitStopLossTotal: number;
  bySystem: SystemReviewSummary[];
  topSectorMentions: Array<{ sector: string; count: number }>;
  conclusions: string[];
  suggestions: string[];
  details: ReviewedPickDetail[];
  dataGaps: string[];
  storageBackend?: PersistenceBackend;
  persistedToCloud?: boolean;
  persistedToLocal?: boolean;
}

export interface SavedReviewSummary {
  id: string;
  periodKind: ReviewPeriodKind;
  periodLabel: string;
  generatedAt: string;
  scannedDaysCount: number;
  totalPicks: number;
  verifiedT1Count: number;
  overallAvgNetReturnPct: number | null;
  storageBackend?: PersistenceBackend;
}

interface SupabasePeriodReviewSummaryRow {
  review_id: string;
  period_kind: ReviewPeriodKind;
  period_label: string;
  generated_at: string;
  scanned_days_count: number;
  total_picks: number;
  verified_t1_count: number;
  overall_avg_net_return_pct: number | string | null;
}

interface SupabasePeriodReviewDetailRow {
  report_json: PeriodReviewReport;
}

const REVIEWS_DIR = path.join(process.cwd(), "data", "research", "reviews");

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function inferBoardCode(boardLabel: string, code: string): string {
  if (boardLabel.includes("北交所") || code.toUpperCase().endsWith(".BJ")) return "BSE";
  if (boardLabel.includes("创业板") || code.startsWith("30")) return "CYB";
  if (boardLabel.includes("科创板") || code.startsWith("68")) return "KCB";
  if (code.startsWith("6")) return "MAIN_SH";
  return "MAIN_SZ";
}

/**
 * 纯函数单条复盘结算器（彻底消灭 T0 收盘未来函数与周六 -0.25% 假亏）：
 * - 直接复用 oos-tracker.ts 的 computeOosOutcomeFromBars（真实 T+1 开盘入场、复权收益、
 *   停牌/一字涨停/超追价上限/核按钮低开拦截、退出日一字跌停顺延与分级摩擦成本）；
 * - 尚无 T+1 交易日（如周六复盘看周五推荐）-> 严格判 pending_t1，净收益 null；
 * - 仅有 T+1 尚未走完 T+2（或退出日跌停封死）-> 严格判 pending_t1，仅附浮动盯市 t1MtmReturnPct，不计入已实现收益；
 * - 不可成交（一字板/高开超上限/停牌）-> 判 untradable，不计入已实现胜率与均净收益。
 */
export function evaluateReviewPickFromBars(
  entry: { scanDate: string; slot: string; item: LiveRecommendationItem },
  bars: DailyOhlcvWithAdj[],
  latestMarketDate: string
): ReviewedPickDetail {
  const { scanDate, slot, item } = entry;
  const sorted = [...bars]
    .filter((b) => b.date && Number.isFinite(b.close) && b.close > 0)
    .sort((a, b) => (a.date < b.date ? -1 : 1));
  const latestBar = sorted.length > 0 ? sorted[sorted.length - 1] : null;
  const latestPrice = latestBar ? round2(latestBar.close) : null;

  const outcome =
    sorted.length > 0
      ? computeOosOutcomeFromBars(
          {
            id: 0,
            scan_date: scanDate,
            symbol: item.code.toUpperCase(),
            board: inferBoardCode(item.boardLabel, item.code),
            t0_close: item.latestClose,
            t0_adj_factor: 1,
            t0_turnover_wan:
              item.turnoverAmountBillion !== null && Number.isFinite(item.turnoverAmountBillion)
                ? item.turnoverAmountBillion * 10_000
                : null,
          },
          sorted,
          {
            stockName: item.name,
            maxAcceptablePrice: item.maxAcceptablePrice,
          }
        )
      : null;

  let netReturnPct: number | null = null;
  let t1MtmReturnPct: number | null = null;
  let status: ReviewItemStatus = "pending_t1";
  let statusLabel = "待 T+1 验证";
  let exitTradeDate: string | null = null;

  if (outcome) {
    if (outcome.tradable_flag === false) {
      status = "untradable";
      statusLabel = `不可成交（${outcome.untradable_reason ?? "T+1受限"}）`;
    } else if (outcome.tradable_flag === true) {
      t1MtmReturnPct = computeT1MarkToMarketPct(outcome.t1_open, outcome.t1_close);
      // 优先采用已完成的最长合法退出窗口（T+5 收盘 -> T+2 收盘 -> T+2 开盘），严禁混入非法 T+0 盯市
      const realizedRaw =
        outcome.t5_net_return ?? outcome.t2_net_return ?? outcome.t1_net_return;
      exitTradeDate =
        outcome.t5_net_return !== null
          ? outcome.t5_trade_date
          : outcome.t2_net_return !== null || outcome.t1_net_return !== null
          ? outcome.t2_trade_date
          : null;

      if (realizedRaw === null || !Number.isFinite(realizedRaw)) {
        status = "pending_t1";
        statusLabel = outcome.t2_trade_date
          ? "退出日跌停/停牌顺延待结"
          : "T+1已介入·待T+2合法卖出";
      } else {
        netReturnPct = round2(realizedRaw * 100);
        const tpTargetPct =
          Number.isFinite(item.latestClose) &&
          item.latestClose > 0 &&
          Number.isFinite(item.takeProfitPrice) &&
          item.takeProfitPrice > item.latestClose
            ? ((item.takeProfitPrice - item.latestClose) / item.latestClose) * 100
            : null;
        const slTargetPct =
          Number.isFinite(item.latestClose) &&
          item.latestClose > 0 &&
          Number.isFinite(item.stopLossPrice) &&
          item.stopLossPrice > 0 &&
          item.stopLossPrice < item.latestClose
            ? ((item.stopLossPrice - item.latestClose) / item.latestClose) * 100
            : null;

        if (tpTargetPct !== null && netReturnPct >= tpTargetPct) {
          status = "hit_take_profit";
          statusLabel = "触达预期止盈";
        } else if (slTargetPct !== null && netReturnPct <= slTargetPct) {
          status = "hit_stop_loss";
          statusLabel = "触发止损风控";
        } else if (netReturnPct > 0) {
          status = "realized_gain";
          statusLabel = "T+1实盘浮盈";
        } else {
          status = "realized_loss";
          statusLabel = "T+1实盘浮亏";
        }
      }
    }
  }

  return {
    scanDate,
    slot,
    systemId: item.systemId,
    systemTitle: item.systemTitle,
    code: item.code,
    name: item.name,
    boardLabel: item.boardLabel,
    sector: item.sector,
    scanClose: Number.isFinite(item.latestClose) ? item.latestClose : 0,
    takeProfitPrice: Number.isFinite(item.takeProfitPrice) ? item.takeProfitPrice : 0,
    stopLossPrice: Number.isFinite(item.stopLossPrice) ? item.stopLossPrice : 0,
    latestPrice,
    latestMarketDate,
    t1Open: outcome?.t1_open ?? null,
    t1MtmReturnPct,
    frictionBps: outcome?.friction_bps ?? null,
    exitTradeDate,
    tradableFlag: outcome?.tradable_flag ?? null,
    untradableReason: outcome?.untradable_reason ?? null,
    netReturnPct,
    status,
    statusLabel,
  };
}

function getWeekRangeEndingAt(refDateStr: string): { startDate: string; endDate: string } {
  const [y, m, d] = refDateStr.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  const day = dt.getUTCDay(); // 0 Sun .. 6 Sat
  const diffToMon = day === 0 ? 6 : day - 1;
  const monday = new Date(dt.getTime() - diffToMon * 86400_000);
  const sunday = new Date(monday.getTime() + 6 * 86400_000);
  return {
    startDate: monday.toISOString().slice(0, 10),
    endDate: sunday.toISOString().slice(0, 10),
  };
}

function getMonthRange(monthStr: string): { startDate: string; endDate: string } {
  const [y, m] = monthStr.split("-").map(Number);
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return {
    startDate: `${monthStr}-01`,
    endDate: `${monthStr}-${String(lastDay).padStart(2, "0")}`,
  };
}

/**
 * 基于真实已落库每日扫描记录 + 最新真实收盘价，生成周六复盘或自然月复盘报告与策略建议。
 * 铁律：绝不虚构历史行情；当日刚扫描且尚无次日 T+1 收盘价的记录一律标记为 pending_t1。
 */
export async function generatePeriodReview(params: {
  periodKind: ReviewPeriodKind;
  month?: string; // YYYY-MM
  referenceDate?: string; // YYYY-MM-DD
  persist?: boolean;
  barsFetcher?: (symbol: string, barCount: number) => Promise<DailyOhlcvWithAdj[]>;
}): Promise<PeriodReviewReport> {
  const bj = getBeijingNowInfo();
  const refDate =
    params.referenceDate && /^\d{4}-\d{2}-\d{2}$/.test(params.referenceDate)
      ? params.referenceDate
      : bj.dateStr;
  const targetMonth =
    params.month && /^\d{4}-\d{2}$/.test(params.month) ? params.month : refDate.slice(0, 7);

  const range =
    params.periodKind === "monthly"
      ? getMonthRange(targetMonth)
      : getWeekRangeEndingAt(refDate);

  const periodLabel =
    params.periodKind === "monthly"
      ? `${targetMonth} 自然月复盘`
      : `${range.startDate} ~ ${range.endDate} 周六周度复盘`;

  const dailyFiles: DailyScanFile[] = await readDailyScansInRange(range.startDate, range.endDate);
  const scannedDates = dailyFiles.map((f) => f.date);

  // 收集区间内全部推荐记录
  const rawEntries: Array<{ scanDate: string; slot: string; item: LiveRecommendationItem }> = [];
  const allCodes = new Set<string>();

  for (const file of dailyFiles) {
    const primary = getPrimaryDataFromDailyFile(file);
    if (!primary) continue;
    for (const sid of ["short-term", "value-reval", "ai-industry", "chinext-20cm"] as SystemId[]) {
      for (const item of primary.record.data.groups[sid]?.items ?? []) {
        rawEntries.push({ scanDate: file.date, slot: primary.slot, item });
        allCodes.add(item.code.toUpperCase());
      }
    }
  }

  // Batch 3A P0：基于全量真实日 K（不复权+后复权）走统一 OOS 真实 T+1 口径结算：
  // 1. 彻底取消 100 股截断，拉取周期内全部去重标的前后复权日线；
  // 2. latestMarketDate 严格取真实 K 线最新交易日（消灭周六拿服务器时钟当最新交易日导致周五误判 -0.25% 假亏）；
  // 3. 彻底消灭 T0 收盘买入未来函数，按 T+1 开盘介入 + 分级摩擦 + T+2+ 合法退出结算。
  const barsFetcher = params.barsFetcher ?? fetchDailyBarsWithAdjFactor;
  const distinctCodes = Array.from(allCodes);
  const barsByCode = new Map<string, DailyOhlcvWithAdj[]>();
  let latestBarDate = "";

  if (distinctCodes.length > 0) {
    let cursor = 0;
    const concurrency = 8;
    const barCount = params.periodKind === "monthly" ? 65 : 30;

    const worker = async () => {
      while (cursor < distinctCodes.length) {
        const sym = distinctCodes[cursor++];
        const bars = await barsFetcher(sym, barCount);
        if (bars.length > 0) {
          barsByCode.set(sym, bars);
          for (const b of bars) {
            if (b.date && /^\d{4}-\d{2}-\d{2}$/.test(b.date) && b.date > latestBarDate) {
              latestBarDate = b.date;
            }
          }
        }
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(concurrency, distinctCodes.length) }, () => worker())
    );
  }

  const latestMarketDate =
    latestBarDate || (scannedDates.length > 0 ? scannedDates[scannedDates.length - 1] : refDate);

  const details: ReviewedPickDetail[] = [];
  const sectorCount = new Map<string, number>();

  for (const entry of rawEntries) {
    sectorCount.set(entry.item.sector, (sectorCount.get(entry.item.sector) ?? 0) + 1);
    const bars = barsByCode.get(entry.item.code.toUpperCase()) ?? [];
    details.push(evaluateReviewPickFromBars(entry, bars, latestMarketDate));
  }

  // 分体系汇总（仅将已完成合法 T+2+ 卖出的可成交样本计入已验证胜率与均净收益，排除 untradable 与 pending_t1）
  const isVerifiedDetail = (d: ReviewedPickDetail) =>
    d.status !== "pending_t1" &&
    d.status !== "untradable" &&
    d.netReturnPct !== null &&
    Number.isFinite(d.netReturnPct);

  const bySystem: SystemReviewSummary[] = (
    ["short-term", "value-reval", "ai-industry", "chinext-20cm"] as SystemId[]
  ).map((sid) => {
    const rows = details.filter((d) => d.systemId === sid);
    const verified = rows.filter(isVerifiedDetail);
    const untradable = rows.filter((d) => d.status === "untradable").length;
    const pending = rows.filter((d) => d.status === "pending_t1").length;
    const wins = verified.filter((d) => (d.netReturnPct ?? 0) > 0);
    const hitTp = verified.filter((d) => d.status === "hit_take_profit").length;
    const hitSl = verified.filter((d) => d.status === "hit_stop_loss").length;

    return {
      systemId: sid,
      title: SYSTEM_META[sid].shortTitle,
      totalPicks: rows.length,
      verifiedT1Count: verified.length,
      pendingT1Count: pending,
      untradableCount: untradable,
      winCount: wins.length,
      hitTpCount: hitTp,
      hitSlCount: hitSl,
      winRatePct: verified.length > 0 ? round2((wins.length / verified.length) * 100) : null,
      avgNetReturnPct:
        verified.length > 0
          ? round2(
              verified.reduce((acc, r) => acc + (r.netReturnPct ?? 0), 0) / verified.length
            )
          : null,
    };
  });

  const verifiedAll = details.filter(isVerifiedDetail);
  const untradableAll = details.filter((d) => d.status === "untradable").length;
  const pendingAll = details.filter((d) => d.status === "pending_t1").length;
  const winsAll = verifiedAll.filter((d) => (d.netReturnPct ?? 0) > 0);
  const overallWinRatePct =
    verifiedAll.length > 0 ? round2((winsAll.length / verifiedAll.length) * 100) : null;
  const overallAvgNetReturnPct =
    verifiedAll.length > 0
      ? round2(
          verifiedAll.reduce((acc, r) => acc + (r.netReturnPct ?? 0), 0) / verifiedAll.length
        )
      : null;

  const hitTakeProfitTotal = verifiedAll.filter((d) => d.status === "hit_take_profit").length;
  const hitStopLossTotal = verifiedAll.filter((d) => d.status === "hit_stop_loss").length;

  const topSectorMentions = Array.from(sectorCount.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6)
    .map(([sector, count]) => ({ sector, count }));

  // 生成客观、零虚构的复盘结论与下阶段建议
  const conclusions: string[] = [];
  const suggestions: string[] = [];
  const dataGaps: string[] = [];

  if (dailyFiles.length === 0) {
    conclusions.push(
      `[G] ${periodLabel} 期间尚未积累任何每日定时扫描归档记录（0 个交易日）。`
    );
    suggestions.push(
      "请先执行一次实时扫描（或等待交易日 18:00 / 21:00 定时任务自动落库），积累真实历史记录后再查看复盘对比。"
    );
  } else {
    conclusions.push(
      `[K] 本周期共覆盖 ${dailyFiles.length} 个扫描日期（${scannedDates[0]} 至 ${scannedDates[scannedDates.length - 1]}），累计产出四大体系推荐 ${details.length} 条（真实行情最新交易日 ${latestMarketDate}）。`
    );

    if (topSectorMentions.length > 0) {
      conclusions.push(
        `[C] 本期资金与逻辑高频聚焦赛道：${topSectorMentions
          .slice(0, 3)
          .map((s) => `${s.sector}（${s.count}次）`)
          .join("、")}。`
      );
    }

    if (verifiedAll.length === 0) {
      conclusions.push(
        `[G] 截至真实最新交易日 ${latestMarketDate}，上述 ${details.length} 条记录中尚无已完成「T+1 开盘介入 → T+2 及以上合法卖出」的可成交结算样本（待验证 ${pendingAll} 条，不可成交 ${untradableAll} 条），按规范绝不拿 T0 收盘价或盘尾盯市虚构收益。`
      );
      suggestions.push(
        "待后续交易日走完 T+1 开盘入场与 T+2 合法退出后，系统将自动以复权日线与分级交易摩擦成本（20–45 bps）回填真实胜率与净收益。"
      );
      suggestions.push(
        "当前建议优先关注跨 2–3 套体系共振标的，严格遵守预期买入区间下沿低吸、高开超上限不追的纪律。"
      );
      dataGaps.push("尚需后续完整 T+1/T+2 交易日日线方可按真实 A 股 T+1 交收口径结算收益");
    } else {
      conclusions.push(
        `[C] 已完成真实 T+1 实盘核验 ${verifiedAll.length} 条（另剔除不可成交 ${untradableAll} 条、待 T+2 结算 ${pendingAll} 条）：严格 T+1 开盘买入、复权扣除分级摩擦成本（20–45 bps）后胜率 ${overallWinRatePct}%，平均净收益 ${overallAvgNetReturnPct !== null && overallAvgNetReturnPct > 0 ? "+" : ""}${overallAvgNetReturnPct}%，触达预期止盈 ${hitTakeProfitTotal} 次、触发止损 ${hitStopLossTotal} 次。`
      );

      const rankedSystems = [...bySystem]
        .filter((s) => s.avgNetReturnPct !== null)
        .sort((a, b) => (b.avgNetReturnPct ?? -999) - (a.avgNetReturnPct ?? -999));

      if (rankedSystems.length > 0) {
        const best = rankedSystems[0];
        const worst = rankedSystems[rankedSystems.length - 1];
        conclusions.push(
          `[C] 分体系表现：最优为「${best.title}」（均净收益 ${best.avgNetReturnPct! > 0 ? "+" : ""}${best.avgNetReturnPct}%，胜率 ${best.winRatePct}%）；偏弱为「${worst.title}」（均净收益 ${worst.avgNetReturnPct! > 0 ? "+" : ""}${worst.avgNetReturnPct}%）。`
        );

        if ((best.avgNetReturnPct ?? 0) > 0) {
          suggestions.push(
            `下阶段可适度提高「${best.title}」在观察仓中的优先级，并优先筛选同时命中 2 套以上体系的跨模型共振标的。`
          );
        }
        if ((worst.avgNetReturnPct ?? 0) < 0) {
          suggestions.push(
            `「${worst.title}」本期净收益为负，建议收紧入选评分线（提高至 ≥78 分）、严控高开追买上限，并复核是否处于题材退潮期。`
          );
        }
      }

      if (hitStopLossTotal > hitTakeProfitTotal) {
        suggestions.push(
          "本期触发止损次数多于触达止盈次数，建议下阶段降低单笔仓位试错成本，并在 09:25–09:35 严格执行竞价否决清单。"
        );
      } else {
        suggestions.push(
          "继续坚持 T+1 客观复盘与不可篡改记录，待累计 ≥20 个交易日样本后再做参数微调，严防过拟合。"
        );
      }
    }
  }

  const id =
    params.periodKind === "monthly"
      ? `monthly-${targetMonth}`
      : `weekly-${range.endDate}`;

  const report: PeriodReviewReport = {
    id,
    periodKind: params.periodKind,
    periodLabel,
    startDate: range.startDate,
    endDate: range.endDate,
    generatedAt: new Date().toISOString(),
    latestMarketDate,
    scannedDaysCount: dailyFiles.length,
    scannedDates,
    totalPicks: details.length,
    verifiedT1Count: verifiedAll.length,
    pendingT1Count: pendingAll,
    untradableCount: untradableAll,
    overallWinRatePct,
    overallAvgNetReturnPct,
    hitTakeProfitTotal,
    hitStopLossTotal,
    bySystem,
    topSectorMentions,
    conclusions,
    suggestions,
    details,
    dataGaps,
  };

  let persistedToCloud = false;
  let persistedToLocal = false;
  if (params.persist !== false) {
    // 1. 优先写入 Supabase period_reviews 表
    if (isSupabaseServerPersistenceConfigured()) {
      persistedToCloud = await supabaseRestUpsert(
        "period_reviews",
        {
          review_id: report.id,
          period_kind: report.periodKind,
          period_label: report.periodLabel,
          start_date: report.startDate,
          end_date: report.endDate,
          generated_at: report.generatedAt,
          latest_market_date: /^\d{4}-\d{2}-\d{2}$/.test(report.latestMarketDate)
            ? report.latestMarketDate
            : null,
          scanned_days_count: report.scannedDaysCount,
          total_picks: report.totalPicks,
          verified_t1_count: report.verifiedT1Count,
          overall_win_rate_pct: report.overallWinRatePct,
          overall_avg_net_return_pct: report.overallAvgNetReturnPct,
          report_json: report,
          updated_at: report.generatedAt,
        },
        "review_id"
      );
    }

    // 2. 同时尽力落盘本地 JSON（追踪真实写盘结果，严禁只读盘写失败仍伪报 local_json 成功）
    try {
      await mkdir(REVIEWS_DIR, { recursive: true });
      await writeFile(
        path.join(REVIEWS_DIR, `${id}.json`),
        JSON.stringify(report, null, 2),
        "utf-8"
      );
      persistedToLocal = true;
    } catch (err) {
      if (!persistedToCloud) {
        console.error(
          `[review-engine] 复盘报告云端与本地双写均失败 (${id}):`,
          err instanceof Error ? err.message : String(err)
        );
      }
    }
  }

  return {
    ...report,
    storageBackend: persistedToCloud
      ? "supabase"
      : persistedToLocal
      ? "local_json"
      : "none",
    persistedToCloud,
    persistedToLocal,
  };
}

async function listLocalSavedReviews(): Promise<SavedReviewSummary[]> {
  try {
    const entries = await readdir(REVIEWS_DIR);
    const files = entries.filter((f) => f.endsWith(".json")).sort().reverse();
    const out: SavedReviewSummary[] = [];
    for (const f of files.slice(0, 24)) {
      try {
        const raw = await readFile(path.join(REVIEWS_DIR, f), "utf-8");
        const r = JSON.parse(raw) as PeriodReviewReport;
        out.push({
          id: r.id,
          periodKind: r.periodKind,
          periodLabel: r.periodLabel,
          generatedAt: r.generatedAt,
          scannedDaysCount: r.scannedDaysCount,
          totalPicks: r.totalPicks,
          verifiedT1Count: r.verifiedT1Count,
          overallAvgNetReturnPct: r.overallAvgNetReturnPct,
          storageBackend: "local_json",
        });
      } catch {
        continue;
      }
    }
    return out;
  } catch {
    return [];
  }
}

export async function readSavedReviewById(id: string): Promise<PeriodReviewReport | null> {
  if (!/^(weekly|monthly)-\d{4}-\d{2}(-\d{2})?$/.test(id)) return null;

  if (isSupabaseServerPersistenceConfigured()) {
    const rows = await supabaseRestSelect<SupabasePeriodReviewDetailRow>(
      "period_reviews",
      `select=report_json&review_id=eq.${encodeURIComponent(id)}&limit=1`
    );
    if (rows && rows.length > 0 && rows[0].report_json) {
      return {
        ...rows[0].report_json,
        storageBackend: "supabase",
        persistedToCloud: true,
      };
    }
  }

  try {
    const raw = await readFile(path.join(REVIEWS_DIR, `${id}.json`), "utf-8");
    const parsed = JSON.parse(raw) as PeriodReviewReport;
    return {
      ...parsed,
      storageBackend: "local_json",
    };
  } catch {
    return null;
  }
}

export async function listSavedReviews(): Promise<SavedReviewSummary[]> {
  const localReviews = await listLocalSavedReviews();

  if (!isSupabaseServerPersistenceConfigured()) {
    return localReviews;
  }

  const rows = await supabaseRestSelect<SupabasePeriodReviewSummaryRow>(
    "period_reviews",
    "select=review_id,period_kind,period_label,generated_at,scanned_days_count,total_picks,verified_t1_count,overall_avg_net_return_pct&order=generated_at.desc&limit=24"
  );

  if (!rows) {
    return localReviews;
  }

  const byId = new Map<string, SavedReviewSummary>();
  for (const r of rows) {
    const avgNum =
      r.overall_avg_net_return_pct === null || r.overall_avg_net_return_pct === undefined
        ? null
        : Number(r.overall_avg_net_return_pct);
    byId.set(r.review_id, {
      id: r.review_id,
      periodKind: r.period_kind,
      periodLabel: r.period_label,
      generatedAt: r.generated_at,
      scannedDaysCount: Number(r.scanned_days_count ?? 0),
      totalPicks: Number(r.total_picks ?? 0),
      verifiedT1Count: Number(r.verified_t1_count ?? 0),
      overallAvgNetReturnPct: Number.isFinite(avgNum) ? avgNum : null,
      storageBackend: "supabase",
    });
  }

  for (const local of localReviews) {
    if (!byId.has(local.id)) {
      byId.set(local.id, local);
    }
  }

  return Array.from(byId.values())
    .sort((a, b) => (a.generatedAt < b.generatedAt ? 1 : -1))
    .slice(0, 24);
}
