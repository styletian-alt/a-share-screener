"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import {
  AlertTriangle,
  ArrowRight,
  LayoutGrid,
  RotateCcw,
  Search,
  SlidersHorizontal,
  Table2,
  X,
} from "lucide-react";
import {
  DEFAULT_FILTERS,
  DEFAULT_SORT,
  PRESET_STRATEGIES,
  SORT_FIELD_LABELS,
  applyFilters,
  applySort,
  buildPresetFilters,
  countActiveAdvancedFilters,
  extractIndustries,
  formatPct,
  getPriceColorClass,
} from "@/lib/data/screener";
import {
  isSameAsDefaultFilters,
  parseScreenParams,
  serializeScreenParams,
} from "@/lib/data/url-params";
import type { FilterState, SortField, SortState } from "@/lib/data/types";
import { cn } from "@/lib/utils";
import { useAppState } from "./AppStateProvider";
import { FilterSheet } from "./FilterSheet";
import { StockCardList } from "./StockCardList";
import { StockTable } from "./StockTable";

const QUICK_SORT_FIELDS: SortField[] = [
  "changePct",
  "amplitude",
  "position52w",
  "marketCap",
  "peTtm",
  "dividendYield",
  "roe",
];

export function ScreenerDashboard() {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const {
    stocks,
    meta,
    compareIds,
    watchlistIds,
    maxCompare,
    toggleCompare,
    toggleWatchlist,
    clearCompare,
    openStockDetail,
    openSettings,
    saveStrategy,
  } = useAppState();

  const initialParsed = useMemo(
    () => parseScreenParams(new URLSearchParams(searchParams.toString())),
    // 仅在首次挂载和地址栏变化时读取
    [searchParams]
  );

  const [filters, setFilters] = useState<FilterState>(initialParsed.filters);
  const [sort, setSort] = useState<SortState>(initialParsed.sort);
  const [viewMode, setViewMode] = useState<"table" | "card">("table");
  const [isFilterOpen, setIsFilterOpen] = useState(false);

  const lastUrlRef = useRef<string>(searchParams.toString());

  // 支持从 /watchlist 跳转携带新查询参数时同步更新
  useEffect(() => {
    const incoming = searchParams.toString();
    if (incoming !== lastUrlRef.current) {
      lastUrlRef.current = incoming;
      const parsed = parseScreenParams(new URLSearchParams(incoming));
      setFilters(parsed.filters);
      setSort(parsed.sort);
    }
  }, [searchParams]);

  // 将当前筛选条件与排序同步到 URL，方便复制链接分享
  useEffect(() => {
    const qs = serializeScreenParams(filters, sort);
    if (qs !== lastUrlRef.current) {
      lastUrlRef.current = qs;
      router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
    }
  }, [filters, sort, pathname, router]);

  const industries = useMemo(() => extractIndustries(stocks), [stocks]);

  const filteredStocks = useMemo(() => applyFilters(stocks, filters), [stocks, filters]);
  const sortedStocks = useMemo(
    () => applySort(filteredStocks, sort.field, sort.dir),
    [filteredStocks, sort.field, sort.dir]
  );

  const summary = useMemo(() => {
    let up = 0;
    let down = 0;
    let sumPct = 0;
    let pctCount = 0;
    for (const s of filteredStocks) {
      if (s.changePct !== null) {
        if (s.changePct > 0) up += 1;
        else if (s.changePct < 0) down += 1;
        sumPct += s.changePct;
        pctCount += 1;
      }
    }
    const avgPct = pctCount > 0 ? sumPct / pctCount : 0;
    return { up, down, avgPct };
  }, [filteredStocks]);

  const activeAdvancedCount = useMemo(
    () => countActiveAdvancedFilters(filters),
    [filters]
  );

  const handleSort = (field: SortField) => {
    setSort((prev) => {
      if (prev.field === field) {
        return { field, dir: prev.dir === "desc" ? "asc" : "desc" };
      }
      // 估值与振幅类点击默认从低到高更符合直觉
      const defaultAsc = field === "peTtm" || field === "pb" || field === "amplitude";
      return { field, dir: defaultAsc ? "asc" : "desc" };
    });
  };

  const handleSelectPreset = (presetId: string) => {
    const next = buildPresetFilters(presetId, filters);
    setFilters(next.filters);
    if (next.sort) setSort(next.sort);
  };

  const handleResetAll = () => {
    setFilters({ ...DEFAULT_FILTERS });
    setSort({ ...DEFAULT_SORT });
  };

  const showReset = !isSameAsDefaultFilters(filters);

  return (
    <div className="px-3 pt-3 sm:px-4 md:px-6 md:pt-4 space-y-3">
      {/* 同花顺接口降级或字段口径提示 */}
      {meta.fallbackUsed && meta.fallbackReason ? (
        <button
          type="button"
          onClick={openSettings}
          className="flex w-full items-start gap-2 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-left text-xs text-amber-900"
        >
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
          <span className="flex-1 leading-relaxed">{meta.fallbackReason}</span>
          <span className="shrink-0 font-semibold text-amber-800 underline underline-offset-2">
            去配置
          </span>
        </button>
      ) : meta.partialNotice ? (
        <button
          type="button"
          onClick={openSettings}
          className="flex w-full items-start gap-2 rounded-xl border border-blue-200/80 bg-blue-50/70 px-3 py-2 text-left text-[11px] text-blue-900"
        >
          <span className="flex-1 leading-relaxed">{meta.partialNotice}</span>
          <span className="shrink-0 font-semibold text-[var(--brand)] underline underline-offset-2">
            说明
          </span>
        </button>
      ) : null}

      {/* 搜索 + 筛选 + 视图切换 */}
      <div className="flex items-center gap-2">
        <div className="relative flex-1 min-w-0">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
          <input
            type="search"
            value={filters.search}
            onChange={(e) => setFilters((prev) => ({ ...prev, search: e.target.value }))}
            placeholder="搜代码 / 名称 / 拼音 / 行业（如 gzmt）"
            className="h-10 w-full rounded-xl border border-[var(--border-subtle)] bg-white pl-9 pr-8 text-[13px] text-slate-900 shadow-xs placeholder:text-slate-400 focus:border-[var(--brand)] focus:outline-none"
          />
          {filters.search ? (
            <button
              type="button"
              onClick={() => setFilters((prev) => ({ ...prev, search: "" }))}
              aria-label="清空搜索"
              className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded-full p-0.5 text-slate-400 hover:bg-slate-100 hover:text-slate-600"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          ) : null}
        </div>

        <button
          type="button"
          onClick={() => setIsFilterOpen(true)}
          className={cn(
            "relative inline-flex h-10 shrink-0 items-center gap-1.5 rounded-xl border px-3 text-xs font-semibold shadow-xs transition active:scale-95",
            activeAdvancedCount > 0
              ? "border-[var(--brand)] bg-[var(--brand-soft)] text-[var(--brand)]"
              : "border-[var(--border-subtle)] bg-white text-slate-700"
          )}
        >
          <SlidersHorizontal className="h-4 w-4" />
          <span>筛选</span>
          {activeAdvancedCount > 0 ? (
            <span className="flex h-4 min-w-4 items-center justify-center rounded-full bg-[var(--brand)] px-1 text-[10px] font-bold text-white tabular-nums">
              {activeAdvancedCount}
            </span>
          ) : null}
        </button>

        <div className="flex h-10 shrink-0 items-center rounded-xl border border-[var(--border-subtle)] bg-white p-0.5 shadow-xs">
          <button
            type="button"
            onClick={() => setViewMode("table")}
            aria-label="横滑表格视图"
            className={cn(
              "inline-flex h-8 w-8 items-center justify-center rounded-lg transition",
              viewMode === "table"
                ? "bg-[var(--brand)] text-white"
                : "text-slate-500 hover:text-slate-800"
            )}
          >
            <Table2 className="h-4 w-4" />
          </button>
          <button
            type="button"
            onClick={() => setViewMode("card")}
            aria-label="卡片列表视图"
            className={cn(
              "inline-flex h-8 w-8 items-center justify-center rounded-lg transition",
              viewMode === "card"
                ? "bg-[var(--brand)] text-white"
                : "text-slate-500 hover:text-slate-800"
            )}
          >
            <LayoutGrid className="h-4 w-4" />
          </button>
        </div>
      </div>

      {/* 快捷预设策略横滑条 */}
      <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar pb-0.5">
        {PRESET_STRATEGIES.map((preset) => {
          const active = filters.preset === preset.id;
          return (
            <button
              key={preset.id}
              type="button"
              onClick={() => handleSelectPreset(preset.id)}
              title={preset.description}
              className={cn(
                "shrink-0 rounded-full border px-3 py-1.5 text-xs font-semibold transition active:scale-95",
                active
                  ? "border-[var(--brand)] bg-[var(--brand)] text-white shadow-xs"
                  : "border-[var(--border-subtle)] bg-white text-slate-700 hover:border-[var(--border-strong)]"
              )}
            >
              {preset.label}
            </button>
          );
        })}
      </div>

      {/* 一键过滤开关（ST / 北交所 / 停牌）+ 实时统计摘要 */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--border-subtle)] bg-white px-3 py-2 shadow-xs">
        <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar">
          <QuickFilterPill
            label="剔除 ST/*ST"
            active={filters.excludeSt}
            onClick={() => setFilters((prev) => ({ ...prev, excludeSt: !prev.excludeSt }))}
          />
          <QuickFilterPill
            label="剔除北交所"
            active={filters.excludeBse}
            onClick={() =>
              setFilters((prev) => ({
                ...prev,
                excludeBse: !prev.excludeBse,
                boards: !prev.excludeBse ? prev.boards.filter((b) => b !== "BSE") : prev.boards,
              }))
            }
          />
          <QuickFilterPill
            label="剔除停牌"
            active={filters.excludeSuspended}
            onClick={() =>
              setFilters((prev) => ({ ...prev, excludeSuspended: !prev.excludeSuspended }))
            }
          />
          {showReset ? (
            <button
              type="button"
              onClick={handleResetAll}
              className="inline-flex shrink-0 items-center gap-0.5 rounded-full px-2 py-1 text-[11px] font-medium text-slate-500 hover:bg-slate-100 hover:text-slate-800"
            >
              <RotateCcw className="h-3 w-3" />
              重置
            </button>
          ) : null}
        </div>

        <div className="flex items-center gap-2.5 text-[11px] tabular-nums shrink-0">
          <span className="text-slate-500">
            命中 <strong className="text-slate-900">{sortedStocks.length}</strong>/{stocks.length}
          </span>
          <span className="text-slate-400">|</span>
          <span>
            <span className="font-semibold text-[var(--stock-up)]">涨 {summary.up}</span>
            <span className="mx-1 text-slate-300">/</span>
            <span className="font-semibold text-[var(--stock-down)]">跌 {summary.down}</span>
          </span>
          <span className="hidden sm:inline text-slate-400">|</span>
          <span className={cn("hidden sm:inline font-semibold", getPriceColorClass(summary.avgPct))}>
            均值 {formatPct(summary.avgPct)}
          </span>
        </div>
      </div>

      {/* 卡片视图快捷排序条（表格视图也可快速切列排序） */}
      {viewMode === "card" ? (
        <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar">
          <span className="shrink-0 text-[11px] text-slate-500 mr-0.5">排序：</span>
          {QUICK_SORT_FIELDS.map((field) => {
            const active = sort.field === field;
            return (
              <button
                key={field}
                type="button"
                onClick={() => handleSort(field)}
                className={cn(
                  "shrink-0 rounded-lg border px-2.5 py-1 text-[11px] font-medium transition",
                  active
                    ? "border-[var(--brand)] bg-[var(--brand-soft)] text-[var(--brand)]"
                    : "border-[var(--border-subtle)] bg-white text-slate-600"
                )}
              >
                {SORT_FIELD_LABELS[field]}
                {active ? (sort.dir === "desc" ? " ↓" : " ↑") : ""}
              </button>
            );
          })}
        </div>
      ) : null}

      {/* 列表主体 */}
      {sortedStocks.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-[var(--border-strong)] bg-white px-4 py-12 text-center">
          <p className="text-sm font-semibold text-slate-800">没有符合当前筛选条件的股票</p>
          <p className="mt-1 text-xs text-slate-500">可以尝试放宽估值区间，或关闭部分剔除条件</p>
          <button
            type="button"
            onClick={handleResetAll}
            className="mt-4 inline-flex h-9 items-center gap-1.5 rounded-xl bg-[var(--brand)] px-4 text-xs font-semibold text-white"
          >
            <RotateCcw className="h-3.5 w-3.5" />
            一键重置筛选
          </button>
        </div>
      ) : viewMode === "table" ? (
        <StockTable
          stocks={sortedStocks}
          sort={sort}
          compareIds={compareIds}
          watchlistIds={watchlistIds}
          onSort={handleSort}
          onToggleCompare={toggleCompare}
          onToggleWatchlist={toggleWatchlist}
          onSelectStock={openStockDetail}
        />
      ) : (
        <StockCardList
          stocks={sortedStocks}
          compareIds={compareIds}
          watchlistIds={watchlistIds}
          onToggleCompare={toggleCompare}
          onToggleWatchlist={toggleWatchlist}
          onSelectStock={openStockDetail}
        />
      )}

      {/* 悬浮对比篮胶囊（有勾选标的时浮在底部 Tab 上方） */}
      {compareIds.length > 0 ? (
        <div className="fixed inset-x-3 bottom-[calc(4.35rem+env(safe-area-inset-bottom))] z-20 mx-auto max-w-md md:bottom-6">
          <div className="flex items-center justify-between gap-2 rounded-2xl bg-slate-900 px-3.5 py-2.5 text-white shadow-xl">
            <div className="min-w-0">
              <div className="text-xs font-bold tabular-nums">
                对比篮 {compareIds.length}/{maxCompare}
              </div>
              <div className="truncate text-[10px] text-slate-300">
                支持左右滑动矩阵 / 卡片翻页 PK
              </div>
            </div>

            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={clearCompare}
                className="rounded-lg px-2 py-1.5 text-[11px] font-medium text-slate-300 hover:bg-slate-800 hover:text-white"
              >
                清空
              </button>
              <Link
                href="/compare"
                className="inline-flex items-center gap-1 rounded-xl bg-blue-500 px-3 py-1.5 text-xs font-bold text-white hover:bg-blue-400 active:scale-95"
              >
                <span>去对比</span>
                <ArrowRight className="h-3.5 w-3.5" />
              </Link>
            </div>
          </div>
        </div>
      ) : null}

      {/* 高级筛选底部抽屉 */}
      <FilterSheet
        open={isFilterOpen}
        onClose={() => setIsFilterOpen(false)}
        filters={filters}
        industries={industries}
        matchedCount={sortedStocks.length}
        onChange={setFilters}
        onReset={handleResetAll}
        onSaveStrategy={(name) => saveStrategy(name, filters, sort)}
      />
    </div>
  );
}

function QuickFilterPill({
  label,
  active,
  onClick,
}: {
  label: string;
  active: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        "inline-flex shrink-0 items-center gap-1 rounded-full border px-2.5 py-1 text-[11px] font-semibold transition active:scale-95",
        active
          ? "border-blue-300 bg-blue-50 text-[var(--brand)]"
          : "border-slate-200 bg-slate-50 text-slate-500"
      )}
    >
      <span
        className={cn(
          "h-1.5 w-1.5 rounded-full",
          active ? "bg-[var(--brand)]" : "bg-slate-300"
        )}
      />
      {label}
    </button>
  );
}
