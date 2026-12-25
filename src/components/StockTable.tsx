"use client";

import React from "react";
import { ArrowDown, ArrowUp, ArrowUpDown, Bookmark, Check, Plus } from "lucide-react";
import {
  BOARD_LABELS,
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
import type { SortField, SortState, StockItem } from "@/lib/data/types";
import { cn } from "@/lib/utils";
import { RangeBar52w } from "./RangeBar52w";
import { Sparkline } from "./Sparkline";

interface StockTableProps {
  stocks: StockItem[];
  sort: SortState;
  compareIds: string[];
  watchlistIds: string[];
  onSort: (field: SortField) => void;
  onToggleCompare: (code: string) => void;
  onToggleWatchlist: (code: string) => void;
  onSelectStock: (stock: StockItem) => void;
}

const COLUMNS: Array<{
  key: SortField | "spark";
  label: string;
  sortable: boolean;
  widthClass: string;
  align?: "right" | "center";
}> = [
  { key: "latestPrice", label: "最新价", sortable: true, widthClass: "w-[82px]" },
  { key: "changePct", label: "涨跌幅", sortable: true, widthClass: "w-[88px]" },
  { key: "amplitude", label: "振幅", sortable: true, widthClass: "w-[74px]" },
  { key: "position52w", label: "52周高低点", sortable: true, widthClass: "w-[116px]", align: "center" },
  { key: "turnoverAmount", label: "成交额", sortable: true, widthClass: "w-[80px]" },
  { key: "marketCap", label: "总市值", sortable: true, widthClass: "w-[84px]" },
  { key: "peTtm", label: "PE(TTM)", sortable: true, widthClass: "w-[78px]" },
  { key: "pb", label: "PB", sortable: true, widthClass: "w-[64px]" },
  { key: "turnoverRate", label: "换手率", sortable: true, widthClass: "w-[74px]" },
  { key: "dividendYield", label: "股息率", sortable: true, widthClass: "w-[74px]" },
  { key: "roe", label: "ROE", sortable: true, widthClass: "w-[70px]" },
  { key: "spark", label: "近5日", sortable: false, widthClass: "w-[92px]", align: "center" },
];

export function StockTable({
  stocks,
  sort,
  compareIds,
  watchlistIds,
  onSort,
  onToggleCompare,
  onToggleWatchlist,
  onSelectStock,
}: StockTableProps) {
  if (stocks.length === 0) {
    return null;
  }

  return (
    <div className="overflow-hidden rounded-2xl border border-[var(--border-subtle)] bg-white shadow-xs">
      <div className="flex items-center justify-between border-b border-[var(--border-subtle)] bg-slate-50/70 px-3 py-1.5 text-[11px] text-slate-500 md:hidden">
        <span>首列已锁定，点击名称看详情</span>
        <span className="font-medium text-[var(--brand)]">← 左右滑动对比 →</span>
      </div>

      <div className="overflow-x-auto">
        <table className="w-max min-w-full border-collapse text-left">
          <thead>
            <tr className="border-b border-[var(--border-subtle)] bg-slate-50/90 text-[11px] font-semibold text-slate-600">
              <th className="sticky left-0 z-20 w-[138px] min-w-[138px] bg-slate-50 px-2.5 py-2.5 sticky-col-shadow sm:w-[168px] sm:min-w-[168px]">
                股票 / 代码
              </th>
              {COLUMNS.map((col) => {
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
              <th className="w-[56px] px-2.5 py-2.5 text-center whitespace-nowrap">自选</th>
            </tr>
          </thead>

          <tbody className="divide-y divide-[var(--border-subtle)]">
            {stocks.map((stock) => {
              const isCompared = compareIds.includes(stock.code);
              const isWatched = watchlistIds.includes(stock.code);
              return (
                <tr
                  key={stock.code}
                  className="group bg-white transition-colors hover:bg-blue-50/35"
                >
                  {/* 固定左侧首列：勾选对比 + 股票简称 + 代码 + 板块 */}
                  <td className="sticky left-0 z-10 bg-white px-2.5 py-2.5 align-middle sticky-col-shadow transition-colors group-hover:bg-[#f4f8ff]">
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => onToggleCompare(stock.code)}
                        aria-label={isCompared ? `取消对比 ${stock.name}` : `加入对比 ${stock.name}`}
                        className={cn(
                          "flex h-6 w-6 shrink-0 items-center justify-center rounded-md border transition active:scale-90",
                          isCompared
                            ? "border-[var(--brand)] bg-[var(--brand)] text-white"
                            : "border-slate-300 bg-white text-slate-400 hover:border-[var(--brand)] hover:text-[var(--brand)]"
                        )}
                      >
                        {isCompared ? <Check className="h-3.5 w-3.5" strokeWidth={2.8} /> : <Plus className="h-3.5 w-3.5" />}
                      </button>

                      <button
                        type="button"
                        onClick={() => onSelectStock(stock)}
                        className="min-w-0 flex-1 text-left"
                      >
                        <div className="flex items-center gap-1">
                          <span className="truncate text-[13px] font-bold text-slate-900">
                            {stock.name}
                          </span>
                          {stock.isSt ? (
                            <span className="shrink-0 rounded bg-rose-100 px-1 text-[9px] font-bold text-rose-700 leading-4">
                              ST
                            </span>
                          ) : null}
                        </div>
                        <div className="mt-0.5 flex items-center gap-1">
                          <span className="text-[11px] text-slate-500 tabular-nums">
                            {stock.symbol}
                          </span>
                          <span
                            className={cn(
                              "rounded border px-1 text-[9px] leading-3.5 font-medium",
                              getBoardBadgeClass(stock.board)
                            )}
                          >
                            {BOARD_LABELS[stock.board]}
                          </span>
                        </div>
                      </button>
                    </div>
                  </td>

                  {/* 右侧横滑指标列 */}
                  <td
                    onClick={() => onSelectStock(stock)}
                    className={cn(
                      "cursor-pointer px-2.5 py-2.5 text-right text-[13px] font-bold tabular-nums whitespace-nowrap",
                      getPriceColorClass(stock.changePct)
                    )}
                  >
                    {formatPrice(stock.latestPrice)}
                  </td>

                  <td
                    onClick={() => onSelectStock(stock)}
                    className="cursor-pointer px-2.5 py-2.5 text-right whitespace-nowrap"
                  >
                    <span
                      className={cn(
                        "inline-block min-w-[66px] rounded-md px-1.5 py-0.5 text-center text-[12px] font-semibold tabular-nums",
                        getPriceBadgeClass(stock.changePct)
                      )}
                    >
                      {formatPct(stock.changePct)}
                    </span>
                  </td>

                  <td
                    onClick={() => onSelectStock(stock)}
                    className="cursor-pointer px-2.5 py-2.5 text-right text-[12px] font-medium text-slate-700 tabular-nums whitespace-nowrap"
                  >
                    {formatPct(stock.amplitude, false)}
                  </td>

                  <td
                    onClick={() => onSelectStock(stock)}
                    className="cursor-pointer px-2.5 py-2.5 align-middle"
                  >
                    <RangeBar52w stock={stock} compact className="mx-auto" />
                  </td>

                  <td
                    onClick={() => onSelectStock(stock)}
                    className="cursor-pointer px-2.5 py-2.5 text-right text-[12px] text-slate-700 tabular-nums whitespace-nowrap"
                  >
                    {formatAmount(stock.turnoverAmount)}
                  </td>

                  <td
                    onClick={() => onSelectStock(stock)}
                    className="cursor-pointer px-2.5 py-2.5 text-right text-[12px] font-medium text-slate-800 tabular-nums whitespace-nowrap"
                  >
                    {formatMarketCap(stock.marketCap)}
                  </td>

                  <td
                    onClick={() => onSelectStock(stock)}
                    className="cursor-pointer px-2.5 py-2.5 text-right text-[12px] text-slate-700 tabular-nums whitespace-nowrap"
                  >
                    {formatRatio(stock.peTtm)}
                  </td>

                  <td
                    onClick={() => onSelectStock(stock)}
                    className="cursor-pointer px-2.5 py-2.5 text-right text-[12px] text-slate-700 tabular-nums whitespace-nowrap"
                  >
                    {formatPb(stock.pb)}
                  </td>

                  <td
                    onClick={() => onSelectStock(stock)}
                    className="cursor-pointer px-2.5 py-2.5 text-right text-[12px] text-slate-700 tabular-nums whitespace-nowrap"
                  >
                    {formatPct(stock.turnoverRate, false)}
                  </td>

                  <td
                    onClick={() => onSelectStock(stock)}
                    className={cn(
                      "cursor-pointer px-2.5 py-2.5 text-right text-[12px] tabular-nums whitespace-nowrap",
                      stock.dividendYield !== null && stock.dividendYield >= 3.5
                        ? "font-semibold text-amber-700"
                        : "text-slate-700"
                    )}
                  >
                    {formatPct(stock.dividendYield, false)}
                  </td>

                  <td
                    onClick={() => onSelectStock(stock)}
                    className={cn(
                      "cursor-pointer px-2.5 py-2.5 text-right text-[12px] tabular-nums whitespace-nowrap",
                      stock.roe !== null && stock.roe >= 20
                        ? "font-semibold text-red-600"
                        : "text-slate-700"
                    )}
                  >
                    {stock.roe === null ? "--" : `${stock.roe.toFixed(1)}%`}
                  </td>

                  <td
                    onClick={() => onSelectStock(stock)}
                    className="cursor-pointer px-2 py-2 align-middle"
                  >
                    <Sparkline
                      values={stock.sparkline5d}
                      changePct={stock.changePct}
                      width={74}
                      height={26}
                      className="mx-auto"
                    />
                  </td>

                  <td className="px-2 py-2 text-center">
                    <button
                      type="button"
                      onClick={() => onToggleWatchlist(stock.code)}
                      aria-label={isWatched ? `移出自选 ${stock.name}` : `加入自选 ${stock.name}`}
                      className="inline-flex h-7 w-7 items-center justify-center rounded-lg hover:bg-slate-100 active:scale-90"
                    >
                      <Bookmark
                        className={cn(
                          "h-4 w-4",
                          isWatched ? "fill-amber-500 text-amber-500" : "text-slate-400"
                        )}
                      />
                    </button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
