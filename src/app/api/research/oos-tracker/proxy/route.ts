import { NextResponse } from "next/server";
import {
  consumeRouteCooldown,
  isLocalDevRequest,
  isSameOriginBrowserRequest,
} from "@/lib/security/api-guard";
import {
  getServerAdminSecret,
  releaseOperationLock,
  tryAcquireOperationLock,
} from "@/lib/research/full-market-guard";
import { POST as postOosTracker } from "../route";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

const ALLOWED_OOS_ACTIONS = new Set(["freeze", "backfill", "both"]);

/**
 * POST /api/research/oos-tracker/proxy?action=freeze|backfill|both
 * 前端「冻结今日双池信号」与「回填 T+1/T+5 实盘结果」专用 Next.js 服务端鉴权代理 Route Handler：
 * - 校验同源浏览器请求（阻断 CSRF/外部匿名滥用）；
 * - 实施按 action 粒度的并发互斥锁与 60 秒冷却保护；
 * - 仅在服务端读取 `process.env.ADMIN_API_TOKEN` 或 `process.env.CRON_SECRET` 并附加 `Authorization: Bearer` 头，
 *   严禁向浏览器或 `NEXT_PUBLIC_*` 泄露任何密钥；
 * - 进程内直接调用 `POST /api/research/oos-tracker`，彻底规避 Vercel Deployment Protection 拦截自请求。
 */
export async function POST(request: Request) {
  const isDevLocal = isLocalDevRequest(request);
  if (!isDevLocal && !isSameOriginBrowserRequest(request)) {
    return NextResponse.json(
      { ok: false, error: "禁止跨站或非同源页面调用 OOS 冻结/回填代理接口。" },
      { status: 403, headers: { "Cache-Control": "no-store" } }
    );
  }

  const { searchParams } = new URL(request.url);
  const rawBody = (await request.json().catch(() => ({}))) as { action?: string };
  const action = (searchParams.get("action") || rawBody.action || "").trim();

  if (!ALLOWED_OOS_ACTIONS.has(action)) {
    return NextResponse.json(
      { ok: false, error: "无效的操作类型，仅支持 freeze、backfill 或 both。" },
      { status: 400, headers: { "Cache-Control": "no-store" } }
    );
  }

  const secret = getServerAdminSecret();
  if (!isDevLocal && !secret.token) {
    return NextResponse.json(
      {
        ok: false,
        error:
          "服务端未配置管理员鉴权密钥（ADMIN_API_TOKEN 或 CRON_SECRET），请在 Vercel 环境变量中核对配置后重试。",
      },
      { status: 503, headers: { "Cache-Control": "no-store" } }
    );
  }

  const lockKey = `oos-tracker-proxy:${action}`;
  const lock = tryAcquireOperationLock(lockKey);
  if (!lock.acquired) {
    return NextResponse.json(
      {
        ok: false,
        error: `当前 OOS「${action === "freeze" ? "冻结双池信号" : "回填实盘结果"}」任务正在执行中（已运行 ${lock.elapsedSec}s），请勿重复点击。`,
        retryAfterSec: lock.retryAfterSec,
      },
      {
        status: 429,
        headers: {
          "Cache-Control": "no-store",
          "Retry-After": String(lock.retryAfterSec),
        },
      }
    );
  }

  try {
    const cd = consumeRouteCooldown(`oos-tracker-proxy:cd:${action}`, 60_000);
    if (!cd.allowed) {
      return NextResponse.json(
        {
          ok: false,
          error: `该 OOS 操作触发防频繁点击冷却，请 ${cd.retryAfterSec} 秒后再试。`,
          retryAfterSec: cd.retryAfterSec,
        },
        {
          status: 429,
          headers: {
            "Cache-Control": "no-store",
            "Retry-After": String(cd.retryAfterSec),
          },
        }
      );
    }

    const targetUrl = new URL(
      `/api/research/oos-tracker?action=${encodeURIComponent(action)}`,
      request.url
    );
    const forwardedHeaders = new Headers();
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
    });

    return await postOosTracker(proxiedReq);
  } finally {
    releaseOperationLock(lockKey);
  }
}
