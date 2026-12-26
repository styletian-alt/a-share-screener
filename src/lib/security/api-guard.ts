import { createHash, timingSafeEqual } from "node:crypto";

/**
 * 服务端安全守卫模块（Batch 1 P0 安全止血）：
 * 1. Cron 鉴权严格 Fail-Closed（未配置 CRON_SECRET 时非开发环境一律拒绝，使用恒定时间比对）；
 * 2. 敏感写库 / ?force=true / 外部联调接口统一支持管理员 Bearer 令牌、同源校验与冷却锁（防 DoS 与额度耗尽）。
 */

export type CronAuthResult =
  | { ok: true }
  | { ok: false; status: 401 | 503; error: string };

export type SensitiveGuardResult =
  | { ok: true; isAdmin: boolean }
  | { ok: false; status: 401 | 403 | 429 | 503; error: string; retryAfterSec?: number };

const cooldownRegistry = new Map<string, number>();
const MAX_COOLDOWN_KEYS = 256;

export function clearApiGuardStateForTest(): void {
  cooldownRegistry.clear();
}

/**
 * 基于 SHA-256 摘要的恒定时间字符串比对，避免长度与字节级计时侧信道泄露。
 */
export function timingSafeEqualSecret(actual: string, expected: string): boolean {
  const aHash = createHash("sha256").update(actual, "utf8").digest();
  const bHash = createHash("sha256").update(expected, "utf8").digest();
  return timingSafeEqual(aHash, bHash);
}

function getRequestHost(request: Request): string {
  const forwarded = request.headers.get("x-forwarded-host")?.split(",")[0]?.trim();
  if (forwarded) return forwarded.toLowerCase();
  const host = request.headers.get("host")?.trim();
  if (host) return host.toLowerCase();
  try {
    return new URL(request.url).host.toLowerCase();
  } catch {
    return "";
  }
}

function isLocalDevHost(host: string): boolean {
  const h = host.split(":")[0].toLowerCase().replace(/^\[|\]$/g, "");
  return h === "localhost" || h === "127.0.0.1" || h === "::1";
}

/**
 * 判断当前请求是否来自本地开发服务（NODE_ENV === "development" 且本机回环地址）。
 */
export function isLocalDevRequest(request: Request): boolean {
  return process.env.NODE_ENV === "development" && isLocalDevHost(getRequestHost(request));
}

function getConfiguredAdminSecrets(): {
  adminToken: string;
  cronSecret: string;
  hasAnySecret: boolean;
} {
  const adminToken = (process.env.ADMIN_API_TOKEN ?? "").trim();
  const cronSecret = (process.env.CRON_SECRET ?? "").trim();
  return {
    adminToken,
    cronSecret,
    hasAnySecret: Boolean(adminToken || cronSecret),
  };
}

/**
 * 校验请求是否携带合法的管理员/定时任务 Bearer 凭证（支持 ADMIN_API_TOKEN 或 CRON_SECRET）。
 */
export function isAdminBearerAuthorized(request: Request): boolean {
  const auth = (request.headers.get("authorization") ?? "").trim();
  if (!auth.startsWith("Bearer ")) return false;
  const { adminToken, cronSecret } = getConfiguredAdminSecrets();
  if (adminToken && timingSafeEqualSecret(auth, `Bearer ${adminToken}`)) {
    return true;
  }
  if (cronSecret && timingSafeEqualSecret(auth, `Bearer ${cronSecret}`)) {
    return true;
  }
  return false;
}

/**
 * 定时任务专用鉴权（严格 Fail-Closed）：
 * - 生产/预览环境下若未配置 CRON_SECRET，一律返回 503 拒绝执行，绝不放行；
 * - 仅允许本地开发环境（NODE_ENV === "development" 且本机回环地址）在未配密钥时调试；
 * - 配置 CRON_SECRET 后（任何环境）均强制恒定时间校验 Authorization: Bearer <CRON_SECRET>。
 */
export function verifyCronAuthorization(request: Request): CronAuthResult {
  const secret = (process.env.CRON_SECRET ?? "").trim();
  if (!secret) {
    if (
      process.env.NODE_ENV === "development" &&
      isLocalDevHost(getRequestHost(request))
    ) {
      return { ok: true };
    }
    return {
      ok: false,
      status: 503,
      error: "服务端未配置 CRON_SECRET，按 Fail-Closed 策略拒绝执行定时任务。",
    };
  }

  const auth = (request.headers.get("authorization") ?? "").trim();
  if (!auth || !timingSafeEqualSecret(auth, `Bearer ${secret}`)) {
    return {
      ok: false,
      status: 401,
      error: "Unauthorized",
    };
  }

  return { ok: true };
}

/**
 * 同源浏览器请求校验：
 * - 若携带 Sec-Fetch-Site，必须为 same-origin；
 * - 必须携带 Origin 或 Referer 且其 host 与当前服务 host 完全一致。
 */
