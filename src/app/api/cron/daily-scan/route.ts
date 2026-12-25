import { NextResponse } from "next/server";
import {
  getBeijingNowInfo,
  getDailyScanStorageBackend,
  saveDailyScanSnapshot,
  type ScanSlotId,
} from "@/lib/research/daily-scan-store";
import { runFullMarketDiscoveryScan } from "@/lib/research/full-market-scanner";
import { generateMultiSystemRecommendations } from "@/lib/research/recommendation-engine";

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
 * GET /api/cron/daily-scan?slot=18:00|21:00
 * 交易日每天定时执行两次扫描：
 * - 北京时间 18:00（UTC 10:00，周一至周五）：盘后首次完整扫描
 * - 北京时间 21:00（UTC 13:00，周一至周五）：晚间公告/数据复核扫描
 */
export async function GET(request: Request) {
  if (!isAuthorizedCron(request)) {
    return NextResponse.json({ ok: false, error: "Unauthorized" }, { status: 401 });
  }

  const { searchParams } = new URL(request.url);
  const bj = getBeijingNowInfo();
  const force = searchParams.get("force") === "true";

  if (!bj.isTradingWeekday && !force) {
    return NextResponse.json(
      {
        ok: true,
        skipped: true,
        reason: `当前北京时间 ${bj.dateStr} 为周末非交易日，跳过常规交易日定时扫描（传 ?force=true 可强制执行）。`,
      },
      { headers: { "Cache-Control": "no-store" } }
    );
  }

  const rawSlot = searchParams.get("slot");
  const slot: ScanSlotId =
    rawSlot === "18:00" || rawSlot === "21:00" ? rawSlot : bj.suggestedSlot;

  try {
    const data = await generateMultiSystemRecommendations();
    const saved = await saveDailyScanSnapshot({
      dateStr: bj.dateStr,
      slot,
      trigger: "scheduled",
      data,
    });

    // 同步执行全市场 5,225 股宽度 + 巨潮公告发现扫描并落库（非阻塞兜底，单次异常不影响主定时任务）
    let fullMarketSummary: {
      totalActiveNonSt: number;
      stage: string;
      announcementsCount: number;
      persistedToCloud: boolean;
    } | null = null;
    try {
      const fm = await runFullMarketDiscoveryScan({ lookbackDays: 7, persist: true });
      fullMarketSummary = {
        totalActiveNonSt: fm.breadth.totalActiveNonSt,
        stage: fm.breadth.stage,
        announcementsCount: fm.announcementsSummary.totalEventsCaptured,
        persistedToCloud: Boolean(fm.persistedToCloud),
      };
    } catch {
      // 忽略外部公告源临时波动
    }

    return NextResponse.json(
      {
        ok: true,
        date: saved.date,
        slot,
        savedAt: saved.updatedAt,
        storageBackend: saved.storageBackend ?? getDailyScanStorageBackend(),
        persistedToCloud: Boolean(saved.persistedToCloud),
        universeTotal: data.universeTotal,
        counts: {
          shortTerm: data.groups["short-term"].items.length,
          valueReval: data.groups["value-reval"].items.length,
          aiIndustry: data.groups["ai-industry"].items.length,
          chiNext20cm: data.groups["chinext-20cm"].items.length,
        },
        resonanceCount: data.crossSystemResonances.length,
        fullMarketDiscovery: fullMarketSummary,
      },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : "定时扫描失败";
    return NextResponse.json(
      { ok: false, error: message },
      { status: 500, headers: { "Cache-Control": "no-store" } }
    );
  }
}
