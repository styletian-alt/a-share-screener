"use client";

import React from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import {
  BarChart3,
  Coins,
  Compass,
  Lock,
  Radar,
  RefreshCw,
  Settings2,
  Timer,
  TrendingUp,
} from "lucide-react";
import { useAppState } from "./AppStateProvider";
import { StockDetailSheet } from "./StockDetailSheet";
import { DataSettingsSheet } from "./DataSettingsSheet";
import { cn } from "@/lib/utils";

type NavAccent = "brand" | "amber" | "emerald" | "violet";

const NAV_ITEMS: ReadonlyArray<{
  href: string;
  label: string;
  shortLabel: string;
  icon: React.ComponentType<{ className?: string; strokeWidth?: number }>;
  accent: NavAccent;
}> = [
  { href: "/research", label: "四大投研", shortLabel: "投研", icon: Compass, accent: "brand" },
  { href: "/auction", label: "竞价决断", shortLabel: "竞价", icon: Timer, accent: "amber" },
  { href: "/archive", label: "三池档案", shortLabel: "档案", icon: Lock, accent: "brand" },
  { href: "/high-dividend", label: "高股息", shortLabel: "高股息", icon: Coins, accent: "brand" },
  {
    href: "/research/discovery",
    label: "全市场雷达",
    shortLabel: "雷达",
    icon: Radar,
    accent: "emerald",
  },
  {
    href: "/research/new-high",
    label: "新高审计",
    shortLabel: "新高",
    icon: TrendingUp,
    accent: "violet",
  },
];

const SUB_RESEARCH_DEDICATED_ROUTES = ["/research/discovery", "/research/new-high"] as const;

