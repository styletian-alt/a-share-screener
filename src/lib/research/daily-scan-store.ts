import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  isSupabaseServerPersistenceConfigured,
  supabaseRestSelect,
  supabaseRestUpsert,
} from "@/lib/supabase/server";
import type { MultiSystemRecommendationsResponse } from "./recommendation-engine";
import { isAShareTradingDay } from "./trading-calendar";
import { getBeijingClockParts } from "@/lib/time/beijing";

export type ScanSlotId = "18:00" | "21:00" | "manual";
export type PersistenceBackend = "supabase" | "local_json" | "none";

export interface DailyScanVersionMeta {
  versionId: string;
  scanDate: string;
  slot: ScanSlotId;
  savedAt: string;
  trigger: "scheduled" | "manual";
  scannedValidCount: number;
  catalogTotal: number;
  coarseCandidateCount: number;
  riskVetoedCount: number;
  totalRecommended: number;
  totalWatchCandidates: number;
  isComplete: boolean;
  scanMode: "full_market_2stage" | "dual_pool_legacy";
}

interface DailyScanStoredVersionEntry {
  versionId: string;
  slot: ScanSlotId;
  savedAt: string;
  trigger: "scheduled" | "manual";
  data: MultiSystemRecommendationsResponse;
}

type StoredDailyScanPayload = MultiSystemRecommendationsResponse & {
  versionHistory?: DailyScanStoredVersionEntry[];
};

export interface DailyScanSlotRecord {
  slot: ScanSlotId;
  savedAt: string;
  trigger: "scheduled" | "manual";
  data: StoredDailyScanPayload;
}

export interface DailyScanFile {
  date: string; // YYYY-MM-DD（北京时间）
  updatedAt: string;
  latestSlot: ScanSlotId;
  slots: Partial<Record<ScanSlotId, DailyScanSlotRecord>>;
  storageBackend?: PersistenceBackend;
  persistedToCloud?: boolean;
  persistedToLocal?: boolean;
  /** 若本次扫描结果不完整且云端已有完整快照，为防止残缺覆盖完整快照而跳过写库 */
  skippedOverwriteBecauseIncomplete?: boolean;
}

export interface DailyScanDateSummary {
  date: string;
  slots: ScanSlotId[];
  latestSlot: ScanSlotId;
  updatedAt: string;
  totalRecommended: number;
  sourceKind: string;
}

interface SupabaseDailyScanRow {
  scan_date: string;
  slot: ScanSlotId;
  trigger_type: "scheduled" | "manual";
  source_kind?: string;
  total_recommended?: number;
  payload_json: StoredDailyScanPayload;
  saved_at: string;
}

interface SupabaseDailyScanSummaryRow {
  scan_date: string;
  slot: ScanSlotId;
  saved_at: string;
  total_recommended: number;
  source_kind: string;
}

const DAILY_SCANS_DIR = path.join(process.cwd(), "data", "research", "daily-scans");
const VALID_SLOTS = new Set<ScanSlotId>(["18:00", "21:00", "manual"]);
const MAX_VERSIONS_PER_SLOT = 5;

export function stripDailyScanVersionHistory(
  data: StoredDailyScanPayload | MultiSystemRecommendationsResponse
): MultiSystemRecommendationsResponse {
  const clone = { ...data } as StoredDailyScanPayload;
  delete clone.versionHistory;
  return clone;
}

export function isCompleteFullMarketDailyScan(
  data: MultiSystemRecommendationsResponse | null | undefined
): boolean {
  if (!data?.fullMarketFunnel) return false;
  return (
    data.fullMarketFunnel.mode === "full_market_2stage" &&
    Boolean(data.fullMarketFunnel.isComplete)
  );
}

function countTotalWatchCandidates(data: MultiSystemRecommendationsResponse): number {
  return (
    (data.groups["short-term"]?.watchItems?.length ?? 0) +
    (data.groups["value-reval"]?.watchItems?.length ?? 0) +
    (data.groups["ai-industry"]?.watchItems?.length ?? 0) +
    (data.groups["chinext-20cm"]?.watchItems?.length ?? 0)
  );
}

