import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import { getSupabaseServerStatus } from "@/lib/supabase/server";
import type { DataMode, ThsAuthMode, ThsEnvStatus } from "./types";

export const FUYAO_DEFAULT_BASE_URL = "https://fuyao.aicubes.cn";
export const FUYAO_PRICES_SNAPSHOT_PATH = "/api/a-share/prices/snapshot";
export const FUYAO_VALUATIONS_SNAPSHOT_PATH = "/api/a-share/valuations/snapshot";
export const FUYAO_HISTORICAL_BATCH_PATH = "/api/a-share/prices/historical-batch";
export const FUYAO_FINANCIAL_INDICATORS_PATH = "/api/a-share/financials/indicators";

// Batch 1 P0 收紧默认域名白名单：移除宽泛通配子域，仅保留官方明确 API 域名（自定义网关可通过 THS_API_ALLOWED_HOSTS 显式放行）
const DEFAULT_ALLOWED_HOST_PATTERNS = [
  "fuyao.aicubes.cn",
  "quantapi.51ifind.com",
  "ft.10jqka.com.cn",
  "api.iwencai.com",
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

function readNonEmptyEnv(key: string): string | undefined {
  const raw = process.env[key];
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function readThsServerConfig(): ResolvedThsServerConfig {
  const authMode = parseAuthMode(readNonEmptyEnv("THS_AUTH_MODE"));
  const envBaseUrl = (readNonEmptyEnv("THS_API_BASE_URL") ?? "").replace(/\/+$/, "");
  // 官方 fuyao 模式下若未显式填写 Base URL，默认使用 https://fuyao.aicubes.cn
  const baseUrl = envBaseUrl || (authMode === "fuyao" ? FUYAO_DEFAULT_BASE_URL : "");

  const defaultQuotesPath =
    authMode === "fuyao" ? FUYAO_PRICES_SNAPSHOT_PATH : "/api/v1/quotes";
  const quotesPathRaw = readNonEmptyEnv("THS_API_QUOTES_PATH") ?? defaultQuotesPath;
  const quotesPath = quotesPathRaw.startsWith("/") ? quotesPathRaw : `/${quotesPathRaw}`;

  const tokenPathRaw = readNonEmptyEnv("THS_API_TOKEN_PATH") ?? "/api/v1/get_access_token";
  const tokenPath = tokenPathRaw.startsWith("/") ? tokenPathRaw : `/${tokenPathRaw}`;

  const defaultHeader = authMode === "fuyao" ? "X-api-key" : "X-API-Key";
  const authHeaderName = readNonEmptyEnv("THS_API_AUTH_HEADER") ?? defaultHeader;

  // 兼容官方仓库推荐的 HITHINK_FINANCE_API_KEY 以及通用 THS_API_TOKEN（空串绝不短路回退！）
  const apiToken =
    readNonEmptyEnv("HITHINK_FINANCE_API_KEY") ??
    readNonEmptyEnv("THS_API_TOKEN") ??
    "";
  const refreshToken = readNonEmptyEnv("THS_REFRESH_TOKEN") ?? "";

  const stockCodes = (readNonEmptyEnv("THS_API_STOCK_CODES") ?? "")
    .split(",")
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean);

  const fetch52wHistory =
    (readNonEmptyEnv("THS_FETCH_52W_HISTORY") ?? "").toLowerCase() === "true";

  const timeoutStr = readNonEmptyEnv("THS_API_TIMEOUT_MS");
  const timeoutRaw = timeoutStr !== undefined ? Number(timeoutStr) : 7000;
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

function isPrivateOrReservedIpv4Octets(a: number, b: number, c: number, d: number): boolean {
  if (
    !Number.isInteger(a) ||
    !Number.isInteger(b) ||
    !Number.isInteger(c) ||
    !Number.isInteger(d) ||
    a < 0 ||
    a > 255 ||
    b < 0 ||
    b > 255 ||
    c < 0 ||
    c > 255 ||
    d < 0 ||
    d > 255
  ) {
    return true;
  }
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 Loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 Link-local & Cloud Metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 TEST-NET-1
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24
  if (a >= 224) return true; // Multicast & Reserved (224.0.0.0/4, 240.0.0.0/4)
  return false;
}

function parseIpv6Hextets(rawIp: string): number[] | null {
  const withoutZone = rawIp.split("%")[0].toLowerCase().replace(/^\[|\]$/g, "");
  if (!withoutZone.includes(":")) return null;

  // 若包含 IPv4 点分尾缀（如 ::ffff:127.0.0.1），转换为两个 16-bit hex 段
  let normalized = withoutZone;
  const lastColon = normalized.lastIndexOf(":");
  const tail = normalized.slice(lastColon + 1);
  if (tail.includes(".")) {
    const octets = tail.split(".").map(Number);
    if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
      return null;
    }
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    normalized = `${normalized.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const parts = normalized.split("::");
  if (parts.length > 2) return null;

  const left = parts[0] ? parts[0].split(":").filter(Boolean) : [];
  const right = parts.length === 2 && parts[1] ? parts[1].split(":").filter(Boolean) : [];
  const missing = 8 - (left.length + right.length);
  if (parts.length === 1 && left.length !== 8) return null;
  if (parts.length === 2 && missing < 1) return null;

  const full = parts.length === 2 ? [...left, ...Array(missing).fill("0"), ...right] : left;
  if (full.length !== 8) return null;

  const hextets: number[] = [];
  for (const seg of full) {
    if (!/^[0-9a-f]{1,4}$/.test(seg)) return null;
    hextets.push(parseInt(seg, 16));
  }
  return hextets;
}

export function isPrivateOrReservedIp(rawIp: string): boolean {
  const ip = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, "").split("%")[0];
  if (!ip) return true;

  const ipVer = isIP(ip);
  if (ipVer === 4) {
    const [a, b, c, d] = ip.split(".").map(Number);
    return isPrivateOrReservedIpv4Octets(a, b, c, d);
  }

  if (ipVer === 6) {
    const h = parseIpv6Hextets(ip);
    if (!h) return true;
    const isAllZeroPrefix5 = h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0;
    // :: (unspecified), ::1 (loopback), ::/96 (IPv4-compatible)
    if (isAllZeroPrefix5 && h[5] === 0) return true;
    // ::ffff:0:0/96 (IPv4-mapped IPv6，含 Node URL 规范化的 ::ffff:7f00:1 / ::ffff:a9fe:a9fe)
    if (isAllZeroPrefix5 && h[5] === 0xffff) {
      const a = (h[6] >> 8) & 0xff;
      const b = h[6] & 0xff;
      const c = (h[7] >> 8) & 0xff;
      const d = h[7] & 0xff;
      return isPrivateOrReservedIpv4Octets(a, b, c, d);
    }
    if ((h[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 Unique Local
    if ((h[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 Link-local
    if ((h[0] & 0xffc0) === 0xfec0) return true; // fec0::/10 Site-local
    if ((h[0] & 0xff00) === 0xff00) return true; // ff00::/8 Multicast
    if (h[0] === 0x0064 && h[1] === 0xff9b) return true; // 64:ff9b::/96 NAT64
    if (h[0] === 0x0100 && h[1] === 0 && h[2] === 0 && h[3] === 0) return true; // 100::/64 Discard
    if (h[0] === 0x2001 && h[1] === 0x0db8) return true; // 2001:db8::/32 Documentation
    if (h[0] === 0x2001 && h[1] === 0x0000) return true; // 2001::/32 Teredo
    if (h[0] === 0x2002) return true; // 2002::/16 6to4
    return false;
  }

  return true;
}

function isBlockedPrivateHost(hostname: string): boolean {
  const h = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (!h) return true;

  if (
    h === "localhost" ||
    h.endsWith(".localhost") ||
    h.endsWith(".local") ||
    h.endsWith(".internal") ||
    h === "metadata.google.internal" ||
    h === "metadata.aws.internal"
  ) {
    return true;
  }

  if (isIP(h.split("%")[0]) !== 0) {
    return isPrivateOrReservedIp(h);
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
 * 校验外部 API URL（同步静态校验），防止明文 HTTP、字面内网/IPv4映射IPv6 与未授权域名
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

/**
 * 异步 DNS 解析 + 全量 A/AAAA 公网校验（防 DNS Rebinding / 外部域名解析至内网或云元数据 IP）。
 */
export async function validateSafeExternalUrlWithDns(
  rawUrl: string,
  options: { allowedPatterns: string[]; enforceAllowlist: boolean }
): Promise<{ ok: true; url: URL } | { ok: false; reason: string }> {
  const staticCheck = validateSafeExternalUrl(rawUrl, options);
  if (!staticCheck.ok) return staticCheck;

  const host = staticCheck.url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host) !== 0) {
    return isPrivateOrReservedIp(host)
      ? { ok: false, reason: "禁止访问内网、本机或云元数据地址" }
      : staticCheck;
  }

  try {
    const records = await dnsLookup(host, { all: true, verbatim: true });
    if (!Array.isArray(records) || records.length === 0) {
      return { ok: false, reason: `域名 ${host} DNS 解析无有效结果，已按 Fail-Closed 拦截` };
    }
    for (const rec of records) {
      if (isPrivateOrReservedIp(rec.address)) {
        return {
          ok: false,
          reason: `域名 ${host} 解析到内网或保留地址，已按 SSRF 防护拦截`,
        };
      }
    }
    return staticCheck;
  } catch {
    return {
      ok: false,
      reason: `域名 ${host} DNS 解析失败，已按 Fail-Closed 拦截外发请求`,
    };
  }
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
