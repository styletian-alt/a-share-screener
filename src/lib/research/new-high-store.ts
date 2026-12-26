import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  isSupabaseServerPersistenceConfigured,
  supabaseRestSelect,
  supabaseRestUpsert,
} from "@/lib/supabase/server";
import type { PersistenceBackend } from "./daily-scan-store";
import type { NewHighAuditReport } from "./new-high-engine";
import {
  evaluateFullMarketSnapshotIntegrity,
  type FullMarketSnapshotIntegrity,
} from "./ui-status-helpers";

/**
 * 「3/7/10日新高异构选股 & T+1 净期望审计」历史快照持久化与版本查询存储层
 * - 云端持久化表：`public.new_high_audit_snapshots`（按 unique `version_id` 与 `scan_date` 落库，支持同日多版本与按日期回看）；
 * - 完整性守卫：残缺快照（有效非ST < 目录85% 或 < 4500只）绝不覆盖已有完整快照，仅返回不完整状态供前端提示补全重扫；
 * - 本地 JSON 降级目录：`data/research/new-high-snapshots/`（已纳入 .gitignore）。
 */

export type NewHighScanOutcome = "success" | "incomplete" | "failed";

export interface NewHighSnapshotVersionMeta {
  versionId: string;
  scanDate: string; // YYYY-MM-DD (数据基准交易日 asOfDate)
  savedAt: string;
  scanStatus: "complete" | "incomplete";
  totalCatalog: number;
  totalActiveNonSt: number;
  klinePanelStocks: number;
  klineTradingDays: number;
  circuitBreakerLevel: number;
  circuitStatusLabel: string;
  resonantIndustryCount: number;
  preferredCountStandard: number;
  riskAuditedCount: number;
  riskVetoedCount: number;
  scanDurationMs: number;
  storageBackend: PersistenceBackend;
}

export interface NewHighSnapshotDateSummary {
  scanDate: string;
  latestVersionId: string;
  latestSavedAt: string;
  versionCount: number;
  hasCompleteSnapshot: boolean;
  totalActiveNonSt: number;
  totalCatalog: number;
  circuitStatusLabel: string;
  preferredCountStandard: number;
  storageBackend: PersistenceBackend;
}

export interface SaveNewHighSnapshotResult {
  saved: boolean;
  skippedIncomplete: boolean;
  scanOutcome: "success" | "incomplete";
  integrity: FullMarketSnapshotIntegrity;
  storageBackend: PersistenceBackend;
  persistedToCloud: boolean;
  persistedToLocal: boolean;
  versionId: string;
}

export interface LoadedNewHighSnapshotResult {
  report: NewHighAuditReport | null;
  versionId: string | null;
  integrity: FullMarketSnapshotIntegrity | null;
  scanOutcome: NewHighScanOutcome | null;
  storageBackend: PersistenceBackend;
  persistedToCloud: boolean;
  persistedToLocal: boolean;
  versions: NewHighSnapshotVersionMeta[];
  availableDates: NewHighSnapshotDateSummary[];
}

interface SupabaseNewHighMetaRow {
  scan_date: string;
  version_id: string;
  scan_status: "complete" | "incomplete";
  total_catalog: number | null;
  total_active_non_st: number | null;
  kline_panel_stocks: number | null;
  kline_trading_days: number | null;
  circuit_breaker_level: number | null;
  circuit_status_label: string | null;
  resonant_industry_count: number | null;
  preferred_count_standard: number | null;
  risk_audited_count: number | null;
  risk_vetoed_count: number | null;
  scan_duration_ms: number | null;
  saved_at: string | null;
  updated_at: string | null;
}

interface SupabaseNewHighFullRow extends SupabaseNewHighMetaRow {
  payload_json: NewHighAuditReport;
}

const NEW_HIGH_SNAPSHOT_DIR = path.join(
  process.cwd(),
  "data",
  "research",
  "new-high-snapshots"
);

