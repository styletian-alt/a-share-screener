"use client";

import React, { useMemo, useState } from "react";
import Link from "next/link";
import {
  ArrowRight,
  Bookmark,
  Check,
  Cloud,
  Plus,
  Trash2,
} from "lucide-react";
import {
  BOARD_LABELS,
  SORT_FIELD_LABELS,
  formatMarketCap,
  formatPct,
  formatPrice,
  getBoardBadgeClass,
  getPriceBadgeClass,
  getPriceColorClass,
} from "@/lib/data/screener";
import { serializeScreenParams } from "@/lib/data/url-params";
import { cn } from "@/lib/utils";
import { useAppState } from "./AppStateProvider";
import { RangeBar52w } from "./RangeBar52w";
import { Sparkline } from "./Sparkline";

export function WatchlistView() {
  const {
    stocks,
    watchlistIds,
    compareIds,
    savedStrategies,
    toggleWatchlist,
    toggleCompare,
    deleteStrategy,
    openStockDetail,
    openSettings,
  } = useAppState();

  const [tab, setTab] = useState<"stocks" | "strategies">("stocks");

  const watchedStocks = useMemo(() => {
    const map = new Map(stocks.map((s) => [s.code, s]));
    return watchlistIds.map((id) => map.get(id)).filter((s): s is NonNullable<typeof s> => Boolean(s));
  }, [stocks, watchlistIds]);

  return (
    <div className="px-3 pt-3 sm:px-4 md:px-6 md:pt-4 space-y-3">
      {/* 云同步预留提示 */}
      <button
        type="button"
        onClick={openSettings}
        className="flex w-full items-center justify-between gap-2 rounded-2xl border border-blue-200/80 bg-blue-50/70 px-3.5 py-2.5 text-left"
      >
        <div className="flex items-start gap-2.5 min-w-0">
          <Cloud className="mt-0.5 h-4 w-4 shrink-0 text-[var(--brand)]" />
          <div className="min-w-0">
            <div className="text-xs font-bold text-slate-900">
              当前保存在本机浏览器（无库模式）
            </div>
            <div className="text-[11px] text-slate-600 truncate">
              已预留 Supabase 表结构与适配层，后续配置环境变量即可多端云同步
            </div>
          </div>
        </div>
        <span className="shrink-0 text-[11px] font-semibold text-[var(--brand)]">查看状态</span>
      </button>

      {/* 分段切换 */}
      <div className="grid grid-cols-2 gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-white p-1 shadow-xs">
        <button
          type="button"
          onClick={() => setTab("stocks")}
          className={cn(
            "rounded-lg py-2 text-xs font-bold transition",
            tab === "stocks" ? "bg-[var(--brand)] text-white" : "text-slate-600 hover:bg-slate-50"
          )}
        >
          我的自选（{watchedStocks.length}）
        </button>
        <button
          type="button"
          onClick={() => setTab("strategies")}
          className={cn(
            "rounded-lg py-2 text-xs font-bold transition",
            tab === "strategies" ? "bg-[var(--brand)] text-white" : "text-slate-600 hover:bg-slate-50"
          )}
        >
          常用策略（{savedStrategies.length}）
        </button>
      </div>

      {tab === "stocks" ? (
        watchedStocks.length === 0 ? (
          <div className="rounded-2xl border border-dashed border-[var(--border-strong)] bg-white px-6 py-14 text-center">
            <Bookmark className="mx-auto h-9 w-9 text-slate-300" />
            <p className="mt-3 text-sm font-bold text-slate-800">自选股还是空的</p>
            <p className="mt-1 text-xs text-slate-500">在选股看板点击书签图标即可收藏关注标的</p>
            <Link
              href="/"
              className="mt-4 inline-flex h-9 items-center gap-1 rounded-xl bg-[var(--brand)] px-4 text-xs font-semibold text-white"
            >
              去选股看板逛逛
              <ArrowRight className="h-3.5 w-3.5" />
            </Link>
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
            {watchedStocks.map((s) => {
              const isCompared = compareIds.includes(s.code);
              return (
                <article
                  key={s.code}
                  className="rounded-2xl border border-[var(--border-subtle)] bg-white p-3.5 shadow-xs"
                >
                  <div
                    role="button"
                    tabIndex={0}
                    onClick={() => openStockDetail(s)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") openStockDetail(s);
                    }}
                    className="cursor-pointer"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <div className="flex items-center gap-1.5">
                          <h3 className="text-[15px] font-bold text-slate-900">{s.name}</h3>
                          <span
                            className={cn(
                              "rounded border px-1 py-0.5 text-[10px] font-medium leading-none",
                              getBoardBadgeClass(s.board)
                            )}
                          >
                            {BOARD_LABELS[s.board]}
                          </span>
                        </div>
                        <p className="mt-0.5 text-[11px] text-slate-500 tabular-nums">
                          {s.symbol} · {s.industry} · 市值 {formatMarketCap(s.marketCap)}
                        </p>
                      </div>

                      <div className="text-right">
                        <div
                          className={cn(
                            "text-lg font-bold leading-none tabular-nums",
                            getPriceColorClass(s.changePct)
                          )}
                        >
                          {formatPrice(s.latestPrice)}
                        </div>
                        <span
                          className={cn(
                            "mt-1 inline-block rounded px-1.5 py-0.5 text-[11px] font-semibold leading-none tabular-nums",
                            getPriceBadgeClass(s.changePct)
                          )}
                        >
                          {formatPct(s.changePct)}
                        </span>
                      </div>
                    </div>

                    <div className="mt-3 flex items-center gap-3 rounded-xl bg-slate-50 px-2.5 py-2">
                      <RangeBar52w stock={s} className="flex-1" />
                      <Sparkline
                        values={s.sparkline5d}
                        changePct={s.changePct}
                        width={64}
                        height={26}
                      />
                    </div>
                  </div>

                  <div className="mt-2.5 flex items-center justify-between gap-2 border-t border-[var(--border-subtle)] pt-2.5 text-xs">
                    <span className="text-slate-500 tabular-nums">
                      振幅 {formatPct(s.amplitude, false)}
                    </span>
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => toggleWatchlist(s.code)}
                        className="inline-flex h-7 items-center gap-1 rounded-lg border border-slate-200 px-2 text-slate-500 hover:bg-slate-50 hover:text-rose-600"
                      >
                        <Trash2 className="h-3 w-3" />
                        移除
                      </button>
                      <button
                        type="button"
                        onClick={() => toggleCompare(s.code)}
                        className={cn(
                          "inline-flex h-7 items-center gap-1 rounded-lg px-2.5 font-semibold",
                          isCompared
                            ? "border border-blue-200 bg-blue-50 text-[var(--brand)]"
                            : "bg-[var(--brand)] text-white"
                        )}
                      >
                        {isCompared ? <Check className="h-3 w-3" /> : <Plus className="h-3 w-3" />}
                        {isCompared ? "对比中" : "加对比"}
                      </button>
                    </div>
                  </div>
                </article>
              );
            })}
          </div>
        )
      ) : savedStrategies.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-[var(--border-strong)] bg-white px-6 py-14 text-center">
          <p className="text-sm font-bold text-slate-800">还没有保存的自定义策略</p>
          <p className="mt-1 text-xs text-slate-500">
            在选股看板打开「筛选」抽屉，组合好指标后点底部“将当前筛选保存为常用策略”即可在这里一键调用
          </p>
          <Link
            href="/"
            className="mt-4 inline-flex h-9 items-center gap-1 rounded-xl bg-[var(--brand)] px-4 text-xs font-semibold text-white"
          >
            前往配置筛选策略
            <ArrowRight className="h-3.5 w-3.5" />
          </Link>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
          {savedStrategies.map((strategy) => {
            const qs = serializeScreenParams(strategy.filters, strategy.sort);
            const href = qs ? `/?${qs}` : "/";
            const tags: string[] = [];
            if (strategy.filters.excludeSt) tags.push("剔除ST");
            if (strategy.filters.excludeBse) tags.push("剔除北交所");
            if (strategy.filters.boards.length > 0) {
              tags.push(strategy.filters.boards.map((b) => BOARD_LABELS[b]).join("/"));
            }
            if (strategy.filters.industry) tags.push(strategy.filters.industry);
            if (strategy.filters.peTtm.max !== null) tags.push(`PE≤${strategy.filters.peTtm.max}`);
            if (strategy.filters.dividendYield.min !== null) {
              tags.push(`股息≥${strategy.filters.dividendYield.min}%`);
            }
            if (strategy.filters.amplitude.max !== null) {
              tags.push(`振幅≤${strategy.filters.amplitude.max}%`);
            }
            if (strategy.filters.pos52w.min !== null) {
              tags.push(`52周≥${strategy.filters.pos52w.min}%`);
            }

            return (
              <article
                key={strategy.id}
                className="flex flex-col justify-between gap-3 rounded-2xl border border-[var(--border-subtle)] bg-white p-3.5 shadow-xs"
              >
                <div>
                  <div className="flex items-start justify-between gap-2">
                    <h3 className="text-sm font-bold text-slate-900">{strategy.name}</h3>
                    <span className="shrink-0 text-[10px] text-slate-500">
                      按 {SORT_FIELD_LABELS[strategy.sort.field]}
                      {strategy.sort.dir === "desc" ? "↓" : "↑"}
                    </span>
                  </div>
                  <div className="mt-2 flex flex-wrap gap-1.5">
                    {tags.length > 0 ? (
                      tags.map((t) => (
                        <span
                          key={t}
                          className="rounded-md bg-slate-100 px-2 py-0.5 text-[10px] font-medium text-slate-600"
                        >
                          {t}
                        </span>
                      ))
                    ) : (
                      <span className="text-[11px] text-slate-400">通用筛选方案</span>
                    )}
                  </div>
                </div>

                <div className="flex items-center justify-between gap-2 border-t border-[var(--border-subtle)] pt-2.5">
                  <button
                    type="button"
                    onClick={() => deleteStrategy(strategy.id)}
                    className="inline-flex h-8 items-center gap-1 rounded-lg px-2 text-xs text-slate-500 hover:bg-slate-100 hover:text-rose-600"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    删除
                  </button>
                  <Link
                    href={href}
                    className="inline-flex h-8 items-center gap-1 rounded-lg bg-[var(--brand)] px-3 text-xs font-semibold text-white hover:bg-[var(--brand-hover)]"
                  >
                    应用到看板
                    <ArrowRight className="h-3.5 w-3.5" />
                  </Link>
                </div>
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}
