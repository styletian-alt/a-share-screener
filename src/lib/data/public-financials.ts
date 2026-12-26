import { getBeijingClockParts } from "@/lib/time/beijing";
import { enrichStockDividendQuality } from "./dividend-quality";
import type { StockItem } from "./types";

/**
 * 免费公开财报与分红连续性批量补全模块（东方财富数据中心公开接口 + 12 小时进程内缓存）：
 * 1. `RPT_LICO_FN_CPD`：批量回填最新完整年报加权 ROE（若新股尚无年报则按最新季报年化）；
 * 2. `RPT_SHAREBONUS_DET`：统计近 5 年实际现金分红年度数，辅助识别周期股一次性高分红陷阱；
 * 3. 接口波动或超时时优雅降级，由 `enrichStockDividendQuality` 使用 PB/PE(TTM) 恒等式兜底，杜绝 ROE 整列 `--`。
 */

export interface PublicFinancialSupplement {
  roe: number | null;
  roeSource: StockItem["roeSource"];
  roeReportPeriod: string | null;
  consecutiveDividendYears: number | null;
  expiresAtMs: number;
}

const FINANCIAL_CACHE_TTL_MS = 12 * 60 * 60 * 1000; // 12 小时
const publicFinancialCache = new Map<string, PublicFinancialSupplement>();

function chunkArray<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size));
  }
  return out;
}

