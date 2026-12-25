import { NextResponse } from "next/server";
import { getSupabaseServerStatus } from "@/lib/supabase/server";
import { createSnapshotFingerprint } from "@/lib/research/scorers";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/research/archive
 * 返回云端归档存储状态（Supabase 是否已配置）与统一规范提醒，绝不返回虚构样本。
 */
export async function GET() {
  const supabase = getSupabaseServerStatus();
  return NextResponse.json(
    {
      storageMode: supabase.readyForCloudSync ? "supabase_ready" : "local_browser_immutable",
      supabase,
      immutableEnforced: true,
      note: supabase.readyForCloudSync
        ? "已检测到 Supabase 环境变量，可在执行 schema.sql 后切换至云端不可篡改预测档案库。"
        : "当前未配置 Supabase，预测档案采用本机浏览器只追加（Append-Only）冻结存储；配置 Supabase 后可同步云端。",
    },
    { headers: { "Cache-Control": "no-store" } }
  );
}

/**
 * POST /api/research/archive
 * 服务端校验预测快照必填要素（统一规范第 6、9 条）并生成防篡改指纹。
 */
export async function POST(request: Request) {
  try {
    const body = (await request.json()) as Record<string, unknown>;
    const stockCode = String(body.stockCode ?? "").trim().toUpperCase();
    const stockName = String(body.stockName ?? "").trim();
    const coreThesis = String(body.coreThesis ?? "").trim();
    const systemId = String(body.systemId ?? "").trim();

    if (!stockCode || !stockName || !coreThesis || !systemId) {
      return NextResponse.json(
        {
          ok: false,
          error: "缺少必填研究要素（股票代码、名称、所属体系与核心推荐理由），按统一规范禁止入档。",
        },
        { status: 400 }
      );
    }

    const frozenAt = new Date().toISOString();
    const snapshotHash = createSnapshotFingerprint({
      ...body,
      stockCode,
      stockName,
      coreThesis,
      frozenAt,
    });

    return NextResponse.json(
      {
        ok: true,
        frozenAt,
        snapshotHash,
        immutable: true,
      },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch {
    return NextResponse.json(
      { ok: false, error: "请求体格式无效" },
      { status: 400 }
    );
  }
}
