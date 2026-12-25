import { NextResponse } from "next/server";
import {
  getBeijingNowInfo,
  getPrimaryDataFromDailyFile,
  listAvailableScanDates,
  readDailyScanFile,
  saveDailyScanSnapshot,
} from "@/lib/research/daily-scan-store";
import {
  applyIncrementalRiskRecheckToRecommendations,
  auditStocksCninfoRisk,
} from "@/lib/research/risk-guard";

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
 * GET /api/cron/risk-recheck?slot=08:45|21:30
 * P0-2 双节点二次风控复检定时任务：
 * - 北京时间 08:45（UTC 00:45，周一至周五）：盘前对最新一期推荐快照执行巨潮定向公告二次复检；
 * - 北京时间 21:30（UTC 13:30，周一至周五）：晚间公告披露高峰后复检，消除 21:00 后公告盲区。
 * 若命中新增监管警示函/立案/减值/减持或公告源不可用（Fail-Closed），立即将原卡片翻红拦截、
 * 仓位系数强制归零（×0）并撤销原交易预案。
 */
export async function GET(request: Request) {
  if (!isAuthorizedCron(request)) {
    return NextResponse.json({ ok: false, error: "Unauthorized" }, { status: 401 });
  }

  const { searchParams } = new URL(request.url);
  const bj = getBeijingNowInfo();
  const force = searchParams.get("force") === "true";
  const recheckSlot = searchParams.get("slot") ?? "08:45";

  if (!bj.isTradingWeekday && !force) {
    return NextResponse.json(
      {
        ok: true,
        skipped: true,
        reason: `当前北京时间 ${bj.dateStr} 为周末非交易日，跳过 ${recheckSlot} 增量风控复检。`,
      },
      { headers: { "Cache-Control": "no-store" } }
    );
  }

  try {
    // 优先取今日归档；盘前 08:45 时尚未生成今日快照，则取最近一个交易日的最新快照复检
    let targetFile = await readDailyScanFile(bj.dateStr);
    if (!targetFile) {
      const dates = await listAvailableScanDates();
      if (dates.length > 0) {
        targetFile = await readDailyScanFile(dates[0].date);
      }
    }

    if (!targetFile) {
      return NextResponse.json(
        { ok: true, skipped: true, reason: "暂无可复检的已归档推荐快照。" },
        { headers: { "Cache-Control": "no-store" } }
      );
    }

    const picked = getPrimaryDataFromDailyFile(targetFile);
    if (!picked) {
      return NextResponse.json(
        { ok: true, skipped: true, reason: `${targetFile.date} 归档内无有效场次数据。` },
        { headers: { "Cache-Control": "no-store" } }
      );
    }

    const allItems = [
      ...picked.record.data.groups["short-term"].items,
      ...picked.record.data.groups["value-reval"].items,
      ...picked.record.data.groups["ai-industry"].items,
      ...picked.record.data.groups["chinext-20cm"].items,
    ];
    const uniqueCodes = Array.from(new Set(allItems.map((it) => it.code.toUpperCase())));

    const audit = await auditStocksCninfoRisk(uniqueCodes, {
      lookbackDays: 30,
      concurrency: 6,
      timeoutMs: 5500,
      retries: 1,
      bypassCache: true,
    });

    const applied = applyIncrementalRiskRecheckToRecommendations(
      picked.record.data,
      audit.results,
      audit.riskCheckedAt
    );

    const saved = await saveDailyScanSnapshot({
      dateStr: targetFile.date,
      slot: picked.slot,
      trigger: picked.record.trigger,
      data: applied.updated,
    });

    return NextResponse.json(
      {
        ok: true,
        recheckSlot,
        targetDate: targetFile.date,
        targetScanSlot: picked.slot,
        riskCheckedAt: audit.riskCheckedAt,
        checkedStocksCount: uniqueCodes.length,
        verifiedCount: audit.verifiedCount,
        vetoedCount: audit.vetoedCount,
        unavailableCount: audit.unavailableCount,
        revokedCardsCount: applied.revokedCount,
        degradedCardsCount: applied.degradedCount,
        revokedItems: applied.revokedItems,
        persistedToCloud: Boolean(saved.persistedToCloud),
      },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : "增量风控复检失败";
    return NextResponse.json(
      { ok: false, error: message },
      { status: 500, headers: { "Cache-Control": "no-store" } }
    );
  }
}
