import { getBeijingClockParts } from "@/lib/time/beijing";
import { getPreviousAShareTradingDay, isAShareTradingDay } from "./trading-calendar";
import type { PersistenceBackend } from "./daily-scan-store";
import {
  evaluateFullMarketSnapshotIntegrity,
  type FullMarketSnapshotIntegrity,
} from "./ui-status-helpers";

/**
 * 全市场 5,225 股重扫防抖与服务端互斥/缓存策略：
 * 1. 进程内互斥锁：同一时间仅允许 1 个重型扫描/OOS 写库任务执行，并发重复请求立即返回 429；
 * 2. 快照完整性门禁（最高优先级）：在判断 5 分钟缓存或休市短路前，先校验有效非 ST 股数 >= 目录总数*85%
 *    （标准全市场目录至少 >= 4500 只）；残缺快照一律视为无效缓存，绝不跳过重扫；
 * 3. 5 分钟新鲜度保护：完整快照距上次成功归档不足 5 分钟时直接复用最新云端缓存，避免高频轰炸上游接口；
 * 4. A 股休市无新行情保护：完整快照在周末/法定节假日/盘前/午休/盘后若已覆盖最新收盘节点，默认复用缓存；
 *    但允许用户主动点击重扫携带 `force=true` 绕过休市日拦截，拉取最新全量行情并归档覆盖。
 */

export const FULL_MARKET_MIN_RESCAN_INTERVAL_MS = 5 * 60_000; // 5 分钟
export const DEFAULT_OPERATION_LOCK_STALE_MS = 5 * 60_000; // 5 分钟异常兜底自动释放

interface OperationLockEntry {
  startedAtMs: number;
  staleTimeoutMs: number;
}

const activeOperationLocks = new Map<string, OperationLockEntry>();

export function clearOperationLocksForTest(): void {
  activeOperationLocks.clear();
}

export function tryAcquireOperationLock(
  lockKey: string,
  options?: { staleTimeoutMs?: number; nowMs?: number }
): { acquired: true } | { acquired: false; elapsedSec: number; retryAfterSec: number } {
  const nowMs = options?.nowMs ?? Date.now();
  const staleTimeoutMs = options?.staleTimeoutMs ?? DEFAULT_OPERATION_LOCK_STALE_MS;
  const existing = activeOperationLocks.get(lockKey);

  if (existing && nowMs - existing.startedAtMs < existing.staleTimeoutMs) {
    const elapsedSec = Math.max(0, Math.floor((nowMs - existing.startedAtMs) / 1000));
    const retryAfterSec = Math.max(10, Math.min(60, 30));
    return { acquired: false, elapsedSec, retryAfterSec };
  }

  activeOperationLocks.set(lockKey, { startedAtMs: nowMs, staleTimeoutMs });
  return { acquired: true };
}

export function releaseOperationLock(lockKey: string): void {
  activeOperationLocks.delete(lockKey);
}

/**
 * 仅限服务端读取管理员/定时任务密钥（严禁在任何客户端代码或 NEXT_PUBLIC_* 变量中使用）。
 */
export function getServerAdminSecret(): {
  token: string;
  source: "ADMIN_API_TOKEN" | "CRON_SECRET" | null;
} {
  const adminToken = (process.env.ADMIN_API_TOKEN ?? "").trim();
  if (adminToken) {
    return { token: adminToken, source: "ADMIN_API_TOKEN" };
  }
  const cronSecret = (process.env.CRON_SECRET ?? "").trim();
  if (cronSecret) {
    return { token: cronSecret, source: "CRON_SECRET" };
  }
  return { token: "", source: null };
}

export interface AShareMarketSessionStatus {
  isClosed: boolean;
  isPreMarket: boolean;
  todayDate: string;
  previousTradingDate: string;
  sessionLabel: string;
  /** 当市场处于休市时段时，最近一次产生最新行情数据的北京时间截止点（ISO +08:00） */
  latestMarketDataCutoffIso: string | null;
}

