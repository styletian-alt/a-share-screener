import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { MultiSystemRecommendationsResponse } from "./recommendation-engine";

export type ScanSlotId = "18:00" | "21:00" | "manual";

export interface DailyScanSlotRecord {
  slot: ScanSlotId;
  savedAt: string;
  trigger: "scheduled" | "manual";
  data: MultiSystemRecommendationsResponse;
}

export interface DailyScanFile {
  date: string; // YYYY-MM-DD（北京时间）
  updatedAt: string;
  latestSlot: ScanSlotId;
  slots: Partial<Record<ScanSlotId, DailyScanSlotRecord>>;
}

export interface DailyScanDateSummary {
  date: string;
  slots: ScanSlotId[];
  latestSlot: ScanSlotId;
  updatedAt: string;
  totalRecommended: number;
  sourceKind: string;
}

const DAILY_SCANS_DIR = path.join(process.cwd(), "data", "research", "daily-scans");

export function getBeijingNowInfo(date = new Date()) {
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    weekday: "short",
    hour12: false,
  });
  const parts = formatter.formatToParts(date);
  const pick = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  const year = pick("year");
  const month = pick("month");
  const day = pick("day");
  const hour = Number(pick("hour"));
  const minute = Number(pick("minute"));
  const weekdayStr = pick("weekday"); // Mon, Tue, Wed, Thu, Fri, Sat, Sun

  const weekdayMap: Record<string, number> = {
    Mon: 1,
    Tue: 2,
    Wed: 3,
    Thu: 4,
    Fri: 5,
    Sat: 6,
    Sun: 7,
  };
  const weekdayNum = weekdayMap[weekdayStr] ?? 1;
  const dateStr = `${year}-${month}-${day}`;
  const monthStr = `${year}-${month}`;
  const isTradingWeekday = weekdayNum >= 1 && weekdayNum <= 5;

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
    isSaturday: weekdayNum === 6,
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

export async function readDailyScanFile(dateStr: string): Promise<DailyScanFile | null> {
  if (!isValidDateStr(dateStr)) return null;
  try {
    const raw = await readFile(getFilePathForDate(dateStr), "utf-8");
    return JSON.parse(raw) as DailyScanFile;
  } catch {
    return null;
  }
}

export async function saveDailyScanSnapshot(params: {
  dateStr?: string;
  slot: ScanSlotId;
  trigger: "scheduled" | "manual";
  data: MultiSystemRecommendationsResponse;
}): Promise<DailyScanFile> {
  const bj = getBeijingNowInfo();
  const dateStr = params.dateStr && isValidDateStr(params.dateStr) ? params.dateStr : bj.dateStr;
  const nowIso = new Date().toISOString();

  const existing = await readDailyScanFile(dateStr);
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
        data: params.data,
      },
    },
  };

  try {
    await mkdir(DAILY_SCANS_DIR, { recursive: true });
    await writeFile(getFilePathForDate(dateStr), JSON.stringify(next, null, 2), "utf-8");
  } catch {
    // 只读云端 Serverless 文件系统时静默忽略本地写盘，不阻断接口响应
  }
  return next;
}

export async function listAvailableScanDates(): Promise<DailyScanDateSummary[]> {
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

export async function readDailyScansInRange(
  startDate: string,
  endDate: string
): Promise<DailyScanFile[]> {
  const all = await listAvailableScanDates();
  const matchedDates = all
    .map((d) => d.date)
    .filter((d) => d >= startDate && d <= endDate)
    .sort();

  const records: DailyScanFile[] = [];
  for (const d of matchedDates) {
    const f = await readDailyScanFile(d);
    if (f) records.push(f);
  }
  return records;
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
