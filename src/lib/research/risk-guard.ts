import {
  FUYAO_DEFAULT_BASE_URL,
  FUYAO_FINANCIAL_INDICATORS_PATH,
  readThsServerConfig,
  validateSafeExternalUrl,
} from "@/lib/data/ths-config";
import { getBeijingClockParts } from "@/lib/time/beijing";
import type {
  LiveRecommendationItem,
  MultiSystemRecommendationsResponse,
} from "./recommendation-engine";
import type { SystemId } from "./types";

/**
 * P0-1 / P0-2 核心风控守卫模块（全链路 Fail-Closed + 巨潮定向 30 日公告核验 + 同花顺官方财报底线）
 * 严格约束：
 * 1. 全量致命风险关键词覆盖：立案调查/立案告知书/退市风险警示/*ST/停牌核查/留置/资金占用/财务造假/
 *    行政监管措施/警示函/监管函/问询函/关注函/责令改正/通报批评/公开谴责/行政处罚/资产减值/存货跌价/存货减值/商誉减值/业绩预亏/违规担保/减持计划；
 * 2. 利好豁免白名单：命中「不减持/承诺不减持/终止减持/取消减持/减持计划届满且未减持」绝不误杀；
 * 3. 并发控制（每批 6 并发，5–8 区间）、单请求超时与 1 次重试、按 股票+日期+风控时段 服务端缓存；
 * 4. 严格 Fail-Closed：单股或全局公告源最终拉取失败/超时 -> status="source_unavailable"，禁止进入 formal 正式池，
 *    严禁输出“通过全部 6 项一票否决门”。
 */

export type RiskAnnouncementCategory =
  | "regulatory_enforcement"
  | "financial_impairment_mine"
  | "shareholder_reduction";

export type RiskAuditStatus = "verified_clean" | "risk_vetoed" | "source_unavailable";

export interface RiskAnnouncementHit {
  title: string;
  category: RiskAnnouncementCategory;
  categoryLabel: string;
  matchedKeyword: string;
  announcementDate: string;
  pdfUrl: string;
}

export interface StockRiskAuditResult {
  code: string;
  status: RiskAuditStatus;
  riskCheckedAt: string;
  riskEvents: RiskAnnouncementHit[];
  failClosedReason?: string;
}

export interface AnnouncementRiskClassification {
  isRisk: boolean;
  category: RiskAnnouncementCategory | null;
  categoryLabel: string | null;
  matchedKeyword: string | null;
  exemptedBy?: string;
}

export interface FinancialIndicatorsSnapshot {
  code: string;
  ok: boolean;
  reportPeriod: string | null;
  weightedAvgRoe: number | null;
  deductWeightedAvgRoe: number | null;
  grossMargin: number | null;
  netMargin: number | null;
  debtToAssetRatio: number | null;
}

export interface FinancialHealthGuardResult {
  isDeepLoss: boolean;
  isPcfNegative: boolean;
  /** 深度亏损叠加经营现金流为负时升级为强约束 */
  upgradedStrongConstraint: boolean;
  /** 是否禁止进入体系一正式研究池（PE<0 或 扣非ROE<0且净利率<0） */
  forbidSystem1Formal: boolean;
  /** 仅当净利亏损与现金流为负叠加时升级强否决，绝不因单纯季节性 pcfTtm<0 误杀盈利成长股 */
  hardVetoValue: boolean;
  scorePenalty: number;
  maxPositionRiskFactor: number;
  riskNotes: string[];
}

export type FetchLike = (
  input: string | URL | Request,
  init?: RequestInit
) => Promise<Response>;

// ============================================================================
// 1. 法定公告致命关键词词典 + 利好豁免白名单（纯函数，可直接自动化回归测试）
// ============================================================================

const REDUCTION_POSITIVE_EXEMPT_RE =
  /(?:自愿)?承诺.{0,12}不减持(?:公司)?(?:股份)?|(?:提前)?终止.{0,4}减持(?:股份)?(?:计划)?|取消.{0,4}减持(?:股份)?(?:计划)?|放弃.{0,4}减持(?:股份)?(?:计划)?|减持(?:股份)?计划(?:期限)?届满(?:且|暨)?未(?:实施)?减持(?!完毕|完成|完)|未实施减持|未减持(?!完毕|完成|完)|不减持/g;

const REGULATORY_EXEMPT_RE =
  /不予立案|撤回立案|撤销.{0,6}风险警示|解除留置|恢复上市|恢复交易|不予行政处罚|(?:不存在|无)(?:非经营性)?资金占用|不涉及财务造假/g;

const IMPAIRMENT_EXEMPT_RE =
  /(?:不存在|无)(?:非经营性)?(?:资金占用|违规担保)(?:[及、和与](?:非经营性)?(?:资金占用|违规担保))*|未发生.{0,6}减值|不涉及财务造假/g;

const REGULATORY_RISK_RE =
  /(立案调查|立案告知书|收到.{0,6}立案|被证监会立案|退市风险警示|其他风险警示|实施ST|\*ST|实施.{0,6}风险警示|终止上市|退市整理|停牌核查|留置|刑事强制措施|涉嫌违法违规|破产重整|预重整|债券违约|银行账户被冻结|资金占用|财务造假|会计差错更正|行政监管措施|警示函|监管函|问询函|关注函|责令改正|通报批评|公开谴责|行政处罚|市场禁入)/i;

const IMPAIRMENT_RISK_RE =
  /(存货减值|存货跌价|资产减值|商誉减值|大额计提|计提.{0,10}减值|业绩预告修正.{0,8}(?:亏|降|减)|业绩预亏|业绩预减|业绩首亏|业绩续亏|由盈转亏|违规担保|非标审计|无法表示意见|保留意见|否定意见|持续经营能力存在重大不确定性)/;

const REDUCTION_RISK_RE =
  /(减持.{0,6}计划|减持股份.{0,4}预披露|拟减持|集中竞价减持|大宗交易减持|大额减持|清仓式减持|减持.{0,6}(?:超过|达到|比例|进展|结果|过半)|询价转让|协议转让.{0,6}减持)/;