function toVersionMeta(params: {
  scanDate: string;
  slot: ScanSlotId;
  savedAt: string;
  trigger: "scheduled" | "manual";
  data: MultiSystemRecommendationsResponse;
}): DailyScanVersionMeta {
  const f = params.data.fullMarketFunnel;
  const versionId = params.data.versionId || params.data.generatedAt || params.savedAt;
  return {
    versionId,
    scanDate: params.scanDate,
    slot: params.slot,
    savedAt: params.savedAt,
    trigger: params.trigger,
    scannedValidCount: f?.scannedValidCount ?? params.data.universeTotal,
    catalogTotal: f?.catalogTotal ?? params.data.universeTotal,
    coarseCandidateCount: f?.coarseCandidateCount ?? params.data.universeTotal,
    riskVetoedCount:
      f?.riskVetoedCount ?? params.data.dualPoolSummary?.cninfoRiskVetoedCount ?? 0,
    totalRecommended: countTotalRecommended(params.data),
    totalWatchCandidates: countTotalWatchCandidates(params.data),
    isComplete: f ? Boolean(f.isComplete) : false,
    scanMode: f?.mode ?? "dual_pool_legacy",
  };
}

export function listDailyScanVersionsForFile(file: DailyScanFile): DailyScanVersionMeta[] {
  const dedup = new Map<string, DailyScanVersionMeta>();

  for (const slotKey of Object.keys(file.slots) as ScanSlotId[]) {
    const rec = file.slots[slotKey];
    if (!rec?.data) continue;
    const headData = stripDailyScanVersionHistory(rec.data);
    const headMeta = toVersionMeta({
      scanDate: file.date,
      slot: rec.slot,
      savedAt: rec.savedAt,
      trigger: rec.trigger,
      data: headData,
    });
    dedup.set(`${rec.slot}::${headMeta.versionId}`, headMeta);

    for (const hist of rec.data.versionHistory ?? []) {
      if (!hist?.data) continue;
      const histClean = stripDailyScanVersionHistory(hist.data);
      const histMeta = toVersionMeta({
        scanDate: file.date,
        slot: hist.slot ?? rec.slot,
        savedAt: hist.savedAt,
        trigger: hist.trigger ?? rec.trigger,
        data: { ...histClean, versionId: hist.versionId },
      });
      const key = `${histMeta.slot}::${histMeta.versionId}`;
      if (!dedup.has(key)) {
        dedup.set(key, histMeta);
      }
    }
  }

  return Array.from(dedup.values()).sort((a, b) =>
    a.savedAt < b.savedAt ? 1 : a.savedAt > b.savedAt ? -1 : 0
  );
}

export function pickDailyScanVersionFromFile(
  file: DailyScanFile,
  options?: { slot?: ScanSlotId | null; versionId?: string | null }
): {
  slot: ScanSlotId;
  versionId: string;
  savedAt: string;
  trigger: "scheduled" | "manual";
  data: MultiSystemRecommendationsResponse;
  isHistoricalVersion: boolean;
} | null {
  const wantedVersion = options?.versionId?.trim();
  if (wantedVersion) {
    for (const slotKey of Object.keys(file.slots) as ScanSlotId[]) {
      const rec = file.slots[slotKey];
      if (!rec?.data) continue;
      const headVid = rec.data.versionId || rec.data.generatedAt || rec.savedAt;
      if (headVid === wantedVersion) {
        return {
          slot: rec.slot,
          versionId: headVid,
          savedAt: rec.savedAt,
          trigger: rec.trigger,
          data: stripDailyScanVersionHistory(rec.data),
          isHistoricalVersion: false,
        };
      }
      const histHit = (rec.data.versionHistory ?? []).find(
        (h) => h.versionId === wantedVersion
      );
      if (histHit) {
        return {
          slot: histHit.slot ?? rec.slot,
          versionId: histHit.versionId,
          savedAt: histHit.savedAt,
          trigger: histHit.trigger ?? rec.trigger,
          data: stripDailyScanVersionHistory(histHit.data),
          isHistoricalVersion: true,
        };
      }
    }
  }

  const picked = getPrimaryDataFromDailyFile(file, options?.slot);
  if (!picked) return null;
  const cleanData = stripDailyScanVersionHistory(picked.record.data);
  return {
    slot: picked.slot,
    versionId: cleanData.versionId || cleanData.generatedAt || picked.record.savedAt,
    savedAt: picked.record.savedAt,
    trigger: picked.record.trigger,
    data: cleanData,
    isHistoricalVersion: false,
  };
}

export function getDailyScanStorageBackend(): PersistenceBackend {
  return isSupabaseServerPersistenceConfigured() ? "supabase" : "local_json";
}

