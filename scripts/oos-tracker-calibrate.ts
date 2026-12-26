#!/usr/bin/env node
/**
 * 晴盘 · 样本外实盘追踪、扣费净收益（Net EV）与策略自动淘汰可执行脚本
 *
 * 运行方式（Windows PowerShell 5.1）：
 *   1. 默认干跑（推荐，仅打印审计表并输出 JSON/Markdown 报告至 .tmp/）：
 *      node --import ./tests/alias-loader.mjs scripts/oos-tracker-calibrate.ts --dry-run --days=30
 *      或通过 npm：
 *      npm.cmd run oos:calibrate -- --days=30
 *   2. 指定起始日期与建仓口径（开盘价 / 日内均价）：
 *      node --import ./tests/alias-loader.mjs scripts/oos-tracker-calibrate.ts --since=2026-11-01 --entry-mode=open
 *      node --import ./tests/alias-loader.mjs scripts/oos-tracker-calibrate.ts --since=2026-11-01 --entry-mode=vwap
 *   3. 正式提交写回 Supabase（需先审阅并执行 supabase/migrations/20261226_create_oos_calibration_tables.sql）：
 *      node --import ./tests/alias-loader.mjs scripts/oos-tracker-calibrate.ts --since=2026-11-01 --commit
 *
 * 红线声明：
 *   - 严禁 Mock 数据与前/后复权价格：仅拉取交易所真实「不复权」日线行情（优先同花顺官方 adjust=none，缺失回退腾讯 bfq）；
 *   - 严禁静默忽略停牌/退市/缺失数据：一律显式标记 BUY_BLOCKED / UNTRADABLE / DATA_MISSING；
 *   - 默认 --dry-run，绝不覆盖生产配置或破坏已有 Supabase 表结构。
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  FUYAO_DEFAULT_BASE_URL,
  FUYAO_HISTORICAL_BATCH_PATH,
  readThsServerConfig,
  validateSafeExternalUrlWithDns,
} from "@/lib/data/ths-config";
import {
  ALL_STRATEGY_IDS,
  buildOosCalibrationReport,
  DEFAULT_AUTO_ELIMINATION_CONFIG,
  DEFAULT_TRADING_FRICTION_CONFIG,
  formatCalibrationAuditMarkdown,
  type CalibratorConfig,
  type CommissionCalcMode,
  type DailyScanSnapshotDbRow,
  type EntryPriceMode,
  type ExitDeferPolicy,
  type OosCalibrationReport,
  type PrimaryEvalHorizon,
  type SnapshotSlot,
  type UnadjustedDailyBar,
} from "@/lib/research/oos-calibrate-engine";
import {
  getSupabaseServerConfig,
  supabaseRestSelectAll,
  supabaseRestUpsert,
} from "@/lib/supabase/server";
import { getBeijingDateStr, getBeijingOffsetDateStr } from "@/lib/time/beijing";

// ============================================================================
// 一、顶部可配置常量（方便直接调整摩擦成本、重合度告警与淘汰阈值）
// ============================================================================

/**
 * 交易摩擦参数常量：
 * - 佣金：双边各 0.00025（万分之二点五），默认按单笔模拟建仓 ¥50,000 折算最低 5 元佣金（>= ¥20,000 时等价万 2.5）；
 *   如需纯按比例忽略最低 5 元限制，可通过 CLI 传 --commission-mode=proportional。
 * - 印花税：卖出单边 0.0005（千分之零点五，2023-08 减半现行标准）。
 * - 滑点：双边各 0.0015（千分之一点五），可传 --liquidity-slippage 启用按 T0 日成交额分级微调。
 */
const SCRIPT_FRICTION_CONFIG = {
  ...DEFAULT_TRADING_FRICTION_CONFIG,
  commissionRateEachSide: 0.00025,
  commissionMinYuan: 5,
  commissionMode: "min_5_yuan" as CommissionCalcMode,
  simulatedOrderNotionalYuan: 50_000,
  stampDutySellRate: 0.0005,
  slippageRateEachSide: 0.0015,
};

const SCRIPT_ELIMINATION_CONFIG = {
  ...DEFAULT_AUTO_ELIMINATION_CONFIG,
  activeMinSamples: 15,
  disabledMinSamples: 20,
  watchNetEvFloor: -0.003, // -0.3%
  highOverlapThreshold: 0.6, // > 60% 触发 HIGH_OVERLAP_WARNING
};

const PROJECT_ROOT = process.cwd();
const TMP_OUTPUT_DIR = path.join(PROJECT_ROOT, ".tmp");
const UPSERT_CHUNK_SIZE = 200;

