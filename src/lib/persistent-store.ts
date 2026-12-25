"use client";

import { useCallback, useSyncExternalStore } from "react";

/**
 * 基于 useSyncExternalStore 的轻量持久化状态（localStorage / sessionStorage）。
 * - 服务端渲染与首次水合使用 fallback，避免 SSR 水合不一致
 * - 同标签页通过自定义事件同步，跨标签页通过原生 storage 事件同步
 * - 第二阶段接入 Supabase 时，可在此处替换为云端读写
 */

export type StorageKind = "local" | "session";

const SAME_TAB_EVENT = "qingpan:storage";

interface CacheEntry {
  raw: string | null;
  value: unknown;
}

const snapshotCache = new Map<string, CacheEntry>();

function getStorage(kind: StorageKind): Storage | null {
  if (typeof window === "undefined") return null;
  try {
    return kind === "local" ? window.localStorage : window.sessionStorage;
  } catch {
    return null;
  }
}

function subscribe(callback: () => void): () => void {
  window.addEventListener("storage", callback);
  window.addEventListener(SAME_TAB_EVENT, callback);
  return () => {
    window.removeEventListener("storage", callback);
    window.removeEventListener(SAME_TAB_EVENT, callback);
  };
}

function readSnapshot<T>(
  kind: StorageKind,
  key: string,
  fallback: T,
  validate: (value: unknown) => value is T
): T {
  const storage = getStorage(kind);
  if (!storage) return fallback;

  let raw: string | null = null;
  try {
    raw = storage.getItem(key);
  } catch {
    return fallback;
  }

  const cacheKey = `${kind}:${key}`;
  const cached = snapshotCache.get(cacheKey);
  if (cached && cached.raw === raw) {
    return cached.value as T;
  }

  let value: T = fallback;
  if (raw !== null) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (validate(parsed)) value = parsed;
    } catch {
      value = fallback;
    }
  }

  snapshotCache.set(cacheKey, { raw, value });
  return value;
}

export function usePersistentState<T>(
  kind: StorageKind,
  key: string,
  fallback: T,
  validate: (value: unknown) => value is T
): [T, (next: T | ((prev: T) => T)) => void] {
  const value = useSyncExternalStore(
    subscribe,
    () => readSnapshot(kind, key, fallback, validate),
    () => fallback
  );

  const setValue = useCallback(
    (next: T | ((prev: T) => T)) => {
      const storage = getStorage(kind);
      if (!storage) return;
      const prev = readSnapshot(kind, key, fallback, validate);
      const resolved =
        typeof next === "function" ? (next as (p: T) => T)(prev) : next;
      try {
        if (resolved === null || resolved === undefined) {
          storage.removeItem(key);
        } else {
          storage.setItem(key, JSON.stringify(resolved));
        }
      } catch {
        // 隐私模式或配额不足时忽略写入
      }
      window.dispatchEvent(new Event(SAME_TAB_EVENT));
    },
    [kind, key, fallback, validate]
  );

  return [value, setValue];
}

export const isStringArray = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((x) => typeof x === "string");
