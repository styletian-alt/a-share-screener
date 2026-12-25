"use client";

import React from "react";
import { formatPrice, getPosition52w } from "@/lib/data/screener";
import type { StockItem } from "@/lib/data/types";
import { cn } from "@/lib/utils";

interface RangeBar52wProps {
  stock: StockItem;
  compact?: boolean;
  className?: string;
}

export function RangeBar52w({ stock, compact = false, className }: RangeBar52wProps) {
  const pct = getPosition52w(stock);

  if (pct === null || stock.high52w === null || stock.low52w === null) {
    return (
      <div className={cn(compact ? "w-24 text-center" : "w-full", className)}>
        <div className="flex items-center justify-between text-[10px] text-slate-400 mb-1">
          <span>52周</span>
          <span>待拉取</span>
        </div>
        <div className={cn("w-full rounded-full bg-slate-200/80", compact ? "h-1.5" : "h-2")} />
      </div>
    );
  }

  const dotColor =
    pct >= 75
      ? "bg-red-600 ring-red-100"
      : pct <= 25
      ? "bg-emerald-600 ring-emerald-100"
      : "bg-blue-700 ring-blue-100";

  if (compact) {
    return (
      <div className={cn("w-24", className)}>
        <div className="flex items-center justify-between text-[10px] leading-none text-slate-500 tabular-nums mb-1">
          <span>{formatPrice(stock.low52w)}</span>
          <span>{formatPrice(stock.high52w)}</span>
        </div>
        <div className="relative h-1.5 w-full rounded-full bg-slate-200">
          <div
            className="h-full rounded-full bg-slate-400/50"
            style={{ width: `${pct}%` }}
          />
          <span
            className={cn(
              "absolute top-1/2 h-2.5 w-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full ring-2",
              dotColor
            )}
            style={{ left: `${pct}%` }}
          />
        </div>
      </div>
    );
  }

  return (
    <div className={cn("w-full", className)}>
      <div className="flex items-center justify-between text-xs text-slate-600 tabular-nums mb-1.5">
        <span>低 {formatPrice(stock.low52w)}</span>
        <span className="font-medium text-slate-800">52周分位 {pct.toFixed(0)}%</span>
        <span>高 {formatPrice(stock.high52w)}</span>
      </div>
      <div className="relative h-2 w-full rounded-full bg-slate-200">
        <div
          className="h-full rounded-full bg-gradient-to-r from-emerald-500 via-blue-500 to-red-500 opacity-75"
          style={{ width: `${pct}%` }}
        />
        <span
          className={cn(
            "absolute top-1/2 h-3.5 w-3.5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white shadow ring-2",
            dotColor
          )}
          style={{ left: `${pct}%` }}
        />
      </div>
    </div>
  );
}