export interface ASharePreMarketWindowStatus {
  isPreMarket: boolean;
  todayDate: string;
  previousTradingDate: string;
  reason: string | null;
}

/**
 * 判定当前北京时间是否处于交易日盘前未开盘窗口（00:00–09:29:59）：
 * - 在 09:30 正式连续竞价开盘前，上游实时行情当日成交量/成交额会提前归零，
 *   全市场 5,225 股扫描极易将全部标的误判为停牌（0 只）；
 * - 此时前端默认回退上一交易日完整收盘快照，主动重扫则按 `pre_market_no_data` 中止覆盖。
 */
export function isASharePreMarketWindow(
  now = new Date(),
  options?: { extraClosedDatesEnv?: string }
): ASharePreMarketWindowStatus {
  const bj = getBeijingClockParts(now);
  const tradingCheck = isAShareTradingDay(bj.dateStr, {
    extraClosedDatesEnv: options?.extraClosedDatesEnv,
  });
  const previousTradingDate = getPreviousAShareTradingDay(bj.dateStr, {
    extraClosedDatesEnv: options?.extraClosedDatesEnv,
  });

  if (tradingCheck.isTradingDay && bj.minutesOfDay < 9 * 60 + 30) {
    return {
      isPreMarket: true,
      todayDate: bj.dateStr,
      previousTradingDate,
      reason: "盘前未开盘（09:30 开盘后更新当日数据），当前展示上一交易日收盘快照",
    };
  }

  return {
    isPreMarket: false,
    todayDate: bj.dateStr,
    previousTradingDate,
    reason: null,
  };
}

/**
 * 计算当前时刻（Asia/Shanghai）的 A 股开休市状态与最新有效行情数据截止点。
 */
export function getAShareMarketSessionStatus(
  now = new Date(),
  options?: { extraClosedDatesEnv?: string }
): AShareMarketSessionStatus {
  const bj = getBeijingClockParts(now);
  const tradingCheck = isAShareTradingDay(bj.dateStr, {
    extraClosedDatesEnv: options?.extraClosedDatesEnv,
  });
  const prevTradeDay = getPreviousAShareTradingDay(bj.dateStr, {
    extraClosedDatesEnv: options?.extraClosedDatesEnv,
  });

  if (!tradingCheck.isTradingDay) {
    return {
      isClosed: true,
      isPreMarket: false,
      todayDate: bj.dateStr,
      previousTradingDate: prevTradeDay,
      sessionLabel: `休市（${tradingCheck.reason}）`,
      latestMarketDataCutoffIso: `${prevTradeDay}T15:05:00+08:00`,
    };
  }

  // 交易日盘前（00:00 ~ 09:29）：正式连续竞价尚未开盘，上游当日成交量/成交额常已归零，最新有效全市场收盘仍为上一交易日
  if (bj.minutesOfDay < 9 * 60 + 30) {
    return {
      isClosed: true,
      isPreMarket: true,
      todayDate: bj.dateStr,
      previousTradingDate: prevTradeDay,
      sessionLabel: "盘前未开盘（< 09:30）",
      latestMarketDataCutoffIso: `${prevTradeDay}T15:05:00+08:00`,
    };
  }

  // 交易日午间休市（11:35 ~ 12:59）：留 5 分钟收盘撮合/回传缓冲
  if (bj.minutesOfDay >= 11 * 60 + 35 && bj.minutesOfDay < 13 * 60) {
    return {
      isClosed: true,
      isPreMarket: false,
      todayDate: bj.dateStr,
      previousTradingDate: prevTradeDay,
      sessionLabel: "午间休市（11:30–13:00）",
      latestMarketDataCutoffIso: `${bj.dateStr}T11:30:00+08:00`,
    };
  }

  // 交易日盘后休市（>= 15:05）：留 5 分钟收盘终值落定缓冲
  if (bj.minutesOfDay >= 15 * 60 + 5) {
    return {
      isClosed: true,
      isPreMarket: false,
      todayDate: bj.dateStr,
      previousTradingDate: prevTradeDay,
      sessionLabel: "盘后已休市（>= 15:05）",
      latestMarketDataCutoffIso: `${bj.dateStr}T15:05:00+08:00`,
    };
  }

  return {
    isClosed: false,
    isPreMarket: false,
    todayDate: bj.dateStr,
    previousTradingDate: prevTradeDay,
    sessionLabel: bj.minutesOfDay < 12 * 60 ? "上午交易时段" : "下午交易时段",
    latestMarketDataCutoffIso: null,
  };
}