export function classifyAnnouncementRisk(rawTitle: string): AnnouncementRiskClassification {
  const title = rawTitle.replace(/<[^>]+>/g, "").trim();
  if (!title) {
    return { isRisk: false, category: null, categoryLabel: null, matchedKeyword: null };
  }

  // ① 监管立案 / 行政监管措施 / 警示函 / 留置 / 资金占用 / 财务造假 / 停牌核查 / ST / *ST / 退市
  // 剔除明确豁免片段后再检测剩余文本，彻底杜绝混合公告（如“行政处罚决定书及不予行政处罚决定书”）被误豁免
  const regSanitized = title.replace(REGULATORY_EXEMPT_RE, "");
  const regMatch = regSanitized.match(REGULATORY_RISK_RE);
  if (regMatch) {
    return {
      isRisk: true,
      category: "regulatory_enforcement",
      categoryLabel: "监管警示/立案/造假/风险警示",
      matchedKeyword: regMatch[1] ?? regMatch[0],
    };
  }

  // ② 重大存货/资产/商誉减值 / 业绩预亏修正 / 违规担保 / 否定意见
  // 同样采用剥离豁免短语后再判，防止“计提存货减值暨不存在违规担保”因后半句被误豁免
  const impSanitized = title.replace(IMPAIRMENT_EXEMPT_RE, "");
  const impMatch = impSanitized.match(IMPAIRMENT_RISK_RE);
  if (impMatch) {
    return {
      isRisk: true,
      category: "financial_impairment_mine",
      categoryLabel: "重大减值/业绩雷/违规担保",
      matchedKeyword: impMatch[1] ?? impMatch[0],
    };
  }

  // ③ 重要股东减持：剥离完整豁免短语后再复检剩余文本，既绝不误杀“承诺不减持/提前终止减持计划/届满未实施减持”，
  // 又杜绝混合公告（如“部分股东承诺不减持及部分股东拟减持”“未减持完毕”）绕过拦截
  const redExemptMatches = title.match(REDUCTION_POSITIVE_EXEMPT_RE);
  const redSanitized = title.replace(REDUCTION_POSITIVE_EXEMPT_RE, "");
  const redMatch = redSanitized.match(REDUCTION_RISK_RE);
  if (redMatch) {
    return {
      isRisk: true,
      category: "shareholder_reduction",
      categoryLabel: "重要股东大额减持",
      matchedKeyword: redMatch[1] ?? redMatch[0],
    };
  }

  if (redExemptMatches && redExemptMatches.length > 0) {
    return {
      isRisk: false,
      category: null,
      categoryLabel: null,
      matchedKeyword: null,
      exemptedBy: redExemptMatches[0],
    };
  }

  return { isRisk: false, category: null, categoryLabel: null, matchedKeyword: null };
}

// ============================================================================
// 2. 北京时间风控窗口与时效判定（08:45 盘前 / 18:00 盘后 / 21:30 晚间复检）
// ============================================================================

export function getBeijingTimeParts(now = new Date()) {
  const { dateStr, hour, minute, minutesOfDay, isWeekday } = getBeijingClockParts(now);

  let riskBucket = "pre_0845";
  if (minutesOfDay >= 21 * 60 + 30) riskBucket = "post_2130";
  else if (minutesOfDay >= 18 * 60) riskBucket = "post_1800";
  else if (minutesOfDay >= 8 * 60 + 45) riskBucket = "post_0845";

  return { dateStr, hour, minute, minutesOfDay, isWeekday, riskBucket };
}

/**
 * 构建指定北京时间 HH:MM 对应的 UTC 毫秒时间戳（Asia/Shanghai 固定 UTC+8，无夏令时）
 */
function beijingDateTimeToUtcMs(dateStr: string, hour: number, minute: number): number {
  const hh = String(hour).padStart(2, "0");
  const mm = String(minute).padStart(2, "0");
  return new Date(`${dateStr}T${hh}:${mm}:00+08:00`).getTime();
}

/**
 * 判断某份归档快照的 `riskCheckedAt` 是否已过风控时效，需要立即执行增量公告黑名单复检：
 * - 无 `riskCheckedAt`（历史旧版快照）-> 立即复检；
 * - 已过当日 18:00 且上次风控校验早于当日 18:00 -> 立即复检；
 * - 已过当日 21:30 且上次风控校验早于当日 21:30 -> 立即复检；
 * - 交易日盘前 >= 08:45 且上次风控校验早于当日 08:45 -> 立即复检。
 */
export function isRiskCheckStale(
  riskCheckedAt: string | null | undefined,
  now = new Date()
): { stale: boolean; reason: string } {
  if (!riskCheckedAt) {
    return { stale: true, reason: "归档快照缺少 riskCheckedAt 核验时间戳，须立即增量排雷" };
  }
  const checkedMs = Date.parse(riskCheckedAt);
  if (!Number.isFinite(checkedMs)) {
    return { stale: true, reason: "riskCheckedAt 时间格式无效，须立即增量排雷" };
  }

  const bj = getBeijingTimeParts(now);
  const cutoff2130 = beijingDateTimeToUtcMs(bj.dateStr, 21, 30);
  const cutoff1800 = beijingDateTimeToUtcMs(bj.dateStr, 18, 0);
  const cutoff0845 = beijingDateTimeToUtcMs(bj.dateStr, 8, 45);

  if (bj.minutesOfDay >= 21 * 60 + 30 && checkedMs < cutoff2130) {
    return { stale: true, reason: "当前已过 21:30 晚间公告高峰且上次核验早于 21:30，触发增量复检" };
  }
  if (bj.minutesOfDay >= 18 * 60 && checkedMs < cutoff1800) {
    return { stale: true, reason: "当前已过 18:00 盘后公告披露期且上次核验早于 18:00，触发增量复检" };
  }
  if (bj.isWeekday && bj.minutesOfDay >= 8 * 60 + 45 && checkedMs < cutoff0845) {
    return { stale: true, reason: "当前已进入交易日 08:45 盘前复检窗口且上次核验早于 08:45，触发增量复检" };
  }
  return { stale: false, reason: "风控核验处于当前有效窗口内" };
}

// ============================================================================
// 3. 巨潮官方 orgId 映射 + 定向逐股 30 日公告拉取（并发限流 + 超时 + 重试 + 缓存 + Fail-Closed）
// ============================================================================

interface OrgIdCatalogCache {
  byCode6: Map<string, string>;
  expiresAtMs: number;
}

