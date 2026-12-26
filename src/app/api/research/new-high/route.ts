import { NextResponse } from "next/server";
import {
  guardSensitiveOperation,
  isAdminBearerAuthorized,
} from "@/lib/security/api-guard";
import {
  releaseOperationLock,
  tryAcquireOperationLock,
} from "@/lib/research/full-market-guard";
import {
  projectNewHighReportForStrictness,
  runNewHighHeteroScan,
  type StrategyStrictness,
} from "@/lib/research/new-high-engine";
import {
  listNewHighSnapshotVersions,
  readNewHighAuditSnapshot,
  saveNewHighAuditSnapshot,
} from "@/lib/research/new-high-store";
import { evaluateFullMarketSnapshotIntegrity } from "@/lib/research/ui-status-helpers";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

const NEW_HIGH_SCAN_LOCK_KEY = "new-high-5225-scan";

function parseStrictness(raw: string | null | undefined): StrategyStrictness {
  if (raw === "strict" || raw === "standard" || raw === "loose") return raw;
  return "standard";
}

function parseHistorySource(raw: string | null | undefined): "auto" | "live" | "supabase" {
  if (raw === "live" || raw === "supabase") return raw;
  return "auto";
}

/**
 * GET /api/research/new-high
 * A股 3/7/10日新高异构选股（方案二 + 方案三 + 高共振核心标杆）与 T+1 净期望 / t>2.85 多重检验独立审计接口
 *
 * 查询参数：
 * - `date=YYYY-MM-DD`：按扫描数据基准日回看历史归档快照；
 * - `version=<versionId>`：回看同日或历史指定时间戳版本；
 * - `strictness=strict|standard|loose`（默认 `standard`，单次扫描同时包含 `byStrictness` 三档快照以支持前端零延迟切换）；
 * - `historySource=auto|live|supabase`（预留全市场 >=1 年历史滚动快照表）；
 * - `force=true`：绕过缓存强制实时重扫全市场（受并发互斥锁与鉴权/冷却保护）。
 */
