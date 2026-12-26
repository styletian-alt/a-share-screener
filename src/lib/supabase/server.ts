/**
 * Supabase 服务端数据持久化客户端（仅限服务端 Route Handler / Server 逻辑调用，严禁在 'use client' 组件中引用）。
 * 采用零额外依赖的官方 PostgREST HTTP API + Service Role Key，兼容 Vercel Serverless 与本地 Node.js，
 * 未配置或云端异常时自动优雅降级至本地 JSON 文件。
 */

export interface SupabaseServerStatus {
  urlConfigured: boolean;
  anonKeyConfigured: boolean;
  serviceRoleConfigured: boolean;
  readyForCloudSync: boolean;
  readyForServerPersistence: boolean;
}

export interface SupabaseConfig {
  url: string;
  serviceRoleKey: string;
}

export interface SupabaseHealthResult {
  configured: boolean;
  reachable: boolean;
  tables: {
    daily_scan_snapshots: boolean;
    period_reviews: boolean;
    market_discovery_snapshots: boolean;
    market_breadth_daily: boolean;
    daily_signal_snapshots: boolean;
    daily_oos_outcomes: boolean;
  };
  error?: string;
}

const DEFAULT_TIMEOUT_MS = 8000;

function readEnvTrim(key: string): string {
  return (process.env[key] ?? "").trim();
}

export function getSupabaseServerConfig(): SupabaseConfig | null {
  const rawUrl = readEnvTrim("NEXT_PUBLIC_SUPABASE_URL") || readEnvTrim("SUPABASE_URL");
  const serviceRoleKey = readEnvTrim("SUPABASE_SERVICE_ROLE_KEY");
  if (!rawUrl || !serviceRoleKey) return null;

  return {
    url: rawUrl.replace(/\/+$/, ""),
    serviceRoleKey,
  };
}

export function isSupabaseServerPersistenceConfigured(): boolean {
  return getSupabaseServerConfig() !== null;
}

export function getSupabaseServerStatus(): SupabaseServerStatus {
  const urlConfigured = Boolean(
    readEnvTrim("NEXT_PUBLIC_SUPABASE_URL") || readEnvTrim("SUPABASE_URL")
  );
  const anonKeyConfigured = Boolean(readEnvTrim("NEXT_PUBLIC_SUPABASE_ANON_KEY"));
  const serviceRoleConfigured = Boolean(readEnvTrim("SUPABASE_SERVICE_ROLE_KEY"));

  return {
    urlConfigured,
    anonKeyConfigured,
    serviceRoleConfigured,
    readyForCloudSync: urlConfigured && anonKeyConfigured,
    readyForServerPersistence: urlConfigured && serviceRoleConfigured,
  };
}

function buildHeaders(
  cfg: SupabaseConfig,
  extra?: Record<string, string>
): Record<string, string> {
  return {
    apikey: cfg.serviceRoleKey,
    Authorization: `Bearer ${cfg.serviceRoleKey}`,
    Accept: "application/json",
    ...(extra ?? {}),
  };
}

/**
 * 查询 Supabase PostgREST 表数据；失败时返回 null，交由调用方优雅降级。
 */