interface StockRiskCacheEntry {
  result: StockRiskAuditResult;
  expiresAtMs: number;
}

let orgIdCatalogCache: OrgIdCatalogCache | null = null;
const stockRiskCache = new Map<string, StockRiskCacheEntry>();
const ORG_CATALOG_TTL_MS = 24 * 60 * 60 * 1000;
const STOCK_RISK_CACHE_TTL_MS = 2 * 60 * 60 * 1000;

export function clearRiskGuardCachesForTest(): void {
  orgIdCatalogCache = null;
  stockRiskCache.clear();
}

async function fetchWithRetry(
  url: string,
  init: RequestInit,
  options: { timeoutMs: number; retries: number; fetchImpl: FetchLike }
): Promise<Response> {
  let lastErr: unknown = null;
  for (let attempt = 0; attempt <= options.retries; attempt++) {
    try {
      const res = await options.fetchImpl(url, {
        ...init,
        cache: "no-store",
        signal: AbortSignal.timeout(options.timeoutMs),
      });
      if (res.ok) return res;
      lastErr = new Error(`HTTP ${res.status}`);
      if (res.status < 500 && res.status !== 429) {
        throw lastErr;
      }
    } catch (err) {
      lastErr = err;
    }
    if (attempt < options.retries) {
      await new Promise((r) => setTimeout(r, 220));
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr ?? "fetch failed"));
}

async function loadCninfoOrgIdMap(options: {
  timeoutMs: number;
  retries: number;
  fetchImpl: FetchLike;
  bypassCache?: boolean;
}): Promise<Map<string, string>> {
  const nowMs = Date.now();
  if (!options.bypassCache && orgIdCatalogCache && orgIdCatalogCache.expiresAtMs > nowMs) {
    return orgIdCatalogCache.byCode6;
  }

  const res = await fetchWithRetry(
    "http://www.cninfo.com.cn/new/data/szse_stock.json",
    {
      method: "GET",
      headers: { "User-Agent": "Mozilla/5.0", Accept: "application/json" },
    },
    options
  );
  const json = (await res.json()) as {
    stockList?: Array<{ code?: string; orgId?: string }>;
  };
  if (!Array.isArray(json.stockList) || json.stockList.length === 0) {
    throw new Error("CNINFO szse_stock.json returned empty stockList");
  }

  const map = new Map<string, string>();
  for (const row of json.stockList) {
    const code6 = String(row.code ?? "").trim();
    const orgId = String(row.orgId ?? "").trim();
    if (/^\d{6}$/.test(code6) && orgId) {
      map.set(code6, orgId);
    }
  }
  if (!options.bypassCache) {
    orgIdCatalogCache = { byCode6: map, expiresAtMs: nowMs + ORG_CATALOG_TTL_MS };
  }
  return map;
}

interface CninfoAnnouncementRaw {
  secCode?: string;
  announcementTitle?: string;
  announcementTime?: number;
  adjunctUrl?: string;
}

interface EastMoneyNoticeRaw {
  art_code?: string;
  title?: string;
  notice_date?: string;
  codes?: Array<{ stock_code?: string }>;
}

/**
 * 东方财富官方 A 股法定公告镜像（支持 `stock_list` 多股批量查询，6 股/批 × 6 并发，96 股仅需 16 次 GET / <500ms，
 * 彻底消除单 IP 并发 96 次 POST 触发巨潮 403 WAF 限流的问题；自动补拉第 2 页防 100 条截断）。
 */
async function auditBatchViaEastMoney(
  batchCodes: string[],
  seStart: string,
  seEnd: string,
  riskCheckedAt: string,
  options: { timeoutMs: number; retries: number; fetchImpl: FetchLike }
): Promise<Map<string, StockRiskAuditResult> | null> {
  const code6ToFull = new Map<string, string>();
  for (const full of batchCodes) {
    code6ToFull.set(full.split(".")[0], full);
  }
  const stockListParam = Array.from(code6ToFull.keys()).join(",");

  try {
    const fetchPage = async (pageIndex: number) => {
      const qs = new URLSearchParams({
        sr: "-1",
        page_size: "100",
        page_index: String(pageIndex),
        ann_type: "A",
        client_source: "web",
        stock_list: stockListParam,
        begin_time: seStart,
        end_time: seEnd,
        f_node: "0",
        s_node: "0",
      });
      const res = await fetchWithRetry(
        `https://np-anotice-stock.eastmoney.com/api/security/ann?${qs.toString()}`,
        {
          method: "GET",
          headers: {
            "User-Agent": "Mozilla/5.0",
            Referer: "https://data.eastmoney.com/",
            Accept: "application/json",
          },
        },
        options
      );
      return (await res.json()) as {
        success?: number;
        data?: { total_hits?: number; list?: EastMoneyNoticeRaw[] };
      };
    };

    const p1 = await fetchPage(1);
    // 严格校验 success === 1 与 list 数组：防止东财限流返回 { success: 0, data: { list: [] } } 被误判 verified_clean
    if (
      !p1 ||
      typeof p1 !== "object" ||
      p1.success !== 1 ||
      !p1.data ||
      !Array.isArray(p1.data.list)
    ) {
      return null;
    }
    const allItems: EastMoneyNoticeRaw[] = [...p1.data.list];
    const totalHits = Number(p1.data.total_hits ?? allItems.length);
    const totalPages = Math.ceil(totalHits / 100);
    // 若单批 6 股总公告超 1000 条（超 10 页），直接回退逐股查询防止静默截断
    if (totalPages > 10) {
      return null;
    }
    // 严格完整翻页：任意一页失败或 success !== 1 即整体返回 null，触发切源或 Fail-Closed，绝不吞错放行！
    for (let page = 2; page <= totalPages; page++) {
      const px = await fetchPage(page);
      if (
        !px ||
        typeof px !== "object" ||
        px.success !== 1 ||
        !px.data ||
        !Array.isArray(px.data.list)
      ) {
        return null;
      }
      allItems.push(...px.data.list);
    }

    const hitsByFullCode = new Map<string, RiskAnnouncementHit[]>();
    const seenByCode = new Map<string, Set<string>>();
    for (const full of batchCodes) {
      hitsByFullCode.set(full, []);
      seenByCode.set(full, new Set());
    }

    for (const raw of allItems) {
      const title = String(raw.title ?? "").replace(/<[^>]+>/g, "").trim();
      if (!title) continue;
      const cls = classifyAnnouncementRisk(title);
      if (!cls.isRisk || !cls.category || !cls.categoryLabel || !cls.matchedKeyword) {
        continue;
      }
      const annDate = String(raw.notice_date ?? seEnd).slice(0, 10);
      const artCode = String(raw.art_code ?? "").trim();

      for (const cObj of raw.codes ?? []) {
        const c6 = String(cObj.stock_code ?? "").trim();
        const full = code6ToFull.get(c6);
        if (!full) continue;
        const seen = seenByCode.get(full)!;
        if (seen.has(title)) continue;
        seen.add(title);
        const pdfUrl = artCode
          ? `https://data.eastmoney.com/notices/detail/${c6}/${artCode}.html`
          : `http://www.cninfo.com.cn/new/disclosure/stock?stockCode=${c6}`;
        hitsByFullCode.get(full)!.push({
          title,
          category: cls.category,
          categoryLabel: cls.categoryLabel,
          matchedKeyword: cls.matchedKeyword,
          announcementDate: annDate,
          pdfUrl,
        });
      }
    }

    const out = new Map<string, StockRiskAuditResult>();
    for (const full of batchCodes) {
      const evs = hitsByFullCode.get(full) ?? [];
      out.set(full, {
        code: full,
        status: evs.length > 0 ? "risk_vetoed" : "verified_clean",
        riskCheckedAt,
        riskEvents: evs,
      });
    }
    return out;
  } catch {
    return null;
  }
}