export function getBeijingNowInfo(date = new Date()) {
  const clk = getBeijingClockParts(date);
  const { dateStr, monthStr, hour, minute, weekdayNum, isWeekday: isTradingWeekday, isSaturday } = clk;
  const tradingCalendar = isAShareTradingDay(dateStr);

  let suggestedSlot: ScanSlotId = "manual";
  if (hour >= 20) suggestedSlot = "21:00";
  else if (hour >= 17) suggestedSlot = "18:00";

  return {
    dateStr,
    monthStr,
    hour,
    minute,
    weekdayNum,
    isTradingWeekday,
    isTradingDay: tradingCalendar.isTradingDay,
    nonTradingReason: tradingCalendar.isTradingDay ? null : tradingCalendar.reason,
    isSaturday,
    suggestedSlot,
  };
}

function isValidDateStr(s: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(s);
}

function getFilePathForDate(dateStr: string): string {
  return path.join(DAILY_SCANS_DIR, `${dateStr}.json`);
}

function countTotalRecommended(data: MultiSystemRecommendationsResponse): number {
  return (
    data.groups["short-term"].items.length +
    data.groups["value-reval"].items.length +
    data.groups["ai-industry"].items.length +
    data.groups["chinext-20cm"].items.length
  );
}

function normalizeDateKey(raw: string): string {
  return raw.slice(0, 10);
}

function assembleDailyScanFileFromRows(
  dateStr: string,
  rows: SupabaseDailyScanRow[]
): DailyScanFile | null {
  const slots: Partial<Record<ScanSlotId, DailyScanSlotRecord>> = {};
  let latestSlot: ScanSlotId = "manual";
  let updatedAt = "";

  for (const row of rows) {
    if (!VALID_SLOTS.has(row.slot) || !row.payload_json) continue;
    slots[row.slot] = {
      slot: row.slot,
      savedAt: row.saved_at,
      trigger: row.trigger_type === "scheduled" ? "scheduled" : "manual",
      data: row.payload_json,
    };
    if (!updatedAt || row.saved_at >= updatedAt) {
      updatedAt = row.saved_at;
      latestSlot = row.slot;
    }
  }

  if (Object.keys(slots).length === 0) return null;

  return {
    date: dateStr,
    updatedAt: updatedAt || new Date().toISOString(),
    latestSlot,
    slots,
    storageBackend: "supabase",
    persistedToCloud: true,
  };
}

async function readLocalDailyScanFile(dateStr: string): Promise<DailyScanFile | null> {
  if (!isValidDateStr(dateStr)) return null;
  try {
    const raw = await readFile(getFilePathForDate(dateStr), "utf-8");
    const parsed = JSON.parse(raw) as DailyScanFile;
    return {
      ...parsed,
      storageBackend: "local_json",
    };
  } catch {
    return null;
  }
}

async function listLocalScanDates(): Promise<DailyScanDateSummary[]> {
  try {
    const entries = await readdir(DAILY_SCANS_DIR);
    const jsonFiles = entries
      .filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f))
      .sort()
      .reverse();

    const summaries: DailyScanDateSummary[] = [];
    for (const file of jsonFiles) {
      try {
        const raw = await readFile(path.join(DAILY_SCANS_DIR, file), "utf-8");
        const parsed = JSON.parse(raw) as DailyScanFile;
        const slotKeys = Object.keys(parsed.slots) as ScanSlotId[];
        const latestRec = parsed.slots[parsed.latestSlot] ?? parsed.slots[slotKeys[0]];
        if (!latestRec) continue;
        summaries.push({
          date: parsed.date,
          slots: slotKeys,
          latestSlot: parsed.latestSlot,
          updatedAt: parsed.updatedAt,
          totalRecommended: countTotalRecommended(latestRec.data),
          sourceKind: latestRec.data.dataSource.source,
        });
      } catch {
        continue;
      }
    }
    return summaries;
  } catch {
    return [];
  }
}

export async function readDailyScanFile(dateStr: string): Promise<DailyScanFile | null> {
  if (!isValidDateStr(dateStr)) return null;

  // 1. 优先从 Supabase 读取云端归档
  if (isSupabaseServerPersistenceConfigured()) {
    const rows = await supabaseRestSelect<SupabaseDailyScanRow>(
      "daily_scan_snapshots",
      `select=scan_date,slot,trigger_type,saved_at,payload_json&scan_date=eq.${encodeURIComponent(
        dateStr
      )}&order=saved_at.asc`
    );
    if (rows && rows.length > 0) {
      const assembled = assembleDailyScanFileFromRows(dateStr, rows);
      if (assembled) return assembled;
    }
  }

  // 2. 降级读取本地 JSON（本地开发或云端尚未迁移的历史快照）
  return readLocalDailyScanFile(dateStr);
}