// ============================================================================
// 二、环境变量加载与 CLI 参数解析
// ============================================================================

interface CliOptions {
  since: string;
  until: string;
  days: number;
  slotPolicy: "primary" | SnapshotSlot | "all";
  entryMode: EntryPriceMode;
  evalHorizon: PrimaryEvalHorizon;
  exitDeferPolicy: ExitDeferPolicy;
  commissionMode: CommissionCalcMode;
  notionalYuan: number;
  liquiditySlippage: boolean;
  includeWatch: boolean;
  dryRun: boolean;
  commit: boolean;
  showHelp: boolean;
}

async function loadDotEnvLocal(): Promise<void> {
  const envPath = path.join(PROJECT_ROOT, ".env.local");
  try {
    const raw = await readFile(envPath, "utf-8");
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const idx = trimmed.indexOf("=");
      if (idx <= 0) continue;
      const key = trimmed.slice(0, idx).trim();
      let val = trimmed.slice(idx + 1).trim();
      if (
        (val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))
      ) {
        val = val.slice(1, -1);
      }
      if (!process.env[key] && val) {
        process.env[key] = val;
      }
    }
  } catch {
    // 无 .env.local 时直接使用进程环境变量
  }
}

function printUsage(): void {
  console.log(`
晴盘 · 样本外实盘追踪、扣费净收益（Net EV）与策略自动淘汰脚本

用法：
  node --import ./tests/alias-loader.mjs scripts/oos-tracker-calibrate.ts [选项]

主要选项：
  --since=YYYY-MM-DD            指定扫描快照起始日期（优先级高于 --days）
  --until=YYYY-MM-DD            指定扫描快照截止日期（默认北京时间今天）
  --days=N                      回看自然天数（默认 30，当未传 --since 时生效）
  --slot=POLICY                 同日多槽位选取：primary（默认 21:00>18:00>manual）| 21:00 | 18:00 | manual | all
  --entry-mode=MODE             建仓基准价：open（默认 T+1 开盘价）| vwap（T+1 日内成交均价）
  --eval-horizon=HORIZON        策略主考核持有窗口：t5（默认 T+5 顺延平仓）| t1（T+1 收盘参考）
  --exit-defer=POLICY           T+5 退出顺延规则：limit_or_suspended（默认涨跌停/停牌顺延）| limit_down_or_suspended（仅跌停/停牌顺延）
  --commission-mode=MODE        佣金口径：min_5_yuan（默认含最低5元）| proportional（纯比例万2.5）
  --notional=AMOUNT             单笔模拟建仓金额（元，默认 50000，仅 min_5_yuan 模式生效）
  --liquidity-slippage          启用按 T0 日成交额分级微调滑点（>=10亿 0.10% / 3-10亿 0.15% / <3亿 0.22%）
  --include-watch               同时展开熔断拦截下的观察候选（watchItems）
  --dry-run                     干跑模式（默认开启，仅打印审计表并写入 .tmp/，不写库）
  --commit                      将审计明细与策略指标写回 Supabase（oos_trade_records / oos_strategy_metrics）
  --help, -h                    显示本帮助信息
`);
}

