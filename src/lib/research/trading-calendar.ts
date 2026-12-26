/**
 * A 股沪深交易所法定休市日历与盘后真实交易日交叉校验工具
 * - 沪深交易所所有周六/周日一律休市（含国务院调休上班周末亦不开市）；
 * - 内置 2025–2027 年法定工作日休市清单，支持通过环境变量 `A_SHARE_EXTRA_CLOSED_DATES`
 *   （逗号分隔 YYYY-MM-DD）动态追加未来年份休市日而无需重新发版；
 * - 盘后（18:00/21:00）定时任务可叠加调用 `verifyRealMarketTradingDay` 交叉核验上证指数（sh000001）
 *   最新真实日 K 交易日，彻底杜绝法定节假日或临时休市写入重复陈旧快照。
 */

const STATUTORY_WEEKDAY_HOLIDAYS: Record<string, string> = {
  // ===== 2025 =====
  "2025-01-01": "元旦休市",
  "2025-01-28": "春节休市",
  "2025-01-29": "春节休市",
  "2025-01-30": "春节休市",
  "2025-01-31": "春节休市",
  "2025-02-03": "春节休市",
  "2025-02-04": "春节休市",
  "2025-04-04": "清明节休市",
  "2025-05-01": "劳动节休市",
  "2025-05-02": "劳动节休市",
  "2025-05-05": "劳动节休市",
  "2025-06-02": "端午节休市",
  "2025-10-01": "国庆/中秋休市",
  "2025-10-02": "国庆/中秋休市",
  "2025-10-03": "国庆/中秋休市",
  "2025-10-06": "国庆/中秋休市",
  "2025-10-07": "国庆/中秋休市",
  "2025-10-08": "国庆/中秋休市",

  // ===== 2026 =====
  "2026-01-01": "元旦休市",
  "2026-01-02": "元旦休市",
  "2026-02-16": "春节休市",
  "2026-02-17": "春节休市",
  "2026-02-18": "春节休市",
  "2026-02-19": "春节休市",
  "2026-02-20": "春节休市",
  "2026-02-23": "春节休市",
  "2026-04-06": "清明节休市",
  "2026-05-01": "劳动节休市",
  "2026-05-04": "劳动节休市",
  "2026-05-05": "劳动节休市",
  "2026-06-19": "端午节休市",
  "2026-09-25": "中秋节休市",
  "2026-10-01": "国庆节休市",
  "2026-10-02": "国庆节休市",
  "2026-10-05": "国庆节休市",
  "2026-10-06": "国庆节休市",
  "2026-10-07": "国庆节休市",

  // ===== 2027 =====
  "2027-01-01": "元旦休市",
  "2027-02-05": "春节休市",
  "2027-02-08": "春节休市",
  "2027-02-09": "春节休市",
  "2027-02-10": "春节休市",
  "2027-02-11": "春节休市",
  "2027-04-05": "清明节休市",
  "2027-05-03": "劳动节休市",
  "2027-05-04": "劳动节休市",
  "2027-05-05": "劳动节休市",
  "2027-06-09": "端午节休市",
  "2027-09-15": "中秋节休市",
  "2027-10-01": "国庆节休市",
  "2027-10-04": "国庆节休市",
  "2027-10-05": "国庆节休市",
  "2027-10-06": "国庆节休市",
  "2027-10-07": "国庆节休市",
};

function parseExtraClosedDates(rawEnv?: string): Set<string> {
  const src = rawEnv ?? (typeof process !== "undefined" ? process.env.A_SHARE_EXTRA_CLOSED_DATES : "");
  const out = new Set<string>();
  if (!src) return out;
  for (const seg of src.split(",")) {
    const trimmed = seg.trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
      out.add(trimmed);
    }
  }
  return out;
}

export function isAShareHoliday(
  dateStr: string,
  extraClosedDatesEnv?: string
): { isHoliday: boolean; holidayName: string | null } {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
    return { isHoliday: false, holidayName: null };
  }
  if (STATUTORY_WEEKDAY_HOLIDAYS[dateStr]) {
    return { isHoliday: true, holidayName: STATUTORY_WEEKDAY_HOLIDAYS[dateStr] };
  }
  if (parseExtraClosedDates(extraClosedDatesEnv).has(dateStr)) {
    return { isHoliday: true, holidayName: "自定义配置休市日" };
  }
  return { isHoliday: false, holidayName: null };
}