export async function saveDailyScanSnapshot(params: {
  dateStr?: string;
  slot: ScanSlotId;
  trigger: "scheduled" | "manual";
  data: MultiSystemRecommendationsResponse;
  preventOverwriteCompleteWithIncomplete?: boolean;
}): Promise<DailyScanFile> {
  const bj = getBeijingNowInfo();
  const dateStr = params.dateStr && isValidDateStr(params.dateStr) ? params.dateStr : bj.dateStr;
  const nowIso = new Date().toISOString();
  const guardIncomplete = params.preventOverwriteCompleteWithIncomplete ?? true;

  const existing = await readDailyScanFile(dateStr);
  const existingSlotRec = existing?.slots[params.slot];

  // 完整性保护：若同日同槽位已有完整全市场快照，严禁被不完整扫描覆盖！
  const incomingIsIncompleteFullMarket =
    params.data.fullMarketFunnel?.mode === "full_market_2stage" &&
    !params.data.fullMarketFunnel.isComplete;
  if (
    guardIncomplete &&
    existing &&
    existingSlotRec?.data &&
    isCompleteFullMarketDailyScan(existingSlotRec.data) &&
    incomingIsIncompleteFullMarket
  ) {
    return {
      ...existing,
      skippedOverwriteBecauseIncomplete: true,
    };
  }

  const cleanIncoming: MultiSystemRecommendationsResponse = {
    ...stripDailyScanVersionHistory(params.data),
    versionId: params.data.versionId || params.data.generatedAt || nowIso,
  };

  // 构建同槽位历史版本链（最多保留最近 5 版，支持同日多次重扫版本回看）
  const priorHistory: DailyScanStoredVersionEntry[] = [];
  if (existingSlotRec?.data) {
    const prevClean = stripDailyScanVersionHistory(existingSlotRec.data);
    const prevVid =
      prevClean.versionId || prevClean.generatedAt || existingSlotRec.savedAt;
    if (prevVid !== cleanIncoming.versionId) {
      priorHistory.push({
        versionId: prevVid,
        slot: existingSlotRec.slot,
        savedAt: existingSlotRec.savedAt,
        trigger: existingSlotRec.trigger,
        data: prevClean,
      });
    }
    for (const h of existingSlotRec.data.versionHistory ?? []) {
      if (
        h?.versionId &&
        h.versionId !== cleanIncoming.versionId &&
        !priorHistory.some((x) => x.versionId === h.versionId)
      ) {
        priorHistory.push({
          ...h,
          data: stripDailyScanVersionHistory(h.data),
        });
      }
    }
  }

  const payloadToPersist: StoredDailyScanPayload = {
    ...cleanIncoming,
    versionHistory: priorHistory.slice(0, MAX_VERSIONS_PER_SLOT - 1),
  };

  const next: DailyScanFile = {
    date: dateStr,
    updatedAt: nowIso,
    latestSlot: params.slot,
    slots: {
      ...(existing?.slots ?? {}),
      [params.slot]: {
        slot: params.slot,
        savedAt: nowIso,
        trigger: params.trigger,
        data: payloadToPersist,
      },
    },
  };

  // 1. 若已配置 Supabase，优先 upsert 到云端 daily_scan_snapshots 表（按 scan_date + slot 隔离）
  let persistedToCloud = false;
  if (isSupabaseServerPersistenceConfigured()) {
    persistedToCloud = await supabaseRestUpsert(
      "daily_scan_snapshots",
      {
        scan_date: dateStr,
        slot: params.slot,
        trigger_type: params.trigger,
        source_kind: cleanIncoming.dataSource.source,
        total_recommended: countTotalRecommended(cleanIncoming),
        payload_json: payloadToPersist,
        saved_at: nowIso,
        updated_at: nowIso,
      },
      "scan_date,slot"
    );
  }

  // 2. 同时尽力落盘本地 JSON（真实追踪 persistedToLocal，严禁云端+只读盘双失败时伪报 local_json）
  let persistedToLocal = false;
  try {
    await mkdir(DAILY_SCANS_DIR, { recursive: true });
    await writeFile(getFilePathForDate(dateStr), JSON.stringify(next, null, 2), "utf-8");
    persistedToLocal = true;
  } catch (err) {
    if (!persistedToCloud) {
      console.error(
        `[daily-scan-store] 每日扫描快照云端与本地双写均失败 (${dateStr}/${params.slot}):`,
        err instanceof Error ? err.message : String(err)
      );
    }
  }

  return {
    ...next,
    storageBackend: persistedToCloud
      ? "supabase"
      : persistedToLocal
      ? "local_json"
      : "none",
    persistedToCloud,
    persistedToLocal,
  };
}