function parseCliArgs(argv: string[]): CliOptions {
  const todayBj = getBeijingDateStr();
  let sinceArg: string | null = null;
  let untilArg = todayBj;
  let days = 30;
  let slotPolicy: "primary" | SnapshotSlot | "all" = "primary";
  let entryMode: EntryPriceMode = "open";
  let evalHorizon: PrimaryEvalHorizon = "t5";
  let exitDeferPolicy: ExitDeferPolicy = "limit_or_suspended";
  let commissionMode: CommissionCalcMode = SCRIPT_FRICTION_CONFIG.commissionMode;
  let notionalYuan = SCRIPT_FRICTION_CONFIG.simulatedOrderNotionalYuan;
  let liquiditySlippage = false;
  let includeWatch = false;
  let explicitDryRun = false;
  let explicitCommit = false;
  let showHelp = false;

  for (const arg of argv) {
    if (arg === "--help" || arg === "-h") {
      showHelp = true;
    } else if (arg === "--dry-run") {
      explicitDryRun = true;
    } else if (arg === "--commit") {
      explicitCommit = true;
    } else if (arg === "--include-watch") {
      includeWatch = true;
    } else if (arg === "--liquidity-slippage") {
      liquiditySlippage = true;
    } else if (arg.startsWith("--since=")) {
      const val = arg.slice("--since=".length).trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(val)) {
        throw new Error(`无效 --since 日期格式：${val}，请使用 YYYY-MM-DD`);
      }
      sinceArg = val;
    } else if (arg.startsWith("--until=")) {
      const val = arg.slice("--until=".length).trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(val)) {
        throw new Error(`无效 --until 日期格式：${val}，请使用 YYYY-MM-DD`);
      }
      untilArg = val;
    } else if (arg.startsWith("--days=")) {
      const num = Number(arg.slice("--days=".length).trim());
      if (!Number.isInteger(num) || num < 1 || num > 3650) {
        throw new Error(`无效 --days 参数：${arg}，需为 1~3650 之间的整数`);
      }
      days = num;
    } else if (arg.startsWith("--slot=")) {
      const val = arg.slice("--slot=".length).trim();
      if (!["primary", "21:00", "18:00", "manual", "all"].includes(val)) {
        throw new Error(`无效 --slot 参数：${val}`);
      }
      slotPolicy = val as CliOptions["slotPolicy"];
    } else if (arg.startsWith("--entry-mode=")) {
      const val = arg.slice("--entry-mode=".length).trim().toLowerCase();
      if (val !== "open" && val !== "vwap") {
        throw new Error(`无效 --entry-mode 参数：${val}（仅支持 open 或 vwap）`);
      }
      entryMode = val;
    } else if (arg.startsWith("--eval-horizon=")) {
      const val = arg.slice("--eval-horizon=".length).trim().toLowerCase();
      if (val !== "t5" && val !== "t1") {
        throw new Error(`无效 --eval-horizon 参数：${val}（仅支持 t5 或 t1）`);
      }
      evalHorizon = val;
    } else if (arg.startsWith("--exit-defer=")) {
      const val = arg.slice("--exit-defer=".length).trim().toLowerCase();
      if (val !== "limit_or_suspended" && val !== "limit_down_or_suspended") {
        throw new Error(`无效 --exit-defer 参数：${val}`);
      }
      exitDeferPolicy = val;
    } else if (arg.startsWith("--commission-mode=")) {
      const val = arg.slice("--commission-mode=".length).trim().toLowerCase();
      if (val !== "min_5_yuan" && val !== "proportional") {
        throw new Error(`无效 --commission-mode 参数：${val}`);
      }
      commissionMode = val;
    } else if (arg.startsWith("--notional=")) {
      const num = Number(arg.slice("--notional=".length).trim());
      if (!Number.isFinite(num) || num < 1000) {
        throw new Error(`无效 --notional 参数：${arg}（需 >= 1000 元）`);
      }
      notionalYuan = num;
    } else if (arg.startsWith("--")) {
      throw new Error(`未知命令行参数：${arg}（请运行 --help 查看支持的参数）`);
    }
  }

  const since = sinceArg ?? getBeijingOffsetDateStr(-days);
  // 若同时传入 --dry-run 与 --commit，以 --dry-run 安全优先
  const dryRun = explicitDryRun || !explicitCommit;

  return {
    since,
    until: untilArg,
    days,
    slotPolicy,
    entryMode,
    evalHorizon,
    exitDeferPolicy,
    commissionMode,
    notionalYuan,
    liquiditySlippage,
    includeWatch,
    dryRun,
    commit: !dryRun && explicitCommit,
    showHelp,
  };
}

// ============================================================================
// 三、真实「不复权」日线行情拉取（优先同花顺官方 adjust=none，缺省回退腾讯 bfq）
// ============================================================================

function toBeijingDateFromMs(ms: number): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(ms));
}

function chunkArray<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

function computeRequiredBarCount(minDate: string): number {
  const startMs = Date.parse(`${minDate}T00:00:00+08:00`);
  if (!Number.isFinite(startMs)) return 90;
  const calendarDays = Math.max(15, Math.ceil((Date.now() - startMs) / 86_400_000));
  // 留出 25 个交易日余量以覆盖前收盘与顺延窗口，上限 320 根日 K
  return Math.min(320, Math.max(45, calendarDays + 25));
}

/**
 * 拉取上证指数（sh000001）不复权日线，构建交易所权威真实开市交易日历。
 * 用于精准区分「交易所未开盘」与「交易所已开盘但个股停牌/退市」。
 */
