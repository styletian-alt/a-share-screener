import { NextResponse } from "next/server";
import { guardSensitiveOperation } from "@/lib/security/api-guard";
import { getBeijingNowInfo } from "@/lib/research/daily-scan-store";
import {
  readLatestFullMarketDiscovery,
  runFullMarketDiscoveryScan,
} from "@/lib/research/full-market-scanner";
import {
  backfillOosOutcomes,
  freezeDailySignalSnapshots,
  getOosClosedLoopReport,
} from "@/lib/research/oos-tracker";
import { generateMultiSystemRecommendations } from "@/lib/research/recommendation-engine";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

/**
 * GET /api/research/oos-tracker?days=60
 * 返回 Milestone 3 样本外实盘追踪报告：
 * - market_breadth_daily 每日全市场宽度与三级熔断日志
 * - core_pool vs radar_external A/B 对照统计
 * - 四大引擎实盘 OOS 绩效与组合层 20 日凯利自动校准进度
 */
export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url);
    const daysRaw = Number(searchParams.get("days") ?? 60);
    const days = Number.isFinite(daysRaw) ? Math.max(7, Math.min(180, daysRaw)) : 60;
    const report = await getOosClosedLoopReport(days);
    return NextResponse.json(report, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    const message = err instanceof Error ? err.message : "读取样本外追踪报告失败";
    return NextResponse.json(
      { error: message },
      { status: 500, headers: { "Cache-Control": "no-store" } }
    );
  }
}

/**
 * POST /api/research/oos-tracker?action=freeze|backfill|both
 * 手动或定时触发：
 * - action=freeze：执行全市场 5,225 股宽度 + 双池四引擎打分，冻结写入 market_breadth_daily & daily_signal_snapshots
 * - action=backfill：对未完成 T+5 核算的冻结信号异步回填真实 T+1 可成交性 / T+2 合法退出 / T+5 净收益
 * - action=both（默认）：先冻结当日信号，再回填历史待核算 OOS 结果
 */
export async function POST(request: Request) {
  const guard = guardSensitiveOperation(request, {
    routeKey: "research:oos-tracker:post",
    cooldownMs: 3 * 60_000,
    requireAdminInProd: true,
  });
  if (!guard.ok) {
    const headers: Record<string, string> = { "Cache-Control": "no-store" };
    if (guard.retryAfterSec) headers["Retry-After"] = String(guard.retryAfterSec);
    return NextResponse.json(
      { ok: false, error: guard.error },
      { status: guard.status, headers }
    );
  }

  try {
    const { searchParams } = new URL(request.url);
    const action = searchParams.get("action") ?? "both";
    const forceFullMarket = searchParams.get("forceFullMarket") === "true";
    const bj = getBeijingNowInfo();

    let freezeResult = null;
    let backfillResult = null;

    if (action === "freeze" || action === "both") {
      let fullMarket = forceFullMarket
        ? null
        : await readLatestFullMarketDiscovery(bj.dateStr);
      if (!fullMarket) {
        fullMarket = await runFullMarketDiscoveryScan({ lookbackDays: 7, persist: true });
      }
      const recommendations = await generateMultiSystemRecommendations({
        fullMarket,
        includeRadarExternal: true,
      });
      freezeResult = await freezeDailySignalSnapshots({
        scanDate: bj.dateStr,
        recommendations,
        fullMarket,
      });
    }

    if (action === "backfill" || action === "both") {
      backfillResult = await backfillOosOutcomes({ lookbackDays: 35, maxSnapshots: 5000 });
    }

    const report = await getOosClosedLoopReport(60);

    return NextResponse.json(
      {
        ok: true,
        action,
        freezeResult,
        backfillResult,
        report,
      },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : "样本外闭环执行失败";
    return NextResponse.json(
      { ok: false, error: message },
      { status: 500, headers: { "Cache-Control": "no-store" } }
    );
  }
}