export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url);
    const force = searchParams.get("force") === "true";
    const date = searchParams.get("date")?.trim() || undefined;
    const versionId = searchParams.get("version")?.trim() || undefined;
    const strictness = parseStrictness(searchParams.get("strictness"));
    const historySource = parseHistorySource(searchParams.get("historySource"));
    let isAdmin = isAdminBearerAuthorized(request);

    if (!force) {
      const loaded = await readNewHighAuditSnapshot({ dateStr: date, versionId });
      if (loaded.report) {
        const projected = projectNewHighReportForStrictness(loaded.report, strictness);
        return NextResponse.json(
          {
            ...projected,
            found: true,
            fromCache: true,
            versionId: loaded.versionId,
            scanOutcome: loaded.scanOutcome,
            integrity: loaded.integrity,
            storageBackend: loaded.storageBackend,
            persistedToCloud: loaded.persistedToCloud,
            persistedToLocal: loaded.persistedToLocal,
            versions: loaded.versions,
            availableDates: loaded.availableDates,
          },
          { headers: { "Cache-Control": "no-store" } }
        );
      }

      // 显式指定历史日期或版本但云端/本地无归档：直接返回空态，不触发意外重扫
      if (date || versionId) {
        return NextResponse.json(
          {
            found: false,
            requestedDate: date ?? null,
            requestedVersionId: versionId ?? null,
            versions: loaded.versions,
            availableDates: loaded.availableDates,
          },
          { headers: { "Cache-Control": "no-store" } }
        );
      }

      // 首次初始化（数据库与本地均尚无任何历史快照）：执行一次首扫，完整则自动落库至 Supabase
      const initLock = tryAcquireOperationLock(NEW_HIGH_SCAN_LOCK_KEY);
      if (!initLock.acquired) {
        return NextResponse.json(
          {
            error: `新高审计全市场初始化扫描正在进行中（已执行 ${initLock.elapsedSec}s），请稍候刷新重试。`,
            code: "SCAN_IN_PROGRESS",
            retryAfterSec: initLock.retryAfterSec,
          },
          {
            status: 429,
            headers: {
              "Cache-Control": "no-store",
              "Retry-After": String(initLock.retryAfterSec),
            },
          }
        );
      }

      try {
        const fresh = await runNewHighHeteroScan({
          force: false,
          strictness,
          historySource,
          maxKlineStocks: 280,
          lookbackTradingDays: 105,
        });
        const saved = await saveNewHighAuditSnapshot(fresh);
        const meta = await listNewHighSnapshotVersions(90);
        return NextResponse.json(
          {
            ...fresh,
            found: true,
            fromCache: false,
            versionId: saved.versionId,
            scanOutcome: saved.scanOutcome,
            skippedIncomplete: saved.skippedIncomplete,
            integrity: saved.integrity,
            storageBackend: saved.storageBackend,
            persistedToCloud: saved.persistedToCloud,
            persistedToLocal: saved.persistedToLocal,
            versions: meta.versions,
            availableDates: meta.availableDates,
          },
          { headers: { "Cache-Control": "no-store" } }
        );
      } finally {
        releaseOperationLock(NEW_HIGH_SCAN_LOCK_KEY);
      }
    }

    // force=true GET 路径（保持鉴权与冷却保护）
    const guard = guardSensitiveOperation(request, {
      routeKey: "research:new-high:force",
      cooldownMs: 5 * 60_000,
    });
    if (!guard.ok) {
      const headers: Record<string, string> = { "Cache-Control": "no-store" };
      if (guard.retryAfterSec) headers["Retry-After"] = String(guard.retryAfterSec);
      return NextResponse.json(
        { error: guard.error, retryAfterSec: guard.retryAfterSec, scanOutcome: "failed" },
        { status: guard.status, headers }
      );
    }
    isAdmin = guard.isAdmin;

    const lock = tryAcquireOperationLock(NEW_HIGH_SCAN_LOCK_KEY);
    if (!lock.acquired) {
      return NextResponse.json(
        {
          error: `新高审计全市场扫描正在进行中（已执行 ${lock.elapsedSec}s），请勿重复触发。`,
          code: "SCAN_IN_PROGRESS",
          retryAfterSec: lock.retryAfterSec,
          scanOutcome: "failed",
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
      const maxStocksRaw = Number(searchParams.get("maxStocks"));
      const maxCap = isAdmin ? 360 : 280;
      const maxKlineStocks =
        Number.isFinite(maxStocksRaw) && maxStocksRaw >= 120
          ? Math.min(maxCap, Math.round(maxStocksRaw))
          : 280;

      const report = await runNewHighHeteroScan({
        force: true,
        strictness,
        historySource,
        maxKlineStocks,
        lookbackTradingDays: 105,
      });

      const integrity = evaluateFullMarketSnapshotIntegrity({
        totalActiveNonSt: report.marketCircuit.totalActiveNonSt,
        totalListedCatalog: report.marketCircuit.totalCatalog,
      });

      let versionId = report.generatedAt;
      let storageBackend: "supabase" | "local_json" | "none" = "none";
      let persistedToCloud = false;
      let persistedToLocal = false;
      let skippedIncomplete = !integrity.isComplete;

      if (isAdmin) {
        const saved = await saveNewHighAuditSnapshot(report);
        versionId = saved.versionId;
        storageBackend = saved.storageBackend;
        persistedToCloud = saved.persistedToCloud;
        persistedToLocal = saved.persistedToLocal;
        skippedIncomplete = saved.skippedIncomplete;
      }

      const meta = await listNewHighSnapshotVersions(90);
      return NextResponse.json(
        {
          ...report,
          found: true,
          fromCache: false,
          versionId,
          scanOutcome: integrity.isComplete ? "success" : "incomplete",
          skippedIncomplete,
          integrity,
          storageBackend,
          persistedToCloud,
          persistedToLocal,
          versions: meta.versions,
          availableDates: meta.availableDates,
        },
        { headers: { "Cache-Control": "no-store" } }
      );
    } finally {
      releaseOperationLock(NEW_HIGH_SCAN_LOCK_KEY);
    }
  } catch (err) {
    const message =
      err instanceof Error ? err.message : "3/7/10日新高异构审计扫描失败";
    return NextResponse.json(
      { error: message, scanOutcome: "failed" },
      { status: 500, headers: { "Cache-Control": "no-store" } }
    );
  }
}

