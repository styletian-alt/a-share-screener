import { NextResponse } from "next/server";
import { runNewHighHeteroScan } from "@/lib/research/new-high-engine";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * GET /api/research/new-high
 * A股 3/7/10日新高异构选股（方案二 + 方案三）与 T+1 净期望 / t>2.85 多重检验独立审计接口
 * - 支持 ?force=true 绕过 10 分钟服务端缓存重新拉取全市场行情、105 日前复权 K 线与 P0-1 法定公告排雷。
 */
export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url);
    const force = searchParams.get("force") === "true";
    const maxStocksRaw = Number(searchParams.get("maxStocks"));
    const maxKlineStocks =
      Number.isFinite(maxStocksRaw) && maxStocksRaw >= 120
        ? Math.min(360, Math.round(maxStocksRaw))
        : 280;

    const report = await runNewHighHeteroScan({
      force,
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