function countPreferredStandard(report: NewHighAuditReport): number {
  const std = report.byStrictness?.standard;
  const set = new Set<string>();
  for (const c of std?.formalPlan2Signals ?? report.formalPlan2Signals ?? []) {
    if (c?.code) set.add(c.code);
  }
  for (const c of std?.formalPlan3Signals ?? report.formalPlan3Signals ?? []) {
    if (c?.code) set.add(c.code);
  }
  for (const c of std?.resonanceLeaderSignals ?? report.resonanceLeaderSignals ?? []) {
    if (c?.code) set.add(c.code);
  }
  return set.size;
}

function sanitizeFileSegment(raw: string): string {
  return raw.replace(/[^0-9A-Za-z_-]/g, "-");
}

function reportToVersionMeta(
  report: NewHighAuditReport,
  versionId: string,
  storageBackend: PersistenceBackend
): NewHighSnapshotVersionMeta {
  const integrity = evaluateFullMarketSnapshotIntegrity({
    totalActiveNonSt: report.marketCircuit?.totalActiveNonSt,
    totalListedCatalog: report.marketCircuit?.totalCatalog,
  });
  return {
    versionId,
    scanDate: report.asOfDate,
    savedAt: report.generatedAt || versionId,
    scanStatus: integrity.isComplete ? "complete" : "incomplete",
    totalCatalog: report.marketCircuit?.totalCatalog ?? report.universeStats?.totalCatalog ?? 5225,
    totalActiveNonSt: report.marketCircuit?.totalActiveNonSt ?? 0,
    klinePanelStocks: report.universeStats?.klinePanelStocks ?? 0,
    klineTradingDays: report.universeStats?.klineTradingDays ?? 0,
    circuitBreakerLevel: report.marketCircuit?.circuitBreakerLevel ?? 0,
    circuitStatusLabel: report.marketCircuit?.circuitStatusLabel ?? "",
    resonantIndustryCount: report.marketCircuit?.resonantIndustryCount ?? 0,
    preferredCountStandard: countPreferredStandard(report),
    riskAuditedCount: report.riskGuardSummary?.auditedCandidates ?? 0,
    riskVetoedCount:
      (report.riskGuardSummary?.riskVetoedCount ?? 0) +
      (report.riskGuardSummary?.sourceUnavailableCount ?? 0),
    scanDurationMs: report.scanDurationMs ?? 0,
    storageBackend,
  };
}

function summarizeAvailableDates(
  versions: NewHighSnapshotVersionMeta[]
): NewHighSnapshotDateSummary[] {
  const byDate = new Map<string, NewHighSnapshotVersionMeta[]>();
  for (const v of versions) {
    if (!v.scanDate) continue;
    const arr = byDate.get(v.scanDate) ?? [];
    arr.push(v);
    byDate.set(v.scanDate, arr);
  }

  const out: NewHighSnapshotDateSummary[] = [];
  for (const [scanDate, list] of byDate.entries()) {
    list.sort((a, b) => (a.savedAt < b.savedAt ? 1 : -1));
    const completeLatest = list.find((x) => x.scanStatus === "complete");
    const chosen = completeLatest ?? list[0];
    out.push({
      scanDate,
      latestVersionId: chosen.versionId,
      latestSavedAt: chosen.savedAt,
      versionCount: list.length,
      hasCompleteSnapshot: Boolean(completeLatest),
      totalActiveNonSt: chosen.totalActiveNonSt,
      totalCatalog: chosen.totalCatalog,
      circuitStatusLabel: chosen.circuitStatusLabel,
      preferredCountStandard: chosen.preferredCountStandard,
      storageBackend: chosen.storageBackend,
    });
  }

  return out.sort((a, b) => (a.scanDate < b.scanDate ? 1 : -1));
}

/**
 * 将一次新高异构审计扫描结果持久化至 Supabase（降级本地 JSON）。
 * 完整性铁律：若本次快照有效非 ST 股数不达标（< 目录 85% 或 < 4500 只），
 * 严禁覆盖已有完整快照，直接返回 `skippedIncomplete: true` 与 `scanOutcome: "incomplete"`。
 */
