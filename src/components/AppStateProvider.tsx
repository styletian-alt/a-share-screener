"use client";

import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import { isStringArray, usePersistentState } from "@/lib/persistent-store";
import type {
  DataMode,
  DataSourceMeta,
  FilterState,
  SavedStrategy,
  SessionOverrideConfig,
  SortState,
  StockItem,
  StockListResponse,
  TestConnectionResponse,
} from "@/lib/data/types";

const MAX_COMPARE = 5;
const STORAGE_KEYS = {
  watchlist: "qingpan:v1:watchlist",
  compare: "qingpan:v1:compare",
  strategies: "qingpan:v1:strategies",
  sessionOverride: "qingpan:v1:session-ths-override",
} as const;

const DEFAULT_WATCHLIST: string[] = ["600519.SH", "300750.SZ", "600036.SH", "688981.SH"];
const DEFAULT_COMPARE: string[] = ["600519.SH", "000858.SZ", "300750.SZ"];
const EMPTY_STRATEGIES: SavedStrategy[] = [];

const isCompareList = (v: unknown): v is string[] => isStringArray(v) && v.length <= MAX_COMPARE;
const isStrategyList = (v: unknown): v is SavedStrategy[] =>
  Array.isArray(v) &&
  v.every(
    (s) =>
      s !== null &&
      typeof s === "object" &&
      typeof (s as SavedStrategy).id === "string" &&
      typeof (s as SavedStrategy).name === "string" &&
      typeof (s as SavedStrategy).filters === "object"
  );
const isSessionOverride = (v: unknown): v is SessionOverrideConfig | null =>
  v === null ||
  (typeof v === "object" &&
    typeof (v as SessionOverrideConfig).mode === "string" &&
    typeof (v as SessionOverrideConfig).authMode === "string");

interface AppStateContextValue {
  stocks: StockItem[];
  meta: DataSourceMeta;
  isRefreshing: boolean;
  watchlistIds: string[];
  compareIds: string[];
  savedStrategies: SavedStrategy[];
  sessionOverride: SessionOverrideConfig | null;
  selectedStock: StockItem | null;
  isSettingsOpen: boolean;
  toastMessage: string | null;
  maxCompare: number;
  toggleWatchlist: (code: string) => void;
  toggleCompare: (code: string) => void;
  clearCompare: () => void;
  saveStrategy: (name: string, filters: FilterState, sort: SortState) => void;
  deleteStrategy: (id: string) => void;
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

  // 自选 / 对比 / 策略持久化到 localStorage；临时联调配置仅存 sessionStorage（关闭标签页即清除）
  const [watchlistIds, setWatchlistIds] = usePersistentState<string[]>(
    "local",
    STORAGE_KEYS.watchlist,
    DEFAULT_WATCHLIST,
    isStringArray
  );
  const [compareIds, setCompareIds] = usePersistentState<string[]>(
    "local",
    STORAGE_KEYS.compare,
    DEFAULT_COMPARE,
    isCompareList
  );
  const [savedStrategies, setSavedStrategies] = usePersistentState<SavedStrategy[]>(
    "local",
    STORAGE_KEYS.strategies,
    EMPTY_STRATEGIES,
    isStrategyList
  );
  const [sessionOverride, setSessionOverride] = usePersistentState<SessionOverrideConfig | null>(
    "session",
    STORAGE_KEYS.sessionOverride,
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

  const toggleWatchlist = useCallback(
    (code: string) => {
      setWatchlistIds((prev) => {
        if (prev.includes(code)) {
          showToast("已移出自选");
          return prev.filter((id) => id !== code);
        }
        showToast("已加入自选（暂存本机）");
        return [code, ...prev];
      });
    },
    [setWatchlistIds, showToast]
  );

  const toggleCompare = useCallback(
    (code: string) => {
      setCompareIds((prev) => {
        if (prev.includes(code)) {
          return prev.filter((id) => id !== code);
        }
        if (prev.length >= MAX_COMPARE) {
          showToast(`最多同时对比 ${MAX_COMPARE} 只股票`);
          return prev;
        }
        showToast(`已加入对比（${prev.length + 1}/${MAX_COMPARE}）`);
        return [...prev, code];
      });
    },
    [setCompareIds, showToast]
  );

  const clearCompare = useCallback(() => {
    setCompareIds([]);
    showToast("已清空对比篮");
  }, [setCompareIds, showToast]);

  const saveStrategy = useCallback(
    (name: string, filters: FilterState, sort: SortState) => {
      const trimmed = name.trim();
      if (!trimmed) return;
      const entry: SavedStrategy = {
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        name: trimmed,
        createdAt: new Date().toISOString(),
        filters,
        sort,
      };
      setSavedStrategies((prev) => [entry, ...prev].slice(0, 20));
      showToast(`已保存策略「${trimmed}」`);
    },
    [setSavedStrategies, showToast]
  );

  const deleteStrategy = useCallback(
    (id: string) => {
      setSavedStrategies((prev) => prev.filter((s) => s.id !== id));
      showToast("已删除策略");
    },
    [setSavedStrategies, showToast]
  );

  const refreshStocks = useCallback(
    async (mode?: DataMode) => {
      setIsRefreshing(true);
      try {
        const targetMode = mode ?? sessionOverride?.mode ?? meta.requestedMode;
        if (sessionOverride && targetMode === "auto" && (sessionOverride.baseUrl || sessionOverride.token)) {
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
          // 仅保存在当前标签页 sessionStorage，避免明文密钥落盘 localStorage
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
      watchlistIds,
      compareIds,
      savedStrategies,
      sessionOverride,
      selectedStock,
      isSettingsOpen,
      toastMessage,
      maxCompare: MAX_COMPARE,
      toggleWatchlist,
      toggleCompare,
      clearCompare,
      saveStrategy,
      deleteStrategy,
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
      watchlistIds,
      compareIds,
      savedStrategies,
      sessionOverride,
      selectedStock,
      isSettingsOpen,
      toastMessage,
      toggleWatchlist,
      toggleCompare,
      clearCompare,
      saveStrategy,
      deleteStrategy,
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
