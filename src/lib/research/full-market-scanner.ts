import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { BoardType } from "@/lib/data/types";
import { BOARD_FULL_LABELS } from "@/lib/data/screener";
import {
  isSupabaseServerPersistenceConfigured,
  supabaseRestSelect,
  supabaseRestUpsert,
} from "@/lib/supabase/server";
import { getBeijingNowInfo, type PersistenceBackend } from "./daily-scan-store";
import { isASharePreMarketWindow } from "./full-market-guard";
import { auditStocksCninfoRisk, classifyAnnouncementRisk, type FetchLike } from "./risk-guard";
import { evaluateFullMarketSnapshotIntegrity } from "./ui-status-helpers";
import { RESEARCH_PROFILE_BY_CODE } from "./universe";
import type { SentimentStage } from "./types";

/**
 * 全市场 5,200+ 只 A 股动态初筛 + 巨潮法定公告事件挖掘引擎（方案 C 核心突破底座）
 * - 打破 72 只静态研究池天花板，直接扫描深交所+上交所全部非停牌 A 股；
 * - 实时拉取巨潮资讯（cninfo.com.cn）近 7 日法定公告：中标/重大合同、业绩预告/快报、并购重组/控制权变更、回购/增持、减持/立案/风险警示排雷；
 * - 产出全市场真实 5,200+ 股情绪宽度（真实涨停/跌停/炸板率/微盘vs大盘跷跷板/全市场成交额）并持久化到 Supabase `market_discovery_snapshots`（兼容本地 JSON 降级）。
 */

export type CninfoEventCategory =
  | "contract_win"
  | "earnings_jump"
  | "ma_control"
  | "buyback_increase"
  | "risk_mine";

export interface RawMarketQuote {
  code: string;
  symbol: string;
  name: string;
  board: BoardType;
  latestPrice: number;
  prevClose: number;
  openPrice: number;
  highPrice: number;
  lowPrice: number;
  changePct: number;
  amplitude: number;
  turnoverAmountBillion: number;
  turnoverRatePct: number | null;
  peTtm: number | null;
  pb: number | null;
  floatCapBillion: number | null;
  totalCapBillion: number | null;
  isSt: boolean;
  isSuspended: boolean;
}

export interface StatutoryAnnouncementEvent {
  id: string;
  code: string;
  symbol: string;
  name: string;
  boardLabel: string;
  category: CninfoEventCategory;
  categoryLabel: string;
  title: string;
  announcementDate: string;
  pdfUrl: string;
  inStatic72Pool: boolean;
  latestPrice: number | null;
  changePct: number | null;
  totalCapBillion: number | null;
  peTtm: number | null;
  pb: number | null;
  turnoverAmountBillion: number | null;
  mappedSystems: string[];
}

export interface FullMarketCandidate {
  code: string;
  symbol: string;
  name: string;
  boardLabel: string;
  isOutside72: boolean;
  latestPrice: number;
  changePct: number;
  amplitude: number;
  turnoverAmountBillion: number;
  turnoverRatePct: number | null;
  floatCapBillion?: number | null;
  totalCapBillion: number | null;
  peTtm: number | null;
  pb: number | null;
  signalLabel: string;
  reason: string;
  eventTitle?: string;
  eventDate?: string;
  eventUrl?: string;
  targetSystem: string;
}

export const BREADTH_DATA_UNAVAILABLE_STAGE =
  "数据不可用（盘前未开盘或行情异常）" as const;

export type FullMarketStageLabel = SentimentStage | typeof BREADTH_DATA_UNAVAILABLE_STAGE;

export type FullMarketScanAbortCode =
  | "pre_market_no_data"
  | "upstream_empty_quotes"
  | "coverage_insufficient"
  | "incomplete_breadth";

export interface FullMarketUpstreamDiagnostics {
  catalogCount: number;
  quotedCount: number;
  activeNonStCount: number;
  zeroTurnoverCount: number;
  totalTurnoverBillion: number;
  failedBatchCount: number;
  totalBatches: number;
  upstreamStatusCodes: number[];
  upstreamErrors: string[];
  latestQuoteTimestamp: string | null;
}

/**
 * 全市场扫描硬门禁中止异常（区分盘前无成交 `pre_market_no_data` 与盘中/盘后上游接口异常），
 * 透出上游 HTTP 状态码与失败明细，杜绝静默吞异常或将 0 只/残缺快照写入云端。
 */
export class FullMarketScanGuardError extends Error {
  readonly code: FullMarketScanAbortCode;
  readonly diagnostics: FullMarketUpstreamDiagnostics;

  constructor(
    code: FullMarketScanAbortCode,
    message: string,
    diagnostics: FullMarketUpstreamDiagnostics
  ) {
    super(message);
    this.name = "FullMarketScanGuardError";
    this.code = code;
    this.diagnostics = diagnostics;
  }
}

export interface FullMarketBreadth {
  totalListedCatalog: number;
  totalActiveNonSt: number;
  upCount: number;
  downCount: number;
  flatCount: number;
  upRatioPct: number;
  /** 全市场有效非ST标的涨跌幅中位数（%，抗涨停右尾畸变）[K]/[C] */
  medianReturnPct: number;
  limitUpCount: number;
  blownBoardCount: number;
  blownBoardRatePct: number | null;
  limitDownCount: number;
  bigLossCount: number; // <= -7%
  bigLossRatePct: number;
  totalTurnoverBillion: number;
  mainBoardAvgPct: number;
  growth20cmAvgPct: number;
  microCapAvgPct: number; // < 60亿
  largeCapAvgPct: number; // >= 800亿
  stage: FullMarketStageLabel;
  maxPositionLabel: string;
  maxPositionPct: number;
  /** 0=正常, 1=减半仓警戒, 2=体系一熔断空仓 */
  circuitBreakerLevel: 0 | 1 | 2;
  breakerReason: string;
  circuitBreakerTriggered: boolean;
  circuitBreakerReasons: string[];
}

export interface ChiNextFullMarketBreadth {
  totalActiveNonSt: number;
  upCount: number;
  downCount: number;
  upRatioPct: number;
  medianReturnPct: number;
  limitUpCount: number;
  limitDownCount: number;
  bigLossCount: number;
  bigLossRatePct: number;
  totalTurnoverBillion: number;
  regimeOk: boolean;
  regimeLabel: string;
}

export interface FullMarketSnapshotSummary {
  scanDate: string;
  savedAt: string;
  totalScanned: number;
  limitUpCount: number;
  limitDownCount: number;
  totalTurnoverBillion: number | null;
  marketStage: string;
  circuitBreakerTriggered: boolean;
  announcementsCount: number;
  storageBackend: PersistenceBackend;
}

export interface FullMarketSnapshotVersionMeta {
  versionId: string;
  scanDate: string;
  generatedAt: string;
  marketStage: string;
  totalScanned: number;
  limitUpCount: number;
  limitDownCount: number;
  catalystCount: number;
  riskCount: number;
}

export interface FullMarketDiscoveryReport {
  scanDate: string; // YYYY-MM-DD (北京时间)
  generatedAt: string;
  /** 同日多版本快照唯一标识（默认取 generatedAt ISO 时间戳） */
  versionId?: string;
  scanDurationMs: number;
  dataSources: string[];
  breadth: FullMarketBreadth;
  /** P1：基于全市场 ~1,350+ 活跃非ST创业板标的实时计算的真实创业板宽度体制（取代静态过期 JSON） */
  chiNextBreadth?: ChiNextFullMarketBreadth;
  /** P0-1：全市场巨潮风险公告接口健康状态（任一 risk_mine 类别异常则标记 degraded，禁止静默放行） */
  cninfoRiskSourceStatus?: "ok" | "partial_degraded" | "unavailable";
  cninfoRiskSourceErrors?: string[];
  announcementsSummary: {
    lookbackDays: number;
    totalEventsCaptured: number;
    byCategory: Record<CninfoEventCategory, number>;
  };
  /** 池外+池内 重大合同/业绩/重组/增持公告催化黑马 TOP15 */
  catalystDarkHorses: FullMarketCandidate[];
  /** 全市场资金活跃突破先锋（非一字、非排雷）TOP12 */
  shortTermBreakouts: FullMarketCandidate[];
  /** 全市场低估值中小盘右侧企稳初筛（30–180亿、PE<=25、PB<=3.5）TOP12 */
  valueInflectionScreen: FullMarketCandidate[];
  /** 近 7 日巨潮法定减持/立案/风险警示排雷清单 */
  riskMineBlacklist: StatutoryAnnouncementEvent[];
  /** 与现有 72 只核心池重叠的排雷预警 */
  static72RiskOverlap: StatutoryAnnouncementEvent[];
  storageBackend?: PersistenceBackend;
  persistedToCloud?: boolean;
  persistedToLocal?: boolean;
  /** 若因快照不完整（0只或<85%/<4500）被写入门禁拒绝落库，记录拒绝标记与原因 */
  skippedPersistBecauseIncomplete?: boolean;
  skipPersistReason?: string | null;
  /** 仅持久化在云端/本地 JSON 的同日历史版本数组（最多保留最近 5 版），HTTP 响应中剥离以减小体积 */
  versionHistory?: Array<Omit<FullMarketDiscoveryReport, "versionHistory">>;
  quoteCoverage?: {
    quotedCount: number;
    catalogCount: number;
    coverageRatio: number;
    cybQuotedCount: number;
    cybCatalogCount: number;
    cybCoverageRatio: number;
    failedBatchCount: number;
    totalBatches: number;
  };
  dataGaps: string[];
}

export const FULL_MARKET_MIN_COVERAGE_RATIO = 0.9;
export const CHINEXT_MIN_COVERAGE_RATIO = 0.85;

export interface CompactCodeRecord {
  c: string;
  s: string;
  n: string;
  b: BoardType;
}

interface SupabaseDiscoveryRow {
  scan_date: string;
  payload_json: FullMarketDiscoveryReport;
}

interface SupabaseDiscoveryMetaRow {
  scan_date: string;
  total_scanned: number | null;
  limit_up_count: number | null;
  limit_down_count: number | null;
  total_turnover_billion: number | null;
  market_stage: string | null;
  circuit_breaker_triggered: boolean | null;
  announcements_count: number | null;
  saved_at: string | null;
  updated_at: string | null;
}

const MAX_VERSIONS_PER_DATE = 5;

const CODES_FILE = path.join(process.cwd(), "data", "research", "a-share-codes.json");
const DISCOVERY_DIR = path.join(process.cwd(), "data", "research", "market-discovery");

let cachedCodes: CompactCodeRecord[] | null = null;

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

function medianOf(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const raw = sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  return round2(raw);
}

function roundHalfUp2(value: number): number {
  return Math.floor(value * 100 + 0.5) / 100;
}

function parseFinite(raw: string | undefined): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const n = Number(trimmed);
  return Number.isFinite(n) ? n : null;
}

export async function loadAShareCatalog(): Promise<CompactCodeRecord[]> {
  if (cachedCodes) return cachedCodes;
  const raw = await readFile(CODES_FILE, "utf-8");
  const parsed = JSON.parse(raw) as { items?: CompactCodeRecord[] };
  cachedCodes = parsed.items ?? [];
  return cachedCodes;
}

