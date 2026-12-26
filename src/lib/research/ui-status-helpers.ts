import type { DataSourceKind, DataSourceMeta } from "@/lib/data/types";
import type { PersistenceBackend } from "./daily-scan-store";

/**
 * 前端状态展示与防界面欺骗纯函数（无 Node.js 依赖，支持客户端组件与 Node 单测共用）：
 * 1. 绝不把 mock 演示数据或降级数据渲染成绿色“实时行情”徽章；
 * 2. 安全格式化任意时间戳，杜绝损坏日期抛出 RangeError 导致白屏崩溃；
 * 3. 明确检测并标注历史/非当日陈旧快照；
 * 4. 准确反映存储后端（含 "none" 未持久化状态）与 AI 综合精选真实条数。
 */

export type BadgeTone = "ok" | "warn" | "danger" | "neutral";

export function getBeijingTodayDateStr(now = new Date()): string {
  const bjMs = now.getTime() + 8 * 3600_000;
  return new Date(bjMs).toISOString().slice(0, 10);
}

export function getBeijingCurrentMonthStr(now = new Date()): string {
  return getBeijingTodayDateStr(now).slice(0, 7);
}

export function formatBeijingTimestamp(
  raw: string | null | undefined,
  options?: { includeDate?: boolean; fallback?: string }
): string {
  const fallback = options?.fallback ?? "未记录";
  if (!raw || typeof raw !== "string") return fallback;
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return fallback;
  try {
    return new Intl.DateTimeFormat("zh-CN", {
      timeZone: "Asia/Shanghai",
      ...(options?.includeDate === false
        ? {}
        : { month: "2-digit", day: "2-digit" }),
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(d);
  } catch {
    return fallback;
  }
}

export interface DataSourceBadgeInfo {
  label: string;
  tone: BadgeTone;
  isMock: boolean;
  isFallback: boolean;
  isStaleDate: boolean;
  snapshotDate: string | null;
  staleWarning: string | null;
}

export function resolveDataSourceBadge(
  meta: Pick<DataSourceMeta, "source" | "fallbackUsed" | "asOfLabel"> | null | undefined,
  selectedDate?: string | null,
  todayBeijing = getBeijingTodayDateStr()
): DataSourceBadgeInfo {
  const source: DataSourceKind | string = meta?.source ?? "unknown";
  const fallbackUsed = Boolean(meta?.fallbackUsed);
  const candidateDate =
    selectedDate && /^\d{4}-\d{2}-\d{2}$/.test(selectedDate)
      ? selectedDate
      : meta?.asOfLabel && /^\d{4}-\d{2}-\d{2}/.test(meta.asOfLabel)
      ? meta.asOfLabel.slice(0, 10)
      : null;

  const isStaleDate = Boolean(candidateDate && candidateDate < todayBeijing);
  const staleWarning = isStaleDate
    ? `当前为历史/非当日快照（数据日期 ${candidateDate}，早于今日 ${todayBeijing}）`
    : null;

  if (source === "mock") {
    return {
      label: "演示快照（非实盘行情）",
      tone: "danger",
      isMock: true,
      isFallback: true,
      isStaleDate,
      snapshotDate: candidateDate,
      staleWarning: staleWarning ?? "演示数据仅供参考，非实时行情",
    };
  }
  if (source === "ths") {
    return {
      label: fallbackUsed ? "同花顺实时（部分降级）" : "同花顺官方实时",
      tone: fallbackUsed || isStaleDate ? "warn" : "ok",
      isMock: false,
      isFallback: fallbackUsed,
      isStaleDate,
      snapshotDate: candidateDate,
      staleWarning,
    };
  }
  if (source === "public_live") {
    return {
      label: fallbackUsed ? "公开实时（同花顺降级）" : "公开实时行情",
      tone: fallbackUsed || isStaleDate ? "warn" : "ok",
      isMock: false,
      isFallback: fallbackUsed,
      isStaleDate,
      snapshotDate: candidateDate,
      staleWarning,
    };
  }
  return {
    label: "未知数据源（待核验）",
    tone: "warn",
    isMock: false,
    isFallback: true,
    isStaleDate,
    snapshotDate: candidateDate,
    staleWarning,
  };
}

export function resolveStorageBackendBadge(
  backend: PersistenceBackend | undefined
): { label: string; tone: BadgeTone } {
  if (backend === "supabase") {
    return { label: "Supabase 云端存储", tone: "ok" };
  }
  if (backend === "local_json") {
    return { label: "本地 JSON 存储", tone: "neutral" };
  }
  if (backend === "none") {
    return { label: "未持久化（仅本次响应）", tone: "danger" };
  }
  return { label: "存储状态未知", tone: "warn" };
}

export function computeAiSummaryCount(
  actualGroupItemsCount: number | undefined | null,
  ctx?: {
    resonanceItems?: Array<{ code: string }>;
    highOddsTop?: Array<{ code: string }>;
    certaintyTop?: Array<{ code: string }>;
    tradingTop?: Array<{ code: string }>;
  } | null
): number {
  if (
    typeof actualGroupItemsCount === "number" &&
    Number.isFinite(actualGroupItemsCount) &&
    actualGroupItemsCount >= 0
  ) {
    return actualGroupItemsCount;
  }
  if (!ctx) return 0;
  const seen = new Set<string>();
  const ordered = [
    ...(ctx.resonanceItems ?? []),
    ...(ctx.highOddsTop ?? []).slice(0, 2),
    ...(ctx.certaintyTop ?? []).slice(0, 2),
    ...(ctx.tradingTop ?? []).slice(0, 2),
  ];
  for (const item of ordered) {
    if (item?.code) seen.add(item.code);
    if (seen.size >= 6) break;
  }
  return seen.size;
}
