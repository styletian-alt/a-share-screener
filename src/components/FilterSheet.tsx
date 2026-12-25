"use client";

import React, { useState } from "react";
import { BookmarkPlus, RotateCcw, X } from "lucide-react";
import {
  ALL_BOARDS,
  BOARD_FULL_LABELS,
  DEFAULT_FILTERS,
} from "@/lib/data/screener";
import type { BoardType, FilterState, RangeFilter } from "@/lib/data/types";
import { cn } from "@/lib/utils";

interface FilterSheetProps {
  open: boolean;
  onClose: () => void;
  filters: FilterState;
  industries: string[];
  matchedCount: number;
  onChange: (next: FilterState) => void;
  onReset: () => void;
  onSaveStrategy: (name: string) => void;
}

const RANGE_FIELDS: Array<{
  key: keyof Pick<
    FilterState,
    | "marketCap"
    | "changePct"
    | "amplitude"
    | "pos52w"
    | "peTtm"
    | "pb"
    | "turnoverRate"
    | "dividendYield"
    | "roe"
  >;
  label: string;
  unit: string;
  placeholderMin: string;
  placeholderMax: string;
}> = [
  { key: "marketCap", label: "总市值", unit: "亿元", placeholderMin: "最小", placeholderMax: "最大" },
  { key: "changePct", label: "涨跌幅", unit: "%", placeholderMin: "如 -3", placeholderMax: "如 5" },
  { key: "amplitude", label: "振幅", unit: "%", placeholderMin: "如 0", placeholderMax: "如 4" },
  { key: "pos52w", label: "52周位置分位", unit: "%", placeholderMin: "0", placeholderMax: "100" },
  { key: "peTtm", label: "市盈率 PE(TTM)", unit: "倍", placeholderMin: "0", placeholderMax: "30" },
  { key: "pb", label: "市净率 PB", unit: "倍", placeholderMin: "0", placeholderMax: "5" },
  { key: "turnoverRate", label: "换手率", unit: "%", placeholderMin: "如 1", placeholderMax: "如 10" },
  { key: "dividendYield", label: "股息率", unit: "%", placeholderMin: "如 3", placeholderMax: "不限" },
  { key: "roe", label: "净资产收益率 ROE", unit: "%", placeholderMin: "如 12", placeholderMax: "不限" },
];

export function FilterSheet({
  open,
  onClose,
  filters,
  industries,
  matchedCount,
  onChange,
  onReset,
  onSaveStrategy,
}: FilterSheetProps) {
  const [strategyName, setStrategyName] = useState("");
  const [showSaveInput, setShowSaveInput] = useState(false);

  if (!open) return null;

  const toggleBoard = (board: BoardType) => {
    const exists = filters.boards.includes(board);
    const nextBoards = exists
      ? filters.boards.filter((b) => b !== board)
      : [...filters.boards, board];
    // 如果用户主动勾选了北交所，自动关闭“剔除北交所”，避免筛选结果冲突为空
    const nextExcludeBse =
      board === "BSE" && !exists ? false : filters.excludeBse;
    onChange({
      ...filters,
      preset: "custom",
      boards: nextBoards,
      excludeBse: nextExcludeBse,
    });
  };

  const updateRange = (
    key: (typeof RANGE_FIELDS)[number]["key"],
    bound: "min" | "max",
    raw: string
  ) => {
    const trimmed = raw.trim();
    const num = trimmed === "" ? null : Number(trimmed);
    const current: RangeFilter = filters[key];
    onChange({
      ...filters,
      preset: "custom",
      [key]: {
        ...current,
        [bound]: num !== null && Number.isFinite(num) ? num : null,
      },
    });
  };

  const handleSave = () => {
    if (!strategyName.trim()) return;
    onSaveStrategy(strategyName.trim());
    setStrategyName("");
    setShowSaveInput(false);
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-slate-900/45 backdrop-blur-[2px] md:items-center md:p-4"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="筛选条件"
        onClick={(e) => e.stopPropagation()}
        className="animate-sheet-up flex max-h-[88dvh] w-full flex-col overflow-hidden rounded-t-2xl bg-white shadow-2xl md:max-w-xl md:rounded-2xl"
      >
        <div className="flex justify-center pt-2.5 md:hidden">
          <span className="h-1 w-10 rounded-full bg-slate-300" />
        </div>

        <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-4 pb-3 pt-2.5 md:pt-4">
          <div>
            <h2 className="text-base font-bold text-slate-900">高级筛选条件</h2>
            <p className="text-[11px] text-slate-500">条件实时同步至链接，复制网址即可分享给电脑或其他设备</p>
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

        <div className="overflow-y-auto px-4 py-4 space-y-5">
          {/* 一键过滤开关 */}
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

          {/* 板块筛选 */}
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

          {/* 行业 */}
          <section>
            <h3 className="mb-2 text-xs font-bold text-slate-800">行业分类</h3>
            <select
              value={filters.industry}
              onChange={(e) => onChange({ ...filters, preset: "custom", industry: e.target.value })}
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

          {/* 数值区间 */}
          <section>
            <h3 className="mb-2.5 text-xs font-bold text-slate-800">指标区间（留空表示不限）</h3>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              {RANGE_FIELDS.map((field) => {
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

          {/* 保存当前策略 */}
          <section className="rounded-xl border border-dashed border-[var(--border-strong)] bg-slate-50/50 p-3">
            {showSaveInput ? (
              <div className="flex items-center gap-2">
                <input
                  type="text"
                  value={strategyName}
                  onChange={(e) => setStrategyName(e.target.value)}
                  placeholder="输入策略名，如：低估值高股息"
                  maxLength={20}
                  className="h-9 flex-1 rounded-lg border border-[var(--border-strong)] bg-white px-3 text-xs focus:border-[var(--brand)] focus:outline-none"
                />
                <button
                  type="button"
                  onClick={handleSave}
                  className="h-9 rounded-lg bg-[var(--brand)] px-3 text-xs font-semibold text-white hover:bg-[var(--brand-hover)]"
                >
                  保存
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setShowSaveInput(true)}
                className="inline-flex w-full items-center justify-center gap-1.5 text-xs font-semibold text-[var(--brand)]"
              >
                <BookmarkPlus className="h-4 w-4" />
                将当前筛选保存为常用策略（存本机 · 预留 Supabase）
              </button>
            )}
          </section>
        </div>

        {/* 底部动作条 */}
        <div className="flex items-center gap-2.5 border-t border-[var(--border-subtle)] bg-white px-4 py-3 pb-safe">
          <button
            type="button"
            onClick={() => {
              onReset();
              onChange({ ...DEFAULT_FILTERS });
            }}
            className="inline-flex h-10 shrink-0 items-center justify-center gap-1 rounded-xl border border-[var(--border-strong)] bg-white px-3.5 text-xs font-semibold text-slate-700 hover:bg-slate-50"
          >
            <RotateCcw className="h-3.5 w-3.5" />
            重置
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