export type RescanCacheHitReason =
  | "recent_within_5m"
  | "market_closed_no_new_data"
  | "pre_market_no_data";

export interface RescanCachePolicyDecision {
  shouldUseCache: boolean;
  /** 为 true 表示当前处于盘前未开盘窗口，必须中止覆盖重扫（即使传了 force=true） */
  shouldAbortRescan?: boolean;
  reason:
    | RescanCacheHitReason
    | "incomplete_snapshot"
    | "force_rescan_requested"
    | "fresh_scan_needed";
  sessionLabel: string;
  previousTradingDate?: string;
  integrity?: FullMarketSnapshotIntegrity;
  remainingSec?: number;
  message?: string;
}

/**
 * 判断全市场 5,225 股重扫请求是否应直接复用最新已归档缓存快照：
 * 1. 先校验快照完整性（effectiveCount >= catalogTotal * 0.85 且标准目录 >= 4500）：
 *    不完整快照一律视为无效缓存（无论是否在 5 分钟内或休市日），强制放行补全重扫；
 * 2. 若云端 Supabase 已配置但当前最新快照未落云端 -> 放行一次扫描以完成云端归档；
 * 3. 若完整快照距上次成功归档不足 5 分钟 -> 直接复用最新快照（防止无冷却高频轰炸）；
 * 4. 若处于 A 股休市时段且完整快照已覆盖最近一次收盘/午休节点：
 *    - `force !== true`：直接复用缓存快照；
 *    - `force === true`（用户主动点击重扫按钮且已过冷却期）：允许绕过休市日拦截，强制重扫并归档覆盖。
 */