function toNum(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string") {
    const n = Number(v.trim());
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function formatAnnualOrQuarterPeriod(dateStr: string): {
  label: string;
  isAnnual: boolean;
  annualizeFactor: number;
} {
  const y = dateStr.slice(0, 4);
  const md = dateStr.slice(5, 10);
  if (md === "12-31") return { label: `${y}年报`, isAnnual: true, annualizeFactor: 1 };
  if (md === "09-30") return { label: `${y}三季报(年化)`, isAnnual: false, annualizeFactor: 4 / 3 };
  if (md === "06-30") return { label: `${y}中报(年化)`, isAnnual: false, annualizeFactor: 2 };
  if (md === "03-31") return { label: `${y}一季报(年化)`, isAnnual: false, annualizeFactor: 4 };
  return { label: dateStr.slice(0, 10), isAnnual: false, annualizeFactor: 1 };
}

interface EmRoeRow {
  SECURITY_CODE?: string;
  WEIGHTAVG_ROE?: number | string | null;
  REPORTDATE?: string;
}

interface EmDividendRow {
  SECURITY_CODE?: string;
  REPORT_DATE?: string;
  PRETAX_BONUS_RMB?: number | string | null;
}

async function fetchEmRoeBatch(
  symbols: string[],
  timeoutMs: number
): Promise<Map<string, { roe: number; period: string }>> {
  const out = new Map<string, { roe: number; period: string }>();
  if (symbols.length === 0) return out;

  const filterList = symbols.map((s) => `"${s}"`).join(",");
  const qs = new URLSearchParams({
    reportName: "RPT_LICO_FN_CPD",
    columns: "SECURITY_CODE,WEIGHTAVG_ROE,REPORTDATE",
    filter: `(SECURITY_CODE in (${filterList}))`,
    sortColumns: "REPORTDATE",
    sortTypes: "-1",
    pageSize: String(Math.min(500, symbols.length * 6)),
  });

  try {
    const res = await fetch(
      `https://datacenter-web.eastmoney.com/api/data/v1/get?${qs.toString()}`,
      {
        headers: { "User-Agent": "Mozilla/5.0" },
        cache: "no-store",
        signal: AbortSignal.timeout(timeoutMs),
      }
    );
    if (!res.ok) return out;
    const json = (await res.json()) as { result?: { data?: EmRoeRow[] } };
    const rows = json?.result?.data ?? [];

    const bySym = new Map<string, Array<{ roe: number; date: string }>>();
    for (const r of rows) {
      const sym = String(r.SECURITY_CODE ?? "").trim();
      const roe = toNum(r.WEIGHTAVG_ROE);
      const date = String(r.REPORTDATE ?? "").slice(0, 10);
      if (!sym || roe === null || !/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
      const arr = bySym.get(sym) ?? [];
      arr.push({ roe, date });
      bySym.set(sym, arr);
    }

    for (const [sym, list] of bySym.entries()) {
      list.sort((a, b) => (a.date < b.date ? 1 : -1));
      // 优先取最近一期完整年报（-12-31），避免一季报/中报累计 ROE 偏低引起误判
      const latestAnnual = list.find((x) => x.date.endsWith("-12-31"));
      const chosen = latestAnnual ?? list[0];
      if (!chosen) continue;
      const meta = formatAnnualOrQuarterPeriod(chosen.date);
      const adjusted = Math.round(chosen.roe * meta.annualizeFactor * 10) / 10;
      if (Number.isFinite(adjusted) && adjusted >= -100 && adjusted <= 150) {
        out.set(sym, { roe: adjusted, period: meta.label });
      }
    }
  } catch {
    // 公开财报接口波动时静默降级，由 PB/PE 恒等式兜底
  }
  return out;
}

async function fetchEmDividendYearsBatch(
  symbols: string[],
  timeoutMs: number
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (symbols.length === 0) return out;

  const currentYear = Number(getBeijingClockParts().dateStr.slice(0, 4)) || 2026;
  const minYear = currentYear - 4; // 近 5 个日历年

  const filterList = symbols.map((s) => `"${s}"`).join(",");
  const qs = new URLSearchParams({
    reportName: "RPT_SHAREBONUS_DET",
    columns: "SECURITY_CODE,REPORT_DATE,PRETAX_BONUS_RMB",
    filter: `(SECURITY_CODE in (${filterList}))`,
    sortColumns: "REPORT_DATE",
    sortTypes: "-1",
    pageSize: String(Math.min(500, symbols.length * 10)),
  });

  try {
    const res = await fetch(
      `https://datacenter-web.eastmoney.com/api/data/v1/get?${qs.toString()}`,
      {
        headers: { "User-Agent": "Mozilla/5.0" },
        cache: "no-store",
        signal: AbortSignal.timeout(timeoutMs),
      }
    );
    if (!res.ok) return out;
    const json = (await res.json()) as { result?: { data?: EmDividendRow[] } };
    const rows = json?.result?.data ?? [];

    const yearsBySym = new Map<string, Set<number>>();
    for (const r of rows) {
      const sym = String(r.SECURITY_CODE ?? "").trim();
      const bonus = toNum(r.PRETAX_BONUS_RMB);
      const year = Number(String(r.REPORT_DATE ?? "").slice(0, 4));
      if (!sym || bonus === null || bonus <= 0) continue;
      if (!Number.isFinite(year) || year < minYear || year > currentYear) continue;
      const set = yearsBySym.get(sym) ?? new Set<number>();
      set.add(year);
      yearsBySym.set(sym, set);
    }

    for (const [sym, set] of yearsBySym.entries()) {
      out.set(sym, Math.min(5, set.size));
    }
  } catch {
    // 忽略分红历史接口波动
  }
  return out;
}

/**
 * 批量拉取并缓存公开 ROE 与近 5 年现金分红连续性（12 小时缓存）
 */
export async function fetchPublicRoeAndDividendBatch(
  codes: string[],
  options?: { timeoutMs?: number }
): Promise<Map<string, PublicFinancialSupplement>> {
  const timeoutMs = options?.timeoutMs ?? 3200;
  const nowMs = Date.now();
  const result = new Map<string, PublicFinancialSupplement>();
  const missingCodes: string[] = [];

  for (const raw of codes) {
    const code = raw.toUpperCase();
    const cached = publicFinancialCache.get(code);
    if (cached && cached.expiresAtMs > nowMs) {
      result.set(code, cached);
    } else {
      missingCodes.push(code);
    }
  }

  if (missingCodes.length === 0) return result;

  const codeBySymbol = new Map<string, string>();
  const uniqueSymbols: string[] = [];
  for (const code of missingCodes) {
    const sym = code.split(".")[0];
    if (!codeBySymbol.has(sym)) {
      codeBySymbol.set(sym, code);
      uniqueSymbols.push(sym);
    }
  }

  // 每批 40 只，并发上限 4 组，既快又不触发限流
  const batches = chunkArray(uniqueSymbols, 40);
  for (const group of chunkArray(batches, 4)) {
    await Promise.all(
      group.map(async (batch) => {
        const [roeMap, divYearsMap] = await Promise.all([
          fetchEmRoeBatch(batch, timeoutMs),
          fetchEmDividendYearsBatch(batch, timeoutMs),
        ]);
        const expiresAtMs = Date.now() + FINANCIAL_CACHE_TTL_MS;
        for (const sym of batch) {
          const code = codeBySymbol.get(sym);
          if (!code) continue;
          const roeInfo = roeMap.get(sym);
          const divYears = divYearsMap.has(sym) ? divYearsMap.get(sym)! : null;
          if (!roeInfo && divYears === null) continue;
          const entry: PublicFinancialSupplement = {
            roe: roeInfo?.roe ?? null,
            roeSource: roeInfo ? "eastmoney" : null,
            roeReportPeriod: roeInfo?.period ?? null,
            consecutiveDividendYears: divYears,
            expiresAtMs,
          };
          publicFinancialCache.set(code, entry);
          result.set(code, entry);
        }
      })
    );
  }

  return result;
}

/**
 * 为一组 StockItem 统一补齐公开财报 ROE（或 PB/PE 兜底）与红利质量标签
 */
export async function enrichStocksWithPublicFinancials(
  items: StockItem[],
  options?: { timeoutMs?: number }
): Promise<StockItem[]> {
  if (items.length === 0) return items;
  const codes = items.map((s) => s.code);
  const suppMap = await fetchPublicRoeAndDividendBatch(codes, {
    timeoutMs: options?.timeoutMs ?? 2800,
  });

  return items.map((item) => {
    const supp = suppMap.get(item.code.toUpperCase());
    return enrichStockDividendQuality(item, {
      roe: item.roe ?? supp?.roe ?? null,
      roeSource: item.roe !== null ? item.roeSource ?? "ths" : supp?.roeSource ?? null,
      roeReportPeriod: item.roeReportPeriod ?? supp?.roeReportPeriod ?? null,
      consecutiveDividendYears: supp?.consecutiveDividendYears ?? null,
    });
  });
}
