import { getSupabaseServerStatus } from "@/lib/supabase/server";
import type { DataMode, ThsAuthMode, ThsEnvStatus } from "./types";

export const FUYAO_DEFAULT_BASE_URL = "https://fuyao.aicubes.cn";
export const FUYAO_PRICES_SNAPSHOT_PATH = "/api/a-share/prices/snapshot";
export const FUYAO_VALUATIONS_SNAPSHOT_PATH = "/api/a-share/valuations/snapshot";
export const FUYAO_HISTORICAL_BATCH_PATH = "/api/a-share/prices/historical-batch";
export const FUYAO_FINANCIAL_INDICATORS_PATH = "/api/a-share/financials/indicators";

const DEFAULT_ALLOWED_HOST_PATTERNS = [
  "fuyao.aicubes.cn",
  "*.aicubes.cn",
  "*.10jqka.com.cn",
  "*.51ifind.com",
  "*.iwencai.com",
  "*.hexin.cn",
];

const ALLOWED_AUTH_MODES: ThsAuthMode[] = [
  "fuyao",
  "bearer",
  "access_token",
  "refresh_token",
  "custom_header",
];

export interface ResolvedThsServerConfig {
  defaultDataMode: DataMode;
  baseUrl: string;
  quotesPath: string;
  tokenPath: string;
  authMode: ThsAuthMode;
  authHeaderName: string;
  apiToken: string;
  refreshToken: string;
  stockCodes: string[];
  fetch52wHistory: boolean;
  timeoutMs: number;
  allowedHostPatterns: string[];
  allowCustomHost: boolean;
}

export function parseAuthMode(raw: string | undefined): ThsAuthMode {
  const normalized = (raw ?? "").trim().toLowerCase();
  if (ALLOWED_AUTH_MODES.includes(normalized as ThsAuthMode)) {
    return normalized as ThsAuthMode;
  }
  return "fuyao";
}

export function parseDataMode(raw: string | undefined | null): DataMode {
  return raw?.trim().toLowerCase() === "mock" ? "mock" : "auto";
}

export function readThsServerConfig(): ResolvedThsServerConfig {
  const authMode = parseAuthMode(process.env.THS_AUTH_MODE);
  const envBaseUrl = (process.env.THS_API_BASE_URL ?? "").trim().replace(/\/+$/, "");
  // 官方 fuyao 模式下若未显式填写 Base URL，默认使用 https://fuyao.aicubes.cn
  const baseUrl = envBaseUrl || (authMode === "fuyao" ? FUYAO_DEFAULT_BASE_URL : "");

  const defaultQuotesPath =
    authMode === "fuyao" ? FUYAO_PRICES_SNAPSHOT_PATH : "/api/v1/quotes";
  const quotesPathRaw = (process.env.THS_API_QUOTES_PATH ?? defaultQuotesPath).trim();
  const quotesPath = quotesPathRaw.startsWith("/") ? quotesPathRaw : `/${quotesPathRaw}`;

  const tokenPathRaw = (process.env.THS_API_TOKEN_PATH ?? "/api/v1/get_access_token").trim();
  const tokenPath = tokenPathRaw.startsWith("/") ? tokenPathRaw : `/${tokenPathRaw}`;

  const defaultHeader = authMode === "fuyao" ? "X-api-key" : "X-API-Key";
  const authHeaderName =
    (process.env.THS_API_AUTH_HEADER ?? defaultHeader).trim() || defaultHeader;

  // 兼容官方仓库推荐的 HITHINK_FINANCE_API_KEY 以及通用 THS_API_TOKEN
  const apiToken = (
    process.env.HITHINK_FINANCE_API_KEY ??
    process.env.THS_API_TOKEN ??
    ""
  ).trim();
  const refreshToken = (process.env.THS_REFRESH_TOKEN ?? "").trim();

  const stockCodes = (process.env.THS_API_STOCK_CODES ?? "")
    .split(",")
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean);

  const fetch52wHistory =
    (process.env.THS_FETCH_52W_HISTORY ?? "").trim().toLowerCase() === "true";

  const timeoutRaw = Number(process.env.THS_API_TIMEOUT_MS ?? 7000);
  const timeoutMs = Number.isFinite(timeoutRaw)
    ? Math.min(15000, Math.max(1500, Math.round(timeoutRaw)))
    : 7000;

  const extraPatterns = (process.env.THS_API_ALLOWED_HOSTS ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

  const allowedHostPatterns = [...DEFAULT_ALLOWED_HOST_PATTERNS, ...extraPatterns];
  if (baseUrl) {
    try {
      const host = new URL(baseUrl).hostname.toLowerCase();
      if (host && !allowedHostPatterns.includes(host)) {
        allowedHostPatterns.push(host);
      }
    } catch {
      // ignore invalid env URL; handled during request
    }
  }

  const allowCustomHost =
    (process.env.THS_ALLOW_CUSTOM_HOST ?? "").trim().toLowerCase() === "true";

  return {
    defaultDataMode: parseDataMode(process.env.THS_DATA_MODE),
    baseUrl,
    quotesPath,
    tokenPath,
    authMode,
    authHeaderName,
    apiToken,
    refreshToken,
    stockCodes,
    fetch52wHistory,
    timeoutMs,
    allowedHostPatterns,
    allowCustomHost,
  };
}