export async function saveNewHighAuditSnapshot(
  report: NewHighAuditReport,
  options?: {
    supabaseUpsertImpl?: (
      table: string,
      row: Record<string, unknown>,
      onConflict: string
    ) => Promise<boolean>;
    writeLocal?: boolean;
  }
): Promise<SaveNewHighSnapshotResult> {
  const versionId = report.generatedAt || new Date().toISOString();
  const integrity = evaluateFullMarketSnapshotIntegrity({
    totalActiveNonSt: report.marketCircuit?.totalActiveNonSt,
    totalListedCatalog: report.marketCircuit?.totalCatalog,
  });

  if (!integrity.isComplete) {
    return {
      saved: false,
      skippedIncomplete: true,
      scanOutcome: "incomplete",
      integrity,
      storageBackend: "none",
      persistedToCloud: false,
      persistedToLocal: false,
      versionId,
    };
  }

  const preferredStd = countPreferredStandard(report);
  const riskVetoedTotal =
    (report.riskGuardSummary?.riskVetoedCount ?? 0) +
    (report.riskGuardSummary?.sourceUnavailableCount ?? 0);

  let persistedToCloud = false;
  const upsertFn = options?.supabaseUpsertImpl ?? supabaseRestUpsert;
  if (options?.supabaseUpsertImpl || isSupabaseServerPersistenceConfigured()) {
    persistedToCloud = await upsertFn(
      "new_high_audit_snapshots",
      {
        scan_date: report.asOfDate,
        version_id: versionId,
        scan_status: "complete",
        total_catalog: report.marketCircuit.totalCatalog,
        total_active_non_st: report.marketCircuit.totalActiveNonSt,
        kline_panel_stocks: report.universeStats.klinePanelStocks,
        kline_trading_days: report.universeStats.klineTradingDays,
        circuit_breaker_level: report.marketCircuit.circuitBreakerLevel,
        circuit_status_label: report.marketCircuit.circuitStatusLabel,
        resonant_industry_count: report.marketCircuit.resonantIndustryCount,
        preferred_count_standard: preferredStd,
        risk_audited_count: report.riskGuardSummary.auditedCandidates,
        risk_vetoed_count: riskVetoedTotal,
        scan_duration_ms: report.scanDurationMs,
        payload_json: report,
        saved_at: versionId,
        updated_at: versionId,
      },
      "version_id"
    );
  }

  let persistedToLocal = false;
  if (options?.writeLocal !== false) {
    try {
      await mkdir(NEW_HIGH_SNAPSHOT_DIR, { recursive: true });
      const fileName = `${report.asOfDate}__${sanitizeFileSegment(versionId)}.json`;
      await writeFile(
        path.join(NEW_HIGH_SNAPSHOT_DIR, fileName),
        JSON.stringify({ versionId, report }, null, 2),
        "utf-8"
      );
      persistedToLocal = true;
    } catch (err) {
      if (!persistedToCloud) {
        console.error(
          `[new-high-store] 新高审计快照云端与本地双写均失败 (${report.asOfDate}/${versionId}):`,
          err instanceof Error ? err.message : String(err)
        );
      }
    }
  }

  const storageBackend: PersistenceBackend = persistedToCloud
    ? "supabase"
    : persistedToLocal
    ? "local_json"
    : "none";

  return {
    saved: persistedToCloud || persistedToLocal,
    skippedIncomplete: false,
    scanOutcome: "success",
    integrity,
    storageBackend,
    persistedToCloud,
    persistedToLocal,
    versionId,
  };
}

/**
 * 列出历史新高审计快照版本元数据（仅拉取摘要列，不传输 payload_json；合并 Supabase 与本地降级快照）。
 */