export function isAShareTradingDay(
  dateStr: string,
  options?: { extraClosedDatesEnv?: string }
): { isTradingDay: boolean; reason: string } {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
    return { isTradingDay: false, reason: `无效日期格式 (${dateStr})` };
  }
  const [y, m, d] = dateStr.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (
    Number.isNaN(dt.getTime()) ||
    dt.getUTCFullYear() !== y ||
    dt.getUTCMonth() !== m - 1 ||
    dt.getUTCDate() !== d
  ) {
    return { isTradingDay: false, reason: `非法日历日期 (${dateStr})` };
  }

  const dow = dt.getUTCDay(); // 0=Sun, 6=Sat
  if (dow === 0 || dow === 6) {
    return {
      isTradingDay: false,
      reason: `${dateStr} 为${dow === 6 ? "周六" : "周日"}，沪深交易所休市`,
    };
  }

  const holiday = isAShareHoliday(dateStr, options?.extraClosedDatesEnv);
  if (holiday.isHoliday) {
    return {
      isTradingDay: false,
      reason: `${dateStr} 为 A 股法定节假日（${holiday.holidayName}）`,
    };
  }

  return { isTradingDay: true, reason: `${dateStr} 为常规 A 股交易日` };
}

export function getPreviousAShareTradingDay(
  dateStr: string,
  options?: { extraClosedDatesEnv?: string }
): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return dateStr;
  const [y, m, d] = dateStr.split("-").map(Number);
  let cursorMs = Date.UTC(y, m - 1, d);
  for (let i = 0; i < 20; i++) {
    cursorMs -= 86_400_000;
    const cand = new Date(cursorMs).toISOString().slice(0, 10);
    if (isAShareTradingDay(cand, options).isTradingDay) {
      return cand;
    }
  }
  return dateStr;
}

export interface RealTradingDayCheckResult {
  isRealTradingDay: boolean;
  latestIndexDate: string | null;
  reason: string;
}

/**
 * 盘后真实交易日双重核验（静态法定休市日历 + 上证指数 sh000001 最新日 K 日期交叉确认）：
 * - 命中周末或法定节假日立即静态拦截（零网络开销）；
 * - 盘后（18:00/21:00）拉取上证指数近 5 日日线，若最新 K 线日期严格早于目标日期 dateStr，
 *   说明当日交易所实际未开市（如临时休市或未录入的新年份假期），立即拦截跳过。
 */
export async function verifyRealMarketTradingDay(
  dateStr: string,
  options?: {
    extraClosedDatesEnv?: string;
    checkLiveIndex?: boolean;
    fetchImpl?: (input: string, init?: RequestInit) => Promise<Response>;
    timeoutMs?: number;
  }
): Promise<RealTradingDayCheckResult> {
  const staticCheck = isAShareTradingDay(dateStr, {
    extraClosedDatesEnv: options?.extraClosedDatesEnv,
  });
  if (!staticCheck.isTradingDay) {
    return {
      isRealTradingDay: false,
      latestIndexDate: null,
      reason: staticCheck.reason,
    };
  }

  if (options?.checkLiveIndex === false) {
    return {
      isRealTradingDay: true,
      latestIndexDate: null,
      reason: staticCheck.reason,
    };
  }

  const fetchFn = options?.fetchImpl ?? fetch;
  try {
    const res = await fetchFn(
      "https://proxy.finance.qq.com/ifzqgtimg/appstock/app/newfqkline/get?param=sh000001,day,,,5,bfq",
      {
        headers: { "User-Agent": "Mozilla/5.0" },
        cache: "no-store",
        signal: AbortSignal.timeout(options?.timeoutMs ?? 5000),
      }
    );
    if (!res.ok) {
      console.warn(`[trading-calendar] sh000001 交易日核验 HTTP ${res.status}，回退静态日历放行`);
      return {
        isRealTradingDay: true,
        latestIndexDate: null,
        reason: `${staticCheck.reason}（实时指数校验超时/HTTP ${res.status}，按静态日历放行）`,
      };
    }
    const json = (await res.json()) as {
      data?: Record<string, { day?: unknown[][] }>;
    };
    const rows = json.data?.sh000001?.day ?? [];
    let latestDate: string | null = null;
    for (const r of rows) {
      if (!Array.isArray(r) || r.length === 0) continue;
      const d = String(r[0]).slice(0, 10);
      if (/^\d{4}-\d{2}-\d{2}$/.test(d) && (!latestDate || d > latestDate)) {
        latestDate = d;
      }
    }
    if (latestDate && latestDate < dateStr) {
      return {
        isRealTradingDay: false,
        latestIndexDate: latestDate,
        reason: `上证指数最新真实交易日为 ${latestDate}（早于 ${dateStr}），判定当日沪深交易所未开市`,
      };
    }
    return {
      isRealTradingDay: true,
      latestIndexDate: latestDate,
      reason: latestDate
        ? `静态日历与上证指数日K（${latestDate}）双重确认开市`
        : staticCheck.reason,
    };
  } catch (err) {
    console.warn(
      `[trading-calendar] sh000001 交易日核验异常，回退静态日历放行:`,
      err instanceof Error ? err.message : String(err)
    );
    return {
      isRealTradingDay: true,
      latestIndexDate: null,
      reason: `${staticCheck.reason}（实时指数校验异常，按静态日历放行）`,
    };
  }
}
