import { NextResponse } from "next/server";
import {
  getBeijingNowInfo,
  getDailyScanStorageBackend,
  getPrimaryDataFromDailyFile,
  listAvailableScanDates,
  readDailyScanFile,
  saveDailyScanSnapshot,
  type ScanSlotId,
} from "@/lib/research/daily-scan-store";
import { readLatestFullMarketDiscovery } from "@/lib/research/full-market-scanner";
import { freezeDailySignalSnapshots } from "@/lib/research/oos-tracker";
import { generateMultiSystemRecommendations } from "@/lib/research/recommendation-engine";
import {
  applyIncrementalRiskRecheckToRecommendations,
  auditStocksCninfoRisk,
  isRiskCheckStale,
} from "@/lib/research/risk-guard";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

function parseSlot(raw: string | null): ScanSlotId | null {
  if (raw === "18:00" || raw === "21:00" || raw === "manual") return raw;
  return null;
}

/**
 * GET /api/research/recommendations
 * 支持查询参数：
 * - date=YYYY-MM-DD（查看指定历史日期归档；留空则默认今天）
 * - slot=18:00|21:00|manual（查看当天指定场次扫描）
 * - force=true（强制实时重新扫描并落盘当日最新快照）
 */
export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url);
    const bj = getBeijingNowInfo();
    const requestedDate = searchParams.get("date")?.trim() || bj.dateStr;
    const requestedSlot = parseSlot(searchParams.get("slot"));
    const force = searchParams.get("force") === "true";

    const isToday = requestedDate === bj.dateStr;

    // 1. 查看历史日期或非强制刷新且当日已有落库快照时，优先返回归档快照
    // P0-2：返回前严格核验 `riskCheckedAt` 时效性——若已过 18:00/21:30/盘前 08:45 且上次核验早于对应节点，
    // 强制对归档内所有推荐标的执行一次增量巨潮定向公告排雷（命中新增利空或风控源故障则翻红拦截 ×0）
    if (!force) {
      const existingFile = await readDailyScanFile(requestedDate);
      if (existingFile) {
        const picked = getPrimaryDataFromDailyFile(existingFile, requestedSlot);
        if (picked) {
          let finalData = picked.record.data;
          let incrementalRechecked = false;

          const staleCheck = isRiskCheckStale(finalData.riskCheckedAt);
          if (staleCheck.stale) {
            const allItems = [
              ...finalData.groups["short-term"].items,
              ...finalData.groups["value-reval"].items,
              ...finalData.groups["ai-industry"].items,
              ...finalData.groups["chinext-20cm"].items,
            ];
            const uniqueCodes = Array.from(new Set(allItems.map((it) => it.code.toUpperCase())));
            if (uniqueCodes.length > 0) {
              const audit = await auditStocksCninfoRisk(uniqueCodes, {
                lookbackDays: 30,
                concurrency: 6,
                timeoutMs: 5500,
                retries: 1,
              });
              const applied = applyIncrementalRiskRecheckToRecommendations(
                finalData,
                audit.results,
                audit.riskCheckedAt
              );
              finalData = applied.updated;
              incrementalRechecked = true;
              await saveDailyScanSnapshot({
                dateStr: existingFile.date,
                slot: picked.slot,
                trigger: picked.record.trigger,
                data: finalData,
              }).catch(() => null);
            }
          }

          const availableDates = await listAvailableScanDates();
          return NextResponse.json(
            {
              ...finalData,
              selectedDate: existingFile.date,
              selectedSlot: picked.slot,
              slotSavedAt: picked.record.savedAt,
              slotsForDate: Object.keys(existingFile.slots) as ScanSlotId[],
              availableDates,
              fromArchive: true,
              incrementalRechecked,
              storageBackend: existingFile.storageBackend ?? getDailyScanStorageBackend(),
            },
            { headers: { "Cache-Control": "no-store" } }
          );
        }
      }

      // 若请求的是过去某天且本地无该日扫描记录，诚实返回无该日归档（绝不拿今天的数据冒充历史）
      if (!isToday) {
        const availableDates = await listAvailableScanDates();
        return NextResponse.json(
          {
            error: `暂无 ${requestedDate} 的历史定时扫描记录（仅保存已执行扫描的交易日数据，严禁虚构历史）。`,
            selectedDate: requestedDate,
            availableDates,
          },
          { status: 404, headers: { "Cache-Control": "no-store" } }
        );
      }
    }

    // 2. 执行今日实时扫描（自动注入最新全市场 5,225 股宽度与池外雷达候选）并双写归档 + 信号冻结表
    const fullMarket = await readLatestFullMarketDiscovery().catch(() => null);
    const liveData = await generateMultiSystemRecommendations({
      fullMarket,
      includeRadarExternal: true,
    });
    const slotToSave: ScanSlotId = requestedSlot ?? bj.suggestedSlot;
    const [saved] = await Promise.all([
      saveDailyScanSnapshot({
        dateStr: bj.dateStr,
        slot: slotToSave,
        trigger: "manual",
        data: liveData,
      }),
      freezeDailySignalSnapshots({
        scanDate: bj.dateStr,
        recommendations: liveData,
        fullMarket,
      }).catch(() => null),
    ]);
    const availableDates = await listAvailableScanDates();

    return NextResponse.json(
      {
        ...liveData,
        selectedDate: saved.date,
        selectedSlot: slotToSave,
        slotSavedAt: saved.slots[slotToSave]?.savedAt ?? saved.updatedAt,
        slotsForDate: Object.keys(saved.slots) as ScanSlotId[],
        availableDates,
        fromArchive: false,
        storageBackend: saved.storageBackend ?? getDailyScanStorageBackend(),
        persistedToCloud: Boolean(saved.persistedToCloud),
      },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : "实时推荐扫描失败";
    return NextResponse.json(
      { error: message },
      { status: 500, headers: { "Cache-Control": "no-store" } }
    );
  }
}