/**
 * 对给定股票列表执行近 lookbackDays（默认 30 日）法定公告双源定向排雷：
 * - 策略：小批量（≤12只，如单股/增量复检/单元测试）优先巨潮逐股定向 + 失败自动切东方财富官方公告镜像；
 *   大批量（>12只，如 96 股全池扫描）优先东方财富 6 股/批 官方镜像（16 次 GET 防巨潮 403 WAF 限流）+ 失败单批回退巨潮；
 * - 并发限制 concurrency=6（5–8 区间）、单请求超时 5500ms + 1 次重试、按 股票+日期+风控时段 服务端缓存；
 * - 严格 Fail-Closed：双源均不可用时 -> status = "source_unavailable"，绝不静默放行！
 */
export async function auditStocksCninfoRisk(
  codes: string[],
  options?: {
    lookbackDays?: number;
    concurrency?: number;
    timeoutMs?: number;
    retries?: number;
    bypassCache?: boolean;
    fetchImpl?: FetchLike;
    now?: Date;
  }
): Promise<{
  results: Map<string, StockRiskAuditResult>;
  riskCheckedAt: string;
  verifiedCount: number;
  vetoedCount: number;
  unavailableCount: number;
}> {
  const now = options?.now ?? new Date();
  const riskCheckedAt = now.toISOString();
  const lookbackDays = options?.lookbackDays ?? 30;
  const concurrency = Math.max(1, Math.min(8, options?.concurrency ?? 6));
  const timeoutMs = options?.timeoutMs ?? 5500;
  const retries = options?.retries ?? 1;
  const fetchImpl: FetchLike = options?.fetchImpl ?? fetch;
  const bypassCache = Boolean(options?.bypassCache);

  const uniqueCodes = Array.from(
    new Set(codes.map((c) => c.trim().toUpperCase()).filter((c) => /^\d{6}\.(SH|SZ|BJ)$/.test(c)))
  );
  const results = new Map<string, StockRiskAuditResult>();
  const bj = getBeijingTimeParts(now);

  // 先命中服务端缓存（股票 + 北京日期 + 风控窗口桶）
  const toQuery: string[] = [];
  for (const code of uniqueCodes) {
    const cacheKey = `${code}::${bj.dateStr}::${bj.riskBucket}`;
    if (!bypassCache) {
      const hit = stockRiskCache.get(cacheKey);
      if (hit && hit.expiresAtMs > now.getTime()) {
        results.set(code, hit.result);
        continue;
      }
    }
    toQuery.push(code);
  }

  const saveResult = (res: StockRiskAuditResult) => {
    results.set(res.code, res);
    if (!bypassCache && res.status !== "source_unavailable") {
      const cacheKey = `${res.code}::${bj.dateStr}::${bj.riskBucket}`;
      stockRiskCache.set(cacheKey, {
        result: res,
        expiresAtMs: now.getTime() + STOCK_RISK_CACHE_TTL_MS,
      });
    }
  };

  if (toQuery.length > 0) {
    const startDt = new Date(now.getTime() - lookbackDays * 86400_000);
    const fmtDate = (d: Date) => getBeijingTimeParts(d).dateStr;
    const seStart = fmtDate(startDt);
    const seEnd = bj.dateStr;
    const seDate = `${seStart}~${seEnd}`;

    const runCninfoSingleList = async (targetList: string[]): Promise<string[]> => {
      if (targetList.length === 0) return [];
      let orgMap: Map<string, string> | null = null;
      let catalogErrMsg: string | null = null;
      try {
        orgMap = await loadCninfoOrgIdMap({ timeoutMs, retries, fetchImpl, bypassCache });
      } catch (err) {
        catalogErrMsg = err instanceof Error ? err.message : "巨潮股票代码映射拉取失败";
      }
      if (!orgMap) {
        for (const code of targetList) {
          results.set(code, {
            code,
            status: "source_unavailable",
            riskCheckedAt,
            riskEvents: [],
            failClosedReason: `公告风控源不可用，未通过合规核验（巨潮目录异常: ${catalogErrMsg}）`,
          });
        }
        return targetList;
      }

      const failedCodes: string[] = [];
      let cursor = 0;
      const worker = async () => {
        while (cursor < targetList.length) {
          const code = targetList[cursor++];
          const [code6, market] = code.split(".");
          if (market === "BJ") {
            // 北交所不在 szse_stock.json 中，交由东财镜像处理或 Fail-Closed
            failedCodes.push(code);
            results.set(code, {
              code,
              status: "source_unavailable",
              riskCheckedAt,
              riskEvents: [],
              failClosedReason: `公告风控源不可用，未通过合规核验（北交所 ${code} 需由东财公告镜像核验）`,
            });
            continue;
          }
          const orgId = orgMap!.get(code6);
          if (!orgId) {
            failedCodes.push(code);
            results.set(code, {
              code,
              status: "source_unavailable",
              riskCheckedAt,
              riskEvents: [],
              failClosedReason: `公告风控源不可用，未通过合规核验（未查到 ${code} 官方 orgId）`,
            });
            continue;
          }

          try {
            const col = market === "SH" ? "sse" : "szse";
            const fetchCninfoPage = async (pageNum: number) => {
              const body = new URLSearchParams({
                pageNum: String(pageNum),
                pageSize: "30",
                column: col,
                tabName: "fulltext",
                plate: "",
                stock: `${code6},${orgId}`,
                searchkey: "",
                secid: "",
                category: "",
                trade: "",
                seDate,
                sortName: "",
                sortType: "",
                isHLtitle: "false",
              });

              const res = await fetchWithRetry(
                "http://www.cninfo.com.cn/new/hisAnnouncement/query",
                {
                  method: "POST",
                  headers: {
                    "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
                    "User-Agent": "Mozilla/5.0",
                    Referer:
                      "http://www.cninfo.com.cn/new/commonUrl/pageOfSearch?url=disclosure/list/search",
                  },
                  body: body.toString(),
                },
                { timeoutMs, retries, fetchImpl }
              );

              return (await res.json()) as {
                announcements?: CninfoAnnouncementRaw[] | null;
                totalAnnouncement?: number;
                hasMore?: boolean;
              };
            };

            const p1 = await fetchCninfoPage(1);
            if (!p1 || typeof p1 !== "object") {
              throw new Error("CNINFO response invalid JSON object");
            }
            let allAnnouncements: CninfoAnnouncementRaw[];
            if (Array.isArray(p1.announcements)) {
              allAnnouncements = [...p1.announcements];
            } else if (p1.announcements === null && p1.totalAnnouncement === 0) {
              // 巨潮 0 公告时合法返回 { announcements: null, totalAnnouncement: 0 }
              allAnnouncements = [];
            } else {
              throw new Error("CNINFO response missing announcements array");
            }

            const totalAnn =
              typeof p1.totalAnnouncement === "number" && Number.isFinite(p1.totalAnnouncement)
                ? p1.totalAnnouncement
                : allAnnouncements.length;
            const totalPages = Math.max(1, Math.ceil(totalAnn / 30));
            const maxCninfoPages = 5; // 最多 150 条单股 30 日公告；若仍超限则 Fail-Closed 切源
            if (totalPages > maxCninfoPages) {
              throw new Error(`CNINFO totalAnnouncement=${totalAnn} exceeds single-stock pagination cap`);
            }
            let needMore = totalPages > 1 || p1.hasMore === true;
            for (let page = 2; needMore && page <= Math.max(totalPages, maxCninfoPages); page++) {
              const px = await fetchCninfoPage(page);
              if (!px || typeof px !== "object" || !Array.isArray(px.announcements)) {
                throw new Error(`CNINFO page ${page} invalid announcements`);
              }
              allAnnouncements.push(...px.announcements);
              needMore = page < totalPages || (px.hasMore === true && px.announcements.length > 0);
            }

            const riskEvents: RiskAnnouncementHit[] = [];
            const seenTitles = new Set<string>();
            for (const raw of allAnnouncements) {
              const title = String(raw.announcementTitle ?? "").replace(/<[^>]+>/g, "").trim();
              if (!title || seenTitles.has(title)) continue;
              const cls = classifyAnnouncementRisk(title);
              if (!cls.isRisk || !cls.category || !cls.categoryLabel || !cls.matchedKeyword) {
                continue;
              }
              seenTitles.add(title);
              const annDate = raw.announcementTime
                ? fmtDate(new Date(raw.announcementTime))
                : bj.dateStr;
              const adjunct = String(raw.adjunctUrl ?? "").replace(/^\/+/, "");
              const pdfUrl = adjunct
                ? `https://static.cninfo.com.cn/${adjunct}`
                : `http://www.cninfo.com.cn/new/disclosure/stock?stockCode=${code6}`;

              riskEvents.push({
                title,
                category: cls.category,
                categoryLabel: cls.categoryLabel,
                matchedKeyword: cls.matchedKeyword,
                announcementDate: annDate,
                pdfUrl,
              });
            }

            saveResult({
              code,
              status: riskEvents.length > 0 ? "risk_vetoed" : "verified_clean",
              riskCheckedAt,
              riskEvents,
            });
          } catch (err) {
            failedCodes.push(code);
            const msg = err instanceof Error ? err.message : "请求异常";
            results.set(code, {
              code,
              status: "source_unavailable",
              riskCheckedAt,
              riskEvents: [],
              failClosedReason: `公告风控源不可用，未通过合规核验（${msg}）`,
            });
          }
        }
      };

      await Promise.all(
        Array.from({ length: Math.min(concurrency, targetList.length) }, () => worker())
      );
      return failedCodes;
    };

    const runEastMoneyBatched = async (targetList: string[]): Promise<string[]> => {
      if (targetList.length === 0) return [];
      const batches: string[][] = [];
      for (let i = 0; i < targetList.length; i += 6) {
        batches.push(targetList.slice(i, i + 6));
      }
      const failedCodes: string[] = [];
      let cursor = 0;
      const worker = async () => {
        while (cursor < batches.length) {
          const batch = batches[cursor++];
          const batchMap = await auditBatchViaEastMoney(batch, seStart, seEnd, riskCheckedAt, {
            timeoutMs,
            retries,
            fetchImpl,
          });
          if (!batchMap) {
            failedCodes.push(...batch);
            for (const c of batch) {
              results.set(c, {
                code: c,
                status: "source_unavailable",
                riskCheckedAt,
                riskEvents: [],
                failClosedReason: "公告风控源不可用，未通过合规核验（双源公告拉取失败）",
              });
            }
          } else {
            for (const r of batchMap.values()) saveResult(r);
          }
        }
      };
      await Promise.all(
        Array.from({ length: Math.min(concurrency, batches.length) }, () => worker())
      );
      return failedCodes;
    };

    if (toQuery.length <= 12) {
      // 小批量：优先巨潮逐股定向，失败自动切东方财富官方公告镜像；双源均败则严格 Fail-Closed
      const cninfoFailed = await runCninfoSingleList(toQuery);
      if (cninfoFailed.length > 0) {
        await runEastMoneyBatched(cninfoFailed);
      }
    } else {
      // 大批量（如 96 股扫描）：优先东方财富 6 股/批 官方镜像防巨潮 403 WAF，失败批次自动回退巨潮；双源均败则严格 Fail-Closed
      const emFailed = await runEastMoneyBatched(toQuery);
      if (emFailed.length > 0) {
        await runCninfoSingleList(emFailed);
      }
    }
  }

  let verifiedCount = 0;
  let vetoedCount = 0;
  let unavailableCount = 0;
  for (const r of results.values()) {
    if (r.status === "verified_clean") verifiedCount += 1;
    else if (r.status === "risk_vetoed") vetoedCount += 1;
    else unavailableCount += 1;
  }

  return { results, riskCheckedAt, verifiedCount, vetoedCount, unavailableCount };
}

