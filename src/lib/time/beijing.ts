/**
 * 全仓统一北京时间（Asia/Shanghai，UTC+8，无夏令时）工具模块
 * 铁律：
 * - 严格使用 `hourCycle: "h23"`（00–23），彻底消灭 `hour12: false` 在部分运行时于零点输出 "24:xx" 的隐患；
 * - 零 Node.js 专属依赖，服务端路由、量化引擎与 `"use client"` 组件均可安全复用；
 * - 替换所有 `new Date().toISOString().slice(0, 10)` UTC 截断，避免北京时间 00:00–07:59 误取昨日日期。
 */

export interface BeijingClockParts {
  year: string;
  month: string;
  day: string;
  dateStr: string; // YYYY-MM-DD
  monthStr: string; // YYYY-MM
  hour: number; // 0..23
  minute: number; // 0..59
  second: number; // 0..59
  minutesOfDay: number; // 0..1439
  weekdayNum: number; // 1=Mon .. 7=Sun
  isWeekday: boolean;
  isSaturday: boolean;
  label: string; // YYYY-MM-DD HH:MM
}

const WEEKDAY_MAP: Record<string, number> = {
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
  Sun: 7,
};

export function getBeijingClockParts(date = new Date()): BeijingClockParts {
  const safeDate = Number.isFinite(date.getTime()) ? date : new Date();
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    weekday: "short",
    hourCycle: "h23",
  });

  const parts = formatter.formatToParts(safeDate);
  const pick = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  const year = pick("year");
  const month = pick("month");
  const day = pick("day");
  // 双重保险：即便极端 locale 返回 "24"，模 24 归零至 0..23
  const rawHour = Number(pick("hour"));
  const hour = Number.isFinite(rawHour) ? rawHour % 24 : 0;
  const rawMinute = Number(pick("minute"));
  const minute = Number.isFinite(rawMinute) ? rawMinute : 0;
  const rawSecond = Number(pick("second"));
  const second = Number.isFinite(rawSecond) ? rawSecond : 0;
  const weekdayNum = WEEKDAY_MAP[pick("weekday")] ?? 1;

  const dateStr = `${year}-${month}-${day}`;
  const monthStr = `${year}-${month}`;
  const label = `${dateStr} ${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;

  return {
    year,
    month,
    day,
    dateStr,
    monthStr,
    hour,
    minute,
    second,
    minutesOfDay: hour * 60 + minute,
    weekdayNum,
    isWeekday: weekdayNum >= 1 && weekdayNum <= 5,
    isSaturday: weekdayNum === 6,
    label,
  };
}

export function getBeijingDateStr(date = new Date()): string {
  return getBeijingClockParts(date).dateStr;
}

export function getBeijingMonthStr(date = new Date()): string {
  return getBeijingClockParts(date).monthStr;
}

/**
 * 以北京时间当日为基准，向前/向后偏移指定自然日（如 offsetDays = -35 表示 35 天前）
 */
export function getBeijingOffsetDateStr(offsetDays: number, baseDate = new Date()): string {
  const safeOffset = Number.isFinite(offsetDays) ? offsetDays : 0;
  const shifted = new Date(baseDate.getTime() + safeOffset * 86_400_000);
  return getBeijingDateStr(shifted);
}

/**
 * 安全格式化任意 ISO 时间戳为北京时间字符串（严格 h23 00–23，损坏输入返回 fallback 绝不抛出 RangeError）
 */
export function formatBeijingDateTime(
  raw: string | Date | null | undefined,
  options?: { includeDate?: boolean; includeSeconds?: boolean; fallback?: string }
): string {
  const fallback = options?.fallback ?? "未记录";
  if (!raw) return fallback;
  const d = raw instanceof Date ? raw : new Date(raw);
  if (Number.isNaN(d.getTime())) return fallback;
  try {
    const p = getBeijingClockParts(d);
    const hh = String(p.hour).padStart(2, "0");
    const mm = String(p.minute).padStart(2, "0");
    const ss = String(p.second).padStart(2, "0");
    const timePart = options?.includeSeconds ? `${hh}:${mm}:${ss}` : `${hh}:${mm}`;
    return options?.includeDate === false ? timePart : `${p.month}/${p.day} ${timePart}`;
  } catch {
    return fallback;
  }
}
