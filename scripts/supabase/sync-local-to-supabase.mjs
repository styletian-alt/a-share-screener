#!/usr/bin/env node
/**
 * 将本地 data/research/daily-scans/*.json 与 data/research/reviews/*.json
 * 一键同步（Upsert）到 Supabase 云端表：
 *   - public.daily_scan_snapshots
 *   - public.period_reviews
 *
 * 使用方法（Windows PowerShell）：
 *   1. 确保已在 Supabase SQL Editor 执行 src/lib/supabase/schema.sql
 *   2. 在 .env.local 填好 NEXT_PUBLIC_SUPABASE_URL 与 SUPABASE_SERVICE_ROLE_KEY
 *   3. 执行：node scripts/supabase/sync-local-to-supabase.mjs
 */

import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

const PROJECT_ROOT = process.cwd();
const DAILY_SCANS_DIR = path.join(PROJECT_ROOT, "data", "research", "daily-scans");
const REVIEWS_DIR = path.join(PROJECT_ROOT, "data", "research", "reviews");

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

async function upsertRows(baseUrl, serviceKey, table, rows, onConflict) {
  if (!rows.length) return 0;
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
      body: JSON.stringify(rows),
    }
  );
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`UPSERT ${table} failed (${res.status}): ${errText}`);
  }
  return rows.length;
}

async function main() {
  await loadDotEnvLocal();
  const rawUrl = (process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL || "").trim();
  const serviceKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || "").trim();

  if (!rawUrl || !serviceKey) {
    console.error(
      "缺少 NEXT_PUBLIC_SUPABASE_URL 或 SUPABASE_SERVICE_ROLE_KEY，请先在 .env.local 或环境变量中填写后再运行。"
    );
    process.exit(1);
  }
  const baseUrl = rawUrl.replace(/\/+$/, "");

  // 1. 同步每日扫描快照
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
    "scan_date,slot"
  );
  console.log(`已同步每日扫描快照：${syncedDaily} 条场次记录 -> public.daily_scan_snapshots`);

  // 2. 同步周期复盘报告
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
    "review_id"
  );
  console.log(`已同步周期复盘报告：${syncedReviews} 条 -> public.period_reviews`);
  console.log("同步完成！");
}

main().catch((err) => {
  console.error("同步失败：", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
