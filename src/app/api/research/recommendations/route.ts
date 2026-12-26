import { NextResponse } from "next/server";
import {
  guardSensitiveOperation,
  verifyCronAuthorization,
} from "@/lib/security/api-guard";
import {
  getBeijingNowInfo,
  getDailyScanStorageBackend,
  isCompleteFullMarketDailyScan,
  listAvailableScanDates,
  listDailyScanVersionsForFile,
  pickDailyScanVersionFromFile,
  readDailyScanFile,
  saveDailyScanSnapshot,
  stripDailyScanVersionHistory,
  type ScanSlotId,
} from "@/lib/research/daily-scan-store";
import {
  evaluateFullMarketRescanCachePolicy,
  releaseOperationLock,
  tryAcquireOperationLock,
} from "@/lib/research/full-market-guard";
import { readLatestFullMarketDiscovery } from "@/lib/research/full-market-scanner";
import { freezeDailySignalSnapshots } from "@/lib/research/oos-tracker";
import { generateMultiSystemRecommendations } from "@/lib/research/recommendation-engine";
import {
  applyIncrementalRiskRecheckToRecommendations,
  auditStocksCninfoRisk,
  collectRecommendationCodes,
  isRiskCheckStale,
} from "@/lib/research/risk-guard";
import { isSupabaseServerPersistenceConfigured } from "@/lib/supabase/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

const RECOMMENDATIONS_RESCAN_LOCK_KEY = "research-recommendations-full-market-scan";