// ============================================================================
// 4. 同花顺官方单股财报批量拉取（带 12h 缓存）+ 财务底线评估（防误杀季节性现金流为负成长股）
// ============================================================================

const batchFinCache = new Map<
  string,
  { data: FinancialIndicatorsSnapshot; expiresAtMs: number }
>();
const FIN_CACHE_TTL_MS = 12 * 60 * 60 * 1000;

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

function getRecentReportKeys(now = new Date()): string[] {
  const year = now.getFullYear();
  const month = now.getMonth() + 1;
  const latestQuarterThisYear = month >= 10 ? 3 : month >= 8 ? 2 : month >= 4 ? 1 : 0;
  const keys: string[] = [];
  for (let q = latestQuarterThisYear; q >= 1; q--) keys.push(`${year}-${q}`);
  for (let y = year - 1; y >= year - 2 && keys.length < 4; y--) {
    for (let q = 4; q >= 1 && keys.length < 4; q--) keys.push(`${y}-${q}`);
  }
  return keys;
}

function formatReportLabel(reportKey: string): string {
  const [y, q] = reportKey.split("-");
  const map: Record<string, string> = { "1": "一季报", "2": "中报", "3": "三季报", "4": "年报" };
  return y && q && map[q] ? `${y}${map[q]}` : reportKey;
}

