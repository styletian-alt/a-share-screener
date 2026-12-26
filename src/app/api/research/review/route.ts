import { NextResponse } from "next/server";
import { guardSensitiveOperation } from "@/lib/security/api-guard";
import { getDailyScanStorageBackend } from "@/lib/research/daily-scan-store";
import {
  generatePeriodReview,
  listSavedReviews,
  readSavedReviewById,
  type ReviewPeriodKind,
} from "@/lib/research/review-engine";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

/**
 * GET /api/research/review
 * - 带 ?id=monthly-2026-12 或 ?id=weekly-2026-12-27 时返回该份已归档复盘完整报告
 * - 不带参数时列出已落库（Supabase 优先 + 本地 JSON 降级）的周六复盘与自然月复盘摘要
 */
export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const id = searchParams.get("id")?.trim();

  if (id) {
    const report = await readSavedReviewById(id);
    if (!report) {
      return NextResponse.json(
        { error: `未找到编号为 ${id} 的历史复盘报告` },
        { status: 404, headers: { "Cache-Control": "no-store" } }
      );
    }
    return NextResponse.json(report, { headers: { "Cache-Control": "no-store" } });
  }

  const saved = await listSavedReviews();
  return NextResponse.json(
    {
      reviews: saved,
      storageBackend: getDailyScanStorageBackend(),
    },
    { headers: { "Cache-Control": "no-store" } }
  );
}

/**
 * POST /api/research/review
 * 立即执行「周六周度复盘」或「自然月复盘」，返回完整统计、结论与操作建议并持久化保存（Supabase 优先 + 本地 JSON 降级）。
 */
export async function POST(request: Request) {
  const guard = guardSensitiveOperation(request, {
    routeKey: "research:review:post",
    cooldownMs: 30_000,
  });
  if (!guard.ok) {
    const headers: Record<string, string> = { "Cache-Control": "no-store" };
    if (guard.retryAfterSec) headers["Retry-After"] = String(guard.retryAfterSec);
    return NextResponse.json(
      { error: guard.error },
      { status: guard.status, headers }
    );
  }

  try {
    const body = (await request.json().catch(() => ({}))) as {
      periodKind?: ReviewPeriodKind;
      month?: string;
      referenceDate?: string;
    };
    const periodKind: ReviewPeriodKind =
      body.periodKind === "weekly" ? "weekly" : "monthly";

    // 仅管理员鉴权请求允许写覆 Supabase period_reviews；普通页面点击只计算返回、不篡改云端归档
    const report = await generatePeriodReview({
      periodKind,
      month: body.month,
      referenceDate: body.referenceDate,
      persist: guard.isAdmin,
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
