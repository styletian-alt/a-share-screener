"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import {
  Ban,
  Calendar,
  CheckCircle2,
  ClipboardCheck,
  Download,
  Layers,
  Loader2,
  Lock,
  PlusCircle,
  RefreshCw,
  Save,
  ShieldAlert,
  Sparkles,
  TrendingUp,
} from "lucide-react";
import { useAppState } from "@/components/AppStateProvider";
import {
  buildFreezeDraftFromRecommendation,
  getSnapshotArchiveDate,
  isRecommendationEligibleForFreeze,
  useResearchArchive,
  type ArchiveReviewOverride,
} from "@/lib/research/archive-store";
import {
  ARCHIVE_REVIEW_STATUS_META,
  type ArchiveLiveTrackResult,
  type ArchiveReviewStatus,
  type ArchiveTrackRequestItem,
} from "@/lib/research/archive-tracker";
import { RESEARCH_POOL_META, SYSTEM_META } from "@/lib/research/catalog";
import type { DailyScanDateSummary } from "@/lib/research/daily-scan-store";
import type { LiveRecommendationItem } from "@/lib/research/recommendation-engine";
import { aggregateSeparatedPerformance } from "@/lib/research/scorers";
import type {
  PredictionSnapshot,
  ResearchPool,
  SystemId,
  VerificationEntry,
  VerificationOutcome,
} from "@/lib/research/types";
import { formatBeijingDateTime, getBeijingDateStr } from "@/lib/time/beijing";
import { cn } from "@/lib/utils";
import type { RecommendationsApiPayload } from "./RecommendationPanel";
import {
  EvidenceBadge,
  GovernanceNoticeBanner,
  PoolBadge,
  SystemBadge,
} from "./ResearchCommon";

const POOL_TABS: Array<{ id: ResearchPool | "all"; label: string }> = [
  { id: "all", label: "全部档案" },
  { id: "formal", label: "正式研究池" },
  { id: "conditional", label: "条件观察池" },
  { id: "lurking", label: "潜伏研究池" },
  { id: "eliminated", label: "已淘汰/证伪" },
];

const WINDOWS: Array<{ days: number; label: string }> = [
  { days: 5, label: "近5日" },
  { days: 20, label: "近20日" },
  { days: 60, label: "近60日" },
  { days: 120, label: "近120日" },
];

const SYSTEM_ORDER: SystemId[] = [
  "short-term",
  "value-reval",
  "ai-industry",
  "chinext-20cm",
];

const STATUS_OPTIONS: ArchiveReviewStatus[] = [
  "holding",
  "take_profit",
  "stop_loss",
  "unfilled",
  "falsified",
];

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

interface ScanProbeResult {
  date: string;
  found: boolean;
  payload: RecommendationsApiPayload | null;
  availableDates: DailyScanDateSummary[];
}

function outcomeToStatus(outcome: VerificationOutcome): ArchiveReviewStatus {
  if (outcome === "triggered_win") return "take_profit";
  if (outcome === "triggered_loss") return "stop_loss";
  if (outcome === "not_fillable" || outcome === "cancelled") return "unfilled";
  if (outcome === "invalidated") return "falsified";
  return "holding";
}

function formatPriceOpt(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "--";
  return `¥${v.toFixed(2)}`;
}

function formatSignedPct(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "--";
  return `${v > 0 ? "+" : ""}${v.toFixed(2)}%`;
}