function flattenAbilities(data: unknown): Record<string, number | null> {
  const out: Record<string, number | null> = {};
  if (!data || typeof data !== "object") return out;
  const abilities = (data as Record<string, unknown>).abilities;
  if (!Array.isArray(abilities)) return out;
  for (const grp of abilities) {
    if (!grp || typeof grp !== "object") continue;
    const inds = (grp as Record<string, unknown>).indicators;
    if (!Array.isArray(inds)) continue;
    for (const item of inds) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      const id = typeof rec.index_id === "string" ? rec.index_id.trim() : "";
      if (id) out[id] = toNum(rec.value);
    }
  }
  return out;
}

export async function fetchBatchFinancialIndicators(
  codes: string[],
  options?: { concurrency?: number; timeoutMs?: number }
): Promise<Map<string, FinancialIndicatorsSnapshot>> {
  const result = new Map<string, FinancialIndicatorsSnapshot>();
  const uniqueCodes = Array.from(
    new Set(codes.map((c) => c.trim().toUpperCase()).filter((c) => /^\d{6}\.(SH|SZ|BJ)$/.test(c)))
  );
  const nowMs = Date.now();
  const missing: string[] = [];

  for (const code of uniqueCodes) {
    const hit = batchFinCache.get(code);
    if (hit && hit.expiresAtMs > nowMs) {
      result.set(code, hit.data);
    } else {
      missing.push(code);
    }
  }

  if (missing.length === 0) return result;

  const cfg = readThsServerConfig();
  if (!cfg.apiToken || cfg.authMode !== "fuyao") {
    return result;
  }

  const baseUrl = cfg.baseUrl || FUYAO_DEFAULT_BASE_URL;
  const check = validateSafeExternalUrl(`${baseUrl}${FUYAO_FINANCIAL_INDICATORS_PATH}`, {
    allowedPatterns: cfg.allowedHostPatterns,
    enforceAllowlist: false,
  });
  if (!check.ok) return result;

  const reportCandidates = getRecentReportKeys();
  const concurrency = Math.max(1, Math.min(8, options?.concurrency ?? 6));
  const timeoutMs = options?.timeoutMs ?? 4500;
  let cursor = 0;

  const worker = async () => {
    while (cursor < missing.length) {
      const code = missing[cursor++];
      let found: FinancialIndicatorsSnapshot | null = null;
      for (const reportKey of reportCandidates) {
        try {
          const url = new URL(check.url.toString());
          url.searchParams.set("thscode", code);
          url.searchParams.set("report", reportKey);
          const res = await fetch(url.toString(), {
            method: "GET",
            headers: { Accept: "application/json", "X-api-key": cfg.apiToken },
            cache: "no-store",
            signal: AbortSignal.timeout(timeoutMs),
          });
          if (!res.ok) continue;
          const env = (await res.json()) as {
            code?: number;
            data?: { report?: string } & Record<string, unknown>;
          };
          if (env.code !== 0 || !env.data) continue;
          const flat = flattenAbilities(env.data);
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
            typeof env.data.report === "string" ? env.data.report : reportKey;
          found = {
            code,
            ok: true,
            reportPeriod: formatReportLabel(actualReport),
            weightedAvgRoe,
            deductWeightedAvgRoe,
            grossMargin,
            netMargin,
            debtToAssetRatio,
          };
          break;
        } catch {
          // 尝试更早一期财报
        }
      }
      if (found) {
        batchFinCache.set(code, { data: found, expiresAtMs: Date.now() + FIN_CACHE_TTL_MS });
        result.set(code, found);
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(concurrency, missing.length) }, () => worker()));
  return result;
}

/**
 * 财务底线纯函数（严格落实补充约束二.2）：
 * 1. `peTtm < 0` 或 (`deductWeightedAvgRoe < 0 && netMargin < 0`) 触发深度亏损硬规则：
 *    - 禁止进入体系一 formal 池；
 *    - 其他短线/情绪模块即使放行也必须扣减核心分并强制封顶 `positionRiskFactor <= 0.5`。
 * 2. `pcfTtm < 0` 绝不单独触发一票否决（防误杀季节性回款科技成长股），仅记录财务提示与轻度扣分；
 *    仅当 `pcfTtm < 0` 与净利润亏损叠加时升级为强约束（`maxPositionRiskFactor <= 0.25` + 体系二强否决）。
 */
