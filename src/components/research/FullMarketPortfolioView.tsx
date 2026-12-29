"use client";

import React, { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import {
  Activity,
  AlertTriangle,
  ArrowLeft,
  Calendar,
  CheckCircle2,
  Clock,
  CloudCheck,
  Database,
  ExternalLink,
  Info,
  Layers,
  Loader2,
  PieChart,
  Radar,
  RefreshCw,
  ShieldAlert,
  Sparkles,
} from "lucide-react";
import type {
  FullMarketCandidate,
  FullMarketDiscoveryReport,
  FullMarketSnapshotSummary,
  FullMarketSnapshotVersionMeta,
  FullMarketUpstreamDiagnostics,
} from "@/lib/research/full-market-scanner";
import type { OosClosedLoopReport } from "@/lib/research/oos-tracker";
import type {
  PortfolioAllocationReport,
  PortfolioRiskProfile,
} from "@/lib/research/portfolio-engine";
import {
  evaluateFullMarketSnapshotIntegrity,
  formatBeijingTimestamp,
  getBeijingTodayDateStr,
  resolveStorageBackendBadge,
} from "@/lib/research/ui-status-helpers";
import { cn } from "@/lib/utils";

type RadarSubTab = "catalyst" | "breakout" | "value" | "risk_mine";

const RESCAN_COOLDOWN_SEC = 60;
const RESCAN_COOLDOWN_STORAGE_KEY = "qingpan:v1:full-market-rescan-cooldown-until";

interface FullMarketApiResponse extends Partial<FullMarketDiscoveryReport> {
  found?: boolean;
  requestedDate?: string | null;
  fromCache?: boolean;
  cacheHitReason?: "recent_within_5m" | "market_closed_no_new_data" | "pre_market_no_data" | null;
  cacheNotice?: string | null;
  preMarketFallback?: boolean;
  preMarketNotice?: string | null;
  sessionLabel?: string;
  cooldownRemainingSec?: number;
  availableDates?: FullMarketSnapshotSummary[];
  versionsForDate?: FullMarketSnapshotVersionMeta[];
  upstreamDiagnostics?: FullMarketUpstreamDiagnostics;
  error?: string;
  code?: string;
  retryAfterSec?: number;
}

function CandidateTable({
  items,
  emptyText,
}: {
  items: FullMarketCandidate[];
  emptyText: string;
}) {
  if (items.length === 0) {
    return (
      <div className="rounded-xl border border-dashed border-slate-300 bg-slate-50/60 p-8 text-center text-sm text-slate-500">
        {emptyText}
      </div>
    );
  }
  return (
    <div className="space-y-3">
      {items.map((item) => (
        <article
          key={`${item.code}-${item.signalLabel}`}
          className="rounded-xl border border-slate-200 bg-white p-4 shadow-2xs transition hover:border-blue-300"
        >
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-lg font-bold text-slate-900">{item.name}</span>
              <span className="font-mono text-xs text-slate-500">{item.code}</span>
              <span className="rounded-md border border-blue-200 bg-blue-50 px-2 py-0.5 text-xs font-semibold text-blue-800">
                {item.boardLabel}
              </span>
              <span className="rounded-md bg-indigo-50 px-2 py-0.5 text-xs font-bold text-indigo-800">
                {item.signalLabel}
              </span>
              {item.isOutside72 ? (
                <span className="rounded-full bg-emerald-600 px-2.5 py-0.5 text-[11px] font-bold text-white">
                  72股池外新发现
                </span>
              ) : (
                <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-semibold text-slate-600">
                  核心池内共振
                </span>
              )}
            </div>

            <div className="flex items-baseline gap-2.5 tabular-nums">
              <span className="text-xl font-extrabold text-slate-900">
                ¥{item.latestPrice.toFixed(2)}
              </span>
              <span
                className={cn(
                  "text-sm font-bold",
                  item.changePct > 0
                    ? "text-[var(--up)]"
                    : item.changePct < 0
                    ? "text-[var(--down)]"
                    : "text-slate-600"
                )}
              >
                {item.changePct > 0 ? "+" : ""}
                {item.changePct.toFixed(2)}%
              </span>
            </div>
          </div>

          <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-slate-600 tabular-nums">
            <span>
              总市值 <strong>{item.totalCapBillion !== null ? `${item.totalCapBillion.toFixed(0)}亿` : "--"}</strong>
            </span>
            <span>
              成交额 <strong>{item.turnoverAmountBillion.toFixed(2)}亿</strong>
            </span>
            <span>
              换手率 <strong>{item.turnoverRatePct !== null ? `${item.turnoverRatePct.toFixed(2)}%` : "--"}</strong>
            </span>
            <span>
              PE(TTM) <strong>{item.peTtm !== null ? item.peTtm.toFixed(1) : "--"}</strong>
            </span>
            <span>
              PB <strong>{item.pb !== null ? item.pb.toFixed(2) : "--"}</strong>
            </span>
            <span className="text-blue-700 font-semibold">适配：{item.targetSystem}</span>
          </div>

          <p className="mt-2.5 rounded-lg bg-slate-50 px-3 py-2 text-sm leading-relaxed text-slate-700">
            {item.reason}
          </p>

          {item.eventUrl ? (
            <div className="mt-2 flex justify-end">
              <a
                href={item.eventUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 text-xs font-semibold text-blue-700 hover:underline"
              >
                核验巨潮资讯原始法定公告 PDF（{item.eventDate}）
                <ExternalLink className="h-3.5 w-3.5" />
              </a>
            </div>
          ) : null}
        </article>
      ))}
    </div>
  );
}

export function FullMarketPortfolioView() {
  const [activeMainTab, setActiveMainTab] = useState<"radar" | "portfolio" | "oos">("radar");
  const [radarTab, setRadarTab] = useState<RadarSubTab>("catalyst");

  const [discovery, setDiscovery] = useState<FullMarketDiscoveryReport | null>(null);
  const [discoveryLoading, setDiscoveryLoading] = useState(true);
  const [rescanLoading, setRescanLoading] = useState(false);
  const [discoveryError, setDiscoveryError] = useState<string | null>(null);
  const [rescanNotice, setRescanNotice] = useState<{
    tone: "info" | "warn" | "ok";
    text: string;
  } | null>(null);
  const [preMarketNotice, setPreMarketNotice] = useState<string | null>(null);
  const [selectedSnapshotDate, setSelectedSnapshotDate] = useState<string>("");
  const [selectedVersionId, setSelectedVersionId] = useState<string>("");
  const [notFoundDate, setNotFoundDate] = useState<string | null>(null);
  const [availableDates, setAvailableDates] = useState<FullMarketSnapshotSummary[]>([]);
  const [versionsForDate, setVersionsForDate] = useState<FullMarketSnapshotVersionMeta[]>([]);

  // 60 秒前端按钮冷却倒计时（写入 sessionStorage，防止刷新页面绕过）
  const [cooldownUntilMs, setCooldownUntilMs] = useState<number>(0);
  const [nowTickMs, setNowTickMs] = useState<number>(0);

  const [capitalInput, setCapitalInput] = useState("100000");
  const [debouncedCapital, setDebouncedCapital] = useState("100000");
  const [riskProfile, setRiskProfile] = useState<PortfolioRiskProfile>("balanced");
  const [portfolioState, setPortfolioState] = useState<{
    key: string;
    data: PortfolioAllocationReport | null;
    error: string | null;
  }>({ key: "", data: null, error: null });

  const [oosReport, setOosReport] = useState<OosClosedLoopReport | null>(null);
  const [oosLoading, setOosLoading] = useState(true);
  const [oosActionLoading, setOosActionLoading] = useState<"freeze" | "backfill" | null>(null);
  const [oosMessage, setOosMessage] = useState<string | null>(null);
  const [oosActionError, setOosActionError] = useState<string | null>(null);
  const [oosError, setOosError] = useState<string | null>(null);

  const startRescanCooldown = useCallback((seconds: number) => {
    const safeSec = Math.max(10, Math.min(300, Math.ceil(seconds)));
    const now = Date.now();
    const until = now + safeSec * 1000;
    setCooldownUntilMs(until);
    setNowTickMs(now);
    try {
      window.sessionStorage.setItem(RESCAN_COOLDOWN_STORAGE_KEY, String(until));
    } catch {
      // 忽略隐私模式 sessionStorage 不可用
    }
  }, []);

  useEffect(() => {
    const hydrateTimer = window.setTimeout(() => {
      try {
        const raw = window.sessionStorage.getItem(RESCAN_COOLDOWN_STORAGE_KEY);
        const until = raw ? Number(raw) : 0;
        const now = Date.now();
        if (Number.isFinite(until) && until > now) {
          setCooldownUntilMs(until);
          setNowTickMs(now);
        }
      } catch {
        // ignore
      }
    }, 0);
    return () => window.clearTimeout(hydrateTimer);
  }, []);

  useEffect(() => {
    if (cooldownUntilMs <= 0) return;
    const interval = window.setInterval(() => {
      const now = Date.now();
      setNowTickMs(now);
      if (now >= cooldownUntilMs) {
        setCooldownUntilMs(0);
        try {
          window.sessionStorage.removeItem(RESCAN_COOLDOWN_STORAGE_KEY);
        } catch {
          // ignore
        }
      }
    }, 1000);
    return () => window.clearInterval(interval);
  }, [cooldownUntilMs]);

  const cooldownRemainingSec =
    cooldownUntilMs > 0 && nowTickMs > 0
      ? Math.max(0, Math.ceil((cooldownUntilMs - nowTickMs) / 1000))
      : 0;

  const applyDiscoveryResponse = useCallback(
    (json: FullMarketApiResponse, requestedDateFallback?: string) => {
      if (Array.isArray(json.availableDates)) {
        setAvailableDates(json.availableDates);
      }
      if (Array.isArray(json.versionsForDate)) {
        setVersionsForDate(json.versionsForDate);
      }
      setPreMarketNotice(json.preMarketFallback && json.preMarketNotice ? json.preMarketNotice : null);

      if (json.found === false || !json.breadth || !json.scanDate) {
        setDiscovery(null);
        setNotFoundDate(json.requestedDate ?? requestedDateFallback ?? null);
        if (requestedDateFallback) {
          setSelectedSnapshotDate(requestedDateFallback);
        }
        setSelectedVersionId("");
        return;
      }

      const report = json as FullMarketDiscoveryReport;
      setDiscovery(report);
      setNotFoundDate(null);
      setSelectedSnapshotDate(report.scanDate);
      setSelectedVersionId(report.versionId || report.generatedAt);
    },
    []
  );

  const loadSnapshotByDate = useCallback(
    async (dateStr?: string, versionId?: string) => {
      setDiscoveryLoading(true);
      setDiscoveryError(null);
      setRescanNotice(null);
      try {
        const qs = new URLSearchParams();
        if (dateStr && /^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
          qs.set("date", dateStr);
        }
        if (versionId) {
          qs.set("version", versionId);
        }
        const url = qs.toString()
          ? `/api/research/full-market?${qs.toString()}`
          : "/api/research/full-market";
        const res = await fetch(url, { cache: "no-store" });
        const json = (await res.json()) as FullMarketApiResponse;
        if (!res.ok || json.error) {
          throw new Error(json.error || `HTTP ${res.status}`);
        }
        applyDiscoveryResponse(json, dateStr);
      } catch (err) {
        setDiscoveryError(err instanceof Error ? err.message : "加载全市场雷达快照失败");
      } finally {
        setDiscoveryLoading(false);
      }
    },
    [applyDiscoveryResponse]
  );

  const handleRefreshDiscovery = useCallback(async () => {
    const currentlyIncomplete = Boolean(
      discovery && !evaluateFullMarketSnapshotIntegrity(discovery.breadth).isComplete
    );
    if (rescanLoading || (!currentlyIncomplete && cooldownRemainingSec > 0)) return;
    setRescanLoading(true);
    setDiscoveryError(null);
    setRescanNotice(null);
    try {
      // 通过服务端鉴权代理路由携带 force=true 主动触发重扫：
      // - 绕过休市日短路，强制拉取全量 5,225 股收盘行情并覆盖残缺快照；
      // - 仍受并发互斥锁（429）与完整快照 5 分钟新鲜度保护。
      const res = await fetch("/api/research/full-market/rescan?force=true", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ lookbackDays: 7, force: true }),
        cache: "no-store",
      });
      const json = (await res.json()) as FullMarketApiResponse;
      if (res.status === 429) {
        const waitSec = json.retryAfterSec ?? RESCAN_COOLDOWN_SEC;
        startRescanCooldown(Math.min(RESCAN_COOLDOWN_SEC, Math.max(15, waitSec)));
        setRescanNotice({
          tone: "warn",
          text: json.error || `扫描任务正在进行或处于冷却中，请 ${waitSec} 秒后重试。`,
        });
        return;
      }
      if (!res.ok || json.error) {
        const diag = json.upstreamDiagnostics;
        const diagSuffix = diag
          ? `（上游 HTTP=[${diag.upstreamStatusCodes.join(",") || "无"}]，失败批次 ${diag.failedBatchCount}/${diag.totalBatches}，零成交 ${diag.zeroTurnoverCount}/${diag.quotedCount}）`
          : "";
        throw new Error(`${json.error || `HTTP ${res.status}`}${diagSuffix}`);
      }
      applyDiscoveryResponse(json);
      if (json.code === "pre_market_no_data" || json.cacheHitReason === "pre_market_no_data") {
        setRescanNotice({
          tone: "warn",
          text:
            json.cacheNotice ||
            "盘前未开盘（09:30 开盘后更新当日数据），已中止覆盖并保留上一交易日完整收盘快照。",
        });
        return;
      }
      // 仅当返回完整快照时才开启 60 秒冷却，避免残缺快照被错误锁死无法补全
      const returnedIntegrity = json.breadth
        ? evaluateFullMarketSnapshotIntegrity(json.breadth)
        : null;
      if (!returnedIntegrity || returnedIntegrity.isComplete) {
        startRescanCooldown(RESCAN_COOLDOWN_SEC);
      }
      if (json.fromCache && json.cacheNotice) {
        setRescanNotice({
          tone: "info",
          text: json.cacheNotice,
        });
      } else if (json.cacheNotice) {
        setRescanNotice({
          tone: "ok",
          text: json.cacheNotice,
        });
      } else {
        setRescanNotice({
          tone: "ok",
          text: "已完成全市场 5,225 股扫描并归档最新快照。",
        });
      }
    } catch (err) {
      setRescanNotice({
        tone: "warn",
        text: err instanceof Error ? err.message : "全市场扫描失败",
      });
    } finally {
      setRescanLoading(false);
    }
  }, [applyDiscoveryResponse, cooldownRemainingSec, discovery, rescanLoading, startRescanCooldown]);

  const handleRunOosAction = useCallback(async (action: "freeze" | "backfill") => {
    setOosActionLoading(action);
    setOosActionError(null);
    setOosMessage(null);
    try {
      // 通过 Next.js 服务端 Route Handler 代理执行，服务端附加 Bearer 密钥，严禁前端暴露密钥
      const res = await fetch(`/api/research/oos-tracker/proxy?action=${action}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action }),
        cache: "no-store",
      });
      const json = (await res.json()) as {
        ok?: boolean;
        error?: string;
        freezeResult?: {
          scanDate: string;
          frozenTotal: number;
          corePoolCount: number;
          radarExternalCount: number;
          lockedSkipped: boolean;
        } | null;
        backfillResult?: {
          checkedPendingCount: number;
          updatedOutcomesCount: number;
          resolvedT1Count: number;
          resolvedT5Count: number;
        } | null;
        report?: OosClosedLoopReport;
      };
      if (!res.ok || !json.ok) throw new Error(json.error || `HTTP ${res.status}`);
      if (json.report) {
        setOosReport(json.report);
        setOosError(null);
      }
      const msgs: string[] = [];
      if (json.freezeResult) {
        msgs.push(
          json.freezeResult.lockedSkipped
            ? `${json.freezeResult.scanDate} 已进入 OOS 追踪期（触发器防篡改保护，跳过覆盖）`
            : `已冻结 ${json.freezeResult.scanDate} 共 ${json.freezeResult.frozenTotal} 只信号（核心池 ${json.freezeResult.corePoolCount} + 池外雷达 ${json.freezeResult.radarExternalCount}）`
        );
      }
      if (json.backfillResult) {
        msgs.push(
          `回填检查 ${json.backfillResult.checkedPendingCount} 笔待结算信号，更新 ${json.backfillResult.updatedOutcomesCount} 笔（T+1 ${json.backfillResult.resolvedT1Count} / T+5 ${json.backfillResult.resolvedT5Count}）`
        );
      }
      setOosMessage(msgs.join("；") || "执行完成");
    } catch (err) {
      setOosActionError(err instanceof Error ? err.message : "样本外闭环执行失败");
    } finally {
      setOosActionLoading(null);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    fetch("/api/research/oos-tracker?days=60", { cache: "no-store" })
      .then(async (res) => {
        const json = (await res.json()) as OosClosedLoopReport & { error?: string };
        if (!res.ok || json.error) throw new Error(json.error || `HTTP ${res.status}`);
        if (!cancelled) {
          setOosReport(json);
          setOosError(null);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setOosError(err instanceof Error ? err.message : "读取 OOS 追踪报告失败");
        }
      })
      .finally(() => {
        if (!cancelled) setOosLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // 打开页面默认加载最新已保存的云端/本地快照，支持按日期回看历史雷达结果
  useEffect(() => {
    let cancelled = false;
    fetch("/api/research/full-market", { cache: "no-store" })
      .then(async (res) => {
        const json = (await res.json()) as FullMarketApiResponse;
        if (!res.ok || json.error) throw new Error(json.error || `HTTP ${res.status}`);
        if (!cancelled) {
          applyDiscoveryResponse(json);
          setDiscoveryError(null);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setDiscoveryError(err instanceof Error ? err.message : "全市场快照读取失败");
        }
      })
      .finally(() => {
        if (!cancelled) setDiscoveryLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [applyDiscoveryResponse]);

  // 总资金输入框 450ms 防抖，杜绝逐字击键高频轰炸 /api/research/portfolio 60日K线重计算接口
  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedCapital(capitalInput);
    }, 450);
    return () => clearTimeout(timer);
  }, [capitalInput]);

  const portfolioQueryKey = `${debouncedCapital}::${riskProfile}`;
  const portfolioLoading = portfolioState.key !== portfolioQueryKey;
  const portfolio = portfolioState.key === portfolioQueryKey ? portfolioState.data : null;
  const portfolioError = portfolioState.key === portfolioQueryKey ? portfolioState.error : null;

  useEffect(() => {
    const controller = new AbortController();
    const capNum = Math.max(10_000, Number(debouncedCapital) || 100_000);
    fetch(`/api/research/portfolio?capital=${capNum}&profile=${riskProfile}`, {
      cache: "no-store",
      signal: controller.signal,
    })
      .then(async (res) => {
        const json = (await res.json()) as PortfolioAllocationReport & { error?: string };
        if (!res.ok || json.error) throw new Error(json.error || `HTTP ${res.status}`);
        setPortfolioState({ key: portfolioQueryKey, data: json, error: null });
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        setPortfolioState({
          key: portfolioQueryKey,
          data: null,
          error: err instanceof Error ? err.message : "组合相关性计算失败",
        });
      });
    return () => {
      controller.abort();
    };
  }, [debouncedCapital, riskProfile, portfolioQueryKey]);

  const b = discovery?.breadth;
  const snapshotIntegrity = discovery
    ? evaluateFullMarketSnapshotIntegrity(discovery.breadth)
    : null;
  const isIncompleteSnapshot = Boolean(snapshotIntegrity && !snapshotIntegrity.isComplete);
  const todayBeijing = getBeijingTodayDateStr();
  const effectiveSnapshotDate = selectedSnapshotDate || discovery?.scanDate || todayBeijing;
  const latestArchivedDate = availableDates[0]?.scanDate ?? null;
  const isViewingLatestDate =
    !latestArchivedDate || (discovery?.scanDate === latestArchivedDate && (!versionsForDate[0] || selectedVersionId === versionsForDate[0].versionId));
  const isDiscoveryStale = Boolean(
    discovery?.scanDate && /^\d{4}-\d{2}-\d{2}$/.test(discovery.scanDate) && discovery.scanDate < todayBeijing
  );
  const discoveryStorageBadge = discovery
    ? resolveStorageBackendBadge(discovery.storageBackend)
    : null;
  const discoveryTimeLabel = formatBeijingTimestamp(discovery?.generatedAt);
  const portfolioTimeLabel = formatBeijingTimestamp(portfolio?.generatedAt);
  const oosTimeLabel = formatBeijingTimestamp(oosReport?.generatedAt);

  // 历史快照版本下拉选项值（支持同日多版本与跨日历史快照统一选择）
  const activeHistorySelectValue =
    discovery && versionsForDate.length > 1 && selectedVersionId
      ? `ver::${discovery.scanDate}::${selectedVersionId}`
      : `date::${effectiveSnapshotDate}`;

  const handleHistorySelectChange = (rawVal: string) => {
    if (rawVal.startsWith("ver::")) {
      const parts = rawVal.split("::");
      const d = parts[1];
      const v = parts.slice(2).join("::");
      if (d) void loadSnapshotByDate(d, v);
      return;
    }
    if (rawVal.startsWith("date::")) {
      const d = rawVal.slice("date::".length);
      if (d) void loadSnapshotByDate(d);
    }
  };

  // 若当前快照不完整（<85%），允许立即点击「补全重扫全市场」，不受常规冷却锁定
  const rescanDisabled =
    rescanLoading || discoveryLoading || (!isIncompleteSnapshot && cooldownRemainingSec > 0);

  return (
    <div className="space-y-6 px-4 py-5 md:px-6">
      {/* 顶栏 */}
      <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
        <div>
          <Link
            href="/research"
            className="inline-flex items-center gap-1 text-xs font-semibold text-blue-700 hover:underline"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            返回四大选股体系总控台
          </Link>
          <h1 className="mt-1 text-2xl font-bold tracking-tight text-slate-900">
            全市场 5,225 股动态雷达 & 组合凯利资金分配
          </h1>
          <p className="mt-1 text-sm text-slate-600">
            打破 72 股静态池上限：实时扫描沪深全市场宽度与巨潮近 7 日法定公告，自动归档至 Supabase 云端并支持按日期/版本回看。
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => void handleRefreshDiscovery()}
            disabled={rescanDisabled}
            title={
              isIncompleteSnapshot
                ? "检测到当前快照不完整，点击立即强制重扫全量 5,225 股并覆盖云端残缺快照"
                : cooldownRemainingSec > 0
                ? `防频繁触发保护：请等待 ${cooldownRemainingSec} 秒后再重扫`
                : "通过服务端鉴权代理携带 force=true 重扫全市场 5,225 股并归档至 Supabase"
            }
            className={cn(
              "inline-flex items-center gap-1.5 rounded-xl px-4 py-2.5 text-sm font-semibold text-white shadow-xs transition disabled:cursor-not-allowed disabled:bg-slate-400",
              isIncompleteSnapshot
                ? "bg-amber-600 hover:bg-amber-700"
                : "bg-blue-700 hover:bg-blue-800"
            )}
          >
            <RefreshCw className={cn("h-4 w-4", rescanLoading ? "animate-spin" : "")} />
            {rescanLoading
              ? "正在扫描 5,225 股..."
              : isIncompleteSnapshot
              ? "补全重扫全市场"
              : cooldownRemainingSec > 0
              ? `重扫冷却中（${cooldownRemainingSec}s）`
              : "立即重扫全市场 5,225 股"}
          </button>
        </div>
      </div>

      {/* 顶部「快照日期」选择器 + 「历史快照版本」下拉菜单（样式对齐四大投研 / 三池档案） */}
      <section className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-slate-200 bg-white px-4 py-3 shadow-2xs">
        <div className="flex flex-wrap items-center gap-2.5">
          {/* 快照日期选择器 */}
          <label className="inline-flex items-center gap-2 rounded-xl border border-slate-200 bg-slate-50 px-3 py-1.5 text-sm">
            <Calendar className="h-4 w-4 text-blue-700 shrink-0" />
            <span className="text-xs font-semibold text-slate-600">快照日期</span>
            <input
              type="date"
              aria-label="选择雷达快照日期"
              value={effectiveSnapshotDate}
              onChange={(e) => {
                const nextDate = e.target.value;
                if (nextDate) {
                  setSelectedSnapshotDate(nextDate);
                  void loadSnapshotByDate(nextDate);
                }
              }}
              className="bg-transparent text-sm font-bold text-slate-900 focus:outline-none"
            />
          </label>

          {/* 历史快照版本下拉菜单 */}
          <label className="inline-flex items-center gap-2 rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-xs">
            <Clock className="h-3.5 w-3.5 text-slate-500 shrink-0" />
            <span className="font-semibold text-slate-600 shrink-0">历史快照版本</span>
            <select
              aria-label="历史快照版本列表"
              value={activeHistorySelectValue}
              onChange={(e) => handleHistorySelectChange(e.target.value)}
              disabled={discoveryLoading || (availableDates.length === 0 && versionsForDate.length === 0)}
              className="max-w-[300px] bg-transparent font-semibold text-slate-800 focus:outline-none disabled:text-slate-400"
            >
              {availableDates.length === 0 && versionsForDate.length === 0 ? (
                <option value={`date::${effectiveSnapshotDate}`}>暂无已归档历史快照</option>
              ) : null}

              {discovery && versionsForDate.length > 1 ? (
                <optgroup label={`当日版本（${discovery.scanDate} · 共 ${versionsForDate.length} 版）`}>
                  {versionsForDate.map((v, idx) => (
                    <option key={v.versionId} value={`ver::${v.scanDate}::${v.versionId}`}>
                      {formatBeijingTimestamp(v.generatedAt, { includeDate: false })}
                      {idx === 0 ? " [最新]" : ""} · {v.marketStage} · {v.totalScanned}只（催化
                      {v.catalystCount}/排雷{v.riskCount}）
                    </option>
                  ))}
                </optgroup>
              ) : null}

              {availableDates.length > 0 ? (
                <optgroup label={`已归档历史日期（共 ${availableDates.length} 天）`}>
                  {availableDates.map((d) => (
                    <option key={d.scanDate} value={`date::${d.scanDate}`}>
                      {d.scanDate} {formatBeijingTimestamp(d.savedAt, { includeDate: false })}（
                      {d.marketStage} · {d.totalScanned}只 ·{" "}
                      {d.storageBackend === "supabase" ? "云端" : "本地"}）
                    </option>
                  ))}
                </optgroup>
              ) : null}

              {notFoundDate ? (
                <option value={`date::${notFoundDate}`}>
                  {notFoundDate}（当日无已归档快照）
                </option>
              ) : null}
            </select>
          </label>

          {!isViewingLatestDate && latestArchivedDate ? (
            <button
              type="button"
              onClick={() => void loadSnapshotByDate(latestArchivedDate)}
              className="rounded-xl border border-blue-200 bg-blue-50 px-3 py-1.5 text-xs font-semibold text-blue-800 hover:bg-blue-100"
            >
              回到最新快照（{latestArchivedDate}）
            </button>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-2 text-xs">
          {preMarketNotice ? (
        <div className="flex items-start gap-2 rounded-xl border border-blue-200 bg-blue-50 px-4 py-2.5 text-xs font-medium text-blue-950">
          <Info className="mt-0.5 h-4 w-4 shrink-0 text-blue-700" />
          <span>
            {preMarketNotice}
            {discovery?.scanDate ? `（当前快照日期：${discovery.scanDate}）` : ""}
          </span>
        </div>
      ) : null}

      {isIncompleteSnapshot && snapshotIntegrity ? (
            <span className="inline-flex items-center gap-1 rounded-full border border-rose-300 bg-rose-50 px-2.5 py-1 font-bold text-rose-800">
              ⚠️ 快照不完整（仅 {snapshotIntegrity.effectiveCount}/{snapshotIntegrity.catalogTotal} 只），建议强制重扫补全
            </span>
          ) : null}
          {discoveryStorageBadge ? (
            <span
              className={cn(
                "inline-flex items-center gap-1 rounded-full border px-2.5 py-1 font-bold",
                discoveryStorageBadge.tone === "ok"
                  ? "border-emerald-200 bg-emerald-50 text-emerald-800"
                  : discoveryStorageBadge.tone === "danger"
                  ? "border-rose-300 bg-rose-50 text-rose-800"
                  : "border-slate-200 bg-slate-50 text-slate-700"
              )}
            >
              <CloudCheck className="h-3.5 w-3.5" />
              {discoveryStorageBadge.label}
            </span>
          ) : null}
          {discovery ? (
            <span className="text-slate-500 tabular-nums">
              已归档 {availableDates.length} 日 · 更新于 {discoveryTimeLabel}
            </span>
          ) : null}
        </div>
      </section>

      {preMarketNotice ? (
        <div className="flex items-start gap-2 rounded-xl border border-blue-200 bg-blue-50 px-4 py-2.5 text-xs font-medium text-blue-950">
          <Info className="mt-0.5 h-4 w-4 shrink-0 text-blue-700" />
          <span>
            {preMarketNotice}
            {discovery?.scanDate ? `（当前快照日期：${discovery.scanDate}）` : ""}
          </span>
        </div>
      ) : null}

      {isIncompleteSnapshot && snapshotIntegrity ? (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-xs text-amber-950">
          <div className="flex items-start gap-2">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-700" />
            <div>
              <strong className="font-bold text-amber-950">
                ⚠️ 快照不完整（仅 {snapshotIntegrity.effectiveCount}/{snapshotIntegrity.catalogTotal} 只），建议强制重扫补全
              </strong>
              <p className="mt-0.5 text-amber-900/90">
                当前快照覆盖率仅 {(snapshotIntegrity.effectiveRatio * 100).toFixed(1)}%（低于 85% / {snapshotIntegrity.requiredMinCount} 只完整性红线），宽度指标与总成交额存在偏差；后端已将该快照标记为无效缓存，点击右侧按钮将强制拉取全量 5,225 股收盘行情并覆盖归档。
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => void handleRefreshDiscovery()}
            disabled={rescanLoading || discoveryLoading}
            className="inline-flex items-center gap-1.5 rounded-lg bg-amber-600 px-3.5 py-2 text-xs font-bold text-white shadow-xs transition hover:bg-amber-700 disabled:opacity-50 shrink-0"
          >
            <RefreshCw className={cn("h-3.5 w-3.5", rescanLoading ? "animate-spin" : "")} />
            {rescanLoading ? "正在补全重扫..." : "补全重扫全市场"}
          </button>
        </div>
      ) : null}

      {rescanNotice ? (
        <div
          className={cn(
            "flex items-start gap-2 rounded-xl border px-4 py-2.5 text-xs font-medium",
            rescanNotice.tone === "ok"
              ? "border-emerald-200 bg-emerald-50 text-emerald-900"
              : rescanNotice.tone === "warn"
              ? "border-amber-300 bg-amber-50 text-amber-950"
              : "border-blue-200 bg-blue-50 text-blue-900"
          )}
        >
          {rescanNotice.tone === "ok" ? (
            <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-700" />
          ) : rescanNotice.tone === "warn" ? (
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-700" />
          ) : (
            <Info className="mt-0.5 h-4 w-4 shrink-0 text-blue-700" />
          )}
          <span>{rescanNotice.text}</span>
        </div>
      ) : null}

      {/* 主切换 Tabs */}
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          onClick={() => setActiveMainTab("radar")}
          className={cn(
            "inline-flex items-center gap-2 rounded-xl border px-4 py-2.5 text-sm font-bold transition",
            activeMainTab === "radar"
              ? "border-blue-700 bg-blue-700 text-white shadow-xs"
              : "border-slate-200 bg-white text-slate-700 hover:bg-slate-50"
          )}
        >
          <Radar className="h-4 w-4" />
          全市场 5,225 股宽度 & 巨潮法定公告雷达
        </button>
        <button
          type="button"
          onClick={() => setActiveMainTab("portfolio")}
          className={cn(
            "inline-flex items-center gap-2 rounded-xl border px-4 py-2.5 text-sm font-bold transition",
            activeMainTab === "portfolio"
              ? "border-indigo-700 bg-indigo-700 text-white shadow-xs"
              : "border-slate-200 bg-white text-slate-700 hover:bg-slate-50"
          )}
        >
          <PieChart className="h-4 w-4" />
          组合层 4×4 相关性矩阵 & 动态半凯利资金分配
        </button>
        <button
          type="button"
          onClick={() => setActiveMainTab("oos")}
          className={cn(
            "inline-flex items-center gap-2 rounded-xl border px-4 py-2.5 text-sm font-bold transition",
            activeMainTab === "oos"
              ? "border-emerald-700 bg-emerald-700 text-white shadow-xs"
              : "border-slate-200 bg-white text-slate-700 hover:bg-slate-50"
          )}
        >
          <Activity className="h-4 w-4" />
          样本外实盘追踪 & 核心池/池外雷达 A/B 闭环
        </button>
      </div>

      {/* =================================================================== */}
      {/* TAB 1: 全市场 5,225 股宽度 + 巨潮公告黑马雷达                         */}
      {/* =================================================================== */}
      {activeMainTab === "radar" ? (
        <div className="space-y-5">
          {discoveryLoading && !discovery ? (
            <div className="flex items-center justify-center gap-2.5 rounded-2xl border border-slate-200 bg-white py-16 text-base text-slate-600">
              <Loader2 className="h-5 w-5 animate-spin text-blue-700" />
              正在加载 Supabase 云端全市场 5,225 股雷达快照...
            </div>
          ) : discoveryError ? (
            <div className="rounded-2xl border border-rose-200 bg-rose-50 p-5 text-sm text-rose-800">
              全市场快照读取失败：{discoveryError}
            </div>
          ) : !discovery || !b ? (
            <div className="rounded-2xl border border-dashed border-slate-300 bg-white p-8 text-center space-y-3">
              <div className="text-base font-bold text-slate-800">
                {notFoundDate
                  ? `暂无 ${notFoundDate} 的全市场 5,225 股雷达归档快照`
                  : "云端与本地暂无已归档的全市场 5,225 股雷达快照"}
              </div>
              <p className="text-xs text-slate-500">
                {notFoundDate
                  ? "该日期可能为非交易日或尚未执行全市场扫描。您可在上方下拉菜单切换已有历史日期，或点击下方回到最新归档快照。"
                  : "点击下方按钮即可执行首次全市场 5,225 股扫描并归档至 Supabase 云端。"}
              </p>
              <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
                {latestArchivedDate ? (
                  <button
                    type="button"
                    onClick={() => void loadSnapshotByDate(latestArchivedDate)}
                    className="rounded-xl border border-blue-200 bg-blue-50 px-4 py-2 text-xs font-bold text-blue-800 hover:bg-blue-100"
                  >
                    加载最新归档快照（{latestArchivedDate}）
                  </button>
                ) : null}
                <button
                  type="button"
                  disabled={rescanDisabled}
                  onClick={() => void handleRefreshDiscovery()}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-blue-700 px-4 py-2 text-xs font-bold text-white hover:bg-blue-800 disabled:bg-slate-400"
                >
                  <RefreshCw className={cn("h-3.5 w-3.5", rescanLoading ? "animate-spin" : "")} />
                  {rescanLoading ? "正在扫描..." : "立即扫描并归档至云端"}
                </button>
              </div>
            </div>
          ) : (
            <>
              {/* 1. 全市场 5,225 股真实情绪宽度与熔断诊断面板 */}
              <section className="rounded-2xl border border-slate-200 bg-white p-5 shadow-2xs space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="rounded-full bg-slate-900 px-2.5 py-0.5 text-xs font-bold text-white">
                      全市场真实宽度 [K]
                    </span>
                    <span className="text-lg font-extrabold text-slate-900">
                      情绪阶段：
                      {b.totalActiveNonSt === 0
                        ? "数据不可用（盘前未开盘或行情异常）"
                        : b.stage}
                    </span>
                    <span className="rounded-lg border border-blue-200 bg-blue-50 px-2.5 py-0.5 text-xs font-bold text-blue-800">
                      建议短线总仓位上限：
                      {b.totalActiveNonSt === 0
                        ? "数据不可用（盘前未开盘或行情异常）"
                        : b.maxPositionLabel}
                    </span>
                  </div>

                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    <span
                      className={cn(
                        "rounded-full border px-2.5 py-0.5 font-bold",
                        b.circuitBreakerTriggered
                          ? "border-rose-300 bg-rose-100 text-rose-800"
                          : "border-emerald-200 bg-emerald-50 text-emerald-700"
                      )}
                    >
                      {b.circuitBreakerTriggered ? "已触发全市场熔断（0%）" : "未触发全市场熔断"}
                    </span>
                    <span
                      className={cn(
                        "rounded-full border px-2.5 py-0.5 font-semibold",
                        discoveryStorageBadge?.tone === "ok"
                          ? "border-emerald-200 bg-emerald-50 text-emerald-800"
                          : discoveryStorageBadge?.tone === "danger"
                          ? "border-rose-300 bg-rose-50 text-rose-800"
                          : "border-slate-200 bg-slate-50 text-slate-600"
                      )}
                    >
                      {discoveryStorageBadge?.label ?? "已归档至本地 JSON"} · {discovery.scanDate}（更新于{" "}
                      {discoveryTimeLabel}）· 耗时 {(discovery.scanDurationMs / 1000).toFixed(1)}s
                    </span>
                    {isDiscoveryStale ? (
                      <span className="rounded-full border border-amber-300 bg-amber-50 px-2.5 py-0.5 font-bold text-amber-900">
                        历史/非当日快照（早于 {todayBeijing}）
                      </span>
                    ) : null}
                  </div>
                </div>

                {discovery.cninfoRiskSourceStatus && discovery.cninfoRiskSourceStatus !== "ok" ? (
                  <div className="rounded-xl border border-amber-300 bg-amber-50 px-4 py-2.5 text-xs text-amber-950">
                    <strong className="inline-flex items-center gap-1 text-amber-900">
                      <AlertTriangle className="h-4 w-4 shrink-0" />
                      公告风控源处于降级状态（{discovery.cninfoRiskSourceStatus}）：
                    </strong>
                    <span className="ml-1">
                      未通过逐股 30 日双源排雷核验的候选已按 Fail-Closed 自动移出展示池。
                      {discovery.cninfoRiskSourceErrors && discovery.cninfoRiskSourceErrors.length > 0
                        ? ` 详情：${discovery.cninfoRiskSourceErrors[0]}`
                        : ""}
                    </span>
                  </div>
                ) : null}

                {/* 6 项全市场大字 KPI */}
                <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
                  <div className="rounded-xl bg-slate-50 p-3">
                    <div className="text-xs text-slate-500">实扫有效非ST</div>
                    <div className="mt-1 text-xl font-extrabold text-slate-900 tabular-nums">
                      {b.totalActiveNonSt} 只
                    </div>
                    <div className="text-[11px] text-slate-500">
                      目录共 {b.totalListedCatalog} 只
                    </div>
                  </div>

                  <div className="rounded-xl bg-slate-50 p-3">
                    <div className="text-xs text-slate-500">上涨占比 / 中位数</div>
                    <div className="mt-1 text-xl font-extrabold text-slate-900 tabular-nums">
                      {b.upRatioPct}%
                    </div>
                    <div className="text-[11px] text-slate-500 tabular-nums">
                      涨 {b.upCount} / 跌 {b.downCount} · 中位 {b.medianReturnPct >= 0 ? "+" : ""}
                      {b.medianReturnPct}%
                    </div>
                  </div>

                  <div className="rounded-xl bg-slate-50 p-3">
                    <div className="text-xs text-slate-500">非ST 涨停 / 跌停</div>
                    <div className="mt-1 text-xl font-extrabold tabular-nums">
                      <span className="text-[var(--up)]">{b.limitUpCount}</span>
                      <span className="mx-1 text-slate-400">/</span>
                      <span className="text-[var(--down)]">{b.limitDownCount}</span>
                    </div>
                    <div className="text-[11px] text-slate-500 tabular-nums">
                      大面(≤-7%) {b.bigLossCount} 家
                    </div>
                  </div>

                  <div className="rounded-xl bg-slate-50 p-3">
                    <div className="text-xs text-slate-500">全市场炸板率</div>
                    <div className="mt-1 text-xl font-extrabold text-amber-800 tabular-nums">
                      {b.blownBoardRatePct !== null ? `${b.blownBoardRatePct}%` : "--"}
                    </div>
                    <div className="text-[11px] text-slate-500 tabular-nums">
                      炸板 {b.blownBoardCount} 家
                    </div>
                  </div>

                  <div className="rounded-xl bg-slate-50 p-3">
                    <div className="text-xs text-slate-500">沪深总成交额</div>
                    <div className="mt-1 text-xl font-extrabold text-blue-800 tabular-nums">
                      {b.totalTurnoverBillion.toFixed(0)} 亿
                    </div>
                    <div className="text-[11px] text-slate-500">真实逐股汇总</div>
                  </div>

                  <div className="rounded-xl bg-slate-50 p-3">
                    <div className="text-xs text-slate-500">风格跷跷板</div>
                    <div className="mt-1 text-sm font-extrabold text-slate-900 tabular-nums">
                      微盘 {b.microCapAvgPct > 0 ? "+" : ""}
                      {b.microCapAvgPct}%
                    </div>
                    <div className="text-xs font-semibold text-slate-600 tabular-nums">
                      大盘 {b.largeCapAvgPct > 0 ? "+" : ""}
                      {b.largeCapAvgPct}% · 20CM {b.growth20cmAvgPct > 0 ? "+" : ""}
                      {b.growth20cmAvgPct}%
                    </div>
                  </div>
                </div>

                {discovery.static72RiskOverlap.length > 0 ? (
                  <div className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-xs text-rose-900">
                    <strong className="inline-flex items-center gap-1 text-rose-800">
                      <ShieldAlert className="h-4 w-4" />
                      核心 72 股池近 7 日巨潮法定排雷预警（{discovery.static72RiskOverlap.length} 条）：
                    </strong>
                    <span className="ml-1">
                      {discovery.static72RiskOverlap
                        .map((r) => `${r.name}(${r.code})：${r.title}`)
                        .join(" ｜ ")}
                    </span>
                  </div>
                ) : null}
              </section>

              {/* 2. 四类全市场动态初筛切换 */}
              <div className="flex flex-wrap gap-2">
                {[
                  {
                    id: "catalyst" as const,
                    label: `巨潮公告催化黑马（${discovery.catalystDarkHorses.length}）`,
                  },
                  {
                    id: "breakout" as const,
                    label: `全市场放量突破先锋（${discovery.shortTermBreakouts.length}）`,
                  },
                  {
                    id: "value" as const,
                    label: `≤180亿低估值右侧初筛（${discovery.valueInflectionScreen.length}）`,
                  },
                  {
                    id: "risk_mine" as const,
                    label: `巨潮减持/立案排雷黑名单（${discovery.riskMineBlacklist.length}）`,
                  },
                ].map((t) => (
                  <button
                    key={t.id}
                    type="button"
                    onClick={() => setRadarTab(t.id)}
                    className={cn(
                      "rounded-full border px-3.5 py-1.5 text-xs font-bold transition",
                      radarTab === t.id
                        ? t.id === "risk_mine"
                          ? "border-rose-700 bg-rose-700 text-white"
                          : "border-blue-700 bg-blue-700 text-white"
                        : "border-slate-200 bg-white text-slate-700 hover:bg-slate-50"
                    )}
                  >
                    {t.label}
                  </button>
                ))}
              </div>

              {radarTab === "catalyst" ? (
                <CandidateTable
                  items={discovery.catalystDarkHorses}
                  emptyText="近 7 日暂无通过流动性与排雷过滤的重大合同/业绩/重组/增持公告标的。"
                />
              ) : radarTab === "breakout" ? (
                <CandidateTable
                  items={discovery.shortTermBreakouts}
                  emptyText="当日全市场暂无满足 ≥5亿成交额且涨幅 ≥5% 的非一字放量先锋。"
                />
              ) : radarTab === "value" ? (
                <CandidateTable
                  items={discovery.valueInflectionScreen}
                  emptyText="当日全市场暂无满足 30–180亿市值、0<PE≤25、PB≤3.5 且右侧微涨的中小盘标的。"
                />
              ) : (
                <div className="space-y-2.5">
                  {discovery.riskMineBlacklist.map((ev) => (
                    <div
                      key={ev.id}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-rose-200/80 bg-rose-50/40 px-4 py-3 text-sm"
                    >
                      <div className="space-y-0.5">
                        <div className="flex flex-wrap items-center gap-2">
                          <AlertTriangle className="h-4 w-4 text-rose-600 shrink-0" />
                          <span className="font-bold text-slate-900">{ev.name}</span>
                          <span className="font-mono text-xs text-slate-500">{ev.code}</span>
                          <span className="rounded bg-rose-100 px-2 py-0.5 text-[11px] font-bold text-rose-800">
                            {ev.announcementDate}
                          </span>
                          {ev.inStatic72Pool ? (
                            <span className="rounded bg-rose-700 px-2 py-0.5 text-[11px] font-bold text-white">
                              命中核心72股池！
                            </span>
                          ) : null}
                        </div>
                        <div className="text-xs text-slate-700">{ev.title}</div>
                      </div>
                      <a
                        href={ev.pdfUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 text-xs font-semibold text-rose-700 hover:underline shrink-0"
                      >
                        巨潮公告原件
                        <ExternalLink className="h-3.5 w-3.5" />
                      </a>
                    </div>
                  ))}
                </div>
              )}

              <div className="text-xs text-slate-500 space-y-1">
                {discovery.dataGaps.map((g, i) => (
                  <p key={i}>{g}</p>
                ))}
              </div>
            </>
          )}
        </div>
      ) : activeMainTab === "portfolio" ? (
        /* ================================================================= */
        /* TAB 2: 组合层 4×4 相关性矩阵 & 动态半凯利资金分配                    */
        /* ================================================================= */
        <div className="space-y-5">
          {/* 账户总资金 & 风险偏好控制条 */}
          <section className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-indigo-200 bg-white p-4 shadow-2xs">
            <div className="flex flex-wrap items-center gap-2.5 text-sm">
              <label className="inline-flex items-center gap-2 rounded-xl border border-slate-200 bg-slate-50 px-3 py-1.5">
                <span className="text-xs font-bold text-slate-600">总资金（元）</span>
                <input
                  type="number"
                  min={10000}
                  step={10000}
                  value={capitalInput}
                  onChange={(e) => setCapitalInput(e.target.value)}
                  className="w-28 bg-transparent font-extrabold text-slate-900 tabular-nums focus:outline-none"
                />
              </label>
              {["100000", "300000", "1000000"].map((v) => (
                <button
                  key={v}
                  type="button"
                  onClick={() => setCapitalInput(v)}
                  className={cn(
                    "rounded-lg border px-2.5 py-1.5 text-xs font-semibold",
                    capitalInput === v
                      ? "border-indigo-700 bg-indigo-50 text-indigo-800"
                      : "border-slate-200 bg-white text-slate-600"
                  )}
                >
                  ¥{(Number(v) / 10000).toFixed(0)}万
                </button>
              ))}
            </div>

            <div className="flex items-center gap-1.5 rounded-xl bg-slate-100 p-1 text-xs">
              {(
                [
                  { id: "conservative", label: "保守 0.25x Kelly" },
                  { id: "balanced", label: "均衡 0.50x Kelly" },
                  { id: "aggressive", label: "积极 0.65x Kelly" },
                ] as const
              ).map((p) => (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => setRiskProfile(p.id)}
                  className={cn(
                    "rounded-lg px-3 py-1.5 font-bold transition",
                    riskProfile === p.id
                      ? "bg-white text-indigo-700 shadow-2xs"
                      : "text-slate-600 hover:text-slate-900"
                  )}
                >
                  {p.label}
                </button>
              ))}
            </div>
          </section>

          {portfolioLoading ? (
            <div className="flex items-center justify-center gap-2.5 rounded-2xl border border-slate-200 bg-white py-16 text-base text-slate-600">
              <Loader2 className="h-5 w-5 animate-spin text-indigo-700" />
              正在拉取四大体系入选标的近 60 个交易日真实序列，计算 4×4 相关性矩阵与多策略凯利分配...
            </div>
          ) : portfolioError ? (
            <div className="rounded-2xl border border-rose-200 bg-rose-50 p-5 text-sm text-rose-800">
              组合计算失败：{portfolioError}
            </div>
          ) : portfolio ? (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500">
                <span>
                  数据时间戳（北京时间）：<strong className="text-slate-800">{portfolioTimeLabel}</strong>
                  {" · "}
                  回溯样本 {portfolio.lookbackTradingDays} 个交易日
                </span>
                <span className="rounded-full border border-indigo-200 bg-indigo-50 px-2.5 py-0.5 font-semibold text-indigo-800">
                  {portfolio.calibrationMode === "REALIZED_OOS_PNL"
                    ? "实盘 OOS 净值相关性模式"
                    : `60日篮子代理模式（OOS ${portfolio.oosResolvedDays}/${portfolio.calibrationMinDays} 日）`}
                </span>
              </div>

              {/* 1. 组合总仓位与现金期权储备 KPI */}
              <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
                <div className="rounded-2xl border border-slate-200 bg-white p-4">
                  <div className="text-xs text-slate-500">当前体制总仓位硬上限</div>
                  <div className="mt-1 text-2xl font-extrabold text-indigo-700 tabular-nums">
                    {portfolio.regimeGrossCapPct}%
                  </div>
                  <div className="mt-0.5 text-[11px] text-slate-500">
                    {portfolio.regimeSourceLabel}
                  </div>
                </div>
                <div className="rounded-2xl border border-slate-200 bg-white p-4">
                  <div className="text-xs text-slate-500">实际执行权益仓位（100股取整后）</div>
                  <div className="mt-1 text-2xl font-extrabold text-slate-900 tabular-nums">
                    {portfolio.effectiveGrossEquityPct}%
                  </div>
                  <div className="mt-0.5 text-xs text-slate-600 tabular-nums">
                    ¥{(portfolio.totalCapitalYuan - portfolio.cashReserveYuan).toLocaleString()}
                  </div>
                </div>
                <div className="rounded-2xl border border-emerald-200 bg-emerald-50/40 p-4">
                  <div className="text-xs text-emerald-800">现金期权储备（防守/抄底子弹）</div>
                  <div className="mt-1 text-2xl font-extrabold text-emerald-700 tabular-nums">
                    {portfolio.cashReservePct}%
                  </div>
                  <div className="mt-0.5 text-xs text-emerald-800 tabular-nums">
                    ¥{portfolio.cashReserveYuan.toLocaleString()}
                  </div>
                </div>
                <div className="rounded-2xl border border-slate-200 bg-white p-4">
                  <div className="text-xs text-slate-500">单票硬上限 & 协方差窗口</div>
                  <div className="mt-1 text-2xl font-extrabold text-slate-900 tabular-nums">
                    ≤{portfolio.singleStockHardCapPct}% / {portfolio.lookbackTradingDays}日
                  </div>
                  <div className="mt-0.5 text-[11px] text-slate-500">
                    跨体系重叠自动去重防翻倍风险
                  </div>
                </div>
              </div>

              {/* 2. 4×4 跨体系真实相关性热力矩阵 + 三套组合模型对比 */}
              <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                <section className="rounded-2xl border border-slate-200 bg-white p-4 shadow-2xs">
                  <h2 className="flex items-center gap-1.5 text-sm font-bold text-slate-900">
                    <Layers className="h-4 w-4 text-indigo-700" />
                    四大体系 60 交易日真实 Pearson 相关性矩阵（[C]）
                  </h2>
                  <p className="mt-1 text-xs text-slate-500">
                    相关系数越低（绿色），组合分散化降波动效果越强；相关系数越高（红色），多策略凯利会自动收缩重复风险暴露。
                  </p>
                  <div className="mt-3 overflow-x-auto">
                    <table className="w-full border-collapse text-center text-xs">
                      <thead>
                        <tr>
                          <th className="border border-slate-200 bg-slate-50 px-2 py-2 text-left text-slate-600">
                            体系
                          </th>
                          {portfolio.systemMetrics.map((m) => (
                            <th
                              key={m.systemId}
                              className="border border-slate-200 bg-slate-50 px-2 py-2 font-semibold text-slate-700"
                            >
                              {m.title.replace(" V1.1", "")}
                            </th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {portfolio.systemMetrics.map((rowM, i) => (
                          <tr key={rowM.systemId}>
                            <td className="border border-slate-200 bg-slate-50 px-2 py-2 text-left font-bold text-slate-800">
                              {rowM.title.replace(" V1.1", "")}
                            </td>
                            {portfolio.correlationMatrix[i].map((rho, j) => (
                              <td
                                key={`${i}-${j}`}
                                className={cn(
                                  "border border-slate-200 px-2 py-2 font-mono font-bold tabular-nums",
                                  i === j
                                    ? "bg-slate-100 text-slate-500"
                                    : rho === null
                                    ? "text-slate-400"
                                    : rho <= 0.35
                                    ? "bg-emerald-50 text-emerald-800"
                                    : rho <= 0.65
                                    ? "bg-amber-50 text-amber-800"
                                    : "bg-rose-50 text-rose-800"
                                )}
                              >
                                {rho !== null ? rho.toFixed(2) : "--"}
                              </td>
                            ))}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </section>

                <section className="rounded-2xl border border-slate-200 bg-white p-4 shadow-2xs">
                  <h2 className="text-sm font-bold text-slate-900">
                    三套组合分配模型同窗口实测对比（等权 vs 风险平价 vs 相关性修正凯利）
                  </h2>
                  <div className="mt-3 space-y-2.5">
                    {portfolio.modelComparison.map((row) => (
                      <div
                        key={row.modelId}
                        className={cn(
                          "rounded-xl border p-3 text-xs",
                          row.modelId === "half_kelly"
                            ? "border-indigo-300 bg-indigo-50/50"
                            : "border-slate-200 bg-slate-50/50"
                        )}
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="font-bold text-slate-900">{row.label}</span>
                          <span className="font-mono font-bold text-indigo-800 tabular-nums">
                            权益 {row.grossEquityPct}% / 现金 {row.cashReservePct}%
                          </span>
                        </div>
                        <div className="mt-1.5 flex flex-wrap gap-x-4 gap-y-1 text-slate-700 tabular-nums">
                          <span>
                            60日年化波动{" "}
                            <strong>
                              {row.realizedAnnVolPct !== null ? `${row.realizedAnnVolPct}%` : "--"}
                            </strong>
                          </span>
                          <span>
                            60日最大回撤{" "}
                            <strong>
                              {row.realizedMaxDd60dPct !== null ? `${row.realizedMaxDd60dPct}%` : "--"}
                            </strong>
                          </span>
                          <span>
                            分散化比率 DR{" "}
                            <strong>
                              {row.diversificationRatio !== null ? `${row.diversificationRatio}x` : "--"}
                            </strong>
                          </span>
                        </div>
                        <p className="mt-1 text-[11px] text-slate-500">{row.note}</p>
                      </div>
                    ))}
                  </div>
                </section>
              </div>

              {/* 3. 四大体系资金分配明细表 */}
              <section className="rounded-2xl border border-slate-200 bg-white p-4 shadow-2xs">
                <h2 className="text-sm font-bold text-slate-900">
                  分体系波动率与动态凯利预算分配
                </h2>
                <div className="mt-3 overflow-x-auto">
                  <table className="w-full min-w-[680px] border-collapse text-left text-xs">
                    <thead>
                      <tr className="border-b border-slate-200 bg-slate-50 text-slate-600">
                        <th className="px-3 py-2">选股体系</th>
                        <th className="px-3 py-2 text-right">标的数</th>
                        <th className="px-3 py-2 text-right">60日年化波动</th>
                        <th className="px-3 py-2 text-right">60日最大回撤</th>
                        <th className="px-3 py-2 text-right">等权</th>
                        <th className="px-3 py-2 text-right">风险平价</th>
                        <th className="px-3 py-2 text-right">凯利建议仓位</th>
                        <th className="px-3 py-2 text-right">建议金额</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 tabular-nums">
                      {portfolio.systemMetrics.map((m) => (
                        <tr key={m.systemId}>
                          <td className="px-3 py-2.5 font-bold text-slate-900">{m.title}</td>
                          <td className="px-3 py-2.5 text-right">{m.constituentCount}</td>
                          <td className="px-3 py-2.5 text-right">
                            {m.annualizedVolPct !== null ? `${m.annualizedVolPct}%` : "--"}
                          </td>
                          <td className="px-3 py-2.5 text-right">
                            {m.maxDrawdown60dPct !== null ? `${m.maxDrawdown60dPct}%` : "--"}
                          </td>
                          <td className="px-3 py-2.5 text-right text-slate-500">
                            {m.equalWeightPct}%
                          </td>
                          <td className="px-3 py-2.5 text-right text-slate-600">
                            {m.riskParityWeightPct}%
                          </td>
                          <td className="px-3 py-2.5 text-right font-extrabold text-indigo-700">
                            {m.halfKellyWeightPct}%
                          </td>
                          <td className="px-3 py-2.5 text-right font-bold text-slate-900">
                            ¥{m.allocatedYuan.toLocaleString()}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </section>

              {/* 4. 跨体系去重单票可执行计划表（含 A 股 100 股一手取整 & 单票止损风险额） */}
              <section className="rounded-2xl border border-slate-200 bg-white p-4 shadow-2xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h2 className="flex items-center gap-1.5 text-sm font-bold text-slate-900">
                    <Sparkles className="h-4 w-4 text-indigo-700" />
                    跨体系去重单票执行预算表（自动合并重叠标的 · 100 股一手取整）
                  </h2>
                  <span className="text-xs text-slate-500">
                    共 {portfolio.allocations.length} 只去重标的 · 单票硬上限 ≤{portfolio.singleStockHardCapPct}%
                  </span>
                </div>
                <div className="mt-3 overflow-x-auto">
                  <table className="w-full min-w-[760px] border-collapse text-left text-xs">
                    <thead>
                      <tr className="border-b border-slate-200 bg-slate-50 text-slate-600">
                        <th className="px-3 py-2">标的</th>
                        <th className="px-3 py-2">来源体系（自动去重）</th>
                        <th className="px-3 py-2 text-right">现价</th>
                        <th className="px-3 py-2 text-right">目标占比</th>
                        <th className="px-3 py-2 text-right">建议股数(100股手)</th>
                        <th className="px-3 py-2 text-right">实占资金</th>
                        <th className="px-3 py-2 text-right">硬止损价 / 最大亏额</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 tabular-nums">
                      {portfolio.allocations.map((a) => (
                        <tr key={a.code} className="hover:bg-slate-50/70">
                          <td className="px-3 py-2.5">
                            <span className="font-bold text-slate-900">{a.name}</span>
                            <span className="ml-1.5 font-mono text-[11px] text-slate-500">
                              {a.code}
                            </span>
                            {a.isCrossSystemResonance ? (
                              <span className="ml-1.5 rounded bg-indigo-700 px-1.5 py-0.5 text-[10px] font-bold text-white">
                                跨体系共振
                              </span>
                            ) : null}
                          </td>
                          <td className="px-3 py-2.5 text-slate-700">{a.systems.join(" + ")}</td>
                          <td className="px-3 py-2.5 text-right font-medium">
                            ¥{a.latestClose.toFixed(2)}
                          </td>
                          <td className="px-3 py-2.5 text-right font-bold text-indigo-700">
                            {a.targetWeightPct}%
                          </td>
                          <td className="px-3 py-2.5 text-right font-bold text-slate-900">
                            {a.suggestedShares > 0 ? `${a.suggestedShares} 股` : "0（单手超预算）"}
                          </td>
                          <td className="px-3 py-2.5 text-right font-semibold">
                            ¥{a.actualYuan.toLocaleString()}
                          </td>
                          <td className="px-3 py-2.5 text-right text-emerald-800">
                            ¥{a.stopLossPrice.toFixed(2)} / -¥{a.maxSingleLossYuan.toLocaleString()}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </section>

              <div className="text-xs text-slate-500 space-y-1">
                {portfolio.dataGaps.map((g, i) => (
                  <p key={i}>{g}</p>
                ))}
              </div>
            </>
          ) : null}
        </div>
      ) : (
        /* ================================================================= */
        /* TAB 3: Milestone 3 样本外实盘追踪 & 核心池 vs 池外雷达 A/B 闭环      */
        /* ================================================================= */
        <div className="space-y-5">
          <section className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-emerald-200 bg-white p-4 shadow-2xs">
            <div>
              <h2 className="flex items-center gap-1.5 text-sm font-bold text-slate-900">
                <Database className="h-4 w-4 text-emerald-700" />
                Milestone 3 样本外实盘验证与凯利自动校准闭环
              </h2>
              <p className="mt-0.5 text-xs text-slate-500">
                对应云端三表 `market_breadth_daily`、`daily_signal_snapshots`（OOS 写入后触发器防篡改锁定）、`daily_oos_outcomes`（T+1 可成交性 + T+2 合法卖出 + T+5 净收益）
                {oosReport ? ` · 报告更新于北京时间 ${oosTimeLabel}` : ""}。
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={oosActionLoading !== null}
                onClick={() => void handleRunOosAction("freeze")}
                className="inline-flex items-center gap-1.5 rounded-xl border border-emerald-200 bg-emerald-50 px-3.5 py-2 text-xs font-bold text-emerald-800 hover:bg-emerald-100 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {oosActionLoading === "freeze" ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <CheckCircle2 className="h-3.5 w-3.5" />
                )}
                {oosActionLoading === "freeze" ? "正在冻结..." : "冻结今日双池信号"}
              </button>
              <button
                type="button"
                disabled={oosActionLoading !== null}
                onClick={() => void handleRunOosAction("backfill")}
                className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-700 px-3.5 py-2 text-xs font-bold text-white shadow-xs hover:bg-emerald-800 disabled:cursor-not-allowed disabled:opacity-50"
              >
                <RefreshCw
                  className={cn("h-3.5 w-3.5", oosActionLoading === "backfill" ? "animate-spin" : "")}
                />
                {oosActionLoading === "backfill" ? "正在回填..." : "回填 T+1/T+5 实盘结果"}
              </button>
            </div>
          </section>

          {oosMessage ? (
            <div className="rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-2.5 text-xs font-semibold text-emerald-900">
              {oosMessage}
            </div>
          ) : null}

          {oosActionError ? (
            <div className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-2.5 text-xs font-semibold text-rose-800">
              操作提示：{oosActionError}
            </div>
          ) : null}

          {oosLoading ? (
            <div className="flex items-center justify-center gap-2.5 rounded-2xl border border-slate-200 bg-white py-16 text-base text-slate-600">
              <Loader2 className="h-5 w-5 animate-spin text-emerald-700" />
              正在加载 Supabase 样本外实盘追踪与 A/B 对照统计...
            </div>
          ) : oosError ? (
            <div className="rounded-2xl border border-rose-200 bg-rose-50 p-5 text-sm text-rose-800">
              OOS 报告加载失败：{oosError}
            </div>
          ) : oosReport ? (
            <>
              {/* 顶部 4 项闭环 KPI */}
              <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
                <div className="rounded-2xl border border-slate-200 bg-white p-4">
                  <div className="text-xs text-slate-500">已归档全市场宽度日志</div>
                  <div className="mt-1 text-2xl font-extrabold text-slate-900 tabular-nums">
                    {oosReport.totalBreadthDays} 天
                  </div>
                  <div className="mt-0.5 text-[11px] text-slate-500">
                    表 `market_breadth_daily`（每日1行）
                  </div>
                </div>
                <div className="rounded-2xl border border-slate-200 bg-white p-4">
                  <div className="text-xs text-slate-500">已冻结股票级信号</div>
                  <div className="mt-1 text-2xl font-extrabold text-slate-900 tabular-nums">
                    {oosReport.totalFrozenSignals} 条
                  </div>
                  <div className="mt-0.5 text-[11px] text-slate-500 tabular-nums">
                    核心池 {oosReport.abComparison.corePool.frozenCount} · 池外雷达{" "}
                    {oosReport.abComparison.radarExternal.frozenCount}
                  </div>
                </div>
                <div className="rounded-2xl border border-slate-200 bg-white p-4">
                  <div className="text-xs text-slate-500">已回填 T+1/T+5 实盘</div>
                  <div className="mt-1 text-2xl font-extrabold text-emerald-700 tabular-nums">
                    {oosReport.totalTrackedOutcomes} 条
                  </div>
                  <div className="mt-0.5 text-[11px] text-slate-500">
                    表 `daily_oos_outcomes`（含分级摩擦扣费）
                  </div>
                </div>
                <div className="rounded-2xl border border-indigo-200 bg-indigo-50/40 p-4">
                  <div className="text-xs text-indigo-800">组合凯利实盘自动校准进度</div>
                  <div className="mt-1 text-2xl font-extrabold text-indigo-700 tabular-nums">
                    {oosReport.resolvedTradingDays} / {oosReport.calibrationMinDays} 日
                  </div>
                  <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-indigo-100">
                    <div
                      className="h-full rounded-full bg-indigo-600"
                      style={{ width: `${oosReport.calibrationProgressPct}%` }}
                    />
                  </div>
                  <div className="mt-1 text-[11px] text-indigo-700 font-semibold">
                    {oosReport.kellyCalibrationMode === "REALIZED_OOS_PNL"
                      ? "已切换实盘 OOS 净值相关性校准"
                      : "积累满 20 交易日自动切换实盘净值校准"}
                  </div>
                </div>
              </div>

              {/* 核心池 vs 池外雷达 同台 A/B 对照卡片 */}
              <section className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                {[oosReport.abComparison.corePool, oosReport.abComparison.radarExternal].map(
                  (pool) => (
                    <div
                      key={pool.sourceType}
                      className={cn(
                        "rounded-2xl border p-4 shadow-2xs",
                        pool.sourceType === "radar_external"
                          ? "border-emerald-200 bg-emerald-50/30"
                          : "border-slate-200 bg-white"
                      )}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <h3 className="text-sm font-bold text-slate-900">{pool.label}</h3>
                        <span className="rounded-full bg-slate-900 px-2.5 py-0.5 text-[11px] font-bold text-white tabular-nums">
                          通过率 {pool.passRatePct}%
                        </span>
                      </div>
                      <div className="mt-3 grid grid-cols-2 gap-2.5 text-xs sm:grid-cols-4 tabular-nums">
                        <div className="rounded-lg bg-white/80 p-2.5 border border-slate-100">
                          <div className="text-slate-500">冻结 / 入选</div>
                          <div className="mt-0.5 font-extrabold text-slate-900">
                            {pool.frozenCount} / {pool.recommendedCount}
                          </div>
                        </div>
                        <div className="rounded-lg bg-white/80 p-2.5 border border-slate-100">
                          <div className="text-slate-500">T+1 可成交率</div>
                          <div className="mt-0.5 font-extrabold text-slate-900">
                            {pool.tradableRatePct !== null ? `${pool.tradableRatePct}%` : "待T+1"}
                          </div>
                        </div>
                        <div className="rounded-lg bg-white/80 p-2.5 border border-slate-100">
                          <div className="text-slate-500">T+1 / T+2 净收益</div>
                          <div className="mt-0.5 font-extrabold text-slate-900">
                            {pool.avgT1NetReturnPct !== null ? `${pool.avgT1NetReturnPct}%` : "--"} /{" "}
                            {pool.avgT2NetReturnPct !== null ? `${pool.avgT2NetReturnPct}%` : "--"}
                          </div>
                        </div>
                        <div className="rounded-lg bg-white/80 p-2.5 border border-slate-100">
                          <div className="text-slate-500">T+5 净收益 / 胜率</div>
                          <div className="mt-0.5 font-extrabold text-slate-900">
                            {pool.avgT5NetReturnPct !== null ? `${pool.avgT5NetReturnPct}%` : "--"} /{" "}
                            {pool.winRateT5Pct !== null ? `${pool.winRateT5Pct}%` : "--"}
                          </div>
                        </div>
                      </div>
                      <div className="mt-2 text-[11px] text-slate-500 tabular-nums">
                        平均摩擦成本 {pool.avgFrictionBps !== null ? `${pool.avgFrictionBps} bps` : "--"} ·
                        5日平均 MAE {pool.avgMae5dPct !== null ? `${pool.avgMae5dPct}%` : "--"} ·
                        5日平均 MFE {pool.avgMfe5dPct !== null ? `${pool.avgMfe5dPct}%` : "--"}
                      </div>
                    </div>
                  )
                )}
              </section>

              {/* 全市场每日宽度与三级熔断日志表 */}
              <section className="rounded-2xl border border-slate-200 bg-white p-4 shadow-2xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-sm font-bold text-slate-900">
                    全市场 5,028 股宽度与体系一三级熔断日志（market_breadth_daily）
                  </h3>
                  <span className="text-xs text-slate-500">
                    {oosReport.circuitBreakerAudit.note}
                  </span>
                </div>
                {oosReport.recentBreadth.length === 0 ? (
                  <p className="mt-3 text-xs text-slate-500">
                    暂无已归档宽度日志，点击上方「冻结今日双池信号」或重扫全市场后自动落库。
                  </p>
                ) : (
                  <div className="mt-3 overflow-x-auto">
                    <table className="w-full min-w-[740px] border-collapse text-left text-xs">
                      <thead>
                        <tr className="border-b border-slate-200 bg-slate-50 text-slate-600">
                          <th className="px-3 py-2">日期</th>
                          <th className="px-3 py-2 text-right">有效股数</th>
                          <th className="px-3 py-2 text-right">上涨占比</th>
                          <th className="px-3 py-2 text-right">中位数涨跌</th>
                          <th className="px-3 py-2 text-right">涨停 / 跌停</th>
                          <th className="px-3 py-2 text-right">成交额(亿)</th>
                          <th className="px-3 py-2">熔断等级</th>
                          <th className="px-3 py-2">触发依据</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100 tabular-nums">
                        {oosReport.recentBreadth.map((row) => (
                          <tr key={row.scan_date}>
                            <td className="px-3 py-2 font-mono font-bold text-slate-900">
                              {row.scan_date}
                            </td>
                            <td className="px-3 py-2 text-right">{row.total_stocks}</td>
                            <td className="px-3 py-2 text-right">
                              {(Number(row.up_ratio) * 100).toFixed(2)}%
                            </td>
                            <td
                              className={cn(
                                "px-3 py-2 text-right font-bold",
                                Number(row.median_return) > 0
                                  ? "text-[var(--up)]"
                                  : Number(row.median_return) < 0
                                  ? "text-[var(--down)]"
                                  : "text-slate-600"
                              )}
                            >
                              {Number(row.median_return) >= 0 ? "+" : ""}
                              {(Number(row.median_return) * 100).toFixed(2)}%
                            </td>
                            <td className="px-3 py-2 text-right">
                              <span className="text-[var(--up)] font-bold">
                                {row.limit_up_count}
                              </span>
                              {" / "}
                              <span className="text-[var(--down)] font-bold">
                                {row.limit_down_count}
                              </span>
                            </td>
                            <td className="px-3 py-2 text-right">
                              {row.total_turnover_yi !== null
                                ? Number(row.total_turnover_yi).toFixed(0)
                                : "--"}
                            </td>
                            <td className="px-3 py-2">
                              <span
                                className={cn(
                                  "rounded-full px-2 py-0.5 text-[11px] font-bold",
                                  row.circuit_breaker_level === 2
                                    ? "bg-rose-100 text-rose-800"
                                    : row.circuit_breaker_level === 1
                                    ? "bg-amber-100 text-amber-800"
                                    : "bg-emerald-100 text-emerald-800"
                                )}
                              >
                                Level {row.circuit_breaker_level}
                                {row.circuit_breaker_level === 2
                                  ? " 空仓熔断"
                                  : row.circuit_breaker_level === 1
                                  ? " 减半警戒"
                                  : " 正常"}
                              </span>
                            </td>
                            <td className="px-3 py-2 text-slate-600 max-w-xs truncate">
                              {row.breaker_reason ?? "--"}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </section>

              {/* 四大体系实盘追踪汇总 */}
              <section className="rounded-2xl border border-slate-200 bg-white p-4 shadow-2xs">
                <h3 className="text-sm font-bold text-slate-900">
                  四大体系样本外实盘追踪明细（按可成交信号净收益核算）
                </h3>
                <div className="mt-3 overflow-x-auto">
                  <table className="w-full min-w-[640px] border-collapse text-left text-xs">
                    <thead>
                      <tr className="border-b border-slate-200 bg-slate-50 text-slate-600">
                        <th className="px-3 py-2">体系</th>
                        <th className="px-3 py-2 text-right">历史入选</th>
                        <th className="px-3 py-2 text-right">T+1 已验 / 可成交</th>
                        <th className="px-3 py-2 text-right">T+1 均净收益</th>
                        <th className="px-3 py-2 text-right">T+5 均净收益</th>
                        <th className="px-3 py-2 text-right">实盘胜率</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 tabular-nums">
                      {oosReport.enginePerformance.map((ep) => (
                        <tr key={ep.systemId}>
                          <td className="px-3 py-2 font-bold text-slate-900">{ep.label}</td>
                          <td className="px-3 py-2 text-right">{ep.recommendedCount}</td>
                          <td className="px-3 py-2 text-right">
                            {ep.evaluatedT1Count} / {ep.tradableCount}
                          </td>
                          <td className="px-3 py-2 text-right">
                            {ep.avgT1NetReturnPct !== null ? `${ep.avgT1NetReturnPct}%` : "待T+1"}
                          </td>
                          <td className="px-3 py-2 text-right">
                            {ep.avgT5NetReturnPct !== null ? `${ep.avgT5NetReturnPct}%` : "待T+5"}
                          </td>
                          <td className="px-3 py-2 text-right">
                            {ep.winRatePct !== null ? `${ep.winRatePct}%` : "--"}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </section>

              <div className="text-xs text-slate-500 space-y-1">
                {oosReport.dataGaps.map((g, i) => (
                  <p key={i}>{g}</p>
                ))}
              </div>
            </>
          ) : null}
        </div>
      )}
    </div>
  );
}