export interface FullMarketQuotesFetchResult {
  byCode: Map<string, RawMarketQuote>;
  catalogCount: number;
  quotedCount: number;
  coverageRatio: number;
  cybCatalogCount: number;
  cybQuotedCount: number;
  cybCoverageRatio: number;
  failedBatchCount: number;
  totalBatches: number;
  /** 上游行情接口返回过的所有 HTTP 状态码（去重） */
  upstreamStatusCodes: number[];
  /** 上游报错样本（去重，最多 10 条，含 HTTP 状态码 / 超时 / 空批次原因） */
  upstreamErrors: string[];
  /** 已返回行情但成交额为 0 的标的数（用于识别盘前 09:30 前清零） */
  zeroTurnoverCount: number;
  /** 上游行情中的最新时间戳（YYYYMMDDHHMMSS，便于日志排障） */
  latestQuoteTimestamp: string | null;
}

/**
 * 并发批量拉取全市场 5,225 只沪深 A 股实时/收盘快照（腾讯 qt.gtimg.cn）：
 * Batch 2 P0 加固：
 * - 并发由 12 降至 6，单批支持 2 次指数退避重试（250ms / 600ms），杜绝静默丢批；
 * - 完整统计全市场与创业板覆盖率及失败批数，供上游 90% / 85% 硬门控 Fail-Closed 判定。
 */
export async function fetchFullMarketQuotesWithCoverage(
  catalog: CompactCodeRecord[],
  options?: {
    fetchImpl?: FetchLike;
    concurrency?: number;
    retries?: number;
    timeoutMs?: number;
    retryDelayBaseMs?: number;
  }
): Promise<FullMarketQuotesFetchResult> {
  const fetchImpl: FetchLike = options?.fetchImpl ?? fetch;
  const concurrency = Math.max(1, Math.min(8, options?.concurrency ?? 6));
  const retries = Math.max(0, Math.min(3, options?.retries ?? 2));
  const timeoutMs = options?.timeoutMs ?? 8000;
  const retryDelayBaseMs = options?.retryDelayBaseMs ?? 250;

  const byCode = new Map<string, RawMarketQuote>();
  const metaByQuery = new Map<string, CompactCodeRecord>();
  const queryCodes: string[] = [];

  for (const item of catalog) {
    const prefix = item.c.endsWith(".SH") ? "sh" : "sz";
    const q = `${prefix}${item.s}`;
    metaByQuery.set(q, item);
    queryCodes.push(q);
  }

  const batchSize = 80;
  const batches: string[][] = [];
  for (let i = 0; i < queryCodes.length; i += batchSize) {
    batches.push(queryCodes.slice(i, i + batchSize));
  }

  const gbkDecoder = new TextDecoder("gbk");
  let cursor = 0;
  let failedBatchCount = 0;
  let zeroTurnoverCount = 0;
  let latestQuoteTimestamp: string | null = null;
  const upstreamStatusSet = new Set<number>();
  const upstreamErrorSet = new Set<string>();

  async function worker() {
    while (cursor < batches.length) {
      const idx = cursor++;
      const batch = batches[idx];
      let succeeded = false;
      let lastErrMsg = "unknown";

      for (let attempt = 0; attempt <= retries; attempt++) {
        try {
          const res = await fetchImpl(`https://qt.gtimg.cn/q=${batch.join(",")}`, {
            headers: { "User-Agent": "Mozilla/5.0" },
            cache: "no-store",
            signal: AbortSignal.timeout(timeoutMs),
          });
          upstreamStatusSet.add(res.status);
          if (!res.ok) {
            lastErrMsg = `HTTP ${res.status}`;
            if (attempt < retries) {
              await new Promise((r) =>
                setTimeout(r, retryDelayBaseMs * Math.pow(2.4, attempt))
              );
              continue;
            }
            break;
          }
          const buf = await res.arrayBuffer();
          const text = gbkDecoder.decode(buf);
          let parsedInBatch = 0;

          for (const line of text.split("\n")) {
            const eqIdx = line.indexOf("=");
            if (eqIdx < 0) continue;
            const varName = line.slice(0, eqIdx).trim(); // v_sh600519
            const qKey = varName.replace(/^v_/, "");
            const meta = metaByQuery.get(qKey);
            if (!meta) continue;

            const firstQuote = line.indexOf('"');
            const lastQuote = line.lastIndexOf('"');
            if (firstQuote < 0 || lastQuote <= firstQuote) continue;
            const fields = line.slice(firstQuote + 1, lastQuote).split("~");
            if (fields.length < 48) continue;

            const name = (fields[1] || meta.n).trim();
            const latestPrice = parseFinite(fields[3]) ?? 0;
            const prevClose = parseFinite(fields[4]) ?? 0;
            const openPrice = parseFinite(fields[5]) ?? 0;
            const rawTs = (fields[30] ?? "").trim();
            if (rawTs.length >= 12 && (!latestQuoteTimestamp || rawTs > latestQuoteTimestamp)) {
              latestQuoteTimestamp = rawTs;
            }
            const highPrice = parseFinite(fields[33]) ?? 0;
            const lowPrice = parseFinite(fields[34]) ?? 0;
            const changePct = parseFinite(fields[32]) ?? 0;
            const amtWan = parseFinite(fields[37]) ?? 0;
            const turnoverRatePct = parseFinite(fields[38]);
            const peTtm = parseFinite(fields[39]);
            const amplitude = parseFinite(fields[43]) ?? 0;
            const floatCapRaw = parseFinite(fields[44]);
            const totalCapRaw = parseFinite(fields[45]);
            const floatCapBillion = floatCapRaw !== null && floatCapRaw > 0 ? floatCapRaw : null;
            const totalCapBillion = totalCapRaw !== null && totalCapRaw > 0 ? totalCapRaw : null;
            const pb = parseFinite(fields[46]);

            const isSt = /ST|退/i.test(name);
            if (amtWan <= 0) zeroTurnoverCount += 1;
            const isSuspended = latestPrice <= 0 || amtWan <= 0;

            byCode.set(meta.c, {
              code: meta.c,
              symbol: meta.s,
              name,
              board: meta.b,
              latestPrice,
              prevClose,
              openPrice,
              highPrice,
              lowPrice,
              changePct,
              amplitude,
              turnoverAmountBillion: round2(amtWan / 10000),
              turnoverRatePct,
              peTtm,
              pb,
              floatCapBillion,
              totalCapBillion,
              isSt,
              isSuspended,
            });
            parsedInBatch += 1;
          }

          if (parsedInBatch === 0 && batch.length > 0) {
            lastErrMsg = "empty parsed batch";
            if (attempt < retries) {
              await new Promise((r) =>
                setTimeout(r, retryDelayBaseMs * Math.pow(2.4, attempt))
              );
              continue;
            }
            break;
          }

          succeeded = true;
          break;
        } catch (err) {
          lastErrMsg = err instanceof Error ? err.message : String(err);
          if (attempt < retries) {
            await new Promise((r) =>
              setTimeout(r, retryDelayBaseMs * Math.pow(2.4, attempt))
            );
          }
        }
      }

      if (!succeeded) {
        failedBatchCount += 1;
        if (upstreamErrorSet.size < 10) {
          upstreamErrorSet.add(`batch#${idx + 1}: ${lastErrMsg}`);
        }
        console.warn(
          `[full-market-scanner] 腾讯行情批次 ${idx + 1}/${batches.length} 重试 ${retries} 次后仍失败: ${lastErrMsg}`
        );
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, batches.length) }, () => worker()));

  const cybCatalogCount = catalog.filter((c) => c.b === "CYB").length;
  let cybQuotedCount = 0;
  for (const q of byCode.values()) {
    if (q.board === "CYB") cybQuotedCount += 1;
  }

  return {
    byCode,
    catalogCount: catalog.length,
    quotedCount: byCode.size,
    coverageRatio: catalog.length > 0 ? byCode.size / catalog.length : 0,
    cybCatalogCount,
    cybQuotedCount,
    cybCoverageRatio: cybCatalogCount > 0 ? cybQuotedCount / cybCatalogCount : 1,
    failedBatchCount,
    totalBatches: batches.length,
    upstreamStatusCodes: Array.from(upstreamStatusSet).sort((a, b) => a - b),
    upstreamErrors: Array.from(upstreamErrorSet),
    zeroTurnoverCount,
    latestQuoteTimestamp,
  };
}

interface CninfoRawItem {
  announcementId?: string;
  secCode?: string;
  secName?: string;
  announcementTitle?: string;
  announcementTime?: number;
  adjunctUrl?: string;
}

interface CninfoQuerySpec {
  category: CninfoEventCategory;
  categoryLabel: string;
  searchkey: string;
  mappedSystems: string[];
  includeRe: RegExp;
  excludeRe: RegExp;
}