async function fetchMarketTradingCalendarDates(minScanDate: string): Promise<string[]> {
  const barCount = computeRequiredBarCount(minScanDate);
  const url = `https://proxy.finance.qq.com/ifzqgtimg/appstock/app/newfqkline/get?param=sh000001,day,,,${barCount},bfq`;
  const res = await fetch(url, {
    headers: { "User-Agent": "Mozilla/5.0" },
    cache: "no-store",
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) {
    throw new Error(`拉取上证指数基准交易日历失败（HTTP ${res.status}）`);
  }
  const json = (await res.json()) as {
    data?: Record<string, { day?: unknown[][] }>;
  };
  const rows = json.data?.sh000001?.day ?? [];
  const dates: string[] = [];
  for (const r of rows) {
    if (!Array.isArray(r) || r.length < 3) continue;
    const d = String(r[0]).slice(0, 10);
    if (/^\d{4}-\d{2}-\d{2}$/.test(d)) {
      dates.push(d);
    }
  }
  return Array.from(new Set(dates)).sort();
}

/**
 * 源 1（主源）：同花顺 Hithink Financial API 批量不复权日线（adjust=none）。
 * 10 只/批、2 批并发，严格通过 SSRF/白名单校验；绝不拉取 forward/backward 复权数据。
 */
async function fetchHithinkUnadjustedBatch(
  symbols: string[],
  minScanDate: string
): Promise<{ barsBySymbol: Map<string, UnadjustedDailyBar[]>; warnings: string[] }> {
  const barsBySymbol = new Map<string, UnadjustedDailyBar[]>();
  const warnings: string[] = [];
  const thsCfg = readThsServerConfig();

  if (!thsCfg.apiToken || symbols.length === 0) {
    return { barsBySymbol, warnings };
  }

  const baseUrl = thsCfg.baseUrl || FUYAO_DEFAULT_BASE_URL;
  const check = await validateSafeExternalUrlWithDns(
    `${baseUrl}${FUYAO_HISTORICAL_BATCH_PATH}`,
    {
      allowedPatterns: thsCfg.allowedHostPatterns,
      enforceAllowlist: !thsCfg.allowCustomHost,
    }
  );
  if (!check.ok) {
    warnings.push(`同花顺接口域名安全校验未通过（${check.reason}），自动回退腾讯不复权日线。`);
    return { barsBySymbol, warnings };
  }

  const minMs = Date.parse(`${minScanDate}T00:00:00+08:00`);
  const startMs = Number.isFinite(minMs)
    ? minMs - 15 * 86_400_000
    : Date.now() - 60 * 86_400_000;
  // 同花顺 fuyao 接口严禁传未来时间戳（会返回 code=5003），严格截断至当前时刻
  const endMs = Date.now();

  const batches = chunkArray(symbols, 10);
  let rateLimitedHit = false;

  for (const pair of chunkArray(batches, 2)) {
    if (rateLimitedHit) break;
    await Promise.all(
      pair.map(async (batch) => {
        try {
          const url = new URL(check.url.toString());
          url.searchParams.set("thscodes", batch.join(","));
          url.searchParams.set("interval", "1d");
          url.searchParams.set("start", String(startMs));
          url.searchParams.set("end", String(endMs));
          url.searchParams.set("adjust", "none"); // 严格不复权！

          const res = await fetch(url.toString(), {
            method: "GET",
            headers: {
              Accept: "application/json",
              "X-api-key": thsCfg.apiToken,
            },
            redirect: "error",
            cache: "no-store",
            signal: AbortSignal.timeout(thsCfg.timeoutMs),
          });
          if (res.status === 429) {
            rateLimitedHit = true;
            return;
          }
          if (!res.ok) return;

          const json = (await res.json()) as {
            code?: number;
            message?: string;
            data?: {
              adjust?: string;
              item?: Array<{
                thscode?: string;
                item?: Array<{
                  date_ms?: number;
                  open_price?: number | null;
                  high_price?: number | null;
                  low_price?: number | null;
                  close_price?: number | null;
                  volume?: number | null;
                  turnover?: number | null;
                }>;
              }>;
            };
          };

          if (json.code === 4001) {
            rateLimitedHit = true;
            return;
          }
          if (json.code !== 0 || !json.data?.item) return;

          for (const grp of json.data.item) {
            const sym = String(grp.thscode ?? "").trim().toUpperCase();
            if (!sym) continue;
            const parsedBars: UnadjustedDailyBar[] = [];
            for (const b of grp.item ?? []) {
              if (typeof b.date_ms !== "number" || !Number.isFinite(b.date_ms)) continue;
              const date = toBeijingDateFromMs(b.date_ms);
              const open = Number(b.open_price);
              const high = Number(b.high_price);
              const low = Number(b.low_price);
              const close = Number(b.close_price);
              const volume = Number(b.volume ?? 0);
              const turnover =
                b.turnover !== null && b.turnover !== undefined && Number.isFinite(Number(b.turnover))
                  ? Number(b.turnover)
                  : null;
              if (
                /^\d{4}-\d{2}-\d{2}$/.test(date) &&
                Number.isFinite(open) &&
                Number.isFinite(high) &&
                Number.isFinite(low) &&
                Number.isFinite(close)
              ) {
                parsedBars.push({
                  date,
                  open,
                  high,
                  low,
                  close,
                  volume: Number.isFinite(volume) ? volume : 0,
                  turnover,
                  source: "hithink_fuyao",
                });
              }
            }
            if (parsedBars.length > 0) {
              barsBySymbol.set(sym, parsedBars);
            }
          }
        } catch {
          // 单批异常交给腾讯不复权备源补齐
        }
      })
    );
  }

  if (rateLimitedHit) {
    warnings.push("同花顺历史日线接口触发限流/额度上限，剩余标的自腾讯不复权（bfq）备源补齐。");
  }

  return { barsBySymbol, warnings };
}

/**
 * 源 2（备源）：腾讯财经公开不复权日 K（bfq -> 严格读取 node.day，绝不混入 qfqday/hfqday）。
 */
async function fetchTencentUnadjustedFallback(
  symbols: string[],
  barCount: number
): Promise<Map<string, UnadjustedDailyBar[]>> {
  const result = new Map<string, UnadjustedDailyBar[]>();
  if (symbols.length === 0) return result;

  let cursor = 0;
  const concurrency = 8;

  const worker = async () => {
    while (cursor < symbols.length) {
      const sym = symbols[cursor++];
      const [codeNum, market] = sym.toUpperCase().split(".");
      if (!codeNum || !market) continue;
      const txCode = `${market.toLowerCase()}${codeNum}`;
      const url = `https://proxy.finance.qq.com/ifzqgtimg/appstock/app/newfqkline/get?param=${txCode},day,,,${barCount},bfq`;

      try {
        const res = await fetch(url, {
          headers: { "User-Agent": "Mozilla/5.0" },
          cache: "no-store",
          signal: AbortSignal.timeout(7000),
        });
        if (!res.ok) continue;
        const json = (await res.json()) as {
          data?: Record<string, { day?: unknown[][] }>;
        };
        const rows = json.data?.[txCode]?.day ?? [];
        const bars: UnadjustedDailyBar[] = [];
        for (const r of rows) {
          if (!Array.isArray(r) || r.length < 6) continue;
          const date = String(r[0]).slice(0, 10);
          const open = Number(r[1]);
          const close = Number(r[2]);
          const high = Number(r[3]);
          const low = Number(r[4]);
          // 腾讯日 K 第 6 列为成交量（手 -> 乘 100 换算为股），第 9 列（索引 8）为成交额（万元 -> 乘 10000 换算为元）
          const volLots = Number(r[5]);
          const amtWan = r.length > 8 ? Number(r[8]) : NaN;
          if (
            /^\d{4}-\d{2}-\d{2}$/.test(date) &&
            Number.isFinite(open) &&
            Number.isFinite(close) &&
            Number.isFinite(high) &&
            Number.isFinite(low)
          ) {
            bars.push({
              date,
              open,
              high,
              low,
              close,
              volume: Number.isFinite(volLots) ? Math.round(volLots * 100) : 0,
              turnover: Number.isFinite(amtWan) && amtWan > 0 ? amtWan * 10_000 : null,
              source: "tencent_bfq",
            });
          }
        }
        if (bars.length > 0) {
          result.set(sym.toUpperCase(), bars);
        }
      } catch {
        // 单股失败不抛错，由下游显式标为 DATA_MISSING
      }
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(concurrency, symbols.length) }, () => worker())
  );
  return result;
}