function parseSlot(raw: string | null | undefined): ScanSlotId | null {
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
 * - date=YYYY-MM-DD（查看指定历史日期归档；留空优先加载今日或最近已归档日期）
 * - slot=18:00|21:00|manual（查看当天指定场次扫描）
 * - version=<versionId>（回看同日指定时间戳历史快照版本）
 * - force=true（需管理员鉴权；建议前端统一走 POST /api/research/recommendations/rescan）
 */
export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url);
    const bj = getBeijingNowInfo();
    const explicitDate = searchParams.get("date")?.trim() || "";
    const requestedDate = explicitDate || bj.dateStr;
    const requestedSlot = parseSlot(searchParams.get("slot"));
    const requestedVersion = searchParams.get("version")?.trim() || null;
    const force = searchParams.get("force") === "true";
    const archiveOnly = searchParams.get("archiveOnly") === "true";

    const isToday = requestedDate === bj.dateStr;

    // 1. 优先返回已归档快照（含同日历史版本回看）
    if (!force) {
      const [directFile, availableDates] = await Promise.all([
        readDailyScanFile(requestedDate),
        listAvailableScanDates(),
      ]);

      // 若未指定日期且今日尚无快照、同时存在已归档历史快照（如周末/节假日/盘前） -> 默认展示最新一期归档避免冷启动报错
      const existingFile =
        directFile ??
        (!explicitDate && !archiveOnly && availableDates.length > 0
          ? await readDailyScanFile(availableDates[0].date)
          : null);

      if (existingFile) {
        const picked = pickDailyScanVersionFromFile(existingFile, {
          slot: requestedSlot,
          versionId: requestedVersion,
        });
        if (picked) {
          let finalData = picked.data;
          let incrementalRechecked = false;

          const latestArchiveDate = availableDates[0]?.date;
          const staleCheck = isRiskCheckStale(finalData.riskCheckedAt);
          if (
            !picked.isHistoricalVersion &&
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
                trigger: picked.trigger,
                data: finalData,
                preventOverwriteCompleteWithIncomplete: false,
              }).catch(() => null);
            }
          }

          const versionsForDate = listDailyScanVersionsForFile(existingFile);
          const storageBackend = existingFile.storageBackend ?? getDailyScanStorageBackend();

          return NextResponse.json(
            {
              ...stripDailyScanVersionHistory(finalData),
              selectedDate: existingFile.date,
              selectedSlot: picked.slot,
              selectedVersionId: picked.versionId,
              slotSavedAt: picked.savedAt,
              slotsForDate: Object.keys(existingFile.slots) as ScanSlotId[],
              versionsForDate,
              availableDates,
              fromArchive: true,
              incrementalRechecked,
              storageBackend,
              persistedToCloud: storageBackend === "supabase",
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

      // 若请求的是过去某天且无该日扫描记录，诚实返回无该日归档（绝不拿今天的数据冒充历史）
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

    // 2. 触发实时扫描前执行鉴权与冷却锁守卫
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

    const fullMarket = await readLatestFullMarketDiscovery().catch(() => null);
    const liveData = await generateMultiSystemRecommendations({
      fullMarket,
      includeRadarExternal: true,
      fullMarketScanMode: "full_market_2stage",
    });
    const slotToSave: ScanSlotId = guard.isAdmin
      ? requestedSlot ?? bj.suggestedSlot
      : "manual";

    let savedDate = bj.dateStr;
    let slotSavedAt = liveData.generatedAt;
    let slotsForDate: ScanSlotId[] = [slotToSave];
    let versionsForDate = [] as ReturnType<typeof listDailyScanVersionsForFile>;
    let storageBackend = getDailyScanStorageBackend();
    let persistedToCloud = false;

    if (guard.isAdmin) {
      const [saved] = await Promise.all([
        saveDailyScanSnapshot({
          dateStr: bj.dateStr,
          slot: slotToSave,
          trigger: "manual",
          data: liveData,
          preventOverwriteCompleteWithIncomplete: true,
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
      versionsForDate = listDailyScanVersionsForFile(saved);
      storageBackend = saved.storageBackend ?? storageBackend;
      persistedToCloud = Boolean(saved.persistedToCloud);
    }

    const availableDates = await listAvailableScanDates();

    return NextResponse.json(
      {
        ...stripDailyScanVersionHistory(liveData),
        selectedDate: savedDate,
        selectedSlot: slotToSave,
        selectedVersionId: liveData.versionId ?? liveData.generatedAt,
        slotSavedAt,
        slotsForDate,
        versionsForDate,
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

/**
 * POST /api/research/recommendations
 * 管理员/代理触发两阶段全市场（~5,225 股）四大体系扫描并归档至 Supabase `daily_scan_snapshots`：
 * - 并发互斥锁（扫描进行中时立即返回 429）；
 * - 完整性校验门禁（若新扫描残缺且当日已有完整快照，拒绝覆盖云端完整快照）；
 * - 支持 `force=true` 绕过休市日短路，始终执行全市场两阶段漏斗重扫。
 */
export async function POST(request: Request) {
  const authCheck = verifyCronAuthorization(request);
  if (!authCheck.ok) {
    return NextResponse.json(
      { error: authCheck.error },
      { status: authCheck.status, headers: { "Cache-Control": "no-store" } }
    );
  }

  const { searchParams } = new URL(request.url);
  const rawBody = (await request.json().catch(() => ({}))) as {
    force?: boolean;
    slot?: string;
    bypassCache?: boolean;
  };
  const force = searchParams.get("force") === "true" || Boolean(rawBody.force);
  const bypassCache = Boolean(rawBody.bypassCache);
  const requestedSlot = parseSlot(rawBody.slot ?? searchParams.get("slot"));

  const bj = getBeijingNowInfo();
  const slotToSave: ScanSlotId = requestedSlot ?? bj.suggestedSlot;

  // 若非强制绕过缓存，先检查当日现有完整快照是否处于 5 分钟新鲜窗口或休市无新行情
  if (!bypassCache) {
    const existingFile = await readDailyScanFile(bj.dateStr);
    const picked = existingFile
      ? pickDailyScanVersionFromFile(existingFile, { slot: slotToSave })
      : null;

    if (existingFile && picked && isCompleteFullMarketDailyScan(picked.data)) {
      const f = picked.data.fullMarketFunnel;
      const cacheDecision = evaluateFullMarketRescanCachePolicy(
        {
          scanDate: existingFile.date,
          generatedAt: picked.savedAt,
          storageBackend: existingFile.storageBackend,
          breadth: f
            ? {
                totalActiveNonSt: f.scannedValidCount,
                totalListedCatalog: f.catalogTotal,
              }
            : null,
        },
        {
          supabaseConfigured: isSupabaseServerPersistenceConfigured(),
          force,
        }
      );

      if (cacheDecision.shouldUseCache) {
        const availableDates = await listAvailableScanDates();
        const versionsForDate = listDailyScanVersionsForFile(existingFile);
        return NextResponse.json(
          {
            ...stripDailyScanVersionHistory(picked.data),
            selectedDate: existingFile.date,
            selectedSlot: picked.slot,
            selectedVersionId: picked.versionId,
            slotSavedAt: picked.savedAt,
            slotsForDate: Object.keys(existingFile.slots) as ScanSlotId[],
            versionsForDate,
            availableDates,
            fromArchive: true,
            fromCache: true,
            cacheReason: cacheDecision.reason,
            cacheMessage: cacheDecision.message,
            storageBackend: existingFile.storageBackend ?? getDailyScanStorageBackend(),
            persistedToCloud: existingFile.storageBackend === "supabase",
            scanStatus: "success",
            scanDurationMs: f?.scanDurationMs ?? 0,
          },
          { headers: { "Cache-Control": "no-store" } }
        );
      }
    }
  }

  // 并发互斥锁：同一时间仅允许 1 个全市场四大体系重扫任务运行
  const lock = tryAcquireOperationLock(RECOMMENDATIONS_RESCAN_LOCK_KEY);
  if (!lock.acquired) {
    return NextResponse.json(
      {
        error: `四大体系全市场扫描正在进行中（已运行 ${lock.elapsedSec} 秒），请等待本次扫描完成后再试。`,
        retryAfterSec: lock.retryAfterSec,
      },
      {
        status: 429,
        headers: {
          "Cache-Control": "no-store",
          "Retry-After": String(lock.retryAfterSec),
        },
      }
    );
  }

  try {
    const fullMarket = await readLatestFullMarketDiscovery().catch(() => null);
    const liveData = await generateMultiSystemRecommendations({
      fullMarket,
      includeRadarExternal: true,
      fullMarketScanMode: "full_market_2stage",
    });

    const isComplete = Boolean(liveData.fullMarketFunnel?.isComplete);

    const saved = await saveDailyScanSnapshot({
      dateStr: bj.dateStr,
      slot: slotToSave,
      trigger: "manual",
      data: liveData,
      preventOverwriteCompleteWithIncomplete: true,
    });

    if (!saved.skippedOverwriteBecauseIncomplete) {
      await freezeDailySignalSnapshots({
        scanDate: bj.dateStr,
        recommendations: liveData,
        fullMarket,
      }).catch(() => null);
    }

    const availableDates = await listAvailableScanDates();
    const versionsForDate = listDailyScanVersionsForFile(saved);
    const storageBackend = saved.storageBackend ?? getDailyScanStorageBackend();

    return NextResponse.json(
      {
        ...stripDailyScanVersionHistory(liveData),
        selectedDate: saved.date,
        selectedSlot: slotToSave,
        selectedVersionId: liveData.versionId ?? liveData.generatedAt,
        slotSavedAt: saved.slots[slotToSave]?.savedAt ?? saved.updatedAt,
        slotsForDate: Object.keys(saved.slots) as ScanSlotId[],
        versionsForDate,
        availableDates,
        fromArchive: false,
        fromCache: false,
        storageBackend: saved.skippedOverwriteBecauseIncomplete
          ? "none"
          : storageBackend,
        persistedToCloud:
          !saved.skippedOverwriteBecauseIncomplete && Boolean(saved.persistedToCloud),
        persistedToLocal:
          !saved.skippedOverwriteBecauseIncomplete && Boolean(saved.persistedToLocal),
        skippedOverwriteBecauseIncomplete: Boolean(
          saved.skippedOverwriteBecauseIncomplete
        ),
        scanStatus: isComplete ? "success" : "incomplete",
        scanDurationMs: liveData.fullMarketFunnel?.scanDurationMs ?? 0,
      },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : "全市场四大体系扫描失败";
    return NextResponse.json(
      { error: message, scanStatus: "failed" },
      { status: 500, headers: { "Cache-Control": "no-store" } }
    );
  } finally {
    releaseOperationLock(RECOMMENDATIONS_RESCAN_LOCK_KEY);
  }
}
