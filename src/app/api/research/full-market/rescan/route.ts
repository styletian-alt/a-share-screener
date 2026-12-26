import { NextResponse } from "next/server";
import {
  isLocalDevRequest,
  isSameOriginBrowserRequest,
} from "@/lib/security/api-guard";
import { getServerAdminSecret } from "@/lib/research/full-market-guard";
import { POST as postFullMarket } from "../route";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

/**
 * POST /api/research/full-market/rescan
 * 前端「立即重扫全市场 5,225 股」专用 Next.js 服务端代理 Route Handler：
 * - 校验同源浏览器上下文，阻断跨站恶意调用；
 * - 仅在服务端读取 `process.env.ADMIN_API_TOKEN` / `process.env.CRON_SECRET` 并附加 `Authorization: Bearer` 头，
 *   严禁将任何密钥暴露给前端代码或响应头；
 * - 直接进程内转发至 `POST /api/research/full-market`（继承并发互斥锁、5 分钟冷却、休市缓存保护与 Supabase 云端持久化）。
 */
export async function POST(request: Request) {
  const isDevLocal = isLocalDevRequest(request);
  if (!isDevLocal && !isSameOriginBrowserRequest(request)) {
    return NextResponse.json(
      { error: "禁止跨站或非页面来源触发全市场重扫。" },
      { status: 403, headers: { "Cache-Control": "no-store" } }
    );
  }

  const secret = getServerAdminSecret();
  if (!isDevLocal && !secret.token) {
    return NextResponse.json(
      {
        error:
          "服务端未配置 ADMIN_API_TOKEN 或 CRON_SECRET，无法代理执行全市场重扫与云端归档。请在 Vercel 环境变量中配置后重试。",
      },
      { status: 503, headers: { "Cache-Control": "no-store" } }
    );
  }

  const { searchParams } = new URL(request.url);
  const rawBody = (await request.json().catch(() => ({}))) as {
    lookbackDays?: number;
    force?: boolean;
  };
  const lookbackDays = Math.min(30, Math.max(1, Number(rawBody.lookbackDays ?? 7) || 7));
  const force = searchParams.get("force") === "true" || Boolean(rawBody.force);

  const targetUrl = new URL(
    force ? "/api/research/full-market?force=true" : "/api/research/full-market",
    request.url
  );
  const forwardedHeaders = new Headers({
    "Content-Type": "application/json",
  });
  for (const h of ["host", "x-forwarded-host", "origin", "referer", "sec-fetch-site"]) {
    const val = request.headers.get(h);
    if (val) forwardedHeaders.set(h, val);
  }
  if (secret.token) {
    forwardedHeaders.set("Authorization", `Bearer ${secret.token}`);
  }

  // 前端主动重扫携带 force=true 绕过休市日短路，但仍严格受完整性门禁、互斥锁与 5 分钟新鲜度保护（bypassCache: false）
  const proxiedReq = new Request(targetUrl.toString(), {
    method: "POST",
    headers: forwardedHeaders,
    body: JSON.stringify({ lookbackDays, force, bypassCache: false }),
  });

  return postFullMarket(proxiedReq);
}