export function ArchiveView() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const { selectedResearchDate, setSelectedResearchDate, showToast } = useAppState();
  const {
    snapshots,
    verifications,
    reviewOverrides,
    resonances,
    getEffectivePool,
    freezeSnapshotsBatch,
    appendVerification,
    updateReviewOverride,
  } = useResearchArchive();

  const rawUrlDate = searchParams.get("date")?.trim() ?? "";
  const urlDate = ISO_DATE_RE.test(rawUrlDate) ? rawUrlDate : "";

  // 支持「按指定日期查看」与「按累计窗口查看」两种模式切换
  const [viewMode, setViewMode] = useState<"date" | "window">("date");
  const [poolFilter, setPoolFilter] = useState<ResearchPool | "all">("all");
  const [systemFilter, setSystemFilter] = useState<SystemId | "all">("all");
  const [windowDays, setWindowDays] = useState<number>(20);
  const [nowMs] = useState<number>(() => Date.now());

  // 探测所选日期的四大投研扫描快照（archiveOnly=true 绝不触发重扫）
  const [scanProbe, setScanProbe] = useState<ScanProbeResult | null>(null);
  const [scanProbeLoading, setScanProbeLoading] = useState(false);

  // 实盘 K 线跟踪状态
  const [trackMap, setTrackMap] = useState<Record<string, ArchiveLiveTrackResult>>({});
  const [trackingLoading, setTrackingLoading] = useState(false);

  // 决定当前生效的档案日期（URL ?date= > 全局共享日期 > 最近扫描/档案日期 > 今日北京时间）
  const latestFrozenDate = useMemo(() => {
    const dates = snapshots.map(getSnapshotArchiveDate).filter((d) => ISO_DATE_RE.test(d));
    dates.sort();
    return dates.length > 0 ? dates[dates.length - 1] : "";
  }, [snapshots]);

  const fallbackProbeDate = scanProbe?.availableDates[0]?.date ?? "";
  const effectiveDate =
    urlDate || selectedResearchDate || latestFrozenDate || fallbackProbeDate || getBeijingDateStr();

  // 将 URL 日期同步进全局共享状态，确保顶栏返回「四大投研」时自动携带
  useEffect(() => {
    if (urlDate && urlDate !== selectedResearchDate) {
      setSelectedResearchDate(urlDate);
    }
  }, [urlDate, selectedResearchDate, setSelectedResearchDate]);

  // 探测指定日期的扫描快照与全部已扫描历史日期列表
  useEffect(() => {
    const controller = new AbortController();
    const targetDate = effectiveDate;
    const url = `/api/research/recommendations?date=${encodeURIComponent(targetDate)}&archiveOnly=true`;

    fetch(url, { cache: "no-store", signal: controller.signal })
      .then(async (res) => {
        const json = (await res.json()) as RecommendationsApiPayload & {
          found?: boolean;
          availableDates?: DailyScanDateSummary[];
        };
        const availableDates = Array.isArray(json.availableDates) ? json.availableDates : [];
        const hasPayload = Boolean(res.ok && json.found !== false && json.groups);
        setScanProbe({
          date: targetDate,
          found: hasPayload,
          payload: hasPayload ? json : null,
          availableDates,
        });
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setScanProbe((prev) =>
            prev ? { ...prev, date: targetDate, found: false, payload: null } : null
          );
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setScanProbeLoading(false);
      });

    return () => {
      controller.abort();
    };
  }, [effectiveDate]);

  const handleDateChange = (nextDate: string) => {
    const clean = ISO_DATE_RE.test(nextDate) ? nextDate : "";
    setViewMode("date");
    setScanProbeLoading(Boolean(clean));
    setSelectedResearchDate(clean);
    router.replace(clean ? `/archive?date=${encodeURIComponent(clean)}` : "/archive", {
      scroll: false,
    });
  };

  // 合并「已冻结档案日期」与「四大投研历史扫描日期」供下拉快选
  const mergedDateOptions = useMemo(() => {
    const frozenByDate = new Map<string, number>();
    for (const s of snapshots) {
      const d = getSnapshotArchiveDate(s);
      frozenByDate.set(d, (frozenByDate.get(d) ?? 0) + 1);
    }
    const scanByDate = new Map<string, DailyScanDateSummary>();
    for (const item of scanProbe?.availableDates ?? []) {
      scanByDate.set(item.date, item);
    }
    const allDates = new Set<string>([...frozenByDate.keys(), ...scanByDate.keys()]);
    if (ISO_DATE_RE.test(effectiveDate)) allDates.add(effectiveDate);

    return Array.from(allDates)
      .sort((a, b) => (a < b ? 1 : -1))
      .map((date) => ({
        date,
        frozenCount: frozenByDate.get(date) ?? 0,
        scanSummary: scanByDate.get(date) ?? null,
      }));
  }, [snapshots, scanProbe?.availableDates, effectiveDate]);

  // 识别当前选中日期是否存在尚未冻结的四大投研扫描快照
  const scanSyncInfo = useMemo(() => {
    if (!scanProbe || scanProbe.date !== effectiveDate || !scanProbe.found || !scanProbe.payload) {
      return { hasScan: false, eligibleItems: [] as LiveRecommendationItem[], unfrozenItems: [] as LiveRecommendationItem[] };
    }
    const allItems = SYSTEM_ORDER.flatMap((sid) => scanProbe.payload?.groups[sid]?.items ?? []);
    const eligibleItems = allItems.filter(isRecommendationEligibleForFreeze);

    const frozenKeys = new Set<string>();
    for (const s of snapshots) {
      if (getSnapshotArchiveDate(s) === effectiveDate) {
        frozenKeys.add(`${s.stockCode.toUpperCase()}::${s.systemId}`);
      }
    }
    const unfrozenItems = eligibleItems.filter(
      (item) => !frozenKeys.has(`${item.code.toUpperCase()}::${item.systemId}`)
    );
    return { hasScan: true, eligibleItems, unfrozenItems };
  }, [scanProbe, effectiveDate, snapshots]);

  const handleSyncScanToArchive = () => {
    if (!scanSyncInfo.hasScan || scanSyncInfo.eligibleItems.length === 0) return;
    const drafts = scanSyncInfo.eligibleItems.map((item) =>
      buildFreezeDraftFromRecommendation(item, {
        scanDate: effectiveDate,
        slot: scanProbe?.payload?.selectedSlot,
      })
    );
    const res = freezeSnapshotsBatch(drafts);
    if (res.added.length > 0) {
      showToast(
        `已从四大投研同步冻结 ${effectiveDate} 共 ${res.added.length} 只标的（已生成防篡改指纹）`
      );
    } else {
      showToast(`${effectiveDate} 该日推荐已全部在档案库中`);
    }
  };

  // 按当前模式（指定日期 / 累计窗口）过滤基础范围快照
  const scopedSnapshots = useMemo(() => {
    if (viewMode === "date") {
      return snapshots.filter((s) => getSnapshotArchiveDate(s) === effectiveDate);
    }
    const cutoff = nowMs - windowDays * 24 * 60 * 60 * 1000;
    return snapshots.filter((s) => {
      const d = getSnapshotArchiveDate(s);
      const ts = ISO_DATE_RE.test(d)
        ? Date.parse(`${d}T15:00:00+08:00`)
        : new Date(s.frozenAt).getTime();
      return ts >= cutoff;
    });
  }, [snapshots, viewMode, effectiveDate, windowDays, nowMs]);

  const scopedPoolCounts = useMemo(() => {
    const counts: Record<ResearchPool, number> = {
      formal: 0,
      conditional: 0,
      lurking: 0,
      eliminated: 0,
    };
    for (const s of scopedSnapshots) {
      counts[getEffectivePool(s)] += 1;
    }
    return counts;
  }, [scopedSnapshots, getEffectivePool]);

  const filteredSnapshots = useMemo(() => {
    return scopedSnapshots.filter((s) => {
      if (poolFilter !== "all" && getEffectivePool(s) !== poolFilter) return false;
      if (systemFilter !== "all" && s.systemId !== systemFilter) return false;
      return true;
    });
  }, [scopedSnapshots, poolFilter, systemFilter, getEffectivePool]);

  const scopeMetrics = useMemo(() => {
    const label =
      viewMode === "date"
        ? `指定日期 ${effectiveDate}`
        : `最近 ${windowDays} 日（累计窗口）`;
    return aggregateSeparatedPerformance(filteredSnapshots, verifications, label);
  }, [filteredSnapshots, verifications, viewMode, effectiveDate, windowDays]);

  const attemptedTrackIdsRef = useRef<Set<string>>(new Set());

  const fetchArchiveLiveTracks = useCallback(
    async (targetSnaps: PredictionSnapshot[]): Promise<ArchiveLiveTrackResult[]> => {
      if (targetSnaps.length === 0) return [];
      const payloadItems: ArchiveTrackRequestItem[] = targetSnaps.slice(0, 60).map((s) => ({
        snapshotId: s.id,
        stockCode: s.stockCode,
        stockName: s.stockName,
        scanDate: getSnapshotArchiveDate(s),
        latestCloseAtFreeze: s.tradePlan.latestClose,
        buyZoneLow: s.tradePlan.buyZoneLow,
        buyZoneHigh: s.tradePlan.buyZoneHigh,
        maxAcceptablePrice: s.tradePlan.maxAcceptablePrice,
        takeProfit1: s.tradePlan.takeProfit1,
        stopLossTrigger: s.tradePlan.stopLossTrigger,
      }));
      const res = await fetch("/api/research/archive", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "track", items: payloadItems }),
      });
      const json = (await res.json()) as {
        ok?: boolean;
        tracks?: ArchiveLiveTrackResult[];
      };
      if (res.ok && json.ok && Array.isArray(json.tracks)) {
        return json.tracks;
      }
      return [];
    },
    []
  );

  // 手动点击刷新：拉取当前展示档案的真实 K 线实盘跟踪数据
  const runLiveTrack = useCallback(
    async (targetSnaps: PredictionSnapshot[]) => {
      if (targetSnaps.length === 0) return;
      setTrackingLoading(true);
      try {
        const tracks = await fetchArchiveLiveTracks(targetSnaps);
        if (tracks.length > 0) {
          setTrackMap((prev) => {
            const next = { ...prev };
            for (const t of tracks) {
              next[t.snapshotId] = t;
            }
            return next;
          });
        }
      } catch {
        // 忽略单次行情跟踪网络波动，界面仍展示已冻结锚点与人工记录
      } finally {
        setTrackingLoading(false);
      }
    },
    [fetchArchiveLiveTracks]
  );

  // 自动异步跟踪当前视图中尚未拉取 K 线的归档标的
  useEffect(() => {
    const missing = filteredSnapshots.filter(
      (s) => !attemptedTrackIdsRef.current.has(s.id)
    );
    if (missing.length === 0) return;
    for (const s of missing) {
      attemptedTrackIdsRef.current.add(s.id);
    }
    let cancelled = false;
    void fetchArchiveLiveTracks(missing)
      .then((tracks) => {
        if (cancelled || tracks.length === 0) return;
        setTrackMap((prev) => {
          const next = { ...prev };
          for (const t of tracks) {
            next[t.snapshotId] = t;
          }
          return next;
        });
      })
      .catch(() => {
        for (const s of missing) {
          attemptedTrackIdsRef.current.delete(s.id);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [filteredSnapshots, fetchArchiveLiveTracks]);

  const handleExportJson = () => {
    const blob = new Blob(
      [
        JSON.stringify(
          {
            exportedAt: new Date().toISOString(),
            governance: "immutable_prediction_archive_v2",
            snapshots,
            verifications,
            reviewOverrides,
          },
          null,
          2
        ),
      ],
      { type: "application/json" }
    );
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `qingpan-archive-${getBeijingDateStr()}.json`;
    a.click();
    URL.revokeObjectURL(url);
    showToast("已导出不可篡改预测档案与复盘备注 JSON 备份");
  };

  const researchHref = effectiveDate
    ? `/research?date=${encodeURIComponent(effectiveDate)}`
    : "/research";

  return (
    <div className="space-y-5 px-4 py-5 md:px-6">
      {/* 顶栏 */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-900">
            三池与预测档案 · 预期 vs 实盘复盘
          </h1>
          <p className="mt-1 text-sm text-slate-600">
            与「四大投研」双向日期联动 · 原始冻结快照不可篡改（保留防篡改指纹），独立记录实盘跟踪状态与复盘归因备注。
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => void runLiveTrack(filteredSnapshots)}
            disabled={trackingLoading || filteredSnapshots.length === 0}
            className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50"
          >
            <RefreshCw className={cn("h-3.5 w-3.5", trackingLoading ? "animate-spin" : "")} />
            刷新实盘跟踪
          </button>
          <button
            type="button"
            onClick={handleExportJson}
            className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50"
          >
            <Download className="h-3.5 w-3.5" />
            导出备份
          </button>
          <Link
            href={researchHref}
            className="inline-flex items-center gap-1.5 rounded-xl bg-blue-700 px-3.5 py-2 text-xs font-semibold text-white hover:bg-blue-800"
          >
            <PlusCircle className="h-3.5 w-3.5" />
            去四大投研（{effectiveDate}）
          </Link>
        </div>
      </div>

      {/* 统一「档案日期」选择器 + 「按指定日期 / 按累计窗口」模式切换条（与四大投研样式一致） */}
      <section className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-slate-200 bg-white px-4 py-3 shadow-2xs">
        <div className="flex flex-wrap items-center gap-2.5">
          {/* 模式切换器 */}
          <div className="inline-flex items-center rounded-xl bg-slate-100 p-1 text-xs">
            <button
              type="button"
              onClick={() => setViewMode("date")}
              className={cn(
                "rounded-lg px-3 py-1 font-bold transition",
                viewMode === "date"
                  ? "bg-white text-blue-700 shadow-2xs"
                  : "text-slate-600 hover:text-slate-900"
              )}
            >
              按指定日期查看
            </button>
            <button
              type="button"
              onClick={() => setViewMode("window")}
              className={cn(
                "rounded-lg px-3 py-1 font-bold transition",
                viewMode === "window"
                  ? "bg-white text-blue-700 shadow-2xs"
                  : "text-slate-600 hover:text-slate-900"
              )}
            >
              按累计窗口查看
            </button>
          </div>

          {viewMode === "date" ? (
            <>
              <label className="inline-flex items-center gap-2 rounded-xl border border-slate-200 bg-slate-50 px-3 py-1.5 text-sm">
                <Calendar className="h-4 w-4 text-blue-700 shrink-0" />
                <span className="text-xs font-semibold text-slate-600">档案日期</span>
                <input
                  type="date"
                  aria-label="选择档案日期"
                  value={effectiveDate}
                  onChange={(e) => handleDateChange(e.target.value)}
                  className="bg-transparent text-sm font-bold text-slate-900 focus:outline-none"
                />
              </label>

              {mergedDateOptions.length > 0 ? (
                <select
                  aria-label="历史档案与扫描日期列表"
                  value={effectiveDate}
                  onChange={(e) => handleDateChange(e.target.value)}
                  className="rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs font-semibold text-slate-700"
                >
                  {mergedDateOptions.map((opt) => (
                    <option key={opt.date} value={opt.date}>
                      {opt.date}（已冻 {opt.frozenCount} 只
                      {opt.scanSummary
                        ? ` · 扫描 ${opt.scanSummary.totalRecommended} 只`
                        : ""}
                      ）
                    </option>
                  ))}
                </select>
              ) : null}
            </>
          ) : (
            <div className="flex items-center gap-1 rounded-xl bg-slate-100 p-1">
              {WINDOWS.map((w) => (
                <button
                  key={w.days}
                  type="button"
                  onClick={() => setWindowDays(w.days)}
                  className={cn(
                    "rounded-lg px-3 py-1 text-xs font-semibold transition",
                    windowDays === w.days
                      ? "bg-white text-blue-700 shadow-2xs"
                      : "text-slate-600 hover:text-slate-900"
                  )}
                >
                  {w.label}
                </button>
              ))}
            </div>
          )}
        </div>

        <div className="flex items-center gap-2 text-xs text-slate-500 tabular-nums">
          <span>
            当前视图：<strong className="text-slate-900">{scopedSnapshots.length}</strong> 条档案（总库{" "}
            {snapshots.length} 条）
          </span>
          {scanProbeLoading ? <Loader2 className="h-3.5 w-3.5 animate-spin text-blue-600" /> : null}
        </div>
      </section>

      {/* 未冻结扫描快照智能提示与一键同步冻结入口（仅在指定日期存在未冻结扫描快照时出现） */}
      {viewMode === "date" && scanSyncInfo.hasScan && scanSyncInfo.unfrozenItems.length > 0 ? (
        <section className="flex flex-col gap-3 rounded-2xl border border-emerald-300 bg-emerald-50/70 px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between">
          <div className="space-y-0.5 text-xs text-emerald-950">
            <div className="flex flex-wrap items-center gap-2 text-sm font-bold text-emerald-900">
              <Layers className="h-4 w-4 text-emerald-700" />
              <span>
                检测到 {effectiveDate} 存在四大投研扫描快照（共 {scanSyncInfo.eligibleItems.length} 只合规推荐），
                {scopedSnapshots.length === 0
                  ? "尚未手动冻结入三池档案"
                  : `尚有 ${scanSyncInfo.unfrozenItems.length} 只未入档`}
              </span>
            </div>
            <p className="text-emerald-900/80">
              点击右侧按钮即可将该日扫描快照一键冻结入不可篡改档案（自动生成独立防篡改指纹 <code className="font-mono">FP-*</code>，并立即开启实盘收益对照）。
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={handleSyncScanToArchive}
              className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-700 px-4 py-2 text-xs font-bold text-white shadow-xs transition hover:bg-emerald-800 active:scale-95"
            >
              <Lock className="h-3.5 w-3.5" />
              一键同步/冻结该日快照（+{scanSyncInfo.unfrozenItems.length}只）
            </button>
            <Link
              href={researchHref}
              className="rounded-xl border border-emerald-300 bg-white px-3 py-2 text-xs font-semibold text-emerald-800 hover:bg-emerald-50"
            >
              去投研页逐只查看
            </Link>
          </div>
        </section>
      ) : null}

      <GovernanceNoticeBanner
        dataGaps={[
          "原始冻结快照严格遵循不可篡改原则（保留 FP-* 防篡改指纹）；手动状态流转与复盘归因备注独立保存，不覆盖初始预测锚点。",
        ]}
      />

      {/* 三池统计条 + 跨模型共振 */}
      <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-5">
        {(["formal", "conditional", "lurking", "eliminated"] as ResearchPool[]).map((p) => {
          const m = RESEARCH_POOL_META[p];
          return (
            <button
              key={p}
              type="button"
              onClick={() => setPoolFilter(poolFilter === p ? "all" : p)}
              className={cn(
                "rounded-xl border bg-white p-3 text-left transition",
                poolFilter === p ? "border-blue-500 ring-1 ring-blue-500" : "border-slate-200"
              )}
            >
              <div className="text-[11px] font-medium text-slate-500">{m.label}</div>
              <div className="mt-1 text-xl font-bold text-slate-900 tabular-nums">
                {scopedPoolCounts[p]}
              </div>
            </button>
          );
        })}

        <div className="col-span-2 rounded-xl border border-indigo-200 bg-indigo-50/50 p-3 sm:col-span-1">
          <div className="flex items-center gap-1 text-[11px] font-semibold text-indigo-800">
            <Sparkles className="h-3.5 w-3.5" />
            全库跨模型共振
          </div>
          <div className="mt-1 text-xl font-bold text-indigo-900 tabular-nums">
            {resonances.length}
          </div>
        </div>
      </div>

      {/* 分口径统计面板 */}
      <section className="rounded-xl border border-slate-200 bg-white p-4 shadow-2xs">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-bold text-slate-900">
              分口径实盘验证绩效（{scopeMetrics.windowLabel}）
            </h2>
            <p className="text-[11px] text-slate-500">{scopeMetrics.note}</p>
          </div>
          <span className="text-[11px] font-medium text-slate-500">
            信号成功率 ≠ 模拟成交率 ≠ 交易胜率与扣费后净 EV
          </span>
        </div>

        <div className="mt-3 grid grid-cols-2 gap-2.5 sm:grid-cols-4 lg:grid-cols-7">
          {[
            {
              label: "冻结样本 / 已验证",
              val: `${scopeMetrics.totalSnapshots} / ${scopeMetrics.verifiedCount}`,
            },
            {
              label: "信号成功率（形态）",
              val:
                scopeMetrics.signalSuccessRate !== null
                  ? `${scopeMetrics.signalSuccessRate}%`
                  : "--",
            },
            {
              label: "实际模拟成交率",
              val:
                scopeMetrics.simulatedFillRate !== null
                  ? `${scopeMetrics.simulatedFillRate}%`
                  : "--",
            },
            {
              label: "可成交交易胜率",
              val: scopeMetrics.tradeWinRate !== null ? `${scopeMetrics.tradeWinRate}%` : "--",
            },
            {
              label: "净盈亏比",
              val:
                scopeMetrics.netPayoffRatio !== null ? `${scopeMetrics.netPayoffRatio}x` : "--",
            },
            {
              label: "扣费后净 EV",
              val:
                scopeMetrics.netEvPct !== null
                  ? `${scopeMetrics.netEvPct > 0 ? "+" : ""}${scopeMetrics.netEvPct}%`
                  : "--",
            },
            {
              label: "最大回撤 / 尾部亏损",
              val:
                scopeMetrics.maxDrawdownPct !== null
                  ? `${scopeMetrics.maxDrawdownPct}% / ${scopeMetrics.tailLossPct ?? "--"}%`
                  : "--",
            },
          ].map((metric) => (
            <div
              key={metric.label}
              className="rounded-lg border border-slate-100 bg-slate-50/70 p-2.5"
            >
              <div className="text-[10px] text-slate-500">{metric.label}</div>
              <div className="mt-1 text-sm font-bold text-slate-900 tabular-nums">{metric.val}</div>
            </div>
          ))}
        </div>
      </section>

      {/* 筛选栏 */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap gap-1.5">
          {POOL_TABS.map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => setPoolFilter(t.id)}
              className={cn(
                "rounded-full border px-3 py-1 text-xs font-medium transition",
                poolFilter === t.id
                  ? "border-blue-700 bg-blue-700 text-white"
                  : "border-slate-200 bg-white text-slate-600 hover:bg-slate-50"
              )}
            >
              {t.label}
            </button>
          ))}
        </div>

        <select
          aria-label="按四大体系筛选"
          value={systemFilter}
          onChange={(e) => setSystemFilter(e.target.value as SystemId | "all")}
          className="rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs text-slate-700"
        >
          <option value="all">全部四大体系</option>
          {(Object.keys(SYSTEM_META) as SystemId[]).map((sid) => (
            <option key={sid} value={sid}>
              {SYSTEM_META[sid].shortTitle}
            </option>
          ))}
        </select>
      </div>

      {/* 档案列表（「预期 vs 实盘」双栏对照卡片） */}
      {filteredSnapshots.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-slate-300 bg-white p-8 text-center">
          <Lock className="mx-auto h-8 w-8 text-slate-400" />
          <h3 className="mt-2 text-sm font-bold text-slate-800">
            {viewMode === "date"
              ? `${effectiveDate} 暂无已冻结的预测档案`
              : `最近 ${windowDays} 日内暂无符合条件的冻结档案`}
          </h3>
          <p className="mx-auto mt-1 max-w-lg text-xs text-slate-500">
            {viewMode === "date" && scanSyncInfo.hasScan && scanSyncInfo.eligibleItems.length > 0
              ? `该日存在 ${scanSyncInfo.eligibleItems.length} 只四大投研扫描推荐，可点击下方按钮一键同步冻结入档。`
              : "请切换顶部「档案日期」或切至「按累计窗口查看」，也可前往四大投研工作台批量冻结当日推荐。"}
          </p>
          <div className="mt-4 flex flex-wrap justify-center gap-2">
            {viewMode === "date" && scanSyncInfo.hasScan && scanSyncInfo.eligibleItems.length > 0 ? (
              <button
                type="button"
                onClick={handleSyncScanToArchive}
                className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-700 px-4 py-2 text-xs font-bold text-white hover:bg-emerald-800"
              >
                <Layers className="h-3.5 w-3.5" />
                一键同步冻结 {effectiveDate} 扫描快照（{scanSyncInfo.eligibleItems.length}只）
              </button>
            ) : null}
            {viewMode === "date" && snapshots.length > 0 ? (
              <button
                type="button"
                onClick={() => setViewMode("window")}
                className="rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-100"
              >
                切换至累计窗口查看全部 {snapshots.length} 条档案
              </button>
            ) : null}
            <Link
              href={researchHref}
              className="rounded-xl border border-blue-200 bg-blue-50 px-3.5 py-2 text-xs font-semibold text-blue-700 hover:bg-blue-100"
            >
              前往四大投研工作台
            </Link>
          </div>
        </div>
      ) : (
        <div className="space-y-4">
          {filteredSnapshots.map((snap) => {
            const snapVers = verifications.filter((v) => v.snapshotId === snap.id);
            return (
              <ArchiveComparisonCard
                key={snap.id}
                snap={snap}
                effectivePool={getEffectivePool(snap)}
                verifications={snapVers}
                override={reviewOverrides[snap.id]}
                liveTrack={trackMap[snap.id]}
                trackingLoading={trackingLoading}
                onUpdateReview={(patch) => {
                  updateReviewOverride(snap.id, patch);
                  if (patch.status) {
                    showToast(
                      `已将「${snap.stockName}」实盘状态更新为：${ARCHIVE_REVIEW_STATUS_META[patch.status].label}`
                    );
                  } else if (patch.attributionNote !== undefined) {
                    showToast(`已保存「${snap.stockName}」复盘归因备注`);
                  }
                }}
                onAppendVerification={(entry) => {
                  appendVerification(entry);
                  showToast(`已为「${snap.stockName}」追加 T+1 实盘验证记录`);
                }}
              />
            );
          })}
        </div>
      )}
    </div>
  );
}