const CNINFO_QUERY_SPECS: CninfoQuerySpec[] = [
  {
    category: "contract_win",
    categoryLabel: "重大合同/中标 [K]",
    searchkey: "中标",
    mappedSystems: ["未定价价值重估", "AI+新产业认知差"],
    includeRe: /中标|重大合同|签订.*合同|订单/,
    excludeRe: /核查意见|法律意见|独立财务顾问|澄清|未中标|取消/,
  },
  {
    category: "contract_win",
    categoryLabel: "重大合同/中标 [K]",
    searchkey: "重大合同",
    mappedSystems: ["未定价价值重估", "AI+新产业认知差"],
    includeRe: /重大合同|战略合作|日常经营重大合同|框架协议/,
    excludeRe: /核查意见|法律意见|进展|履行完毕/,
  },
  {
    category: "earnings_jump",
    categoryLabel: "业绩预告/快报 [K]",
    searchkey: "业绩预告",
    mappedSystems: ["未定价价值重估", "最强交易机会"],
    includeRe: /业绩预告|业绩快报|预增|扭亏/,
    excludeRe: /预亏|预减|修正.*下降|更正/,
  },
  {
    category: "ma_control",
    categoryLabel: "并购重组/控制权 [K]",
    searchkey: "重大资产重组",
    mappedSystems: ["未定价价值重估"],
    includeRe: /重大资产重组|控制权变更|发行股份购买资产|筹划.*收购/,
    excludeRe: /终止|法律意见|核查意见|评估报告|审计报告|独立董事|是否构成重大资产重组|不构成重大资产重组/,
  },
  {
    category: "ma_control",
    categoryLabel: "并购重组/控制权 [K]",
    searchkey: "控制权变更",
    mappedSystems: ["未定价价值重估"],
    includeRe: /控制权.*变更|实际控制人.*变更|要约收购/,
    excludeRe: /法律意见|核查意见|未发生变更/,
  },
  {
    category: "buyback_increase",
    categoryLabel: "回购/重要股东增持 [K]",
    searchkey: "增持计划",
    mappedSystems: ["未定价价值重估"],
    includeRe: /增持.*计划|回购.*方案|首次回购/,
    excludeRe: /届满|完成|实施完毕|实施结果|核查意见|法律意见|减持/,
  },
  // Batch 2 P0：所有 risk_mine 类别均在解析阶段统一交由 risk-guard.ts classifyAnnouncementRisk 判定，
  // 彻底移除误杀 *ST 复牌与监管警示公告的裸词 excludeRe（复牌 / 撤销）。
  {
    category: "risk_mine",
    categoryLabel: "减持/立案/风险排雷 [K]",
    searchkey: "减持",
    mappedSystems: ["全体系排雷黑名单"],
    includeRe: /减持|询价转让/,
    excludeRe: /$^/,
  },
  {
    category: "risk_mine",
    categoryLabel: "监管立案/警示函/造假/风险警示 [K]",
    searchkey: "立案",
    mappedSystems: ["全体系排雷黑名单"],
    includeRe: /立案|风险警示|\*ST|ST|停牌核查|留置|资金占用|财务造假|退市/,
    excludeRe: /$^/,
  },
  {
    category: "risk_mine",
    categoryLabel: "监管措施/警示函/问询函 [K]",
    searchkey: "行政监管措施",
    mappedSystems: ["全体系排雷黑名单"],
    includeRe: /行政监管措施|警示函|监管函|问询函|关注函|责令改正|通报批评|公开谴责|行政处罚/,
    excludeRe: /$^/,
  },
  {
    category: "risk_mine",
    categoryLabel: "监管警示函/关注问询 [K]",
    searchkey: "警示函",
    mappedSystems: ["全体系排雷黑名单"],
    includeRe: /警示函|监管函|问询函|关注函|行政监管措施|责令改正|留置|资金占用|财务造假/,
    excludeRe: /$^/,
  },
  {
    category: "risk_mine",
    categoryLabel: "重大减值/业绩雷/违规担保 [K]",
    searchkey: "资产减值",
    mappedSystems: ["全体系排雷黑名单"],
    includeRe: /存货减值|存货跌价|资产减值|商誉减值|大额计提|减值|业绩预亏|业绩首亏|业绩续亏|违规担保|资金占用/,
    excludeRe: /$^/,
  },
  {
    category: "risk_mine",
    categoryLabel: "停牌核查/退市风险 [K]",
    searchkey: "停牌核查",
    mappedSystems: ["全体系排雷黑名单"],
    includeRe: /停牌核查|退市风险警示|其他风险警示|\*ST|留置|财务造假|终止上市/,
    excludeRe: /$^/,
  },
];

async function fetchCninfoStatutoryEvents(
  lookbackDays: number,
  quotesByCode: Map<string, RawMarketQuote>
): Promise<{
  events: StatutoryAnnouncementEvent[];
  riskSourceStatus: "ok" | "partial_degraded" | "unavailable";
  riskSourceErrors: string[];
}> {
  const now = new Date();
  const start = new Date(now.getTime() - lookbackDays * 86400_000);
  const fmt = (d: Date) =>
    new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Shanghai",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(d);
  const seDate = `${fmt(start)}~${fmt(now)}`;

  const dedup = new Map<string, StatutoryAnnouncementEvent>();
  const riskSpecsTotal = CNINFO_QUERY_SPECS.filter((s) => s.category === "risk_mine").length;
  let riskSpecsFailed = 0;
  const riskSourceErrors: string[] = [];

  // 限流至 3 并发 + 100ms 间隔，防止 12 路瞬间打满巨潮 WAF 403
  let specCursor = 0;
  const specWorker = async () => {
    while (specCursor < CNINFO_QUERY_SPECS.length) {
      const spec = CNINFO_QUERY_SPECS[specCursor++];
      try {
        const body = new URLSearchParams({
          pageNum: "1",
          pageSize: "50",
          column: "szse",
          tabName: "fulltext",
          plate: "",
          stock: "",
          searchkey: spec.searchkey,
          secid: "",
          category: "",
          trade: "",
          seDate,
          sortName: "",
          sortType: "",
          isHLtitle: "false",
        });

        const res = await fetch("http://www.cninfo.com.cn/new/hisAnnouncement/query", {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
            "User-Agent": "Mozilla/5.0",
            Referer: "http://www.cninfo.com.cn/new/commonUrl/pageOfSearch?url=disclosure/list/search",
          },
          body: body.toString(),
          cache: "no-store",
          signal: AbortSignal.timeout(8000),
        });
        if (!res.ok) {
          if (spec.category === "risk_mine") {
            riskSpecsFailed += 1;
            riskSourceErrors.push(`巨潮(${spec.searchkey})返回 HTTP ${res.status}`);
          }
          continue;
        }
        const json = (await res.json()) as { announcements?: CninfoRawItem[] | null };
        for (const a of json.announcements ?? []) {
          const sym = String(a.secCode ?? "").trim();
          if (!/^(00|30|60|68)\d{4}$/.test(sym)) continue;
          const title = String(a.announcementTitle ?? "").replace(/<[^>]+>/g, "").trim();
          if (!title) continue;
          let resolvedCategoryLabel = spec.categoryLabel;
          if (spec.category === "risk_mine") {
            const cls = classifyAnnouncementRisk(title);
            if (!cls.isRisk || !cls.categoryLabel) continue;
            resolvedCategoryLabel = `${cls.categoryLabel} [K]`;
          } else {
            if (!spec.includeRe.test(title) || spec.excludeRe.test(title)) continue;
          }

          const suffix = sym.startsWith("6") ? "SH" : "SZ";
          const code = `${sym}.${suffix}`;
          const key = `${spec.category}::${code}::${title.slice(0, 20)}`;
          if (dedup.has(key)) continue;

          const quote = quotesByCode.get(code);
          const annDate = a.announcementTime
            ? fmt(new Date(a.announcementTime))
            : fmt(now);
          const adjunct = String(a.adjunctUrl ?? "").replace(/^\/+/, "");
          const pdfUrl = adjunct
            ? `https://static.cninfo.com.cn/${adjunct}`
            : `http://www.cninfo.com.cn/new/disclosure/stock?stockCode=${sym}`;

          const board: BoardType = sym.startsWith("30")
            ? "CYB"
            : sym.startsWith("68")
            ? "KCB"
            : sym.startsWith("60")
            ? "MAIN_SH"
            : "MAIN_SZ";

          dedup.set(key, {
            id: String(a.announcementId ?? key),
            code,
            symbol: sym,
            name: quote?.name || String(a.secName ?? sym).trim(),
            boardLabel: BOARD_FULL_LABELS[board],
            category: spec.category,
            categoryLabel: resolvedCategoryLabel,
            title,
            announcementDate: annDate,
            pdfUrl,
            inStatic72Pool: RESEARCH_PROFILE_BY_CODE.has(code),
            latestPrice: quote && !quote.isSuspended ? quote.latestPrice : null,
            changePct: quote && !quote.isSuspended ? quote.changePct : null,
            totalCapBillion: quote?.totalCapBillion ?? null,
            peTtm: quote?.peTtm ?? null,
            pb: quote?.pb ?? null,
            turnoverAmountBillion: quote && !quote.isSuspended ? quote.turnoverAmountBillion : null,
            mappedSystems: spec.mappedSystems,
          });
        }
      } catch (err) {
        if (spec.category === "risk_mine") {
          riskSpecsFailed += 1;
          riskSourceErrors.push(
            `巨潮(${spec.searchkey})异常: ${err instanceof Error ? err.message : "timeout"}`
          );
        }
      }
      await new Promise((r) => setTimeout(r, 100));
    }
  };
  await Promise.all(Array.from({ length: 3 }, () => specWorker()));

  // 若巨潮全市场排雷发生限流(如403)或超时，自动以东方财富官方 A 股公告镜像对核心 72 股补齐排雷（双源冗余）
  let eastMoneyBackupOk = false;
  if (riskSpecsFailed > 0) {
    try {
      const coreSymbols = Array.from(RESEARCH_PROFILE_BY_CODE.keys()).map((c) => c.split(".")[0]);
      const batches: string[][] = [];
      for (let i = 0; i < coreSymbols.length; i += 12) batches.push(coreSymbols.slice(i, i + 12));

      let emSuccessBatches = 0;
      await Promise.all(
        batches.map(async (batch) => {
          const qs = new URLSearchParams({
            sr: "-1",
            page_size: "100",
            page_index: "1",
            ann_type: "A",
            client_source: "web",
            stock_list: batch.join(","),
            begin_time: fmt(start),
            end_time: fmt(now),
            f_node: "0",
            s_node: "0",
          });
          const res = await fetch(
            `https://np-anotice-stock.eastmoney.com/api/security/ann?${qs.toString()}`,
            {
              headers: { "User-Agent": "Mozilla/5.0", Referer: "https://data.eastmoney.com/" },
              cache: "no-store",
              signal: AbortSignal.timeout(6000),
            }
          );
          if (!res.ok) return;
          const j = (await res.json()) as {
            data?: {
              list?: Array<{
                art_code?: string;
                title?: string;
                notice_date?: string;
                codes?: Array<{ stock_code?: string; short_name?: string }>;
              }>;
            };
          };
          if (!Array.isArray(j.data?.list)) return;
          emSuccessBatches += 1;
          for (const raw of j.data.list) {
            const title = String(raw.title ?? "").trim();
            const cls = classifyAnnouncementRisk(title);
            if (!cls.isRisk || !cls.categoryLabel) continue;
            const annDate = String(raw.notice_date ?? fmt(now)).slice(0, 10);
            const artCode = String(raw.art_code ?? "").trim();
            for (const cObj of raw.codes ?? []) {
              const sym = String(cObj.stock_code ?? "").trim();
              if (!/^(00|30|60|68)\d{4}$/.test(sym)) continue;
              const suffix = sym.startsWith("6") ? "SH" : "SZ";
              const code = `${sym}.${suffix}`;
              const key = `risk_mine::${code}::${title.slice(0, 20)}`;
              if (dedup.has(key)) continue;
              const quote = quotesByCode.get(code);
              const board: BoardType = sym.startsWith("30")
                ? "CYB"
                : sym.startsWith("68")
                ? "KCB"
                : sym.startsWith("60")
                ? "MAIN_SH"
                : "MAIN_SZ";
              dedup.set(key, {
                id: artCode || key,
                code,
                symbol: sym,
                name: quote?.name || String(cObj.short_name ?? sym).trim(),
                boardLabel: BOARD_FULL_LABELS[board],
                category: "risk_mine",
                categoryLabel: `${cls.categoryLabel} [K·双源镜像]`,
                title,
                announcementDate: annDate,
                pdfUrl: artCode
                  ? `https://data.eastmoney.com/notices/detail/${sym}/${artCode}.html`
                  : `http://www.cninfo.com.cn/new/disclosure/stock?stockCode=${sym}`,
                inStatic72Pool: RESEARCH_PROFILE_BY_CODE.has(code),
                latestPrice: quote && !quote.isSuspended ? quote.latestPrice : null,
                changePct: quote && !quote.isSuspended ? quote.changePct : null,
                totalCapBillion: quote?.totalCapBillion ?? null,
                peTtm: quote?.peTtm ?? null,
                pb: quote?.pb ?? null,
                turnoverAmountBillion:
                  quote && !quote.isSuspended ? quote.turnoverAmountBillion : null,
                mappedSystems: ["全体系排雷黑名单"],
              });
            }
          }
        })
      );
      eastMoneyBackupOk = emSuccessBatches === batches.length;
    } catch {
      eastMoneyBackupOk = false;
    }
  }

  // Batch 2 P0：东财备份仅覆盖核心 72 股，绝不能把全市场 5,225 股的 riskSourceStatus 伪标为 "ok"！
  if (riskSpecsFailed > 0 && eastMoneyBackupOk) {
    riskSourceErrors.push("巨潮全市场排雷异常，东财镜像仅完成核心 72 股补齐；最终候选将强制走逐股 30 日双源 Fail-Closed 核验");
  }
  const riskSourceStatus: "ok" | "partial_degraded" | "unavailable" =
    riskSpecsFailed === 0
      ? "ok"
      : eastMoneyBackupOk || riskSpecsFailed < riskSpecsTotal
      ? "partial_degraded"
      : "unavailable";

  return {
    events: Array.from(dedup.values()).sort((a, b) =>
      a.announcementDate < b.announcementDate ? 1 : -1
    ),
    riskSourceStatus,
    riskSourceErrors,
  };
}