export function evaluateFinancialHealthGuard(input: {
  peTtm: number | null;
  pcfTtm: number | null;
  weightedAvgRoe?: number | null;
  deductWeightedAvgRoe?: number | null;
  netMargin?: number | null;
  reportPeriod?: string | null;
}): FinancialHealthGuardResult {
  const peNegative = input.peTtm !== null && input.peTtm < 0;
  const deductRoeNeg =
    input.deductWeightedAvgRoe !== null &&
    input.deductWeightedAvgRoe !== undefined &&
    input.deductWeightedAvgRoe < 0;
  const netMarginNeg =
    input.netMargin !== null && input.netMargin !== undefined && input.netMargin < 0;

  const isDeepLoss = peNegative || (deductRoeNeg && netMarginNeg);
  const isPcfNegative = input.pcfTtm !== null && input.pcfTtm < 0;
  const upgradedStrongConstraint = isDeepLoss && isPcfNegative;

  const riskNotes: string[] = [];
  let scorePenalty = 0;
  let maxPositionRiskFactor = 1.0;

  const periodTag = input.reportPeriod ? `(${input.reportPeriod})` : "";

  if (upgradedStrongConstraint) {
    scorePenalty = 18;
    maxPositionRiskFactor = 0.25;
    riskNotes.push(
      `【财务强约束】净利润深度亏损${periodTag}叠加经营现金流为负（PE=${input.peTtm?.toFixed(1) ?? "--"}，PCF=${input.pcfTtm?.toFixed(1) ?? "--"}，扣非ROE=${input.deductWeightedAvgRoe?.toFixed(1) ?? "--"}%，净利率=${input.netMargin?.toFixed(1) ?? "--"}%），禁止入正式池且仓位封顶 ×0.25`
    );
  } else if (isDeepLoss) {
    scorePenalty = 12;
    maxPositionRiskFactor = 0.5;
    riskNotes.push(
      `【深度亏损红线】${peNegative ? `PE=${input.peTtm?.toFixed(1)}` : ""}${
        deductRoeNeg && netMarginNeg
          ? `${peNegative ? "、" : ""}扣非ROE=${input.deductWeightedAvgRoe?.toFixed(1)}% 且净利率=${input.netMargin?.toFixed(1)}%${periodTag}`
          : ""
      }，禁止进入体系一正式研究池，核心分扣减并强制封顶仓位系数 ≤×0.5`
    );
  } else if (isPcfNegative) {
    // 盈利成长股季节性回款致 PCF < 0：严禁一票否决，仅轻度扣分与提示！
    scorePenalty = 4;
    maxPositionRiskFactor = 1.0;
    riskNotes.push(
      `【财务质量提示】市现率 PCF=${input.pcfTtm?.toFixed(1)} 为负（盈利为正，注意核查季节性回款与应收账款，不触发一票否决）`
    );
  }

  return {
    isDeepLoss,
    isPcfNegative,
    upgradedStrongConstraint,
    forbidSystem1Formal: isDeepLoss,
    hardVetoValue: upgradedStrongConstraint,
    scorePenalty,
    maxPositionRiskFactor,
    riskNotes,
  };
}

// ============================================================================
// 5. 归档快照增量风控复检覆写器（命中新增利空或风控源故障 -> 翻红拦截 + ×0 + 撤销预案）
// ============================================================================

const ALL_SYSTEMS: SystemId[] = [
  "short-term",
  "value-reval",
  "ai-industry",
  "chinext-20cm",
];

/**
 * 收集四大主列表 + 体系三独立三榜与共振子榜的全部去重股票代码，确保增量复检不遗漏 AI 子榜卡片。
 */
export function collectRecommendationCodes(
  data: MultiSystemRecommendationsResponse
): string[] {
  const codes = new Set<string>();
  for (const sid of ALL_SYSTEMS) {
    for (const it of data.groups[sid]?.items ?? []) {
      codes.add(it.code.toUpperCase());
    }
    for (const it of data.groups[sid]?.watchItems ?? []) {
      codes.add(it.code.toUpperCase());
    }
  }
  const ai = data.aiIndustryRankings;
  if (ai) {
    for (const list of [
      ai.certaintyTop,
      ai.highOddsTop,
      ai.tradingTop,
      ai.resonanceItems,
    ]) {
      for (const it of list ?? []) {
        codes.add(it.code.toUpperCase());
      }
    }
  }
  return Array.from(codes);
}

