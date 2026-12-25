"use client";

import React, { useEffect, useMemo, useState } from "react";
import {
  Activity,
  AlertTriangle,
  BarChart2,
  Calculator,
  CheckCircle2,
  Clock,
  Database,
  ShieldAlert,
  Zap,
} from "lucide-react";
import {
  CHINEXT_DIMENSION_LABELS,
  CHINEXT_PATTERNS,
  CHINEXT_QUANT_PARAMS,
} from "@/lib/research/catalog";
import {
  calculateChiNextVolumePriceFactors,
  calculateNetEv,
  evaluateChiNext20cmScore,
} from "@/lib/research/scorers";
import { useResearchArchive } from "@/lib/research/archive-store";
import type {
  ChiNextDimensionScores,
  ChiNextHardGates,
  ChiNextPatternId,
  IntradayChecklistState,
} from "@/lib/research/types";
import {
  EvidenceBadge,
  FreezePredictionCard,
  GovernanceNoticeBanner,
  PoolBadge,
  ResearchSubpageHeader,
} from "./ResearchCommon";
import { SystemRecommendationsSection } from "./RecommendationPanel";
import { cn } from "@/lib/utils";

const PATTERN_IDS: ChiNextPatternId[] = ["P1", "P2", "P3", "P4", "P5", "P6"];

const HARD_GATE_LABELS: Array<{ key: keyof ChiNextHardGates; label: string }> = [
  { key: "normalTradingStatus", label: "正常创业板 20CM 标的（非 ST / 非特殊状态 / 非上市初期无涨跌幅）" },
  { key: "realPriceEvidence", label: "已核验真实未复权行情与涨停价" },
  { key: "realThemeCatalyst", label: "具备真实题材、产业或事件催化证据" },
  { key: "noMajorRisk", label: "无重大利空、减持、解禁或监管异常风险" },
  { key: "executableLiquidity", label: "排除无法合理成交的一字加速形态" },
];

interface RealPatternBacktestRow {
  pattern_id: string;
  pattern_name: string;
  window_kind: string;
  start_date: string;
  end_date: string;
  signal_count: number;
  valid_sample_count: number;
  simulated_fill_rate_pct: number | null;
  signal_success_rate_pct: number | null;
  trade_win_rate_pct: number | null;
  wilson_ci_low_pct?: number | null;
  wilson_ci_high_pct?: number | null;
  avg_win_pct: number | null;
  avg_loss_pct: number | null;
  net_payoff_ratio: number | null;
  net_ev_pct: number | null;
  max_drawdown_pct: number | null;
  tail_loss_pct: number | null;
  half_kelly_cap_pct?: number;
  geometric_equity_25pct_pos?: number;
  empirical_gate_status?: string;
}

interface RealCandidateRow {
  code: string;
  name: string;
  pattern_id: string;
  pattern_name: string;
  trade_date: string;
  close_raw: number | null;
  pct_chg: number | null;
  clv: number | null;
  gain_retention_pct: number | null;
  vol_mult_5d: number | null;
  vol_ratio_prev: number | null;
  turnover_rate_pct: number | null;
  float_market_cap_billion: number | null;
  daily_turnover_billion: number | null;
}

interface RealBacktestPayload {
  generated_at_utc: string;
  latest_trade_date: string;
  data_sources: string[];
  universe_scope: string;
  trading_days_covered: number;
  walk_forward_split: {
    train: { start: string; end: string };
    val: { start: string; end: string };
    oos: { start: string; end: string };
  };
  backtest_assumptions: {
    price_basis: string;
    entry_rule: string;
    exit_rule: string;
    round_trip_cost_pct: number;
  };
  chinext_sentiment: {
    total_chinext_active: number | null;
    up_count: number | null;
    down_count: number | null;
    up_over_10_pct_count: number | null;
    down_over_10_pct_count: number | null;
    limit_up_approx_count: number | null;
    limit_down_approx_count: number | null;
    chinext_turnover_billion: number | null;
    chinext_turnover_share_pct: number | null;
  };
  oos_backtest_by_pattern: RealPatternBacktestRow[];
  oos_v10_baseline_by_pattern?: RealPatternBacktestRow[];
  in_sample_backtest_by_pattern?: RealPatternBacktestRow[];
  full_window_backtest_by_pattern: RealPatternBacktestRow[];
  latest_day_candidates: RealCandidateRow[];
  data_gaps: string[];
}