export function computeFullMarketBreadth(
  totalCatalog: number,
  quotes: RawMarketQuote[]
): FullMarketBreadth {
  const activeNonSt = quotes.filter((q) => !q.isSt && !q.isSuspended && q.prevClose > 0);
  const n = activeNonSt.length;

  // 硬红线：禁止对 0 只样本计算情绪阶段与仓位建议（杜绝 0/5225 误判为「冰点期 / 0%–10%」）
  if (n === 0) {
    return {
      totalListedCatalog: totalCatalog,
      totalActiveNonSt: 0,
      upCount: 0,
      downCount: 0,
      flatCount: 0,
      upRatioPct: 0,
      medianReturnPct: 0,
      limitUpCount: 0,
      blownBoardCount: 0,
      blownBoardRatePct: null,
      limitDownCount: 0,
      bigLossCount: 0,
      bigLossRatePct: 0,
      totalTurnoverBillion: 0,
      mainBoardAvgPct: 0,
      growth20cmAvgPct: 0,
      microCapAvgPct: 0,
      largeCapAvgPct: 0,
      stage: BREADTH_DATA_UNAVAILABLE_STAGE,
      maxPositionLabel: BREADTH_DATA_UNAVAILABLE_STAGE,
      maxPositionPct: 0,
      circuitBreakerLevel: 0,
      breakerReason: "有效活跃非ST样本为 0（盘前未开盘或行情接口异常），禁止参与情绪周期与熔断判定",
      circuitBreakerTriggered: false,
      circuitBreakerReasons: [],
    };
  }

  let upCount = 0;
  let downCount = 0;
  let flatCount = 0;
  let limitUpCount = 0;
  let blownBoardCount = 0;
  let limitDownCount = 0;
  let bigLossCount = 0;
  let totalTurnoverBillion = 0;

  const mainPcts: number[] = [];
  const growth20Pcts: number[] = [];
  const microPcts: number[] = [];
  const largePcts: number[] = [];

  for (const q of activeNonSt) {
    totalTurnoverBillion += q.turnoverAmountBillion;
    if (q.changePct > 0) upCount++;
    else if (q.changePct < 0) downCount++;
    else flatCount++;

    if (q.changePct <= -7) bigLossCount++;

    const is20cm = q.board === "CYB" || q.board === "KCB";
    const limitMult = is20cm ? 1.2 : 1.1;
    const downMult = is20cm ? 0.8 : 0.9;
    const limitUpPrice = roundHalfUp2(q.prevClose * limitMult);
    const limitDownPrice = roundHalfUp2(q.prevClose * downMult);

    const hitLimitUp = q.highPrice >= limitUpPrice - 0.005;
    const sealedLimitUp = q.latestPrice >= limitUpPrice - 0.005;
    const sealedLimitDown = q.latestPrice <= limitDownPrice + 0.005;

    if (sealedLimitUp) limitUpCount++;
    else if (hitLimitUp) blownBoardCount++;
    if (sealedLimitDown) limitDownCount++;

    if (is20cm) growth20Pcts.push(q.changePct);
    else mainPcts.push(q.changePct);

    if (q.totalCapBillion !== null && q.totalCapBillion > 0) {
      if (q.totalCapBillion < 60) microPcts.push(q.changePct);
      else if (q.totalCapBillion >= 800) largePcts.push(q.changePct);
    }
  }

  const avg = (arr: number[]) =>
    arr.length > 0 ? round2(arr.reduce((a, b) => a + b, 0) / arr.length) : 0;

  const medianReturnPct = medianOf(activeNonSt.map((q) => q.changePct));
  const upRatioPct = n > 0 ? round2((upCount / n) * 100) : 0;
  const bigLossRatePct = n > 0 ? round2((bigLossCount / n) * 100) : 0;
  const blownTotal = limitUpCount + blownBoardCount;
  const blownBoardRatePct =
    blownTotal > 0 ? round2((blownBoardCount / blownTotal) * 100) : null;

  // V1.1 全市场真实宽度判定 6 阶段与三级熔断（0=正常, 1=减半仓警戒, 2=体系一强制空仓）
  const level2Reasons: string[] = [];
  if ((limitDownCount >= 15 && bigLossRatePct >= 5) || limitDownCount >= 20) {
    level2Reasons.push(
      `全市场非ST跌停 ${limitDownCount} 家且大面扩散（跌≥7%占比 ${bigLossRatePct}%）`
    );
  }
  if (blownBoardRatePct !== null && blownBoardRatePct > 45 && limitUpCount < 35) {
    level2Reasons.push(`炸板率高达 ${blownBoardRatePct}% 且自然涨停仅 ${limitUpCount} 家`);
  }
  if (medianReturnPct <= -2.5 && upRatioPct < 20) {
    level2Reasons.push(
      `全市场涨跌幅中位数 ${medianReturnPct.toFixed(2)}% 且上涨占比仅 ${upRatioPct}%`
    );
  }

  const level1Reasons: string[] = [];
  if (level2Reasons.length === 0) {
    if (limitDownCount >= 8) {
      level1Reasons.push(`全市场非ST跌停 ${limitDownCount} 家（≥8 警戒线）`);
    }
    if (blownBoardRatePct !== null && blownBoardRatePct > 35) {
      level1Reasons.push(`全市场炸板率 ${blownBoardRatePct}%（>35% 分歧警戒）`);
    }
    if (upRatioPct < 30 || medianReturnPct <= -1.2) {
      level1Reasons.push(
        `市场普跌承压（上涨占比 ${upRatioPct}%，中位数 ${medianReturnPct.toFixed(2)}%）`
      );
    }
  }

  const circuitBreakerLevel: 0 | 1 | 2 =
    level2Reasons.length > 0 ? 2 : level1Reasons.length > 0 ? 1 : 0;
  const circuitBreakerTriggered = circuitBreakerLevel === 2;
  const circuitBreakerReasons =
    circuitBreakerLevel === 2 ? level2Reasons : level1Reasons;
  const breakerReason =
    circuitBreakerLevel === 2
      ? `【2级空仓熔断】${level2Reasons.join("；")}`
      : circuitBreakerLevel === 1
      ? `【1级减半仓警戒】${level1Reasons.join("；")}`
      : `全市场 ${n} 股宽度正常（上涨占比 ${upRatioPct}%，中位数 ${medianReturnPct >= 0 ? "+" : ""}${medianReturnPct.toFixed(2)}%）`;

  let stage: SentimentStage = "修复期";
  let maxPositionLabel = "20%–30%";
  let maxPositionPct = 30;

  if (circuitBreakerLevel === 2) {
    stage = "退潮期";
    maxPositionLabel = "0%（强制熔断空仓）";
    maxPositionPct = 0;
  } else if (limitUpCount < 35 && upRatioPct < 35) {
    stage = "冰点期";
    maxPositionLabel = "0%–10%（空仓/极轻仓试错）";
    maxPositionPct = 10;
  } else if (limitUpCount > 90 && upRatioPct >= 75) {
    stage = "高潮期";
    maxPositionLabel = "≤ 30%（只卖不追）";
    maxPositionPct = 30;
  } else if (limitUpCount > 60 && upRatioPct >= 55 && (blownBoardRatePct ?? 0) <= 35) {
    stage = "发酵/主升期";
    maxPositionLabel = "50%–80%";
    maxPositionPct = 80;
  } else if ((blownBoardRatePct ?? 0) > 35) {
    stage = "分歧期";
    maxPositionLabel = "20%–40%";
    maxPositionPct = 40;
  } else {
    stage = "修复期";
    maxPositionLabel = "20%–30%";
    maxPositionPct = 30;
  }

  if (circuitBreakerLevel === 1 && maxPositionPct > 15) {
    maxPositionPct = Math.round(maxPositionPct * 0.5);
    maxPositionLabel = `≤ ${maxPositionPct}%（1级警戒减半仓）`;
  }

  return {
    totalListedCatalog: totalCatalog,
    totalActiveNonSt: n,
    upCount,
    downCount,
    flatCount,
    upRatioPct,
    medianReturnPct,
    limitUpCount,
    blownBoardCount,
    blownBoardRatePct,
    limitDownCount,
    bigLossCount,
    bigLossRatePct,
    totalTurnoverBillion: round2(totalTurnoverBillion),
    mainBoardAvgPct: avg(mainPcts),
    growth20cmAvgPct: avg(growth20Pcts),
    microCapAvgPct: avg(microPcts),
    largeCapAvgPct: avg(largePcts),
    stage,
    maxPositionLabel,
    maxPositionPct,
    circuitBreakerLevel,
    breakerReason,
    circuitBreakerTriggered,
    circuitBreakerReasons,
  };
}