export function evaluateFullMarketRescanCachePolicy(
  latestSnapshot: {
    scanDate: string;
    generatedAt: string;
    storageBackend?: PersistenceBackend;
    breadth?: {
      totalActiveNonSt?: number | null;
      totalListedCatalog?: number | null;
    } | null;
  } | null,
  options?: {
    now?: Date;
    minIntervalMs?: number;
    supabaseConfigured?: boolean;
    extraClosedDatesEnv?: string;
    force?: boolean;
  }
): RescanCachePolicyDecision {
  const now = options?.now ?? new Date();
  const nowMs = now.getTime();
  const minIntervalMs = options?.minIntervalMs ?? FULL_MARKET_MIN_RESCAN_INTERVAL_MS;
  const supabaseConfigured = options?.supabaseConfigured ?? false;
  const force = Boolean(options?.force);
  const session = getAShareMarketSessionStatus(now, {
    extraClosedDatesEnv: options?.extraClosedDatesEnv,
  });

  // 门禁 0（最高优先级）：交易日 00:00–09:30 盘前未开盘窗口，上游成交量/成交额已归零，
  // 严禁执行重扫并覆盖云端快照（即便携带 force=true 亦按 pre_market_no_data 中止，直接回退展示上一交易日完整收盘快照）
  if (session.isPreMarket) {
    const integrity = latestSnapshot
      ? evaluateFullMarketSnapshotIntegrity(latestSnapshot.breadth)
      : undefined;
    return {
      shouldUseCache: Boolean(latestSnapshot && integrity?.isComplete),
      shouldAbortRescan: true,
      reason: "pre_market_no_data",
      sessionLabel: session.sessionLabel,
      previousTradingDate: session.previousTradingDate,
      integrity,
      message: `盘前未开盘（09:30 开盘后更新当日数据），上游当日成交额尚未产生，已中止覆盖并回退展示上一交易日（${session.previousTradingDate}）收盘快照。`,
    };
  }

  if (!latestSnapshot || !latestSnapshot.generatedAt) {
    return {
      shouldUseCache: false,
      reason: "fresh_scan_needed",
      sessionLabel: session.sessionLabel,
    };
  }

  // 门禁 1：快照完整性校验（最高优先级，残缺快照绝不复用）
  const integrity = evaluateFullMarketSnapshotIntegrity(latestSnapshot.breadth);
  if (!integrity.isComplete) {
    return {
      shouldUseCache: false,
      reason: "incomplete_snapshot",
      sessionLabel: session.sessionLabel,
      integrity,
      message: `${integrity.reason ?? "历史快照不完整"}，已视为无效缓存并放行全量补全重扫。`,
    };
  }

  // 门禁 2：若云端 Supabase 已配置但当前最新快照尚未落库到 Supabase，允许执行一次扫描以完成云端归档
  const isProperlyPersisted = supabaseConfigured
    ? latestSnapshot.storageBackend === "supabase"
    : latestSnapshot.storageBackend === "supabase" ||
      latestSnapshot.storageBackend === "local_json";

  if (!isProperlyPersisted) {
    return {
      shouldUseCache: false,
      reason: "fresh_scan_needed",
      sessionLabel: session.sessionLabel,
      integrity,
    };
  }

  const generatedAtMs = Date.parse(latestSnapshot.generatedAt);
  if (!Number.isFinite(generatedAtMs)) {
    return {
      shouldUseCache: false,
      reason: "fresh_scan_needed",
      sessionLabel: session.sessionLabel,
      integrity,
    };
  }

  // 门禁 3：完整快照 5 分钟新鲜度保护
  const ageMs = nowMs - generatedAtMs;
  if (ageMs >= 0 && ageMs < minIntervalMs) {
    const remainingSec = Math.max(1, Math.ceil((minIntervalMs - ageMs) / 1000));
    const remainMin = Math.floor(remainingSec / 60);
    const remainS = remainingSec % 60;
    const remainText = remainMin > 0 ? `${remainMin}分${remainS}秒` : `${remainS}秒`;
    return {
      shouldUseCache: true,
      reason: "recent_within_5m",
      sessionLabel: session.sessionLabel,
      integrity,
      remainingSec,
      message: `已有完整云端快照（${integrity.effectiveCount}/${integrity.catalogTotal} 只）且距上次成功扫描不足 5 分钟（约 ${remainText} 后可再次重扫），已直接返回最新归档快照。`,
    };
  }

  // 门禁 4：休市日无新行情保护（用户显式携带 force=true 时允许绕过休市拦截强制重扫）
  if (session.isClosed && session.latestMarketDataCutoffIso) {
    const cutoffMs = Date.parse(session.latestMarketDataCutoffIso);
    if (Number.isFinite(cutoffMs) && generatedAtMs >= cutoffMs) {
      if (force) {
        return {
          shouldUseCache: false,
          reason: "force_rescan_requested",
          sessionLabel: session.sessionLabel,
          integrity,
          message: `已收到主动强制重扫指令（force=true），绕过 ${session.sessionLabel} 缓存短路并执行全市场 5,225 股扫描。`,
        };
      }
      return {
        shouldUseCache: true,
        reason: "market_closed_no_new_data",
        sessionLabel: session.sessionLabel,
        integrity,
        message: `当前处于 ${session.sessionLabel}，完整收盘行情（${integrity.effectiveCount}/${integrity.catalogTotal} 只）已归档且无新行情变化，已直接返回最新缓存快照。`,
      };
    }
  }

  return {
    shouldUseCache: false,
    reason: "fresh_scan_needed",
    sessionLabel: session.sessionLabel,
    integrity,
  };
}
