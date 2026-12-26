import { NextResponse } from "next/server";
import {
  guardSensitiveOperation,
  isAdminBearerAuthorized,
} from "@/lib/security/api-guard";
import {
  runNewHighHeteroScan,
  type StrategyStrictness,
} from "@/lib/research/new-high-engine";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

function parseStrictness(raw: string | null): StrategyStrictness {
  if (raw === "strict" || raw === "standard" || raw === "loose") return raw;
  return "standard";
}

function parseHistorySource(raw: string | null): "auto" | "live" | "supabase" {
  if (raw === "live" || raw === "supabase") return raw;
  return "auto";
}

/**
 * GET /api/research/new-high
 * A股 3/7/10日新高异构选股（方案二 + 方案三 + 高共振核心标杆）与 T+1 净期望 / t>2.85 多重检验独立审计接口
 *
 * 查询参数：
 * - `strictness=strict|standard|loose`（默认 `standard`，单次扫描同时返回 `byStrictness` 三档预计算快照以支持前端零延迟切换）
 * - `historySource=auto|live|supabase`（预留从 Supabase `new_high_daily_panel_snapshots` 读取全市场 >=1 年历史滚动快照接口）
 * - `force=true` 绕过 10 分钟服务端缓存重扫全市场行情、前复权日线与 P0-1 法定公告排雷（受冷却与鉴权保护）
 */
export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url);
    const force = searchParams.get("force") === "true";
    const strictness = parseStrictness(searchParams.get("strictness"));
    const historySource = parseHistorySource(searchParams.get("historySource"));
    let isAdmin = isAdminBearerAuthorized(request);

    if (force) {
      const guard = guardSensitiveOperation(request, {
        routeKey: "research:new-high:force",
        cooldownMs: 5 * 60_000,
      });
      if (!guard.ok) {
        const headers: Record<string, string> = { "Cache-Control": "no-store" };
        if (guard.retryAfterSec) headers["Retry-After"] = String(guard.retryAfterSec);
        return NextResponse.json(
          { error: guard.error },
          { status: guard.status, headers }
        );
      }
      isAdmin = guard.isAdmin;
    }

    const maxStocksRaw = Number(searchParams.get("maxStocks"));
    const maxCap = isAdmin ? 360 : 280;
    const maxKlineStocks =
      Number.isFinite(maxStocksRaw) && maxStocksRaw >= 120
        ? Math.min(maxCap, Math.round(maxStocksRaw))
        : 280;

    const report = await runNewHighHeteroScan({
      force,
      strictness,
      historySource,
      maxKlineStocks,
      lookbackTradingDays: 105,
    });

    return NextResponse.json(report, {
      headers: { "Cache-Control": "no-store" },
    });
  } catch (err) {
    const message =
      err instanceof Error ? err.message : "3/7/10日新高异构审计扫描失败";
    return NextResponse.json(
      { error: message },
      { status: 500, headers: { "Cache-Control": "no-store" } }
    );
  }
}
