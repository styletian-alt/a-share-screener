"use client";

import React, { useEffect, useState } from "react";
import { Bookmark, Check, Columns2, Loader2, X } from "lucide-react";
import {
  BOARD_FULL_LABELS,
  formatAmount,
  formatMarketCap,
  formatPb,
  formatPct,
  formatPrice,
  formatRatio,
  getBoardBadgeClass,
  getPriceBadgeClass,
  getPriceColorClass,
} from "@/lib/data/screener";
import { cn } from "@/lib/utils";
import { useAppState } from "./AppStateProvider";
import { RangeBar52w } from "./RangeBar52w";
import { Sparkline } from "./Sparkline";

interface LazyFinancialsState {
  code: string;
  loading: boolean;
  reportPeriod: string | null;
  weightedAvgRoe: number | null;
  deductWeightedAvgRoe: number | null;
  grossMargin: number | null;
  netMargin: number | null;
  notice: string | null;
}

export function StockDetailSheet() {
  const {
    selectedStock,
    closeStockDetail,
    watchlistIds,
    compareIds,
    maxCompare,
    toggleWatchlist,
    toggleCompare,
    meta,
  } = useAppState();

  const [lazyFin, setLazyFin] = useState<LazyFinancialsState | null>(null);

  useEffect(() => {
    if (!selectedStock) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") closeStockDetail();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [selectedStock, closeStockDetail]);

  // 实时模式下按需懒加载单股 ROE / 扣非 ROE / 毛利率 / 净利率（带服务端 12h 缓存）
  useEffect(() => {
    if (!selectedStock || meta.source !== "ths" || selectedStock.isDemoPlaceholder) {
      return;
    }
    const targetCode = selectedStock.code;
    let cancelled = false;
    const controller = new AbortController();

    async function loadFinancials() {
      setLazyFin({
        code: targetCode,
        loading: true,
        reportPeriod: null,
        weightedAvgRoe: null,
        deductWeightedAvgRoe: null,
        grossMargin: null,
        netMargin: null,
        notice: null,
      });
      try {
        const res = await fetch(`/api/stocks/${encodeURIComponent(targetCode)}/financials`, {
          signal: controller.signal,
        });
        const data = (await res.json()) as {
          ok?: boolean;
          reportPeriod?: string | null;
          weightedAvgRoe?: number | null;
          deductWeightedAvgRoe?: number | null;
          grossMargin?: number | null;
          netMargin?: number | null;
          notice?: string;
        };
        if (cancelled) return;
        setLazyFin({
          code: targetCode,
          loading: false,
          reportPeriod: data.reportPeriod ?? null,
          weightedAvgRoe: data.weightedAvgRoe ?? null,
          deductWeightedAvgRoe: data.deductWeightedAvgRoe ?? null,
          grossMargin: data.grossMargin ?? null,
          netMargin: data.netMargin ?? null,
          notice: data.notice ?? null,
        });
      } catch {
        if (cancelled) return;
        setLazyFin((prev) =>
          prev && prev.code === targetCode ? { ...prev, loading: false } : prev
        );
      }
    }

    void loadFinancials();
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [selectedStock, meta.source]);

  if (!selectedStock) return null;

  const activeLazyFin = lazyFin && lazyFin.code === selectedStock.code ? lazyFin : null;
  const resolvedRoe = selectedStock.roe ?? activeLazyFin?.weightedAvgRoe ?? null;

  const isWatched = watchlistIds.includes(selectedStock.code);
  const isCompared = compareIds.includes(selectedStock.code);

  const metrics: Array<{ label: string; value: string; tone?: string }> = [
    { label: "振幅", value: formatPct(selectedStock.amplitude, false) },
    { label: "成交额", value: formatAmount(selectedStock.turnoverAmount) },
    { label: "总市值", value: formatMarketCap(selectedStock.marketCap) },
    { label: "52周最高", value: formatPrice(selectedStock.high52w) },
    { label: "52周最低", value: formatPrice(selectedStock.low52w) },
    { label: "换手率", value: formatPct(selectedStock.turnoverRate, false) },
    { label: "PE (TTM)", value: formatRatio(selectedStock.peTtm) },
    { label: "PB 市净率", value: formatPb(selectedStock.pb) },
    {
      label: "股息率",
      value: formatPct(selectedStock.dividendYield, false),
    },
    {
      label: activeLazyFin?.reportPeriod ? `ROE (${activeLazyFin.reportPeriod})` : "ROE",
      value: activeLazyFin?.loading
        ? "加载中..."
        : resolvedRoe === null
        ? "--"
        : `${resolvedRoe.toFixed(1)}%`,
      tone:
        resolvedRoe !== null && resolvedRoe >= 15
          ? "text-red-600 font-semibold"
          : undefined,
    },
    ...(activeLazyFin?.deductWeightedAvgRoe !== null &&
    activeLazyFin?.deductWeightedAvgRoe !== undefined
      ? [{ label: "扣非 ROE", value: `${activeLazyFin.deductWeightedAvgRoe.toFixed(1)}%` }]
      : []),
    ...(activeLazyFin?.grossMargin !== null && activeLazyFin?.grossMargin !== undefined
      ? [{ label: "销售毛利率", value: `${activeLazyFin.grossMargin.toFixed(1)}%` }]
      : []),
    ...(activeLazyFin?.netMargin !== null && activeLazyFin?.netMargin !== undefined
      ? [{ label: "销售净利率", value: `${activeLazyFin.netMargin.toFixed(1)}%` }]
      : []),
    ...(selectedStock.psTtm !== undefined && selectedStock.psTtm !== null
      ? [{ label: "PS (TTM)", value: formatRatio(selectedStock.psTtm) }]
      : []),
    ...(selectedStock.pcfTtm !== undefined && selectedStock.pcfTtm !== null
      ? [{ label: "PCF (TTM)", value: formatRatio(selectedStock.pcfTtm) }]
      : []),
    { label: "所属板块", value: BOARD_FULL_LABELS[selectedStock.board] },
    { label: "所属行业", value: selectedStock.industry },
  ];

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-slate-900/45 backdrop-blur-[2px] md:items-center md:p-4"
      onClick={closeStockDetail}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={`${selectedStock.name} 详情`}
        onClick={(e) => e.stopPropagation()}
        className="animate-sheet-up flex max-h-[88dvh] w-full flex-col overflow-hidden rounded-t-2xl bg-white shadow-2xl md:max-w-lg md:rounded-2xl"
      >
        {/* 拖拽指示条（手机端） */}
        <div className="flex justify-center pt-2.5 md:hidden">
          <span className="h-1 w-10 rounded-full bg-slate-300" />
        </div>

        {/* 头部 */}
        <div className="flex items-start justify-between gap-3 border-b border-[var(--border-subtle)] px-4 pb-3 pt-2.5 md:pt-4">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-1.5">
              <h2 className="text-lg font-bold text-slate-900">{selectedStock.name}</h2>
              <span
                className={cn(
                  "rounded border px-1.5 py-0.5 text-[10px] font-medium leading-none",
                  getBoardBadgeClass(selectedStock.board)
                )}
              >
                {BOARD_FULL_LABELS[selectedStock.board]}
              </span>
              {selectedStock.isSt ? (
                <span className="rounded border border-rose-300 bg-rose-50 px-1.5 py-0.5 text-[10px] font-semibold leading-none text-rose-700">
                  ST警示
                </span>
              ) : null}
              {selectedStock.isSuspended ? (
                <span className="rounded border border-slate-300 bg-slate-100 px-1.5 py-0.5 text-[10px] font-medium leading-none text-slate-600">
                  停牌
                </span>
              ) : null}
            </div>
            <p className="mt-0.5 text-xs text-slate-500 tabular-nums">
              {selectedStock.code} · {selectedStock.industry}
            </p>
          </div>
          <button
            type="button"
            onClick={closeStockDetail}
            aria-label="关闭详情"
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-slate-100 text-slate-600 hover:bg-slate-200 active:scale-95"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* 可滚动主体 */}
        <div className="overflow-y-auto px-4 py-4 space-y-4">
          {/* 报价与走势 */}
          <div className="flex items-center justify-between gap-3 rounded-xl border border-[var(--border-subtle)] bg-slate-50/70 p-3.5">
            <div>
              <div
                className={cn(
                  "text-3xl font-bold tracking-tight tabular-nums leading-none",
                  getPriceColorClass(selectedStock.changePct)
                )}
              >
                {formatPrice(selectedStock.latestPrice)}
              </div>
              <div className="mt-2 flex items-center gap-2 tabular-nums">
                <span
                  className={cn(
                    "text-xs font-medium",
                    getPriceColorClass(selectedStock.changePct)
                  )}
                >
                  {selectedStock.changeAmount !== null
                    ? `${selectedStock.changeAmount > 0 ? "+" : ""}${selectedStock.changeAmount.toFixed(2)}`
                    : "--"}
                </span>
                <span
                  className={cn(
                    "rounded-md px-2 py-0.5 text-xs font-semibold",
                    getPriceBadgeClass(selectedStock.changePct)
                  )}
                >
                  {formatPct(selectedStock.changePct)}
                </span>
              </div>
            </div>

            <div className="flex flex-col items-end gap-1">
              <Sparkline
                values={selectedStock.sparkline5d}
                changePct={selectedStock.changePct}
                width={126}
                height={48}
                showEndDot
              />
              <span className="text-xs text-slate-500">
                {selectedStock.sparkline5d.length >= 2
                  ? meta.source === "ths" || meta.source === "public_live"
                    ? "近 5 日前复权走势"
                    : "近 5 日模拟走势"
                  : "暂无近 5 日走势"}
              </span>
            </div>
          </div>

          {/* 52周区间滑尺 */}
          <div className="rounded-xl border border-[var(--border-subtle)] bg-white p-3.5">
            <RangeBar52w stock={selectedStock} />
          </div>

          {/* 核心指标网格 */}
          <div className="grid grid-cols-3 gap-2">
            {metrics.map((m) => (
              <div
                key={m.label}
                className="rounded-lg border border-[var(--border-subtle)] bg-slate-50/50 px-2.5 py-2"
              >
                <div className="text-[11px] text-slate-500">{m.label}</div>
                <div
                  className={cn(
                    "mt-0.5 text-[13px] font-semibold text-slate-900 tabular-nums truncate",
                    m.tone
                  )}
                >
                  {m.value}
                </div>
              </div>
            ))}
          </div>

          <p className="text-xs leading-relaxed text-slate-500">
            {activeLazyFin?.loading ? (
              <span className="mr-1 inline-flex items-center gap-1 text-blue-600">
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                正在按需拉取同花顺官方财务指标...
              </span>
            ) : null}
            数据来源：
            {meta.source === "ths"
              ? "同花顺官方免费 API + 公开行情补齐"
              : meta.source === "public_live"
              ? "公开实时 A 股行情"
              : "内置演示快照（非实时）"}{" "}
            · 更新时间：{meta.asOfLabel}
            {activeLazyFin?.notice ? ` · ${activeLazyFin.notice}` : ""}
          </p>
        </div>

        {/* 底部操作栏 */}
        <div className="grid grid-cols-2 gap-2.5 border-t border-[var(--border-subtle)] bg-white px-4 py-3 pb-safe">
          <button
            type="button"
            onClick={() => toggleWatchlist(selectedStock.code)}
            className={cn(
              "inline-flex h-10 items-center justify-center gap-1.5 rounded-xl border text-sm font-semibold transition active:scale-[0.98]",
              isWatched
                ? "border-amber-300 bg-amber-50 text-amber-800"
                : "border-[var(--border-strong)] bg-white text-slate-800 hover:bg-slate-50"
            )}
          >
            <Bookmark className={cn("h-4 w-4", isWatched ? "fill-amber-500 text-amber-500" : "")} />
            {isWatched ? "已加自选" : "加入自选"}
          </button>

          <button
            type="button"
            onClick={() => toggleCompare(selectedStock.code)}
            className={cn(
              "inline-flex h-10 items-center justify-center gap-1.5 rounded-xl text-sm font-semibold transition active:scale-[0.98]",
              isCompared
                ? "bg-blue-50 text-[var(--brand)] border border-blue-200"
                : "bg-[var(--brand)] text-white hover:bg-[var(--brand-hover)]"
            )}
          >
            {isCompared ? <Check className="h-4 w-4" /> : <Columns2 className="h-4 w-4" />}
            {isCompared ? `已在对比 (${compareIds.length}/${maxCompare})` : "加入对比"}
          </button>
        </div>
      </div>
    </div>
  );
}
