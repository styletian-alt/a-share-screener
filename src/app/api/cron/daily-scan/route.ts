import { NextResponse } from "next/server";
import { verifyCronAuthorization } from "@/lib/security/api-guard";
import {
  getBeijingNowInfo,
  getDailyScanStorageBackend,
  saveDailyScanSnapshot,
  type ScanSlotId,
} from "@/lib/research/daily-scan-store";
import {
  runFullMarketDiscoveryScan,
  type FullMarketDiscoveryReport,
} from "@/lib/research/full-market-scanner";
import {
  backfillOosOutcomes,
  freezeDailySignalSnapshots,
} from "@/lib/research/oos-tracker";
import { generateMultiSystemRecommendations } from "@/lib/research/recommendation-engine";
import { verifyRealMarketTradingDay } from "@/lib/research/trading-calendar";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

/**
 * GET /api/cron/daily-scan?slot=18:00|21:00
 * Milestone 3 全链路定时闭环：
 * 1. 先扫沪深 5,225 股真实宽度 + 巨潮近 7 日法定公告，落库 market_discovery_snapshots & market_breadth_daily；
 * 2. 用全市场 5,028 股真实宽度接管体系一三级熔断，并将池外雷达标的动态喂入四大打分引擎（核心池 vs 池外雷达同台）；
 * 3. 保存整日场次归档 daily_scan_snapshots + 冻结股票级信号 daily_signal_snapshots + 异步回填历史 T+1/T+2/T+5 OOS 实盘结果。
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

  if (!force) {
    const tradingCheck = await verifyRealMarketTradingDay(bj.dateStr, {
      checkLiveIndex: true,
    });
    if (!tradingCheck.isRealTradingDay) {
      return NextResponse.json(
        {
          ok: true,
          skipped: true,
          latestIndexDate: tradingCheck.latestIndexDate,
          reason: `非交易日跳过常规盘后扫描：${tradingCheck.reason}（传 ?force=true 可强制执行）。`,
        },
        { headers: { "Cache-Control": "no-store" } }
      );
    }
  }

  const rawSlot = searchParams.get("slot");
  const slot: ScanSlotId =
    rawSlot === "18:00" || rawSlot === "21:00" ? rawSlot : bj.suggestedSlot;

  try {
    // 1. 先执行全市场 5,225 股宽度 + 巨潮公告发现扫描（内含 90% 覆盖率硬门控与逐股 Fail-Closed）
    // Batch 2 P0：覆盖率不足 90% 或全市场扫描失败时严禁静默降级覆盖健康快照，立即返回 503 报错
    let fullMarket: FullMarketDiscoveryReport;
    try {
      fullMarket = await runFullMarketDiscoveryScan({ lookbackDays: 7, persist: true });
    } catch (fmErr) {
      const fmMsg = fmErr instanceof Error ? fmErr.message : "全市场扫描失败";
      console.error(`[cron/daily-scan] 全市场宽度扫描失败，中止本次定时任务: ${fmMsg}`);
      return NextResponse.json(
        {
          ok: false,
          error: `全市场 5,225 股宽度扫描失败或覆盖率未达 90% 红线，按 Fail-Closed 中止定时扫描（不覆写既有归档）：${fmMsg}`,
        },
        { status: 503, headers: { "Cache-Control": "no-store" } }
      );
    }

    // 2. 使用真实全市场宽度与池外雷达运行四大选股体系（内部已禁 MOCK_STOCKS 降级）
    const data = await generateMultiSystemRecommendations({
      fullMarket,
      includeRadarExternal: true,
    });
    if (data.dataSource.source === "mock") {
      console.error("[cron/daily-scan] 检测到 mock 演示数据源，按 Fail-Closed 拒绝入库");
      return NextResponse.json(
        { ok: false, error: "检测到 MOCK 演示数据源，定时任务严禁写入假数据" },
        { status: 503, headers: { "Cache-Control": "no-store" } }
      );
    }

    const saved = await saveDailyScanSnapshot({
      dateStr: bj.dateStr,
      slot,
      trigger: "scheduled",
      data,
    });

    // Batch 2 P0：严禁云端写失败 + Vercel 只读盘写失败时伪报 200 ok:true
    const persisted =
      process.env.VERCEL === "1"
        ? Boolean(saved.persistedToCloud)
        : Boolean(saved.persistedToCloud || saved.persistedToLocal);
    if (!persisted) {
      console.error(
        `[cron/daily-scan] 每日扫描快照双写失败 (${bj.dateStr}/${slot}, backend=${saved.storageBackend})`
      );
      return NextResponse.json(
        {
          ok: false,
          error:
            "每日扫描快照未能持久化至 Supabase 云端或本地磁盘（禁止只读盘伪报成功），请检查 Supabase 密钥与连通性",
          date: saved.date,
          slot,
          storageBackend: saved.storageBackend ?? "none",
          persistedToCloud: Boolean(saved.persistedToCloud),
          persistedToLocal: Boolean(saved.persistedToLocal),
        },
        { status: 500, headers: { "Cache-Control": "no-store" } }
      );
    }

    // 3. 冻结股票级 T0 信号快照 + 异步回填历史待结算样本外结果（记录错误日志，不再静默吞错）
    const oosErrors: string[] = [];
    const [freezeResult, backfillResult] = await Promise.all([
      freezeDailySignalSnapshots({
        scanDate: bj.dateStr,
        recommendations: data,
        fullMarket,
      }).catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`[cron/daily-scan] freezeDailySignalSnapshots 失败: ${msg}`);
        oosErrors.push(`freeze: ${msg}`);
        return null;
      }),
      backfillOosOutcomes({ lookbackDays: 35, maxSnapshots: 5000 }).catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`[cron/daily-scan] backfillOosOutcomes 失败: ${msg}`);
        oosErrors.push(`backfill: ${msg}`);
        return null;
      }),
    ]);

    return NextResponse.json(
      {
        ok: true,
        date: saved.date,
        slot,
        savedAt: saved.updatedAt,
        storageBackend: saved.storageBackend ?? getDailyScanStorageBackend(),
        persistedToCloud: Boolean(saved.persistedToCloud),
        persistedToLocal: Boolean(saved.persistedToLocal),
        universeTotal: data.universeTotal,
        dualPoolSummary: data.dualPoolSummary ?? null,
        counts: {
          shortTerm: data.groups["short-term"].items.length,
          valueReval: data.groups["value-reval"].items.length,
          aiIndustry: data.groups["ai-industry"].items.length,
          chiNext20cm: data.groups["chinext-20cm"].items.length,
        },
        resonanceCount: data.crossSystemResonances.length,
        fullMarketDiscovery: {
          totalActiveNonSt: fullMarket.breadth.totalActiveNonSt,
          stage: fullMarket.breadth.stage,
          circuitBreakerLevel: fullMarket.breadth.circuitBreakerLevel,
          medianReturnPct: fullMarket.breadth.medianReturnPct,
          announcementsCount: fullMarket.announcementsSummary.totalEventsCaptured,
          quoteCoverage: fullMarket.quoteCoverage ?? null,
          cninfoRiskSourceStatus: fullMarket.cninfoRiskSourceStatus ?? "ok",
          persistedToCloud: Boolean(fullMarket.persistedToCloud),
        },
        oosFreeze: freezeResult,
        oosBackfill: backfillResult,
        oosErrors: oosErrors.length > 0 ? oosErrors : undefined,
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
