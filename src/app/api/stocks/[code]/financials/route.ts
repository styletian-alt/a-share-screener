import { NextResponse } from "next/server";
import {
  FUYAO_DEFAULT_BASE_URL,
  FUYAO_FINANCIAL_INDICATORS_PATH,
  readThsServerConfig,
  validateSafeExternalUrl,
} from "@/lib/data/ths-config";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

interface FinancialIndicatorsCacheEntry {
  payload: FinancialIndicatorsResponse;
  expiresAtMs: number;
}

export interface FinancialIndicatorsResponse {
  ok: boolean;
  code: string;
  source: "ths" | "unavailable";
  reportPeriod: string | null;
  weightedAvgRoe: number | null;
  deductWeightedAvgRoe: number | null;
  grossMargin: number | null;
  netMargin: number | null;
  debtToAssetRatio: number | null;
  notice: string;
  requestId?: string | null;
}

const CACHE_TTL_MS = 12 * 60 * 60 * 1000;
const financialCache = new Map<string, FinancialIndicatorsCacheEntry>();

function toNum(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string") {
    const cleaned = v.replace(/[%,]/g, "").trim();
    if (!cleaned || cleaned === "--") return null;
    const n = Number(cleaned);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/**
 * 同花顺 /api/a-share/financials/indicators 要求的 report 格式为 {yyyy}-{1|2|3|4}
 * 1=一季报，2=中报，3=三季报，4=年报
 */
function getRecentReportKeys(now = new Date()): string[] {
  const year = now.getFullYear();
  const month = now.getMonth() + 1;
  // 按 A 股财报披露节奏倒序生成最近 5 个报告期
  const latestQuarterThisYear = month >= 10 ? 3 : month >= 8 ? 2 : month >= 4 ? 1 : 0;
  const keys: string[] = [];
  for (let q = latestQuarterThisYear; q >= 1; q--) {
    keys.push(`${year}-${q}`);
  }
  for (let y = year - 1; y >= year - 2 && keys.length < 5; y--) {
    for (let q = 4; q >= 1 && keys.length < 5; q--) {
      keys.push(`${y}-${q}`);
    }
  }
  return keys;
}

function formatReportLabel(reportKey: string): string {
  const [y, q] = reportKey.split("-");
  const map: Record<string, string> = {
    "1": "一季报",
    "2": "中报",
    "3": "三季报",
    "4": "年报",
  };
  return y && q && map[q] ? `${y}${map[q]}` : reportKey;
}

function flattenAbilitiesIndicators(data: unknown): Record<string, number | null> {
  const out: Record<string, number | null> = {};
  if (!data || typeof data !== "object") return out;
  const obj = data as Record<string, unknown>;

  if (Array.isArray(obj.abilities)) {
    for (const group of obj.abilities) {
      if (!group || typeof group !== "object") continue;
      const inds = (group as Record<string, unknown>).indicators;
      if (!Array.isArray(inds)) continue;
      for (const item of inds) {
        if (!item || typeof item !== "object") continue;
        const rec = item as Record<string, unknown>;
        const id = typeof rec.index_id === "string" ? rec.index_id.trim() : "";
        if (id) {
          out[id] = toNum(rec.value);
        }
      }
    }
  }
  return out;
}

/**
 * GET /api/stocks/[code]/financials
 * 按需懒加载单股核心盈利能力指标（ROE、扣非 ROE、销售毛利率、销售净利率、资产负债率），
 * 调用同花顺官方 GET /api/a-share/financials/indicators?thscode=...&report={yyyy}-{1|2|3|4}，
 * 带 12 小时进程内缓存，缺失字段严格保持 null 绝不虚构补零。
 */
export async function GET(
  _request: Request,
  context: { params: Promise<{ code: string }> }
) {
  const { code: rawCode } = await context.params;
  const code = decodeURIComponent(rawCode).trim().toUpperCase();

  if (!/^\d{6}\.(SH|SZ|BJ)$/.test(code)) {
    return NextResponse.json(
      { ok: false, error: "股票代码格式无效，需为如 600519.SH" },
      { status: 400 }
    );
  }

  const cached = financialCache.get(code);
  if (cached && cached.expiresAtMs > Date.now()) {
    return NextResponse.json(cached.payload, {
      headers: { "Cache-Control": "public, s-maxage=3600, stale-while-revalidate=7200" },
    });
  }

  const cfg = readThsServerConfig();
  if (!cfg.apiToken || cfg.authMode !== "fuyao") {
    const unavailable: FinancialIndicatorsResponse = {
      ok: false,
      code,
      source: "unavailable",
      reportPeriod: null,
      weightedAvgRoe: null,
      deductWeightedAvgRoe: null,
      grossMargin: null,
      netMargin: null,
      debtToAssetRatio: null,
      notice: "未配置同花顺 fuyao API Key，暂无法按需拉取单股官方财务指标。",
    };
    return NextResponse.json(unavailable, { headers: { "Cache-Control": "no-store" } });
  }

  const baseUrl = cfg.baseUrl || FUYAO_DEFAULT_BASE_URL;
  const check = validateSafeExternalUrl(`${baseUrl}${FUYAO_FINANCIAL_INDICATORS_PATH}`, {
    allowedPatterns: cfg.allowedHostPatterns,
    enforceAllowlist: false,
  });

  if (!check.ok) {
    return NextResponse.json(
      {
        ok: false,
        code,
        source: "unavailable",
        reportPeriod: null,
        weightedAvgRoe: null,
        deductWeightedAvgRoe: null,
        grossMargin: null,
        netMargin: null,
        debtToAssetRatio: null,
        notice: check.reason,
      } satisfies FinancialIndicatorsResponse,
      { status: 200, headers: { "Cache-Control": "no-store" } }
    );
  }

  const reportCandidates = getRecentReportKeys();
  let lastError = "未查到最新财报期数据";

  for (const reportKey of reportCandidates) {
    try {
      const url = new URL(check.url.toString());
      url.searchParams.set("thscode", code);
      url.searchParams.set("report", reportKey);

      const res = await fetch(url.toString(), {
        method: "GET",
        headers: {
          Accept: "application/json",
          "X-api-key": cfg.apiToken,
        },
        redirect: "error",
        cache: "no-store",
        signal: AbortSignal.timeout(cfg.timeoutMs),
      });

      const envelope = (await res.json()) as {
        code?: number;
        message?: string;
        request_id?: string | null;
        data?: { report?: string } & Record<string, unknown>;
      };

      if (!res.ok || envelope.code !== 0 || !envelope.data) {
        lastError = envelope.message || `HTTP ${res.status}`;
        continue;
      }

      const flat = flattenAbilitiesIndicators(envelope.data);
      const weightedAvgRoe = flat.index_weighted_avg_roe ?? null;
      const deductWeightedAvgRoe = flat.index_deduct_weighted_avg_roe ?? null;
      const grossMargin = flat.sale_gross_margin ?? null;
      const netMargin = flat.sale_net_interest_ratio ?? flat.sale_net_margin ?? null;
      const debtToAssetRatio = flat.assets_debt_ratio ?? flat.asset_liability_ratio ?? null;

      if (
        weightedAvgRoe === null &&
        deductWeightedAvgRoe === null &&
        grossMargin === null &&
        netMargin === null
      ) {
        continue;
      }

      const actualReport =
        typeof envelope.data.report === "string" ? envelope.data.report : reportKey;
      const label = formatReportLabel(actualReport);

      const payload: FinancialIndicatorsResponse = {
        ok: true,
        code,
        source: "ths",
        reportPeriod: label,
        weightedAvgRoe,
        deductWeightedAvgRoe,
        grossMargin,
        netMargin,
        debtToAssetRatio,
        notice: `已加载同花顺官方财务指标（${label}，12小时缓存）。`,
        requestId: envelope.request_id ?? null,
      };

      financialCache.set(code, { payload, expiresAtMs: Date.now() + CACHE_TTL_MS });
      return NextResponse.json(payload, {
        headers: { "Cache-Control": "public, s-maxage=3600, stale-while-revalidate=7200" },
      });
    } catch (err) {
      lastError = err instanceof Error ? err.message : "上游请求失败";
    }
  }

  const fallback: FinancialIndicatorsResponse = {
    ok: false,
    code,
    source: "unavailable",
    reportPeriod: null,
    weightedAvgRoe: null,
    deductWeightedAvgRoe: null,
    grossMargin: null,
    netMargin: null,
    debtToAssetRatio: null,
    notice: `单股官方财务指标暂不可用（${lastError}），缺失字段保留 --。`,
  };
  return NextResponse.json(fallback, { headers: { "Cache-Control": "no-store" } });
}