export async function listAvailableScanDates(): Promise<DailyScanDateSummary[]> {
  const localSummaries = await listLocalScanDates();

  if (!isSupabaseServerPersistenceConfigured()) {
    return localSummaries;
  }

  const rows = await supabaseRestSelect<SupabaseDailyScanSummaryRow>(
    "daily_scan_snapshots",
    "select=scan_date,slot,saved_at,total_recommended,source_kind&order=scan_date.desc,saved_at.desc&limit=500"
  );

  if (!rows) {
    return localSummaries;
  }

  const byDate = new Map<string, DailyScanDateSummary>();

  for (const row of rows) {
    if (!VALID_SLOTS.has(row.slot)) continue;
    const d = normalizeDateKey(row.scan_date);
    const existing = byDate.get(d);
    if (!existing) {
      byDate.set(d, {
        date: d,
        slots: [row.slot],
        latestSlot: row.slot,
        updatedAt: row.saved_at,
        totalRecommended: Number(row.total_recommended ?? 0),
        sourceKind: row.source_kind || "public",
      });
    } else {
      if (!existing.slots.includes(row.slot)) {
        existing.slots.push(row.slot);
      }
      if (row.saved_at > existing.updatedAt) {
        existing.updatedAt = row.saved_at;
        existing.latestSlot = row.slot;
        existing.totalRecommended = Number(row.total_recommended ?? existing.totalRecommended);
        existing.sourceKind = row.source_kind || existing.sourceKind;
      }
    }
  }

  // 合并本地尚未迁移的历史日期（云端同日优先）
  for (const local of localSummaries) {
    if (!byDate.has(local.date)) {
      byDate.set(local.date, local);
    }
  }

  return Array.from(byDate.values()).sort((a, b) => (a.date < b.date ? 1 : -1));
}

export async function readDailyScansInRange(
  startDate: string,
  endDate: string
): Promise<DailyScanFile[]> {
  const byDate = new Map<string, DailyScanFile>();

  // 1. 优先批量读取 Supabase 区间快照（单次 HTTP 请求，无需逐天 N+1 查询）
  if (isSupabaseServerPersistenceConfigured()) {
    const rows = await supabaseRestSelect<SupabaseDailyScanRow>(
      "daily_scan_snapshots",
      `select=scan_date,slot,trigger_type,saved_at,payload_json&and=(scan_date.gte.${encodeURIComponent(
        startDate
      )},scan_date.lte.${encodeURIComponent(endDate)})&order=scan_date.asc,saved_at.asc`
    );

    if (rows && rows.length > 0) {
      const grouped = new Map<string, SupabaseDailyScanRow[]>();
      for (const row of rows) {
        const d = normalizeDateKey(row.scan_date);
        const list = grouped.get(d) ?? [];
        list.push(row);
        grouped.set(d, list);
      }
      for (const [d, dateRows] of grouped.entries()) {
        const assembled = assembleDailyScanFileFromRows(d, dateRows);
        if (assembled) byDate.set(d, assembled);
      }
    }
  }

  // 2. 补齐本地目录中尚未同步到云端的同区间历史快照
  const localDates = await listLocalScanDates();
  const matchedLocalDates = localDates
    .map((d) => d.date)
    .filter((d) => d >= startDate && d <= endDate && !byDate.has(d))
    .sort();

  for (const d of matchedLocalDates) {
    const f = await readLocalDailyScanFile(d);
    if (f) byDate.set(d, f);
  }

  return Array.from(byDate.values()).sort((a, b) => (a.date > b.date ? 1 : -1));
}

export function getPrimaryDataFromDailyFile(
  file: DailyScanFile,
  preferredSlot?: ScanSlotId | null
): { slot: ScanSlotId; record: DailyScanSlotRecord } | null {
  if (preferredSlot && file.slots[preferredSlot]) {
    return { slot: preferredSlot, record: file.slots[preferredSlot]! };
  }
  // 默认优先取 21:00 晚间复核 -> 18:00 盘后首扫 -> manual
  for (const s of ["21:00", "18:00", "manual"] as ScanSlotId[]) {
    if (file.slots[s]) {
      return { slot: s, record: file.slots[s]! };
    }
  }
  return null;
}
