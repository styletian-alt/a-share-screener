import { NextResponse } from "next/server";
import {
  getBeijingNowInfo,
  getDailyScanStorageBackend,
} from "@/lib/research/daily-scan-store";
import { generatePeriodReview } from "@/lib/research/review-engine";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

function isAuthorizedCron(request: Request): boolean {
  const secret = (process.env.CRON_SECRET ?? "").trim();
  if (!secret) return true;
  const auth = request.headers.get("authorization") ?? "";
  return auth === `Bearer ${secret}`;
}

/**
 * GET /api/cron/weekly-review
 * 每个周六（北京时间 10:00 / UTC 02:00）自动对本周周一至周五的扫描数据进行复盘并落盘复盘结论与建议。
 */
export async function GET(request: Request) {
  if (!isAuthorizedCron(request)) {
    return NextResponse.json({ ok: false, error: "Unauthorized" }, { status: 401 });
  }

  const bj = getBeijingNowInfo();
  try {
    const report = await generatePeriodReview({
      periodKind: "weekly",
      referenceDate: bj.dateStr,
      persist: true,
    });

    return NextResponse.json(
      {
        ok: true,
        id: report.id,
        periodLabel: report.periodLabel,
        storageBackend: report.storageBackend ?? getDailyScanStorageBackend(),
        persistedToCloud: Boolean(report.persistedToCloud),
        scannedDaysCount: report.scannedDaysCount,
        totalPicks: report.totalPicks,
        verifiedT1Count: report.verifiedT1Count,
        overallWinRatePct: report.overallWinRatePct,
        overallAvgNetReturnPct: report.overallAvgNetReturnPct,
        conclusions: report.conclusions,
        suggestions: report.suggestions,
      },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : "周六复盘任务执行失败";
    return NextResponse.json(
      { ok: false, error: message },
      { status: 500, headers: { "Cache-Control": "no-store" } }
    );
  }
}