async function fetchAllUnadjustedBars(
  symbols: string[],
  minScanDate: string
): Promise<{
  barsBySymbol: Map<string, UnadjustedDailyBar[]>;
  hithinkHitCount: number;
  tencentHitCount: number;
  missingSymbols: string[];
  warnings: string[];
}> {
  const uniqueSymbols = Array.from(new Set(symbols.map((s) => s.toUpperCase()))).sort();
  const warnings: string[] = [];

  // 1. 优先同花顺官方不复权日线
  const hithinkRes = await fetchHithinkUnadjustedBatch(uniqueSymbols, minScanDate);
  warnings.push(...hithinkRes.warnings);

  const barsBySymbol = new Map<string, UnadjustedDailyBar[]>(hithinkRes.barsBySymbol);
  const hithinkHitCount = barsBySymbol.size;

  // 2. 缺失标的由腾讯不复权（bfq）补齐
  const missingAfterHithink = uniqueSymbols.filter((s) => !barsBySymbol.has(s));
  const barCount = computeRequiredBarCount(minScanDate);
  const tencentMap = await fetchTencentUnadjustedFallback(missingAfterHithink, barCount);
  let tencentHitCount = 0;
  for (const [sym, bars] of tencentMap.entries()) {
    barsBySymbol.set(sym, bars);
    tencentHitCount += 1;
  }

  const missingSymbols = uniqueSymbols.filter((s) => !barsBySymbol.has(s));
  return {
    barsBySymbol,
    hithinkHitCount,
    tencentHitCount,
    missingSymbols,
    warnings,
  };
}