export function computeChiNextRealBreadth(
  quotes: RawMarketQuote[],
  globalCircuitBreakerLevel: 0 | 1 | 2
): ChiNextFullMarketBreadth {
  const cyb = quotes.filter(
    (q) => q.board === "CYB" && !q.isSt && !q.isSuspended && q.prevClose > 0
  );
  const n = cyb.length;
  let upCount = 0;
  let downCount = 0;
  let limitUpCount = 0;
  let limitDownCount = 0;
  let bigLossCount = 0;
  let totalTurnoverBillion = 0;

  for (const q of cyb) {
    totalTurnoverBillion += q.turnoverAmountBillion;
    if (q.changePct > 0) upCount += 1;
    else if (q.changePct < 0) downCount += 1;
    if (q.changePct <= -7) bigLossCount += 1;
    const lu = roundHalfUp2(q.prevClose * 1.2);
    const ld = roundHalfUp2(q.prevClose * 0.8);
    if (q.latestPrice >= lu - 0.005) limitUpCount += 1;
    if (q.latestPrice <= ld + 0.005) limitDownCount += 1;
  }

  const upRatioPct = n > 0 ? round2((upCount / n) * 100) : 0;
  const bigLossRatePct = n > 0 ? round2((bigLossCount / n) * 100) : 0;
  const medianReturnPct = medianOf(cyb.map((q) => q.changePct));

  // P1 联动：全市场 Level 2 熔断时强制关闭创业板开仓体制；否则按真实创业板全量宽度实时判定
  const regimeOk =
    globalCircuitBreakerLevel !== 2 &&
    n >= 200 &&
    upRatioPct >= 38 &&
    bigLossRatePct < 8 &&
    limitDownCount < 5 &&
    medianReturnPct > -1.0;

  const regimeLabel =
    globalCircuitBreakerLevel === 2
      ? `全市场 Level 2 空仓熔断联动关闭（创业板实扫 ${n} 股：上涨 ${upRatioPct}%、中位数 ${medianReturnPct}%、大面 ${bigLossRatePct}%）`
      : regimeOk
      ? `创业板全量 ${n} 股风险可控（上涨 ${upRatioPct}%、中位数 ${medianReturnPct >= 0 ? "+" : ""}${medianReturnPct}%、涨停 ${limitUpCount} / 跌停 ${limitDownCount}）`
      : `创业板全量 ${n} 股弱势/冰点体制（上涨 ${upRatioPct}%、中位数 ${medianReturnPct}%、大面 ${bigLossRatePct}%，暂停正式池开仓）`;

  return {
    totalActiveNonSt: n,
    upCount,
    downCount,
    upRatioPct,
    medianReturnPct,
    limitUpCount,
    limitDownCount,
    bigLossCount,
    bigLossRatePct,
    totalTurnoverBillion: round2(totalTurnoverBillion),
    regimeOk,
    regimeLabel,
  };
}

/**
 * 执行全市场 5,225 股动态初筛 + 巨潮近 7 日法定公告事件扫描，并自动持久化到 Supabase（降级本地 JSON）。
 */