export async function listNewHighSnapshotVersions(limit = 90): Promise<{
  versions: NewHighSnapshotVersionMeta[];
  availableDates: NewHighSnapshotDateSummary[];
}> {
  const byVersionId = new Map<string, NewHighSnapshotVersionMeta>();
  const safeLimit = Math.max(1, Math.min(180, limit));

  if (isSupabaseServerPersistenceConfigured()) {
    const rows = await supabaseRestSelect<SupabaseNewHighMetaRow>(
      "new_high_audit_snapshots",
      `select=scan_date,version_id,scan_status,total_catalog,total_active_non_st,kline_panel_stocks,kline_trading_days,circuit_breaker_level,circuit_status_label,resonant_industry_count,preferred_count_standard,risk_audited_count,risk_vetoed_count,scan_duration_ms,saved_at,updated_at&order=scan_date.desc,saved_at.desc&limit=${safeLimit}`
    );
    if (rows) {
      for (const r of rows) {
        if (!r.version_id || !r.scan_date) continue;
        byVersionId.set(r.version_id, {
          versionId: r.version_id,
          scanDate: r.scan_date,
          savedAt: r.saved_at || r.updated_at || r.version_id,
          scanStatus: r.scan_status === "incomplete" ? "incomplete" : "complete",
          totalCatalog: Number(r.total_catalog ?? 5225),
          totalActiveNonSt: Number(r.total_active_non_st ?? 0),
          klinePanelStocks: Number(r.kline_panel_stocks ?? 0),
          klineTradingDays: Number(r.kline_trading_days ?? 0),
          circuitBreakerLevel: Number(r.circuit_breaker_level ?? 0),
          circuitStatusLabel: r.circuit_status_label || "",
          resonantIndustryCount: Number(r.resonant_industry_count ?? 0),
          preferredCountStandard: Number(r.preferred_count_standard ?? 0),
          riskAuditedCount: Number(r.risk_audited_count ?? 0),
          riskVetoedCount: Number(r.risk_vetoed_count ?? 0),
          scanDurationMs: Number(r.scan_duration_ms ?? 0),
          storageBackend: "supabase",
        });
      }
    }
  }

  try {
    const files = await readdir(NEW_HIGH_SNAPSHOT_DIR);
    const jsonFiles = files
      .filter((f) => /^\d{4}-\d{2}-\d{2}__.+\.json$/.test(f))
      .sort((a, b) => (a < b ? 1 : -1))
      .slice(0, safeLimit);

    for (const file of jsonFiles) {
      try {
        const raw = await readFile(path.join(NEW_HIGH_SNAPSHOT_DIR, file), "utf-8");
        const parsed = JSON.parse(raw) as {
          versionId?: string;
          report?: NewHighAuditReport;
        };
        if (!parsed.report?.asOfDate) continue;
        const vid = parsed.versionId || parsed.report.generatedAt;
        if (!vid || byVersionId.has(vid)) continue;
        byVersionId.set(vid, reportToVersionMeta(parsed.report, vid, "local_json"));
      } catch {
        // 忽略损坏的本地缓存文件
      }
    }
  } catch {
    // 本地目录尚不存在时忽略
  }

  const versions = Array.from(byVersionId.values())
    .sort((a, b) => {
      if (a.scanDate !== b.scanDate) return a.scanDate < b.scanDate ? 1 : -1;
      return a.savedAt < b.savedAt ? 1 : -1;
    })
    .slice(0, safeLimit);

  return {
    versions,
    availableDates: summarizeAvailableDates(versions),
  };
}

async function readLocalNewHighSnapshot(options?: {
  dateStr?: string;
  versionId?: string;
}): Promise<{ report: NewHighAuditReport; versionId: string } | null> {
  try {
    const files = await readdir(NEW_HIGH_SNAPSHOT_DIR);
    const jsonFiles = files
      .filter((f) => /^\d{4}-\d{2}-\d{2}__.+\.json$/.test(f))
      .sort((a, b) => (a < b ? 1 : -1));

    const validDate =
      options?.dateStr && /^\d{4}-\d{2}-\d{2}$/.test(options.dateStr)
        ? options.dateStr
        : undefined;
    const targetVer = options?.versionId?.trim() || undefined;

    for (const file of jsonFiles) {
      if (validDate && !file.startsWith(`${validDate}__`)) continue;
      try {
        const raw = await readFile(path.join(NEW_HIGH_SNAPSHOT_DIR, file), "utf-8");
        const parsed = JSON.parse(raw) as {
          versionId?: string;
          report?: NewHighAuditReport;
        };
        if (!parsed.report) continue;
        const vid = parsed.versionId || parsed.report.generatedAt;
        if (targetVer && vid !== targetVer) continue;
        return { report: parsed.report, versionId: vid };
      } catch {
        continue;
      }
    }
  } catch {
    // 目录不存在
  }
  return null;
}

