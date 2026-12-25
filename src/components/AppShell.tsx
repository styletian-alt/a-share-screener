"use client";

import React from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import {
  BarChart3,
  Bookmark,
  Columns2,
  RefreshCw,
  Settings2,
} from "lucide-react";
import { useAppState } from "./AppStateProvider";
import { StockDetailSheet } from "./StockDetailSheet";
import { DataSettingsSheet } from "./DataSettingsSheet";
import { cn } from "@/lib/utils";

const NAV_ITEMS = [
  { href: "/", label: "选股看板", shortLabel: "看板", icon: BarChart3 },
  { href: "/compare", label: "滑动对比", shortLabel: "对比", icon: Columns2 },
  { href: "/watchlist", label: "自选策略", shortLabel: "自选", icon: Bookmark },
] as const;

export function AppShell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const {
    meta,
    compareIds,
    isRefreshing,
    openSettings,
    refreshStocks,
    toastMessage,
  } = useAppState();

  const statusTone =
    meta.source === "ths"
      ? "bg-emerald-50 text-emerald-700 border-emerald-200"
      : meta.fallbackUsed
      ? "bg-amber-50 text-amber-800 border-amber-200"
      : "bg-blue-50 text-blue-800 border-blue-200";

  const statusText =
    meta.source === "ths"
      ? "同花顺实时"
      : meta.fallbackUsed
      ? "已降级演示"
      : "演示快照";

  return (
    <div className="min-h-dvh flex flex-col bg-[var(--bg-canvas)]">
      {/* 顶部吸顶栏（手机紧凑单手可达，桌面端集成导航） */}
      <header className="sticky top-0 z-30 border-b border-[var(--border-subtle)] bg-white/95 backdrop-blur-md">
        <div className="mx-auto flex h-13 max-w-7xl items-center justify-between gap-2 px-3 sm:px-4 md:h-14 md:px-6">
          <div className="flex items-center gap-3 min-w-0">
            <Link href="/" className="flex items-center gap-2 shrink-0">
              <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-[var(--brand)] text-white shadow-xs">
                <BarChart3 className="h-4 w-4" strokeWidth={2.4} />
              </span>
              <span className="text-[15px] font-bold tracking-tight text-slate-900">
                晴盘<span className="hidden sm:inline font-medium text-slate-500 ml-1 text-xs">A股选股</span>
              </span>
            </Link>

            <button
              type="button"
              onClick={openSettings}
              className={cn(
                "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium transition active:scale-95 shrink-0",
                statusTone
              )}
              title="点击查看数据源与同花顺接口设置"
            >
              <span
                className={cn(
                  "h-1.5 w-1.5 rounded-full",
                  meta.source === "ths"
                    ? "bg-emerald-500"
                    : meta.fallbackUsed
                    ? "bg-amber-500"
                    : "bg-blue-600"
                )}
              />
              {statusText}
            </button>
          </div>

          {/* 桌面端主导航 */}
          <nav className="hidden md:flex items-center gap-1">
            {NAV_ITEMS.map((item) => {
              const Icon = item.icon;
              const active = pathname === item.href;
              return (
                <Link
                  key={item.href}
                  href={item.href}
                  className={cn(
                    "inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-sm font-medium transition",
                    active
                      ? "bg-[var(--brand-soft)] text-[var(--brand)]"
                      : "text-slate-600 hover:bg-slate-100 hover:text-slate-900"
                  )}
                >
                  <Icon className="h-4 w-4" />
                  <span>{item.label}</span>
                  {item.href === "/compare" && compareIds.length > 0 ? (
                    <span className="ml-0.5 rounded-full bg-[var(--brand)] px-1.5 text-[11px] leading-4 text-white tabular-nums">
                      {compareIds.length}
                    </span>
                  ) : null}
                </Link>
              );
            })}
          </nav>

          {/* 右侧快捷动作 */}
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={() => void refreshStocks()}
              disabled={isRefreshing}
              aria-label="刷新行情数据"
              className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-[var(--border-subtle)] bg-white text-slate-600 transition hover:bg-slate-50 active:scale-95 disabled:opacity-50"
            >
              <RefreshCw className={cn("h-4 w-4", isRefreshing ? "animate-spin" : "")} />
            </button>
            <button
              type="button"
              onClick={openSettings}
              aria-label="数据源与同花顺接口设置"
              className="inline-flex h-8 items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-white px-2.5 text-xs font-medium text-slate-700 transition hover:bg-slate-50 active:scale-95"
            >
              <Settings2 className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">接口设置</span>
            </button>
          </div>
        </div>
      </header>

      {/* 页面主体 */}
      <main className="mx-auto w-full max-w-7xl flex-1 pb-nav-safe">
        {children}

        <footer className="mt-8 px-4 pb-4 text-center text-[11px] leading-relaxed text-slate-500">
          <p>
            当前快照时间：{meta.asOfLabel}（{meta.marketStatusLabel}） · 数据仅供参考，不构成任何投资建议
          </p>
        </footer>
      </main>

      {/* 手机端底部 Tab 导航 */}
      <nav
        aria-label="主导航"
        className="fixed inset-x-0 bottom-0 z-30 border-t border-[var(--border-subtle)] bg-white/95 backdrop-blur-md pb-safe md:hidden"
      >
        <div className="grid grid-cols-3">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const active = pathname === item.href;
            return (
              <Link
                key={item.href}
                href={item.href}
                className={cn(
                  "relative flex flex-col items-center justify-center gap-0.5 py-2 text-[11px] font-medium transition active:bg-slate-50",
                  active ? "text-[var(--brand)]" : "text-slate-500"
                )}
              >
                <span className="relative">
                  <Icon className="h-5 w-5" strokeWidth={active ? 2.3 : 1.9} />
                  {item.href === "/compare" && compareIds.length > 0 ? (
                    <span className="absolute -right-2.5 -top-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-[var(--brand)] px-1 text-[10px] font-bold leading-none text-white tabular-nums">
                      {compareIds.length}
                    </span>
                  ) : null}
                </span>
                <span>{item.shortLabel}</span>
              </Link>
            );
          })}
        </div>
      </nav>

      {/* 轻提示 Toast */}
      {toastMessage ? (
        <div
          role="status"
          className="fixed left-1/2 top-16 z-50 -translate-x-1/2 whitespace-nowrap rounded-full bg-slate-900/92 px-4 py-2 text-xs font-medium text-white shadow-lg"
        >
          {toastMessage}
        </div>
      ) : null}

      {/* 全局股票详情抽屉 & 同花顺接口设置抽屉 */}
      <StockDetailSheet />
      <DataSettingsSheet />
    </div>
  );
}