export async function runFullMarketDiscoveryScan(options?: {
  lookbackDays?: number;
  persist?: boolean;
  now?: Date;
  catalogOverride?: CompactCodeRecord[];
  quoteFetchImpl?: FetchLike;
  riskFetchImpl?: FetchLike;
  supabaseUpsertImpl?: (
    table: string,
    row: Record<string, unknown>,
    onConflict: string
  ) => Promise<boolean>;
  writeLocalImpl?: (filePath: string, content: string) => Promise<void>;
}): Promise<FullMarketDiscoveryReport> {
  const t0 = Date.now();
  const lookbackDays = options?.lookbackDays ?? 7;
  const now = options?.now ?? new Date();
  const bj = getBeijingNowInfo(now);
  const preMarket = isASharePreMarketWindow(now);

  // 盘前窗口硬拦截（交易日 00:00–09:30）：若未注入自定义行情测试桩，开盘前直接中止扫描避免把清零盘口落库
  if (preMarket.isPreMarket && !options?.quoteFetchImpl) {
    const preDiagnostics: FullMarketUpstreamDiagnostics = {
      catalogCount: 0,
      quotedCount: 0,
      activeNonStCount: 0,
      zeroTurnoverCount: 0,
      totalTurnoverBillion: 0,
      failedBatchCount: 0,
      totalBatches: 0,
      upstreamStatusCodes: [],
      upstreamErrors: [],
      latestQuoteTimestamp: null,
    };
    throw new FullMarketScanGuardError(
      "pre_market_no_data",
      `盘前未开盘（当前 ${bj.dateStr} ${String(bj.hour).padStart(2, "0")}:${String(bj.minute).padStart(2, "0")} < 09:30），上游当日成交额尚未产生，已中止覆盖扫描`,
      preDiagnostics
    );
  }

  const catalog = options?.catalogOverride ?? (await loadAShareCatalog());
  const quoteRes = await fetchFullMarketQuotesWithCoverage(catalog, {
    fetchImpl: options?.quoteFetchImpl,
    concurrency: 6,
    retries: 2,
    timeoutMs: 8000,
  });

  const baseDiagnostics = (
    activeNonStCount: number,
    totalTurnoverBillion: number
  ): FullMarketUpstreamDiagnostics => ({
    catalogCount: quoteRes.catalogCount,
    quotedCount: quoteRes.quotedCount,
    activeNonStCount,
    zeroTurnoverCount: quoteRes.zeroTurnoverCount,
    totalTurnoverBillion,
    failedBatchCount: quoteRes.failedBatchCount,
    totalBatches: quoteRes.totalBatches,
    upstreamStatusCodes: quoteRes.upstreamStatusCodes,
    upstreamErrors: quoteRes.upstreamErrors,
    latestQuoteTimestamp: quoteRes.latestQuoteTimestamp,
  });

  // Batch 2 P0：全市场覆盖率 90%（创业板 85%）硬门控——覆盖不足立即 Fail-Closed 报错并透出上游状态码/错误
  if (
    quoteRes.coverageRatio < FULL_MARKET_MIN_COVERAGE_RATIO ||
    quoteRes.cybCoverageRatio < CHINEXT_MIN_COVERAGE_RATIO
  ) {
    const statusText =
      quoteRes.upstreamStatusCodes.length > 0
        ? `上游HTTP=[${quoteRes.upstreamStatusCodes.join(",")}]`
        : "上游无HTTP响应";
    const errSample =
      quoteRes.upstreamErrors.length > 0
        ? `，错误样本：${quoteRes.upstreamErrors.slice(0, 3).join("；")}`
        : "";
    const errMsg = `全市场行情覆盖率不足（全市场 ${quoteRes.quotedCount}/${quoteRes.catalogCount} = ${(
      quoteRes.coverageRatio * 100
    ).toFixed(1)}% < ${FULL_MARKET_MIN_COVERAGE_RATIO * 100}%，创业板 ${quoteRes.cybQuotedCount}/${
      quoteRes.cybCatalogCount
    } = ${(quoteRes.cybCoverageRatio * 100).toFixed(1)}% < ${
      CHINEXT_MIN_COVERAGE_RATIO * 100
    }%，失败批次 ${quoteRes.failedBatchCount}/${quoteRes.totalBatches}，${statusText}${errSample}），按 Fail-Closed 中止扫描并拒绝覆盖快照`;
    console.error(`[full-market-scanner] ${errMsg}`);
    throw new FullMarketScanGuardError(
      quoteRes.quotedCount === 0 ? "upstream_empty_quotes" : "coverage_insufficient",
      errMsg,
      baseDiagnostics(0, 0)
    );
  }

  const quotesByCode = quoteRes.byCode;
  const allQuotes = Array.from(quotesByCode.values());
  const breadth = computeFullMarketBreadth(catalog.length, allQuotes);

  // 盘前成交归零 / 0 只有效非ST / 完整性未达标硬门禁：严禁继续向下游归档或污染云端快照！
  const breadthIntegrity = evaluateFullMarketSnapshotIntegrity(breadth);
  if (breadth.totalActiveNonSt === 0 || breadth.totalTurnoverBillion <= 0) {
    const diag = baseDiagnostics(breadth.totalActiveNonSt, breadth.totalTurnoverBillion);
    const isPreMarketZero =
      preMarket.isPreMarket ||
      (quoteRes.quotedCount > 0 && quoteRes.zeroTurnoverCount >= quoteRes.quotedCount * 0.9);
    const code: FullMarketScanAbortCode = isPreMarketZero
      ? "pre_market_no_data"
      : "upstream_empty_quotes";
    const errMsg = isPreMarketZero
      ? `探测到全市场当日成交额归零（有效非ST 0/${catalog.length} 只，零成交 ${quoteRes.zeroTurnoverCount}/${quoteRes.quotedCount} 只，最新行情时间戳 ${quoteRes.latestQuoteTimestamp ?? "未知"}），判定为盘前未开盘清零（pre_market_no_data），已中止覆盖并不落盘`
      : `全市场实扫有效非ST为 0/${catalog.length} 只（上游HTTP=[${quoteRes.upstreamStatusCodes.join(",")}]，失败批次 ${quoteRes.failedBatchCount}/${quoteRes.totalBatches}，错误：${quoteRes.upstreamErrors.slice(0, 3).join("；") || "行情成交额异常归零"}），已按 Fail-Closed 中止落盘`;
    console.error(`[full-market-scanner] [${code}] ${errMsg}`);
    throw new FullMarketScanGuardError(code, errMsg, diag);
  }

  if (!breadthIntegrity.isComplete) {
    const diag = baseDiagnostics(breadth.totalActiveNonSt, breadth.totalTurnoverBillion);
    const errMsg = `${breadthIntegrity.reason ?? "快照完整性校验未通过"}（上游HTTP=[${quoteRes.upstreamStatusCodes.join(",")}]，失败批次 ${quoteRes.failedBatchCount}/${quoteRes.totalBatches}），已拒绝写入云端与本地快照`;
    console.error(`[full-market-scanner] [incomplete_breadth] ${errMsg}`);
    throw new FullMarketScanGuardError("incomplete_breadth", errMsg, diag);
  }

  const chiNextBreadth = computeChiNextRealBreadth(allQuotes, breadth.circuitBreakerLevel);
  const cninfoRes = await fetchCninfoStatutoryEvents(lookbackDays, quotesByCode);
  const events = cninfoRes.events;

  const byCategory: Record<CninfoEventCategory, number> = {
    contract_win: 0,
    earnings_jump: 0,
    ma_control: 0,
    buyback_increase: 0,
    risk_mine: 0,
  };
  for (const e of events) byCategory[e.category] += 1;

  const riskMineBlacklist = [...events.filter((e) => e.category === "risk_mine")];
  const riskCodes = new Set(riskMineBlacklist.map((e) => e.code));

  // 1. 全市场公告催化黑马预筛（排除 ST/停牌/面值退市风险低价股 <1.5元/流动性枯竭/一字板）
  const positiveEvents = events.filter((e) => e.category !== "risk_mine" && !riskCodes.has(e.code));
  const seenCat = new Set<string>();
  const rawCatalystDarkHorses: FullMarketCandidate[] = [];
  for (const ev of positiveEvents) {
    if (seenCat.has(ev.code)) continue;
    const q = quotesByCode.get(ev.code);
    if (!q || q.isSt || q.isSuspended) continue;
    if (q.latestPrice < 1.5) continue;
    if (q.turnoverAmountBillion < 0.3) continue;
    const is20cm = q.board === "CYB" || q.board === "KCB";
    if ((is20cm ? q.changePct >= 19.5 : q.changePct >= 9.8) && q.amplitude <= 0.5) continue;

    seenCat.add(ev.code);
    rawCatalystDarkHorses.push({
      code: q.code,
      symbol: q.symbol,
      name: q.name,
      boardLabel: BOARD_FULL_LABELS[q.board],
      isOutside72: !ev.inStatic72Pool,
      latestPrice: q.latestPrice,
      changePct: q.changePct,
      amplitude: q.amplitude,
      turnoverAmountBillion: q.turnoverAmountBillion,
      turnoverRatePct: q.turnoverRatePct,
      floatCapBillion: q.floatCapBillion,
      totalCapBillion: q.totalCapBillion,
      peTtm: q.peTtm,
      pb: q.pb,
      signalLabel: ev.categoryLabel,
      reason: `巨潮法定公告（${ev.announcementDate}）：「${ev.title}」；总市值 ${
        q.totalCapBillion !== null ? `${q.totalCapBillion.toFixed(0)}亿` : "--"
      }、成交额 ${q.turnoverAmountBillion.toFixed(2)}亿、当日 ${
        q.changePct >= 0 ? "+" : ""
      }${q.changePct.toFixed(2)}%（已过近30日双源法定公告排雷）。`,
      eventTitle: ev.title,
      eventDate: ev.announcementDate,
      eventUrl: ev.pdfUrl,
      targetSystem: ev.mappedSystems.join(" / "),
    });
  }
  rawCatalystDarkHorses.sort((a, b) => {
    const capScoreA = a.totalCapBillion !== null && a.totalCapBillion <= 200 ? 20 : 8;
    const capScoreB = b.totalCapBillion !== null && b.totalCapBillion <= 200 ? 20 : 8;
    return (
      capScoreB + Math.min(20, b.turnoverAmountBillion * 2) + (b.isOutside72 ? 5 : 0) -
      (capScoreA + Math.min(20, a.turnoverAmountBillion * 2) + (a.isOutside72 ? 5 : 0))
    );
  });

  // 2. 全市场资金活跃突破先锋预筛
  const rawShortTermBreakouts: FullMarketCandidate[] = allQuotes
    .filter((q) => {
      if (q.isSt || q.isSuspended || riskCodes.has(q.code)) return false;
      const is20cm = q.board === "CYB" || q.board === "KCB";
      const isOneWord = (is20cm ? q.changePct >= 19.5 : q.changePct >= 9.8) && q.amplitude <= 0.5;
      if (isOneWord) return false;
      return (
        q.turnoverAmountBillion >= 5 &&
        q.changePct >= 5 &&
        (q.turnoverRatePct ?? 0) >= 3 &&
        (q.turnoverRatePct ?? 0) <= 30
      );
    })
    .sort(
      (a, b) =>
        b.changePct * 1.5 +
        Math.min(18, b.turnoverAmountBillion) -
        (a.changePct * 1.5 + Math.min(18, a.turnoverAmountBillion))
    )
    .slice(0, 18)
    .map((q) => {
      const is20cm = q.board === "CYB" || q.board === "KCB";
      return {
        code: q.code,
        symbol: q.symbol,
        name: q.name,
        boardLabel: BOARD_FULL_LABELS[q.board],
        isOutside72: !RESEARCH_PROFILE_BY_CODE.has(q.code),
        latestPrice: q.latestPrice,
        changePct: q.changePct,
        amplitude: q.amplitude,
        turnoverAmountBillion: q.turnoverAmountBillion,
        turnoverRatePct: q.turnoverRatePct,
        floatCapBillion: q.floatCapBillion,
        totalCapBillion: q.totalCapBillion,
        peTtm: q.peTtm,
        pb: q.pb,
        signalLabel: is20cm ? "20CM 放量先锋" : "10CM 资金领涨",
        reason: `全市场动态捕捉：当日 ${q.changePct >= 0 ? "+" : ""}${q.changePct.toFixed(
          2
        )}%、振幅 ${q.amplitude.toFixed(1)}%、成交额 ${q.turnoverAmountBillion.toFixed(
          1
        )}亿、换手 ${q.turnoverRatePct !== null ? `${q.turnoverRatePct.toFixed(1)}%` : "--"}（非一字不可成交，已过近30日双源法定公告排雷）。`,
        targetSystem: is20cm ? "创业板20CM / 最强交易机会" : "最强交易机会 V1.1",
      };
    });

  // 3. 全市场中小盘低估值右侧企稳预筛
  const rawValueInflectionScreen: FullMarketCandidate[] = allQuotes
    .filter((q) => {
      if (q.isSt || q.isSuspended || riskCodes.has(q.code)) return false;
      return (
        q.totalCapBillion !== null &&
        q.totalCapBillion >= 30 &&
        q.totalCapBillion <= 180 &&
        q.peTtm !== null &&
        q.peTtm > 0 &&
        q.peTtm <= 25 &&
        q.pb !== null &&
        q.pb > 0 &&
        q.pb <= 3.5 &&
        q.turnoverAmountBillion >= 2 &&
        q.changePct >= 0.5 &&
        q.changePct <= 7
      );
    })
    .sort((a, b) => {
      const scoreA = (25 - (a.peTtm ?? 25)) * 2 + Math.min(15, a.turnoverAmountBillion * 2) + a.changePct;
      const scoreB = (25 - (b.peTtm ?? 25)) * 2 + Math.min(15, b.turnoverAmountBillion * 2) + b.changePct;
      return scoreB - scoreA;
    })
    .slice(0, 18)
    .map((q) => ({
      code: q.code,
      symbol: q.symbol,
      name: q.name,
      boardLabel: BOARD_FULL_LABELS[q.board],
      isOutside72: !RESEARCH_PROFILE_BY_CODE.has(q.code),
      latestPrice: q.latestPrice,
      changePct: q.changePct,
      amplitude: q.amplitude,
      turnoverAmountBillion: q.turnoverAmountBillion,
      turnoverRatePct: q.turnoverRatePct,
      floatCapBillion: q.floatCapBillion,
      totalCapBillion: q.totalCapBillion,
      peTtm: q.peTtm,
      pb: q.pb,
      signalLabel: "≤180亿低估值右侧企稳",
      reason: `全市场中小盘初筛：总市值 ${q.totalCapBillion?.toFixed(0)}亿、PE(TTM) ${q.peTtm?.toFixed(
        1
      )}、PB ${q.pb?.toFixed(2)}、成交额 ${q.turnoverAmountBillion.toFixed(
        1
      )}亿、当日 +${q.changePct.toFixed(2)}%（已过近30日双源法定公告排雷，建议进一步核查同花顺 ROE 与现金流）。`,
      targetSystem: "未定价价值重估 V1.1",
    }));

  // Batch 2 P0：统一 Fail-Closed——对全部进入展示池的候选标的执行逐股近 30 日双源法定公告排雷；
  // 凡命中风险（risk_vetoed）或风控源不可用（source_unavailable）一律拦截移出候选，绝不放行未核验池外股！
  const candidatePoolCodes = Array.from(
    new Set([
      ...rawCatalystDarkHorses.slice(0, 20).map((c) => c.code),
      ...rawShortTermBreakouts.map((c) => c.code),
      ...rawValueInflectionScreen.map((c) => c.code),
    ])
  );
  const candidateAudit =
    candidatePoolCodes.length > 0
      ? await auditStocksCninfoRisk(candidatePoolCodes, {
          lookbackDays: 30,
          concurrency: 6,
          timeoutMs: 5500,
          retries: 1,
          fetchImpl: options?.riskFetchImpl,
        })
      : {
          results: new Map(),
          riskCheckedAt: new Date().toISOString(),
          verifiedCount: 0,
          vetoedCount: 0,
          unavailableCount: 0,
        };

  const riskSourceErrors = [...cninfoRes.riskSourceErrors];
  for (const [code, audit] of candidateAudit.results.entries()) {
    if (audit.status === "risk_vetoed" && !riskCodes.has(code)) {
      riskCodes.add(code);
      const q = quotesByCode.get(code);
      const ev = audit.riskEvents[0];
      if (ev) {
        riskMineBlacklist.unshift({
          id: `AUDIT-${code}-${ev.announcementDate}`,
          code,
          symbol: code.split(".")[0],
          name: q?.name ?? code,
          boardLabel: q ? BOARD_FULL_LABELS[q.board] : "",
          category: "risk_mine",
          categoryLabel: `${ev.categoryLabel} [K·逐股30日排雷]`,
          title: ev.title,
          announcementDate: ev.announcementDate,
          pdfUrl: ev.pdfUrl,
          inStatic72Pool: RESEARCH_PROFILE_BY_CODE.has(code),
          latestPrice: q && !q.isSuspended ? q.latestPrice : null,
          changePct: q && !q.isSuspended ? q.changePct : null,
          totalCapBillion: q?.totalCapBillion ?? null,
          peTtm: q?.peTtm ?? null,
          pb: q?.pb ?? null,
          turnoverAmountBillion: q && !q.isSuspended ? q.turnoverAmountBillion : null,
          mappedSystems: ["全体系排雷黑名单"],
        });
      }
    }
  }
  if (candidateAudit.unavailableCount > 0) {
    riskSourceErrors.push(
      `逐股 30 日双源排雷有 ${candidateAudit.unavailableCount}/${candidatePoolCodes.length} 只候选因公告源不可用被 Fail-Closed 拦截`
    );
  }

  const isCandidateVerifiedClean = (c: FullMarketCandidate) =>
    candidateAudit.results.get(c.code.toUpperCase())?.status === "verified_clean";

  const catalystDarkHorses = rawCatalystDarkHorses
    .slice(0, 20)
    .filter(isCandidateVerifiedClean)
    .slice(0, 15);
  const shortTermBreakouts = rawShortTermBreakouts
    .filter(isCandidateVerifiedClean)
    .slice(0, 12);
  const valueInflectionScreen = rawValueInflectionScreen
    .filter(isCandidateVerifiedClean)
    .slice(0, 12);
  const static72RiskOverlap = riskMineBlacklist.filter((e) => e.inStatic72Pool);

  let finalRiskSourceStatus: "ok" | "partial_degraded" | "unavailable" = cninfoRes.riskSourceStatus;
  if (candidatePoolCodes.length > 0 && candidateAudit.unavailableCount === candidatePoolCodes.length) {
    finalRiskSourceStatus = "unavailable";
  } else if (candidateAudit.unavailableCount > 0 && finalRiskSourceStatus === "ok") {
    finalRiskSourceStatus = "partial_degraded";
  }

  const generatedAt = new Date().toISOString();
  const report: FullMarketDiscoveryReport = {
    scanDate: bj.dateStr,
    generatedAt,
    versionId: generatedAt,
    scanDurationMs: Date.now() - t0,
    dataSources: [
      "sse_szse_official_catalog:5225_stocks",
      "tencent_qt_batch_live_quotes",
      "cninfo_official_statutory_announcements",
    ],
    breadth,
    chiNextBreadth,
    cninfoRiskSourceStatus: finalRiskSourceStatus,
    cninfoRiskSourceErrors: riskSourceErrors,
    quoteCoverage: {
      quotedCount: quoteRes.quotedCount,
      catalogCount: quoteRes.catalogCount,
      coverageRatio: round4(quoteRes.coverageRatio),
      cybQuotedCount: quoteRes.cybQuotedCount,
      cybCatalogCount: quoteRes.cybCatalogCount,
      cybCoverageRatio: round4(quoteRes.cybCoverageRatio),
      failedBatchCount: quoteRes.failedBatchCount,
      totalBatches: quoteRes.totalBatches,
    },
    announcementsSummary: {
      lookbackDays,
      totalEventsCaptured: events.length,
      byCategory,
    },
    catalystDarkHorses,
    shortTermBreakouts,
    valueInflectionScreen,
    riskMineBlacklist: riskMineBlacklist.slice(0, 30),
    static72RiskOverlap,
    dataGaps: [
      `[K] 本次实采 ${quoteRes.quotedCount}/${quoteRes.catalogCount}（${(
        quoteRes.coverageRatio * 100
      ).toFixed(1)}%），创业板 ${quoteRes.cybQuotedCount}/${quoteRes.cybCatalogCount}（${(
        quoteRes.cybCoverageRatio * 100
      ).toFixed(1)}%）；北交所 30CM 暂未纳入目录。`,
      "[K/G] 全部最终展示候选均已通过近 30 日巨潮/东财双源逐股 Fail-Closed 法定公告排雷（风控源异常标的已直接移出，绝不静默放行）；尚未解析 PDF 正文金额/占营收比。",
    ],
  };

  let persistedToCloud = false;
  let persistedToLocal = false;
  let skippedPersistBecauseIncomplete = false;
  let skipPersistReason: string | null = null;

  if (options?.persist !== false) {
    // 写入前最终硬门禁：当 effectiveCount === 0 或未通过完整性校验（<85% 或 <4500 只）时，
    // 严禁写入 Supabase 主表、market_breadth_daily、versionHistory 与本地 JSON！
    const finalIntegrity = evaluateFullMarketSnapshotIntegrity(report.breadth);
    if (finalIntegrity.effectiveCount === 0 || !finalIntegrity.isComplete) {
      skippedPersistBecauseIncomplete = true;
      skipPersistReason =
        finalIntegrity.reason ??
        `有效非ST股数 ${finalIntegrity.effectiveCount}/${finalIntegrity.catalogTotal} 未达完整性门槛，拒绝落库`;
      console.warn(
        `[full-market-scanner] 写入门禁拦截：${skipPersistReason}，已跳过 Supabase 主表与 versionHistory 持久化`
      );
    } else {
      // 保留同日历史快照版本（最多 5 版），存入 payload_json.versionHistory（剔除任何 0 只或残缺历史版）
      const cleanCurrent = stripVersionHistory(report);
      const existingRaw = await readRawDiscoverySnapshot(report.scanDate, {
        includeZeroDirty: false,
      }).catch(() => null);
      const priorVersions: Array<Omit<FullMarketDiscoveryReport, "versionHistory">> = [];
      if (existingRaw?.report) {
        const existingList =
          Array.isArray(existingRaw.report.versionHistory) &&
          existingRaw.report.versionHistory.length > 0
            ? existingRaw.report.versionHistory
            : [stripVersionHistory(existingRaw.report)];
        for (const v of existingList) {
          const vid = v.versionId || v.generatedAt;
          if (!vid || vid === cleanCurrent.versionId) continue;
          const vIntegrity = evaluateFullMarketSnapshotIntegrity(v.breadth);
          if (vIntegrity.effectiveCount === 0 || !vIntegrity.isComplete) continue;
          priorVersions.push(stripVersionHistory({ ...v, versionId: vid }));
        }
      }
      const payloadToStore: FullMarketDiscoveryReport = {
        ...cleanCurrent,
        versionHistory: [cleanCurrent, ...priorVersions].slice(0, MAX_VERSIONS_PER_DATE),
      };

      const upsertFn =
        options?.supabaseUpsertImpl ??
        (isSupabaseServerPersistenceConfigured()
          ? (table: string, row: Record<string, unknown>, onConflict: string) =>
              supabaseRestUpsert(table, row, onConflict)
          : null);

      if (upsertFn) {
        const [okSnap] = await Promise.all([
          upsertFn(
            "market_discovery_snapshots",
            {
              scan_date: report.scanDate,
              total_scanned: breadth.totalActiveNonSt,
              limit_up_count: breadth.limitUpCount,
              limit_down_count: breadth.limitDownCount,
              blown_board_rate_pct: breadth.blownBoardRatePct,
              total_turnover_billion: breadth.totalTurnoverBillion,
              market_stage: breadth.stage,
              circuit_breaker_triggered: breadth.circuitBreakerTriggered,
              announcements_count: events.length,
              payload_json: payloadToStore,
              saved_at: report.generatedAt,
              updated_at: report.generatedAt,
            },
            "scan_date"
          ),
          // 同步写入 Milestone 3 每日 1 行宽度与熔断结构化日志表 market_breadth_daily
          upsertFn(
            "market_breadth_daily",
            {
              scan_date: report.scanDate,
              total_stocks: breadth.totalActiveNonSt,
              up_count: breadth.upCount,
              down_count: breadth.downCount,
              up_ratio: round4(breadth.upRatioPct / 100),
              median_return: round4(breadth.medianReturnPct / 100),
              limit_up_count: breadth.limitUpCount,
              limit_down_count: breadth.limitDownCount,
              blown_board_count: breadth.blownBoardCount,
              blown_board_rate:
                breadth.blownBoardRatePct !== null
                  ? round4(breadth.blownBoardRatePct / 100)
                  : null,
              big_loss_count: breadth.bigLossCount,
              big_loss_rate: round4(breadth.bigLossRatePct / 100),
              total_turnover_yi: breadth.totalTurnoverBillion,
              market_stage: breadth.stage,
              circuit_breaker_level: breadth.circuitBreakerLevel,
              breaker_reason: breadth.breakerReason,
              updated_at: report.generatedAt,
            },
            "scan_date"
          ),
        ]);
        persistedToCloud = okSnap;
      }

      try {
        const targetPath = path.join(DISCOVERY_DIR, `${report.scanDate}.json`);
        if (options?.writeLocalImpl) {
          await options.writeLocalImpl(targetPath, JSON.stringify(payloadToStore, null, 2));
        } else {
          await mkdir(DISCOVERY_DIR, { recursive: true });
          await writeFile(targetPath, JSON.stringify(payloadToStore, null, 2), "utf-8");
        }
        persistedToLocal = true;
      } catch (err) {
        if (!persistedToCloud) {
          console.error(
            `[full-market-scanner] 全市场快照云端与本地双写均失败 (${report.scanDate}):`,
            err instanceof Error ? err.message : String(err)
          );
        }
      }
    }
  }

  return {
    ...stripVersionHistory(report),
    storageBackend: persistedToCloud
      ? "supabase"
      : persistedToLocal
      ? "local_json"
      : "none",
    persistedToCloud,
    persistedToLocal,
    skippedPersistBecauseIncomplete,
    skipPersistReason,
  };
}

