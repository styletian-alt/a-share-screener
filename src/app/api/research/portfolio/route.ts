import { NextResponse } from "next/server";
import {
  getBeijingNowInfo,
  getPrimaryDataFromDailyFile,
  listAvailableScanDates,
  readDailyScanFile,
} from "@/lib/research/daily-scan-store";
import { readLatestFullMarketDiscovery } from "@/lib/research/full-market-scanner";
import { getOosClosedLoopReport } from "@/lib/research/oos-tracker";
import {
  generatePortfolioAllocation,
  type PortfolioRiskProfile,
} from "@/lib/research/portfolio-engine";
import { generateMultiSystemRecommendations } from "@/lib/research/recommendation-engine";
import {
  applyIncrementalRiskRecheckToRecommendations,
  auditStocksCninfoRisk,
  collectRecommendationCodes,
  isRiskCheckStale,
} from "@/lib/research/risk-guard";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

/**
 * GET /api/research/portfolio?capital=100000&profile=balanced
 * 计算四大体系当前入选标的近 60 个交易日真实 4×4 相关性矩阵（满 20 日自动切换实盘 OOS 净值校准）、
 * 朴素等权 vs 逆波动率风险平价 vs 相关性修正多策略凯利对比及去重 100 股预算表。
 */
export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url);
    const capitalRaw = Number(searchParams.get("capital") ?? 100000);
    const totalCapitalYuan = Number.isFinite(capitalRaw) ? capitalRaw : 100000;
    const rawProfile = searchParams.get("profile");
    const riskProfile: PortfolioRiskProfile =
      rawProfile === "conservative" || rawProfile === "aggressive"
        ? rawProfile
        : "balanced";

    const [fullMarket, oosReport] = await Promise.all([
      readLatestFullMarketDiscovery().catch(() => null),
      getOosClosedLoopReport(60).catch(() => null),
    ]);

    // 读取最新已归档四大体系扫描结果（无归档时实时生成并注入全市场宽度与池外雷达）
    const bj = getBeijingNowInfo();
    let recData = null;
    const todayFile = await readDailyScanFile(bj.dateStr);
    if (todayFile) {
      recData = getPrimaryDataFromDailyFile(todayFile)?.record.data ?? null;
    }
    if (!recData) {
      const dates = await listAvailableScanDates();
      if (dates.length > 0) {
        const latestFile = await readDailyScanFile(dates[0].date);
        if (latestFile) {
          recData = getPrimaryDataFromDailyFile(latestFile)?.record.data ?? null;
        }
      }
    }
    if (!recData) {
      recData = await generateMultiSystemRecommendations({
        fullMarket,
        includeRadarExternal: true,
      });
    } else if (isRiskCheckStale(recData.riskCheckedAt).stale) {
      // Batch 2 P0：组合分配前强制核验归档风控时效，防止未复检的黑天鹅股流入凯利分配
      const uniqueCodes = collectRecommendationCodes(recData);
      if (uniqueCodes.length > 0) {
        const audit = await auditStocksCninfoRisk(uniqueCodes, {
          lookbackDays: 30,
          concurrency: 6,
          timeoutMs: 5500,
          retries: 1,
        });
        recData = applyIncrementalRiskRecheckToRecommendations(
          recData,
          audit.results,
          audit.riskCheckedAt
        ).updated;
      }
    }

    const report = await generatePortfolioAllocation({
      recommendations: recData,
      fullMarket,
      oosReport,
      totalCapitalYuan,
      riskProfile,
    });

    return NextResponse.json(report, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    const message = err instanceof Error ? err.message : "组合相关性与凯利分配计算失败";
    return NextResponse.json(
      { error: message },
      { status: 500, headers: { "Cache-Control": "no-store" } }
    );
  }
}