export function isSameOriginBrowserRequest(request: Request): boolean {
  const expectedHost = getRequestHost(request);
  if (!expectedHost) return false;

  const fetchSite = request.headers.get("sec-fetch-site")?.trim().toLowerCase();
  if (fetchSite && fetchSite !== "same-origin") {
    return false;
  }

  const origin = request.headers.get("origin")?.trim();
  if (origin) {
    try {
      return new URL(origin).host.toLowerCase() === expectedHost;
    } catch {
      return false;
    }
  }

  const referer = request.headers.get("referer")?.trim();
  if (referer) {
    try {
      return new URL(referer).host.toLowerCase() === expectedHost;
    } catch {
      return false;
    }
  }

  return false;
}

/**
 * 进程内路由级冷却锁（防高频刷接口耗尽同花顺/巨潮额度或触发 Serverless DoS）。
 */
export function consumeRouteCooldown(
  bucketKey: string,
  cooldownMs: number,
  nowMs = Date.now()
): { allowed: true } | { allowed: false; retryAfterSec: number } {
  if (cooldownMs <= 0) return { allowed: true };

  const expiresAt = cooldownRegistry.get(bucketKey);
  if (expiresAt !== undefined && expiresAt > nowMs) {
    const retryAfterSec = Math.max(1, Math.ceil((expiresAt - nowMs) / 1000));
    return { allowed: false, retryAfterSec };
  }

  if (cooldownRegistry.size >= MAX_COOLDOWN_KEYS) {
    for (const [k, exp] of cooldownRegistry.entries()) {
      if (exp <= nowMs) cooldownRegistry.delete(k);
    }
    if (cooldownRegistry.size >= MAX_COOLDOWN_KEYS) {
      const oldestKey = cooldownRegistry.keys().next().value;
      if (oldestKey !== undefined) cooldownRegistry.delete(oldestKey);
    }
  }

  cooldownRegistry.set(bucketKey, nowMs + cooldownMs);
  return { allowed: true };
}

/**
 * 敏感操作统一守卫（覆盖写库接口、?force=true 重扫、外部联调代理）：
 * - 携带有效 ADMIN_API_TOKEN 或 CRON_SECRET Bearer 令牌 -> 直接放行（isAdmin: true）；
 * - requireAdminInProd=true 的纯写库/运维接口 -> 非管理员在生产环境一律拒绝（Fail-Closed）；
 * - 若服务端显式配置了 ADMIN_API_TOKEN -> 所有敏感操作强制要求管理员 Bearer 令牌；
 * - 未配置 ADMIN_API_TOKEN 且允许页面只读/非破坏性触发的接口 -> 强制同源浏览器校验 + 冷却锁，
 *   并返回 isAdmin: false 供路由降级为禁止覆写云端表与定时槽位。
 */
export function guardSensitiveOperation(
  request: Request,
  options: {
    routeKey: string;
    cooldownMs: number;
    requireAdminInProd?: boolean;
  }
): SensitiveGuardResult {
  if (isAdminBearerAuthorized(request)) {
    return { ok: true, isAdmin: true };
  }

  const { adminToken, hasAnySecret } = getConfiguredAdminSecrets();
  const isDevLocal =
    process.env.NODE_ENV === "development" && isLocalDevHost(getRequestHost(request));

  if (options.requireAdminInProd && !isDevLocal) {
    if (!hasAnySecret) {
      return {
        ok: false,
        status: 503,
        error:
          "服务端未配置管理员鉴权密钥（ADMIN_API_TOKEN 或 CRON_SECRET），按 Fail-Closed 策略拒绝匿名写库/运维操作。",
      };
    }
    return {
      ok: false,
      status: 401,
      error:
        "该操作需要管理员鉴权（Authorization: Bearer <ADMIN_API_TOKEN 或 CRON_SECRET>）。",
    };
  }

  // 若部署者已显式配置 ADMIN_API_TOKEN，则严格要求所有敏感操作携带管理员令牌
  if (adminToken && !isDevLocal) {
    return {
      ok: false,
      status: 401,
      error: "该敏感操作已启用管理员令牌保护，请提供 Authorization: Bearer <ADMIN_API_TOKEN>。",
    };
  }

  // 未启用 ADMIN_API_TOKEN 时，对前端可触发接口实施同源校验 + 冷却锁，且 isAdmin=false 禁止写覆云端定时表
  if (!isDevLocal && !isSameOriginBrowserRequest(request)) {
    return {
      ok: false,
      status: 403,
      error: "禁止跨站或无同源上下文调用敏感接口，请通过站点页面或携带管理员令牌访问。",
    };
  }

  const cd = consumeRouteCooldown(options.routeKey, options.cooldownMs);
  if (!cd.allowed) {
    return {
      ok: false,
      status: 429,
      retryAfterSec: cd.retryAfterSec,
      error: `操作过于频繁，已触发冷却保护，请 ${cd.retryAfterSec} 秒后重试。`,
    };
  }

  return { ok: true, isAdmin: false };
}
