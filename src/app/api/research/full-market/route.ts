import { NextResponse } from "next/server";
import { guardSensitiveOperation } from "@/lib/security/api-guard";
import { isSupabaseServerPersistenceConfigured } from "@/lib/supabase/server";
import {
  evaluateFullMarketRescanCachePolicy,
  isASharePreMarketWindow,
  releaseOperationLock,
  tryAcquireOperationLock,
} from "@/lib/research/full-market-guard";
import {
  FullMarketScanGuardError,
  readFullMarketDiscoveryWithVersions,
  runFullMarketDiscoveryScan,
} from "@/lib/research/full-market-scanner";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

const FULL_MARKET_SCAN_LOCK_KEY = "full-market-5225-scan";

/**
 * GET /api/research/full-market
 * - 默认只读返回 Supabase（降级本地 JSON）最新完整已归档的全市场 5,225 股 + 巨潮公告快照，
 *   自动过滤 `effectiveCount === 0` 的历史脏快照；
 * - 交易日盘前窗口（北京时间 00:00–09:30）默认自动回退展示上一交易日最新完整收盘快照，并附带 `preMarketNotice`；
 * - 支持 `?date=YYYY-MM-DD` 与 `&version=<versionId>` 按日期/版本回看历史雷达；
 * - 传 `?force=true` 时受盘前硬拦截（`pre_market_no_data`）、互斥锁、5 分钟新鲜度与休市缓存保护。
 */
export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url);
    const force = searchParams.get("force") === "true";
    const bypassCache = searchParams.get("bypassCache") === "true";
    const date = searchParams.get("date")?.trim() || undefined;
    const versionId = searchParams.get("version")?.trim() || undefined;
    const preMarket = isASharePreMarketWindow();

    if (!force) {
      // 交易日 09:30 前未指定日期或查询今日时，自动回退展示上一交易日最新完整收盘快照
      const shouldFallbackPrevDay =
        preMarket.isPreMarket && (!date || date === preMarket.todayDate);

      const loaded = await readFullMarketDiscoveryWithVersions({
        dateStr: shouldFallbackPrevDay ? undefined : date,
        versionId: shouldFallbackPrevDay ? undefined : versionId,
        maxDate: shouldFallbackPrevDay ? preMarket.previousTradingDate : undefined,
      });

      if (loaded.report) {
        return NextResponse.json(
          {
            ...loaded.report,
            found: true,
            fromCache: true,
            preMarketFallback: shouldFallbackPrevDay,
            preMarketNotice: shouldFallbackPrevDay ? preMarket.reason : null,
            sessionLabel: preMarket.isPreMarket ? "盘前未开盘（< 09:30）" : undefined,
            availableDates: loaded.availableDates,
            versionsForDate: loaded.versionsForDate,
          },
          { headers: { "Cache-Control": "no-store" } }
        );
      }

      return NextResponse.json(
        {
          found: false,
          requestedDate: date ?? null,
          preMarketFallback: shouldFallbackPrevDay,
          preMarketNotice: shouldFallbackPrevDay ? preMarket.reason : null,
          availableDates: loaded.availableDates,
          versionsForDate: [],
        },
        { headers: { "Cache-Control": "no-store" } }
      );
    }

    const guard = guardSensitiveOperation(request, {
      routeKey: "research:full-market:get-scan",
      cooldownMs: 5 * 60_000,
    });
    if (!guard.ok) {
      const headers: Record<string, string> = { "Cache-Control": "no-store" };
      if (guard.retryAfterSec) headers["Retry-After"] = String(guard.retryAfterSec);
      return NextResponse.json(
        { error: guard.error, retryAfterSec: guard.retryAfterSec },
        { status: guard.status, headers }
      );
    }

    const lock = tryAcquireOperationLock(FULL_MARKET_SCAN_LOCK_KEY);
    if (!lock.acquired) {
      return NextResponse.json(
        {
          error: `全市场 5,225 股扫描正在进行中（已执行 ${lock.elapsedSec}s），请勿重复触发，请稍候再试。`,
          code: "SCAN_IN_PROGRESS",
          retryAfterSec: lock.retryAfterSec,
        },
        {
          status: 429,
          headers: {
            "Cache-Control": "no-store",
            "Retry-After": String(lock.retryAfterSec),
          },
        }
      );
    }

    try {
      const latest = await readFullMarketDiscoveryWithVersions({
        maxDate: preMarket.isPreMarket ? preMarket.previousTradingDate : undefined,
      });
      const policy = evaluateFullMarketRescanCachePolicy(latest.report, {
        supabaseConfigured: isSupabaseServerPersistenceConfigured(),
        force: true,
      });

      // 盘前窗口硬拦截（00:00–09:30）：禁止覆盖快照，明确返回 pre_market_no_data 并回退上一交易日完整快照
      if (policy.shouldAbortRescan || policy.reason === "pre_market_no_data") {
        return NextResponse.json(
          {
            ...(latest.report ?? {}),
            found: Boolean(latest.report),
            fromCache: true,
            code: "pre_market_no_data",
            preMarketFallback: true,
            preMarketNotice: preMarket.reason,
            cacheHitReason: "pre_market_no_data",
            cacheNotice: policy.message,
            sessionLabel: policy.sessionLabel,
            availableDates: latest.availableDates,
            versionsForDate: latest.versionsForDate,
          },
          { headers: { "Cache-Control": "no-store" } }
        );
      }

      if (!(bypassCache && guard.isAdmin) && policy.shouldUseCache && latest.report) {
        return NextResponse.json(
          {
            ...latest.report,
            found: true,
            fromCache: true,
            cacheHitReason: policy.reason,
            cacheNotice: policy.message,
            sessionLabel: policy.sessionLabel,
            cooldownRemainingSec: policy.remainingSec ?? 60,
            availableDates: latest.availableDates,
            versionsForDate: latest.versionsForDate,
          },
          { headers: { "Cache-Control": "no-store" } }
        );
      }

      try {
        // 仅管理员鉴权请求允许写覆 Supabase 云端快照；普通未鉴权 GET ?force=true 保持不覆写云端表
        const fresh = await runFullMarketDiscoveryScan({
          lookbackDays: 7,
          persist: guard.isAdmin,
        });
        const refreshedMeta = await readFullMarketDiscoveryWithVersions({
          dateStr: fresh.scanDate,
        });
        return NextResponse.json(
          {
            ...fresh,
            found: true,
            fromCache: false,
            cacheHitReason: null,
            cacheNotice: null,
            sessionLabel: policy.sessionLabel,
            cooldownRemainingSec: 60,
            availableDates: refreshedMeta.availableDates,
            versionsForDate: refreshedMeta.versionsForDate,
          },
          { headers: { "Cache-Control": "no-store" } }
        );
      } catch (scanErr) {
        if (scanErr instanceof FullMarketScanGuardError && scanErr.code === "pre_market_no_data") {
          return NextResponse.json(
            {
              ...(latest.report ?? {}),
              found: Boolean(latest.report),
              fromCache: true,
              code: "pre_market_no_data",
              preMarketFallback: true,
              preMarketNotice:
                preMarket.reason ??
                "盘前未开盘（09:30 开盘后更新当日数据），当前展示上一交易日收盘快照",
              cacheHitReason: "pre_market_no_data",
              cacheNotice: scanErr.message,
              upstreamDiagnostics: scanErr.diagnostics,
              sessionLabel: policy.sessionLabel,
              availableDates: latest.availableDates,
              versionsForDate: latest.versionsForDate,
            },
            { headers: { "Cache-Control": "no-store" } }
          );
        }
        throw scanErr;
      }
    } finally {
      releaseOperationLock(FULL_MARKET_SCAN_LOCK_KEY);
    }
  } catch (err) {
    if (err instanceof FullMarketScanGuardError) {
      return NextResponse.json(
        {
          error: err.message,
          code: err.code,
          upstreamDiagnostics: err.diagnostics,
        },
        { status: 502, headers: { "Cache-Control": "no-store" } }
      );
    }
    const message = err instanceof Error ? err.message : "全市场扫描失败";
    return NextResponse.json(
      { error: message },
      { status: 500, headers: { "Cache-Control": "no-store" } }
    );
  }
}