export function isThsConfigReady(config: ResolvedThsServerConfig): boolean {
  if (!config.baseUrl) return false;
  if (config.authMode === "refresh_token") {
    return Boolean(config.refreshToken || config.apiToken);
  }
  return Boolean(config.apiToken);
}

function maskHost(rawUrl: string): string | null {
  if (!rawUrl) return null;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.hostname.toLowerCase() === "fuyao.aicubes.cn") {
      return "fuyao.aicubes.cn";
    }
    const parts = parsed.hostname.split(".");
    if (parts.length <= 2) return parsed.hostname;
    return `${parts[0].slice(0, 3)}***.${parts.slice(-2).join(".")}`;
  } catch {
    return "(无效 URL)";
  }
}

export function getPublicThsEnvStatus(): ThsEnvStatus {
  const cfg = readThsServerConfig();
  return {
    defaultDataMode: cfg.defaultDataMode,
    hasBaseUrl: Boolean(cfg.baseUrl),
    baseUrlHostMasked: maskHost(cfg.baseUrl),
    authMode: cfg.authMode,
    hasApiToken: Boolean(cfg.apiToken),
    hasRefreshToken: Boolean(cfg.refreshToken),
    fetch52wHistory: cfg.fetch52wHistory,
    quotesPath: cfg.quotesPath,
    tokenPath: cfg.tokenPath,
    timeoutMs: cfg.timeoutMs,
    allowCustomHost: cfg.allowCustomHost,
    allowedHostPatterns: cfg.allowedHostPatterns,
    thsReady: isThsConfigReady(cfg),
    supabase: getSupabaseServerStatus(),
  };
}

function isBlockedPrivateHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    h === "localhost" ||
    h.endsWith(".localhost") ||
    h.endsWith(".local") ||
    h.endsWith(".internal") ||
    h === "metadata.google.internal"
  ) {
    return true;
  }

  if (
    h === "::1" ||
    h === "0:0:0:0:0:0:0:1" ||
    h.startsWith("fc") ||
    h.startsWith("fd") ||
    h.startsWith("fe80:")
  ) {
    return true;
  }

  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (ipv4Match) {
    const [, a, b] = ipv4Match.map(Number);
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }

  return false;
}

function matchesHostPattern(hostname: string, pattern: string): boolean {
  const h = hostname.toLowerCase();
  const p = pattern.toLowerCase().trim();
  if (!p) return false;
  if (p.startsWith("*.")) {
    const suffix = p.slice(1);
    return h.endsWith(suffix) && h.length > suffix.length;
  }
  return h === p;
}

/**
 * 校验外部 API URL，防止 SSRF 与明文 HTTP 泄露密钥
 */
export function validateSafeExternalUrl(
  rawUrl: string,
  options: { allowedPatterns: string[]; enforceAllowlist: boolean }
): { ok: true; url: URL } | { ok: false; reason: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, reason: "接口地址格式不正确，需包含完整 https:// 协议" };
  }

  if (parsed.protocol !== "https:") {
    return { ok: false, reason: "出于密钥安全考虑，仅允许使用 HTTPS 接口地址" };
  }

  if (parsed.username || parsed.password) {
    return { ok: false, reason: "接口地址中不允许直接包含账号密码" };
  }

  const hostname = parsed.hostname.toLowerCase();
  if (isBlockedPrivateHost(hostname)) {
    return { ok: false, reason: "禁止访问内网、本机或云元数据地址" };
  }

  if (options.enforceAllowlist) {
    const allowed = options.allowedPatterns.some((pattern) =>
      matchesHostPattern(hostname, pattern)
    );
    if (!allowed) {
      return {
        ok: false,
        reason: `域名 ${hostname} 不在白名单内。请使用 fuyao.aicubes.cn 或在 Vercel 配置 THS_API_ALLOWED_HOSTS`,
      };
    }
  }

  return { ok: true, url: parsed };
}

export function sanitizeHeaderName(raw: string): string {
  const cleaned = raw.trim();
  if (!/^[A-Za-z0-9-]+$/.test(cleaned)) {
    return "X-api-key";
  }
  const blocked = new Set(["host", "content-length", "connection", "transfer-encoding", "cookie"]);
  if (blocked.has(cleaned.toLowerCase())) {
    return "X-api-key";
  }
  return cleaned;
}

export function normalizeRelativePath(raw: string | undefined, fallback: string): string {
  const value = (raw ?? "").trim();
  if (!value) return fallback;
  if (/^https?:\/\//i.test(value) || value.startsWith("//")) return fallback;
  return value.startsWith("/") ? value : `/${value}`;
}
