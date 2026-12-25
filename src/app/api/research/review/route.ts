import { NextResponse } from "next/server";
import {
  generatePeriodReview,
  listSavedReviews,
  type ReviewPeriodKind,
} from "@/lib/research/review-engine";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/research/review
 * 列出已落盘的周六复盘与自然月复盘摘要
 */
export async function GET() {
  const saved = await listSavedReviews();
  return NextResponse.json(
    { reviews: saved },
    { headers: { "Cache-Control": "no-store" } }
  );
}

/**
 * POST /api/research/review
 * 立即执行「周六周度复盘」或「自然月复盘」，返回完整统计、结论与操作建议并持久化保存。
 */
export async function POST(request: Request) {
  try {
    const body = (await request.json().catch(() => ({}))) as {
      periodKind?: ReviewPeriodKind;
      month?: string;
      referenceDate?: string;
    };
    const periodKind: ReviewPeriodKind =
      body.periodKind === "weekly" ? "weekly" : "monthly";

    const report = await generatePeriodReview({
      periodKind,
      month: body.month,
      referenceDate: body.referenceDate,
      persist: true,
    });

    return NextResponse.json(report, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    const message = err instanceof Error ? err.message : "复盘生成失败";
    return NextResponse.json(
      { error: message },
      { status: 500, headers: { "Cache-Control": "no-store" } }
    );
  }
}
