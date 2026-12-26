"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import {
  AlertTriangle,
  ArrowUpRight,
  CheckCircle2,
  Clock,
  Database,
  History,
  Info,
  Loader2,
  PauseCircle,
  ShieldAlert,
  SlidersHorizontal,
  Timer,
  XCircle,
  Zap,
} from "lucide-react";
import {
  AUCTION_DECISION_RULES,
  AUCTION_TABS_META,
  parseManualStockCodes,
  type AuctionApiResponse,
  type AuctionDecisionRow,
  type AuctionFetchMode,
  type AuctionPoolSource,
  type AuctionSignal,
  type AuctionTabId,
} from "@/lib/auction-rules";
import { cn } from "@/lib/utils";

type SignalFilter = "ALL" | AuctionSignal;

function formatAmountDisplay(amountWan: number | null): string {
  if (amountWan === null || !Number.isFinite(amountWan) || amountWan <= 0) {
    return "DATA_UNAVAILABLE";
  }
  if (amountWan >= 10_000) {
    return `${(amountWan / 10_000).toFixed(2)} 亿`;
  }
  return `${amountWan.toFixed(0)} 万`;
}

function formatVolumeLots(lots: number | null): string | null {
  if (lots === null || !Number.isFinite(lots) || lots <= 0) return null;
  if (lots >= 10_000) {
    return `${(lots / 10_000).toFixed(2)} 万手`;
  }
  return `${lots.toLocaleString("en-US")} 手`;
}

function formatSignedPct(pct: number | null): string {
  if (pct === null || !Number.isFinite(pct)) return "DATA_UNAVAILABLE";
  const sign = pct > 0 ? "+" : "";
  return `${sign}${pct.toFixed(2)}%`;
}

function getPriceToneClass(pct: number | null): string {
  if (pct === null || !Number.isFinite(pct)) return "text-slate-400";
  if (pct > 0) return "text-[var(--stock-up)]";
  if (pct < 0) return "text-[var(--stock-down)]";
  return "text-slate-600";
}

