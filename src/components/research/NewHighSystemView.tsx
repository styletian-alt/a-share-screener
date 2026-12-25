"use client";

import React, { useEffect, useState } from "react";
import Link from "next/link";
import {
  Activity,
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  ExternalLink,
  Flame,
  Info,
  Layers,
  Loader2,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  TrendingUp,
  XCircle,
} from "lucide-react";
import type {
  BacktestAuditMetrics,
  LiveNewHighSignalCard,
  NewHighAuditReport,
  PlanAuditBundle,
} from "@/lib/research/new-high-engine";
import { cn } from "@/lib/utils";

type SignalTab = "plan2" | "plan3" | "near_miss" | "vetoed";
type HorizonMode = "strict_t1o" | "template_t0c";
type ClipMode = "unclipped" | "clipped_6pct";

function fmtBeijingTime(iso: string): string {
  try {
    return new Intl.DateTimeFormat("zh-CN", {
      timeZone: "Asia/Shanghai",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    }).format(new Date(iso));
  } catch {
    return iso;
  }
}

function fmtPct(v: number | null | undefined, digits = 2): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "--";
  return `${v > 0 ? "+" : ""}${(v * 100).toFixed(digits)}%`;
}

function fmtDirectPct(v: number | null | undefined, digits = 2): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "--";
  return `${v > 0 ? "+" : ""}${v.toFixed(digits)}%`;
}

function pickMetrics(
  bundle: PlanAuditBundle,
  horizon: HorizonMode,
  clip: ClipMode
): BacktestAuditMetrics {
  if (horizon === "strict_t1o") {
    return clip === "clipped_6pct" ? bundle.strictT1oClipped : bundle.strictT1oUnclipped;
  }
  return clip === "clipped_6pct" ? bundle.templateT0cClipped : bundle.templateT0cUnclipped;
}

function AuditMetricCard({
  title,
  subtitle,
  metrics,
}: {
  title: string;
  subtitle: string;
  metrics: BacktestAuditMetrics;
}) {
  const isPass = metrics.passMultipleTestingHurdle285;
  const isInsufficient = metrics.status === "INSUFFICIENT_SAMPLES";

  return (
    <div
      className={cn(
        "rounded-2xl border bg-white p-4 shadow-2xs",
        isPass
          ? "border-emerald-200"
          : isInsufficient
          ? "border-amber-200"
          : "border-rose-200"
      )}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h3 className="text-base font-bold text-slate-900">{title}</h3>
          <p className="mt-0.5 text-xs text-slate-500">{subtitle}</p>
        </div>

        <span
          className={cn(
            "inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-xs font-bold",
            isPass
              ? "bg-emerald-50 text-emerald-700 border border-emerald-200"
              : isInsufficient
              ? "bg-amber-50 text-amber-800 border border-amber-200"
              : "bg-rose-50 text-rose-700 border border-rose-200"
          )}
        >
          {isPass ? (
            <>
              <CheckCircle2 className="h-3.5 w-3.5" />
              通过 t &gt; 2.85 检验
            </>
          ) : isInsufficient ? (
            <>
              <AlertTriangle className="h-3.5 w-3.5" />
              样本不足（N={metrics.nTrades} &lt; 30）
            </>
          ) : (
            <>
              <XCircle className="h-3.5 w-3.5" />
              未通过多重检验门槛
            </>
          )}
        </span>
      </div>

      <div className="mt-3 grid grid-cols-2 gap-2.5 sm:grid-cols-4 tabular-nums">
        <div className="rounded-xl bg-slate-50 p-2.5">
          <div className="text-[11px] font-medium text-slate-500">单笔净期望 EV</div>
          <div
            className={cn(
              "mt-0.5 text-base font-extrabold",
              metrics.netEvPerTrade === null
                ? "text-slate-400"
                : metrics.netEvPerTrade > 0
                ? "text-[var(--up)]"
                : "text-[var(--down)]"
            )}
          >
            {fmtPct(metrics.netEvPerTrade, 3)}
          </div>
        </div>

        <div className="rounded-xl bg-slate-50 p-2.5">
          <div className="text-[11px] font-medium text-slate-500">单样本 t 值 / p 值</div>
          <div
            className={cn(
              "mt-0.5 text-base font-extrabold",
              metrics.tStat !== null && metrics.tStat > 2.85
                ? "text-emerald-700"
                : "text-slate-900"
            )}
          >
            {metrics.tStat !== null ? metrics.tStat.toFixed(3) : "--"}
            <span className="ml-1 text-[11px] font-normal text-slate-500">
              (p={metrics.pVal !== null ? metrics.pVal.toFixed(4) : "--"})
            </span>
          </div>
        </div>

        <div className="rounded-xl bg-slate-50 p-2.5">
          <div className="text-[11px] font-medium text-slate-500">有效样本 / 胜率</div>
          <div className="mt-0.5 text-base font-extrabold text-slate-900">
            {metrics.nTrades} 笔
            <span className="ml-1.5 text-xs font-semibold text-slate-600">
              {metrics.winRate !== null ? `${(metrics.winRate * 100).toFixed(1)}%` : "--"}
            </span>
          </div>
        </div>

        <div className="rounded-xl bg-slate-50 p-2.5">
          <div className="text-[11px] font-medium text-slate-500">盈亏比 / 单笔最差</div>
          <div className="mt-0.5 text-base font-extrabold text-slate-900">
            {metrics.profitLossRatio !== null ? `${metrics.profitLossRatio.toFixed(2)}x` : "--"}
            <span className="ml-1.5 text-xs font-semibold text-[var(--down)]">
              {fmtPct(metrics.maxDrawdownSingle, 1)}
            </span>
          </div>
        </div>
      </div>

      <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500 tabular-nums">
        <span>
          均盈 {fmtPct(metrics.avgGain, 2)} · 均亏{" "}
          {metrics.avgLoss !== null ? `-${(metrics.avgLoss * 100).toFixed(2)}%` : "--"} · 摩擦扣除{" "}
          {(metrics.frictionCost * 100).toFixed(2)}%
        </span>
        {metrics.excludeUntradableT1 ? (
          <span>已剔除 T+1 一字涨停不可买：{metrics.excludedUntradableCount} 笔</span>
        ) : (
          <span>
            {metrics.clipStopLoss !== null
              ? `日线近似止损截断：${(metrics.clipStopLoss * 100).toFixed(0)}%`
              : "未做日线止损截断（完整保留隔夜跳空风险）"}
          </span>
        )}
      </div>
    </div>
  );
}

