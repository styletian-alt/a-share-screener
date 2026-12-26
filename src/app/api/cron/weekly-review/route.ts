import { NextResponse } from "next/server";
import { verifyCronAuthorization } from "@/lib/security/api-guard";
import {
  getBeijingNowInfo,
  getDailyScanStorageBackend,
} from "@/lib/research/daily-scan-store";
import { generatePeriodReview } from "@/lib/research/review-engine";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

/**
 * GET /api/cron/weekly-review
 * 每个周六（北京时间 10:00 / UTC 02:00）自动对本周周一至周五的扫描数据进行复盘并落盘复盘结论与建议。
 */
export async function GET(request: Request) {
  const authCheck = verifyCronAuthorization(request);
  if (!authCheck.ok) {
    return NextResponse.json(
      { ok: false, error: authCheck.error },
      { status: authCheck.status, headers: { "Cache-Control": "no-store" } }
    );
  }

  const bj = getBeijingNowInfo();
  try {
    const report = await generatePeriodReview({
      periodKind: "weekly",
      referenceDate: bj.dateStr,
      persist: true,
    });

    const persisted =
      process.env.VERCEL === "1"
        ? Boolean(report.persistedToCloud)
        : Boolean(report.persistedToCloud || report.persistedToLocal);
    if (!persisted) {
      console.error(
        `[cron/weekly-review] 周六复盘报告持久化失败 (${report.id}, backend=${report.storageBackend})`
      );
      return NextResponse.json(
        {
          ok: false,
          error: "周六复盘报告未能持久化至云端 Supabase 或本地磁盘（禁止只读盘伪报成功）",
          id: report.id,
          storageBackend: report.storageBackend ?? "none",
        },
        { status: 500, headers: { "Cache-Control": "no-store" } }
      );
    }

    return NextResponse.json(
      {
        ok: true,
        id: report.id,
        periodLabel: report.periodLabel,
        storageBackend: report.storageBackend ?? getDailyScanStorageBackend(),
        persistedToCloud: Boolean(report.persistedToCloud),
        persistedToLocal: Boolean(report.persistedToLocal),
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