function SignalBadge({ signal }: { signal: AuctionSignal }) {
  if (signal === "BUY_READY") {
    return (
      <span className="inline-flex items-center gap-1 rounded-md border border-emerald-300 bg-emerald-600 px-2.5 py-1 text-xs font-bold tracking-wide text-white shadow-2xs">
        <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
        BUY_READY
      </span>
    );
  }
  if (signal === "ABORT") {
    return (
      <span className="inline-flex items-center gap-1 rounded-md border border-rose-300 bg-rose-600 px-2.5 py-1 text-xs font-bold tracking-wide text-white shadow-2xs">
        <XCircle className="h-3.5 w-3.5 shrink-0" />
        ABORT
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1 rounded-md border border-amber-300 bg-amber-100 px-2.5 py-1 text-xs font-bold tracking-wide text-amber-900">
      <PauseCircle className="h-3.5 w-3.5 shrink-0" />
      WAIT_PULLBACK
    </span>
  );
}

function getTabBadgeClass(
  accent: "brand" | "emerald" | "violet",
  isActive: boolean
): string {
  if (!isActive) {
    return "bg-slate-200/80 text-slate-600";
  }
  if (accent === "emerald") return "bg-emerald-100 text-emerald-800";
  if (accent === "violet") return "bg-violet-100 text-violet-800";
  return "bg-blue-100 text-blue-800";
}

function getTabActiveClass(accent: "brand" | "emerald" | "violet"): string {
  if (accent === "emerald") {
    return "bg-white text-emerald-800 shadow-2xs ring-1 ring-emerald-200";
  }
  if (accent === "violet") {
    return "bg-white text-violet-800 shadow-2xs ring-1 ring-violet-200";
  }
  return "bg-white text-[var(--brand)] shadow-2xs ring-1 ring-blue-200";
}

function getTabDotClass(accent: "brand" | "emerald" | "violet"): string {
  if (accent === "emerald") return "bg-emerald-500";
  if (accent === "violet") return "bg-violet-500";
  return "bg-[var(--brand)]";
}

export function AuctionDecisionView() {
  const [activeTab, setActiveTab] = useState<AuctionTabId>("research");
  const [poolSource, setPoolSource] = useState<AuctionPoolSource>("snapshot");
  const [manualInput, setManualInput] = useState<string>("");
  const [activeMode, setActiveMode] = useState<AuctionFetchMode>("live");
  const [signalFilter, setSignalFilter] = useState<SignalFilter>("ALL");
  const [loading, setLoading] = useState<boolean>(true);
  const [data, setData] = useState<AuctionApiResponse | null>(null);
  const [clientError, setClientError] = useState<string | null>(null);

  const activeRequestRef = useRef<AbortController | null>(null);

  const manualPreview = useMemo(() => parseManualStockCodes(manualInput), [manualInput]);
  const activeTabInfo = useMemo(
    () => AUCTION_TABS_META.find((t) => t.id === activeTab) ?? AUCTION_TABS_META[0],
    [activeTab]
  );

  const executeFetch = useCallback(
    async (params: {
      tab: AuctionTabId;
      mode: AuctionFetchMode;
      source: AuctionPoolSource;
      symbolsText: string;
      refreshPools?: boolean;
    }) => {
      if (activeRequestRef.current) {
        activeRequestRef.current.abort();
      }
      const controller = new AbortController();
      activeRequestRef.current = controller;

      setLoading(true);
      setClientError(null);
      setActiveMode(params.mode);

      const clientTimeoutMs = AUCTION_DECISION_RULES.FETCH_TIMEOUT_MS + 1000;
      const timerId = window.setTimeout(() => controller.abort(), clientTimeoutMs);

      try {
        const qs = new URLSearchParams();
        qs.set("tab", params.tab);
        qs.set("mode", params.mode);
        if (params.refreshPools) {
          qs.set("refreshPools", "true");
        }
        if (params.source === "manual") {
          const parsed = parseManualStockCodes(params.symbolsText);
          if (parsed.codes.length === 0) {
            window.clearTimeout(timerId);
            setLoading(false);
            setClientError(
              "手动覆盖模式下请先输入至少 1 个有效 6 位 A 股代码（如 300454, 603005.SH）"
            );
            return;
          }
          qs.set("symbols", parsed.codes.join(","));
        }

        const res = await fetch(`/api/auction?${qs.toString()}`, {
          method: "GET",
          cache: "no-store",
          signal: controller.signal,
        });

        const json = (await res.json()) as AuctionApiResponse;
        setData(json);
        if (!json.ok && json.errorMessage) {
          setClientError(json.errorMessage);
        }
      } catch (err) {
        const isAbort =
          err instanceof Error &&
          (err.name === "AbortError" || /abort|timeout/i.test(err.message));
        setClientError(
          isAbort
            ? "DATA_TIMEOUT / 请人工盯盘（请求超过 5 秒超时阈值，已自动中断）"
            : `DATA_TIMEOUT / 请人工盯盘（${err instanceof Error ? err.message : "网络请求失败"}）`
        );
      } finally {
        window.clearTimeout(timerId);
        if (activeRequestRef.current === controller) {
          activeRequestRef.current = null;
          setLoading(false);
        }
      }
    },
    []
  );

  // 首次挂载自动读取「四大投研」最新快照与其余两分页只数徽标（绝不白屏）
  useEffect(() => {
    const timer = window.setTimeout(() => {
      void executeFetch({
        tab: "research",
        mode: "live",
        source: "snapshot",
        symbolsText: "",
      });
    }, 0);
    return () => {
      window.clearTimeout(timer);
      activeRequestRef.current?.abort();
    };
  }, [executeFetch]);

  const filteredRows: AuctionDecisionRow[] = useMemo(() => {
    const rows = data?.rows ?? [];
    if (signalFilter === "ALL") return rows;
    return rows.filter((r) => r.signal === signalFilter);
  }, [data, signalFilter]);

  const handleRunLive = () => {
    void executeFetch({
      tab: activeTab,
      mode: "live",
      source: poolSource,
      symbolsText: manualInput,
      refreshPools: true,
    });
  };

  const handleRunReplay = () => {
    void executeFetch({
      tab: activeTab,
      mode: "replay",
      source: poolSource,
      symbolsText: manualInput,
      refreshPools: true,
    });
  };

  const handleSwitchPoolSource = (next: AuctionPoolSource) => {
    setPoolSource(next);
    setClientError(null);
    if (next === "snapshot") {
      setSignalFilter("ALL");
      void executeFetch({
        tab: activeTab,
        mode: activeMode,
        source: "snapshot",
        symbolsText: "",
      });
    }
  };

  const handleSwitchTab = (nextTab: AuctionTabId) => {
    setActiveTab(nextTab);
    setPoolSource("snapshot");
    setSignalFilter("ALL");
    setClientError(null);
    void executeFetch({
      tab: nextTab,
      mode: activeMode,
      source: "snapshot",
      symbolsText: "",
    });
  };

  const isTimeoutBannerVisible = Boolean(
    clientError ||
      (data &&
        (data.timedOut ||
          data.errorCode === "DATA_TIMEOUT" ||
          data.errorCode === "UPSTREAM_RATE_LIMITED" ||
          data.errorCode === "UPSTREAM_ERROR"))
  );

  const summary = data?.summary ?? {
    total: 0,
    buyReadyCount: 0,
    abortCount: 0,
    waitPullbackCount: 0,
  };

  const tabCounts = data?.tabCounts ?? {
    research: 0,
    radar: 0,
    "new-high": 0,
  };

  const activeTabPoolMeta = data?.tabMeta?.[activeTab];

  const poolCardSubtitle =
    poolSource === "manual"
      ? "来自手动代码覆盖"
      : `来自${activeTabInfo.label}`;

  return (
    <div className="mx-auto max-w-7xl space-y-4 px-4 py-4 md:space-y-5 md:px-6 md:py-6">
      {/* 回放测试模式显眼黄色顶部横幅 */}
      {data?.isTestMode ? (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border-2 border-amber-400 bg-amber-50 px-4 py-3 text-amber-950 shadow-xs"
        >
          <div className="flex items-center gap-2.5">
            <span className="inline-flex items-center gap-1.5 rounded-md bg-amber-400 px-2.5 py-1 text-xs font-extrabold tracking-wide text-amber-950">
              <AlertTriangle className="h-4 w-4 shrink-0" />
              {data.testModeLabel ?? "TEST_MODE / 非交易时段演示数据"}
            </span>
            <p className="text-xs font-medium text-amber-900 md:text-sm">
              当前使用最近一个交易日真实开盘竞价快照进行规则演练（当前分页：{activeTabInfo.label}，非实时撮合），切回交易时段请点击「立即拉取 9:25 竞价」。
            </p>
          </div>
          <button
            type="button"
            onClick={handleRunLive}
            disabled={loading}
            className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-amber-400 bg-white px-3 py-1.5 text-xs font-semibold text-amber-900 transition hover:bg-amber-100 disabled:opacity-50"
          >
            <Zap className="h-3.5 w-3.5" />
            切回实时模式
          </button>
        </div>
      ) : null}

      {/* 超时 / 限流 Fail-Closed 红色强提示横幅（严禁白屏崩溃） */}
      {isTimeoutBannerVisible ? (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border-2 border-rose-300 bg-rose-50 px-4 py-3 text-rose-900 shadow-xs"
        >
          <div className="flex items-center gap-2.5">
            <ShieldAlert className="h-5 w-5 shrink-0 text-rose-600" />
            <div>
              <p className="text-sm font-bold text-rose-800">
                {clientError || data?.errorMessage || "DATA_TIMEOUT / 请人工盯盘"}
              </p>
              <p className="text-xs text-rose-700">
                9:25 瞬时决断严格遵循 Fail-Closed 原则：接口超 4.5 秒或异常时禁止盲目下单，请切换券商客户端人工核验盘口或重试。
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={activeMode === "replay" ? handleRunReplay : handleRunLive}
            disabled={loading}
            className="inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-rose-600 px-3 py-1.5 text-xs font-semibold text-white transition hover:bg-rose-700 disabled:opacity-50"
          >
            <Zap className="h-3.5 w-3.5" />
            立即重试
          </button>
        </div>
      ) : null}

      {/* 非交易时段（实时模式）温和提示，引导一键进入回放测试模式 */}
      {data && !data.isTestMode && !data.isTradingSession && !isTimeoutBannerVisible ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-blue-200 bg-blue-50/80 px-4 py-2.5 text-xs text-blue-900 md:text-sm">
          <div className="flex items-center gap-2">
            <Info className="h-4 w-4 shrink-0 text-blue-600" />
            <span>
              当前处于 <strong>{data.marketSessionLabel}</strong>，非 09:15–09:25 实时集合竞价窗口（当前价格为最近一交易日开盘/收盘行情）；如需显式演示演练可点击右侧「回放测试模式」。
            </span>
          </div>
          <button
            type="button"
            onClick={handleRunReplay}
            disabled={loading}
            className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-amber-300 bg-amber-50 px-2.5 py-1 text-xs font-semibold text-amber-900 transition hover:bg-amber-100 disabled:opacity-50"
          >
            <History className="h-3.5 w-3.5" />
            进入回放测试模式
          </button>
        </div>
      ) : null}

      {/* 一、顶部控制栏（Action Bar） */}
      <section className="rounded-2xl border border-[var(--border-subtle)] bg-white p-4 shadow-2xs md:p-5">
        <div className="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
          {/* 标题与观察池来源切换 */}
          <div className="space-y-3">
            <div className="flex flex-wrap items-center gap-2.5">
              <span className="inline-flex h-9 w-9 items-center justify-center rounded-xl bg-amber-50 text-amber-700 ring-1 ring-amber-200">
                <Timer className="h-5 w-5" />
              </span>
              <div>
                <h1 className="text-lg font-bold tracking-tight text-slate-900 md:text-xl">
                  9:25 竞价决断引擎
                </h1>
                <p className="text-xs text-slate-500">
                  瞬时盘口硬规则拦截（高开 &gt; +{AUCTION_DECISION_RULES.ABORT_HIGH_OPEN_PCT.toFixed(1)}% / 低开 &lt;{" "}
                  {AUCTION_DECISION_RULES.ABORT_LOW_OPEN_PCT.toFixed(1)}% / 一字顶死），单分页限额 {AUCTION_DECISION_RULES.MAX_WATCHLIST_SIZE} 只 · 4.5s 超时熔断
                </p>
              </div>
            </div>

            {/* 观察池来源切换 */}
            <div className="flex flex-wrap items-center gap-2">
              <span className="inline-flex items-center gap-1 text-xs font-semibold text-slate-500">
                <Database className="h-3.5 w-3.5" />
                观察池来源：
              </span>
              <div className="inline-flex rounded-lg border border-slate-200 bg-slate-50 p-0.5">
                <button
                  type="button"
                  onClick={() => handleSwitchPoolSource("snapshot")}
                  className={cn(
                    "rounded-md px-3 py-1.5 text-xs font-semibold transition",
                    poolSource === "snapshot"
                      ? "bg-white text-[var(--brand)] shadow-2xs"
                      : "text-slate-600 hover:text-slate-900"
                  )}
                >
                  模块最新快照（三分页 ≤10只）
                </button>
                <button
                  type="button"
                  onClick={() => handleSwitchPoolSource("manual")}
                  className={cn(
                    "rounded-md px-3 py-1.5 text-xs font-semibold transition",
                    poolSource === "manual"
                      ? "bg-white text-[var(--brand)] shadow-2xs"
                      : "text-slate-600 hover:text-slate-900"
                  )}
                >
                  手动代码覆盖
                </button>
              </div>
              {poolSource === "snapshot" && data?.snapshotDate ? (
                <span className="rounded-md bg-slate-100 px-2 py-1 text-xs font-medium text-slate-600">
                  {activeTabInfo.shortLabel}快照：{data.snapshotDate}{" "}
                  {data.snapshotSlot ?? ""}
                  {data.truncatedByLimit
                    ? `（共 ${data.snapshotTotalEligible} 只，已优先截取前 10 只）`
                    : ""}
                </span>
              ) : null}
            </div>
          </div>

          {/* 核心操作按钮 */}
          <div className="flex flex-wrap items-center gap-2.5">
            <button
              type="button"
              onClick={handleRunLive}
              disabled={loading}
              className="inline-flex items-center justify-center gap-2 rounded-xl bg-[var(--brand)] px-4 py-2.5 text-sm font-bold text-white shadow-xs transition hover:bg-[var(--brand-hover)] active:scale-98 disabled:opacity-60"
            >
              {loading && activeMode === "live" ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Zap className="h-4 w-4" />
              )}
              立即拉取 9:25 竞价
            </button>

            <button
              type="button"
              onClick={handleRunReplay}
              disabled={loading}
              className={cn(
                "inline-flex items-center justify-center gap-2 rounded-xl border px-4 py-2.5 text-sm font-bold transition active:scale-98 disabled:opacity-60",
                data?.isTestMode
                  ? "border-amber-400 bg-amber-100 text-amber-950"
                  : "border-amber-300 bg-amber-50 text-amber-900 hover:bg-amber-100"
              )}
            >
              {loading && activeMode === "replay" ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <History className="h-4 w-4" />
              )}
              回放测试模式
            </button>
          </div>
        </div>

        {/* 手动输入代码覆盖面板 */}
        {poolSource === "manual" ? (
          <div className="mt-4 rounded-xl border border-slate-200 bg-slate-50/80 p-3">
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
              <input
                type="text"
                value={manualInput}
                onChange={(e) => setManualInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    if (activeMode === "replay") handleRunReplay();
                    else handleRunLive();
                  }
                }}
                placeholder="输入最多 10 只股票代码，空格或逗号分隔（示例：300454, 603005.SH, 000783, 688981）"
                className="w-full flex-1 rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:border-[var(--brand)] focus:outline-none focus:ring-2 focus:ring-blue-100"
              />
              <div className="flex shrink-0 items-center gap-2">
                <button
                  type="button"
                  onClick={() =>
                    setManualInput("300454.SZ, 603005.SH, 300308.SZ, 300502.SZ, 600909.SH")
                  }
                  className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-semibold text-slate-700 transition hover:bg-slate-100"
                >
                  填入示例 5 股
                </button>
                <button
                  type="button"
                  onClick={() => setManualInput("")}
                  className="rounded-lg border border-slate-200 bg-white px-2.5 py-2 text-xs font-medium text-slate-500 transition hover:bg-slate-100"
                >
                  清空
                </button>
              </div>
            </div>
            <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-slate-500">
              <span>
                已识别有效代码：<strong className="text-slate-800">{manualPreview.codes.length}</strong> /{" "}
                {AUCTION_DECISION_RULES.MAX_WATCHLIST_SIZE} 只
              </span>
              {manualPreview.truncated ? (
                <span className="text-amber-700">（超出 10 只上限，已自动截断）</span>
              ) : null}
              {manualPreview.invalidTokens.length > 0 ? (
                <span className="text-rose-600">
                  已忽略无效代码：{manualPreview.invalidTokens.join(", ")}
                </span>
              ) : null}
            </div>
          </div>
        ) : null}

        {/* 状态提示栏：拉取时间、接口耗时、数据源与超时门禁 */}
        <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 pt-3 text-xs text-slate-500">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
            <span className="inline-flex items-center gap-1">
              <Clock className="h-3.5 w-3.5 text-slate-400" />
              拉取时间：
              <strong className="tabular-nums text-slate-700">
                {data?.fetchedAtBeijing ?? "--"}
              </strong>
            </span>
            <span>
              接口耗时：
              <strong
                className={cn(
                  "tabular-nums",
                  (data?.latencyMs ?? 0) > 3000 ? "text-amber-700" : "text-emerald-700"
                )}
              >
                {data ? `${data.latencyMs} ms` : "--"}
              </strong>
              <span className="ml-1 text-slate-400">
                (上限 {(AUCTION_DECISION_RULES.FETCH_TIMEOUT_MS / 1000).toFixed(1)}s)
              </span>
            </span>
            <span>
              数据源：<strong className="text-slate-700">{data?.dataSourceLabel ?? "--"}</strong>
            </span>
          </div>
          <span className="inline-flex items-center gap-1 rounded-full bg-slate-100 px-2.5 py-0.5 font-medium text-slate-600">
            市场状态：{data?.marketSessionLabel ?? "检测中…"}
          </span>
        </div>
      </section>

      {/* 二、顶部统计卡片（4 张横向 Summary Cards，随当前小分页实时联动更新） */}
      <section className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <button
          type="button"
          onClick={() => setSignalFilter("ALL")}
          className={cn(
            "rounded-2xl border bg-white p-4 text-left shadow-2xs transition hover:border-slate-300",
            signalFilter === "ALL"
              ? "border-[var(--brand)] ring-2 ring-blue-100"
              : "border-[var(--border-subtle)]"
          )}
        >
          <p className="text-xs font-semibold text-slate-500">观察池总数</p>
          <div className="mt-1.5 flex items-baseline gap-1.5">
            <span className="tabular-nums text-2xl font-extrabold text-slate-900 md:text-3xl">
              {summary.total}
            </span>
            <span className="text-xs font-medium text-slate-500">只</span>
          </div>
          <p className="mt-1 truncate text-[11px] text-slate-400">{poolCardSubtitle}</p>
        </button>

        <button
          type="button"
          onClick={() =>
            setSignalFilter((prev) => (prev === "BUY_READY" ? "ALL" : "BUY_READY"))
          }
          className={cn(
            "rounded-2xl border p-4 text-left shadow-2xs transition",
            signalFilter === "BUY_READY"
              ? "border-emerald-500 bg-emerald-50 ring-2 ring-emerald-200"
              : "border-emerald-200 bg-emerald-50/70 hover:bg-emerald-50"
          )}
        >
          <div className="flex items-center justify-between">
            <p className="text-xs font-bold text-emerald-800">可买信号 BUY_READY</p>
            <CheckCircle2 className="h-4 w-4 text-emerald-600" />
          </div>
          <div className="mt-1.5 flex items-baseline gap-1.5">
            <span className="tabular-nums text-2xl font-extrabold text-emerald-700 md:text-3xl">
              {summary.buyReadyCount}
            </span>
            <span className="text-xs font-semibold text-emerald-700/80">只</span>
          </div>
          <p className="mt-1 text-[11px] text-emerald-700/80">弱转强 / 超预期高开未顶死</p>
        </button>

        <button
          type="button"
          onClick={() => setSignalFilter((prev) => (prev === "ABORT" ? "ALL" : "ABORT"))}
          className={cn(
            "rounded-2xl border p-4 text-left shadow-2xs transition",
            signalFilter === "ABORT"
              ? "border-rose-500 bg-rose-50 ring-2 ring-rose-200"
              : "border-rose-200 bg-rose-50/70 hover:bg-rose-50"
          )}
        >
          <div className="flex items-center justify-between">
            <p className="text-xs font-bold text-rose-800">放弃信号 ABORT</p>
            <XCircle className="h-4 w-4 text-rose-600" />
          </div>
          <div className="mt-1.5 flex items-baseline gap-1.5">
            <span className="tabular-nums text-2xl font-extrabold text-rose-700 md:text-3xl">
              {summary.abortCount}
            </span>
            <span className="text-xs font-semibold text-rose-700/80">只</span>
          </div>
          <p className="mt-1 text-[11px] text-rose-700/80">
            高开 &gt;6% / 低开 &lt;-3% / 一字板
          </p>
        </button>

        <button
          type="button"
          onClick={() =>
            setSignalFilter((prev) => (prev === "WAIT_PULLBACK" ? "ALL" : "WAIT_PULLBACK"))
          }
          className={cn(
            "rounded-2xl border p-4 text-left shadow-2xs transition",
            signalFilter === "WAIT_PULLBACK"
              ? "border-amber-500 bg-amber-50 ring-2 ring-amber-200"
              : "border-amber-200 bg-amber-50/60 hover:bg-amber-50"
          )}
        >
          <div className="flex items-center justify-between">
            <p className="text-xs font-bold text-amber-900">观望/等回踩 WAIT_PULLBACK</p>
            <PauseCircle className="h-4 w-4 text-amber-600" />
          </div>
          <div className="mt-1.5 flex items-baseline gap-1.5">
            <span className="tabular-nums text-2xl font-extrabold text-amber-800 md:text-3xl">
              {summary.waitPullbackCount}
            </span>
            <span className="text-xs font-semibold text-amber-800/80">只</span>
          </div>
          <p className="mt-1 text-[11px] text-amber-800/80">中性区间，不直接追高</p>
        </button>
      </section>

      {/* 三、核心表格：《9:25 竞价决断指令表》+ 三分页 Segmented Tabs */}
      <section className="overflow-hidden rounded-2xl border border-[var(--border-subtle)] bg-white shadow-2xs">
        <div className="space-y-3 border-b border-[var(--border-subtle)] px-4 py-3.5 md:px-5">
          <div className="flex flex-wrap items-center justify-between gap-2.5">
            {/* 左侧标题 + 三大来源轻量分段标签页 */}
            <div className="flex flex-wrap items-center gap-3">
              <h2 className="text-base font-bold text-slate-900">《9:25 竞价决断指令表》</h2>

              <div
                role="tablist"
                aria-label="竞价观察池来源分页"
                className="inline-flex flex-wrap items-center gap-1 rounded-xl border border-slate-200/90 bg-slate-100/80 p-1"
              >
                {AUCTION_TABS_META.map((tabMeta) => {
                  const isActive = poolSource === "snapshot" && activeTab === tabMeta.id;
                  const count = tabCounts[tabMeta.id] ?? 0;
                  return (
                    <button
                      key={tabMeta.id}
                      type="button"
                      role="tab"
                      aria-selected={isActive}
                      onClick={() => handleSwitchTab(tabMeta.id)}
                      disabled={loading && isActive}
                      className={cn(
                        "inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-semibold transition",
                        isActive
                          ? getTabActiveClass(tabMeta.accent)
                          : "text-slate-600 hover:bg-white/60 hover:text-slate-900"
                      )}
                    >
                      <span
                        aria-hidden="true"
                        className={cn("h-1.5 w-1.5 rounded-full", getTabDotClass(tabMeta.accent))}
                      />
                      <span>{tabMeta.label}</span>
                      <span
                        className={cn(
                          "tabular-nums rounded-full px-1.5 py-0.5 text-[11px] font-bold leading-none",
                          getTabBadgeClass(tabMeta.accent, isActive)
                        )}
                      >
                        {count}
                      </span>
                      {loading && isActive ? (
                        <Loader2 className="h-3 w-3 animate-spin text-current" />
                      ) : null}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* 右侧：保留优先级排序提示标签 + 当前筛选恢复按钮 */}
            <div className="flex flex-wrap items-center gap-2">
              {signalFilter !== "ALL" ? (
                <button
                  type="button"
                  onClick={() => setSignalFilter("ALL")}
                  className="text-xs font-semibold text-[var(--brand)] hover:underline"
                >
                  仅看 {signalFilter}（恢复全部 {summary.total} 只）
                </button>
              ) : null}
              <span className="rounded-md bg-slate-100 px-2.5 py-1 text-[11px] font-semibold text-slate-600">
                优先级排序：BUY_READY → WAIT_PULLBACK → ABORT
              </span>
            </div>
          </div>

          {/* 当前分页筛选口径小字说明（零黑盒） */}
          {poolSource === "snapshot" && activeTabPoolMeta?.filterCriteriaNote ? (
            <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500">
              <span>当前分页入选口径：{activeTabPoolMeta.filterCriteriaNote}</span>
              <Link
                href={activeTabInfo.sourceRoute}
                className="inline-flex items-center gap-0.5 font-semibold text-[var(--brand)] hover:underline"
              >
                前往{activeTabInfo.sourceModuleName}查看全量详情
                <ArrowUpRight className="h-3 w-3" />
              </Link>
            </div>
          ) : null}
        </div>

        {loading && !data ? (
          <div className="flex flex-col items-center justify-center gap-2 py-16 text-sm text-slate-500">
            <Loader2 className="h-6 w-6 animate-spin text-[var(--brand)]" />
            <span>正在拉取观察池与 9:25 竞价盘口…</span>
          </div>
        ) : filteredRows.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-3 px-4 py-14 text-center">
            <p className="text-sm font-semibold text-slate-700">
              {summary.total === 0
                ? poolSource === "manual"
                  ? data?.errorMessage || "未解析到有效的 6 位 A 股代码，请检查输入格式。"
                  : "暂无最新优质标的 / 请先执行对应模块扫描"
                : `当前筛选条件下（${signalFilter}）暂无匹配标的，请点击上方卡片恢复查看全部。`}
            </p>
            {summary.total === 0 && poolSource === "snapshot" ? (
              <Link
                href={activeTabInfo.sourceRoute}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-xs font-semibold text-slate-700 transition hover:bg-slate-50"
              >
                前往「{activeTabInfo.sourceModuleName}」执行扫描
                <ArrowUpRight className="h-3.5 w-3.5" />
              </Link>
            ) : null}
          </div>
        ) : (
          <div className={cn("overflow-x-auto transition-opacity", loading ? "opacity-60" : "opacity-100")}>
            <table className="min-w-[960px] w-full border-collapse text-left text-sm">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50/90 text-xs font-semibold text-slate-500">
                  <th className="px-4 py-3">标的 / 所属策略</th>
                  <th className="px-3 py-3 text-right">竞价涨幅</th>
                  <th className="px-3 py-3 text-right">竞价成交额 / 量能</th>
                  <th className="px-3 py-3">板块竞价强度</th>
                  <th className="px-3 py-3 text-center">决断信号</th>
                  <th className="px-3 py-3 text-right">最高买入上限价</th>
                  <th className="px-4 py-3">判定理由</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {filteredRows.map((row) => {
                  const amountText = formatAmountDisplay(row.auctionAmountWan);
                  const volText = formatVolumeLots(row.auctionVolumeLots);
                  const rowBg =
                    row.signal === "BUY_READY"
                      ? "bg-emerald-50/35 hover:bg-emerald-50/70"
                      : row.signal === "ABORT"
                      ? "bg-rose-50/20 hover:bg-rose-50/45"
                      : "hover:bg-slate-50";

                  const tagStyle =
                    poolSource === "snapshot" && activeTab === "radar"
                      ? "border-emerald-200/80 bg-emerald-50 text-emerald-800"
                      : poolSource === "snapshot" && activeTab === "new-high"
                      ? "border-violet-200/80 bg-violet-50 text-violet-800"
                      : "border-blue-200/80 bg-blue-50 text-blue-800";

                  return (
                    <tr key={row.code} className={cn("transition-colors", rowBg)}>
                      {/* 1. 标的 + 策略/来源标签 */}
                      <td className="px-4 py-3.5 align-middle">
                        <div className="flex flex-col gap-1">
                          <div className="flex items-center gap-2">
                            <span className="font-bold text-slate-900">{row.name}</span>
                            <span className="tabular-nums text-xs font-medium text-slate-500">
                              {row.code}
                            </span>
                          </div>
                          <div className="flex flex-wrap items-center gap-1">
                            {row.strategyLabels.map((lbl) => (
                              <span
                                key={`${row.code}-${lbl}`}
                                className={cn(
                                  "inline-flex rounded border px-1.5 py-0.5 text-[11px] font-medium",
                                  tagStyle
                                )}
                              >
                                {lbl}
                              </span>
                            ))}
                          </div>
                        </div>
                      </td>

                      {/* 2. 竞价涨幅（红涨绿跌） */}
                      <td className="px-3 py-3.5 text-right align-middle">
                        <div
                          className={cn(
                            "tabular-nums text-base font-extrabold",
                            getPriceToneClass(row.auctionChangePct)
                          )}
                        >
                          {formatSignedPct(row.auctionChangePct)}
                        </div>
                        <div className="mt-0.5 tabular-nums text-[11px] text-slate-500">
                          {row.auctionPrice !== null ? `¥${row.auctionPrice.toFixed(2)}` : "--"}
                          {row.prevClose !== null ? ` / 昨 ¥${row.prevClose.toFixed(2)}` : ""}
                        </div>
                      </td>

                      {/* 3. 竞价成交额 / 量能 */}
                      <td className="px-3 py-3.5 text-right align-middle">
                        {amountText === "DATA_UNAVAILABLE" ? (
                          <span className="inline-flex rounded bg-slate-100 px-2 py-0.5 text-[11px] font-semibold text-slate-500">
                            DATA_UNAVAILABLE
                          </span>
                        ) : (
                          <div>
                            <div className="tabular-nums font-semibold text-slate-800">
                              {amountText}
                            </div>
                            <div className="mt-0.5 tabular-nums text-[11px] text-slate-500">
                              {volText ? `${volText}` : ""}
                              {row.amountScopeLabel ? ` · ${row.amountScopeLabel}` : ""}
                            </div>
                          </div>
                        )}
                      </td>

                      {/* 4. 板块竞价强度 */}
                      <td className="px-3 py-3.5 align-middle">
                        {row.sectorStrength ? (
                          <div className="flex flex-col gap-0.5">
                            <div className="flex items-center gap-1.5">
                              <span className="text-xs font-semibold text-slate-800">
                                {row.sectorStrength.industryName}
                              </span>
                              <span
                                className={cn(
                                  "tabular-nums text-xs font-bold",
                                  getPriceToneClass(row.sectorStrength.avgChangePct)
                                )}
                              >
                                {formatSignedPct(row.sectorStrength.avgChangePct)}
                              </span>
                            </div>
                            <span className="text-[11px] text-slate-500">
                              {row.sectorStrength.strengthLabel}（{row.sectorStrength.upCount}/
                              {row.sectorStrength.sampleCount} 红）
                            </span>
                          </div>
                        ) : (
                          <span className="text-xs text-slate-400">暂不可用</span>
                        )}
                      </td>

                      {/* 5. 决断信号 */}
                      <td className="px-3 py-3.5 text-center align-middle">
                        <SignalBadge signal={row.signal} />
                      </td>

                      {/* 6. 最高买入上限价（仅 BUY_READY 显示） */}
                      <td className="px-3 py-3.5 text-right align-middle">
                        {row.signal === "BUY_READY" && row.maxBuyPrice !== null ? (
                          <div>
                            <div className="tabular-nums text-base font-extrabold text-emerald-700">
                              ¥{row.maxBuyPrice.toFixed(2)}
                            </div>
                            <div className="text-[11px] text-emerald-700/75">
                              开盘 × {AUCTION_DECISION_RULES.MAX_BUY_PRICE_MULTIPLIER}
                            </div>
                          </div>
                        ) : (
                          <span className="tabular-nums text-sm font-medium text-slate-400">
                            --
                          </span>
                        )}
                      </td>

                      {/* 7. 判定理由 */}
                      <td className="max-w-xs px-4 py-3.5 align-middle text-xs leading-relaxed text-slate-700">
                        {row.reason}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* 四、硬规则透明底栏 */}
      <section className="rounded-xl border border-slate-200/90 bg-slate-50 px-4 py-3 text-xs text-slate-600">
        <div className="flex flex-wrap items-center gap-x-5 gap-y-1.5">
          <span className="inline-flex items-center gap-1 font-bold text-slate-800">
            <SlidersHorizontal className="h-3.5 w-3.5 text-slate-500" />
            9:25 硬规则阈值（三分页共用 lib/auction-rules.ts）：
          </span>
          <span>
            <strong className="text-emerald-700">BUY_READY</strong>：高开 +
            {AUCTION_DECISION_RULES.BUY_READY_MIN_OPEN_PCT.toFixed(1)}% ~ +
            {AUCTION_DECISION_RULES.ABORT_HIGH_OPEN_PCT.toFixed(1)}%（或前日回调今竞价 ≥ +
            {AUCTION_DECISION_RULES.WEAK_TO_STRONG_MIN_OPEN_PCT.toFixed(1)}% 弱转强）且未顶死涨停
          </span>
          <span>
            <strong className="text-rose-700">ABORT</strong>：高开 &gt; +
            {AUCTION_DECISION_RULES.ABORT_HIGH_OPEN_PCT.toFixed(1)}% ｜ 低开 &lt;{" "}
            {AUCTION_DECISION_RULES.ABORT_LOW_OPEN_PCT.toFixed(1)}% ｜ 一字涨跌停 / 停牌
          </span>
          <span>
            <strong className="text-amber-800">WAIT_PULLBACK</strong>：介于{" "}
            {AUCTION_DECISION_RULES.ABORT_LOW_OPEN_PCT.toFixed(1)}% ~ +
            {AUCTION_DECISION_RULES.BUY_READY_MIN_OPEN_PCT.toFixed(1)}%（不直接追高）
          </span>
          <span>
            <strong>最高买入上限</strong>：开盘价 × {AUCTION_DECISION_RULES.MAX_BUY_PRICE_MULTIPLIER}
            （封顶涨停价）
          </span>
        </div>
      </section>
    </div>
  );
}
