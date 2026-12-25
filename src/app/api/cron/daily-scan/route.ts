import { NextResponse } from "next/server";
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
 * Milestone 3 全链路定时闭环：
 * 1. 先扫沪深 5,225 股真实宽度 + 巨潮近 7 日法定公告，落库 market_discovery_snapshots & market_breadth_daily；
 * 2. 用全市场 5,028 股真实宽度接管体系一三级熔断，并将池外雷达标的动态喂入四大打分引擎（核心池 vs 池外雷达同台）；
 * 3. 保存整日场次归档 daily_scan_snapshots + 冻结股票级信号 daily_signal_snapshots + 异步回填历史 T+1/T+2/T+5 OOS 实盘结果。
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
    // 1. 先执行全市场 5,225 股宽度 + 巨潮公告发现扫描并落库（非阻塞兜底）
    let fullMarket: FullMarketDiscoveryReport | null = null;
    try {
      fullMarket = await runFullMarketDiscoveryScan({ lookbackDays: 7, persist: true });
    } catch {
      fullMarket = null;
    }

    // 2. 使用真实全市场宽度与池外雷达运行四大选股体系
    const data = await generateMultiSystemRecommendations({
      fullMarket,
      includeRadarExternal: true,
    });
    const saved = await saveDailyScanSnapshot({
      dateStr: bj.dateStr,
      slot,
      trigger: "scheduled",
      data,
    });

    // 3. 冻结股票级 T0 信号快照 + 异步回填历史待结算样本外结果
    const [freezeResult, backfillResult] = await Promise.all([
      freezeDailySignalSnapshots({
        scanDate: bj.dateStr,
        recommendations: data,
        fullMarket,
      }).catch(() => null),
      backfillOosOutcomes({ lookbackDays: 21, maxSnapshots: 400 }).catch(() => null),
    ]);

    return NextResponse.json(
      {
        ok: true,
        date: saved.date,
        slot,
        savedAt: saved.updatedAt,
        storageBackend: saved.storageBackend ?? getDailyScanStorageBackend(),
        persistedToCloud: Boolean(saved.persistedToCloud),
        universeTotal: data.universeTotal,
        dualPoolSummary: data.dualPoolSummary ?? null,
        counts: {
          shortTerm: data.groups["short-term"].items.length,
          valueReval: data.groups["value-reval"].items.length,
          aiIndustry: data.groups["ai-industry"].items.length,
          chiNext20cm: data.groups["chinext-20cm"].items.length,
        },
        resonanceCount: data.crossSystemResonances.length,
        fullMarketDiscovery: fullMarket
          ? {
              totalActiveNonSt: fullMarket.breadth.totalActiveNonSt,
              stage: fullMarket.breadth.stage,
              circuitBreakerLevel: fullMarket.breadth.circuitBreakerLevel,
              medianReturnPct: fullMarket.breadth.medianReturnPct,
              announcementsCount: fullMarket.announcementsSummary.totalEventsCaptured,
              persistedToCloud: Boolean(fullMarket.persistedToCloud),
            }
          : null,
        oosFreeze: freezeResult,
        oosBackfill: backfillResult,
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