// ============================================================================
// 四、Supabase 结果表写回（仅 --commit 模式执行，严禁修改原有表结构）
// ============================================================================

async function checkSupabaseTableExists(table: string): Promise<boolean> {
  const cfg = getSupabaseServerConfig();
  if (!cfg) return false;
  try {
    const res = await fetch(
      `${cfg.url}/rest/v1/${encodeURIComponent(table)}?select=id&limit=1`,
      {
        method: "GET",
        headers: {
          apikey: cfg.serviceRoleKey,
          Authorization: `Bearer ${cfg.serviceRoleKey}`,
          Accept: "application/json",
        },
        signal: AbortSignal.timeout(7000),
      }
    );
    return res.ok;
  } catch {
    return false;
  }
}

async function commitReportToSupabase(report: OosCalibrationReport): Promise<void> {
  const [hasTradeTable, hasMetricsTable] = await Promise.all([
    checkSupabaseTableExists("oos_trade_records"),
    checkSupabaseTableExists("oos_strategy_metrics"),
  ]);

  if (!hasTradeTable || !hasMetricsTable) {
    throw new Error(
      `Supabase 目标结果表尚未创建（oos_trade_records=${hasTradeTable}, oos_strategy_metrics=${hasMetricsTable}）。请先审阅并执行 SQL Migration 文件：supabase/migrations/20261226_create_oos_calibration_tables.sql`
    );
  }

  // 1. 分批 Upsert 逐笔对账记录（oos_trade_records）
  const tradeRows = report.tradeRecords.map((r) => ({
    scan_date: r.scanDate,
    slot: r.slot,
    strategy_id: r.strategyId,
    symbol: r.symbol,
    stock_name: r.stockName,
    board: r.board,
    matched_model: r.matchedModel,
    pool: r.pool,
    initial_score: r.score,
    is_watch_candidate: r.isWatchCandidate,
    t0_ref_close: r.t0RefClose,
    t0_turnover_yuan: r.t0TurnoverYuan,
    t1_expected_date: r.t1ExpectedDate,
    t1_trade_date: r.t1TradeDate,
    t1_open: r.t1Open,
    t1_high: r.t1High,
    t1_low: r.t1Low,
    t1_close: r.t1Close,
    t1_vwap: r.t1Vwap,
    t1_volume: r.t1Volume,
    t1_limit_up_price: r.t1LimitUpPrice,
    t1_limit_down_price: r.t1LimitDownPrice,
    tradability_status: r.tradabilityStatus,
    status_reason: r.statusReason,
    entry_price_mode: r.entryPriceMode,
    entry_price: r.entryPrice,
    round_trip_cost_bps: r.friction.roundTripCostBps,
    t1_gross_return: r.t1GrossReturn,
    t1_net_return: r.t1NetReturn,
    t2_trade_date: r.t2TradeDate,
    t2_close: r.t2Close,
    t2_gross_return: r.t2GrossReturn,
    t2_net_return: r.t2NetReturn,
    t5_expected_date: r.t5ExpectedDate,
    t5_exit_date: r.t5ExitDate,
    t5_exit_price: r.t5ExitPrice,
    t5_exit_status: r.t5ExitStatus,
    t5_deferred_days: r.t5DeferredDays,
    t5_defer_reasons: r.t5DeferReasons,
    t5_gross_return: r.t5GrossReturn,
    t5_net_return: r.t5NetReturn,
    mae_5d_return: r.mae5dReturn,
    data_source: r.dataSource,
    updated_at: report.generatedAt,
  }));

  for (const chunk of chunkArray(tradeRows, UPSERT_CHUNK_SIZE)) {
    const ok = await supabaseRestUpsert(
      "oos_trade_records",
      chunk,
      "scan_date,slot,strategy_id,symbol,is_watch_candidate",
      15_000
    );
    if (!ok) {
      throw new Error("写入 public.oos_trade_records 失败，已中止提交。");
    }
  }

  // 2. Upsert 策略级净收益与自动淘汰审计结果（oos_strategy_metrics）
  const metricRows = report.strategyMetrics.map((m) => ({
    audit_date: report.auditDate,
    window_start: report.windowStart,
    window_end: report.windowEnd,
    primary_horizon: m.primaryHorizon,
    entry_price_mode: report.config.entryPriceMode,
    strategy_id: m.strategyId,
    strategy_title: m.strategyTitle,
    total_signals: m.totalSignals,
    tradable_count: m.tradableCount,
    buy_blocked_count: m.buyBlockedCount,
    untradable_count: m.untradableCount,
    data_missing_count: m.dataMissingCount,
    buy_blocked_rate: m.buyBlockedRate,
    effective_samples: m.effectiveSamples,
    win_count: m.winCount,
    loss_count: m.lossCount,
    win_rate: m.winRate,
    avg_win: m.avgWin,
    avg_loss: m.avgLoss,
    payoff_ratio: m.payoffRatio,
    t1_net_ev: m.t1NetEv,
    t5_net_ev: m.t5NetEv,
    net_ev: m.netEv,
    max_single_drawdown: m.maxSingleDrawdown,
    equity_curve_max_drawdown: m.equityCurveMaxDrawdown,
    final_nav: m.finalNav,
    consecutive_negative_ev: m.consecutiveNegativeEv,
    has_high_overlap_warning: m.hasHighOverlapWarning,
    overlap_warning_peers: m.overlapWarningPeers,
    recommended_status: m.status,
    status_reason: m.statusReason,
    suggested_weight: m.suggestedWeight,
    friction_config_json: report.config.friction,
    equity_curve_json: m.equityCurve,
    overlap_summary_json: report.overlapMatrix.filter(
      (p) => p.strategyA === m.strategyId || p.strategyB === m.strategyId
    ),
    updated_at: report.generatedAt,
  }));

  const metricsOk = await supabaseRestUpsert(
    "oos_strategy_metrics",
    metricRows,
    "audit_date,window_start,window_end,primary_horizon,entry_price_mode,strategy_id",
    15_000
  );
  if (!metricsOk) {
    throw new Error("写入 public.oos_strategy_metrics 失败，已中止提交。");
  }

  console.log(
    `\n[COMMIT] 已成功写回 Supabase：oos_trade_records (${tradeRows.length} 条) & oos_strategy_metrics (${metricRows.length} 条)。`
  );
}