export function AppShell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const {
    meta,
    isRefreshing,
    selectedResearchDate,
    openSettings,
    refreshStocks,
    toastMessage,
  } = useAppState();

  const resolveNavHref = (href: string) => {
    if ((href === "/research" || href === "/archive") && selectedResearchDate) {
      return `${href}?date=${encodeURIComponent(selectedResearchDate)}`;
    }
    return href;
  };

  const isLive = meta.source === "ths" || meta.source === "public_live";
  const isDedicatedResearchRoute = SUB_RESEARCH_DEDICATED_ROUTES.some(
    (route) => pathname === route || pathname.startsWith(`${route}/`)
  );

  const isNavItemActive = (href: string) => {
    if (href === "/research" && isDedicatedResearchRoute) return false;
    return pathname === href || pathname.startsWith(`${href}/`);
  };

  const getDesktopNavStyle = (accent: NavAccent, active: boolean) => {
    if (accent === "amber") {
      return active
        ? "bg-amber-50 text-amber-800"
        : "text-slate-600 hover:bg-amber-50/70 hover:text-amber-900";
    }
    if (accent === "emerald") {
      return active
        ? "bg-emerald-50 text-emerald-700"
        : "text-slate-600 hover:bg-emerald-50/60 hover:text-emerald-800";
    }
    if (accent === "violet") {
      return active
        ? "bg-violet-50 text-violet-700"
        : "text-slate-600 hover:bg-violet-50/60 hover:text-violet-800";
    }
    return active
      ? "bg-[var(--brand-soft)] text-[var(--brand)]"
      : "text-slate-600 hover:bg-slate-100 hover:text-slate-900";
  };

  const getMobileNavActiveColor = (accent: NavAccent) => {
    if (accent === "amber") return "text-amber-700";
    if (accent === "emerald") return "text-emerald-700";
    if (accent === "violet") return "text-violet-700";
    return "text-[var(--brand)]";
  };

  const statusTone =
    meta.source === "ths" || meta.source === "public_live"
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
      {/* 单行吸顶主导航栏 */}
      <header className="sticky top-0 z-30 border-b border-[var(--border-subtle)] bg-white/95 backdrop-blur-md">
        <div className="mx-auto flex h-14 max-w-7xl items-center justify-between gap-2 px-4 md:h-16 md:px-6">
          {/* 左侧品牌 + 实时源状态 */}
          <div className="flex min-w-0 items-center gap-2.5 shrink-0">
            <Link href={resolveNavHref("/research")} className="flex shrink-0 items-center gap-2">
              <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-[var(--brand)] text-white shadow-xs">
                <BarChart3 className="h-4.5 w-4.5" strokeWidth={2.4} />
              </span>
              <span className="text-lg font-bold tracking-tight text-slate-900">
                晴盘
                <span className="ml-1.5 hidden text-sm font-medium text-slate-500 xl:inline">
                  A股投研
                </span>
              </span>
            </Link>

            <button
              type="button"
              onClick={openSettings}
              className={cn(
                "inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-semibold transition active:scale-95",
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

          {/* 桌面端统一单行主导航：四大投研 | 竞价决断 | 三池档案 | 高股息 | 全市场雷达 | 新高审计 */}
          <nav aria-label="主导航" className="hidden items-center gap-1 md:flex">
            {NAV_ITEMS.map((item) => {
              const Icon = item.icon;
              const active = isNavItemActive(item.href);
              return (
                <Link
                  key={item.href}
                  href={resolveNavHref(item.href)}
                  aria-current={active ? "page" : undefined}
                  className={cn(
                    "inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg px-2.5 py-2 text-[14px] font-semibold transition lg:px-3 lg:text-[14.5px]",
                    getDesktopNavStyle(item.accent, active)
                  )}
                >
                  <Icon className="h-4 w-4 shrink-0" />
                  <span>{item.label}</span>
                  {item.accent === "amber" ? (
                    <span
                      aria-hidden="true"
                      className="h-1.5 w-1.5 rounded-full bg-amber-500"
                    />
                  ) : item.accent === "emerald" ? (
                    <span
                      aria-hidden="true"
                      className="h-1.5 w-1.5 rounded-full bg-emerald-500"
                    />
                  ) : item.accent === "violet" ? (
                    <span
                      aria-hidden="true"
                      className="h-1.5 w-1.5 rounded-full bg-violet-500"
                    />
                  ) : null}
                </Link>
              );
            })}
          </nav>

          {/* 右侧快捷动作 */}
          <div className="flex shrink-0 items-center gap-2">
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

      {/* 手机端底部 6 Tab 导航 */}
      <nav
        aria-label="移动端主导航"
        className="fixed inset-x-0 bottom-0 z-30 border-t border-[var(--border-subtle)] bg-white/95 backdrop-blur-md pb-safe md:hidden"
      >
        <div className="grid grid-cols-6">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const active = isNavItemActive(item.href);
            return (
              <Link
                key={item.href}
                href={resolveNavHref(item.href)}
                aria-current={active ? "page" : undefined}
                className={cn(
                  "relative flex flex-col items-center justify-center gap-0.5 py-2 text-[11px] font-medium transition active:bg-slate-50",
                  active ? getMobileNavActiveColor(item.accent) : "text-slate-500"
                )}
              >
                <span className="relative">
                  <Icon className="h-5 w-5" strokeWidth={active ? 2.3 : 1.9} />
                  {item.accent === "amber" ? (
                    <span
                      aria-hidden="true"
                      className="absolute -right-1 -top-0.5 h-1.5 w-1.5 rounded-full bg-amber-500"
                    />
                  ) : item.accent === "emerald" ? (
                    <span
                      aria-hidden="true"
                      className="absolute -right-1 -top-0.5 h-1.5 w-1.5 rounded-full bg-emerald-500"
                    />
                  ) : item.accent === "violet" ? (
                    <span
                      aria-hidden="true"
                      className="absolute -right-1 -top-0.5 h-1.5 w-1.5 rounded-full bg-violet-500"
                    />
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
          className="fixed left-1/2 top-20 z-50 -translate-x-1/2 whitespace-nowrap rounded-full bg-slate-900/92 px-4 py-2 text-xs font-medium text-white shadow-lg"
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
