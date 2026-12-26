"use client";

import React, { useState } from "react";
import Link from "next/link";
import {
  ArrowRight,
  Calendar,
  CalendarCheck2,
  ClipboardList,
  Clock,
  Loader2,
  Lock,
  RefreshCw,
  ShieldCheck,
  Sparkles,
} from "lucide-react";
import { GOVERNANCE_RULES, SYSTEM_META } from "@/lib/research/catalog";
import { useResearchArchive } from "@/lib/research/archive-store";
import type { ScanSlotId } from "@/lib/research/daily-scan-store";
import type { PeriodReviewReport, ReviewPeriodKind } from "@/lib/research/review-engine";
import {
  formatBeijingTimestamp,
  getBeijingCurrentMonthStr,
  resolveDataSourceBadge,
  resolveStorageBackendBadge,
  type BadgeTone,
} from "@/lib/research/ui-status-helpers";
import type { SystemId } from "@/lib/research/types";
import { SystemBadge } from "./ResearchCommon";
import { RecommendationCard, useLiveRecommendations } from "./RecommendationPanel";
import { ReviewReportModal } from "./ReviewReportPanel";
import { cn } from "@/lib/utils";

const SYSTEM_ORDER: SystemId[] = [
  "short-term",
  "value-reval",
  "ai-industry",
  "chinext-20cm",
];

function hubBadgeClass(tone: BadgeTone): string {
  if (tone === "danger") return "border-rose-300 bg-rose-50 text-rose-800";
  if (tone === "warn") return "border-amber-300 bg-amber-50 text-amber-900";
  if (tone === "ok") return "border-emerald-200 bg-emerald-50 text-emerald-700";
  return "border-slate-200 bg-slate-50 text-slate-600";
}

