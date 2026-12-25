import { NextRequest, NextResponse } from "next/server";
import { getStocksSnapshot, getSuggestedCacheSeconds } from "@/lib/data/ths-adapter";
import { parseDataMode } from "@/lib/data/ths-config";

/**
 * 选股看板数据接口（默认 Node.js Runtime / Fluid Compute）
 * 支持查询参数：?mode=mock|auto（严禁通过 URL 参数传入任何密钥）
 */
export async function GET(request: NextRequest) {
  const modeParam = request.nextUrl.searchParams.get("mode");
  const mode = modeParam ? parseDataMode(modeParam) : undefined;

  const data = await getStocksSnapshot({ mode });
  const ttl = data.meta.source === "ths" ? getSuggestedCacheSeconds() : 60;

  return NextResponse.json(data, {
    headers: {
      "Cache-Control": `public, s-maxage=${ttl}, stale-while-revalidate=${ttl * 2}`,
    },
  });
}