function SignalCard({ card }: { card: LiveNewHighSignalCard }) {
  const isVetoed = card.poolStatus === "risk_vetoed";
  const isNearMiss = card.poolStatus === "near_miss_no_resonance";

  return (
    <article
      className={cn(
        "rounded-2xl border bg-white p-4 shadow-2xs transition",
        isVetoed
          ? "border-rose-300 bg-rose-50/30"
          : isNearMiss
          ? "border-amber-200"
          : "border-slate-200 hover:border-blue-300"
      )}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-lg font-bold text-slate-900">{card.name}</span>
          <span className="font-mono text-xs text-slate-500">{card.code}</span>
          <span className="rounded-md border border-blue-200 bg-blue-50 px-2 py-0.5 text-xs font-semibold text-blue-800">
            {card.boardLabel}
          </span>
          <span className="rounded-md bg-slate-100 px-2 py-0.5 text-xs font-semibold text-slate-700">
            {card.industry}（10日新高 {card.industryNewHigh10dCount} 家）
          </span>
          <span
            className={cn(
              "rounded-full px-2.5 py-0.5 text-[11px] font-bold",
              card.plan === "both"
                ? "bg-purple-700 text-white"
                : card.plan === "plan2"
                ? "bg-blue-700 text-white"
                : "bg-indigo-700 text-white"
            )}
          >
            {card.plan === "both"
              ? "方案二+三双命中"
              : card.plan === "plan2"
              ? "方案二 · 波动压缩特质新高"
              : "方案三 · 二阶新高反包"}
          </span>
        </div>

        <div className="flex items-baseline gap-2.5 tabular-nums">
          <span className="text-xl font-extrabold text-slate-900">
            ¥{card.close.toFixed(2)}
          </span>
          <span
            className={cn(
              "text-sm font-bold",
              card.pctChgPct > 0
                ? "text-[var(--up)]"
                : card.pctChgPct < 0
                ? "text-[var(--down)]"
                : "text-slate-600"
            )}
          >
            {fmtDirectPct(card.pctChgPct)}
          </span>
        </div>
      </div>

      {/* 3/7/10日新高状态 + P0-1 风控核验透明标签 */}
      <div className="mt-2.5 flex flex-wrap items-center gap-1.5 text-[11px]">
        {card.isNewHigh3d ? (
          <span className="rounded-md bg-emerald-50 px-2 py-0.5 font-semibold text-emerald-700 border border-emerald-200">
            3日新高
          </span>
        ) : null}
        {card.isNewHigh7d ? (
          <span className="rounded-md bg-emerald-50 px-2 py-0.5 font-semibold text-emerald-700 border border-emerald-200">
            7日新高
          </span>
        ) : null}
        {card.isNewHigh10d ? (
          <span className="rounded-md bg-emerald-600 px-2 py-0.5 font-bold text-white">
            10日新高
          </span>
        ) : null}

        {card.riskStatus === "verified_clean" ? (
          <span className="inline-flex items-center gap-1 rounded-md border border-emerald-200 bg-emerald-50 px-2 py-0.5 font-semibold text-emerald-800">
            <ShieldCheck className="h-3 w-3" />
            P0-1 30日法定公告已核验无雷（{fmtBeijingTime(card.riskCheckedAt)}）
          </span>
        ) : (
          <span className="inline-flex items-center gap-1 rounded-md border border-rose-300 bg-rose-100 px-2 py-0.5 font-bold text-rose-800">
            <ShieldAlert className="h-3 w-3" />
            {card.riskStatus === "source_unavailable"
              ? "Fail-Closed 拦截：公告风控源不可用"
              : "一票否决拦截：命中30日法定公告风险"}
          </span>
        )}
      </div>

      {/* 核心量化指标网格 */}
      <div className="mt-3 grid grid-cols-2 gap-2 rounded-xl bg-slate-50 p-3 text-xs sm:grid-cols-4 lg:grid-cols-6 tabular-nums">
        <div>
          <span className="text-slate-500">ATR3/ATR10</span>
          <div className="font-bold text-slate-900">
            {card.atrCompressionRatio !== null ? card.atrCompressionRatio.toFixed(3) : "--"}
          </div>
        </div>
        <div>
          <span className="text-slate-500">3日隔夜溢价</span>
          <div
            className={cn(
              "font-bold",
              card.overnight3dSumPct > 0 ? "text-[var(--up)]" : "text-slate-900"
            )}
          >
            {fmtDirectPct(card.overnight3dSumPct)}
          </div>
        </div>
        <div>
          <span className="text-slate-500">日内对数收益</span>
          <div className="font-bold text-slate-900">{fmtDirectPct(card.intradayRetPct)}</div>
        </div>
        <div>
          <span className="text-slate-500">10日行业超额</span>
          <div
            className={cn(
              "font-bold",
              (card.excessRet10dPct ?? 0) > 0 ? "text-[var(--up)]" : "text-slate-900"
            )}
          >
            {fmtDirectPct(card.excessRet10dPct)}
          </div>
        </div>
        <div>
          <span className="text-slate-500">5日量比 / 换手</span>
          <div className="font-bold text-slate-900">
            {card.volumeRatio5d !== null ? `${card.volumeRatio5d.toFixed(2)}x` : "--"} /{" "}
            {card.turnoverRatePct.toFixed(1)}%
          </div>
        </div>
        <div>
          <span className="text-slate-500">成交额 / 流通市值</span>
          <div className="font-bold text-slate-900">
            {card.amountBillion.toFixed(2)}亿 / {card.circMvBillion.toFixed(0)}亿
          </div>
        </div>
      </div>

      {/* 触发逻辑清单 */}
      <ul className="mt-2.5 space-y-1 text-xs leading-relaxed text-slate-700">
        {card.triggerReasons.map((reason, idx) => (
          <li key={idx} className="flex items-start gap-1.5">
            <span className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-blue-600" />
            <span>{reason}</span>
          </li>
        ))}
      </ul>

      {/* 拦截原因与法定公告原文 */}
      {card.failClosedReason ? (
        <div className="mt-3 rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-900">
          <div className="font-bold">{card.failClosedReason}</div>
          {card.riskEvents.length > 0 ? (
            <div className="mt-1.5 space-y-1">
              {card.riskEvents.slice(0, 3).map((ev, i) => (
                <div key={i} className="flex flex-wrap items-center justify-between gap-2">
                  <span>
                    [{ev.announcementDate}] {ev.title}
                  </span>
                  {ev.pdfUrl ? (
                    <a
                      href={ev.pdfUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-0.5 font-semibold text-rose-700 hover:underline shrink-0"
                    >
                      核验公告原文
                      <ExternalLink className="h-3 w-3" />
                    </a>
                  ) : null}
                </div>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}
    </article>
  );
}

export function NewHighSystemView() {
  const [data, setData] = useState<NewHighAuditReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [horizonMode, setHorizonMode] = useState<HorizonMode>("strict_t1o");
  const [clipMode, setClipMode] = useState<ClipMode>("unclipped");
  const [activeTab, setActiveTab] = useState<SignalTab>("plan2");

  useEffect(() => {
    let cancelled = false;
    fetch("/api/research/new-high", { cache: "no-store" })
      .then(async (res) => {
        const json = (await res.json()) as NewHighAuditReport & { error?: string };
        if (!res.ok || json.error) {
          throw new Error(json.error || `HTTP ${res.status}`);
        }
        return json;
      })
      .then((report) => {
        if (!cancelled) {
          setData(report);
          setError(null);
          if (
            report.formalPlan2Signals.length === 0 &&
            report.formalPlan3Signals.length > 0
          ) {
            setActiveTab("plan3");
          } else if (
            report.formalPlan2Signals.length === 0 &&
            report.formalPlan3Signals.length === 0 &&
            report.nearMissSingleStockSignals.length > 0
          ) {
            setActiveTab("near_miss");
          }
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : "加载新高异构审计模块失败");
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const handleForceRefresh = async () => {
    setRefreshing(true);
    setError(null);
    try {
      const res = await fetch("/api/research/new-high?force=true", {
        cache: "no-store",
      });
      const json = (await res.json()) as NewHighAuditReport & { error?: string };
      if (!res.ok || json.error) {
        throw new Error(json.error || `HTTP ${res.status}`);
      }
      setData(json);
    } catch (err) {
      setError(err instanceof Error ? err.message : "重扫失败");
    } finally {
      setRefreshing(false);
    }
  };

  const plan2Metrics = data
    ? pickMetrics(data.backtestAudit.plan2, horizonMode, clipMode)
    : null;
  const plan3Metrics = data
    ? pickMetrics(data.backtestAudit.plan3, horizonMode, clipMode)
    : null;

  const activeCards: LiveNewHighSignalCard[] = (() => {
    if (!data) return [];
    if (activeTab === "plan2") return data.formalPlan2Signals;
    if (activeTab === "plan3") return data.formalPlan3Signals;
    if (activeTab === "near_miss") return data.nearMissSingleStockSignals;
    return data.riskVetoedSignals;
  })();

  return (
    <div className="space-y-6 px-4 py-5 md:px-6">
      {/* 顶栏 */}
      <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
        <div>
          <div className="flex items-center gap-2 text-xs font-semibold text-blue-700">
            <Link
              href="/research"
              className="inline-flex items-center gap-1 rounded-lg px-2 py-1 transition hover:bg-blue-50"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              返回四大投研总览
            </Link>
            <span className="text-slate-300">/</span>
            <span>独立量化模块</span>
          </div>
          <h1 className="mt-1 text-2xl font-bold tracking-tight text-slate-900">
            3/7/10日新高异构选股 &amp; T+1 净期望审计
          </h1>
          <p className="mt-1 text-sm text-slate-600">
            严格执行<strong>方案二（隔夜强势×波动压缩×特质新高）</strong>与
            <strong>方案三（二阶新高唤醒→缩量洗盘→反包穿透）</strong>，强制校验同官方细分行业10日新高 ≥ 3 家共振、P0-1 Fail-Closed 30日法定公告排雷，以及扣除 25bps 真实摩擦后的{" "}
            <code className="rounded bg-slate-100 px-1 py-0.5 text-xs">t &gt; 2.85</code>{" "}
            多重检验门槛。
          </p>
        </div>

        <button
          type="button"
          onClick={() => void handleForceRefresh()}
          disabled={loading || refreshing}
          className="inline-flex items-center justify-center gap-1.5 self-start rounded-xl bg-blue-700 px-4 py-2.5 text-sm font-semibold text-white shadow-xs transition hover:bg-blue-800 disabled:opacity-60 lg:self-center"
        >
          {refreshing ? (
            <Loader2 className="h-4 w-4 animate-spin" />
          ) : (
            <RefreshCw className="h-4 w-4" />
          )}
          {refreshing ? "全市场重扫中…" : "强制实时重扫"}
        </button>
      </div>

      {/* 加载态 */}
      {loading ? (
        <div className="flex flex-col items-center justify-center rounded-2xl border border-slate-200 bg-white py-16 text-center shadow-2xs">
          <Loader2 className="h-8 w-8 animate-spin text-blue-700" />
          <p className="mt-3 text-sm font-semibold text-slate-800">
            正在扫描全市场 5,225 股实时快照、拉取前复权 105 日 K 线面板并执行 P0-1 法定公告排雷…
          </p>
          <p className="mt-1 text-xs text-slate-500">预计耗时 4–8 秒，首次加载完成后将自动缓存 10 分钟</p>
        </div>
      ) : null}

      {/* 错误态 */}
      {!loading && error ? (
        <div className="rounded-2xl border border-rose-200 bg-rose-50 p-5 text-sm text-rose-800">
          <div className="flex items-center gap-2 font-bold">
            <AlertTriangle className="h-4 w-4" />
            扫描执行失败
          </div>
          <p className="mt-1">{error}</p>
        </div>
      ) : null}

      {!loading && data ? (
        <>
          {/* 全局熔断红线警告 */}
          {data.marketCircuit.circuitBreakerLevel === 2 ? (
            <div className="rounded-2xl border-2 border-rose-400 bg-rose-50 px-4 py-3.5 text-sm text-rose-900">
              <div className="flex items-center gap-2 font-extrabold text-rose-800">
                <ShieldAlert className="h-5 w-5 shrink-0" />
                全市场 Level 2 熔断红线已触发（建议总仓位 0%）
              </div>
              <p className="mt-1 text-xs leading-relaxed">
                {data.marketCircuit.breakerReason}。以下新高信号仅供盘面结构研究与历史核验，严禁逆势开仓追高。
              </p>
            </div>
          ) : null}

          {/* P0-1 公告风控透明条 */}
          <div
            className={cn(
              "flex flex-wrap items-center justify-between gap-2 rounded-xl border px-4 py-2.5 text-xs",
              data.riskGuardSummary.overallStatus === "verified"
                ? "border-emerald-200 bg-emerald-50/70 text-emerald-900"
                : "border-rose-300 bg-rose-50 text-rose-900"
            )}
          >
            <div className="flex flex-wrap items-center gap-2 font-semibold">
              {data.riskGuardSummary.overallStatus === "verified" ? (
                <ShieldCheck className="h-4 w-4 text-emerald-700" />
              ) : (
                <ShieldAlert className="h-4 w-4 text-rose-700" />
              )}
              <span>
                P0-1 法定公告风控源：
                {data.riskGuardSummary.overallStatus === "verified"
                  ? "已核验（双源正常）"
                  : data.riskGuardSummary.overallStatus === "partial_degraded"
                  ? "部分降级拦截（Fail-Closed）"
                  : "风控源不可用（全部拦截）"}
              </span>
              <span className="text-slate-500 font-normal">
                · 核验时间 {fmtBeijingTime(data.riskGuardSummary.riskCheckedAt)}
              </span>
            </div>
            <div className="tabular-nums text-slate-700">
              审核 {data.riskGuardSummary.auditedCandidates} 只 · 放行{" "}
              <strong>{data.riskGuardSummary.verifiedCleanCount}</strong> · 排雷拦截{" "}
              <strong className="text-rose-700">{data.riskGuardSummary.riskVetoedCount}</strong> ·
              源不可用拦截{" "}
              <strong className="text-rose-700">
                {data.riskGuardSummary.sourceUnavailableCount}
              </strong>
            </div>
          </div>

          {/* 顶部四宫格总览 */}
          <section className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4 tabular-nums">
            <div className="rounded-2xl border border-slate-200 bg-white p-4 shadow-2xs">
              <div className="flex items-center justify-between text-xs font-semibold text-slate-500">
                <span>数据基准日 &amp; 面板覆盖</span>
                <Layers className="h-4 w-4 text-blue-600" />
              </div>
              <div className="mt-1.5 text-xl font-extrabold text-slate-900">
                {data.asOfDate}
              </div>
              <p className="mt-1 text-xs text-slate-500">
                全市场 {data.universeStats.totalCatalog.toLocaleString()} 股 ·{" "}
                {data.universeStats.distinctIndustries} 细分行业 · 面板{" "}
                {data.universeStats.klinePanelStocks} 股 × {data.universeStats.klineTradingDays} 日
                （耗时 {(data.scanDurationMs / 1000).toFixed(1)}s）
              </p>
            </div>

            <div className="rounded-2xl border border-slate-200 bg-white p-4 shadow-2xs">
              <div className="flex items-center justify-between text-xs font-semibold text-slate-500">
                <span>全市场情绪宽度</span>
                <Activity className="h-4 w-4 text-indigo-600" />
              </div>
              <div className="mt-1.5 flex items-baseline gap-2">
                <span className="text-xl font-extrabold text-slate-900">
                  上涨 {data.marketCircuit.upRatioPct.toFixed(1)}%
                </span>
                <span
                  className={cn(
                    "text-xs font-bold",
                    data.marketCircuit.medianReturnPct >= 0
                      ? "text-[var(--up)]"
                      : "text-[var(--down)]"
                  )}
                >
                  中位数 {fmtDirectPct(data.marketCircuit.medianReturnPct)}
                </span>
              </div>
              <p className="mt-1 text-xs text-slate-500">
                非ST涨停 {data.marketCircuit.limitUpCount} / 跌停{" "}
                {data.marketCircuit.limitDownCount} · 成交{" "}
                {data.marketCircuit.totalTurnoverBillion.toFixed(0)}亿 · Level{" "}
                {data.marketCircuit.circuitBreakerLevel}
              </p>
            </div>

            <div className="rounded-2xl border border-slate-200 bg-white p-4 shadow-2xs">
              <div className="flex items-center justify-between text-xs font-semibold text-slate-500">
                <span>今日正式共振信号</span>
                <Flame className="h-4 w-4 text-amber-600" />
              </div>
              <div className="mt-1.5 text-xl font-extrabold text-slate-900">
                方案二 {data.formalPlan2Signals.length} 只 / 方案三{" "}
                {data.formalPlan3Signals.length} 只
              </div>
              <p className="mt-1 text-xs text-slate-500">
                单股观察池 {data.nearMissSingleStockSignals.length} 只 · 排雷/Fail-Closed 拦截{" "}
                {data.riskVetoedSignals.length} 只
              </p>
            </div>

            <div className="rounded-2xl border border-slate-200 bg-white p-4 shadow-2xs">
              <div className="flex items-center justify-between text-xs font-semibold text-slate-500">
                <span>T+1 净期望多重检验</span>
                <TrendingUp className="h-4 w-4 text-emerald-600" />
              </div>
              <div className="mt-1.5 flex flex-wrap items-center gap-2 text-sm font-extrabold">
                <span
                  className={cn(
                    "rounded-md px-2 py-0.5",
                    plan2Metrics?.passMultipleTestingHurdle285
                      ? "bg-emerald-50 text-emerald-700"
                      : "bg-slate-100 text-slate-700"
                  )}
                >
                  方案二：{plan2Metrics?.passMultipleTestingHurdle285 ? "PASS" : plan2Metrics?.status === "INSUFFICIENT_SAMPLES" ? "样本不足" : "FAIL"}
                </span>
                <span
                  className={cn(
                    "rounded-md px-2 py-0.5",
                    plan3Metrics?.passMultipleTestingHurdle285
                      ? "bg-emerald-50 text-emerald-700"
                      : "bg-slate-100 text-slate-700"
                  )}
                >
                  方案三：{plan3Metrics?.passMultipleTestingHurdle285 ? "PASS" : plan3Metrics?.status === "INSUFFICIENT_SAMPLES" ? "样本不足" : "FAIL"}
                </span>
              </div>
              <p className="mt-1 text-xs text-slate-500">
                区间 {data.backtestAudit.sampleStartDate ?? "--"} ~{" "}
                {data.backtestAudit.sampleEndDate ?? "--"}（摩擦 {data.backtestAudit.frictionCostBps} bps）
              </p>
            </div>
          </section>

          {/* T+1 净期望与 t > 2.85 多重检验独立审计面板 */}
          <section className="space-y-3 rounded-2xl border border-slate-200 bg-slate-50/70 p-4">
            <div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
              <div>
                <h2 className="text-base font-bold text-slate-900">
                  T+1 净期望（EV）与多重检验（t &gt; 2.85）独立核验审计
                </h2>
                <p className="text-xs text-slate-600">
                  强制叠加截面「同行业当日创10日新高 ≥ 3家」板块共振约束，扣除 0.25% 双边摩擦；可自由切换严格可执行竞价口径与模板原版盘尾口径对照。
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2 text-xs">
                <div className="inline-flex rounded-xl border border-slate-200 bg-white p-0.5">
                  <button
                    type="button"
                    onClick={() => setHorizonMode("strict_t1o")}
                    className={cn(
                      "rounded-lg px-2.5 py-1.5 font-semibold transition",
                      horizonMode === "strict_t1o"
                        ? "bg-blue-700 text-white"
                        : "text-slate-600 hover:text-slate-900"
                    )}
                  >
                    T+1开盘→T+2收盘（严口径）
                  </button>
                  <button
                    type="button"
                    onClick={() => setHorizonMode("template_t0c")}
                    className={cn(
                      "rounded-lg px-2.5 py-1.5 font-semibold transition",
                      horizonMode === "template_t0c"
                        ? "bg-blue-700 text-white"
                        : "text-slate-600 hover:text-slate-900"
                    )}
                  >
                    T0收盘→T+1收盘（模板口径）
                  </button>
                </div>

                <div className="inline-flex rounded-xl border border-slate-200 bg-white p-0.5">
                  <button
                    type="button"
                    onClick={() => setClipMode("unclipped")}
                    className={cn(
                      "rounded-lg px-2.5 py-1.5 font-semibold transition",
                      clipMode === "unclipped"
                        ? "bg-slate-900 text-white"
                        : "text-slate-600 hover:text-slate-900"
                    )}
                  >
                    不截断跳空（真实尾部）
                  </button>
                  <button
                    type="button"
                    onClick={() => setClipMode("clipped_6pct")}
                    className={cn(
                      "rounded-lg px-2.5 py-1.5 font-semibold transition",
                      clipMode === "clipped_6pct"
                        ? "bg-slate-900 text-white"
                        : "text-slate-600 hover:text-slate-900"
                    )}
                  >
                    -6%日线止损近似
                  </button>
                </div>
              </div>
            </div>

            {plan2Metrics && plan3Metrics ? (
              <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
                <AuditMetricCard
                  title="方案二：隔夜强势 × 波动压缩 × 特质新高"
                  subtitle="10日新高 + ATR3/ATR10<0.75 + 3日隔夜正溢价 + 温和阳线 + 跑赢行业>2% + 股价≥15元"
                  metrics={plan2Metrics}
                />
                <AuditMetricCard
                  title="方案三：二阶新高（首破唤醒 → 缩量洗盘 → 3日新高反包）"
                  subtitle="t-4~t-2 放量长阳唤醒 + 昨日缩量不破MA10 + 3日新高穿透10日高点 + 实体≥55% + 换手6~28%"
                  metrics={plan3Metrics}
                />
              </div>
            ) : null}

            {/* 实证条件漏斗诊断（揭示过度约束与 ATR shift(1) 漏洞） */}
            <div className="rounded-xl border border-amber-200 bg-amber-50/60 p-3.5 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-bold text-amber-950">
                  实证条件漏斗诊断（全样本 {data.universeStats.totalPanelObservations.toLocaleString()} 条观测）
                </span>
                <span className="rounded-md bg-white px-2 py-0.5 font-semibold text-amber-900 border border-amber-200 tabular-nums">
                  ATR 改用突破前 shift(1) 对照：单股命中 {data.backtestAudit.plan2Shift1AtrMatchCount} 笔 / 叠加行业≥3共振{" "}
                  {data.backtestAudit.plan2Shift1AtrWithResonanceCount} 笔
                </span>
              </div>
              <div className="mt-2.5 grid grid-cols-1 gap-3 lg:grid-cols-2 tabular-nums">
                <div className="rounded-lg bg-white/90 p-2.5 border border-amber-100">
                  <div className="font-bold text-slate-800 mb-1.5">方案二逐层衰减漏斗</div>
                  <div className="space-y-1">
                    {data.backtestAudit.plan2Funnel.map((f, idx) => (
                      <div key={idx} className="flex items-center justify-between gap-2 text-[11px]">
                        <span className="text-slate-600">{f.step}</span>
                        <span className={cn("font-bold shrink-0", f.count === 0 ? "text-rose-700" : "text-slate-900")}>
                          {f.count.toLocaleString()}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
                <div className="rounded-lg bg-white/90 p-2.5 border border-amber-100">
                  <div className="font-bold text-slate-800 mb-1.5">方案三（二阶新高）逐层衰减漏斗</div>
                  <div className="space-y-1">
                    {data.backtestAudit.plan3Funnel.map((f, idx) => (
                      <div key={idx} className="flex items-center justify-between gap-2 text-[11px]">
                        <span className="text-slate-600">{f.step}</span>
                        <span className={cn("font-bold shrink-0", f.count === 0 ? "text-rose-700" : "text-slate-900")}>
                          {f.count.toLocaleString()}
                        </span>
                      </div>
                    ))}
                  </div>
                  <p className="mt-2 rounded bg-amber-50 px-2 py-1 text-[11px] leading-relaxed text-amber-900">
                    诊断提示：模板原版方案二将 <code className="font-mono">atr_3/atr_10 &lt; 0.75</code> 作用在突破当日（未 <code className="font-mono">.shift(1)</code>），而突破日放量阳线本身会拉高当日 TR 与 ATR3，导致超过 95% 的真实新高标的在此步被误杀；即使改为突破前 <code className="font-mono">shift(1)</code>，九重串联条件仍属极低频策略，样本量需靠多年全市场离线回测积累。
                  </p>
                </div>
              </div>
            </div>
          </section>

          {/* 同行业 10 日新高截面共振榜 */}
          <section className="rounded-2xl border border-slate-200 bg-white p-4 shadow-2xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="text-base font-bold text-slate-900">
                  截面板块共振榜（同官方细分行业当日创 10 日新高家数）
                </h2>
                <p className="text-xs text-slate-500">
                  硬约束：仅「10日新高 ≥ 3 家」行业内的个股允许进入正式池；不足 3 家自动降级至单股观察池。
                </p>
              </div>
              <span className="text-xs font-semibold text-slate-500 tabular-nums">
                达标行业：
                {data.industryResonanceTop.filter((x) => x.passedResonanceGate).length} 个
              </span>
            </div>

            {data.industryResonanceTop.length === 0 ? (
              <div className="mt-3 rounded-xl border border-dashed border-slate-200 bg-slate-50 p-6 text-center text-xs text-slate-500">
                当日面板内暂无行业出现 10 日新高标的。
              </div>
            ) : (
              <div className="mt-3 overflow-x-auto">
                <table className="w-full min-w-[640px] text-left text-xs tabular-nums">
                  <thead>
                    <tr className="border-b border-slate-200 text-slate-500">
                      <th className="py-2 pr-3 font-semibold">细分行业</th>
                      <th className="py-2 px-2 font-semibold">10日新高家数</th>
                      <th className="py-2 px-2 font-semibold">共振状态</th>
                      <th className="py-2 px-2 font-semibold">行业10日均收益</th>
                      <th className="py-2 px-2 font-semibold">方案二 / 方案三</th>
                      <th className="py-2 pl-2 font-semibold">行业内新高核心标杆</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {data.industryResonanceTop.map((ind) => (
                      <tr key={ind.industry} className="hover:bg-slate-50/70">
                        <td className="py-2 pr-3 font-bold text-slate-900">{ind.industry}</td>
                        <td className="py-2 px-2 font-extrabold text-slate-900">
                          {ind.newHigh10dCount}
                          <span className="ml-1 font-normal text-slate-400">
                            / {ind.samplePeerCount}
                          </span>
                        </td>
                        <td className="py-2 px-2">
                          {ind.passedResonanceGate ? (
                            <span className="rounded-full bg-emerald-50 px-2 py-0.5 text-[11px] font-bold text-emerald-700 border border-emerald-200">
                              ≥3 达标
                            </span>
                          ) : (
                            <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-semibold text-slate-600">
                              &lt;3 观察
                            </span>
                          )}
                        </td>
                        <td
                          className={cn(
                            "py-2 px-2 font-semibold",
                            (ind.industryRet10dPct ?? 0) > 0
                              ? "text-[var(--up)]"
                              : (ind.industryRet10dPct ?? 0) < 0
                              ? "text-[var(--down)]"
                              : "text-slate-600"
                          )}
                        >
                          {fmtDirectPct(ind.industryRet10dPct)}
                        </td>
                        <td className="py-2 px-2 text-slate-700">
                          {ind.plan2Count} / {ind.plan3Count}
                        </td>
                        <td className="py-2 pl-2 text-slate-600">
                          {ind.leaders.length > 0
                            ? ind.leaders
                                .map(
                                  (l) =>
                                    `${l.name}(${l.pctChgPct > 0 ? "+" : ""}${l.pctChgPct.toFixed(1)}%)`
                                )
                                .join(" · ")
                            : "--"}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          {/* 实时信号分组列表 */}
          <section className="space-y-3">
            <div className="flex flex-wrap items-center gap-2">
              {(
                [
                  {
                    id: "plan2",
                    label: `方案二正式池（${data.formalPlan2Signals.length}）`,
                  },
                  {
                    id: "plan3",
                    label: `方案三二阶新高正式池（${data.formalPlan3Signals.length}）`,
                  },
                  {
                    id: "near_miss",
                    label: `未达行业≥3共振观察池（${data.nearMissSingleStockSignals.length}）`,
                  },
                  {
                    id: "vetoed",
                    label: `P0-1 排雷/Fail-Closed 拦截（${data.riskVetoedSignals.length}）`,
                  },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setActiveTab(tab.id)}
                  className={cn(
                    "rounded-xl border px-3.5 py-2 text-xs font-bold transition",
                    activeTab === tab.id
                      ? tab.id === "vetoed"
                        ? "border-rose-700 bg-rose-700 text-white"
                        : "border-blue-700 bg-blue-700 text-white"
                      : "border-slate-200 bg-white text-slate-700 hover:bg-slate-50"
                  )}
                >
                  {tab.label}
                </button>
              ))}
            </div>

            {activeCards.length === 0 ? (
              <div className="rounded-2xl border border-dashed border-slate-300 bg-slate-50/70 p-10 text-center text-sm text-slate-600">
                {activeTab === "plan2"
                  ? "今日暂无同时满足【方案二全部量化条件 + 同行业10日新高≥3 + P0-1公告无雷】的标的（严格执行空仓优先原则，不降低标准凑数）。"
                  : activeTab === "plan3"
                  ? "今日暂无同时满足【方案三二阶新高全部条件 + 同行业10日新高≥3 + P0-1公告无雷】的标的（二阶新高属高门槛低频形态，允许为空）。"
                  : activeTab === "near_miss"
                  ? "今日无单股技术面达标但缺少行业共振的观察标的。"
                  : "今日无命中法定公告排雷或 Fail-Closed 拦截的新高候选。"}
              </div>
            ) : (
              <div className="space-y-3">
                {activeCards.map((card) => (
                  <SignalCard key={`${card.code}-${card.poolStatus}`} card={card} />
                ))}
              </div>
            )}
          </section>

          {/* 透明数据源与审计局限说明 */}
          <section className="rounded-2xl border border-slate-200 bg-white p-4 text-xs text-slate-600 shadow-2xs">
            <div className="flex items-center gap-1.5 font-bold text-slate-800">
              <Info className="h-4 w-4 text-blue-600" />
              数据源出处与量化核验边界（防过拟合与前视偏差声明）
            </div>
            <div className="mt-2 grid grid-cols-1 gap-3 md:grid-cols-2">
              <div>
                <div className="font-semibold text-slate-700">实际接入数据源</div>
                <ul className="mt-1 list-disc space-y-1 pl-4">
                  {data.dataSources.map((src, i) => (
                    <li key={i}>{src}</li>
                  ))}
                </ul>
              </div>
              <div>
                <div className="font-semibold text-slate-700">已知边界与风险提示</div>
                <ul className="mt-1 list-disc space-y-1 pl-4">
                  {data.dataGaps.map((gap, i) => (
                    <li key={i}>{gap}</li>
                  ))}
                </ul>
              </div>
            </div>
          </section>
        </>
      ) : null}
    </div>
  );
}