export function ResearchHubView() {
  const { snapshots } = useResearchArchive();
  const [selectedDate, setSelectedDate] = useState<string>("");
  const [selectedSlot, setSelectedSlot] = useState<ScanSlotId | "">("");
  const [selectedMonth, setSelectedMonth] = useState<string>(() =>
    getBeijingCurrentMonthStr()
  );
  const [activeTab, setActiveTab] = useState<SystemId | "all">("all");

  // 周六复盘 / 自然月复盘抽屉状态
  const [reviewOpen, setReviewOpen] = useState(false);
  const [reviewLoading, setReviewLoading] = useState(false);
  const [reviewError, setReviewError] = useState<string | null>(null);
  const [reviewReport, setReviewReport] = useState<PeriodReviewReport | null>(null);

  const { data, loading, error, availableDates, reload } = useLiveRecommendations({
    date: selectedDate,
    slot: selectedSlot,
  });

  const effectiveDate = selectedDate || data?.selectedDate || "";
  const effectiveMonth = selectedMonth || (effectiveDate ? effectiveDate.slice(0, 7) : "");
  const slotsForDate = data?.slotsForDate ?? [];
  const sourceBadge = data
    ? resolveDataSourceBadge(data.dataSource, data.selectedDate)
    : null;
  const storageBadge = data ? resolveStorageBackendBadge(data.storageBackend) : null;
  const riskCheckedLabel = formatBeijingTimestamp(data?.riskCheckedAt, { fallback: "" });

  const handleRunReview = async (periodKind: ReviewPeriodKind) => {
    setReviewOpen(true);
    setReviewLoading(true);
    setReviewError(null);
    setReviewReport(null);
    try {
      const res = await fetch("/api/research/review", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          periodKind,
          month: periodKind === "monthly" ? effectiveMonth : undefined,
          referenceDate: effectiveDate || undefined,
        }),
      });
      const json = (await res.json()) as PeriodReviewReport & { error?: string };
      if (!res.ok || json.error) throw new Error(json.error || `HTTP ${res.status}`);
      setReviewReport(json);
    } catch (err) {
      setReviewError(err instanceof Error ? err.message : "复盘计算失败");
    } finally {
      setReviewLoading(false);
    }
  };

  const displayedItems = (() => {
    if (!data) return [];
    if (activeTab !== "all") {
      return data.groups[activeTab]?.items ?? [];
    }
    return SYSTEM_ORDER.flatMap((sid) => (data.groups[sid]?.items ?? []).slice(0, 2));
  })();

  return (
    <div className="space-y-6 px-4 py-5 md:px-6">
      {/* 顶栏标题 */}
      <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-900">
            四大选股体系 · 每日定时推荐与复盘
          </h1>
          <p className="mt-1 text-sm text-slate-600">
            交易日北京时间 <strong>18:00 / 21:00</strong> 自动定时扫描归档 · 每周六自动复盘 · 支持自然月一键复盘给建议。
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => void handleRunReview("weekly")}
            className="inline-flex items-center gap-1.5 rounded-xl border border-indigo-200 bg-indigo-50 px-3.5 py-2.5 text-sm font-semibold text-indigo-800 transition hover:bg-indigo-100"
          >
            <CalendarCheck2 className="h-4 w-4" />
            周六复盘
          </button>

          <button
            type="button"
            onClick={() => void handleRunReview("monthly")}
            className="inline-flex items-center gap-1.5 rounded-xl bg-blue-700 px-4 py-2.5 text-sm font-semibold text-white shadow-xs transition hover:bg-blue-800 active:scale-95"
          >
            <ClipboardList className="h-4 w-4" />
            月复盘（{effectiveMonth || "本月"}）
          </button>

          <Link
            href="/archive"
            className="inline-flex items-center justify-center gap-1.5 rounded-xl bg-slate-900 px-3.5 py-2.5 text-sm font-semibold text-white shadow-xs transition hover:bg-slate-800"
          >
            <Lock className="h-4 w-4" />
            档案（{snapshots.length}）
          </Link>
        </div>
      </div>

      {/* 日期选择 + 18:00/21:00 场次切换 + 自然月选择工具条 */}
      <section className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-slate-200 bg-white px-4 py-3 shadow-2xs">
        <div className="flex flex-wrap items-center gap-2.5">
          {/* 扫描日期选择 */}
          <label className="inline-flex items-center gap-2 rounded-xl border border-slate-200 bg-slate-50 px-3 py-1.5 text-sm">
            <Calendar className="h-4 w-4 text-blue-700 shrink-0" />
            <span className="text-xs font-semibold text-slate-600">扫描日期</span>
            <input
              type="date"
              aria-label="选择扫描日期"
              value={effectiveDate}
              onChange={(e) => {
                const next = e.target.value;
                setSelectedDate(next);
                setSelectedSlot("");
                if (next.length >= 7) setSelectedMonth(next.slice(0, 7));
              }}
              className="bg-transparent text-sm font-bold text-slate-900 focus:outline-none"
            />
          </label>

          {/* 已归档历史日期快速切换 */}
          {availableDates.length > 0 ? (
            <select
              aria-label="已归档扫描日期列表"
              value={effectiveDate}
              onChange={(e) => {
                const next = e.target.value;
                setSelectedDate(next);
                setSelectedSlot("");
                if (next.length >= 7) setSelectedMonth(next.slice(0, 7));
              }}
              className="rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs font-semibold text-slate-700"
            >
              {availableDates.map((d) => (
                <option key={d.date} value={d.date}>
                  {d.date}（{d.slots.join(" / ")} · {d.totalRecommended}只）
                </option>
              ))}
            </select>
          ) : null}

          {/* 当日 18:00 / 21:00 场次切换 */}
          {slotsForDate.length > 0 ? (
            <div className="inline-flex items-center gap-1 rounded-xl bg-slate-100 p-1 text-xs">
              <Clock className="ml-1.5 h-3.5 w-3.5 text-slate-500" />
              {slotsForDate.map((s) => (
                <button
                  key={s}
                  type="button"
                  onClick={() => setSelectedSlot(s)}
                  className={cn(
                    "rounded-lg px-2.5 py-1 font-semibold transition",
                    (selectedSlot || data?.selectedSlot) === s
                      ? "bg-white text-blue-700 shadow-2xs"
                      : "text-slate-600 hover:text-slate-900"
                  )}
                >
                  {s === "18:00" ? "18:00 首扫" : s === "21:00" ? "21:00 复核" : "实时扫描"}
                </button>
              ))}
            </div>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {/* 自然月选择（供「月复盘」按钮使用） */}
          <label className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs">
            <span className="font-semibold text-slate-600">复盘月份</span>
            <input
              type="month"
              aria-label="选择自然月"
              value={effectiveMonth}
              onChange={(e) => setSelectedMonth(e.target.value)}
              className="bg-transparent font-bold text-slate-800 focus:outline-none"
            />
          </label>

          <button
            type="button"
            onClick={reload}
            disabled={loading}
            className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50"
          >
            <RefreshCw className={cn("h-3.5 w-3.5", loading ? "animate-spin" : "")} />
            立即刷新扫描
          </button>
        </div>
      </section>

      {/* 四大体系状态概览卡片 */}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {SYSTEM_ORDER.map((sid) => {
          const m = SYSTEM_META[sid];
          const grp = data?.groups[sid];
          const isSelected = activeTab === sid;
          return (
            <div
              key={sid}
              className={cn(
                "flex flex-col justify-between rounded-2xl border bg-white p-4 shadow-2xs transition",
                isSelected ? "border-blue-600 ring-1 ring-blue-600" : "border-slate-200"
              )}
            >
              <div>
                <div className="flex items-center justify-between gap-2">
                  <SystemBadge systemId={sid} />
                  <span className="text-xs font-medium text-slate-500">{m.horizon}</span>
                </div>
                <div className="mt-3 flex items-baseline justify-between">
                  <span className="text-sm font-semibold text-slate-700">当日推荐</span>
                  <span className="text-2xl font-extrabold text-blue-700 tabular-nums">
                    {loading ? "..." : `${grp?.items.length ?? 0} 只`}
                  </span>
                </div>
              </div>

              <div className="mt-3 flex items-center justify-between border-t border-slate-100 pt-2.5 text-xs">
                <button
                  type="button"
                  onClick={() => setActiveTab(isSelected ? "all" : sid)}
                  className="font-semibold text-blue-700 hover:underline"
                >
                  {isSelected ? "显示全部精选" : "只看本体系推荐"}
                </button>
                <Link
                  href={m.href}
                  className="inline-flex items-center gap-0.5 font-medium text-slate-600 hover:text-slate-900"
                >
                  完整工作台
                  <ArrowRight className="h-3.5 w-3.5" />
                </Link>
              </div>
            </div>
          );
        })}
      </div>

      {/* 全市场 5,028 股真实宽度接管熔断 & 双池闭环状态条 */}
      {data?.shortTermMarketContext?.breadthSource === "full_market_5200" ? (
        <section
          className={cn(
            "flex flex-wrap items-center justify-between gap-2 rounded-2xl border px-4 py-3 text-xs",
            data.shortTermMarketContext.circuitBreakerLevel === 2
              ? "border-rose-300 bg-rose-50 text-rose-950"
              : data.shortTermMarketContext.circuitBreakerLevel === 1
              ? "border-amber-300 bg-amber-50 text-amber-950"
              : "border-emerald-200 bg-emerald-50/50 text-emerald-950"
          )}
        >
          <div className="flex flex-wrap items-center gap-2">
            <span className="rounded-full bg-slate-900 px-2.5 py-0.5 text-[11px] font-bold text-white">
              全市场 {data.shortTermMarketContext.fullMarketMetrics?.totalActiveNonSt ?? 5000}+ 股真实宽度接管
            </span>
            <span className="font-bold">
              Level {data.shortTermMarketContext.circuitBreakerLevel ?? 0} · {data.shortTermMarketContext.stage}（短线仓位上限 {data.shortTermMarketContext.maxPositionLabel}）
            </span>
            {data.dualPoolSummary ? (
              <span className="text-slate-700">
                ｜ 双池同台：核心池 {data.dualPoolSummary.corePoolEvaluated} + 池外雷达 {data.dualPoolSummary.radarExternalEvaluated}（池外入选 {data.dualPoolSummary.radarExternalRecommended} 只，巨潮排雷拦截 {data.dualPoolSummary.cninfoRiskVetoedCount} 只）
              </span>
            ) : null}
          </div>
          <Link
            href="/research/discovery"
            className="font-bold underline underline-offset-2 hover:opacity-80"
          >
            查看 OOS 追踪与 A/B 闭环 →
          </Link>
        </section>
      ) : null}

      {/* 跨模型共振条 */}
      {data && data.crossSystemResonances.length > 0 ? (
        <section className="rounded-2xl border border-indigo-200 bg-indigo-50/40 p-4">
          <div className="flex flex-wrap items-center gap-2 text-sm font-bold text-indigo-950">
            <Sparkles className="h-4.5 w-4.5 text-indigo-700" />
            跨体系共振标的（同时命中 ≥2 套选股逻辑）：
          </div>
          <div className="mt-2.5 flex flex-wrap gap-2">
            {data.crossSystemResonances.slice(0, 8).map((r) => (
              <div
                key={r.code}
                className="inline-flex items-center gap-2 rounded-xl border border-indigo-200 bg-white px-3 py-1.5 text-sm"
              >
                <span className="font-bold text-slate-900">{r.name}</span>
                <span className="font-mono text-xs text-slate-500">
                  ¥{Number.isFinite(r.latestClose) ? r.latestClose.toFixed(2) : "--"}
                </span>
                <span className="rounded-full bg-indigo-700 px-2 py-0.5 text-[11px] font-bold text-white">
                  {r.systems.length}体系共振
                </span>
              </div>
            ))}
          </div>
        </section>
      ) : null}

      {/* 切换标签条 */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            onClick={() => setActiveTab("all")}
            className={cn(
              "rounded-full border px-4 py-1.5 text-sm font-semibold transition",
              activeTab === "all"
                ? "border-blue-700 bg-blue-700 text-white"
                : "border-slate-200 bg-white text-slate-700 hover:bg-slate-50"
            )}
          >
            全部精选（各体系前2）
          </button>
          {SYSTEM_ORDER.map((sid) => (
            <button
              key={sid}
              type="button"
              onClick={() => setActiveTab(sid)}
              className={cn(
                "rounded-full border px-4 py-1.5 text-sm font-semibold transition",
                activeTab === sid
                  ? "border-blue-700 bg-blue-700 text-white"
                  : "border-slate-200 bg-white text-slate-700 hover:bg-slate-50"
              )}
            >
              {SYSTEM_META[sid].shortTitle}（{data?.groups[sid]?.items.length ?? 0}）
            </button>
          ))}
        </div>

        {data && sourceBadge && storageBadge ? (
          <div className="flex flex-wrap items-center gap-2 text-xs font-medium text-slate-500">
            <span>
              {data.fromArchive ? "归档快照" : "实时扫描"} · {data.selectedDate ?? "--"}（
              {data.selectedSlot ?? "--"}）· 扫描 {data.universeTotal} 只
            </span>
            <span
              className={cn(
                "rounded-full border px-2 py-0.5 text-[11px] font-semibold",
                hubBadgeClass(sourceBadge.tone)
              )}
            >
              {sourceBadge.label}
            </span>
            {sourceBadge.staleWarning ? (
              <span className="rounded-full border border-amber-300 bg-amber-50 px-2 py-0.5 text-[11px] font-semibold text-amber-900">
                {sourceBadge.staleWarning}
              </span>
            ) : null}
            <span
              className={cn(
                "rounded-full border px-2 py-0.5 text-[11px] font-semibold",
                data.riskSourceStatus === "verified_clean"
                  ? "border-emerald-200 bg-emerald-50 text-emerald-700"
                  : data.riskSourceStatus === "degraded_blocked" ||
                    data.riskSourceStatus === "partial_degraded"
                  ? "border-rose-300 bg-rose-50 text-rose-800"
                  : "border-amber-200 bg-amber-50 text-amber-800"
              )}
            >
              {data.riskSourceStatus === "verified_clean"
                ? `公告风控已核验${riskCheckedLabel ? ` (${riskCheckedLabel})` : ""}`
                : data.riskSourceStatus === "degraded_blocked"
                ? "风控源降级拦截（Fail-Closed）"
                : data.riskSourceStatus === "partial_degraded"
                ? "风控源部分降级（未核验股已拦截）"
                : "待核验公告风控"}
            </span>
            <span
              className={cn(
                "rounded-full border px-2 py-0.5 text-[11px] font-semibold",
                hubBadgeClass(storageBadge.tone)
              )}
            >
              {storageBadge.label}
            </span>
          </div>
        ) : null}
      </div>

      {/* 推荐标的列表 */}
      {loading ? (
        <div className="flex items-center justify-center gap-2.5 rounded-2xl border border-slate-200 bg-white py-16 text-base text-slate-600">
          <Loader2 className="h-5 w-5 animate-spin text-blue-700" />
          正在加载 {effectiveDate || "今日"} 四大体系推荐标的...
        </div>
      ) : error ? (
        <div className="rounded-2xl border border-amber-200 bg-amber-50 p-5 text-sm text-amber-900">
          {error}
        </div>
      ) : displayedItems.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-rose-300 bg-rose-50/40 p-10 text-center text-sm text-slate-700">
          <div className="font-bold text-rose-800">
            {data?.shortTermMarketContext?.circuitBreakerTriggered
              ? "当前市场触发 Level 2 空仓熔断防守（推荐列表为 0 只）"
              : "当前筛选条件下暂无达标候选标的（0 只输出）"}
          </div>
          <p className="mt-1 text-xs text-slate-600">
            严守空仓优先原则：当市场熔断、风控源异常拦截或无标的通过硬门控时，系统坚持 0 只输出，绝不凑数或用假数据兜底。
          </p>
        </div>
      ) : (
        <div className="space-y-4">
          {displayedItems.map((item) => (
            <RecommendationCard
              key={item.id}
              item={item}
              showSystemBadge={activeTab === "all"}
            />
          ))}
        </div>
      )}

      {data ? (
        <p className="text-xs leading-relaxed text-slate-500">{data.disclaimer}</p>
      ) : null}

      {/* 13 条统一规范（默认折叠） */}
      <details className="rounded-2xl border border-slate-200 bg-white p-4 shadow-2xs">
        <summary className="flex cursor-pointer list-none items-center justify-between text-sm font-bold text-slate-800">
          <span className="inline-flex items-center gap-2">
            <ShieldCheck className="h-4.5 w-4.5 text-emerald-700" />
            统一研究与交易验证规范（13 条底线清单）
          </span>
          <span className="text-xs font-medium text-blue-700">展开查看 ▾</span>
        </summary>
        <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {GOVERNANCE_RULES.map((r) => (
            <div
              key={r.no}
              className="rounded-xl border border-slate-100 bg-slate-50/70 p-3 text-sm"
            >
              <div className="font-semibold text-slate-900">
                {r.no}. {r.title}
              </div>
              <p className="mt-1 text-xs leading-relaxed text-slate-600">{r.detail}</p>
            </div>
          ))}
        </div>
      </details>

      {/* 周六复盘 / 自然月复盘报告弹窗 */}
      <ReviewReportModal
        open={reviewOpen}
        loading={reviewLoading}
        error={reviewError}
        report={reviewReport}
        onClose={() => setReviewOpen(false)}
      />
    </div>
  );
}