function applyRiskAuditToCardItem(
  item: LiveRecommendationItem,
  audit: StockRiskAuditResult | undefined,
  riskCheckedAt: string
): {
  nextItem: LiveRecommendationItem;
  outcome: "unchanged" | "vetoed" | "degraded" | "clean";
  reason?: string;
} {
  if (!audit) return { nextItem: item, outcome: "unchanged" };

  if (audit.status === "risk_vetoed") {
    const firstEv = audit.riskEvents[0];
    const reason = `【增量复检一票否决】巨潮法定公告（${firstEv?.announcementDate ?? ""}）命中「${firstEv?.matchedKeyword ?? "重大风险"}」：《${firstEv?.title ?? "风险公告"}》`;
    return {
      outcome: "vetoed",
      reason,
      nextItem: {
        ...item,
        pool: "eliminated" as const,
        positionRiskFactor: 0,
        positionRiskNotes: [reason, ...(item.positionRiskNotes ?? [])],
        riskCheckedAt,
        riskSourceStatus: "risk_vetoed" as const,
        riskAuditSummary: reason,
        tradePlanRevoked: true,
        radarEventUrl: firstEv?.pdfUrl ?? item.radarEventUrl,
        recommendReason: `${reason}；原交易预案已自动撤销，仓位系数强制归零（×0）。`,
        riskWarning: `${reason}；${item.riskWarning}`,
        triggerCondition: "【预案已撤销】增量风控复检命中重大负面公告，禁止开仓买入！",
        intradayScenarios: item.intradayScenarios
          ? {
              beatExpectation: "【预案已撤销】命中监管/减值/减持重大利空，严禁任何形式追高或介入。",
              meetExpectation: "【预案已撤销】命中重大负面公告，原买入区间作废。",
              missExpectation: "【预案已撤销】直接放弃买入，已持仓者按风控纪律评估减仓止损。",
              invalidationSignals: [reason],
            }
          : undefined,
      },
    };
  }

  if (audit.status === "source_unavailable") {
    const reason = audit.failClosedReason ?? "公告风控源不可用，未通过合规核验";
    return {
      outcome: "degraded",
      reason,
      nextItem: {
        ...item,
        pool: "eliminated" as const,
        positionRiskFactor: 0,
        positionRiskNotes: [reason, ...(item.positionRiskNotes ?? [])],
        riskCheckedAt,
        riskSourceStatus: "degraded_blocked" as const,
        riskAuditSummary: reason,
        tradePlanRevoked: true,
        recommendReason: `${reason}；Fail-Closed 保护已禁止进入正式池并将仓位归零（×0）。`,
        triggerCondition: "【风控源不可用】公告核验失败，严格执行 Fail-Closed 暂停开仓。",
        intradayScenarios: item.intradayScenarios
          ? {
              beatExpectation: "【风控降级拦截】公告风控源不可用，未通过合规核验，禁止开仓。",
              meetExpectation: "【风控降级拦截】待公告核验恢复后再评估，禁止盲买。",
              missExpectation: "【风控降级拦截】放弃买入。",
              invalidationSignals: [reason],
            }
          : undefined,
      },
    };
  }

  return {
    outcome: "clean",
    nextItem: {
      ...item,
      riskCheckedAt,
      riskSourceStatus: "verified_clean" as const,
      riskAuditSummary: `巨潮近30日逐股公告核验无致命利空（${getBeijingTimeParts(new Date(riskCheckedAt)).dateStr}）`,
    },
  };
}

export function applyIncrementalRiskRecheckToRecommendations(
  data: MultiSystemRecommendationsResponse,
  auditMap: Map<string, StockRiskAuditResult>,
  riskCheckedAt: string
): {
  updated: MultiSystemRecommendationsResponse;
  revokedCount: number;
  degradedCount: number;
  revokedItems: Array<{ systemId: SystemId; code: string; name: string; reason: string }>;
} {
  let revokedCount = 0;
  let degradedCount = 0;
  const revokedItems: Array<{ systemId: SystemId; code: string; name: string; reason: string }> =
    [];
  const blockedCodes = new Set<string>();
  const degradedCodes = new Set<string>();

  const nextGroups = { ...data.groups };

  for (const sid of ALL_SYSTEMS) {
    const grp = data.groups[sid];
    if (!grp) continue;
    const nextItems = grp.items.map((item) => {
      const codeKey = item.code.toUpperCase();
      const res = applyRiskAuditToCardItem(item, auditMap.get(codeKey), riskCheckedAt);
      if (res.outcome === "vetoed") {
        revokedCount += 1;
        blockedCodes.add(codeKey);
        revokedItems.push({
          systemId: sid,
          code: item.code,
          name: item.name,
          reason: res.reason ?? "命中重大负面公告",
        });
      } else if (res.outcome === "degraded") {
        degradedCount += 1;
        blockedCodes.add(codeKey);
        degradedCodes.add(codeKey);
        revokedItems.push({
          systemId: sid,
          code: item.code,
          name: item.name,
          reason: res.reason ?? "公告风控源不可用",
        });
      }
      return res.nextItem;
    });

    const nextWatchItems = grp.watchItems
      ? grp.watchItems.map((item) => {
          const codeKey = item.code.toUpperCase();
          const res = applyRiskAuditToCardItem(item, auditMap.get(codeKey), riskCheckedAt);
          if (res.outcome === "vetoed") {
            blockedCodes.add(codeKey);
          } else if (res.outcome === "degraded") {
            blockedCodes.add(codeKey);
            degradedCodes.add(codeKey);
          }
          return res.nextItem;
        })
      : undefined;

    nextGroups[sid] = {
      ...grp,
      items: nextItems,
      ...(nextWatchItems ? { watchItems: nextWatchItems } : {}),
    };
  }

  // 同步撤销体系三独立三榜与共振子榜中的已拦截/降级标的，杜绝子榜展示未撤销旧副本
  const syncAiList = (items: LiveRecommendationItem[]) =>
    items.map((item) => {
      const codeKey = item.code.toUpperCase();
      const res = applyRiskAuditToCardItem(item, auditMap.get(codeKey), riskCheckedAt);
      if (res.outcome === "vetoed") {
        blockedCodes.add(codeKey);
      } else if (res.outcome === "degraded") {
        blockedCodes.add(codeKey);
        degradedCodes.add(codeKey);
      }
      return res.nextItem;
    });

  const nextAiRankings = data.aiIndustryRankings
    ? {
        ...data.aiIndustryRankings,
        certaintyTop: syncAiList(data.aiIndustryRankings.certaintyTop),
        highOddsTop: syncAiList(data.aiIndustryRankings.highOddsTop),
        tradingTop: syncAiList(data.aiIndustryRankings.tradingTop),
        resonanceItems: syncAiList(data.aiIndustryRankings.resonanceItems),
      }
    : undefined;

  // 同步从跨体系共振条剔除所有已被撤销或风控降级拦截的标的
  const nextResonances = (data.crossSystemResonances ?? []).filter(
    (r) => !blockedCodes.has(r.code.toUpperCase())
  );

  // 按去重股票数（而非跨体系卡片累计数）准确判定全局风控降级状态
  const overallStatus: "verified_clean" | "partial_degraded" | "degraded_blocked" =
    degradedCodes.size === 0
      ? "verified_clean"
      : auditMap.size > 0 && degradedCodes.size >= auditMap.size
      ? "degraded_blocked"
      : "partial_degraded";

  return {
    updated: {
      ...data,
      groups: nextGroups,
      ...(nextAiRankings ? { aiIndustryRankings: nextAiRankings } : {}),
      crossSystemResonances: nextResonances,
      riskCheckedAt,
      riskSourceStatus: overallStatus,
    },
    revokedCount,
    degradedCount,
    revokedItems,
  };
}