function ArchiveComparisonCard({
  snap,
  effectivePool,
  verifications,
  override,
  liveTrack,
  trackingLoading,
  onUpdateReview,
  onAppendVerification,
}: {
  snap: PredictionSnapshot;
  effectivePool: ResearchPool;
  verifications: VerificationEntry[];
  override?: ArchiveReviewOverride;
  liveTrack?: ArchiveLiveTrackResult;
  trackingLoading: boolean;
  onUpdateReview: (patch: { status?: ArchiveReviewStatus; attributionNote?: string }) => void;
  onAppendVerification: (entry: Omit<VerificationEntry, "id" | "createdAt">) => void;
}) {
  const [noteInput, setNoteInput] = useState(override?.attributionNote ?? "");
  const [noteDirty, setNoteDirty] = useState(false);
  const [isVerifyOpen, setIsVerifyOpen] = useState(false);

  // 追加验证表单局部状态
  const [vDate, setVDate] = useState(() => getBeijingDateStr());
  const [vFeasible, setVFeasible] = useState(true);
  const [vSignalOk, setVSignalOk] = useState<"yes" | "no" | "unknown">("yes");
  const [vEntryPrice, setVEntryPrice] = useState("");
  const [vExitPrice, setVExitPrice] = useState("");
  const [vT1Close, setVT1Close] = useState("");
  const [vMae, setVMae] = useState("");
  const [vNetRet, setVNetRet] = useState("");
  const [vCostsIncluded, setVCostsIncluded] = useState(true);
  const [vOutcome, setVOutcome] = useState<VerificationOutcome>("triggered_win");
  const [vErrorAttr, setVErrorAttr] = useState("");
  const [vNote, setVNote] = useState("");

  const latestManualVer = verifications[0] ?? null;
  const archiveDate = getSnapshotArchiveDate(snap);

  // 解析当前生效的实盘状态（手动切换优先 > 最新人工验证 > 实时 K 线自动推断 > 持有中）
  const resolvedStatus: ArchiveReviewStatus =
    override?.status ??
    (latestManualVer ? outcomeToStatus(latestManualVer.outcome) : liveTrack?.autoStatus ?? "holding");
  const statusMeta = ARCHIVE_REVIEW_STATUS_META[resolvedStatus];

  // 解析实盘扣费净收益（优先人工追加已结算净收益，否则取实时 K 线自动核算净收益）
  const resolvedNetReturnPct =
    latestManualVer && latestManualVer.netReturnPct !== null
      ? latestManualVer.netReturnPct
      : liveTrack?.netReturnPct ?? null;

  const resolvedT1Close =
    latestManualVer && latestManualVer.t1Close !== null
      ? latestManualVer.t1Close
      : liveTrack?.t1Close ?? null;

  const resolvedBuyTriggered: boolean | null =
    latestManualVer !== null
      ? latestManualVer.entryFeasible
      : liveTrack
      ? liveTrack.buyTriggered
      : null;

  const displayedNote = noteDirty ? noteInput : override?.attributionNote ?? "";

  const toNum = (v: string): number | null => {
    const t = v.trim();
    if (!t) return null;
    const n = Number(t);
    return Number.isFinite(n) ? n : null;
  };

  const handleSubmitVerification = (e: React.FormEvent) => {
    e.preventDefault();
    onAppendVerification({
      snapshotId: snap.id,
      verifiedDate: vDate,
      entryFeasible: vFeasible,
      signalSucceeded: vSignalOk === "unknown" ? null : vSignalOk === "yes",
      actualEntryPrice: toNum(vEntryPrice),
      actualExitPrice: toNum(vExitPrice),
      t1Close: toNum(vT1Close),
      t5Close: null,
      mfePct: liveTrack?.mfePct ?? null,
      maePct: toNum(vMae) ?? liveTrack?.maePct ?? null,
      netReturnPct: toNum(vNetRet),
      costsIncluded: vCostsIncluded,
      outcome: vOutcome,
      errorAttribution: vErrorAttr.trim(),
      note: vNote.trim(),
    });
    setIsVerifyOpen(false);
    setVNetRet("");
    setVErrorAttr("");
    setVNote("");
  };

  return (
    <article
      className={cn(
        "rounded-2xl border bg-white p-4 shadow-2xs transition",
        resolvedStatus === "falsified" ? "border-amber-300 bg-amber-50/15" : "border-slate-200"
      )}
    >
      {/* 卡片头部：股票身份 + 防篡改指纹 + 状态标签与操作 */}
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-100 pb-3">
        <div>
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-lg font-extrabold text-slate-900">{snap.stockName}</span>
            <span className="font-mono text-xs text-slate-500">{snap.stockCode}</span>
            <SystemBadge systemId={snap.systemId} />
            <PoolBadge pool={effectivePool} />
            {effectivePool !== snap.pool ? (
              <span className="rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-semibold text-amber-900">
                原入池：{RESEARCH_POOL_META[snap.pool].label}
              </span>
            ) : null}
            <span className="rounded bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-700">
              {snap.modelOrPattern}
            </span>
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-slate-500 tabular-nums">
            <span className="inline-flex items-center gap-1 font-mono font-semibold text-blue-700">
              <Lock className="h-3 w-3" />
              {snap.snapshotHash}
            </span>
            <span>归档日 {archiveDate}</span>
            <span>冻结于 {formatBeijingDateTime(snap.frozenAt)}</span>
            <span>来源：{snap.provenance.sourceLabel}</span>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <span
            className={cn(
              "inline-flex items-center rounded-full border px-2.5 py-1 text-xs font-extrabold",
              statusMeta.toneClass
            )}
          >
            {statusMeta.label}
          </span>

          <select
            aria-label={`切换 ${snap.stockName} 复盘状态`}
            value={resolvedStatus}
            onChange={(e) =>
              onUpdateReview({ status: e.target.value as ArchiveReviewStatus })
            }
            className="rounded-lg border border-slate-200 bg-white px-2 py-1 text-xs font-semibold text-slate-700"
          >
            {STATUS_OPTIONS.map((st) => (
              <option key={st} value={st}>
                状态：{ARCHIVE_REVIEW_STATUS_META[st].label}
              </option>
            ))}
          </select>

          {resolvedStatus !== "falsified" ? (
            <button
              type="button"
              onClick={() => onUpdateReview({ status: "falsified" })}
              className="inline-flex items-center gap-1 rounded-lg border border-amber-300 bg-amber-50 px-2.5 py-1 text-xs font-semibold text-amber-900 hover:bg-amber-100"
            >
              <Ban className="h-3.5 w-3.5" />
              移入已淘汰/证伪
            </button>
          ) : null}
        </div>
      </div>

      {/* 主体双栏：「左栏 · 冻结预期锚点」 vs 「右栏 · 实盘跟踪与复盘归因」 */}
      <div className="mt-3 grid grid-cols-1 gap-3 lg:grid-cols-12">
        {/* 左栏：冻结预期锚点（不可篡改） */}
        <div className="space-y-2.5 rounded-xl border border-slate-200/80 bg-slate-50/75 p-3 lg:col-span-6">
          <div className="flex items-center justify-between text-xs font-bold text-slate-800">
            <span className="inline-flex items-center gap-1.5">
              <Lock className="h-3.5 w-3.5 text-blue-700" />
              冻结预期锚点（不可篡改）
            </span>
            {snap.secondaryScores ? (
              <span className="text-[11px] font-semibold text-violet-700 tabular-nums">
                确定{snap.secondaryScores.certainty ?? "--"} / 赔率
                {snap.secondaryScores.highOdds ?? "--"} / 交易
                {snap.secondaryScores.trading ?? "--"}
              </span>
            ) : snap.initialScore !== null ? (
              <span className="rounded-md bg-blue-50 px-2 py-0.5 text-[11px] font-extrabold text-blue-800 border border-blue-200 tabular-nums">
                综合评分 {snap.initialScore} / 100
              </span>
            ) : null}
          </div>

          <div className="grid grid-cols-2 gap-2 rounded-lg bg-white p-2.5 border border-slate-200/70 text-[11px] sm:grid-cols-3 tabular-nums">
            <div>
              <div className="text-slate-500">冻结收盘价</div>
              <div className="mt-0.5 text-sm font-bold text-slate-900">
                {formatPriceOpt(snap.tradePlan.latestClose)}
              </div>
            </div>
            <div>
              <div className="text-slate-500">预期买入区间</div>
              <div className="mt-0.5 font-bold text-blue-800">
                {formatPriceOpt(snap.tradePlan.buyZoneLow)} ~ {formatPriceOpt(snap.tradePlan.buyZoneHigh)}
              </div>
              <div className="text-[10px] text-slate-500">
                上限 {formatPriceOpt(snap.tradePlan.maxAcceptablePrice)}
              </div>
            </div>
            <div>
              <div className="text-slate-500">止盈 / 止损价</div>
              <div className="mt-0.5 font-bold">
                <span className="text-[var(--up)]">{formatPriceOpt(snap.tradePlan.takeProfit1)}</span>
                <span className="mx-1 text-slate-300">/</span>
                <span className="text-[var(--down)]">
                  {formatPriceOpt(snap.tradePlan.stopLossTrigger)}
                </span>
              </div>
            </div>
            <div>
              <div className="text-slate-500">持有周期</div>
              <div className="mt-0.5 font-semibold text-slate-900">
                {snap.tradePlan.expectedHoldDays || "--"}
              </div>
            </div>
            <div className="col-span-2">
              <div className="text-slate-500">盘中触发条件</div>
              <div
                className="mt-0.5 truncate font-medium text-slate-800"
                title={snap.tradePlan.intradayTrigger}
              >
                {snap.tradePlan.intradayTrigger || "--"}
              </div>
            </div>
          </div>

          {/* 原始推荐理由与反证 */}
          <div className="space-y-1.5 rounded-lg bg-white p-2.5 border border-slate-200/70 text-xs">
            <div className="font-semibold text-slate-800">原始推荐理由与逻辑</div>
            <p className="leading-relaxed text-slate-700">{snap.coreThesis}</p>
            {snap.evidences.length > 0 ? (
              <div className="flex flex-wrap gap-1 pt-1">
                {snap.evidences.map((ev) => (
                  <span
                    key={ev.id}
                    className="inline-flex items-center gap-1 rounded bg-slate-50 px-1.5 py-0.5 text-[10px] text-slate-600 border border-slate-200"
                  >
                    <EvidenceBadge tag={ev.tag} />
                    <span>{ev.sourceName}</span>
                  </span>
                ))}
              </div>
            ) : null}
            {snap.counterEvidence.length > 0 ? (
              <div className="pt-1 text-[11px] text-amber-900">
                <ShieldAlert className="mr-1 inline h-3.5 w-3.5 text-amber-600" />
                <strong>事前风险提示：</strong>
                {snap.counterEvidence.join("；")}
              </div>
            ) : null}
          </div>
        </div>

        {/* 右栏：实盘跟踪与复盘归因 */}
        <div className="flex flex-col justify-between space-y-2.5 rounded-xl border border-blue-200/70 bg-blue-50/20 p-3 lg:col-span-6">
          <div className="space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs font-bold text-slate-900">
              <span className="inline-flex items-center gap-1.5">
                <TrendingUp className="h-3.5 w-3.5 text-emerald-700" />
                实盘跟踪对照（扣 25bps 摩擦）
              </span>
              <div className="flex items-center gap-2">
                {trackingLoading && !liveTrack ? (
                  <span className="inline-flex items-center gap-1 text-[11px] font-medium text-blue-700">
                    <Loader2 className="h-3 w-3 animate-spin" />
                    同步行情中…
                  </span>
                ) : liveTrack?.latestTradeDate ? (
                  <span className="text-[11px] font-normal text-slate-500 tabular-nums">
                    行情截至 {liveTrack.latestTradeDate}
                  </span>
                ) : null}
                <button
                  type="button"
                  onClick={() => setIsVerifyOpen((v) => !v)}
                  className="inline-flex items-center gap-1 rounded-lg border border-blue-200 bg-white px-2 py-0.5 text-[11px] font-semibold text-blue-700 hover:bg-blue-50"
                >
                  <ClipboardCheck className="h-3 w-3" />
                  追加 T+1 验证
                </button>
              </div>
            </div>

            {/* 实盘 6 项核心指标网格 */}
            <div className="grid grid-cols-2 gap-2 rounded-lg bg-white p-2.5 border border-slate-200/80 text-[11px] sm:grid-cols-3 tabular-nums">
              <div>
                <div className="text-slate-500">T+1 / 最新收盘价</div>
                <div className="mt-0.5 font-bold text-slate-900">
                  {formatPriceOpt(resolvedT1Close)}
                  <span className="mx-1 text-slate-300">/</span>
                  <span>{formatPriceOpt(liveTrack?.latestClose)}</span>
                </div>
              </div>

              <div>
                <div className="text-slate-500">期间最高 / 最低</div>
                <div className="mt-0.5 font-bold text-slate-900">
                  <span className="text-[var(--up)]">{formatPriceOpt(liveTrack?.periodHigh)}</span>
                  <span className="mx-1 text-slate-300">/</span>
                  <span className="text-[var(--down)]">{formatPriceOpt(liveTrack?.periodLow)}</span>
                </div>
              </div>

              <div>
                <div className="text-slate-500">是否触发买入</div>
                <div className="mt-0.5 font-bold">
                  {resolvedBuyTriggered === true ? (
                    <span className="text-emerald-700">
                      已触发{" "}
                      {liveTrack?.entryPrice !== null && liveTrack?.entryPrice !== undefined
                        ? `@ ¥${liveTrack.entryPrice.toFixed(2)}`
                        : ""}
                    </span>
                  ) : resolvedBuyTriggered === false ? (
                    <span className="text-slate-500">未成交</span>
                  ) : (
                    <span className="text-amber-700">待 T+1 验证</span>
                  )}
                </div>
              </div>

              <div>
                <div className="text-slate-500">扣费后净收益</div>
                <div
                  className={cn(
                    "mt-0.5 text-sm font-extrabold",
                    resolvedNetReturnPct === null
                      ? "text-slate-400"
                      : resolvedNetReturnPct > 0
                      ? "text-[var(--up)]"
                      : resolvedNetReturnPct < 0
                      ? "text-[var(--down)]"
                      : "text-slate-700"
                  )}
                >
                  {formatSignedPct(resolvedNetReturnPct)}
                </div>
              </div>

              <div>
                <div className="text-slate-500">期间 MFE / MAE</div>
                <div className="mt-0.5 font-semibold text-slate-800">
                  <span className="text-[var(--up)]">{formatSignedPct(liveTrack?.mfePct)}</span>
                  <span className="mx-1 text-slate-300">/</span>
                  <span className="text-[var(--down)]">{formatSignedPct(liveTrack?.maePct)}</span>
                </div>
              </div>

              <div>
                <div className="text-slate-500">触发/退出说明</div>
                <div
                  className="mt-0.5 truncate font-medium text-slate-700"
                  title={liveTrack?.buyTriggerReason}
                >
                  {liveTrack?.exitTradeDate
                    ? `${liveTrack.exitTradeDate} ${statusMeta.label}`
                    : liveTrack?.buyTriggerReason ?? "等待行情跟踪"}
                </div>
              </div>
            </div>

            {/* 复盘归因备注区（内联编辑保存） */}
            <div className="rounded-lg border border-slate-200 bg-white p-2.5">
              <div className="flex items-center justify-between gap-2">
                <label
                  htmlFor={`attr-note-${snap.id}`}
                  className="text-[11px] font-bold text-slate-800"
                >
                  复盘归因备注（独立保存，不篡改原冻结快照）
                </label>
                {override?.updatedAt ? (
                  <span className="text-[10px] text-slate-400 tabular-nums">
                    已存 {formatBeijingDateTime(override.updatedAt)}
                  </span>
                ) : null}
              </div>
              <div className="mt-1.5 flex gap-2">
                <textarea
                  id={`attr-note-${snap.id}`}
                  rows={2}
                  value={displayedNote}
                  onChange={(e) => {
                    setNoteInput(e.target.value);
                    setNoteDirty(true);
                  }}
                  placeholder="记录实际买卖执行偏差、板块强弱演变、止盈/止损原因或逻辑证伪依据..."
                  className="flex-1 rounded-lg border border-slate-200 bg-slate-50/50 px-2.5 py-1.5 text-xs text-slate-800 placeholder:text-slate-400 focus:border-blue-400 focus:bg-white focus:outline-none"
                />
                <button
                  type="button"
                  onClick={() => {
                    onUpdateReview({ attributionNote: displayedNote.trim() });
                    setNoteDirty(false);
                  }}
                  className="inline-flex shrink-0 items-center gap-1 self-end rounded-lg bg-blue-700 px-3 py-1.5 text-xs font-semibold text-white hover:bg-blue-800 active:scale-95"
                >
                  <Save className="h-3.5 w-3.5" />
                  保存
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* 追加 T+1 实盘验证表单（Append-Only 审计台账） */}
      {isVerifyOpen ? (
        <form
          onSubmit={handleSubmitVerification}
          className="mt-3 space-y-2.5 rounded-xl border border-blue-200 bg-blue-50/40 p-3"
        >
          <div className="text-xs font-bold text-blue-900">
            追加实盘验证台账（Append-Only · 严禁以次日最高价冒充收益）
          </div>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            <div>
              <label className="block text-[11px] text-slate-600">验证日期</label>
              <input
                type="date"
                value={vDate}
                onChange={(e) => setVDate(e.target.value)}
                className="mt-0.5 w-full rounded border border-slate-200 bg-white px-2 py-1 text-xs"
              />
            </div>
            <div>
              <label className="block text-[11px] text-slate-600">验证结果</label>
              <select
                value={vOutcome}
                onChange={(e) => setVOutcome(e.target.value as VerificationOutcome)}
                className="mt-0.5 w-full rounded border border-slate-200 bg-white px-2 py-1 text-xs"
              >
                <option value="triggered_win">可成交·止盈盈利</option>
                <option value="triggered_loss">可成交·止损亏损</option>
                <option value="not_fillable">一字/高开不可成交</option>
                <option value="cancelled">盘中条件撤销</option>
                <option value="invalidated">逻辑证伪退出</option>
              </select>
            </div>
            <div>
              <label className="block text-[11px] text-slate-600">形态信号是否走成</label>
              <select
                value={vSignalOk}
                onChange={(e) => setVSignalOk(e.target.value as "yes" | "no" | "unknown")}
                className="mt-0.5 w-full rounded border border-slate-200 bg-white px-2 py-1 text-xs"
              >
                <option value="yes">是（晋级/反包成功）</option>
                <option value="no">否（形态失败）</option>
                <option value="unknown">暂无法判定</option>
              </select>
            </div>
            <div>
              <label className="block text-[11px] text-slate-600">扣费后净收益率(%)</label>
              <input
                type="number"
                step="0.01"
                value={vNetRet}
                onChange={(e) => setVNetRet(e.target.value)}
                placeholder="如 4.85 或 -3.20"
                className="mt-0.5 w-full rounded border border-slate-200 bg-white px-2 py-1 text-xs tabular-nums"
              />
            </div>
          </div>

          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            <input
              type="number"
              step="0.01"
              value={vEntryPrice}
              onChange={(e) => setVEntryPrice(e.target.value)}
              placeholder="实际成交价"
              className="rounded border border-slate-200 bg-white px-2 py-1 text-xs tabular-nums"
            />
            <input
              type="number"
              step="0.01"
              value={vExitPrice}
              onChange={(e) => setVExitPrice(e.target.value)}
              placeholder="T+1后出场价"
              className="rounded border border-slate-200 bg-white px-2 py-1 text-xs tabular-nums"
            />
            <input
              type="number"
              step="0.01"
              value={vT1Close}
              onChange={(e) => setVT1Close(e.target.value)}
              placeholder="T+1 收盘价"
              className="rounded border border-slate-200 bg-white px-2 py-1 text-xs tabular-nums"
            />
            <input
              type="number"
              step="0.01"
              value={vMae}
              onChange={(e) => setVMae(e.target.value)}
              placeholder="最大回撤 MAE(%)"
              className="rounded border border-slate-200 bg-white px-2 py-1 text-xs tabular-nums"
            />
          </div>

          <div className="flex flex-wrap items-center gap-4 text-xs text-slate-700">
            <label className="inline-flex items-center gap-1.5">
              <input
                type="checkbox"
                checked={vFeasible}
                onChange={(e) => setVFeasible(e.target.checked)}
              />
              次日具备实际成交可行性（非一字板）
            </label>
            <label className="inline-flex items-center gap-1.5">
              <input
                type="checkbox"
                checked={vCostsIncluded}
                onChange={(e) => setVCostsIncluded(e.target.checked)}
              />
              收益率已扣除手续费与滑点
            </label>
          </div>

          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <input
              type="text"
              value={vErrorAttr}
              onChange={(e) => setVErrorAttr(e.target.value)}
              placeholder="预测误差归因（情绪误判/题材退潮/竞价超预期等）"
              className="rounded border border-slate-200 bg-white px-2 py-1 text-xs"
            />
            <input
              type="text"
              value={vNote}
              onChange={(e) => setVNote(e.target.value)}
              placeholder="复盘备注"
              className="rounded border border-slate-200 bg-white px-2 py-1 text-xs"
            />
          </div>

          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setIsVerifyOpen(false)}
              className="rounded-lg border border-slate-200 bg-white px-3 py-1 text-xs text-slate-600"
            >
              取消
            </button>
            <button
              type="submit"
              className="inline-flex items-center gap-1 rounded-lg bg-blue-700 px-3 py-1 text-xs font-semibold text-white"
            >
              <CheckCircle2 className="h-3.5 w-3.5" />
              提交追加记录
            </button>
          </div>
        </form>
      ) : null}

      {/* 已追加的验证历史 */}
      {verifications.length > 0 ? (
        <div className="mt-3 border-t border-slate-100 pt-2.5">
          <div className="text-[11px] font-semibold text-slate-600">
            已追加实盘验证日志（{verifications.length} 条）
          </div>
          <div className="mt-1.5 space-y-1.5">
            {verifications.map((v) => (
              <div
                key={v.id}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-slate-50 px-2.5 py-1.5 text-[11px]"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-mono text-slate-500">{v.verifiedDate}</span>
                  <span className="rounded border border-slate-200 bg-white px-1.5 py-0.5 font-medium text-slate-700">
                    {ARCHIVE_REVIEW_STATUS_META[outcomeToStatus(v.outcome)].label}
                  </span>
                  <span>{v.entryFeasible ? "可成交" : "不可成交"}</span>
                  {v.netReturnPct !== null ? (
                    <span
                      className={cn(
                        "font-bold tabular-nums",
                        v.netReturnPct > 0
                          ? "text-[var(--up)]"
                          : v.netReturnPct < 0
                          ? "text-[var(--down)]"
                          : "text-slate-600"
                      )}
                    >
                      净收益 {v.netReturnPct > 0 ? "+" : ""}
                      {v.netReturnPct}%
                    </span>
                  ) : null}
                </div>
                <span className="text-slate-500">{v.errorAttribution || v.note || "已记录"}</span>
              </div>
            ))}
          </div>
        </div>
      ) : null}
    </article>
  );
}