/**
 * POST /api/research/full-market
 * 管理员/服务端代理重扫入口：
 * - 交易日 09:30 前盘前硬拦截（返回 `pre_market_no_data` 并保留上一交易日收盘快照，绝不落盘 0 只空快照）；
 * - 强制执行并发互斥锁（扫描进行中直接返回 429）；
 * - 写入前强制执行完整性门禁（`effectiveCount >= 4500 && >= 85%`），09:30 后若上游返回 0 只/异常则透出上游状态码与报错。
 */
export async function POST(request: Request) {
  const guard = guardSensitiveOperation(request, {
    routeKey: "research:full-market:post",
    cooldownMs: 5 * 60_000,
    requireAdminInProd: true,
  });
  if (!guard.ok) {
    const headers: Record<string, string> = { "Cache-Control": "no-store" };
    if (guard.retryAfterSec) headers["Retry-After"] = String(guard.retryAfterSec);
    return NextResponse.json(
      { error: guard.error, retryAfterSec: guard.retryAfterSec },
      { status: guard.status, headers }
    );
  }

  const lock = tryAcquireOperationLock(FULL_MARKET_SCAN_LOCK_KEY);
  if (!lock.acquired) {
    return NextResponse.json(
      {
        error: `全市场 5,225 股扫描正在进行中（已执行 ${lock.elapsedSec}s），请稍候完成后再试，请勿重复点击。`,
        code: "SCAN_IN_PROGRESS",
        retryAfterSec: lock.retryAfterSec,
      },
      {
        status: 429,
        headers: {
          "Cache-Control": "no-store",
          "Retry-After": String(lock.retryAfterSec),
        },
      }
    );
  }

  try {
    const { searchParams } = new URL(request.url);
    const body = (await request.json().catch(() => ({}))) as {
      lookbackDays?: number;
      force?: boolean;
      bypassCache?: boolean;
    };
    const lookbackDays = Math.min(30, Math.max(1, Number(body.lookbackDays ?? 7) || 7));
    const force = searchParams.get("force") === "true" || Boolean(body.force);
    const bypassCache = Boolean(body.bypassCache);
    const preMarket = isASharePreMarketWindow();

    const latest = await readFullMarketDiscoveryWithVersions({
      maxDate: preMarket.isPreMarket ? preMarket.previousTradingDate : undefined,
    });
    const policy = evaluateFullMarketRescanCachePolicy(latest.report, {
      supabaseConfigured: isSupabaseServerPersistenceConfigured(),
      force,
    });

    // 交易日 09:30 前盘前硬拦截：严禁覆盖或写入 0 只空快照
    if (policy.shouldAbortRescan || policy.reason === "pre_market_no_data") {
      return NextResponse.json(
        {
          ...(latest.report ?? {}),
          found: Boolean(latest.report),
          fromCache: true,
          code: "pre_market_no_data",
          preMarketFallback: true,
          preMarketNotice: preMarket.reason,
          cacheHitReason: "pre_market_no_data",
          cacheNotice: policy.message,
          sessionLabel: policy.sessionLabel,
          availableDates: latest.availableDates,
          versionsForDate: latest.versionsForDate,
        },
        { headers: { "Cache-Control": "no-store" } }
      );
    }

    if (!bypassCache && policy.shouldUseCache && latest.report) {
      return NextResponse.json(
        {
          ...latest.report,
          found: true,
          fromCache: true,
          cacheHitReason: policy.reason,
          cacheNotice: policy.message,
          sessionLabel: policy.sessionLabel,
          cooldownRemainingSec: policy.remainingSec ?? 60,
          availableDates: latest.availableDates,
          versionsForDate: latest.versionsForDate,
        },
        { headers: { "Cache-Control": "no-store" } }
      );
    }

    try {
      const fresh = await runFullMarketDiscoveryScan({ lookbackDays, persist: true });
      const refreshedMeta = await readFullMarketDiscoveryWithVersions({
        dateStr: fresh.scanDate,
      });

      const repairedNote =
        policy.reason === "incomplete_snapshot"
          ? `已补全覆盖原有残缺快照（最新实扫 ${fresh.breadth.totalActiveNonSt}/${fresh.breadth.totalListedCatalog} 只）并归档至 Supabase 云端。`
          : fresh.persistedToCloud
          ? `已完成全市场 5,225 股实时重扫（实扫 ${fresh.breadth.totalActiveNonSt}/${fresh.breadth.totalListedCatalog} 只）并归档至 Supabase 云端。`
          : fresh.persistedToLocal
          ? "已完成全市场 5,225 股重扫并保存至本地 JSON（未检测到 Supabase 写入权限）。"
          : "已完成本次扫描，但云端与本地均未能持久化，请检查 Supabase 配置。";

      return NextResponse.json(
        {
          ...fresh,
          found: true,
          fromCache: false,
          cacheHitReason: null,
          repairedIncomplete: policy.reason === "incomplete_snapshot",
          cacheNotice: repairedNote,
          sessionLabel: policy.sessionLabel,
          cooldownRemainingSec: 60,
          availableDates: refreshedMeta.availableDates,
          versionsForDate: refreshedMeta.versionsForDate,
        },
        { headers: { "Cache-Control": "no-store" } }
      );
    } catch (scanErr) {
      if (scanErr instanceof FullMarketScanGuardError && scanErr.code === "pre_market_no_data") {
        return NextResponse.json(
          {
            ...(latest.report ?? {}),
            found: Boolean(latest.report),
            fromCache: true,
            code: "pre_market_no_data",
            preMarketFallback: true,
            preMarketNotice:
              preMarket.reason ??
              "盘前未开盘（09:30 开盘后更新当日数据），当前展示上一交易日收盘快照",
            cacheHitReason: "pre_market_no_data",
            cacheNotice: scanErr.message,
            upstreamDiagnostics: scanErr.diagnostics,
            sessionLabel: policy.sessionLabel,
            availableDates: latest.availableDates,
            versionsForDate: latest.versionsForDate,
          },
          { headers: { "Cache-Control": "no-store" } }
        );
      }
      throw scanErr;
    }
  } catch (err) {
    if (err instanceof FullMarketScanGuardError) {
      return NextResponse.json(
        {
          error: err.message,
          code: err.code,
          upstreamDiagnostics: err.diagnostics,
        },
        { status: 502, headers: { "Cache-Control": "no-store" } }
      );
    }
    const message = err instanceof Error ? err.message : "全市场扫描失败";
    return NextResponse.json(
      { error: message },
      { status: 500, headers: { "Cache-Control": "no-store" } }
    );
  } finally {
    releaseOperationLock(FULL_MARKET_SCAN_LOCK_KEY);
  }
}
