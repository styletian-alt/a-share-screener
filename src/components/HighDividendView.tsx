"use client";

import React, { useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  Coins,
  LayoutGrid,
  Loader2,
  RotateCcw,
  Search,
  SlidersHorizontal,
  Table2,
  X,
} from "lucide-react";
import {
  ALL_BOARDS,
  BOARD_FULL_LABELS,
  BOARD_LABELS,
  DEFAULT_FILTERS,
  DEFAULT_HIGH_DIVIDEND_FILTERS,
  SORT_FIELD_LABELS,
  applyFilters,
  applySort,
  countActiveAdvancedFilters,
  extractIndustries,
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
import type {
  BoardType,
  FilterState,
  RangeFilter,
  SortField,
  SortState,
  StockItem,
  StockListResponse,
} from "@/lib/data/types";
import { cn } from "@/lib/utils";
import { useAppState } from "./AppStateProvider";
import { RangeBar52w } from "./RangeBar52w";
import { Sparkline } from "./Sparkline";

type DividendTierId = "default_3" | "defensive_4" | "ultra_5" | "all_positive" | "custom";

const DIVIDEND_TIERS: Array<{
  id: Exclude<DividendTierId, "custom">;
  label: string;
  description: string;
  patch: Pick<FilterState, "dividendYield" | "peTtm">;
}> = [
  {
    id: "default_3",
    label: "高股息 ≥3%（默认）",
    description: "股息率 ≥ 3% 且 PE(TTM) 0~25 倍",
    patch: {
      dividendYield: { min: 3, max: null },
      peTtm: { min: 0, max: 25 },
    },
  },
  {
    id: "defensive_4",
    label: "稳健红利 ≥4%",
    description: "股息率 ≥ 4% 且 PE(TTM) 0~20 倍",
    patch: {
      dividendYield: { min: 4, max: null },
      peTtm: { min: 0, max: 20 },
    },
  },
  {
    id: "ultra_5",
    label: "超高股息 ≥5%",
    description: "股息率 ≥ 5%（不限 PE）",
    patch: {
      dividendYield: { min: 5, max: null },
      peTtm: { min: null, max: null },
    },
  },
  {
    id: "all_positive",
    label: "全部有分红 (>0%)",
    description: "查看全部有现金分红记录（股息率 > 0%）的标的",
    patch: {
      dividendYield: { min: 0.01, max: null },
      peTtm: { min: null, max: null },
    },
  },
];

const QUICK_SORT_FIELDS: SortField[] = [
  "dividendYield",
  "peTtm",
  "pb",
  "changePct",
  "marketCap",
  "position52w",
  "roe",
];

const TABLE_COLUMNS: Array<{
  key: SortField | "spark";
  label: string;
  sortable: boolean;
  widthClass: string;
  align?: "right" | "center";
}> = [
  { key: "dividendYield", label: "股息率(TTM)", sortable: true, widthClass: "w-[96px]" },
  { key: "latestPrice", label: "最新价", sortable: true, widthClass: "w-[82px]" },
  { key: "changePct", label: "涨跌幅", sortable: true, widthClass: "w-[88px]" },
  { key: "peTtm", label: "PE(TTM)", sortable: true, widthClass: "w-[78px]" },
  { key: "pb", label: "PB", sortable: true, widthClass: "w-[64px]" },
  { key: "marketCap", label: "总市值", sortable: true, widthClass: "w-[84px]" },
  { key: "position52w", label: "52周高低点", sortable: true, widthClass: "w-[116px]", align: "center" },
  { key: "amplitude", label: "振幅", sortable: true, widthClass: "w-[74px]" },
  { key: "turnoverAmount", label: "成交额", sortable: true, widthClass: "w-[80px]" },
  { key: "turnoverRate", label: "换手率", sortable: true, widthClass: "w-[74px]" },
  { key: "roe", label: "ROE", sortable: true, widthClass: "w-[70px]" },
  { key: "spark", label: "近5日", sortable: false, widthClass: "w-[92px]", align: "center" },
];

const FILTER_RANGE_FIELDS: Array<{
  key: keyof Pick<
    FilterState,
    | "dividendYield"
    | "peTtm"
    | "pb"
    | "marketCap"
    | "changePct"
    | "amplitude"
    | "pos52w"
    | "turnoverRate"
    | "roe"
  >;
  label: string;
  unit: string;
  placeholderMin: string;
  placeholderMax: string;
}> = [
  { key: "dividendYield", label: "股息率 (TTM)", unit: "%", placeholderMin: "如 3", placeholderMax: "不限" },
  { key: "peTtm", label: "市盈率 PE(TTM)", unit: "倍", placeholderMin: "0", placeholderMax: "25" },
  { key: "pb", label: "市净率 PB", unit: "倍", placeholderMin: "0", placeholderMax: "3" },
  { key: "marketCap", label: "总市值", unit: "亿元", placeholderMin: "最小", placeholderMax: "最大" },
  { key: "changePct", label: "涨跌幅", unit: "%", placeholderMin: "如 -3", placeholderMax: "如 5" },
  { key: "amplitude", label: "振幅", unit: "%", placeholderMin: "如 0", placeholderMax: "如 4" },
  { key: "pos52w", label: "52周位置分位", unit: "%", placeholderMin: "0", placeholderMax: "100" },
  { key: "turnoverRate", label: "换手率", unit: "%", placeholderMin: "如 0.5", placeholderMax: "如 8" },
  { key: "roe", label: "净资产收益率 ROE", unit: "%", placeholderMin: "如 10", placeholderMax: "不限" },
];

function cloneDefaultHighDividendFilters(): FilterState {
  return {
    ...DEFAULT_HIGH_DIVIDEND_FILTERS,
    boards: [],
    marketCap: { ...DEFAULT_HIGH_DIVIDEND_FILTERS.marketCap },
    changePct: { ...DEFAULT_HIGH_DIVIDEND_FILTERS.changePct },
    peTtm: { ...DEFAULT_HIGH_DIVIDEND_FILTERS.peTtm },
    pb: { ...DEFAULT_HIGH_DIVIDEND_FILTERS.pb },
    turnoverRate: { ...DEFAULT_HIGH_DIVIDEND_FILTERS.turnoverRate },
    dividendYield: { ...DEFAULT_HIGH_DIVIDEND_FILTERS.dividendYield },
    roe: { ...DEFAULT_HIGH_DIVIDEND_FILTERS.roe },
    amplitude: { ...DEFAULT_HIGH_DIVIDEND_FILTERS.amplitude },
    pos52w: { ...DEFAULT_HIGH_DIVIDEND_FILTERS.pos52w },
  };
}

export function HighDividendView() {
  const { stocks: sharedStocks, meta, openStockDetail, openSettings } = useAppState();

  const [standaloneStocks, setStandaloneStocks] = useState<StockItem[] | null>(null);
  const [standaloneLoading, setStandaloneLoading] = useState(false);
  const [standaloneError, setStandaloneError] = useState<string | null>(null);

  const [filters, setFilters] = useState<FilterState>(() => cloneDefaultHighDividendFilters());
  const [activeTier, setActiveTier] = useState<DividendTierId>("default_3");
  const [sort, setSort] = useState<SortState>({ field: "dividendYield", dir: "desc" });
  const [viewMode, setViewMode] = useState<"table" | "card">("table");
  const [isFilterOpen, setIsFilterOpen] = useState(false);

  // 若全局上下文未提供数据，独立拉取 /api/stocks 保障模块完全自洽
  useEffect(() => {
    if (sharedStocks.length > 0) return;
    let cancelled = false;
    const controller = new AbortController();

    async function loadStandalone() {
      setStandaloneLoading(true);
      setStandaloneError(null);
      try {
        const res = await fetch("/api/stocks?mode=auto", {
          cache: "no-store",
          signal: controller.signal,
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const json = (await res.json()) as StockListResponse;
        if (!cancelled) {
          setStandaloneStocks(json.items ?? []);
        }
      } catch (err) {
        if (!cancelled) {
          setStandaloneError(err instanceof Error ? err.message : "加载高股息数据失败");
        }
      } finally {
        if (!cancelled) setStandaloneLoading(false);
      }
    }

    void loadStandalone();
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [sharedStocks.length]);

  const stocks = useMemo(
    () => (sharedStocks.length > 0 ? sharedStocks : standaloneStocks ?? []),
    [sharedStocks, standaloneStocks]
  );
  const industries = useMemo(() => extractIndustries(stocks), [stocks]);
  const dividendCoverageCount = useMemo(
    () => stocks.filter((s) => s.dividendYield !== null && s.dividendYield > 0).length,
    [stocks]
  );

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
    let sumDiv = 0;
    let divCount = 0;
    for (const s of filteredStocks) {
      if (s.changePct !== null) {
        if (s.changePct > 0) up += 1;
        else if (s.changePct < 0) down += 1;
        sumPct += s.changePct;
        pctCount += 1;
      }
      if (s.dividendYield !== null && Number.isFinite(s.dividendYield)) {
        sumDiv += s.dividendYield;
        divCount += 1;
      }
    }
    return {
      up,
      down,
      avgPct: pctCount > 0 ? sumPct / pctCount : 0,
      avgDiv: divCount > 0 ? sumDiv / divCount : null,
    };
  }, [filteredStocks]);

  const activeAdvancedCount = useMemo(() => countActiveAdvancedFilters(filters), [filters]);

  const handleSort = (field: SortField) => {
    setSort((prev) => {
      if (prev.field === field) {
        return { field, dir: prev.dir === "desc" ? "asc" : "desc" };
      }
      const defaultAsc = field === "peTtm" || field === "pb" || field === "amplitude";
      return { field, dir: defaultAsc ? "asc" : "desc" };
    });
  };

  const handleSelectTier = (tierId: Exclude<DividendTierId, "custom">) => {
    const tier = DIVIDEND_TIERS.find((t) => t.id === tierId);
    if (!tier) return;
    setActiveTier(tierId);
    setFilters((prev) => ({
      ...prev,
      dividendYield: { ...tier.patch.dividendYield },
      peTtm: { ...tier.patch.peTtm },
    }));
    setSort({ field: "dividendYield", dir: "desc" });
  };

  const handleResetDefault = () => {
    setFilters(cloneDefaultHighDividendFilters());
    setActiveTier("default_3");
    setSort({ field: "dividendYield", dir: "desc" });
  };

  const handleClearFilters = () => {
    setFilters({ ...DEFAULT_FILTERS });
    setActiveTier("custom");
    setSort({ field: "dividendYield", dir: "desc" });
  };

  return (
    <div className="space-y-3 px-3 pt-3 sm:px-4 md:px-6 md:pt-4">
      {/* 标题与高股息口径摘要 */}
      <div className="rounded-2xl border border-[var(--border-subtle)] bg-white p-4 shadow-xs">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2.5">
            <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-amber-50 text-amber-700 border border-amber-200/80">
              <Coins className="h-5 w-5" />
            </span>
            <div>
              <h1 className="text-lg font-extrabold tracking-tight text-slate-900">
                高股息筛选
              </h1>
              <p className="text-xs text-slate-500">
                独立红利价值筛选模块 · 实时同步 TTM 股息率与低估值分红标的（有效股息覆盖{" "}
                <strong className="text-slate-700 tabular-nums">
                  {dividendCoverageCount}/{stocks.length}
                </strong>{" "}
                只）
              </p>
            </div>
          </div>

          {summary.avgDiv !== null ? (
            <div className="rounded-xl border border-amber-200 bg-amber-50/70 px-3 py-1.5 text-right tabular-nums">
              <div className="text-[10px] font-semibold text-amber-800">命中池平均股息率</div>
              <div className="text-base font-extrabold text-amber-700">
                {summary.avgDiv.toFixed(2)}%
              </div>
            </div>
          ) : null}
        </div>
      </div>

      {/* 数据源降级或字段说明 */}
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

      {/* 搜索 + 高级筛选 + 视图切换 */}
      <div className="flex items-center gap-2">
        <div className="relative flex-1 min-w-0">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
          <input
            type="search"
            value={filters.search}
            onChange={(e) => setFilters((prev) => ({ ...prev, search: e.target.value }))}
            placeholder="搜代码 / 名称 / 拼音 / 行业（如 zgsh、银行）"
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
            aria-label="表格视图"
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
            aria-label="卡片视图"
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

      {/* 股息率梯度快捷切换 */}
      <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar pb-0.5">
        {DIVIDEND_TIERS.map((tier) => {
          const active = activeTier === tier.id;
          return (
            <button
              key={tier.id}
              type="button"
              onClick={() => handleSelectTier(tier.id)}
              title={tier.description}
              className={cn(
                "shrink-0 rounded-full border px-3 py-1.5 text-xs font-semibold transition active:scale-95",
                active
                  ? "border-[var(--brand)] bg-[var(--brand)] text-white shadow-xs"
                  : "border-[var(--border-subtle)] bg-white text-slate-700 hover:border-[var(--border-strong)]"
              )}
            >
              {tier.label}
            </button>
          );
        })}
      </div>

      {/* 剔除开关 + 实时统计摘要 */}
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
          <button
            type="button"
            onClick={handleResetDefault}
            className="inline-flex shrink-0 items-center gap-0.5 rounded-full px-2 py-1 text-[11px] font-medium text-slate-500 hover:bg-slate-100 hover:text-slate-800"
          >
            <RotateCcw className="h-3 w-3" />
            恢复默认
          </button>
        </div>

        <div className="flex items-center gap-2.5 text-[11px] tabular-nums shrink-0">
          <span className="text-slate-500">
            命中 <strong className="text-slate-900">{sortedStocks.length}</strong>/{stocks.length}
          </span>
          <span className="text-slate-300">|</span>
          <span>
            <span className="font-semibold text-[var(--stock-up)]">涨 {summary.up}</span>
            <span className="mx-1 text-slate-300">/</span>
            <span className="font-semibold text-[var(--stock-down)]">跌 {summary.down}</span>
          </span>
          <span className="hidden sm:inline text-slate-300">|</span>
          <span className={cn("hidden sm:inline font-semibold", getPriceColorClass(summary.avgPct))}>
            均值 {formatPct(summary.avgPct)}
          </span>
        </div>
      </div>

      {/* 卡片视图排序条 */}
      {viewMode === "card" ? (
        <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar">
          <span className="mr-0.5 shrink-0 text-[11px] text-slate-500">排序：</span>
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

      {/* 加载 / 错误 / 列表主体 */}
      {standaloneLoading ? (
        <div className="flex flex-col items-center justify-center rounded-2xl border border-[var(--border-subtle)] bg-white py-14 text-slate-500">
          <Loader2 className="h-6 w-6 animate-spin text-[var(--brand)]" />
          <p className="mt-2 text-xs">正在加载实时高股息数据…</p>
        </div>
      ) : standaloneError ? (
        <div className="rounded-2xl border border-rose-200 bg-rose-50 p-5 text-center text-xs text-rose-800">
          加载失败：{standaloneError}
        </div>
      ) : sortedStocks.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-[var(--border-strong)] bg-white px-4 py-12 text-center">
          <p className="text-sm font-semibold text-slate-800">没有符合当前高股息筛选条件的标的</p>
          <p className="mt-1 text-xs text-slate-500">
            可适当放宽股息率下限或 PE 上限，或点击下方按钮查看全部有分红标的
          </p>
          <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
            <button
              type="button"
              onClick={() => handleSelectTier("all_positive")}
              className="inline-flex h-9 items-center gap-1.5 rounded-xl bg-[var(--brand)] px-4 text-xs font-semibold text-white"
            >
              查看全部有分红 (&gt;0%)
            </button>
            <button
              type="button"
              onClick={handleClearFilters}
              className="inline-flex h-9 items-center gap-1.5 rounded-xl border border-[var(--border-strong)] bg-white px-4 text-xs font-semibold text-slate-700"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              清空区间限制
            </button>
          </div>
        </div>
      ) : viewMode === "table" ? (
        <DividendTable
          stocks={sortedStocks}
          sort={sort}
          onSort={handleSort}
          onSelectStock={openStockDetail}
        />
      ) : (
        <DividendCardGrid stocks={sortedStocks} onSelectStock={openStockDetail} />
      )}

      {/* 独立高级筛选抽屉 */}
      <HighDividendFilterSheet
        open={isFilterOpen}
        onClose={() => setIsFilterOpen(false)}
        filters={filters}
        industries={industries}
        matchedCount={sortedStocks.length}
        onChange={(next) => {
          setActiveTier("custom");
          setFilters(next);
        }}
        onReset={handleResetDefault}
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

function DividendTable({
  stocks,
  sort,
  onSort,
  onSelectStock,
}: {
  stocks: StockItem[];
  sort: SortState;
  onSort: (field: SortField) => void;
  onSelectStock: (stock: StockItem) => void;
}) {
  return (
    <div className="overflow-hidden rounded-2xl border border-[var(--border-subtle)] bg-white shadow-xs">
      <div className="flex items-center justify-between border-b border-[var(--border-subtle)] bg-slate-50/70 px-3 py-1.5 text-[11px] text-slate-500 md:hidden">
        <span>首列已锁定，点击任意行查看个股详情</span>
        <span className="font-medium text-[var(--brand)]">← 左右滑动查看指标 →</span>
      </div>

      <div className="overflow-x-auto">
        <table className="w-max min-w-full border-collapse text-left">
          <thead>
            <tr className="border-b border-[var(--border-subtle)] bg-slate-50/90 text-[13px] font-semibold text-slate-600">
              <th className="sticky left-0 z-20 w-[144px] min-w-[144px] bg-slate-50 px-3 py-3 sticky-col-shadow sm:w-[172px] sm:min-w-[172px]">
                股票 / 代码
              </th>
              {TABLE_COLUMNS.map((col) => {
                const isActive = col.sortable && sort.field === col.key;
                return (
                  <th
                    key={col.key}
                    className={cn(
                      "px-2.5 py-2.5 whitespace-nowrap",
                      col.widthClass,
                      col.align === "center" ? "text-center" : "text-right"
                    )}
                  >
                    {col.sortable ? (
                      <button
                        type="button"
                        onClick={() => onSort(col.key as SortField)}
                        className={cn(
                          "inline-flex items-center gap-0.5 transition hover:text-slate-900",
                          col.align === "center" ? "justify-center" : "ml-auto",
                          isActive ? "text-[var(--brand)]" : ""
                        )}
                      >
                        <span>{col.label}</span>
                        {isActive ? (
                          sort.dir === "asc" ? (
                            <ArrowUp className="h-3 w-3" />
                          ) : (
                            <ArrowDown className="h-3 w-3" />
                          )
                        ) : (
                          <ArrowUpDown className="h-3 w-3 opacity-40" />
                        )}
                      </button>
                    ) : (
                      <span>{col.label}</span>
                    )}
                  </th>
                );
              })}
            </tr>
          </thead>

          <tbody className="divide-y divide-[var(--border-subtle)]">
            {stocks.map((stock) => (
              <tr
                key={stock.code}
                onClick={() => onSelectStock(stock)}
                className="group cursor-pointer bg-white transition-colors hover:bg-blue-50/35"
              >
                <td className="sticky left-0 z-10 bg-white px-3 py-3 align-middle sticky-col-shadow transition-colors group-hover:bg-[#f4f8ff]">
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5">
                      <span className="truncate text-[14px] font-bold text-slate-900">
                        {stock.name}
                      </span>
                      {stock.isSt ? (
                        <span className="shrink-0 rounded bg-rose-100 px-1 text-[10px] font-bold text-rose-700 leading-4">
                          ST
                        </span>
                      ) : null}
                    </div>
                    <div className="mt-0.5 flex items-center gap-1.5">
                      <span className="text-xs text-slate-500 tabular-nums">{stock.symbol}</span>
                      <span
                        className={cn(
                          "rounded border px-1.5 text-[10px] leading-4 font-medium",
                          getBoardBadgeClass(stock.board)
                        )}
                      >
                        {BOARD_LABELS[stock.board]}
                      </span>
                    </div>
                  </div>
                </td>

                <td className="px-3 py-3 text-right whitespace-nowrap tabular-nums">
                  <span
                    className={cn(
                      "inline-block rounded-md px-2 py-0.5 text-[13px] font-extrabold",
                      stock.dividendYield !== null && stock.dividendYield >= 4
                        ? "bg-amber-50 text-amber-800 border border-amber-200"
                        : stock.dividendYield !== null && stock.dividendYield >= 3
                        ? "text-amber-700"
                        : "text-slate-600"
                    )}
                  >
                    {formatPct(stock.dividendYield, false)}
                  </span>
                </td>

                <td
                  className={cn(
                    "px-3 py-3 text-right text-[14px] font-bold tabular-nums whitespace-nowrap",
                    getPriceColorClass(stock.changePct)
                  )}
                >
                  {formatPrice(stock.latestPrice)}
                </td>

                <td className="px-3 py-3 text-right whitespace-nowrap">
                  <span
                    className={cn(
                      "inline-block min-w-[70px] rounded-md px-2 py-1 text-center text-[12px] font-bold tabular-nums",
                      getPriceBadgeClass(stock.changePct)
                    )}
                  >
                    {formatPct(stock.changePct)}
                  </span>
                </td>

                <td className="px-3 py-3 text-right text-[13px] text-slate-700 tabular-nums whitespace-nowrap">
                  {formatRatio(stock.peTtm)}
                </td>

                <td className="px-3 py-3 text-right text-[13px] text-slate-700 tabular-nums whitespace-nowrap">
                  {formatPb(stock.pb)}
                </td>

                <td className="px-3 py-3 text-right text-[13px] font-medium text-slate-800 tabular-nums whitespace-nowrap">
                  {formatMarketCap(stock.marketCap)}
                </td>

                <td className="px-3 py-3 align-middle">
                  <RangeBar52w stock={stock} compact className="mx-auto" />
                </td>

                <td className="px-3 py-3 text-right text-[13px] text-slate-700 tabular-nums whitespace-nowrap">
                  {formatPct(stock.amplitude, false)}
                </td>

                <td className="px-3 py-3 text-right text-[13px] text-slate-700 tabular-nums whitespace-nowrap">
                  {formatAmount(stock.turnoverAmount)}
                </td>

                <td className="px-3 py-3 text-right text-[13px] text-slate-700 tabular-nums whitespace-nowrap">
                  {formatPct(stock.turnoverRate, false)}
                </td>

                <td
                  className={cn(
                    "px-3 py-3 text-right text-[13px] tabular-nums whitespace-nowrap",
                    stock.roe !== null && stock.roe >= 15
                      ? "font-semibold text-red-600"
                      : "text-slate-700"
                  )}
                >
                  {stock.roe === null ? "--" : `${stock.roe.toFixed(1)}%`}
                </td>

                <td className="px-2 py-2 align-middle">
                  <Sparkline
                    values={stock.sparkline5d}
                    changePct={stock.changePct}
                    width={74}
                    height={26}
                    className="mx-auto"
                  />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function DividendCardGrid({
  stocks,
  onSelectStock,
}: {
  stocks: StockItem[];
  onSelectStock: (stock: StockItem) => void;
}) {
  return (
    <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
      {stocks.map((stock) => (
        <article
          key={stock.code}
          role="button"
          tabIndex={0}
          onClick={() => onSelectStock(stock)}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") onSelectStock(stock);
          }}
          className="cursor-pointer rounded-2xl border border-[var(--border-subtle)] bg-white p-3.5 shadow-xs transition hover:border-blue-300"
        >
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <div className="flex items-center gap-1.5">
                <h3 className="truncate text-[15px] font-bold text-slate-900">{stock.name}</h3>
                <span
                  className={cn(
                    "shrink-0 rounded border px-1 py-0.5 text-[10px] font-medium leading-none",
                    getBoardBadgeClass(stock.board)
                  )}
                >
                  {BOARD_LABELS[stock.board]}
                </span>
                {stock.isSt ? (
                  <span className="shrink-0 rounded bg-rose-100 px-1 py-0.5 text-[10px] font-bold leading-none text-rose-700">
                    ST
                  </span>
                ) : null}
              </div>
              <p className="mt-0.5 text-[11px] text-slate-500 tabular-nums">
                {stock.symbol} · {stock.industry}
              </p>
            </div>

            <div className="shrink-0 text-right tabular-nums">
              <span className="inline-flex items-center rounded-lg border border-amber-200 bg-amber-50 px-2 py-0.5 text-xs font-extrabold text-amber-800">
                股息 {formatPct(stock.dividendYield, false)}
              </span>
              <div className="mt-1 flex items-baseline justify-end gap-1.5">
                <span className={cn("text-sm font-bold", getPriceColorClass(stock.changePct))}>
                  ¥{formatPrice(stock.latestPrice)}
                </span>
                <span
                  className={cn(
                    "rounded px-1 py-0.5 text-[10px] font-semibold leading-none",
                    getPriceBadgeClass(stock.changePct)
                  )}
                >
                  {formatPct(stock.changePct)}
                </span>
              </div>
            </div>
          </div>

          <div className="mt-3 flex items-center gap-3 rounded-xl bg-slate-50/80 px-2.5 py-2">
            <div className="min-w-0 flex-1">
              <RangeBar52w stock={stock} />
            </div>
            <Sparkline
              values={stock.sparkline5d}
              changePct={stock.changePct}
              width={68}
              height={28}
              className="shrink-0"
            />
          </div>

          <div className="mt-3 grid grid-cols-4 gap-1.5 text-center tabular-nums">
            <MetricMini label="PE(TTM)" value={formatRatio(stock.peTtm)} />
            <MetricMini label="PB" value={formatPb(stock.pb)} />
            <MetricMini label="市值" value={formatMarketCap(stock.marketCap)} />
            <MetricMini label="换手" value={formatPct(stock.turnoverRate, false)} />
          </div>
        </article>
      ))}
    </div>
  );
}

function MetricMini({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-lg bg-slate-50/70 px-1 py-1.5">
      <div className="text-[10px] text-slate-500">{label}</div>
      <div className="mt-0.5 truncate text-[11px] font-semibold text-slate-900">{value}</div>
    </div>
  );
}

function HighDividendFilterSheet({
  open,
  onClose,
  filters,
  industries,
  matchedCount,
  onChange,
  onReset,
}: {
  open: boolean;
  onClose: () => void;
  filters: FilterState;
  industries: string[];
  matchedCount: number;
  onChange: (next: FilterState) => void;
  onReset: () => void;
}) {
  if (!open) return null;

  const toggleBoard = (board: BoardType) => {
    const exists = filters.boards.includes(board);
    const nextBoards = exists
      ? filters.boards.filter((b) => b !== board)
      : [...filters.boards, board];
    const nextExcludeBse = board === "BSE" && !exists ? false : filters.excludeBse;
    onChange({
      ...filters,
      boards: nextBoards,
      excludeBse: nextExcludeBse,
    });
  };

  const updateRange = (
    key: (typeof FILTER_RANGE_FIELDS)[number]["key"],
    bound: "min" | "max",
    raw: string
  ) => {
    const trimmed = raw.trim();
    const num = trimmed === "" ? null : Number(trimmed);
    const current: RangeFilter = filters[key];
    onChange({
      ...filters,
      [key]: {
        ...current,
        [bound]: num !== null && Number.isFinite(num) ? num : null,
      },
    });
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-slate-900/45 backdrop-blur-[2px] md:items-center md:p-4"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="高股息筛选条件"
        onClick={(e) => e.stopPropagation()}
        className="animate-sheet-up flex max-h-[88dvh] w-full flex-col overflow-hidden rounded-t-2xl bg-white shadow-2xl md:max-w-xl md:rounded-2xl"
      >
        <div className="flex justify-center pt-2.5 md:hidden">
          <span className="h-1 w-10 rounded-full bg-slate-300" />
        </div>

        <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-4 pb-3 pt-2.5 md:pt-4">
          <div>
            <h2 className="text-base font-bold text-slate-900">高股息高级筛选</h2>
            <p className="text-[11px] text-slate-500">支持按股息率、估值、行业与板块组合精筛</p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭筛选"
            className="flex h-8 w-8 items-center justify-center rounded-full bg-slate-100 text-slate-600 hover:bg-slate-200"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="space-y-5 overflow-y-auto px-4 py-4">
          <section>
            <h3 className="mb-2 text-xs font-bold text-slate-800">快速剔除规则</h3>
            <div className="grid grid-cols-3 gap-2">
              <ToggleTile
                label="剔除 ST/*ST"
                active={filters.excludeSt}
                onClick={() => onChange({ ...filters, excludeSt: !filters.excludeSt })}
              />
              <ToggleTile
                label="剔除北交所"
                active={filters.excludeBse}
                onClick={() => {
                  const nextExclude = !filters.excludeBse;
                  onChange({
                    ...filters,
                    excludeBse: nextExclude,
                    boards: nextExclude
                      ? filters.boards.filter((b) => b !== "BSE")
                      : filters.boards,
                  });
                }}
              />
              <ToggleTile
                label="剔除停牌"
                active={filters.excludeSuspended}
                onClick={() =>
                  onChange({ ...filters, excludeSuspended: !filters.excludeSuspended })
                }
              />
            </div>
          </section>

          <section>
            <div className="mb-2 flex items-center justify-between">
              <h3 className="text-xs font-bold text-slate-800">交易板块（多选，不选为全部）</h3>
              {filters.boards.length > 0 ? (
                <button
                  type="button"
                  onClick={() => onChange({ ...filters, boards: [] })}
                  className="text-[11px] font-medium text-[var(--brand)]"
                >
                  清除板块
                </button>
              ) : null}
            </div>
            <div className="flex flex-wrap gap-2">
              {ALL_BOARDS.map((board) => {
                const active = filters.boards.includes(board);
                return (
                  <button
                    key={board}
                    type="button"
                    onClick={() => toggleBoard(board)}
                    className={cn(
                      "rounded-lg border px-3 py-1.5 text-xs font-medium transition active:scale-95",
                      active
                        ? "border-[var(--brand)] bg-[var(--brand)] text-white"
                        : "border-[var(--border-strong)] bg-white text-slate-700 hover:bg-slate-50"
                    )}
                  >
                    {BOARD_FULL_LABELS[board]}
                  </button>
                );
              })}
            </div>
          </section>

          <section>
            <h3 className="mb-2 text-xs font-bold text-slate-800">行业分类</h3>
            <select
              value={filters.industry}
              onChange={(e) => onChange({ ...filters, industry: e.target.value })}
              className="h-9 w-full rounded-lg border border-[var(--border-strong)] bg-white px-3 text-xs text-slate-900 focus:border-[var(--brand)] focus:outline-none"
            >
              <option value="">全部行业</option>
              {industries.map((ind) => (
                <option key={ind} value={ind}>
                  {ind}
                </option>
              ))}
            </select>
          </section>

          <section>
            <h3 className="mb-2.5 text-xs font-bold text-slate-800">指标区间（留空表示不限）</h3>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              {FILTER_RANGE_FIELDS.map((field) => {
                const val = filters[field.key];
                return (
                  <div
                    key={field.key}
                    className="rounded-xl border border-[var(--border-subtle)] bg-slate-50/70 p-2.5"
                  >
                    <div className="mb-1.5 flex items-center justify-between text-[11px]">
                      <span className="font-semibold text-slate-700">{field.label}</span>
                      <span className="text-slate-500">{field.unit}</span>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <input
                        type="number"
                        inputMode="decimal"
                        step="any"
                        value={val.min ?? ""}
                        onChange={(e) => updateRange(field.key, "min", e.target.value)}
                        placeholder={field.placeholderMin}
                        className="h-8 w-full rounded-lg border border-[var(--border-strong)] bg-white px-2 text-xs text-slate-900 tabular-nums placeholder:text-slate-400 focus:border-[var(--brand)] focus:outline-none"
                      />
                      <span className="text-xs text-slate-400">~</span>
                      <input
                        type="number"
                        inputMode="decimal"
                        step="any"
                        value={val.max ?? ""}
                        onChange={(e) => updateRange(field.key, "max", e.target.value)}
                        placeholder={field.placeholderMax}
                        className="h-8 w-full rounded-lg border border-[var(--border-strong)] bg-white px-2 text-xs text-slate-900 tabular-nums placeholder:text-slate-400 focus:border-[var(--brand)] focus:outline-none"
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          </section>
        </div>

        <div className="flex items-center gap-2.5 border-t border-[var(--border-subtle)] bg-white px-4 py-3 pb-safe">
          <button
            type="button"
            onClick={onReset}
            className="inline-flex h-10 shrink-0 items-center justify-center gap-1 rounded-xl border border-[var(--border-strong)] bg-white px-3.5 text-xs font-semibold text-slate-700 hover:bg-slate-50"
          >
            <RotateCcw className="h-3.5 w-3.5" />
            恢复默认
          </button>
          <button
            type="button"
            onClick={onClose}
            className="inline-flex h-10 flex-1 items-center justify-center rounded-xl bg-[var(--brand)] px-4 text-sm font-semibold text-white hover:bg-[var(--brand-hover)] active:scale-[0.98]"
          >
            查看 {matchedCount} 只符合股票
          </button>
        </div>
      </div>
    </div>
  );
}

function ToggleTile({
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
        "rounded-xl border px-2 py-2.5 text-xs font-semibold transition active:scale-95",
        active
          ? "border-[var(--brand)] bg-[var(--brand-soft)] text-[var(--brand)]"
          : "border-[var(--border-subtle)] bg-white text-slate-600 hover:bg-slate-50"
      )}
    >
      {label}
    </button>
  );
}
