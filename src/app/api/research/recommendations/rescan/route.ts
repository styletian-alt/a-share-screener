import { NextResponse } from "next/server";
import {
  isLocalDevRequest,
  isSameOriginBrowserRequest,
} from "@/lib/security/api-guard";
import { getServerAdminSecret } from "@/lib/research/full-market-guard";
import { POST as postRecommendations } from "../route";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

/**
 * POST /api/research/recommendations/rescan
 * 前端「立即刷新扫描（全市场两阶段漏斗）」专用 Next.js 服务端代理 Route Handler：
 * - 校验同源浏览器上下文，阻断跨站恶意调用；
 * - 仅在服务端读取 `process.env.ADMIN_API_TOKEN` / `process.env.CRON_SECRET` 并附加 `Authorization: Bearer` 头，
 *   严禁将任何密钥暴露给前端代码或响应头；
 * - 进程内转发至 `POST /api/research/recommendations`（继承并发互斥锁、完整性防覆写门禁与 Supabase 云端归档）。
 */
export async function POST(request: Request) {
  const isDevLocal = isLocalDevRequest(request);
  if (!isDevLocal && !isSameOriginBrowserRequest(request)) {
    return NextResponse.json(
      { error: "禁止跨站或非页面来源触发四大体系全市场重扫。" },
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
    force?: boolean;
    slot?: string;
    bypassCache?: boolean;
  };
  const force = searchParams.get("force") === "true" || rawBody.force !== false;
  const slot = rawBody.slot ?? searchParams.get("slot") ?? undefined;
  const bypassCache = Boolean(rawBody.bypassCache);

  const targetUrl = new URL(
    force
      ? "/api/research/recommendations?force=true"
      : "/api/research/recommendations",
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

  const proxiedReq = new Request(targetUrl.toString(), {
    method: "POST",
    headers: forwardedHeaders,
    body: JSON.stringify({ force, slot, bypassCache }),
  });

  return postRecommendations(proxiedReq);
}