export interface ExternalRadarSeedCandidate {
  code: string;
  symbol: string;
  name: string;
  radarType: "catalyst_dark_horse" | "short_term_breakout" | "value_inflection";
  radarLabel: string;
  reason: string;
  eventTitle?: string;
  eventDate?: string;
  eventUrl?: string;
  targetSystem: string;
}

/**
 * 从全市场雷达报告中提取去重后的「72股池外」动态候选标的（上限默认 24 只，与 72 核心池合计 <= 96，单批适配同花顺 <=100 上限），
 * 供四大选股引擎同台打分并与核心池做样本外 A/B 对照。
 */
export function extractExternalRadarSeedCandidates(
  report: FullMarketDiscoveryReport | null | undefined,
  maxCount = 24
): ExternalRadarSeedCandidate[] {
  if (!report) return [];
  const riskCodes = new Set((report.riskMineBlacklist ?? []).map((e) => e.code.toUpperCase()));
  const seen = new Set<string>();
  const out: ExternalRadarSeedCandidate[] = [];

  const pushList = (
    items: FullMarketCandidate[],
    radarType: ExternalRadarSeedCandidate["radarType"],
    quota: number
  ) => {
    let added = 0;
    for (const it of items) {
      if (added >= quota || out.length >= maxCount) break;
      const code = it.code.toUpperCase();
      if (!it.isOutside72 || RESEARCH_PROFILE_BY_CODE.has(code)) continue;
      if (seen.has(code) || riskCodes.has(code)) continue;
      seen.add(code);
      out.push({
        code,
        symbol: it.symbol,
        name: it.name,
        radarType,
        radarLabel: it.signalLabel,
        reason: it.reason,
        eventTitle: it.eventTitle,
        eventDate: it.eventDate,
        eventUrl: it.eventUrl,
        targetSystem: it.targetSystem,
      });
      added += 1;
    }
  };

  // 均衡分配三路池外雷达配额（催化暗马 10 + 低估值拐点 8 + 异动突破 6 = 24）
  pushList(report.catalystDarkHorses ?? [], "catalyst_dark_horse", 10);
  pushList(report.valueInflectionScreen ?? [], "value_inflection", 8);
  pushList(report.shortTermBreakouts ?? [], "short_term_breakout", 6);
  // 若有余量，再补齐剩余池外标的
  pushList(report.catalystDarkHorses ?? [], "catalyst_dark_horse", maxCount);
  pushList(report.valueInflectionScreen ?? [], "value_inflection", maxCount);
  pushList(report.shortTermBreakouts ?? [], "short_term_breakout", maxCount);

  return out;
}

function stripVersionHistory(
  report: FullMarketDiscoveryReport
): Omit<FullMarketDiscoveryReport, "versionHistory"> {
  const { versionHistory: _unused, ...rest } = report;
  void _unused;
  return {
    ...rest,
    versionId: rest.versionId || rest.generatedAt,
  };
}

function normalizeLoadedReport(report: FullMarketDiscoveryReport): FullMarketDiscoveryReport {
  const clean = stripVersionHistory(report);
  const b = clean.breadth;
  if (!b) return clean;
  // 兼容兜底：历史遗留的 0 只快照禁止再显示「冰点期 / 0%–10%」，统一矫正为「数据不可用（盘前未开盘或行情异常）」
  if ((b.totalActiveNonSt ?? 0) === 0) {
    return {
      ...clean,
      breadth: {
        ...b,
        totalActiveNonSt: 0,
        stage: BREADTH_DATA_UNAVAILABLE_STAGE,
        maxPositionLabel: BREADTH_DATA_UNAVAILABLE_STAGE,
        maxPositionPct: 0,
        circuitBreakerLevel: 0,
        circuitBreakerTriggered: false,
        circuitBreakerReasons: [],
        breakerReason:
          "有效活跃非ST样本为 0（盘前未开盘或行情接口异常），禁止参与情绪周期与熔断判定",
      },
    };
  }
  const level: 0 | 1 | 2 =
    b.circuitBreakerLevel === 0 || b.circuitBreakerLevel === 1 || b.circuitBreakerLevel === 2
      ? b.circuitBreakerLevel
      : b.circuitBreakerTriggered
      ? 2
      : b.limitDownCount >= 8 || b.upRatioPct < 30
      ? 1
      : 0;
  return {
    ...clean,
    breadth: {
      ...b,
      medianReturnPct: typeof b.medianReturnPct === "number" ? b.medianReturnPct : 0,
      circuitBreakerLevel: level,
      breakerReason:
        b.breakerReason ||
        (b.circuitBreakerReasons?.length > 0
          ? b.circuitBreakerReasons.join("；")
          : `全市场 ${b.totalActiveNonSt} 股宽度状态「${b.stage}」`),
    },
  };
}

