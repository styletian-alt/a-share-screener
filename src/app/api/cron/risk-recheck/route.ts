import { NextResponse } from "next/server";
import { verifyCronAuthorization } from "@/lib/security/api-guard";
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
  collectRecommendationCodes,
} from "@/lib/research/risk-guard";
import { isAShareTradingDay } from "@/lib/research/trading-calendar";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

/**
 * GET /api/cron/risk-recheck?slot=08:45|22:00
 * P0-2 双节点二次风控复检定时任务：
 * - 北京时间 08:45（UTC 00:45，周一至周五）：盘前对最新一期推荐快照执行巨潮定向公告二次复检；
 * - 北京时间 22:00（UTC 14:00，周一至周五）：与 21:00 daily-scan 跨小时隔离，覆盖晚间公告披露高峰，消除公告盲区。
 * 若命中新增监管警示函/立案/减值/减持或公告源不可用（Fail-Closed），立即将原卡片翻红拦截、
 * 仓位系数强制归零（×0）并撤销原交易预案。
 */
export async function GET(request: Request) {
  const authCheck = verifyCronAuthorization(request);
  if (!authCheck.ok) {
    return NextResponse.json(
      { ok: false, error: authCheck.error },
      { status: authCheck.status, headers: { "Cache-Control": "no-store" } }
    );
  }

  const { searchParams } = new URL(request.url);
  const bj = getBeijingNowInfo();
  const force = searchParams.get("force") === "true";
  const recheckSlot = searchParams.get("slot") ?? "08:45";

  const tradingCheck = isAShareTradingDay(bj.dateStr);
  if (!tradingCheck.isTradingDay && !force) {
    return NextResponse.json(
      {
        ok: true,
        skipped: true,
        reason: `非交易日跳过 ${recheckSlot} 增量风控复检：${tradingCheck.reason}（传 ?force=true 可强制执行）。`,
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

    const uniqueCodes = collectRecommendationCodes(picked.record.data);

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

    const persisted =
      process.env.VERCEL === "1"
        ? Boolean(saved.persistedToCloud)
        : Boolean(saved.persistedToCloud || saved.persistedToLocal);
    if (!persisted) {
      console.error(
        `[cron/risk-recheck] 风控复检结果持久化失败 (${targetFile.date}/${picked.slot}, backend=${saved.storageBackend})`
      );
      return NextResponse.json(
        {
          ok: false,
          error: "增量风控复检结果未能持久化至云端 Supabase 或本地磁盘（禁止只读盘伪报成功）",
          targetDate: targetFile.date,
          targetScanSlot: picked.slot,
          storageBackend: saved.storageBackend ?? "none",
        },
        { status: 500, headers: { "Cache-Control": "no-store" } }
      );
    }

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
        storageBackend: saved.storageBackend ?? "none",
        persistedToCloud: Boolean(saved.persistedToCloud),
        persistedToLocal: Boolean(saved.persistedToLocal),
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
