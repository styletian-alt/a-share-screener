"use client";

import React from "react";
import { Bookmark, Check, Plus } from "lucide-react";
import {
  BOARD_LABELS,
  formatMarketCap,
  formatPb,
  formatPct,
  formatPrice,
  formatRatio,
  getBoardBadgeClass,
  getPriceBadgeClass,
  getPriceColorClass,
} from "@/lib/data/screener";
import type { StockItem } from "@/lib/data/types";
import { cn } from "@/lib/utils";
import { RangeBar52w } from "./RangeBar52w";
import { Sparkline } from "./Sparkline";

interface StockCardListProps {
  stocks: StockItem[];
  compareIds: string[];
  watchlistIds: string[];
  onToggleCompare: (code: string) => void;
  onToggleWatchlist: (code: string) => void;
  onSelectStock: (stock: StockItem) => void;
}

export function StockCardList({
  stocks,
  compareIds,
  watchlistIds,
  onToggleCompare,
  onToggleWatchlist,
  onSelectStock,
}: StockCardListProps) {
  return (
    <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
      {stocks.map((stock) => {
        const isCompared = compareIds.includes(stock.code);
        const isWatched = watchlistIds.includes(stock.code);

        return (
          <article
            key={stock.code}
            className="rounded-2xl border border-[var(--border-subtle)] bg-white p-3.5 shadow-xs transition hover:border-[var(--border-strong)]"
          >
            <div
              role="button"
              tabIndex={0}
              onClick={() => onSelectStock(stock)}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") onSelectStock(stock);
              }}
              className="cursor-pointer"
            >
              {/* 顶部名称与报价 */}
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5">
                    <h3 className="truncate text-[15px] font-bold text-slate-900">
                      {stock.name}
                    </h3>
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

                <div className="text-right shrink-0">
                  <div
                    className={cn(
                      "text-lg font-bold leading-none tabular-nums",
                      getPriceColorClass(stock.changePct)
                    )}
                  >
                    {formatPrice(stock.latestPrice)}
                  </div>
                  <span
                    className={cn(
                      "mt-1 inline-block rounded px-1.5 py-0.5 text-[11px] font-semibold leading-none tabular-nums",
                      getPriceBadgeClass(stock.changePct)
                    )}
                  >
                    {formatPct(stock.changePct)}
                  </span>
                </div>
              </div>

              {/* 52周区间 + 迷你走势 */}
              <div className="mt-3 flex items-center gap-3 rounded-xl bg-slate-50/80 px-2.5 py-2">
                <div className="flex-1 min-w-0">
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

              {/* 核心指标四宫格 */}
              <div className="mt-3 grid grid-cols-4 gap-1.5 text-center">
                <MetricMini label="振幅" value={formatPct(stock.amplitude, false)} />
                <MetricMini label="市值" value={formatMarketCap(stock.marketCap)} />
                <MetricMini label="PE/PB" value={`${formatRatio(stock.peTtm)}/${formatPb(stock.pb)}`} />
                <MetricMini
                  label="股息/ROE"
                  value={`${stock.dividendYield === null ? "--" : `${stock.dividendYield.toFixed(1)}%`}/${stock.roe === null ? "--" : `${stock.roe.toFixed(0)}%`}`}
                />
              </div>
            </div>

            {/* 底部单手操作栏 */}
            <div className="mt-3 flex items-center gap-2 border-t border-[var(--border-subtle)] pt-2.5">
              <button
                type="button"
                onClick={() => onToggleWatchlist(stock.code)}
                className={cn(
                  "inline-flex h-8 flex-1 items-center justify-center gap-1 rounded-lg border text-xs font-medium transition active:scale-95",
                  isWatched
                    ? "border-amber-200 bg-amber-50 text-amber-800"
                    : "border-[var(--border-subtle)] bg-white text-slate-700"
                )}
              >
                <Bookmark
                  className={cn("h-3.5 w-3.5", isWatched ? "fill-amber-500 text-amber-500" : "")}
                />
                {isWatched ? "已自选" : "自选"}
              </button>
              <button
                type="button"
                onClick={() => onToggleCompare(stock.code)}
                className={cn(
                  "inline-flex h-8 flex-1 items-center justify-center gap-1 rounded-lg text-xs font-semibold transition active:scale-95",
                  isCompared
                    ? "border border-blue-200 bg-blue-50 text-[var(--brand)]"
                    : "bg-[var(--brand)] text-white"
                )}
              >
                {isCompared ? <Check className="h-3.5 w-3.5" /> : <Plus className="h-3.5 w-3.5" />}
                {isCompared ? "已在对比" : "加入对比"}
              </button>
            </div>
          </article>
        );
      })}
    </div>
  );
}

function MetricMini({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-lg bg-slate-50/70 px-1 py-1.5">
      <div className="text-[10px] text-slate-500">{label}</div>
      <div className="mt-0.5 truncate text-[11px] font-semibold text-slate-900 tabular-nums">
        {value}
      </div>
    </div>
  );
}