export function ChiNext20cmSystemView() {
  const { freezeSnapshot } = useResearchArchive();

  const [patternId, setPatternId] = useState<ChiNextPatternId>("P2");
  const [realReport, setRealReport] = useState<RealBacktestPayload | null>(null);
  const [reportLoading, setReportLoading] = useState<boolean>(true);
  const [backtestView, setBacktestView] = useState<"oos" | "baseline" | "full">("oos");

  useEffect(() => {
    let cancelled = false;
    async function fetchReport() {
      try {
        const res = await fetch("/api/research/chinext-20cm", { cache: "no-store" });
        const json = (await res.json()) as { available?: boolean; data?: RealBacktestPayload };
        if (!cancelled && json.available && json.data) {
          setRealReport(json.data);
        }
      } catch {
        // 静默保持未生成状态，绝不虚构
      } finally {
        if (!cancelled) setReportLoading(false);
      }
    }
    void fetchReport();
    return () => {
      cancelled = true;
    };
  }, []);

  // 量价因子计算器输入（未复权，支持留空保持 null）
  const [preStartClose, setPreStartClose] = useState("20.00");
  const [startClose, setStartClose] = useState("24.00");
  const [highRaw, setHighRaw] = useState("24.00");
  const [lowRaw, setLowRaw] = useState("21.60");
  const [closeRaw, setCloseRaw] = useState("23.20");
  const [startVol, setStartVol] = useState("450000");
  const [avgVol5d, setAvgVol5d] = useState("180000");
  const [consolVol, setConsolVol] = useState("270000");
  const [turnoverRate, setTurnoverRate] = useState("14.5");
  const [floatCap, setFloatCap] = useState("48");
  const [totalCap, setTotalCap] = useState("62");
  const [dailyTurnover, setDailyTurnover] = useState("7.8");

  // 7 大评分维度（每项按 0–100 原始分输入，支持设为 null 测试覆盖率≥70%门槛）
  const [dims, setDims] = useState<ChiNextDimensionScores>({
    marketSentiment: 80,
    themeStatus: 82,
    launchQuality: 78,
    divergenceSupport: 85,
    activeAttack: 76,
    expectationGap: 72,
    positionRisk: 75,
  });

  const [hardGates, setHardGates] = useState<ChiNextHardGates>({
    normalTradingStatus: true,
    realPriceEvidence: true,
    realThemeCatalyst: true,
    noMajorRisk: true,
    executableLiquidity: true,
  });

  // 09:25 / 09:30 / 09:35 / 10:00 盘中确认与否决清单
  const [intraday, setIntraday] = useState<IntradayChecklistState>({
    checkpoint: "09:25",
    auctionMatchesPlan: true,
    openingLiquidityOk: true,
    activeAttackSeen: false,
    aboveVwap: false,
    brokeKeyPrice: false,
    themeLeadersStrong: true,
    supportAfterDivergence: false,
    vetoHighOpenExceeded: false,
    vetoBrokeStructure: false,
    vetoThemeCollapse: false,
    vetoDistributionVolume: false,
  });

  // 净 EV 模拟复算器（严格防止重复扣费）
  const [evWinRate, setEvWinRate] = useState("48");
  const [evAvgWin, setEvAvgWin] = useState("9.2");
  const [evAvgLoss, setEvAvgLoss] = useState("4.8");
  const [evCost, setEvCost] = useState("0.25");
  const [evCostsDeducted, setEvCostsDeducted] = useState(false);

  const toNum = (v: string): number | null => {
    const t = v.trim();
    if (!t) return null;
    const n = Number(t);
    return Number.isFinite(n) ? n : null;
  };

  const vpFactors = useMemo(
    () =>
      calculateChiNextVolumePriceFactors({
        preStartCloseRaw: toNum(preStartClose),
        startCloseRaw: toNum(startClose),
        highRaw: toNum(highRaw),
        lowRaw: toNum(lowRaw),
        closeRaw: toNum(closeRaw),
        startVolume: toNum(startVol),
        avgVolume5d: toNum(avgVol5d),
        consolidationVolume: toNum(consolVol),
        turnoverRatePct: toNum(turnoverRate),
        floatMarketCapBillion: toNum(floatCap),
        totalMarketCapBillion: toNum(totalCap),
        dailyTurnoverBillion: toNum(dailyTurnover),
      }),
    [
      preStartClose,
      startClose,
      highRaw,
      lowRaw,
      closeRaw,
      startVol,
      avgVol5d,
      consolVol,
      turnoverRate,
      floatCap,
      totalCap,
      dailyTurnover,
    ]
  );

  const scoreRes = useMemo(
    () => evaluateChiNext20cmScore(patternId, dims, hardGates),
    [patternId, dims, hardGates]
  );

  const netEv = useMemo(() => {
    const wr = toNum(evWinRate);
    const aw = toNum(evAvgWin);
    const al = toNum(evAvgLoss);
    const cost = toNum(evCost) ?? 0;
    if (wr === null || aw === null || al === null) return null;
    return calculateNetEv({
      winRate: wr / 100,
      avgWinPct: aw,
      avgLossPct: al,
      transactionCostPct: cost,
      costsAlreadyDeducted: evCostsDeducted,
    });
  }, [evWinRate, evAvgWin, evAvgLoss, evCost, evCostsDeducted]);

  const anyVetoTriggered =
    intraday.vetoHighOpenExceeded ||
    intraday.vetoBrokeStructure ||
    intraday.vetoThemeCollapse ||
    intraday.vetoDistributionVolume;

  const confirmCount = [
    intraday.auctionMatchesPlan,
    intraday.openingLiquidityOk,
    intraday.activeAttackSeen,
    intraday.aboveVwap,
    intraday.brokeKeyPrice,
    intraday.themeLeadersStrong,
    intraday.supportAfterDivergence,
  ].filter(Boolean).length;

  const currentPattern = CHINEXT_PATTERNS[patternId];

  return (
    <div className="space-y-6 px-4 py-5 md:px-6">
      <ResearchSubpageHeader systemId="chinext-20cm" />

      {/* 核心焦点：创业板 20CM 今日实时推荐标的 */}
      <SystemRecommendationsSection systemId="chinext-20cm" />

      <GovernanceNoticeBanner
        systemId="chinext-20cm"
        dataGaps={
          realReport?.data_gaps ?? [
            "全创业板盘后扫描与 120–250 日样本外回测由 scripts/pipeline/chinext_20cm_engine.py 产出",
          ]
        }
      />

      {/* 真实数据：创业板情绪快照 + 120–250 日样本外净 EV 回测 + 最新交易日形态扫描 */}
      <section className="rounded-2xl border border-emerald-200 bg-white p-5 shadow-2xs">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2 text-base font-bold text-slate-900">
            <BarChart2 className="h-5 w-5 text-emerald-700" />
            真实未复权样本外回测与最新扫描
          </div>
          <div className="flex items-center gap-2">
            {realReport ? (
              <div className="flex rounded-xl bg-slate-100 p-1 text-xs">
                <button
                  type="button"
                  onClick={() => setBacktestView("oos")}
                  className={cn(
                    "rounded-lg px-3 py-1 font-semibold transition",
                    backtestView === "oos" ? "bg-white text-emerald-700 shadow-2xs" : "text-slate-600"
                  )}
                >
                  V1.1 样本外 OOS
                </button>
                {realReport.oos_v10_baseline_by_pattern ? (
                  <button
                    type="button"
                    onClick={() => setBacktestView("baseline")}
                    className={cn(
                      "rounded-lg px-3 py-1 font-semibold transition",
                      backtestView === "baseline"
                        ? "bg-white text-amber-700 shadow-2xs"
                        : "text-slate-600"
                    )}
                  >
                    V1.0 基线 OOS 对比
                  </button>
                ) : null}
                <button
                  type="button"
                  onClick={() => setBacktestView("full")}
                  className={cn(
                    "rounded-lg px-3 py-1 font-semibold transition",
                    backtestView === "full" ? "bg-white text-blue-700 shadow-2xs" : "text-slate-600"
                  )}
                >
                  全窗口（240日）
                </button>
              </div>
            ) : null}
          </div>
        </div>

        {reportLoading ? (
          <p className="mt-3 text-sm text-slate-500">正在读取实盘回测与扫描结果...</p>
        ) : !realReport ? (
          <div className="mt-3 rounded-xl border border-dashed border-slate-200 bg-slate-50 p-4 text-sm text-slate-600">
            尚未生成真实样本外回测数据。请运行{" "}
            <code className="rounded bg-white px-2 py-0.5 font-mono text-xs">
              scripts/pipeline/chinext_20cm_engine.py --mode run
            </code>
            。
          </div>
        ) : (
          <div className="mt-4 space-y-4">
            {/* 溯源信息条 */}
            <div className="flex flex-wrap items-center gap-x-5 gap-y-1.5 rounded-xl bg-emerald-50/70 px-4 py-2.5 text-sm text-emerald-950">
              <span className="inline-flex items-center gap-1.5 font-semibold">
                <Database className="h-4 w-4 text-emerald-700" />
                最新交易日：{realReport.latest_trade_date}
              </span>
              <span>OOS：{realReport.walk_forward_split.oos.start} ~ {realReport.walk_forward_split.oos.end}</span>
              <span className="text-xs text-emerald-800">{realReport.universe_scope}</span>
            </div>

            {/* 创业板核心指标（精简为 4 个大字 KPI） */}
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              {[
                {
                  label: "活跃样本（涨 / 跌）",
                  val: `${realReport.chinext_sentiment.total_chinext_active ?? "--"}（${realReport.chinext_sentiment.up_count ?? "--"} / ${realReport.chinext_sentiment.down_count ?? "--"}）`,
                },
                {
                  label: "20CM 涨停 / 跌停",
                  val: `${realReport.chinext_sentiment.limit_up_approx_count ?? "--"} / ${realReport.chinext_sentiment.limit_down_approx_count ?? "--"}`,
                },
                {
                  label: "涨幅≥10% / 跌幅≤-10%",
                  val: `${realReport.chinext_sentiment.up_over_10_pct_count ?? "--"} / ${realReport.chinext_sentiment.down_over_10_pct_count ?? "--"}`,
                },
                {
                  label: "最新日命中形态",
                  val: `${realReport.latest_day_candidates.length} 只`,
                },
              ].map((m) => (
                <div key={m.label} className="rounded-xl border border-slate-100 bg-slate-50/70 p-3">
                  <div className="text-xs text-slate-500">{m.label}</div>
                  <div className="mt-1 text-lg font-bold text-slate-900 tabular-nums">{m.val}</div>
                </div>
              ))}
            </div>

            {/* 六大模式分口径净 EV 回测表（大字号高清晰度） */}
            <div className="overflow-x-auto">
              <table className="w-full min-w-[720px] border-collapse text-left text-sm">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50 text-xs font-semibold text-slate-600">
                    <th className="px-3 py-2.5">模式 & 实证门控</th>
                    <th className="px-3 py-2.5 text-right">信号 / 可成交</th>
                    <th className="px-3 py-2.5 text-right">胜率 (Wilson 95%CI)</th>
                    <th className="px-3 py-2.5 text-right">均盈 / 均亏</th>
                    <th className="px-3 py-2.5 text-right">扣费后净EV</th>
                    <th className="px-3 py-2.5 text-right">半凯利上限</th>
                    <th className="px-3 py-2.5 text-right">25%仓回撤 / 尾亏</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {(backtestView === "oos"
                    ? realReport.oos_backtest_by_pattern
                    : backtestView === "baseline" && realReport.oos_v10_baseline_by_pattern
                    ? realReport.oos_v10_baseline_by_pattern
                    : realReport.full_window_backtest_by_pattern
                  ).map((row) => (
                    <tr key={row.pattern_id} className="hover:bg-slate-50/80">
                      <td className="px-3 py-3 font-semibold text-slate-900">
                        <div>{row.pattern_name}</div>
                        {row.empirical_gate_status && row.empirical_gate_status !== "BASELINE" ? (
                          <span
                            className={cn(
                              "mt-0.5 inline-block rounded px-1.5 py-0.5 text-[10px] font-bold",
                              row.empirical_gate_status === "ENABLED_POSITIVE_EV"
                                ? "bg-emerald-100 text-emerald-800"
                                : row.empirical_gate_status === "DISABLED_NEGATIVE_EV"
                                ? "bg-rose-100 text-rose-800"
                                : "bg-slate-100 text-slate-600"
                            )}
                          >
                            {row.empirical_gate_status === "ENABLED_POSITIVE_EV"
                              ? "样本内正EV启用"
                              : row.empirical_gate_status === "DISABLED_NEGATIVE_EV"
                              ? "样本内负EV禁用"
                              : "小样本观察"}
                          </span>
                        ) : null}
                      </td>
                      <td className="px-3 py-3 text-right tabular-nums">
                        {row.signal_count} / {row.valid_sample_count}
                      </td>
                      <td className="px-3 py-3 text-right tabular-nums font-semibold">
                        <div>{row.trade_win_rate_pct !== null ? `${row.trade_win_rate_pct}%` : "--"}</div>
                        {row.wilson_ci_low_pct !== null &&
                        row.wilson_ci_low_pct !== undefined &&
                        row.wilson_ci_high_pct !== null &&
                        row.wilson_ci_high_pct !== undefined ? (
                          <div className="text-[10px] font-normal text-slate-500">
                            [{row.wilson_ci_low_pct}%, {row.wilson_ci_high_pct}%]
                          </div>
                        ) : null}
                      </td>
                      <td className="px-3 py-3 text-right tabular-nums">
                        {row.avg_win_pct !== null ? `+${row.avg_win_pct}%` : "--"} /{" "}
                        {row.avg_loss_pct !== null ? `-${row.avg_loss_pct}%` : "--"}
                      </td>
                      <td
                        className={cn(
                          "px-3 py-3 text-right tabular-nums text-[15px] font-extrabold",
                          row.net_ev_pct !== null && row.net_ev_pct > 0
                            ? "text-[var(--up)]"
                            : row.net_ev_pct !== null && row.net_ev_pct < 0
                            ? "text-[var(--down)]"
                            : "text-slate-400"
                        )}
                      >
                        {row.net_ev_pct !== null
                          ? `${row.net_ev_pct > 0 ? "+" : ""}${row.net_ev_pct}%`
                          : "--"}
                      </td>
                      <td className="px-3 py-3 text-right tabular-nums font-semibold text-blue-800">
                        {row.half_kelly_cap_pct !== undefined ? `${row.half_kelly_cap_pct}%` : "--"}
                      </td>
                      <td className="px-3 py-3 text-right tabular-nums text-slate-600">
                        {row.max_drawdown_pct !== null ? `${row.max_drawdown_pct}%` : "--"} /{" "}
                        {row.tail_loss_pct !== null ? `${row.tail_loss_pct}%` : "--"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {/* 最新完成交易日命中形态列表 */}
            <div className="border-t border-slate-100 pt-3">
              <div className="text-sm font-bold text-slate-900">
                最新交易日（{realReport.latest_trade_date}）纯量价形态命中（{realReport.latest_day_candidates.length} 只）
              </div>
              {realReport.latest_day_candidates.length === 0 ? (
                <p className="mt-1.5 text-sm text-slate-500">
                  当日无标的命中 P1–P6 硬形态条件（允许空仓观察）。
                </p>
              ) : (
                <div className="mt-2.5 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                  {realReport.latest_day_candidates.slice(0, 12).map((c) => (
                    <div
                      key={`${c.code}-${c.pattern_id}`}
                      className="rounded-xl border border-slate-200 bg-slate-50/70 p-3.5 text-sm"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div>
                          <span className="text-base font-bold text-slate-900">{c.name}</span>
                          <span className="ml-1.5 font-mono text-xs text-slate-500">{c.code}</span>
                        </div>
                        <span className="rounded-md bg-amber-100 px-2 py-0.5 text-xs font-bold text-amber-800">
                          {c.pattern_id}
                        </span>
                      </div>
                      <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-slate-700 tabular-nums">
                        <span>收盘 <strong>¥{c.close_raw ?? "--"}</strong></span>
                        <span
                          className={cn(
                            "font-bold",
                            c.pct_chg !== null && c.pct_chg > 0 ? "text-[var(--up)]" : "text-[var(--down)]"
                          )}
                        >
                          {c.pct_chg !== null ? `${c.pct_chg > 0 ? "+" : ""}${c.pct_chg}%` : "--"}
                        </span>
                        <span>CLV {c.clv !== null ? c.clv.toFixed(2) : "--"}</span>
                        <span>保留率 {c.gain_retention_pct !== null ? `${c.gain_retention_pct}%` : "--"}</span>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}
      </section>

      {/* 六大核心交易模式 + 量价因子 + 盘中确认 + 手工归档（默认折叠，突出推荐与回测实证） */}
      <details className="rounded-2xl border border-slate-200 bg-white p-4 shadow-2xs">
        <summary className="flex cursor-pointer list-none items-center justify-between text-base font-bold text-slate-900">
          <span>高级量化工具：P1–P6 规则权重、CLV 量价计算器、09:25 盘中确认与净 EV 复算</span>
          <span className="text-xs font-semibold text-blue-700">展开工具 ▾</span>
        </summary>
        <div className="mt-4 space-y-4">
      <section className="rounded-xl border border-slate-200 bg-white p-4 shadow-2xs">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 text-sm font-bold text-slate-900">
            <Zap className="h-4 w-4 text-amber-600" />
            六大创业板 20CM 核心交易模式（D0 / D1 / D2）
          </div>
          <span className="text-[11px] text-slate-500">
            入选线 ≥ 75 分 · 因子覆盖率 ≥ 70% · 硬门槛一票否决
          </span>
        </div>

        <div className="mt-2.5 grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
          {PATTERN_IDS.map((pid) => {
            const p = CHINEXT_PATTERNS[pid];
            return (
              <button
                key={pid}
                type="button"
                onClick={() => setPatternId(pid)}
                className={cn(
                  "rounded-lg border p-3 text-left transition",
                  patternId === pid
                    ? "border-amber-500 bg-amber-50/70 ring-1 ring-amber-500"
                    : "border-slate-200 hover:bg-slate-50"
                )}
              >
                <div className="flex items-center justify-between">
                  <span className="text-xs font-bold text-slate-900">{p.name}</span>
                  <span className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[10px] text-slate-600">
                    {pid}
                  </span>
                </div>
                <div className="mt-1 text-[11px] font-medium text-amber-800">{p.timeline}</div>
                <p className="mt-1 text-[11px] text-slate-600">{p.keyFocus}</p>
              </button>
            );
          })}
        </div>

        {/* 初始量化偏好参考条 */}
        <div className="mt-3 flex flex-wrap gap-1.5 border-t border-slate-100 pt-2.5">
          {CHINEXT_QUANT_PARAMS.map((q) => (
            <span
              key={q.label}
              className="rounded-md border border-slate-200 bg-slate-50 px-2 py-0.5 text-[10px] text-slate-600"
            >
              <strong className="text-slate-800">{q.label}：</strong>
              {q.range}
            </span>
          ))}
        </div>
      </section>

      {/* 量价结构因子计算器（[C] 严格空值保留） */}
      <section className="rounded-xl border border-slate-200 bg-white p-4 shadow-2xs">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 text-sm font-bold text-slate-900">
            <Activity className="h-4 w-4 text-amber-600" />
            未复权量价结构计算器（CLV、启动涨幅保留率、量比）
          </div>
          <EvidenceBadge tag="C" />
        </div>
        <p className="mt-1 text-[11px] text-slate-500">
          CLV = (收盘 - 最低) / (最高 - 最低)；涨幅保留率 = 整理日累计涨幅 / 启动日涨幅。价格区间为 0 或分母无效时严格保留缺失（--），绝不强行补零。
        </p>

        <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-6">
          {[
            { label: "启动前收盘(未复权)", val: preStartClose, set: setPreStartClose },
            { label: "启动日D0收盘", val: startClose, set: setStartClose },
            { label: "当日最高价", val: highRaw, set: setHighRaw },
            { label: "当日最低价", val: lowRaw, set: setLowRaw },
            { label: "当日收盘价", val: closeRaw, set: setCloseRaw },
            { label: "换手率(%)", val: turnoverRate, set: setTurnoverRate },
            { label: "启动日成交量", val: startVol, set: setStartVol },
            { label: "近5日均量", val: avgVol5d, set: setAvgVol5d },
            { label: "整理日成交量", val: consolVol, set: setConsolVol },
            { label: "流通市值(亿)", val: floatCap, set: setFloatCap },
            { label: "总市值(亿)", val: totalCap, set: setTotalCap },
            { label: "日成交额(亿)", val: dailyTurnover, set: setDailyTurnover },
          ].map((f) => (
            <div key={f.label}>
              <label className="block text-[10px] font-medium text-slate-600">{f.label}</label>
              <input
                type="number"
                step="0.01"
                value={f.val}
                onChange={(e) => f.set(e.target.value)}
                className="mt-0.5 w-full rounded-lg border border-slate-200 px-2 py-1 text-xs tabular-nums"
              />
            </div>
          ))}
        </div>

        <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6 rounded-lg bg-amber-50/50 p-3 text-xs">
          <div>
            <div className="text-[10px] text-slate-500">收盘位置系数 CLV</div>
            <div className="font-bold text-slate-900 tabular-nums">
              {vpFactors.clv !== null ? vpFactors.clv.toFixed(2) : "--"}
            </div>
          </div>
          <div>
            <div className="text-[10px] text-slate-500">高点至收盘回撤</div>
            <div className="font-bold text-slate-900 tabular-nums">
              {vpFactors.pullbackFromHighPct !== null ? `${vpFactors.pullbackFromHighPct}%` : "--"}
            </div>
          </div>
          <div>
            <div className="text-[10px] text-slate-500">启动日涨幅</div>
            <div className="font-bold text-[var(--up)] tabular-nums">
              {vpFactors.startGainPct !== null ? `+${vpFactors.startGainPct}%` : "--"}
            </div>
          </div>
          <div>
            <div className="text-[10px] text-slate-500">启动涨幅保留率</div>
            <div className="font-bold text-amber-800 tabular-nums">
              {vpFactors.gainRetentionPct !== null ? `${vpFactors.gainRetentionPct}%` : "--"}
            </div>
          </div>
          <div>
            <div className="text-[10px] text-slate-500">启动放量倍数</div>
            <div className="font-bold text-slate-900 tabular-nums">
              {vpFactors.startVolumeMultiple !== null ? `${vpFactors.startVolumeMultiple}x` : "--"}
            </div>
          </div>
          <div>
            <div className="text-[10px] text-slate-500">整理/启动量比</div>
            <div className="font-bold text-slate-900 tabular-nums">
              {vpFactors.consolidationVolRatio !== null ? `${vpFactors.consolidationVolRatio}x` : "--"}
            </div>
          </div>
        </div>

        <div className="mt-2.5 flex flex-wrap gap-1.5">
          {vpFactors.preferenceChecks.map((c) => (
            <span
              key={c.label}
              className={cn(
                "rounded-full border px-2 py-0.5 text-[10px] font-medium",
                c.inRange === true
                  ? "border-emerald-200 bg-emerald-50 text-emerald-700"
                  : c.inRange === false
                  ? "border-amber-200 bg-amber-50 text-amber-800"
                  : "border-slate-200 bg-slate-50 text-slate-500"
              )}
            >
              {c.label}: {c.valueLabel}（参考 {c.targetLabel}）
            </span>
          ))}
        </div>
      </section>

      {/* 七大评分维度（按选中模式动态应用权重） + 硬门槛 */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <section className="rounded-xl border border-slate-200 bg-white p-4 shadow-2xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-bold text-slate-900">
                {currentPattern.name} · 7 维加权评分
              </h3>
              <p className="text-[11px] text-slate-500">
                因子覆盖率：{(scoreRes.factorCoverage * 100).toFixed(0)}%（需 ≥ 70%） · 入选线：75 分
              </p>
            </div>
            <div className="flex items-center gap-2">
              <span className="text-lg font-extrabold text-amber-700 tabular-nums">
                {scoreRes.totalScore ?? "--"} / 100
              </span>
              <PoolBadge pool={scoreRes.suggestedPool} />
            </div>
          </div>

          <div className="mt-3 space-y-2">
            {(Object.keys(currentPattern.weights) as Array<keyof ChiNextDimensionScores>).map(
              (k) => {
                const weight = currentPattern.weights[k];
                const val = dims[k];
                const isMissing = val === null;
                return (
                  <div
                    key={k}
                    className="rounded-lg border border-slate-100 bg-slate-50/70 px-3 py-2"
                  >
                    <div className="flex items-center justify-between text-xs">
                      <div className="flex items-center gap-2">
                        <span className="font-semibold text-slate-800">
                          {CHINEXT_DIMENSION_LABELS[k]}
                        </span>
                        <span className="rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-bold text-amber-800">
                          权重 {weight}%
                        </span>
                      </div>
                      <div className="flex items-center gap-2">
                        <label className="inline-flex items-center gap-1 text-[10px] text-slate-500 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={isMissing}
                            onChange={(e) =>
                              setDims((p) => ({ ...p, [k]: e.target.checked ? null : 75 }))
                            }
                          />
                          缺失(null)
                        </label>
                        <span className="w-12 text-right font-bold tabular-nums text-slate-900">
                          {isMissing ? "--" : `${val}分`}
                        </span>
                      </div>
                    </div>
                    {!isMissing ? (
                      <input
                        type="range"
                        min={0}
                        max={100}
                        value={val}
                        onChange={(e) =>
                          setDims((p) => ({ ...p, [k]: Number(e.target.value) }))
                        }
                        className="mt-1.5 w-full accent-amber-600"
                      />
                    ) : null}
                  </div>
                );
              }
            )}
          </div>

          <div className="mt-3 border-t border-slate-100 pt-3">
            <div className="text-xs font-bold text-slate-900">硬门槛校验（任一未通过不得入正式池）</div>
            <div className="mt-1.5 space-y-1.5">
              {HARD_GATE_LABELS.map((g) => (
                <label
                  key={g.key}
                  className="flex items-center gap-2 text-xs text-slate-700 cursor-pointer"
                >
                  <input
                    type="checkbox"
                    checked={hardGates[g.key]}
                    onChange={(e) =>
                      setHardGates((p) => ({ ...p, [g.key]: e.target.checked }))
                    }
                  />
                  <span>{g.label}</span>
                </label>
              ))}
            </div>
            {scoreRes.eliminationReasons.length > 0 ? (
              <div className="mt-2.5 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800">
                <AlertTriangle className="mr-1 inline h-3.5 w-3.5 text-rose-600" />
                {scoreRes.eliminationReasons.join("；")}
              </div>
            ) : null}
          </div>
        </section>

        {/* 右侧：09:25–10:00 盘中确认与否决清单 + 净 EV 复算器 */}
        <div className="space-y-4">
          <section className="rounded-xl border border-slate-200 bg-white p-4 shadow-2xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 text-sm font-bold text-slate-900">
                <Clock className="h-4 w-4 text-blue-700" />
                交易确认与否决核验（09:25 / 09:30 / 09:35 / 10:00）
              </div>
              <div className="flex gap-1">
                {(["09:25", "09:30", "09:35", "10:00"] as const).map((t) => (
                  <button
                    key={t}
                    type="button"
                    onClick={() => setIntraday((p) => ({ ...p, checkpoint: t }))}
                    className={cn(
                      "rounded px-2 py-0.5 font-mono text-[11px] font-semibold",
                      intraday.checkpoint === t
                        ? "bg-blue-700 text-white"
                        : "bg-slate-100 text-slate-600"
                    )}
                  >
                    {t}
                  </button>
                ))}
              </div>
            </div>

            <div className="mt-3 grid grid-cols-1 gap-1.5 text-xs">
              {[
                { key: "auctionMatchesPlan", label: "1. 集合竞价符合事前预期" },
                { key: "openingLiquidityOk", label: "2. 开盘成交具备流动性（非一字不可成交）" },
                { key: "activeAttackSeen", label: "3. 盘中出现主动进攻买盘" },
                { key: "aboveVwap", label: "4. 站稳分时均价线（VWAP）上方" },
                { key: "brokeKeyPrice", label: "5. 突破关键价格/前高压力位" },
                { key: "themeLeadersStrong", label: "6. 同题材前排同步走强" },
                { key: "supportAfterDivergence", label: "7. 分歧后存在有效承接" },
              ].map((item) => {
                const k = item.key as keyof IntradayChecklistState;
                return (
                  <label key={item.key} className="flex items-center gap-2 text-slate-700 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={Boolean(intraday[k])}
                      onChange={(e) => setIntraday((p) => ({ ...p, [k]: e.target.checked }))}
                    />
                    <span>{item.label}</span>
                  </label>
                );
              })}
            </div>

            <div className="mt-3 border-t border-slate-100 pt-2.5">
              <div className="flex items-center gap-1 text-xs font-bold text-rose-700">
                <ShieldAlert className="h-3.5 w-3.5" />
                一票取消/降级触发项
              </div>
              <div className="mt-1.5 grid grid-cols-1 gap-1 text-xs sm:grid-cols-2">
                {[
                  { key: "vetoHighOpenExceeded", label: "高开超过最高接受价" },
                  { key: "vetoBrokeStructure", label: "跌破关键上涨结构" },
                  { key: "vetoThemeCollapse", label: "题材集体失守退潮" },
                  { key: "vetoDistributionVolume", label: "放量派发 / 重大利空" },
                ].map((v) => {
                  const k = v.key as keyof IntradayChecklistState;
                  return (
                    <label key={v.key} className="flex items-center gap-1.5 text-rose-800 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={Boolean(intraday[k])}
                        onChange={(e) => setIntraday((p) => ({ ...p, [k]: e.target.checked }))}
                      />
                      <span>{v.label}</span>
                    </label>
                  );
                })}
              </div>

              <div
                className={cn(
                  "mt-2.5 flex items-center gap-1.5 rounded-lg px-3 py-2 text-xs font-semibold",
                  anyVetoTriggered
                    ? "bg-rose-50 text-rose-800 border border-rose-200"
                    : confirmCount >= 4
                    ? "bg-emerald-50 text-emerald-800 border border-emerald-200"
                    : "bg-slate-50 text-slate-700 border border-slate-200"
                )}
              >
                {anyVetoTriggered ? (
                  <>
                    <AlertTriangle className="h-4 w-4 text-rose-600" />
                    触发否决项：建议立即取消本次计划或降级观察
                  </>
                ) : (
                  <>
                    <CheckCircle2 className="h-4 w-4 text-emerald-600" />
                    时点 {intraday.checkpoint} 已确认 {confirmCount}/7 项（遵守 T+1，不追超上限）
                  </>
                )}
              </div>
            </div>
          </section>

          {/* 净 EV 复算验证器 */}
          <section className="rounded-xl border border-slate-200 bg-white p-4 shadow-2xs">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 text-sm font-bold text-slate-900">
                <Calculator className="h-4 w-4 text-amber-600" />
                样本外净期望收益（Net EV）复算器
              </div>
              <EvidenceBadge tag="C" />
            </div>
            <p className="mt-1 text-[11px] text-slate-500">
              净 EV = 胜率 × 平均盈利 - 亏损率 × 平均亏损 - 交易成本（盈利与亏损若已扣费则不重复扣除）。
            </p>
            <div className="mt-2.5 grid grid-cols-2 gap-2 sm:grid-cols-4">
              <div>
                <label className="text-[10px] text-slate-500">交易胜率(%)</label>
                <input
                  type="number"
                  step="0.5"
                  value={evWinRate}
                  onChange={(e) => setEvWinRate(e.target.value)}
                  className="mt-0.5 w-full rounded border border-slate-200 px-2 py-1 text-xs tabular-nums"
                />
              </div>
              <div>
                <label className="text-[10px] text-slate-500">平均盈利(%)</label>
                <input
                  type="number"
                  step="0.1"
                  value={evAvgWin}
                  onChange={(e) => setEvAvgWin(e.target.value)}
                  className="mt-0.5 w-full rounded border border-slate-200 px-2 py-1 text-xs tabular-nums"
                />
              </div>
              <div>
                <label className="text-[10px] text-slate-500">平均亏损(%)</label>
                <input
                  type="number"
                  step="0.1"
                  value={evAvgLoss}
                  onChange={(e) => setEvAvgLoss(e.target.value)}
                  className="mt-0.5 w-full rounded border border-slate-200 px-2 py-1 text-xs tabular-nums"
                />
              </div>
              <div>
                <label className="text-[10px] text-slate-500">双边成本+滑点(%)</label>
                <input
                  type="number"
                  step="0.05"
                  value={evCost}
                  onChange={(e) => setEvCost(e.target.value)}
                  className="mt-0.5 w-full rounded border border-slate-200 px-2 py-1 text-xs tabular-nums"
                />
              </div>
            </div>
            <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2">
              <label className="inline-flex items-center gap-1.5 text-[11px] text-slate-600 cursor-pointer">
                <input
                  type="checkbox"
                  checked={evCostsDeducted}
                  onChange={(e) => setEvCostsDeducted(e.target.checked)}
                />
                平均盈亏已扣除交易成本（防止重复扣费）
              </label>
              <div className="text-sm font-extrabold tabular-nums">
                单笔净 EV：
                <span
                  className={cn(
                    netEv !== null && netEv > 0
                      ? "text-[var(--up)]"
                      : netEv !== null && netEv < 0
                      ? "text-[var(--down)]"
                      : "text-slate-600"
                  )}
                >
                  {netEv !== null ? `${netEv > 0 ? "+" : ""}${netEv}%` : "--"}
                </span>
              </div>
            </div>
          </section>
        </div>
      </div>

      <FreezePredictionCard
        systemId="chinext-20cm"
        modelOrPattern={`${currentPattern.name}（CLV:${vpFactors.clv ?? "--"} / 保留率:${vpFactors.gainRetentionPct ?? "--"}%）`}
        initialScore={scoreRes.totalScore}
        suggestedPool={scoreRes.suggestedPool}
        defaultHoldDays="1–5 个交易日（遵守 T+1）"
        onFreeze={freezeSnapshot}
      />
        </div>
      </details>
    </div>
  );
}
