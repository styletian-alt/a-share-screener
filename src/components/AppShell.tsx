"use client";

import React from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import {
  BarChart3,
  Bookmark,
  Columns2,
  Compass,
  Lock,
  Radar,
  RefreshCw,
  Settings2,
  TrendingUp,
} from "lucide-react";
import { useAppState } from "./AppStateProvider";
import { StockDetailSheet } from "./StockDetailSheet";
import { DataSettingsSheet } from "./DataSettingsSheet";
import { cn } from "@/lib/utils";

const TOP_QUICK_LINKS = [
  {
    href: "/research/discovery",
    label: "全市场5200股雷达 & 组合凯利",
    icon: Radar,
    toneClass: "bg-emerald-700 hover:bg-emerald-800",
    activeRingClass: "ring-2 ring-emerald-400/80 ring-offset-1 ring-offset-slate-50",
  },
  {
    href: "/research/new-high",
    label: "3/7/10日新高异构审计",
    icon: TrendingUp,
    toneClass: "bg-violet-700 hover:bg-violet-800",
    activeRingClass: "ring-2 ring-violet-400/80 ring-offset-1 ring-offset-slate-50",
  },
] as const;

const NAV_ITEMS = [
  { href: "/", label: "行情看板", shortLabel: "看板", icon: BarChart3 },
  { href: "/research", label: "四大投研", shortLabel: "投研", icon: Compass },
  { href: "/archive", label: "三池档案", shortLabel: "档案", icon: Lock },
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

  const isLive = meta.source === "ths" || meta.source === "public_live";
  const isTopQuickRoute = TOP_QUICK_LINKS.some(
    (item) => pathname === item.href || pathname.startsWith(`${item.href}/`)
  );
  const isNavItemActive = (href: string) => {
    if (href === "/") return pathname === "/";
    if (href === "/research" && isTopQuickRoute) return false;
    return pathname === href || pathname.startsWith(`${href}/`);
  };

  const statusTone =
    meta.source === "ths"
      ? "bg-emerald-50 text-emerald-700 border-emerald-200"
      : meta.source === "public_live"
      ? "bg-emerald-50 text-emerald-700 border-emerald-200"
      : meta.fallbackUsed
      ? "bg-amber-50 text-amber-800 border-amber-200"
      : "bg-blue-50 text-blue-800 border-blue-200";

  const statusText =
    meta.source === "ths"
      ? "同花顺实时"
      : meta.source === "public_live"
      ? "实时行情"
      : meta.fallbackUsed
      ? "已降级演示"
      : "演示快照";

  return (
    <div className="min-h-dvh flex flex-col bg-[var(--bg-canvas)]">
      {/* 顶部吸顶栏（上方独立快捷入口顶栏 + 下方主导航栏） */}
      <header className="sticky top-0 z-30 border-b border-[var(--border-subtle)] bg-white/95 backdrop-blur-md">
        {/* 顶部独立快捷入口栏（位于主导航栏正上方） */}
        <div className="border-b border-slate-200/80 bg-slate-50/95">
          <nav
            aria-label="特色投研快捷入口"
            className="mx-auto flex max-w-7xl flex-nowrap items-center justify-start gap-1.5 overflow-x-auto no-scrollbar px-2.5 py-1.5 sm:justify-center sm:gap-2 sm:px-6"
          >
            {TOP_QUICK_LINKS.map((item) => {
              const Icon = item.icon;
              const active =
                pathname === item.href || pathname.startsWith(`${item.href}/`);
              return (
                <Link
                  key={item.href}
                  href={item.href}
                  aria-current={active ? "page" : undefined}
                  className={cn(
                    "inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg px-2 py-1.5 text-[11px] font-semibold leading-none text-white shadow-xs transition active:scale-[0.98] sm:gap-1.5 sm:px-3 sm:text-[13px]",
                    item.toneClass,
                    active ? item.activeRingClass : ""
                  )}
                >
                  <Icon className="h-3 w-3 shrink-0 sm:h-3.5 sm:w-3.5" />
                  <span>{item.label}</span>
                </Link>
              );
            })}
          </nav>
        </div>

        {/* 主导航栏 */}
        <div className="mx-auto flex h-14 max-w-7xl items-center justify-between gap-3 px-4 md:h-16 md:px-6">
          <div className="flex items-center gap-3 min-w-0">
            <Link href="/" className="flex items-center gap-2 shrink-0">
              <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-[var(--brand)] text-white shadow-xs">
                <BarChart3 className="h-4.5 w-4.5" strokeWidth={2.4} />
              </span>
              <span className="text-lg font-bold tracking-tight text-slate-900">
                晴盘<span className="hidden sm:inline font-medium text-slate-500 ml-1.5 text-sm">A股投研</span>
              </span>
            </Link>

            <button
              type="button"
              onClick={openSettings}
              className={cn(
                "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-semibold transition active:scale-95 shrink-0",
                statusTone
              )}
              title="点击查看数据源与同花顺免费 API 设置"
            >
              <span
                className={cn(
                  "h-2 w-2 rounded-full",
                  isLive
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
          <nav className="hidden md:flex items-center gap-1.5">
            {NAV_ITEMS.map((item) => {
              const Icon = item.icon;
              const active = isNavItemActive(item.href);
              return (
                <Link
                  key={item.href}
                  href={item.href}
                  className={cn(
                    "inline-flex items-center gap-2 rounded-lg px-3.5 py-2 text-[15px] font-semibold transition",
                    active
                      ? "bg-[var(--brand-soft)] text-[var(--brand)]"
                      : "text-slate-600 hover:bg-slate-100 hover:text-slate-900"
                  )}
                >
                  <Icon className="h-4.5 w-4.5" />
                  <span>{item.label}</span>
                  {item.href === "/compare" && compareIds.length > 0 ? (
                    <span className="ml-0.5 rounded-full bg-[var(--brand)] px-1.5 text-xs leading-5 text-white tabular-nums">
                      {compareIds.length}
                    </span>
                  ) : null}
                </Link>
              );
            })}
          </nav>

          {/* 右侧快捷动作 */}
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => void refreshStocks()}
              disabled={isRefreshing}
              aria-label="刷新行情数据"
              className="inline-flex h-9 w-9 items-center justify-center rounded-lg border border-[var(--border-subtle)] bg-white text-slate-600 transition hover:bg-slate-50 active:scale-95 disabled:opacity-50"
            >
              <RefreshCw className={cn("h-4.5 w-4.5", isRefreshing ? "animate-spin" : "")} />
            </button>
            <button
              type="button"
              onClick={openSettings}
              aria-label="数据源与同花顺接口设置"
              className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-white px-3 text-sm font-semibold text-slate-700 transition hover:bg-slate-50 active:scale-95"
            >
              <Settings2 className="h-4 w-4" />
              <span className="hidden sm:inline">数据源</span>
            </button>
          </div>
        </div>
      </header>

      {/* 页面主体 */}
      <main className="mx-auto w-full max-w-7xl flex-1 pb-nav-safe">
        {children}

        <footer className="mt-10 px-4 pb-6 text-center text-xs leading-relaxed text-slate-500">
          <p>
            数据时间：{meta.asOfLabel}（{meta.marketStatusLabel}） · 仅供投研与模拟参考，不构成投资建议
          </p>
        </footer>
      </main>

      {/* 手机端底部 Tab 导航 */}
      <nav
        aria-label="主导航"
        className="fixed inset-x-0 bottom-0 z-30 border-t border-[var(--border-subtle)] bg-white/95 backdrop-blur-md pb-safe md:hidden"
      >
        <div className="grid grid-cols-5">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const active = isNavItemActive(item.href);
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
          className="fixed left-1/2 top-28 z-50 -translate-x-1/2 whitespace-nowrap rounded-full bg-slate-900/92 px-4 py-2 text-xs font-medium text-white shadow-lg"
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
