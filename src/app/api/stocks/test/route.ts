import { NextRequest, NextResponse } from "next/server";
import { fetchFromThsApi, getStocksSnapshot } from "@/lib/data/ths-adapter";
import {
  isThsConfigReady,
  parseAuthMode,
  parseDataMode,
  readThsServerConfig,
  validateSafeExternalUrl,
} from "@/lib/data/ths-config";
import { guardSensitiveOperation } from "@/lib/security/api-guard";
import type { TestConnectionResponse, ThsAuthMode } from "@/lib/data/types";

interface RawTestBody {
  mode?: unknown;
  baseUrl?: unknown;
  quotesPath?: unknown;
  tokenPath?: unknown;
  authMode?: unknown;
  authHeaderName?: unknown;
  token?: unknown;
  includeItems?: unknown;
}

function asOptionalString(val: unknown): string | undefined {
  return typeof val === "string" && val.trim() ? val.trim() : undefined;
}

/**
 * 临时连接测试接口：仅接受 POST 请求体，防止密钥出现在 URL/访问日志中。
 * 后端对自定义 Base URL 执行严格 HTTPS + 防 SSRF + 白名单域名校验，且绝不回显密钥。
 */
export async function POST(request: NextRequest) {
  let body: RawTestBody;
  try {
    body = (await request.json()) as RawTestBody;
  } catch {
    return NextResponse.json({ ok: false, error: "请求体必须为合法 JSON" }, { status: 400 });
  }

  const mode = parseDataMode(asOptionalString(body.mode) ?? "auto");
  const baseUrl = asOptionalString(body.baseUrl);
  const quotesPath = asOptionalString(body.quotesPath);
  const tokenPath = asOptionalString(body.tokenPath);
  const authModeRaw = asOptionalString(body.authMode);
  const authMode: ThsAuthMode | undefined = authModeRaw ? parseAuthMode(authModeRaw) : undefined;
  const authHeaderName = asOptionalString(body.authHeaderName);
  const token = asOptionalString(body.token);
  const includeItems = body.includeItems === true;

  if (mode === "mock") {
    const mockData = await getStocksSnapshot({ mode: "mock" });
    const response: TestConnectionResponse = {
      ok: true,
      latencyMs: 0,
      count: mockData.items.length,
      sampleKeys: Object.keys(mockData.items[0] ?? {}),
      meta: mockData.meta,
      ...(includeItems ? { items: mockData.items } : {}),
    };
    return NextResponse.json(response, { headers: { "Cache-Control": "no-store" } });
  }

  const envCfg = readThsServerConfig();
  const thsEnvConfigured = isThsConfigReady(envCfg);

  // 若用户在设置面板填入了自定义 URL、路径、请求头或 Token，走临时 override 校验链路
  const hasOverride = Boolean(
    baseUrl || token || quotesPath || tokenPath || authMode || authHeaderName
  );
  // 若尝试访问白名单之外的自定义域名（即便服务端开了 THS_ALLOW_CUSTOM_HOST=true），强制要求管理员鉴权
  const targetsNonAllowlistedHost = Boolean(
    baseUrl &&
      !validateSafeExternalUrl(baseUrl, {
        allowedPatterns: envCfg.allowedHostPatterns,
        enforceAllowlist: true,
      }).ok
  );

  const guard = guardSensitiveOperation(request, {
    routeKey: "stocks:test",
    cooldownMs: 15_000,
    requireAdminInProd: targetsNonAllowlistedHost,
  });
  if (!guard.ok) {
    const headers: Record<string, string> = { "Cache-Control": "no-store" };
    if (guard.retryAfterSec) headers["Retry-After"] = String(guard.retryAfterSec);
    return NextResponse.json(
      { ok: false, error: guard.error },
      { status: guard.status, headers }
    );
  }

  try {
    const live = await fetchFromThsApi(
      hasOverride
        ? {
            baseUrl,
            quotesPath,
            tokenPath,
            authMode,
            authHeaderName,
            token,
          }
        : undefined
    );

    const response: TestConnectionResponse = {
      ok: true,
      latencyMs: live.latencyMs,
      count: live.items.length,
      sampleKeys: live.sampleKeys,
      requestId: live.requestId,
      meta: {
        source: "ths",
        requestedMode: "auto",
        asOf: live.asOfMs ? new Date(live.asOfMs).toISOString() : new Date().toISOString(),
        asOfLabel: "刚刚同步",
        marketStatusLabel: "同花顺金融数据已连通",
        fallbackUsed: false,
        fallbackReason: null,
        requestId: live.requestId,
        partialNotice: live.partialNotice,
        totalCount: live.items.length,
        thsEnvConfigured,
        latencyMs: live.latencyMs,
      },
      ...(includeItems ? { items: live.items } : {}),
    };

    return NextResponse.json(response, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    const message = error instanceof Error ? error.message : "连接测试失败";
    const fallback = await getStocksSnapshot({ mode: "mock" });
    const response: TestConnectionResponse = {
      ok: false,
      latencyMs: 0,
      count: 0,
      sampleKeys: [],
      error: message,
      meta: {
        ...fallback.meta,
        requestedMode: "auto",
        fallbackUsed: true,
        fallbackReason: `${message}（已保留演示快照）`,
      },
    };
    return NextResponse.json(response, {
      status: 200,
      headers: { "Cache-Control": "no-store" },
    });
  }
}