function isNonEmptyDiscoveryReport(
  report: Pick<FullMarketDiscoveryReport, "breadth"> | null | undefined
): boolean {
  const activeCount = report?.breadth?.totalActiveNonSt;
  return typeof activeCount === "number" && Number.isFinite(activeCount) && activeCount > 0;
}

/**
 * 过滤掉 effectiveCount === 0 的脏快照版本（供版本列表与默认读取共用）。
 */
export function filterValidDiscoveryVersions(
  entries: Array<Omit<FullMarketDiscoveryReport, "versionHistory">>
): Array<Omit<FullMarketDiscoveryReport, "versionHistory">> {
  return entries.filter((v) => isNonEmptyDiscoveryReport(v));
}

function toVersionMeta(
  entry: Omit<FullMarketDiscoveryReport, "versionHistory">
): FullMarketSnapshotVersionMeta {
  return {
    versionId: entry.versionId || entry.generatedAt,
    scanDate: entry.scanDate,
    generatedAt: entry.generatedAt,
    marketStage: entry.breadth?.stage ?? "未知",
    totalScanned: entry.breadth?.totalActiveNonSt ?? 0,
    limitUpCount: entry.breadth?.limitUpCount ?? 0,
    limitDownCount: entry.breadth?.limitDownCount ?? 0,
    catalystCount: entry.catalystDarkHorses?.length ?? 0,
    riskCount: entry.riskMineBlacklist?.length ?? 0,
  };
}

async function readRawDiscoverySnapshot(
  dateStr?: string,
  options?: { maxDate?: string; includeZeroDirty?: boolean }
): Promise<{ report: FullMarketDiscoveryReport; backend: PersistenceBackend } | null> {
  const validDate = dateStr && /^\d{4}-\d{2}-\d{2}$/.test(dateStr) ? dateStr : undefined;
  const maxDate =
    options?.maxDate && /^\d{4}-\d{2}-\d{2}$/.test(options.maxDate)
      ? options.maxDate
      : undefined;
  const skipZero = options?.includeZeroDirty !== true;

  if (isSupabaseServerPersistenceConfigured()) {
    const filters: string[] = [];
    if (validDate) {
      filters.push(`scan_date=eq.${encodeURIComponent(validDate)}`);
    } else if (maxDate) {
      filters.push(`scan_date=lte.${encodeURIComponent(maxDate)}`);
    }
    if (skipZero) {
      // 自动跳过历史 0 只脏快照（如 2026-12-29 09:11 空快照）
      filters.push("total_scanned=gt.0");
    }
    const query = `select=scan_date,payload_json&${
      filters.length > 0 ? `${filters.join("&")}&` : ""
    }order=scan_date.desc&limit=5`;
    const rows = await supabaseRestSelect<SupabaseDiscoveryRow>(
      "market_discovery_snapshots",
      query
    );
    if (rows && rows.length > 0) {
      for (const row of rows) {
        if (!row.payload_json) continue;
        if (skipZero && !isNonEmptyDiscoveryReport(row.payload_json)) {
          const histValid = Array.isArray(row.payload_json.versionHistory)
            ? filterValidDiscoveryVersions(row.payload_json.versionHistory)
            : [];
          if (histValid.length === 0) continue;
        }
        return { report: row.payload_json, backend: "supabase" };
      }
    }
  }

  // 本地 JSON 降级：指定日期读对应文件；未指定日期则按文件名降序跳过 0 只脏快照并满足 maxDate 约束
  try {
    const candidateFiles: string[] = [];
    if (validDate) {
      candidateFiles.push(`${validDate}.json`);
    } else {
      const files = await readdir(DISCOVERY_DIR);
      const dateFiles = files
        .filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f))
        .filter((f) => !maxDate || f.slice(0, 10) <= maxDate)
        .sort((a, b) => (a < b ? 1 : -1));
      candidateFiles.push(...dateFiles.slice(0, 10));
    }

    for (const file of candidateFiles) {
      try {
        const raw = await readFile(path.join(DISCOVERY_DIR, file), "utf-8");
        const parsed = JSON.parse(raw) as FullMarketDiscoveryReport;
        if (skipZero && !isNonEmptyDiscoveryReport(parsed)) {
          const histValid = Array.isArray(parsed.versionHistory)
            ? filterValidDiscoveryVersions(parsed.versionHistory)
            : [];
          if (histValid.length === 0) continue;
        }
        return { report: parsed, backend: "local_json" };
      } catch {
        continue;
      }
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * 列出所有已归档的全市场雷达历史快照摘要（仅拉取元数据列，自动过滤 effectiveCount === 0 的脏快照）。
 */
export async function listFullMarketDiscoverySnapshots(
  limit = 90
): Promise<FullMarketSnapshotSummary[]> {
  const byDate = new Map<string, FullMarketSnapshotSummary>();

  if (isSupabaseServerPersistenceConfigured()) {
    const rows = await supabaseRestSelect<SupabaseDiscoveryMetaRow>(
      "market_discovery_snapshots",
      `select=scan_date,total_scanned,limit_up_count,limit_down_count,total_turnover_billion,market_stage,circuit_breaker_triggered,announcements_count,saved_at,updated_at&total_scanned=gt.0&order=scan_date.desc&limit=${Math.max(
        1,
        Math.min(180, limit)
      )}`
    );
    if (rows) {
      for (const r of rows) {
        const totalScanned = Number(r.total_scanned ?? 0);
        if (!r.scan_date || totalScanned <= 0) continue;
        byDate.set(r.scan_date, {
          scanDate: r.scan_date,
          savedAt: r.updated_at || r.saved_at || `${r.scan_date}T00:00:00Z`,
          totalScanned,
          limitUpCount: Number(r.limit_up_count ?? 0),
          limitDownCount: Number(r.limit_down_count ?? 0),
          totalTurnoverBillion:
            r.total_turnover_billion !== null && r.total_turnover_billion !== undefined
              ? Number(r.total_turnover_billion)
              : null,
          marketStage: r.market_stage || "未知",
          circuitBreakerTriggered: Boolean(r.circuit_breaker_triggered),
          announcementsCount: Number(r.announcements_count ?? 0),
          storageBackend: "supabase",
        });
      }
    }
  }

  try {
    const files = await readdir(DISCOVERY_DIR);
    const dateFiles = files
      .filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f))
      .sort((a, b) => (a < b ? 1 : -1))
      .slice(0, limit);
    for (const file of dateFiles) {
      const scanDate = file.slice(0, 10);
      if (byDate.has(scanDate)) continue;
      try {
        const raw = await readFile(path.join(DISCOVERY_DIR, file), "utf-8");
        const parsed = JSON.parse(raw) as FullMarketDiscoveryReport;
        const totalScanned = parsed.breadth?.totalActiveNonSt ?? 0;
        if (totalScanned <= 0) continue;
        byDate.set(scanDate, {
          scanDate,
          savedAt: parsed.generatedAt || `${scanDate}T00:00:00Z`,
          totalScanned,
          limitUpCount: parsed.breadth?.limitUpCount ?? 0,
          limitDownCount: parsed.breadth?.limitDownCount ?? 0,
          totalTurnoverBillion: parsed.breadth?.totalTurnoverBillion ?? null,
          marketStage: parsed.breadth?.stage ?? "未知",
          circuitBreakerTriggered: Boolean(parsed.breadth?.circuitBreakerTriggered),
          announcementsCount: parsed.announcementsSummary?.totalEventsCaptured ?? 0,
          storageBackend: "local_json",
        });
      } catch {
        // 忽略损坏的单个本地缓存文件
      }
    }
  } catch {
    // 本地目录尚不存在时忽略
  }

  return Array.from(byDate.values())
    .sort((a, b) => (a.scanDate < b.scanDate ? 1 : -1))
    .slice(0, limit);
}

/**
 * 读取指定日期（或最新有效日期）与指定历史版本的全市场雷达快照，
 * 自动过滤 effectiveCount === 0 的脏快照，支持交易日盘前（00:00–09:30）回退至上一交易日完整收盘快照。
 */
export async function readFullMarketDiscoveryWithVersions(options?: {
  dateStr?: string;
  versionId?: string;
  maxDate?: string;
}): Promise<{
  report: FullMarketDiscoveryReport | null;
  versionsForDate: FullMarketSnapshotVersionMeta[];
  availableDates: FullMarketSnapshotSummary[];
}> {
  const [rawRes, availableDates] = await Promise.all([
    readRawDiscoverySnapshot(options?.dateStr, { maxDate: options?.maxDate }),
    listFullMarketDiscoverySnapshots(90),
  ]);

  if (!rawRes) {
    return { report: null, versionsForDate: [], availableDates };
  }

  const rawReport = rawRes.report;
  const rawListAll: Array<Omit<FullMarketDiscoveryReport, "versionHistory">> =
    Array.isArray(rawReport.versionHistory) && rawReport.versionHistory.length > 0
      ? rawReport.versionHistory.map((v) => stripVersionHistory(v))
      : [stripVersionHistory(rawReport)];

  // 严格过滤掉 effectiveCount === 0 的历史脏版本
  const validList = filterValidDiscoveryVersions(rawListAll);
  if (validList.length === 0) {
    return { report: null, versionsForDate: [], availableDates };
  }

  const versionsForDate = validList
    .map((v) => toVersionMeta(v))
    .sort((a, b) => (a.generatedAt < b.generatedAt ? 1 : -1));

  const targetVersionId = options?.versionId?.trim();
  const chosenEntry = targetVersionId
    ? validList.find((v) => (v.versionId || v.generatedAt) === targetVersionId) ?? validList[0]
    : validList[0];

  const normalized = normalizeLoadedReport(chosenEntry);
  return {
    report: {
      ...normalized,
      storageBackend: rawRes.backend,
      persistedToCloud: rawRes.backend === "supabase",
      persistedToLocal: rawRes.backend === "local_json",
    },
    versionsForDate,
    availableDates,
  };
}

export async function readLatestFullMarketDiscovery(
  dateStr?: string,
  options?: { maxDate?: string }
): Promise<FullMarketDiscoveryReport | null> {
  const rawRes = await readRawDiscoverySnapshot(dateStr, { maxDate: options?.maxDate });
  if (!rawRes) return null;
  const validList = Array.isArray(rawRes.report.versionHistory) && rawRes.report.versionHistory.length > 0
    ? filterValidDiscoveryVersions(rawRes.report.versionHistory.map((v) => stripVersionHistory(v)))
    : isNonEmptyDiscoveryReport(rawRes.report)
    ? [stripVersionHistory(rawRes.report)]
    : [];
  if (validList.length === 0) return null;
  const normalized = normalizeLoadedReport(validList[0]);
  return {
    ...normalized,
    storageBackend: rawRes.backend,
    persistedToCloud: rawRes.backend === "supabase",
    persistedToLocal: rawRes.backend === "local_json",
  };
}