/**
 * POST /api/research/new-high
 * 管理员 / 服务端代理专用「强制实时重扫」入口：
 * - 强制要求管理员 Bearer 鉴权（生产环境 Fail-Closed）；
 * - 强制并发互斥锁（扫描进行中直接返回 429）；
 * - 绕过内存缓存与休市短路，执行全市场 ~5,225 股扫描、新高异构筛选与 P0-1 排雷；
 * - 完整性校验：完整快照写入 Supabase `new_high_audit_snapshots`；残缺快照不覆盖已有完整快照。
 */
export async function POST(request: Request) {
  const guard = guardSensitiveOperation(request, {
    routeKey: "research:new-high:post",
    cooldownMs: 60_000,
    requireAdminInProd: true,
  });
  if (!guard.ok) {
    const headers: Record<string, string> = { "Cache-Control": "no-store" };
    if (guard.retryAfterSec) headers["Retry-After"] = String(guard.retryAfterSec);
    return NextResponse.json(
      { error: guard.error, retryAfterSec: guard.retryAfterSec, scanOutcome: "failed" },
      { status: guard.status, headers }
    );
  }

  const lock = tryAcquireOperationLock(NEW_HIGH_SCAN_LOCK_KEY);
  if (!lock.acquired) {
    return NextResponse.json(
      {
        error: `新高审计全市场扫描正在进行中（已执行 ${lock.elapsedSec}s），请稍候完成后再试，请勿重复点击。`,
        code: "SCAN_IN_PROGRESS",
        retryAfterSec: lock.retryAfterSec,
        scanOutcome: "failed",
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
      strictness?: string;
      historySource?: string;
      maxStocks?: number;
    };
    const strictness = parseStrictness(searchParams.get("strictness") ?? body.strictness);
    const historySource = parseHistorySource(
      searchParams.get("historySource") ?? body.historySource
    );
    const maxStocksRaw = Number(body.maxStocks ?? searchParams.get("maxStocks"));
    const maxKlineStocks =
      Number.isFinite(maxStocksRaw) && maxStocksRaw >= 120
        ? Math.min(360, Math.round(maxStocksRaw))
        : 280;

    const report = await runNewHighHeteroScan({
      force: true,
      strictness,
      historySource,
      maxKlineStocks,
      lookbackTradingDays: 105,
    });

    const saved = await saveNewHighAuditSnapshot(report);
    const meta = await listNewHighSnapshotVersions(90);

    return NextResponse.json(
      {
        ...report,
        found: true,
        fromCache: false,
        versionId: saved.versionId,
        scanOutcome: saved.scanOutcome,
        skippedIncomplete: saved.skippedIncomplete,
        integrity: saved.integrity,
        storageBackend: saved.storageBackend,
        persistedToCloud: saved.persistedToCloud,
        persistedToLocal: saved.persistedToLocal,
        versions: meta.versions,
        availableDates: meta.availableDates,
      },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch (err) {
    const message =
      err instanceof Error ? err.message : "3/7/10日新高异构审计重扫失败";
    return NextResponse.json(
      { error: message, scanOutcome: "failed" },
      { status: 500, headers: { "Cache-Control": "no-store" } }
    );
  } finally {
    releaseOperationLock(NEW_HIGH_SCAN_LOCK_KEY);
  }
}
