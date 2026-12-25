import { NextResponse } from "next/server";
import {
  readLatestFullMarketDiscovery,
  runFullMarketDiscoveryScan,
} from "@/lib/research/full-market-scanner";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * GET /api/research/full-market
 * - 默认优先读取 Supabase（降级本地 JSON）最新全市场 5,225 股 + 巨潮公告快照；
 * - 传 ?force=true 或尚无归档时，立即执行全市场 5,225 股实时扫描与巨潮法定公告挖掘并落库。
 */
export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url);
    const force = searchParams.get("force") === "true";
    const date = searchParams.get("date")?.trim() || undefined;

    if (!force) {
      const cached = await readLatestFullMarketDiscovery(date);
      if (cached) {
        return NextResponse.json(
          { ...cached, fromCache: true },
          { headers: { "Cache-Control": "no-store" } }
        );
      }
    }

    const fresh = await runFullMarketDiscoveryScan({ lookbackDays: 7, persist: true });
    return NextResponse.json(
      { ...fresh, fromCache: false },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : "全市场扫描失败";
    return NextResponse.json(
      { error: message },
      { status: 500, headers: { "Cache-Control": "no-store" } }
    );
  }
}

export async function POST(request: Request) {
  try {
    const body = (await request.json().catch(() => ({}))) as { lookbackDays?: number };
    const lookbackDays = Math.min(30, Math.max(1, Number(body.lookbackDays ?? 7) || 7));
    const fresh = await runFullMarketDiscoveryScan({ lookbackDays, persist: true });
    return NextResponse.json(
      { ...fresh, fromCache: false },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : "全市场扫描失败";
    return NextResponse.json(
      { error: message },
      { status: 500, headers: { "Cache-Control": "no-store" } }
    );
  }
}
