#!/usr/bin/env node
/**
 * 将本地 data/research 下 4 个运行归档目录一键同步（Upsert）到 Supabase 全部 5 张生产表：
 *   1. data/research/daily-scans/*.json      -> public.daily_scan_snapshots
 *   2. data/research/reviews/*.json          -> public.period_reviews
 *   3. data/research/market-discovery/*.json -> public.market_discovery_snapshots + public.market_breadth_daily
 *   4. data/research/oos-snapshots/*.json    -> public.daily_signal_snapshots（自动跳过已进入 OOS 锁定日期）+ public.market_breadth_daily 补齐
 *
 * 使用方法（Windows PowerShell）：
 *   1. 确保已在 Supabase SQL Editor 执行 src/lib/supabase/schema.sql
 *   2. 在 .env.local 填好 NEXT_PUBLIC_SUPABASE_URL 与 SUPABASE_SERVICE_ROLE_KEY
 *   3. 干跑检查：node scripts/supabase/sync-local-to-supabase.mjs --dry-run
 *   4. 正式同步：node scripts/supabase/sync-local-to-supabase.mjs
 */

import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

const PROJECT_ROOT = process.cwd();
const DAILY_SCANS_DIR = path.join(PROJECT_ROOT, "data", "research", "daily-scans");
const REVIEWS_DIR = path.join(PROJECT_ROOT, "data", "research", "reviews");
const DISCOVERY_DIR = path.join(PROJECT_ROOT, "data", "research", "market-discovery");
const OOS_SNAPSHOTS_DIR = path.join(PROJECT_ROOT, "data", "research", "oos-snapshots");
const CHUNK_SIZE = 200;

function round4(n) {
  return Math.round(n * 10000) / 10000;
}

async function loadDotEnvLocal() {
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
    // 无 .env.local 时直接读取当前环境变量
  }
}

function countTotalRecommended(data) {
  return (
    (data?.groups?.["short-term"]?.items?.length ?? 0) +
    (data?.groups?.["value-reval"]?.items?.length ?? 0) +
    (data?.groups?.["ai-industry"]?.items?.length ?? 0) +
    (data?.groups?.["chinext-20cm"]?.items?.length ?? 0)
  );
}

function buildBreadthRow(scanDate, b, updatedAt) {
  if (!b || typeof b.totalActiveNonSt !== "number") return null;
  const level =
    b.circuitBreakerLevel === 0 || b.circuitBreakerLevel === 1 || b.circuitBreakerLevel === 2
      ? b.circuitBreakerLevel
      : b.circuitBreakerTriggered
      ? 2
      : 0;
  return {
    scan_date: scanDate,
    total_stocks: b.totalActiveNonSt,
    up_count: b.upCount ?? 0,
    down_count: b.downCount ?? 0,
    up_ratio: round4((b.upRatioPct ?? 0) / 100),
    median_return: round4((b.medianReturnPct ?? 0) / 100),
    limit_up_count: b.limitUpCount ?? 0,
    limit_down_count: b.limitDownCount ?? 0,
    blown_board_count: b.blownBoardCount ?? 0,
    blown_board_rate:
      typeof b.blownBoardRatePct === "number" ? round4(b.blownBoardRatePct / 100) : null,
    big_loss_count: b.bigLossCount ?? 0,
    big_loss_rate: round4((b.bigLossRatePct ?? 0) / 100),
    total_turnover_yi: b.totalTurnoverBillion ?? null,
    market_stage: b.stage ?? null,
    circuit_breaker_level: level,
    breaker_reason: b.breakerReason ?? null,
    updated_at: updatedAt || new Date().toISOString(),
  };
}

async function fetchLockedOosDates(baseUrl, serviceKey) {
  const locked = new Set();
  const res = await fetch(
    `${baseUrl}/rest/v1/daily_oos_outcomes?select=scan_date&limit=10000`,
    {
      method: "GET",
      headers: {
        apikey: serviceKey,
        Authorization: `Bearer ${serviceKey}`,
        Accept: "application/json",
      },
      signal: AbortSignal.timeout(12000),
    }
  );
  if (!res.ok) return locked;
  const rows = await res.json();
  if (Array.isArray(rows)) {
    for (const r of rows) {
      if (r?.scan_date) locked.add(String(r.scan_date).slice(0, 10));
    }
  }
  return locked;
}

