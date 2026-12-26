import { NextResponse } from "next/server";
import { guardSensitiveOperation } from "@/lib/security/api-guard";
import {
  getSupabaseServerStatus,
  testSupabasePersistenceTables,
} from "@/lib/supabase/server";
import type { ArchiveTrackRequestItem } from "@/lib/research/archive-tracker";
import { trackArchivedSnapshotsLive } from "@/lib/research/archive-tracker-server";
import { createSnapshotFingerprint } from "@/lib/research/scorers";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/research/archive
 * 返回云端归档存储状态（Supabase 是否已配置，传 ?verify=true 时实测云端建表连通性）与统一规范提醒，绝不返回虚构样本。
 */
export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const shouldVerify = searchParams.get("verify") === "true";
  if (shouldVerify) {
    const guard = guardSensitiveOperation(request, {
      routeKey: "research:archive:verify",
      cooldownMs: 30_000,
      requireAdminInProd: true,
    });
    if (!guard.ok) {
      const headers: Record<string, string> = { "Cache-Control": "no-store" };
      if (guard.retryAfterSec) headers["Retry-After"] = String(guard.retryAfterSec);
      return NextResponse.json(
        { error: guard.error },
        { status: guard.status, headers }
      );
    }
  }
  const supabase = getSupabaseServerStatus();
  const persistenceCheck = shouldVerify ? await testSupabasePersistenceTables() : undefined;

  return NextResponse.json(
    {
      storageMode: supabase.readyForServerPersistence
        ? "supabase_cloud_persistence"
        : supabase.readyForCloudSync
        ? "supabase_ready"
        : "local_browser_immutable",
      supabase,
      persistenceCheck,
      immutableEnforced: true,
      note: supabase.readyForServerPersistence
        ? "已启用 Supabase 云端服务端持久化（每日扫描快照 daily_scan_snapshots 与周期复盘 period_reviews 自动落库，本地 JSON 作为降级备份）。"
        : supabase.readyForCloudSync
        ? "已配置 Supabase URL 与 Anon Key；补充 SUPABASE_SERVICE_ROLE_KEY 并执行 schema.sql 后即可启用每日扫描与复盘云端持久化。"
        : "当前未配置 Supabase，预测档案采用本机浏览器只追加存储，每日扫描与复盘使用本地 JSON 降级；配置 Supabase 后可自动切换云端持久化。",
    },
    { headers: { "Cache-Control": "no-store" } }
  );
}

/**
 * POST /api/research/archive
 * 1. `action: "track"`：批量按真实日 K 线计算归档标的的「预期 vs 实盘」跟踪结果（T+1/最新收盘、区间高低、触发买入、扣费净收益）；
 * 2. 默认：服务端校验预测快照必填要素（统一规范第 6、9 条）并生成防篡改指纹。
 */
export async function POST(request: Request) {
  try {
    const body = (await request.json()) as Record<string, unknown>;

    if (body.action === "track") {
      const rawItems = Array.isArray(body.items) ? body.items : [];
      const items: ArchiveTrackRequestItem[] = rawItems
        .filter((x): x is Record<string, unknown> => x !== null && typeof x === "object")
        .slice(0, 60)
        .map((x) => {
          const toOptNum = (v: unknown) => {
            const n = typeof v === "number" ? v : Number(v);
            return v !== null && v !== undefined && v !== "" && Number.isFinite(n) ? n : null;
          };
          return {
            snapshotId: String(x.snapshotId ?? ""),
            stockCode: String(x.stockCode ?? "").trim().toUpperCase(),
            stockName: typeof x.stockName === "string" ? x.stockName : undefined,
            scanDate: String(x.scanDate ?? "").slice(0, 10),
            latestCloseAtFreeze: toOptNum(x.latestCloseAtFreeze),
            buyZoneLow: toOptNum(x.buyZoneLow),
            buyZoneHigh: toOptNum(x.buyZoneHigh),
            maxAcceptablePrice: toOptNum(x.maxAcceptablePrice),
            takeProfit1: toOptNum(x.takeProfit1),
            stopLossTrigger: toOptNum(x.stopLossTrigger),
          };
        })
        .filter((x) => Boolean(x.snapshotId && x.stockCode && /^\d{4}-\d{2}-\d{2}$/.test(x.scanDate)));

      const tracks = await trackArchivedSnapshotsLive(items);
      return NextResponse.json(
        { ok: true, trackedAt: new Date().toISOString(), tracks },
        { headers: { "Cache-Control": "no-store" } }
      );
    }

    const guard = guardSensitiveOperation(request, {
      routeKey: "research:archive:post",
      cooldownMs: 5_000,
    });
    if (!guard.ok) {
      const headers: Record<string, string> = { "Cache-Control": "no-store" };
      if (guard.retryAfterSec) headers["Retry-After"] = String(guard.retryAfterSec);
      return NextResponse.json(
        { ok: false, error: guard.error },
        { status: guard.status, headers }
      );
    }

    const stockCode = String(body.stockCode ?? "").trim().toUpperCase();
    const stockName = String(body.stockName ?? "").trim();
    const coreThesis = String(body.coreThesis ?? "").trim();
    const systemId = String(body.systemId ?? "").trim();

    if (!stockCode || !stockName || !coreThesis || !systemId) {
      return NextResponse.json(
        {
          ok: false,
          error: "缺少必填研究要素（股票代码、名称、所属体系与核心推荐理由），按统一规范禁止入档。",
        },
        { status: 400 }
      );
    }

    const frozenAt = new Date().toISOString();
    const snapshotHash = createSnapshotFingerprint({
      ...body,
      stockCode,
      stockName,
      coreThesis,
      frozenAt,
    });

    return NextResponse.json(
      {
        ok: true,
        frozenAt,
        snapshotHash,
        immutable: true,
      },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch {
    return NextResponse.json(
      { ok: false, error: "请求体格式无效" },
      { status: 400 }
    );
  }
}