export async function supabaseRestSelect<T>(
  table: string,
  queryParams: string,
  timeoutMs = DEFAULT_TIMEOUT_MS
): Promise<T[] | null> {
  const cfg = getSupabaseServerConfig();
  if (!cfg) return null;

  const qs = queryParams ? `?${queryParams.replace(/^\?/, "")}` : "";
  const url = `${cfg.url}/rest/v1/${encodeURIComponent(table)}${qs}`;

  try {
    const res = await fetch(url, {
      method: "GET",
      headers: buildHeaders(cfg),
      cache: "no-store",
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      console.warn(
        `[supabase] SELECT ${table} failed (${res.status}): ${detail.slice(0, 240)}`
      );
      return null;
    }

    const data = (await res.json()) as unknown;
    return Array.isArray(data) ? (data as T[]) : null;
  } catch (err) {
    console.warn(
      `[supabase] SELECT ${table} error:`,
      err instanceof Error ? err.message : String(err)
    );
    return null;
  }
}

/**
 * 分页全量查询 Supabase PostgREST 表数据，彻底规避 PostgREST 默认 db-max-rows=1000 静默截断。
 * 要求调用方在 baseQueryParams 中提供确定性 order=...（如 order=scan_date.desc,id.desc）。
 * 若任意分页失败则返回 null（Fail-Closed，绝不拿半截分页伪装全量数据）。
 */
export async function supabaseRestSelectAll<T>(
  table: string,
  baseQueryParams: string,
  options?: {
    pageSize?: number;
    maxRows?: number;
    timeoutMs?: number;
    fetchPageImpl?: (offset: number, limit: number) => Promise<T[] | null>;
  }
): Promise<T[] | null> {
  const pageSize = Math.max(1, Math.min(1000, Math.round(options?.pageSize ?? 1000)));
  const maxRows = Math.max(pageSize, Math.round(options?.maxRows ?? 10000));
  const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  // 移除调用方可能残留的 limit/offset 参数，由分页循环统一控制
  const cleanedParts = baseQueryParams
    .replace(/^\?/, "")
    .split("&")
    .filter((part) => part && !/^limit=/i.test(part) && !/^offset=/i.test(part));
  const baseQs = cleanedParts.join("&");

  const all: T[] = [];
  let offset = 0;

  while (all.length < maxRows) {
    const remaining = maxRows - all.length;
    const take = Math.min(pageSize, remaining);
    const page = options?.fetchPageImpl
      ? await options.fetchPageImpl(offset, take)
      : await supabaseRestSelect<T>(
          table,
          `${baseQs ? `${baseQs}&` : ""}limit=${take}&offset=${offset}`,
          timeoutMs
        );

    if (page === null) {
      if (offset > 0) {
        console.warn(
          `[supabase] SELECT_ALL ${table} aborted at offset=${offset} due to page failure`
        );
      }
      return null;
    }

    all.push(...page);
    if (page.length < take) {
      break;
    }
    offset += page.length;
  }

  return all;
}

/**
 * Upsert 写入 Supabase PostgREST 表；返回 true 表示云端落库成功，false 表示失败需降级。
 */
export async function supabaseRestUpsert(
  table: string,
  rows: Record<string, unknown> | Array<Record<string, unknown>>,
  onConflict: string,
  timeoutMs = DEFAULT_TIMEOUT_MS
): Promise<boolean> {
  const cfg = getSupabaseServerConfig();
  if (!cfg) return false;

  const url = `${cfg.url}/rest/v1/${encodeURIComponent(table)}?on_conflict=${encodeURIComponent(
    onConflict
  )}`;

  try {
    const res = await fetch(url, {
      method: "POST",
      headers: buildHeaders(cfg, {
        "Content-Type": "application/json",
        Prefer: "resolution=merge-duplicates,return=minimal",
      }),
      body: JSON.stringify(rows),
      cache: "no-store",
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      console.warn(
        `[supabase] UPSERT ${table} failed (${res.status}): ${detail.slice(0, 240)}`
      );
      return false;
    }

    return true;
  } catch (err) {
    console.warn(
      `[supabase] UPSERT ${table} error:`,
      err instanceof Error ? err.message : String(err)
    );
    return false;
  }
}

/**
 * Upsert 写入 Supabase PostgREST 表并返回插入/更新后的行（用于拿到生成的主键 id 等）。
 */
export async function supabaseRestUpsertReturning<T>(
  table: string,
  rows: Record<string, unknown> | Array<Record<string, unknown>>,
  onConflict: string,
  selectColumns = "*",
  timeoutMs = DEFAULT_TIMEOUT_MS
): Promise<T[] | null> {
  const cfg = getSupabaseServerConfig();
  if (!cfg) return null;

  const url = `${cfg.url}/rest/v1/${encodeURIComponent(table)}?on_conflict=${encodeURIComponent(
    onConflict
  )}&select=${encodeURIComponent(selectColumns)}`;

  try {
    const res = await fetch(url, {
      method: "POST",
      headers: buildHeaders(cfg, {
        "Content-Type": "application/json",
        Prefer: "resolution=merge-duplicates,return=representation",
      }),
      body: JSON.stringify(rows),
      cache: "no-store",
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      console.warn(
        `[supabase] UPSERT RETURNING ${table} failed (${res.status}): ${detail.slice(0, 240)}`
      );
      return null;
    }

    const data = (await res.json()) as unknown;
    return Array.isArray(data) ? (data as T[]) : null;
  } catch (err) {
    console.warn(
      `[supabase] UPSERT RETURNING ${table} error:`,
      err instanceof Error ? err.message : String(err)
    );
    return null;
  }
}

/**
 * 检测 Supabase 连通性以及全部 6 张云端持久化与 OOS 闭环表是否已建好。
 */
export async function testSupabasePersistenceTables(): Promise<SupabaseHealthResult> {
  const cfg = getSupabaseServerConfig();
  if (!cfg) {
    return {
      configured: false,
      reachable: false,
      tables: {
        daily_scan_snapshots: false,
        period_reviews: false,
        market_discovery_snapshots: false,
        market_breadth_daily: false,
        daily_signal_snapshots: false,
        daily_oos_outcomes: false,
      },
      error: "未配置 NEXT_PUBLIC_SUPABASE_URL 或 SUPABASE_SERVICE_ROLE_KEY",
    };
  }

  const checkTable = async (table: string): Promise<{ ok: boolean; err?: string }> => {
    try {
      const res = await fetch(
        `${cfg.url}/rest/v1/${encodeURIComponent(table)}?select=*&limit=1`,
        {
          method: "GET",
          headers: buildHeaders(cfg),
          cache: "no-store",
          signal: AbortSignal.timeout(6000),
        }
      );
      if (res.ok) return { ok: true };
      const text = await res.text().catch(() => "");
      return { ok: false, err: `HTTP ${res.status}: ${text.slice(0, 160)}` };
    } catch (err) {
      return { ok: false, err: err instanceof Error ? err.message : String(err) };
    }
  };

  const [dailyRes, reviewRes, discoveryRes, breadthRes, signalRes, oosRes] = await Promise.all([
    checkTable("daily_scan_snapshots"),
    checkTable("period_reviews"),
    checkTable("market_discovery_snapshots"),
    checkTable("market_breadth_daily"),
    checkTable("daily_signal_snapshots"),
    checkTable("daily_oos_outcomes"),
  ]);

  const reachable =
    dailyRes.ok ||
    reviewRes.ok ||
    discoveryRes.ok ||
    breadthRes.ok ||
    signalRes.ok ||
    oosRes.ok;
  const errors = [
    !dailyRes.ok ? `daily_scan_snapshots(${dailyRes.err})` : null,
    !reviewRes.ok ? `period_reviews(${reviewRes.err})` : null,
    !discoveryRes.ok ? `market_discovery_snapshots(${discoveryRes.err})` : null,
    !breadthRes.ok ? `market_breadth_daily(${breadthRes.err})` : null,
    !signalRes.ok ? `daily_signal_snapshots(${signalRes.err})` : null,
    !oosRes.ok ? `daily_oos_outcomes(${oosRes.err})` : null,
  ].filter(Boolean);

  return {
    configured: true,
    reachable,
    tables: {
      daily_scan_snapshots: dailyRes.ok,
      period_reviews: reviewRes.ok,
      market_discovery_snapshots: discoveryRes.ok,
      market_breadth_daily: breadthRes.ok,
      daily_signal_snapshots: signalRes.ok,
      daily_oos_outcomes: oosRes.ok,
    },
    error: errors.length > 0 ? errors.join("；") : undefined,
  };
}
