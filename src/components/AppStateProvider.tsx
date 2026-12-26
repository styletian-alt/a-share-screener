"use client";

import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import { usePersistentState } from "@/lib/persistent-store";
import type {
  DataMode,
  DataSourceMeta,
  SessionOverrideConfig,
  StockItem,
  StockListResponse,
  TestConnectionResponse,
} from "@/lib/data/types";

const SESSION_OVERRIDE_KEY = "qingpan:v1:session-ths-override";

const isSessionOverride = (v: unknown): v is SessionOverrideConfig | null =>
  v === null ||
  (typeof v === "object" &&
    typeof (v as SessionOverrideConfig).mode === "string" &&
    typeof (v as SessionOverrideConfig).authMode === "string");

interface AppStateContextValue {
  stocks: StockItem[];
  meta: DataSourceMeta;
  isRefreshing: boolean;
  /** 「四大投研」与「三池档案」全局共享的联动日期（YYYY-MM-DD，空串表示自动/最新） */
  selectedResearchDate: string;
  setSelectedResearchDate: (date: string) => void;
  sessionOverride: SessionOverrideConfig | null;
  selectedStock: StockItem | null;
  isSettingsOpen: boolean;
  toastMessage: string | null;
  openStockDetail: (stock: StockItem) => void;
  closeStockDetail: () => void;
  openSettings: () => void;
  closeSettings: () => void;
  refreshStocks: (mode?: DataMode) => Promise<void>;
  applyTestConnection: (config: SessionOverrideConfig) => Promise<TestConnectionResponse>;
  clearSessionOverride: () => Promise<void>;
  showToast: (message: string) => void;
}

const AppStateContext = createContext<AppStateContextValue | null>(null);

export function AppStateProvider({
  initialData,
  children,
}: {
  initialData: StockListResponse;
  children: React.ReactNode;
}) {
  const [stocks, setStocks] = useState<StockItem[]>(initialData.items);
  const [meta, setMeta] = useState<DataSourceMeta>(initialData.meta);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [selectedResearchDate, setSelectedResearchDateState] = useState<string>("");

  const setSelectedResearchDate = useCallback((date: string) => {
    const clean = date.trim().slice(0, 10);
    setSelectedResearchDateState(/^\d{4}-\d{2}-\d{2}$/.test(clean) ? clean : "");
  }, []);

  // 临时联调配置仅存 sessionStorage（关闭标签页即清除）
  const [sessionOverride, setSessionOverride] = usePersistentState<SessionOverrideConfig | null>(
    "session",
    SESSION_OVERRIDE_KEY,
    null,
    isSessionOverride
  );

  const [selectedStock, setSelectedStock] = useState<StockItem | null>(null);
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [toastMessage, setToastMessage] = useState<string | null>(null);

  const showToast = useCallback((message: string) => {
    setToastMessage(message);
  }, []);

  useEffect(() => {
    if (!toastMessage) return;
    const timer = window.setTimeout(() => setToastMessage(null), 2400);
    return () => window.clearTimeout(timer);
  }, [toastMessage]);

  const refreshStocks = useCallback(
    async (mode?: DataMode) => {
      setIsRefreshing(true);
      try {
        const targetMode = mode ?? sessionOverride?.mode ?? meta.requestedMode;
        if (
          sessionOverride &&
          targetMode === "auto" &&
          (sessionOverride.baseUrl || sessionOverride.token)
        ) {
          const res = await fetch("/api/stocks/test", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ ...sessionOverride, mode: "auto", includeItems: true }),
          });
          const data = (await res.json()) as TestConnectionResponse;
          if (data.ok && data.items && data.items.length > 0) {
            setStocks(data.items);
            setMeta(data.meta);
            showToast(`已从同花顺接口刷新 ${data.items.length} 只标的`);
            return;
          }
          setMeta(data.meta);
          showToast(data.meta.fallbackReason ?? "接口不可用，已保持演示快照");
          return;
        }

        const res = await fetch(`/api/stocks?mode=${encodeURIComponent(targetMode)}`, {
          cache: "no-store",
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = (await res.json()) as StockListResponse;
        setStocks(data.items);
        setMeta(data.meta);
        if (data.meta.fallbackUsed && data.meta.source === "mock") {
          showToast("已自动降级为演示快照");
        } else if (data.meta.source === "ths") {
          showToast("已同步同花顺官方实时行情");
        } else if (data.meta.source === "public_live") {
          showToast("已同步最新公开实时行情");
        } else {
          showToast("已刷新演示快照");
        }
      } catch {
        showToast("刷新失败，已保留当前数据");
      } finally {
        setIsRefreshing(false);
      }
    },
    [meta.requestedMode, sessionOverride, showToast]
  );

  const applyTestConnection = useCallback(
    async (config: SessionOverrideConfig): Promise<TestConnectionResponse> => {
      setIsRefreshing(true);
      try {
        const res = await fetch("/api/stocks/test", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ...config, includeItems: true }),
        });
        const data = (await res.json()) as TestConnectionResponse;

        if (config.mode === "mock") {
          setSessionOverride(null);
          if (data.items) setStocks(data.items);
          setMeta(data.meta);
          showToast("已切换回内置演示快照");
          return data;
        }

        if (data.ok && data.items && data.items.length > 0) {
          setSessionOverride({ ...config });
          setStocks(data.items);
          setMeta(data.meta);
          showToast(`连接成功，已加载 ${data.items.length} 只标的`);
        } else {
          setMeta(data.meta);
          showToast(data.error ?? "接口未连通，已保持演示快照");
        }
        return data;
      } finally {
        setIsRefreshing(false);
      }
    },
    [setSessionOverride, showToast]
  );

  const clearSessionOverride = useCallback(async () => {
    setSessionOverride(null);
    await refreshStocks("mock");
  }, [refreshStocks, setSessionOverride]);

  const value = useMemo<AppStateContextValue>(
    () => ({
      stocks,
      meta,
      isRefreshing,
      selectedResearchDate,
      setSelectedResearchDate,
      sessionOverride,
      selectedStock,
      isSettingsOpen,
      toastMessage,
      openStockDetail: setSelectedStock,
      closeStockDetail: () => setSelectedStock(null),
      openSettings: () => setIsSettingsOpen(true),
      closeSettings: () => setIsSettingsOpen(false),
      refreshStocks,
      applyTestConnection,
      clearSessionOverride,
      showToast,
    }),
    [
      stocks,
      meta,
      isRefreshing,
      selectedResearchDate,
      setSelectedResearchDate,
      sessionOverride,
      selectedStock,
      isSettingsOpen,
      toastMessage,
      refreshStocks,
      applyTestConnection,
      clearSessionOverride,
      showToast,
    ]
  );

  return <AppStateContext.Provider value={value}>{children}</AppStateContext.Provider>;
}

export function useAppState(): AppStateContextValue {
  const ctx = useContext(AppStateContext);
  if (!ctx) {
    throw new Error("useAppState must be used inside AppStateProvider");
  }
  return ctx;
}
