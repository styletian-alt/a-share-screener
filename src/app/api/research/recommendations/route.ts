import { NextResponse } from "next/server";
import { guardSensitiveOperation } from "@/lib/security/api-guard";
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
  collectRecommendationCodes,
  isRiskCheckStale,
} from "@/lib/research/risk-guard";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

function parseSlot(raw: string | null): ScanSlotId | null {
  if (raw === "18:00" || raw === "21:00" || raw === "manual") return raw;
  return null;
}

/**
 * 仅允许对“当前最新一期且近 4 个自然日内”的活跃归档执行盘前/晚间增量公告复检；
 * 严格禁止拿今天的公告去覆写数周前的历史归档（防历史数据被未来信息污染）。
 */
function isEligibleForIncrementalRecheck(
  archiveDate: string,
  latestAvailableDate: string | undefined,
  todayBeijing: string
): boolean {
  if (archiveDate !== todayBeijing && archiveDate !== latestAvailableDate) {
    return false;
  }
  const archMs = Date.parse(`${archiveDate}T00:00:00+08:00`);
  const todayMs = Date.parse(`${todayBeijing}T00:00:00+08:00`);
  if (!Number.isFinite(archMs) || !Number.isFinite(todayMs)) return false;
  const ageDays = Math.floor((todayMs - archMs) / 86_400_000);
  return ageDays >= 0 && ageDays <= 4;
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
    const archiveOnly = searchParams.get("archiveOnly") === "true";

    const isToday = requestedDate === bj.dateStr;

    // 1. 查看历史日期或非强制刷新且当日已有落库快照时，优先返回归档快照
    // P0-2：返回前仅对当前活跃快照核验 `riskCheckedAt` 时效性——严禁拿今天公告去覆写早期历史归档
    if (!force) {
      const [existingFile, availableDates] = await Promise.all([
        readDailyScanFile(requestedDate),
        listAvailableScanDates(),
      ]);
      if (existingFile) {
        const picked = getPrimaryDataFromDailyFile(existingFile, requestedSlot);
        if (picked) {
          let finalData = picked.record.data;
          let incrementalRechecked = false;

          const latestArchiveDate = availableDates[0]?.date;
          const staleCheck = isRiskCheckStale(finalData.riskCheckedAt);
          if (
            staleCheck.stale &&
            isEligibleForIncrementalRecheck(existingFile.date, latestArchiveDate, bj.dateStr)
          ) {
            const uniqueCodes = collectRecommendationCodes(finalData);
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

      // 仅查归档模式（供「三池档案」探测该日是否存在未冻结扫描快照，不触发实时重扫）
      if (archiveOnly) {
        return NextResponse.json(
          {
            found: false,
            selectedDate: requestedDate,
            availableDates,
          },
          { headers: { "Cache-Control": "no-store" } }
        );
      }

      // 若请求的是过去某天且本地无该日扫描记录，诚实返回无该日归档（绝不拿今天的数据冒充历史）
      if (!isToday) {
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

    // 2. 触发实时扫描前执行鉴权与冷却锁守卫（防未鉴权刷接口与覆写 18:00/21:00 定时槽位）
    const guard = guardSensitiveOperation(request, {
      routeKey: force
        ? "research:recommendations:force"
        : "research:recommendations:cold-scan",
      cooldownMs: force ? 5 * 60_000 : 60_000,
    });
    if (!guard.ok) {
      const headers: Record<string, string> = { "Cache-Control": "no-store" };
      if (guard.retryAfterSec) headers["Retry-After"] = String(guard.retryAfterSec);
      return NextResponse.json(
        { error: guard.error },
        { status: guard.status, headers }
      );
    }

    // 执行今日实时扫描：仅管理员令牌允许写入指定定时槽位与冻结 OOS 信号；非管理员不覆写 18:00/21:00 定时槽位与 OOS 表
    const fullMarket = await readLatestFullMarketDiscovery().catch(() => null);
    const liveData = await generateMultiSystemRecommendations({
      fullMarket,
      includeRadarExternal: true,
    });
    const slotToSave: ScanSlotId = guard.isAdmin
      ? requestedSlot ?? bj.suggestedSlot
      : "manual";

    let savedDate = bj.dateStr;
    let slotSavedAt = liveData.generatedAt;
    let slotsForDate: ScanSlotId[] = [slotToSave];
    let storageBackend = getDailyScanStorageBackend();
    let persistedToCloud = false;

    if (guard.isAdmin) {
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
      savedDate = saved.date;
      slotSavedAt = saved.slots[slotToSave]?.savedAt ?? saved.updatedAt;
      slotsForDate = Object.keys(saved.slots) as ScanSlotId[];
      storageBackend = saved.storageBackend ?? storageBackend;
      persistedToCloud = Boolean(saved.persistedToCloud);
    }

    const availableDates = await listAvailableScanDates();

    return NextResponse.json(
      {
        ...liveData,
        selectedDate: savedDate,
        selectedSlot: slotToSave,
        slotSavedAt,
        slotsForDate,
        availableDates,
        fromArchive: false,
        storageBackend,
        persistedToCloud,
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