// ============================================================================
// 五、主流程执行入口
// ============================================================================

async function main(): Promise<void> {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.showHelp) {
    printUsage();
    return;
  }

  await loadDotEnvLocal();
  const supaCfg = getSupabaseServerConfig();
  if (!supaCfg) {
    throw new Error(
      "未检测到 NEXT_PUBLIC_SUPABASE_URL（或 SUPABASE_URL）与 SUPABASE_SERVICE_ROLE_KEY，请检查 .env.local 或环境变量。"
    );
  }

  const auditDate = getBeijingDateStr();
  console.log("========================================================================");
  console.log(
    `[OOS-CALIBRATE] 模式: ${opts.dryRun ? "DRY-RUN（仅本地报告，不写库）" : "COMMIT（审计并写回 Supabase）"}`
  );
  console.log(
    `[OOS-CALIBRATE] 窗口: ${opts.since} ~ ${opts.until} | 槽位: ${opts.slotPolicy} | 建仓: ${opts.entryMode} | 主考核: ${opts.evalHorizon.toUpperCase()}`
  );
  console.log("========================================================================\n");

  // 1. 分页全量读取 Supabase daily_scan_snapshots（避免 PostgREST 1000 行截断）
  const snapshotRows = await supabaseRestSelectAll<DailyScanSnapshotDbRow>(
    "daily_scan_snapshots",
    `select=id,scan_date,slot,trigger_type,source_kind,total_recommended,payload_json,saved_at&and=(scan_date.gte.${encodeURIComponent(
      opts.since
    )},scan_date.lte.${encodeURIComponent(opts.until)})&order=scan_date.asc,saved_at.asc`,
    { pageSize: 200, maxRows: 5000, timeoutMs: 15_000 }
  );

  if (snapshotRows === null) {
    throw new Error("读取 Supabase daily_scan_snapshots 失败（Fail-Closed 中止执行）。");
  }

  console.log(`[1/4] 已从 Supabase daily_scan_snapshots 读取 ${snapshotRows.length} 条原始快照行。`);

  // 预提取全部去重标的与最早扫描日，以便一次性拉取交易所日历与不复权日线
  const distinctSymbols = new Set<string>();
  let minScanDate = opts.since;
  for (const row of snapshotRows) {
    const d = row.scan_date.slice(0, 10);
    if (d < minScanDate) minScanDate = d;
    for (const sid of ALL_STRATEGY_IDS) {
      const grp = row.payload_json?.groups?.[sid];
      for (const item of grp?.items ?? []) {
        const code = String(item?.code ?? "").trim().toUpperCase();
        if (/^\d{6}\.(SH|SZ|BJ)$/.test(code)) distinctSymbols.add(code);
      }
      if (opts.includeWatch) {
        for (const item of grp?.watchItems ?? []) {
          const code = String(item?.code ?? "").trim().toUpperCase();
          if (/^\d{6}\.(SH|SZ|BJ)$/.test(code)) distinctSymbols.add(code);
        }
      }
    }
  }

  // 2. 拉取上证指数基准交易日历 + 个股不复权日线行情
  console.log(
    `[2/4] 正在拉取上证指数基准交易日历与 ${distinctSymbols.size} 只标的的不复权日线（优先同花顺 adjust=none，缺省腾讯 bfq）...`
  );
  const [marketTradingDates, marketDataRes] = await Promise.all([
    fetchMarketTradingCalendarDates(minScanDate),
    fetchAllUnadjustedBars(Array.from(distinctSymbols), minScanDate),
  ]);

  const latestMarketDate =
    marketTradingDates.length > 0
      ? marketTradingDates[marketTradingDates.length - 1]
      : null;
  console.log(
    `[2/4] 行情就绪：基准交易日历 ${marketTradingDates.length} 天（最新 ${latestMarketDate ?? "未知"}）| 同花顺命中 ${marketDataRes.hithinkHitCount} 只 | 腾讯 bfq 补齐 ${marketDataRes.tencentHitCount} 只 | 缺失 ${marketDataRes.missingSymbols.length} 只。`
  );

  // 3. 构造完整配置并执行样本外评估、重合度惩罚与自动淘汰判定
  const config: CalibratorConfig = {
    entryPriceMode: opts.entryMode,
    exitDeferPolicy: opts.exitDeferPolicy,
    primaryEvalHorizon: opts.evalHorizon,
    friction: {
      ...SCRIPT_FRICTION_CONFIG,
      commissionMode: opts.commissionMode,
      simulatedOrderNotionalYuan: opts.notionalYuan,
      enableLiquiditySlippageAdjust: opts.liquiditySlippage,
    },
    elimination: {
      ...SCRIPT_ELIMINATION_CONFIG,
    },
  };

  console.log("[3/4] 正在执行 T+1 可交易性校验、扣费 Net EV 聚合、重合度审计与策略状态判定...");
  const report = buildOosCalibrationReport({
    auditDate,
    windowStart: opts.since,
    windowEnd: opts.until,
    slotPolicy: opts.slotPolicy,
    snapshotRows,
    barsBySymbol: marketDataRes.barsBySymbol,
    marketTradingDates,
    config,
    includeWatchCandidates: opts.includeWatch,
    extraWarnings: marketDataRes.warnings,
  });

  // 4. 格式化输出 Markdown 审计表 + 落盘至 .tmp/
  const markdown = formatCalibrationAuditMarkdown(report);
  console.log("\n" + markdown);

  await mkdir(TMP_OUTPUT_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const latestMdPath = path.join(TMP_OUTPUT_DIR, "oos-calibrate-latest.md");
  const latestJsonPath = path.join(TMP_OUTPUT_DIR, "oos-calibrate-latest.json");
  const archivedMdPath = path.join(TMP_OUTPUT_DIR, `oos-calibrate-${auditDate}-${stamp}.md`);
  const archivedJsonPath = path.join(TMP_OUTPUT_DIR, `oos-calibrate-${auditDate}-${stamp}.json`);

  const jsonContent = JSON.stringify(report, null, 2);
  await Promise.all([
    writeFile(latestMdPath, markdown, "utf-8"),
    writeFile(latestJsonPath, jsonContent, "utf-8"),
    writeFile(archivedMdPath, markdown, "utf-8"),
    writeFile(archivedJsonPath, jsonContent, "utf-8"),
  ]);

  console.log(`[4/4] 报告已写入本地 .tmp/ 目录：`);
  console.log(`      - Markdown: ${latestMdPath}`);
  console.log(`      - JSON    : ${latestJsonPath}`);

  if (opts.commit) {
    await commitReportToSupabase(report);
  } else {
    console.log(
      `\n[DRY-RUN 完成] 未向 Supabase 或生产配置执行任何写入。若需落库，请先审阅执行 SQL Migration 后再追加 --commit 运行。`
    );
  }
}

main().catch((err) => {
  console.error("\n[OOS-CALIBRATE ERROR]", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