async function upsertRows(baseUrl, serviceKey, table, rows, onConflict, dryRun) {
  if (!rows.length) return 0;
  if (dryRun) return rows.length;

  let total = 0;
  for (let i = 0; i < rows.length; i += CHUNK_SIZE) {
    const chunk = rows.slice(i, i + CHUNK_SIZE);
    const res = await fetch(
      `${baseUrl}/rest/v1/${encodeURIComponent(table)}?on_conflict=${encodeURIComponent(onConflict)}`,
      {
        method: "POST",
        headers: {
          apikey: serviceKey,
          Authorization: `Bearer ${serviceKey}`,
          "Content-Type": "application/json",
          Prefer: "resolution=merge-duplicates,return=minimal",
        },
        body: JSON.stringify(chunk),
        signal: AbortSignal.timeout(15000),
      }
    );
    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      throw new Error(`UPSERT ${table} [chunk ${i}-${i + chunk.length}] failed (${res.status}): ${errText}`);
    }
    total += chunk.length;
  }
  return total;
}

async function main() {
  const dryRun = process.argv.includes("--dry-run");
  await loadDotEnvLocal();
  const rawUrl = (process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL || "").trim();
  const serviceKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || "").trim();

  if (!dryRun && (!rawUrl || !serviceKey)) {
    console.error(
      "缺少 NEXT_PUBLIC_SUPABASE_URL 或 SUPABASE_SERVICE_ROLE_KEY，请先在 .env.local 或环境变量中填写后再运行（或传 --dry-run 本地干跑校验）。"
    );
    process.exit(1);
  }
  const baseUrl = rawUrl.replace(/\/+$/, "");

  // 1. 同步每日扫描快照 (daily_scan_snapshots)
  const dailyRows = [];
  try {
    const entries = await readdir(DAILY_SCANS_DIR);
    for (const file of entries.filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort()) {
      const parsed = JSON.parse(await readFile(path.join(DAILY_SCANS_DIR, file), "utf-8"));
      for (const [slot, rec] of Object.entries(parsed.slots ?? {})) {
        if (!rec || !rec.data) continue;
        dailyRows.push({
          scan_date: parsed.date,
          slot,
          trigger_type: rec.trigger === "scheduled" ? "scheduled" : "manual",
          source_kind: rec.data?.dataSource?.source ?? "public",
          total_recommended: countTotalRecommended(rec.data),
          payload_json: rec.data,
          saved_at: rec.savedAt || parsed.updatedAt || new Date().toISOString(),
          updated_at: parsed.updatedAt || new Date().toISOString(),
        });
      }
    }
  } catch {
    console.log("未发现本地 daily-scans 目录，跳过扫描快照同步。");
  }

  const syncedDaily = await upsertRows(
    baseUrl,
    serviceKey,
    "daily_scan_snapshots",
    dailyRows,
    "scan_date,slot",
    dryRun
  );
  console.log(
    `${dryRun ? "[DRY-RUN] " : ""}每日扫描快照：${syncedDaily} 条场次记录 -> public.daily_scan_snapshots`
  );

  // 2. 同步周期复盘报告 (period_reviews)
  const reviewRows = [];
  try {
    const entries = await readdir(REVIEWS_DIR);
    for (const file of entries.filter((f) => f.endsWith(".json")).sort()) {
      const r = JSON.parse(await readFile(path.join(REVIEWS_DIR, file), "utf-8"));
      if (!r?.id) continue;
      reviewRows.push({
        review_id: r.id,
        period_kind: r.periodKind === "weekly" ? "weekly" : "monthly",
        period_label: r.periodLabel,
        start_date: r.startDate,
        end_date: r.endDate,
        generated_at: r.generatedAt || new Date().toISOString(),
        latest_market_date: /^\d{4}-\d{2}-\d{2}$/.test(r.latestMarketDate || "")
          ? r.latestMarketDate
          : null,
        scanned_days_count: r.scannedDaysCount ?? 0,
        total_picks: r.totalPicks ?? 0,
        verified_t1_count: r.verifiedT1Count ?? 0,
        overall_win_rate_pct: r.overallWinRatePct ?? null,
        overall_avg_net_return_pct: r.overallAvgNetReturnPct ?? null,
        report_json: r,
        updated_at: r.generatedAt || new Date().toISOString(),
      });
    }
  } catch {
    console.log("未发现本地 reviews 目录，跳过复盘报告同步。");
  }

  const syncedReviews = await upsertRows(
    baseUrl,
    serviceKey,
    "period_reviews",
    reviewRows,
    "review_id",
    dryRun
  );
  console.log(
    `${dryRun ? "[DRY-RUN] " : ""}周期复盘报告：${syncedReviews} 条 -> public.period_reviews`
  );

  // 3. 同步全市场发现快照 (market_discovery_snapshots) + 全市场每日宽度 (market_breadth_daily)
  const discoveryRows = [];
  const breadthMap = new Map();
  try {
    const entries = await readdir(DISCOVERY_DIR);
    for (const file of entries.filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort()) {
      const d = JSON.parse(await readFile(path.join(DISCOVERY_DIR, file), "utf-8"));
      if (!d?.scanDate || !d?.breadth) continue;
      const b = d.breadth;
      const savedAt = d.generatedAt || new Date().toISOString();
      discoveryRows.push({
        scan_date: d.scanDate,
        total_scanned: b.totalActiveNonSt ?? 0,
        limit_up_count: b.limitUpCount ?? 0,
        limit_down_count: b.limitDownCount ?? 0,
        blown_board_rate_pct: b.blownBoardRatePct ?? null,
        total_turnover_billion: b.totalTurnoverBillion ?? null,
        market_stage: b.stage ?? null,
        circuit_breaker_triggered: Boolean(b.circuitBreakerTriggered),
        announcements_count: d.announcementsSummary?.totalEventsCaptured ?? 0,
        payload_json: d,
        saved_at: savedAt,
        updated_at: savedAt,
      });
      const br = buildBreadthRow(d.scanDate, b, savedAt);
      if (br) breadthMap.set(d.scanDate, br);
    }
  } catch {
    console.log("未发现本地 market-discovery 目录，跳过全市场发现同步。");
  }

  const syncedDiscovery = await upsertRows(
    baseUrl,
    serviceKey,
    "market_discovery_snapshots",
    discoveryRows,
    "scan_date",
    dryRun
  );
  console.log(
    `${dryRun ? "[DRY-RUN] " : ""}全市场发现快照：${syncedDiscovery} 天 -> public.market_discovery_snapshots`
  );

  // 4. 同步 OOS 冻结信号快照 (daily_signal_snapshots) + 补齐宽度表
  const lockedOosDates = dryRun ? new Set() : await fetchLockedOosDates(baseUrl, serviceKey);
  const signalRows = [];
  let skippedLockedDates = 0;

  try {
    const entries = await readdir(OOS_SNAPSHOTS_DIR);
    for (const file of entries.filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort()) {
      const parsed = JSON.parse(await readFile(path.join(OOS_SNAPSHOTS_DIR, file), "utf-8"));
      const scanDate = parsed?.scanDate || file.slice(0, 10);
      if (parsed?.breadth && !breadthMap.has(scanDate)) {
        const br = buildBreadthRow(scanDate, parsed.breadth, parsed.savedAt);
        if (br) breadthMap.set(scanDate, br);
      }
      if (lockedOosDates.has(scanDate)) {
        skippedLockedDates += 1;
        continue;
      }
      for (const s of parsed?.signals ?? []) {
        if (!s?.symbol || typeof s.t0_close !== "number" || s.t0_close <= 0) continue;
        signalRows.push({
          scan_date: s.scan_date || scanDate,
          symbol: String(s.symbol).toUpperCase(),
          stock_name: s.stock_name ?? "",
          board: s.board ?? "",
          source_type: s.source_type === "radar_external" ? "radar_external" : "core_pool",
          radar_tag: s.radar_tag ?? null,
          passed_hard_filter: Boolean(s.passed_hard_filter),
          filter_reject_reason: s.filter_reject_reason ?? null,
          engine_1_score: s.engine_1_score ?? null,
          engine_2_score: s.engine_2_score ?? null,
          engine_3_score: s.engine_3_score ?? null,
          engine_4_score: s.engine_4_score ?? null,
          recommended_systems: Array.isArray(s.recommended_systems) ? s.recommended_systems : [],
          t0_close: s.t0_close,
          t0_adj_factor: s.t0_adj_factor ?? 1.0,
          t0_turnover_wan: s.t0_turnover_wan ?? null,
          circuit_breaker_level: s.circuit_breaker_level ?? 0,
        });
      }
    }
  } catch {
    console.log("未发现本地 oos-snapshots 目录，跳过股票级冻结信号同步。");
  }

  const breadthRows = Array.from(breadthMap.values());
  const syncedBreadth = await upsertRows(
    baseUrl,
    serviceKey,
    "market_breadth_daily",
    breadthRows,
    "scan_date",
    dryRun
  );
  console.log(
    `${dryRun ? "[DRY-RUN] " : ""}全市场宽度熔断日志：${syncedBreadth} 天 -> public.market_breadth_daily`
  );

  const syncedSignals = await upsertRows(
    baseUrl,
    serviceKey,
    "daily_signal_snapshots",
    signalRows,
    "scan_date,symbol",
    dryRun
  );
  console.log(
    `${dryRun ? "[DRY-RUN] " : ""}股票级冻结信号：${syncedSignals} 条 -> public.daily_signal_snapshots${
      skippedLockedDates > 0 ? `（已跳过 ${skippedLockedDates} 个受 OOS 触发器锁定的历史交易日）` : ""
    }`
  );
  console.log(dryRun ? "本地干跑校验完成！" : "全部 5 张生产表同步完成！");
}

main().catch((err) => {
  console.error("同步失败：", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
