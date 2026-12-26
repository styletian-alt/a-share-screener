import { NextResponse } from "next/server";
import { guardSensitiveOperation } from "@/lib/security/api-guard";
import { isSupabaseServerPersistenceConfigured } from "@/lib/supabase/server";
import {
  evaluateFullMarketRescanCachePolicy,
  releaseOperationLock,
  tryAcquireOperationLock,
} from "@/lib/research/full-market-guard";
import {
  readFullMarketDiscoveryWithVersions,
  runFullMarketDiscoveryScan,
} from "@/lib/research/full-market-scanner";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

const FULL_MARKET_SCAN_LOCK_KEY = "full-market-5225-scan";

/**
 * GET /api/research/full-market
 * - 默认只读返回 Supabase（降级本地 JSON）最新已归档的全市场 5,225 股 + 巨潮公告快照，
 *   并附带可选 `availableDates`（历史快照日期）与 `versionsForDate`（当日历史快照版本）；
 * - 支持 `?date=YYYY-MM-DD` 与 `&version=<versionId>` 按日期/版本回看历史雷达；
 * - 传 `?force=true` 时受互斥锁、5 分钟新鲜度与休市缓存保护，防止频繁重复拉取上游接口。
 */
export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url);
    const force = searchParams.get("force") === "true";
    const bypassCache = searchParams.get("bypassCache") === "true";
    const date = searchParams.get("date")?.trim() || undefined;
    const versionId = searchParams.get("version")?.trim() || undefined;

    if (!force) {
      const loaded = await readFullMarketDiscoveryWithVersions({
        dateStr: date,
        versionId,
      });

      if (loaded.report) {
        return NextResponse.json(
          {
            ...loaded.report,
            found: true,
            fromCache: true,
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
      const latest = await readFullMarketDiscoveryWithVersions();
      const policy = evaluateFullMarketRescanCachePolicy(latest.report, {
        supabaseConfigured: isSupabaseServerPersistenceConfigured(),
        force: true,
      });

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
    } finally {
      releaseOperationLock(FULL_MARKET_SCAN_LOCK_KEY);
    }
  } catch (err) {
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
 * - 强制执行并发互斥锁（扫描进行中直接返回 429）；
 * - 默认启用 5 分钟新鲜度 + A 股休市无新行情缓存保护（传 `bypassCache: true` 可由定时任务强刷）；
 * - 真实执行后强制 `persist: true` 写入 Supabase `market_discovery_snapshots` 与 `market_breadth_daily`。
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

    const latest = await readFullMarketDiscoveryWithVersions();
    const policy = evaluateFullMarketRescanCachePolicy(latest.report, {
      supabaseConfigured: isSupabaseServerPersistenceConfigured(),
      force,
    });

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
  } catch (err) {
    const message = err instanceof Error ? err.message : "全市场扫描失败";
    return NextResponse.json(
      { error: message },
      { status: 500, headers: { "Cache-Control": "no-store" } }
    );
  } finally {
    releaseOperationLock(FULL_MARKET_SCAN_LOCK_KEY);
  }
}
