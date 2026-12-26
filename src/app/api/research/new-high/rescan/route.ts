import { NextResponse } from "next/server";
import {
  isLocalDevRequest,
  isSameOriginBrowserRequest,
} from "@/lib/security/api-guard";
import { getServerAdminSecret } from "@/lib/research/full-market-guard";
import { POST as postNewHigh } from "../route";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

/**
 * POST /api/research/new-high/rescan
 * 前端「强制实时重扫」按钮专用 Next.js 服务端代理 Route Handler：
 * - 校验同源浏览器请求，防止跨站恶意调用；
 * - 仅在服务端读取 `process.env.ADMIN_API_TOKEN` / `process.env.CRON_SECRET` 并附加 `Authorization: Bearer` 头，
 *   严禁向前端或 `NEXT_PUBLIC_*` 泄露任何密钥；
 * - 进程内转发至 `POST /api/research/new-high?force=true`（绕过缓存/休市短路、并发互斥锁 429、完整快照写 Supabase 云端、残缺快照绝不覆盖已有完整快照）。
 */
export async function POST(request: Request) {
  const isDevLocal = isLocalDevRequest(request);
  if (!isDevLocal && !isSameOriginBrowserRequest(request)) {
    return NextResponse.json(
      { error: "禁止跨站或非同源页面触发新高审计重扫。", scanOutcome: "failed" },
      { status: 403, headers: { "Cache-Control": "no-store" } }
    );
  }

  const secret = getServerAdminSecret();
  if (!isDevLocal && !secret.token) {
    return NextResponse.json(
      {
        error:
          "服务端未配置 ADMIN_API_TOKEN 或 CRON_SECRET，无法代理执行新高审计重扫与云端归档。请在 Vercel 环境变量中配置后重试。",
        scanOutcome: "failed",
      },
      { status: 503, headers: { "Cache-Control": "no-store" } }
    );
  }

  const { searchParams } = new URL(request.url);
  const rawBody = (await request.json().catch(() => ({}))) as {
    strictness?: string;
    historySource?: string;
    force?: boolean;
  };
  const strictness = searchParams.get("strictness") ?? rawBody.strictness ?? "standard";
  const historySource = searchParams.get("historySource") ?? rawBody.historySource ?? "auto";

  const targetUrl = new URL(
    `/api/research/new-high?force=true&strictness=${encodeURIComponent(strictness)}`,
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
    body: JSON.stringify({ strictness, historySource, force: true }),
  });

  return postNewHigh(proxiedReq);
}