/**
 * 读取指定版本、指定日期或最新完整的新高审计归档快照，并同时返回版本与可选日期列表。
 */
export async function readNewHighAuditSnapshot(options?: {
  dateStr?: string;
  versionId?: string;
}): Promise<LoadedNewHighSnapshotResult> {
  const validDate =
    options?.dateStr && /^\d{4}-\d{2}-\d{2}$/.test(options.dateStr)
      ? options.dateStr
      : undefined;
  const targetVer = options?.versionId?.trim() || undefined;

  const listPromise = listNewHighSnapshotVersions(90);

  let foundReport: NewHighAuditReport | null = null;
  let foundVersionId: string | null = null;
  let backend: PersistenceBackend = "none";

  if (isSupabaseServerPersistenceConfigured()) {
    let rows: SupabaseNewHighFullRow[] | null = null;
    if (targetVer) {
      rows = await supabaseRestSelect<SupabaseNewHighFullRow>(
        "new_high_audit_snapshots",
        `select=scan_date,version_id,scan_status,payload_json&version_id=eq.${encodeURIComponent(
          targetVer
        )}&limit=1`
      );
    } else if (validDate) {
      rows = await supabaseRestSelect<SupabaseNewHighFullRow>(
        "new_high_audit_snapshots",
        `select=scan_date,version_id,scan_status,payload_json&scan_date=eq.${encodeURIComponent(
          validDate
        )}&scan_status=eq.complete&order=saved_at.desc&limit=1`
      );
      if (!rows || rows.length === 0) {
        rows = await supabaseRestSelect<SupabaseNewHighFullRow>(
          "new_high_audit_snapshots",
          `select=scan_date,version_id,scan_status,payload_json&scan_date=eq.${encodeURIComponent(
            validDate
          )}&order=saved_at.desc&limit=1`
        );
      }
    } else {
      // 页面初始化默认加载最新完整快照
      rows = await supabaseRestSelect<SupabaseNewHighFullRow>(
        "new_high_audit_snapshots",
        "select=scan_date,version_id,scan_status,payload_json&scan_status=eq.complete&order=scan_date.desc,saved_at.desc&limit=1"
      );
      if (!rows || rows.length === 0) {
        rows = await supabaseRestSelect<SupabaseNewHighFullRow>(
          "new_high_audit_snapshots",
          "select=scan_date,version_id,scan_status,payload_json&order=scan_date.desc,saved_at.desc&limit=1"
        );
      }
    }

    if (rows && rows.length > 0 && rows[0].payload_json) {
      foundReport = rows[0].payload_json;
      foundVersionId = rows[0].version_id || foundReport.generatedAt;
      backend = "supabase";
    }
  }

  if (!foundReport) {
    const localHit = await readLocalNewHighSnapshot({
      dateStr: validDate,
      versionId: targetVer,
    });
    if (localHit) {
      foundReport = localHit.report;
      foundVersionId = localHit.versionId;
      backend = "local_json";
    }
  }

  const { versions, availableDates } = await listPromise;

  if (!foundReport) {
    return {
      report: null,
      versionId: null,
      integrity: null,
      scanOutcome: null,
      storageBackend: "none",
      persistedToCloud: false,
      persistedToLocal: false,
      versions,
      availableDates,
    };
  }

  const integrity = evaluateFullMarketSnapshotIntegrity({
    totalActiveNonSt: foundReport.marketCircuit?.totalActiveNonSt,
    totalListedCatalog: foundReport.marketCircuit?.totalCatalog,
  });

  return {
    report: foundReport,
    versionId: foundVersionId,
    integrity,
    scanOutcome: integrity.isComplete ? "success" : "incomplete",
    storageBackend: backend,
    persistedToCloud: backend === "supabase",
    persistedToLocal: backend === "local_json",
    versions,
    availableDates,
  };
}
