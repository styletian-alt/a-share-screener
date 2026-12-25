"use client";

import React, { useMemo, useRef, useState } from "react";
import Link from "next/link";
import {
  Columns2,
  GalleryHorizontal,
  Plus,
  Search,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import {
  BOARD_LABELS,
  formatAmount,
  formatMarketCap,
  formatPb,
  formatPct,
  formatPrice,
  formatRatio,
  getBoardBadgeClass,
  getPosition52w,
  getPriceBadgeClass,
  getPriceColorClass,
} from "@/lib/data/screener";
import type { StockItem } from "@/lib/data/types";
import { cn } from "@/lib/utils";
import { useAppState } from "./AppStateProvider";
import { RangeBar52w } from "./RangeBar52w";
import { Sparkline } from "./Sparkline";

interface CompareRowDef {
  key: string;
  label: string;
  hint?: string;
  bestRule?: "max" | "min" | "min_positive";
  bestTag?: string;
  getValue: (s: StockItem) => number | null;
  render: (s: StockItem, isBest: boolean) => React.ReactNode;
}

export function CompareView() {
  const {
    stocks,
    compareIds,
    maxCompare,
    toggleCompare,
    clearCompare,
    openStockDetail,
  } = useAppState();

  const [mode, setMode] = useState<"matrix" | "cards">("matrix");
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickerQuery, setPickerQuery] = useState("");
  const [activeCardIndex, setActiveCardIndex] = useState(0);
  const cardTrackRef = useRef<HTMLDivElement | null>(null);

  const selectedStocks = useMemo(() => {
    const map = new Map(stocks.map((s) => [s.code, s]));
    return compareIds.map((id) => map.get(id)).filter((s): s is StockItem => Boolean(s));
  }, [stocks, compareIds]);

  const pickerList = useMemo(() => {
    const q = pickerQuery.trim().toLowerCase();
    return stocks.filter((s) => {
      if (!q) return true;
      return (
        s.symbol.includes(q) ||
        s.code.toLowerCase().includes(q) ||
        s.name.toLowerCase().includes(q) ||
        s.pinyin.toLowerCase().includes(q) ||
        s.industry.toLowerCase().includes(q)
      );
    });
  }, [stocks, pickerQuery]);

  const rows = useMemo<CompareRowDef[]>(
    () => [
      {
        key: "latestPrice",
        label: "最新价",
        getValue: (s) => s.latestPrice,
        render: (s) => (
          <span className={cn("text-sm font-bold tabular-nums", getPriceColorClass(s.changePct))}>
            {formatPrice(s.latestPrice)}
          </span>
        ),
      },
      {
        key: "changePct",
        label: "涨跌幅",
        bestRule: "max",
        bestTag: "最高",
        getValue: (s) => s.changePct,
        render: (s) => (
          <span
            className={cn(
              "inline-block rounded-md px-2 py-0.5 text-xs font-semibold tabular-nums",
              getPriceBadgeClass(s.changePct)
            )}
          >
            {formatPct(s.changePct)}
          </span>
        ),
      },
      {
        key: "amplitude",
        label: "振幅",
        bestRule: "min_positive",
        bestTag: "最稳",
        getValue: (s) => (s.isSuspended ? null : s.amplitude),
        render: (s) => (
          <span className="text-xs font-semibold text-slate-800 tabular-nums">
            {formatPct(s.amplitude, false)}
          </span>
        ),
      },
      {
        key: "pos52w",
        label: "52周区间",
        getValue: (s) => getPosition52w(s),
        render: (s) => <RangeBar52w stock={s} compact className="mx-auto" />,
      },
      {
        key: "high52w",
        label: "52周最高",
        getValue: (s) => s.high52w,
        render: (s) => (
          <span className="text-xs text-slate-700 tabular-nums">{formatPrice(s.high52w)}</span>
        ),
      },
      {
        key: "low52w",
        label: "52周最低",
        getValue: (s) => s.low52w,
        render: (s) => (
          <span className="text-xs text-slate-700 tabular-nums">{formatPrice(s.low52w)}</span>
        ),
      },
      {
        key: "marketCap",
        label: "总市值",
        bestRule: "max",
        bestTag: "最大",
        getValue: (s) => s.marketCap,
        render: (s) => (
          <span className="text-xs font-semibold text-slate-900 tabular-nums">
            {formatMarketCap(s.marketCap)}
          </span>
        ),
      },
      {
        key: "turnoverAmount",
        label: "成交额",
        bestRule: "max",
        bestTag: "最活跃",
        getValue: (s) => s.turnoverAmount,
        render: (s) => (
          <span className="text-xs text-slate-800 tabular-nums">
            {formatAmount(s.turnoverAmount)}
          </span>
        ),
      },
      {
        key: "peTtm",
        label: "PE(TTM)",
        bestRule: "min_positive",
        bestTag: "最低",
        getValue: (s) => s.peTtm,
        render: (s) => (
          <span className="text-xs font-semibold text-slate-900 tabular-nums">
            {formatRatio(s.peTtm)}
          </span>
        ),
      },
      {
        key: "pb",
        label: "PB市净率",
        bestRule: "min_positive",
        bestTag: "最低",
        getValue: (s) => s.pb,
        render: (s) => (
          <span className="text-xs text-slate-800 tabular-nums">{formatPb(s.pb)}</span>
        ),
      },
      {
        key: "turnoverRate",
        label: "换手率",
        getValue: (s) => s.turnoverRate,
        render: (s) => (
          <span className="text-xs text-slate-800 tabular-nums">
            {formatPct(s.turnoverRate, false)}
          </span>
        ),
      },
      {
        key: "dividendYield",
        label: "股息率",
        bestRule: "max",
        bestTag: "最高",
        getValue: (s) => s.dividendYield,
        render: (s) => (
          <span className="text-xs font-semibold text-amber-700 tabular-nums">
            {formatPct(s.dividendYield, false)}
          </span>
        ),
      },
      {
        key: "roe",
        label: "ROE",
        bestRule: "max",
        bestTag: "最高",
        getValue: (s) => s.roe,
        render: (s) => (
          <span className="text-xs font-semibold text-slate-900 tabular-nums">
            {s.roe === null ? "--" : `${s.roe.toFixed(1)}%`}
          </span>
        ),
      },
      {
        key: "spark",
        label: "近5日",
        getValue: () => null,
        render: (s) => (
          <Sparkline
            values={s.sparkline5d}
            changePct={s.changePct}
            width={82}
            height={28}
            className="mx-auto"
          />
        ),
      },
    ],
    []
  );

  const computeBestCode = (row: CompareRowDef): string | null => {
    if (!row.bestRule || selectedStocks.length < 2) return null;
    let bestCode: string | null = null;
    let bestVal: number | null = null;

    for (const s of selectedStocks) {
      const val = row.getValue(s);
      if (val === null || !Number.isFinite(val)) continue;
      if (row.bestRule === "min_positive" && val <= 0) continue;

      if (bestVal === null) {
        bestVal = val;
        bestCode = s.code;
        continue;
      }

      if (row.bestRule === "max" && val > bestVal) {
        bestVal = val;
        bestCode = s.code;
      } else if ((row.bestRule === "min" || row.bestRule === "min_positive") && val < bestVal) {
        bestVal = val;
        bestCode = s.code;
      }
    }

    return bestCode;
  };

  const handleCardScroll = () => {
    const el = cardTrackRef.current;
    if (!el || selectedStocks.length === 0) return;
    const firstCard = el.firstElementChild as HTMLElement | null;
    const step = firstCard ? firstCard.offsetWidth + 12 : el.clientWidth * 0.85;
    if (step <= 0) return;
    const idx = Math.round(el.scrollLeft / step);
    setActiveCardIndex(Math.max(0, Math.min(selectedStocks.length - 1, idx)));
  };

  return (
    <div className="px-3 pt-3 sm:px-4 md:px-6 md:pt-4 space-y-3">
      {/* 顶部控制栏 */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 className="text-lg font-bold text-slate-900">左右滑动 PK 对比</h1>
          <p className="text-xs text-slate-500">
            最多同时对比 {maxCompare} 只标的，自动高亮每项相对优势值
          </p>
        </div>

        <div className="flex items-center gap-2">
          <div className="flex items-center rounded-xl border border-[var(--border-subtle)] bg-white p-0.5 shadow-xs">
            <button
              type="button"
              onClick={() => setMode("matrix")}
              className={cn(
                "inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-xs font-semibold transition",
                mode === "matrix" ? "bg-[var(--brand)] text-white" : "text-slate-600"
              )}
            >
              <Columns2 className="h-3.5 w-3.5" />
              矩阵
            </button>
            <button
              type="button"
              onClick={() => setMode("cards")}
              className={cn(
                "inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-xs font-semibold transition",
                mode === "cards" ? "bg-[var(--brand)] text-white" : "text-slate-600"
              )}
            >
              <GalleryHorizontal className="h-3.5 w-3.5" />
              滑卡
            </button>
          </div>
        </div>
      </div>

      {/* 已选标的胶囊栏 */}
      <div className="flex items-center gap-2 overflow-x-auto no-scrollbar pb-0.5">
        {selectedStocks.map((s) => (
          <span
            key={s.code}
            className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-blue-200 bg-white pl-3 pr-1.5 py-1 text-xs font-semibold text-slate-800 shadow-xs"
          >
            <button type="button" onClick={() => openStockDetail(s)} className="hover:text-[var(--brand)]">
              {s.name}
            </button>
            <button
              type="button"
              onClick={() => toggleCompare(s.code)}
              aria-label={`移除 ${s.name}`}
              className="flex h-4 w-4 items-center justify-center rounded-full bg-slate-100 text-slate-500 hover:bg-slate-200"
            >
              <X className="h-3 w-3" />
            </button>
          </span>
        ))}

        {selectedStocks.length < maxCompare ? (
          <button
            type="button"
            onClick={() => setPickerOpen(true)}
            className="inline-flex shrink-0 items-center gap-1 rounded-full border border-dashed border-[var(--brand)] bg-[var(--brand-soft)] px-3 py-1 text-xs font-semibold text-[var(--brand)] active:scale-95"
          >
            <Plus className="h-3.5 w-3.5" />
            添加对比 ({selectedStocks.length}/{maxCompare})
          </button>
        ) : null}

        {selectedStocks.length > 0 ? (
          <button
            type="button"
            onClick={clearCompare}
            className="inline-flex shrink-0 items-center gap-1 rounded-full px-2.5 py-1 text-xs text-slate-500 hover:bg-white hover:text-rose-600"
          >
            <Trash2 className="h-3.5 w-3.5" />
            清空
          </button>
        ) : null}
      </div>

      {/* 空状态 */}
      {selectedStocks.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-[var(--border-strong)] bg-white px-6 py-14 text-center">
          <Columns2 className="mx-auto h-9 w-9 text-slate-300" />
          <h2 className="mt-3 text-sm font-bold text-slate-800">还没有选择对比标的</h2>
          <p className="mt-1 text-xs text-slate-500">
            点击上方“添加对比”或回到选股看板勾选 2～5 只股票开始左右滑动 PK
          </p>
          <div className="mt-4 flex items-center justify-center gap-2">
            <button
              type="button"
              onClick={() => setPickerOpen(true)}
              className="inline-flex h-9 items-center gap-1 rounded-xl bg-[var(--brand)] px-4 text-xs font-semibold text-white"
            >
              <Plus className="h-4 w-4" />
              立即挑选
            </button>
            <Link
              href="/"
              className="inline-flex h-9 items-center rounded-xl border border-[var(--border-strong)] bg-white px-4 text-xs font-semibold text-slate-700"
            >
              返回看板
            </Link>
          </div>
        </div>
      ) : mode === "matrix" ? (
        /* ---------- 模式 1：冻结指标列 + 右侧股票横滑矩阵 ---------- */
        <div className="overflow-hidden rounded-2xl border border-[var(--border-subtle)] bg-white shadow-xs">
          <div className="flex items-center justify-between border-b border-[var(--border-subtle)] bg-slate-50/70 px-3 py-1.5 text-[11px] text-slate-500">
            <span className="inline-flex items-center gap-1">
              <Sparkles className="h-3.5 w-3.5 text-amber-500" />
              蓝底角标为该行相对优势值
            </span>
            <span className="font-medium text-[var(--brand)] md:hidden">← 左右滑动 →</span>
          </div>

          <div className="overflow-x-auto">
            <table className="w-max min-w-full border-collapse">
              <thead>
                <tr className="border-b border-[var(--border-subtle)] bg-slate-50">
                  <th className="sticky left-0 z-20 w-[96px] min-w-[96px] bg-slate-50 px-3 py-3 text-left text-xs font-bold text-slate-600 sticky-col-shadow sm:w-[116px]">
                    对比指标
                  </th>
                  {selectedStocks.map((s) => (
                    <th
                      key={s.code}
                      className="w-[132px] min-w-[132px] px-3 py-3 text-center align-top sm:w-[152px]"
                    >
                      <button
                        type="button"
                        onClick={() => openStockDetail(s)}
                        className="group inline-flex flex-col items-center"
                      >
                        <span className="text-[13px] font-bold text-slate-900 group-hover:text-[var(--brand)]">
                          {s.name}
                        </span>
                        <span className="mt-0.5 flex items-center gap-1">
                          <span className="text-[10px] font-normal text-slate-500 tabular-nums">
                            {s.symbol}
                          </span>
                          <span
                            className={cn(
                              "rounded border px-1 text-[9px] font-medium leading-3.5",
                              getBoardBadgeClass(s.board)
                            )}
                          >
                            {BOARD_LABELS[s.board]}
                          </span>
                        </span>
                      </button>
                    </th>
                  ))}
                </tr>
              </thead>

              <tbody className="divide-y divide-[var(--border-subtle)]">
                {rows.map((row) => {
                  const bestCode = computeBestCode(row);
                  return (
                    <tr key={row.key} className="bg-white">
                      <td className="sticky left-0 z-10 bg-white px-3 py-3 text-xs font-semibold text-slate-600 sticky-col-shadow">
                        {row.label}
                      </td>
                      {selectedStocks.map((s) => {
                        const isBest = bestCode === s.code;
                        return (
                          <td
                            key={s.code}
                            className={cn(
                              "px-2.5 py-3 text-center align-middle transition-colors",
                              isBest ? "bg-blue-50/75" : ""
                            )}
                          >
                            <div className="flex flex-col items-center gap-1">
                              {row.render(s, isBest)}
                              {isBest && row.bestTag ? (
                                <span className="rounded-full bg-[var(--brand)] px-1.5 py-0 text-[9px] font-semibold leading-4 text-white">
                                  {row.bestTag}
                                </span>
                              ) : null}
                            </div>
                          </td>
                        );
                      })}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      ) : (
        /* ---------- 模式 2：手指左右滑屏卡片 PK ---------- */
        <div className="space-y-3">
          <div
            ref={cardTrackRef}
            onScroll={handleCardScroll}
            className="flex snap-x snap-mandatory gap-3 overflow-x-auto no-scrollbar px-1 pb-2"
          >
            {selectedStocks.map((s, idx) => (
              <article
                key={s.code}
                className="w-[86vw] max-w-[380px] shrink-0 snap-center rounded-2xl border border-[var(--border-subtle)] bg-white p-4 shadow-sm"
              >
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <div className="flex items-center gap-1.5">
                      <span className="rounded-full bg-slate-100 px-1.5 py-0.5 text-[10px] font-bold text-slate-500 tabular-nums">
                        #{idx + 1}
                      </span>
                      <h2 className="text-base font-bold text-slate-900">{s.name}</h2>
                      <span
                        className={cn(
                          "rounded border px-1.5 py-0.5 text-[10px] font-medium leading-none",
                          getBoardBadgeClass(s.board)
                        )}
                      >
                        {BOARD_LABELS[s.board]}
                      </span>
                    </div>
                    <p className="mt-0.5 text-xs text-slate-500 tabular-nums">
                      {s.code} · {s.industry}
                    </p>
                  </div>

                  <button
                    type="button"
                    onClick={() => toggleCompare(s.code)}
                    aria-label={`移除 ${s.name}`}
                    className="rounded-full bg-slate-100 p-1.5 text-slate-500 hover:bg-slate-200"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>

                <div className="mt-4 flex items-center justify-between gap-3 rounded-xl bg-slate-50 p-3">
                  <div>
                    <div
                      className={cn(
                        "text-3xl font-bold leading-none tabular-nums",
                        getPriceColorClass(s.changePct)
                      )}
                    >
                      {formatPrice(s.latestPrice)}
                    </div>
                    <span
                      className={cn(
                        "mt-2 inline-block rounded-md px-2 py-0.5 text-xs font-semibold tabular-nums",
                        getPriceBadgeClass(s.changePct)
                      )}
                    >
                      {formatPct(s.changePct)}
                    </span>
                  </div>
                  <Sparkline
                    values={s.sparkline5d}
                    changePct={s.changePct}
                    width={116}
                    height={46}
                    showEndDot
                  />
                </div>

                <div className="mt-3 rounded-xl border border-[var(--border-subtle)] p-3">
                  <RangeBar52w stock={s} />
                </div>

                <div className="mt-3 grid grid-cols-2 gap-2 text-xs">
                  <CardMetric label="振幅" value={formatPct(s.amplitude, false)} />
                  <CardMetric label="换手率" value={formatPct(s.turnoverRate, false)} />
                  <CardMetric label="总市值" value={formatMarketCap(s.marketCap)} />
                  <CardMetric label="成交额" value={formatAmount(s.turnoverAmount)} />
                  <CardMetric label="PE (TTM)" value={formatRatio(s.peTtm)} />
                  <CardMetric label="PB 市净率" value={formatPb(s.pb)} />
                  <CardMetric label="股息率" value={formatPct(s.dividendYield, false)} />
                  <CardMetric
                    label="ROE"
                    value={s.roe === null ? "--" : `${s.roe.toFixed(1)}%`}
                  />
                </div>

                <button
                  type="button"
                  onClick={() => openStockDetail(s)}
                  className="mt-3 h-9 w-full rounded-xl border border-[var(--border-strong)] text-xs font-semibold text-slate-700 hover:bg-slate-50"
                >
                  查看完整指标详情
                </button>
              </article>
            ))}
          </div>

          {/* 滑卡页码指示点 */}
          {selectedStocks.length > 1 ? (
            <div className="flex items-center justify-center gap-1.5">
              {selectedStocks.map((s, idx) => (
                <span
                  key={s.code}
                  className={cn(
                    "h-1.5 rounded-full transition-all",
                    idx === activeCardIndex ? "w-5 bg-[var(--brand)]" : "w-1.5 bg-slate-300"
                  )}
                />
              ))}
            </div>
          ) : null}
        </div>
      )}

      {/* 添加股票选择弹窗 */}
      {pickerOpen ? (
        <div
          className="fixed inset-0 z-50 flex items-end justify-center bg-slate-900/45 backdrop-blur-[2px] md:items-center md:p-4"
          onClick={() => setPickerOpen(false)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label="选择股票加入对比"
            onClick={(e) => e.stopPropagation()}
            className="animate-sheet-up flex max-h-[82dvh] w-full flex-col overflow-hidden rounded-t-2xl bg-white shadow-2xl md:max-w-md md:rounded-2xl"
          >
            <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-4 py-3">
              <h2 className="text-sm font-bold text-slate-900">
                添加对比标的（{compareIds.length}/{maxCompare}）
              </h2>
              <button
                type="button"
                onClick={() => setPickerOpen(false)}
                className="flex h-7 w-7 items-center justify-center rounded-full bg-slate-100 text-slate-600"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="border-b border-[var(--border-subtle)] px-4 py-2.5">
              <div className="relative">
                <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
                <input
                  type="search"
                  value={pickerQuery}
                  onChange={(e) => setPickerQuery(e.target.value)}
                  placeholder="搜代码 / 名称 / 拼音"
                  className="h-9 w-full rounded-lg border border-[var(--border-strong)] pl-9 pr-3 text-xs focus:border-[var(--brand)] focus:outline-none"
                />
              </div>
            </div>

            <div className="overflow-y-auto divide-y divide-[var(--border-subtle)]">
              {pickerList.map((s) => {
                const picked = compareIds.includes(s.code);
                return (
                  <button
                    key={s.code}
                    type="button"
                    onClick={() => toggleCompare(s.code)}
                    className="flex w-full items-center justify-between gap-2 px-4 py-2.5 text-left hover:bg-slate-50"
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <span className="text-sm font-semibold text-slate-900">{s.name}</span>
                        <span
                          className={cn(
                            "rounded border px-1 text-[9px] font-medium leading-4",
                            getBoardBadgeClass(s.board)
                          )}
                        >
                          {BOARD_LABELS[s.board]}
                        </span>
                        {s.isSt ? (
                          <span className="rounded bg-rose-100 px-1 text-[9px] font-bold text-rose-700">
                            ST
                          </span>
                        ) : null}
                      </div>
                      <div className="text-[11px] text-slate-500 tabular-nums">
                        {s.code} · {s.industry}
                      </div>
                    </div>

                    <div className="flex items-center gap-2 shrink-0">
                      <span
                        className={cn(
                          "text-xs font-semibold tabular-nums",
                          getPriceColorClass(s.changePct)
                        )}
                      >
                        {formatPct(s.changePct)}
                      </span>
                      <span
                        className={cn(
                          "rounded-lg px-2.5 py-1 text-[11px] font-semibold",
                          picked
                            ? "bg-blue-50 text-[var(--brand)] border border-blue-200"
                            : "bg-slate-900 text-white"
                        )}
                      >
                        {picked ? "已选" : "选择"}
                      </span>
                    </div>
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}

function CardMetric({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-center justify-between rounded-lg bg-slate-50 px-2.5 py-2">
      <span className="text-slate-500">{label}</span>
      <span className="font-semibold text-slate-900 tabular-nums">{value}</span>
    </div>
  );
}
