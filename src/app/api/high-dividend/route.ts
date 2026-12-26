import { NextRequest, NextResponse } from "next/server";
import {
  getHighDividendPool,
  type HighDividendPoolScope,
} from "@/lib/data/high-dividend-scanner";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * GET /api/high-dividend?scope=bluechip|all_market
 * 高股息独立模块数据接口：
 * - `scope=bluechip`（默认）：基础蓝筹池（48 只），含公开财报 ROE + 红利质量标签 + 短周期/休市缓存；
 * - `scope=all_market`：全市场 5,225 股初筛 TTM 股息率 ≥ 3% 标的池 + 东财 ROE 与 5 年分红连续性评估。
 */
export async function GET(request: NextRequest) {
  try {
    const scopeParam = request.nextUrl.searchParams.get("scope");
    const scope: HighDividendPoolScope =
      scopeParam === "all_market" ? "all_market" : "bluechip";
    const force = request.nextUrl.searchParams.get("force") === "true";

    const data = await getHighDividendPool({ scope, force });
    return NextResponse.json(data, {
      headers: { "Cache-Control": "no-store" },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "加载高股息筛选数据失败";
    return NextResponse.json(
      { error: message },
      { status: 500, headers: { "Cache-Control": "no-store" } }
    );
  }
}
