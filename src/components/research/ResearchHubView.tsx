"use client";

import React, { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import {
  AlertTriangle,
  ArrowRight,
  Calendar,
  CalendarCheck2,
  CheckCircle2,
  ClipboardList,
  Clock,
  Eye,
  History,
  Layers,
  Loader2,
  Lock,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
} from "lucide-react";
import { useAppState } from "@/components/AppStateProvider";
import { GOVERNANCE_RULES, SYSTEM_META } from "@/lib/research/catalog";
import {
  buildFreezeDraftFromRecommendation,
  getSnapshotArchiveDate,
  isRecommendationEligibleForFreeze,
  useResearchArchive,
} from "@/lib/research/archive-store";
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

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function hubBadgeClass(tone: BadgeTone): string {
  if (tone === "danger") return "border-rose-300 bg-rose-50 text-rose-800";
  if (tone === "warn") return "border-amber-300 bg-amber-50 text-amber-900";
  if (tone === "ok") return "border-emerald-200 bg-emerald-50 text-emerald-700";
  return "border-slate-200 bg-slate-50 text-slate-600";
}

export function ResearchHubView() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const { selectedResearchDate, setSelectedResearchDate, showToast } = useAppState();
  const { snapshots, freezeSnapshotsBatch } = useResearchArchive();

  const rawUrlDate = searchParams.get("date")?.trim() ?? "";
  const urlDate = ISO_DATE_RE.test(rawUrlDate) ? rawUrlDate : "";
  const urlVersion = searchParams.get("version")?.trim() ?? "";

  // URL ?date= 优先于全局状态，实现刷新保留与导航双向联动
  const activeQueryDate = urlDate || selectedResearchDate;

  const [selectedSlot, setSelectedSlot] = useState<ScanSlotId | "">("");
  const [selectedVersion, setSelectedVersion] = useState<string>(urlVersion);
  const [selectedMonth, setSelectedMonth] = useState<string>(() =>
    activeQueryDate ? activeQueryDate.slice(0, 7) : getBeijingCurrentMonthStr()
  );
  const [activeTab, setActiveTab] = useState<SystemId | "all">("all");
  const [viewMode, setViewMode] = useState<"formal" | "watch">("formal");

  // 周六复盘 / 自然月复盘抽屉状态
  const [reviewOpen, setReviewOpen] = useState(false);
  const [reviewLoading, setReviewLoading] = useState(false);
  const [reviewError, setReviewError] = useState<string | null>(null);
  const [reviewReport, setReviewReport] = useState<PeriodReviewReport | null>(null);

  const {
    data,
    loading,
    error,
    rescanning,
    rescanError,
    rescanNotice,
    cooldownSec,
    availableDates,
    rescanFullMarket,
  } = useLiveRecommendations({
    date: activeQueryDate,
    slot: selectedSlot,
    version: selectedVersion,
  });

  const effectiveDate = activeQueryDate || data?.selectedDate || "";
  const effectiveSlot = selectedSlot || data?.selectedSlot || "";
  const effectiveVersion = selectedVersion || data?.selectedVersionId || "";
  const effectiveMonth = selectedMonth || (effectiveDate ? effectiveDate.slice(0, 7) : "");
  const slotsForDate = data?.slotsForDate ?? [];
  const versionsForDate = data?.versionsForDate ?? [];
  const sourceBadge = data
    ? resolveDataSourceBadge(data.dataSource, data.selectedDate)
    : null;
  const storageBadge = data ? resolveStorageBackendBadge(data.storageBackend) : null;
  const riskCheckedLabel = formatBeijingTimestamp(data?.riskCheckedAt, { fallback: "" });

  const funnel = data?.fullMarketFunnel ?? null;
  const isCompleteFullMarket = Boolean(
    funnel?.mode === "full_market_2stage" && funnel.isComplete
  );
  const isLegacyDualPool = Boolean(data && (!funnel || funnel.mode === "dual_pool_legacy"));
  const rescanDisabled =
    rescanning || loading || (cooldownSec > 0 && isCompleteFullMarket);

  // 将 URL 或后端解析出的最新交易日同步回全局状态，确保顶栏切换到「三池档案」时自动携带
  useEffect(() => {
    const syncTarget = urlDate || data?.selectedDate || "";
    if (syncTarget && ISO_DATE_RE.test(syncTarget) && syncTarget !== selectedResearchDate) {
      setSelectedResearchDate(syncTarget);
    }
  }, [urlDate, data?.selectedDate, selectedResearchDate, setSelectedResearchDate]);

  const handleDateChange = (nextDate: string) => {
    const clean = ISO_DATE_RE.test(nextDate) ? nextDate : "";
    setSelectedResearchDate(clean);
    setSelectedSlot("");
    setSelectedVersion("");
    if (clean.length >= 7) setSelectedMonth(clean.slice(0, 7));
    router.replace(clean ? `/research?date=${encodeURIComponent(clean)}` : "/research", {
      scroll: false,
    });
  };

  const handleVersionChange = (nextVersion: string) => {
    setSelectedVersion(nextVersion);
    if (effectiveDate) {
      const sp = new URLSearchParams();
      sp.set("date", effectiveDate);
      if (nextVersion) sp.set("version", nextVersion);
      router.replace(`/research?${sp.toString()}`, { scroll: false });
    }
  };

  const handleTriggerFullMarketRescan = () => {
    void rescanFullMarket({
      force: true,
      onCompleted: (payload) => {
        setSelectedVersion("");
        if (payload.selectedDate && ISO_DATE_RE.test(payload.selectedDate)) {
          setSelectedResearchDate(payload.selectedDate);
          router.replace(`/research?date=${encodeURIComponent(payload.selectedDate)}`, {
            scroll: false,
          });
        }
      },
    });
  };

  // 计算当日全部 4 大体系正式可入档推荐及观察候选总数
  const dailyBatchStatus = useMemo(() => {
    if (!data || !effectiveDate) {
      return {
        eligibleItems: [],
        unfrozenItems: [],
        frozenCountForDate: 0,
        totalFormalCount: 0,
        totalWatchCount: 0,
      };
    }
    const allFormalItems = SYSTEM_ORDER.flatMap((sid) => data.groups[sid]?.items ?? []);
    const allWatchItems = SYSTEM_ORDER.flatMap((sid) => data.groups[sid]?.watchItems ?? []);
    const eligibleItems = allFormalItems.filter(isRecommendationEligibleForFreeze);
    const frozenKeySet = new Set<string>();
    let frozenCountForDate = 0;

    for (const s of snapshots) {
      const sDate = getSnapshotArchiveDate(s);
      if (sDate === effectiveDate) {
        frozenCountForDate += 1;
        frozenKeySet.add(`${s.stockCode.toUpperCase()}::${s.systemId}`);
      }
    }

    const unfrozenItems = eligibleItems.filter(
      (item) => !frozenKeySet.has(`${item.code.toUpperCase()}::${item.systemId}`)
    );

    return {
      eligibleItems,
      unfrozenItems,
      frozenCountForDate,
      totalFormalCount: allFormalItems.length,
      totalWatchCount: allWatchItems.length,
    };
  }, [data, effectiveDate, snapshots]);

  const handleBatchFreeze = () => {
    if (!data || !effectiveDate || dailyBatchStatus.eligibleItems.length === 0) return;
    const drafts = dailyBatchStatus.eligibleItems.map((item) =>
      buildFreezeDraftFromRecommendation(item, {
        scanDate: effectiveDate,
        slot: effectiveSlot || undefined,
      })
    );
    const res = freezeSnapshotsBatch(drafts);
    if (res.added.length > 0) {
      showToast(
        `已批量冻结 ${effectiveDate} 共 ${res.added.length} 只正式推荐入不可篡改档案${
          res.skippedDuplicateCount > 0 ? `（跳过重复 ${res.skippedDuplicateCount} 只）` : ""
        }`
      );
    } else {
      showToast(`${effectiveDate} 全部合规正式推荐均已冻结入档案`);
    }
  };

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
    if (viewMode === "watch") {
      if (activeTab !== "all") {
        return data.groups[activeTab]?.watchItems ?? [];
      }
      return SYSTEM_ORDER.flatMap((sid) => data.groups[sid]?.watchItems ?? []);
    }
    if (activeTab !== "all") {
      return data.groups[activeTab]?.items ?? [];
    }
    return SYSTEM_ORDER.flatMap((sid) => (data.groups[sid]?.items ?? []).slice(0, 2));
  })();

  const activeGroup = activeTab !== "all" ? data?.groups[activeTab] ?? null : null;
  const activeTabWatchCount =
    activeTab === "all"
      ? dailyBatchStatus.totalWatchCount
      : data?.groups[activeTab]?.watchItems?.length ?? 0;

  const archiveHref = effectiveDate
    ? `/archive?date=${encodeURIComponent(effectiveDate)}`
    : "/archive";

  return (
    <div className="space-y-6 px-4 py-5 md:px-6">
      {/* 顶栏标题 */}
      <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-900">
            四大选股体系 · 全市场两阶段漏斗扫描与复盘
          </h1>
          <p className="mt-1 text-sm text-slate-600">
            第一阶段全量粗筛沪深 <strong>~5,225 股</strong>，第二阶段对候选池执行四大体系精算、EV/凯利测算与 30 日法定公告排雷 · 支持 <strong>18:00 / 21:00</strong> 云端归档与熔断解耦对照。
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
            href={archiveHref}
            className="inline-flex items-center justify-center gap-1.5 rounded-xl bg-slate-900 px-3.5 py-2.5 text-sm font-semibold text-white shadow-xs transition hover:bg-slate-800"
          >
            <Lock className="h-4 w-4" />
            档案（{dailyBatchStatus.frozenCountForDate}/{snapshots.length}）
          </Link>
        </div>
      </div>

      {/* 日期选择 + 历史快照版本 + 18:00/21:00 场次 + 全市场重扫工具条 */}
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
              onChange={(e) => handleDateChange(e.target.value)}
              className="bg-transparent text-sm font-bold text-slate-900 focus:outline-none"
            />
          </label>

          {/* 已归档历史日期快速切换 */}
          {availableDates.length > 0 ? (
            <select
              aria-label="已归档扫描日期列表"
              value={effectiveDate}
              onChange={(e) => handleDateChange(e.target.value)}
              className="rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs font-semibold text-slate-700"
            >
              {availableDates.map((d) => (
                <option key={d.date} value={d.date}>
                  {d.date}（{d.slots.join(" / ")} · 正式{d.totalRecommended}只）
                </option>
              ))}
            </select>
          ) : null}

          {/* 同日历史快照版本下拉菜单 */}
          {versionsForDate.length > 0 ? (
            <label className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs">
              <History className="h-3.5 w-3.5 text-indigo-700 shrink-0" />
              <span className="font-semibold text-slate-600">历史快照版本</span>
              <select
                aria-label="选择历史快照版本"
                value={effectiveVersion || versionsForDate[0]?.versionId || ""}
                onChange={(e) => handleVersionChange(e.target.value)}
                className="bg-transparent font-bold text-slate-800 focus:outline-none"
              >
                {versionsForDate.map((v) => (
                  <option key={`${v.slot}-${v.versionId}`} value={v.versionId}>
                    {formatBeijingTimestamp(v.savedAt, { includeDate: false })} ·{" "}
                    {v.slot === "18:00"
                      ? "18:00首扫"
                      : v.slot === "21:00"
                      ? "21:00复核"
                      : "手动重扫"}{" "}
                    ·{" "}
                    {v.scanMode === "full_market_2stage"
                      ? `${v.isComplete ? "✅" : "⚠️"}${v.scannedValidCount}/${v.catalogTotal}只`
                      : `旧版${v.scannedValidCount}只`}{" "}
                    (正{v.totalRecommended}/观{v.totalWatchCandidates})
                  </option>
                ))}
              </select>
            </label>
          ) : null}

          {/* 当日 18:00 / 21:00 场次切换 */}
          {slotsForDate.length > 0 ? (
            <div className="inline-flex items-center gap-1 rounded-xl bg-slate-100 p-1 text-xs">
              <Clock className="ml-1.5 h-3.5 w-3.5 text-slate-500" />
              {slotsForDate.map((s) => (
                <button
                  key={s}
                  type="button"
                  onClick={() => {
                    setSelectedSlot(s);
                    setSelectedVersion("");
                  }}
                  className={cn(
                    "rounded-lg px-2.5 py-1 font-semibold transition",
                    effectiveSlot === s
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
            onClick={handleTriggerFullMarketRescan}
            disabled={rescanDisabled}
            className={cn(
              "inline-flex items-center gap-1.5 rounded-xl px-3.5 py-2 text-xs font-bold shadow-2xs transition disabled:opacity-50",
              !isCompleteFullMarket && data
                ? "bg-amber-600 text-white hover:bg-amber-700"
                : "bg-blue-700 text-white hover:bg-blue-800"
            )}
          >
            <RefreshCw className={cn("h-3.5 w-3.5", rescanning ? "animate-spin" : "")} />
            {rescanning
              ? "全市场扫描中 (5,225股)..."
              : cooldownSec > 0 && isCompleteFullMarket
              ? `冷却中 ${cooldownSec}s`
              : isLegacyDualPool
              ? "立即升级全市场扫描 (5,225股)"
              : !isCompleteFullMarket && data
              ? "补全重扫全市场 (5,225股)"
              : "立即刷新扫描 (全市场5,225股)"}
          </button>
        </div>
      </section>

      {/* 全市场重扫成功 / 降级 / 失败反馈横幅 */}
      {rescanNotice ? (
        <div
          className={cn(
            "rounded-2xl border px-4 py-3 text-xs font-semibold",
            rescanNotice.startsWith("⚠️")
              ? "border-amber-300 bg-amber-50 text-amber-950"
              : "border-emerald-200 bg-emerald-50 text-emerald-950"
          )}
        >
          {rescanNotice}
        </div>
      ) : null}
      {rescanError ? (
        <div className="flex items-center gap-2 rounded-2xl border border-rose-300 bg-rose-50 px-4 py-3 text-xs font-semibold text-rose-900">
          <ShieldAlert className="h-4 w-4 shrink-0 text-rose-700" />
          <span>{rescanError}</span>
        </div>
      ) : null}

      {/* 四大体系状态概览卡片（明确区分 正式建议 vs 熔断拦截观察候选 / 策略本身0命中） */}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {SYSTEM_ORDER.map((sid) => {
          const m = SYSTEM_META[sid];
          const grp = data?.groups[sid];
          const formalCount = grp?.items.length ?? 0;
          const watchCount = grp?.watchItems?.length ?? 0;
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
                  <span className="text-sm font-semibold text-slate-700">正式建议</span>
                  <span
                    className={cn(
                      "text-2xl font-extrabold tabular-nums",
                      formalCount > 0 ? "text-blue-700" : "text-slate-400"
                    )}
                  >
                    {loading ? "..." : `${formalCount} 只`}
                  </span>
                </div>

                {/* 0 推荐根因或观察候选显式角标 */}
                {!loading && grp ? (
                  <div className="mt-2 min-h-[24px]">
                    {grp.emptyReasonKind === "circuit_breaker_blocked" && watchCount > 0 ? (
                      <button
                        type="button"
                        onClick={() => {
                          setActiveTab(sid);
                          setViewMode("watch");
                        }}
                        className="inline-flex items-center gap-1 rounded-lg border border-amber-300 bg-amber-50 px-2 py-0.5 text-[11px] font-bold text-amber-900 hover:bg-amber-100"
                      >
                        <AlertTriangle className="h-3 w-3 shrink-0 text-amber-700" />
                        被熔断拦截（原始命中 {watchCount} 只）→
                      </button>
                    ) : grp.emptyReasonKind === "no_strategy_match" ? (
                      <span className="inline-flex items-center rounded-lg border border-slate-200 bg-slate-50 px-2 py-0.5 text-[11px] font-semibold text-slate-600">
                        策略本身无符合条件标的（原始 0 只）
                      </span>
                    ) : grp.emptyReasonKind === "risk_source_degraded" ? (
                      <span className="inline-flex items-center rounded-lg border border-rose-200 bg-rose-50 px-2 py-0.5 text-[11px] font-semibold text-rose-800">
                        风控源降级拦截（Fail-Closed）
                      </span>
                    ) : watchCount > 0 ? (
                      <button
                        type="button"
                        onClick={() => {
                          setActiveTab(sid);
                          setViewMode("watch");
                        }}
                        className="inline-flex items-center gap-1 rounded-lg border border-amber-200 bg-amber-50/70 px-2 py-0.5 text-[11px] font-semibold text-amber-900 hover:bg-amber-100"
                      >
                        另有 {watchCount} 只观察候选 →
                      </button>
                    ) : (
                      <span className="text-[11px] text-slate-500">
                        一阶段粗筛 {grp.scannedCount} 只
                      </span>
                    )}
                  </div>
                ) : null}
              </div>

              <div className="mt-3 flex items-center justify-between border-t border-slate-100 pt-2.5 text-xs">
                <button
                  type="button"
                  onClick={() => setActiveTab(isSelected ? "all" : sid)}
                  className="font-semibold text-blue-700 hover:underline"
                >
                  {isSelected ? "显示全部精选" : "只看本体系"}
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

      {/* 全市场两阶段漏斗真实口径 & 宽度熔断状态条 */}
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
              Level {data.shortTermMarketContext.circuitBreakerLevel ?? 0} · {data.shortTermMarketContext.stage}（短线正式仓位上限 {data.shortTermMarketContext.maxPositionLabel}）
            </span>
            {funnel?.mode === "full_market_2stage" ? (
              <span className="font-semibold text-slate-800">
                ｜ 全市场扫描 {funnel.scannedValidCount} / {funnel.catalogTotal} 只 · 粗筛候选{" "}
                {funnel.coarseCandidateCount} 只 · 排雷拦截 {funnel.riskVetoedCount} 只
              </span>
            ) : data.dualPoolSummary ? (
              <span className="text-slate-700">
                ｜ 旧版双池快照：核心池 {data.dualPoolSummary.corePoolEvaluated} + 池外雷达{" "}
                {data.dualPoolSummary.radarExternalEvaluated}（排雷拦截{" "}
                {data.dualPoolSummary.cninfoRiskVetoedCount} 只）
              </span>
            ) : null}
          </div>
          <Link
            href="/research/discovery"
            className="font-bold underline underline-offset-2 hover:opacity-80"
          >
            查看全市场雷达与 OOS 闭环 →
          </Link>
        </section>
      ) : null}

      {/* 跨模型共振条（仅基于正式建议） */}
      {data && data.crossSystemResonances.length > 0 && viewMode === "formal" ? (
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

      {/* 扫描结果操作栏：正式建议 / 观察候选 切换 + 体系标签 + 一键批量冻结 + 漏斗与云端状态 */}
      <div className="space-y-3">
        {/* 正式建议 vs 观察候选 主视角切换条 */}
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-slate-200 bg-slate-50/90 px-3.5 py-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => setViewMode("formal")}
              className={cn(
                "inline-flex items-center gap-1.5 rounded-xl border px-3.5 py-1.5 text-xs font-bold transition",
                viewMode === "formal"
                  ? "border-blue-700 bg-blue-700 text-white shadow-2xs"
                  : "border-slate-200 bg-white text-slate-700 hover:bg-slate-100"
              )}
            >
              <ShieldCheck className="h-3.5 w-3.5" />
              正式建议（受熔断控制 · {dailyBatchStatus.totalFormalCount} 只）
            </button>
            <button
              type="button"
              onClick={() => setViewMode("watch")}
              className={cn(
                "inline-flex items-center gap-1.5 rounded-xl border px-3.5 py-1.5 text-xs font-bold transition",
                viewMode === "watch"
                  ? "border-amber-600 bg-amber-600 text-white shadow-2xs"
                  : "border-amber-200 bg-amber-50 text-amber-950 hover:bg-amber-100"
              )}
            >
              <Eye className="h-3.5 w-3.5" />
              观察候选（忽略熔断，仅看策略本身命中 · {dailyBatchStatus.totalWatchCount} 只）
            </button>
          </div>

          {viewMode === "watch" ? (
            <span className="text-xs font-semibold text-amber-900">
              ⚠️ 仅展示被 Level 2 熔断/体制拦截但策略与公告排雷均达标的候选，严禁直接按正式仓位追高
            </span>
          ) : dailyBatchStatus.totalWatchCount > 0 ? (
            <span className="text-xs font-medium text-slate-600">
              短线/20CM 当前有{" "}
              <strong className="text-amber-800">{dailyBatchStatus.totalWatchCount} 只</strong>{" "}
              策略命中标的被熔断拦截，可切至「观察候选」复盘核验
            </span>
          ) : null}
        </div>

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
              {viewMode === "watch"
                ? `全部观察候选（${dailyBatchStatus.totalWatchCount}）`
                : "全部精选（各体系前2）"}
            </button>
            {SYSTEM_ORDER.map((sid) => {
              const cnt =
                viewMode === "watch"
                  ? data?.groups[sid]?.watchItems?.length ?? 0
                  : data?.groups[sid]?.items.length ?? 0;
              return (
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
                  {SYSTEM_META[sid].shortTitle}（{cnt}）
                </button>
              );
            })}
          </div>

          {/* 一键批量冻结当日正式推荐 */}
          {data && dailyBatchStatus.eligibleItems.length > 0 && viewMode === "formal" ? (
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={handleBatchFreeze}
                disabled={dailyBatchStatus.unfrozenItems.length === 0}
                className={cn(
                  "inline-flex items-center gap-1.5 rounded-xl px-3.5 py-2 text-xs font-bold shadow-2xs transition",
                  dailyBatchStatus.unfrozenItems.length === 0
                    ? "border border-emerald-200 bg-emerald-50 text-emerald-700"
                    : "bg-emerald-700 text-white hover:bg-emerald-800 active:scale-95"
                )}
              >
                {dailyBatchStatus.unfrozenItems.length === 0 ? (
                  <>
                    <CheckCircle2 className="h-3.5 w-3.5" />
                    当日正式推荐已全部入档（{dailyBatchStatus.eligibleItems.length}只）
                  </>
                ) : (
                  <>
                    <Layers className="h-3.5 w-3.5" />
                    一键批量冻结当日推荐（待入档 {dailyBatchStatus.unfrozenItems.length}/
                    {dailyBatchStatus.eligibleItems.length} 只）
                  </>
                )}
              </button>
              {dailyBatchStatus.frozenCountForDate > 0 ? (
                <Link
                  href={archiveHref}
                  className="inline-flex items-center gap-1 rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs font-semibold text-blue-700 hover:bg-blue-50"
                >
                  查看 {effectiveDate} 档案 →
                </Link>
              ) : null}
            </div>
          ) : null}
        </div>

        {/* 真实扫描漏斗口径 + 数据源 + 风控 + 云端持久化状态栏 */}
        {data && sourceBadge && storageBadge ? (
          <div className="flex flex-wrap items-center gap-2 text-xs font-medium text-slate-600">
            <span className="font-semibold text-slate-800">
              {data.fromArchive ? "归档快照" : "实时扫描"} · {data.selectedDate ?? "--"}（
              {data.selectedSlot ?? "--"}）·{" "}
              {funnel?.mode === "full_market_2stage"
                ? `全市场扫描 ${funnel.scannedValidCount} / ${funnel.catalogTotal} 只 · 粗筛候选 ${funnel.coarseCandidateCount} 只 · 排雷拦截 ${funnel.riskVetoedCount} 只`
                : `旧版双池扫描 ${data.universeTotal} 只`}
            </span>

            {funnel?.mode === "full_market_2stage" ? (
              funnel.isComplete ? (
                <span className="rounded-full border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-[11px] font-semibold text-emerald-700">
                  ✅ 全市场完整（{(funnel.scanDurationMs / 1000).toFixed(1)}s）
                </span>
              ) : (
                <span className="rounded-full border border-amber-300 bg-amber-50 px-2 py-0.5 text-[11px] font-semibold text-amber-900">
                  ⚠️ 快照不完整（{funnel.scannedValidCount}/{funnel.catalogTotal} 只），建议重扫补全
                </span>
              )
            ) : (
              <span className="rounded-full border border-amber-300 bg-amber-50 px-2 py-0.5 text-[11px] font-semibold text-amber-900">
                ⚠️ 旧版非全市场快照，点击右上角重扫升级 5,225 股漏斗
              </span>
            )}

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
            {viewMode === "watch"
              ? activeTab !== "all"
                ? `${SYSTEM_META[activeTab].shortTitle}：忽略熔断后策略本身亦无符合条件的标的（原始命中 0 只）`
                : "忽略熔断后，当前暂无被熔断拦截的观察候选标的（0 只）"
              : activeGroup?.emptyReasonKind === "circuit_breaker_blocked"
              ? `${activeGroup.title}：正式建议为 0 只 — 被 Level 2 熔断/弱势体制拦截（原始命中 ${
                  activeGroup.circuitBlockedCount ?? activeTabWatchCount
                } 只）`
              : activeGroup?.emptyReasonKind === "no_strategy_match"
              ? `${activeGroup.title}：策略本身无符合条件标的（原始命中 0 只）`
              : activeGroup?.emptyReasonKind === "risk_source_degraded"
              ? `${activeGroup.title}：公告风控源降级拦截（Fail-Closed · 0 只输出）`
              : data?.shortTermMarketContext?.circuitBreakerTriggered
              ? "当前市场触发 Level 2 空仓熔断防守（正式推荐为 0 只）"
              : "策略本身无符合条件标的（0 只输出）"}
          </div>
          <p className="mt-1.5 text-xs text-slate-600">
            {activeGroup?.emptyReasonDetail ??
              "严守空仓优先原则：当市场触发熔断、公告风控异常或无标的满足策略量化门槛时，正式建议坚持 0 只输出，绝不凑数。"}
          </p>
          {viewMode === "formal" && activeTabWatchCount > 0 ? (
            <button
              type="button"
              onClick={() => setViewMode("watch")}
              className="mt-4 inline-flex items-center gap-1.5 rounded-xl bg-amber-600 px-4 py-2 text-xs font-bold text-white shadow-2xs hover:bg-amber-700"
            >
              <Eye className="h-3.5 w-3.5" />
              切换至「观察候选」查看这 {activeTabWatchCount} 只策略命中标的 →
            </button>
          ) : null}
        </div>
      ) : (
        <div className="space-y-4">
          {displayedItems.map((item) => (
            <RecommendationCard
              key={`${viewMode}-${item.id}`}
              item={item}
              showSystemBadge={activeTab === "all"}
              scanDate={effectiveDate}
              scanSlot={effectiveSlot}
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
