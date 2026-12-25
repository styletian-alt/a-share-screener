import { readFile } from "node:fs/promises";
import path from "node:path";
import { NextResponse } from "next/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/research/chinext-20cm
 * 读取 Python 盘后扫描与样本外回测引擎产出的真实结果文件（data/research/chinext-20cm-latest.json）。
 * 若尚未运行管道，返回 available: false，绝不虚构任何回测数字。
 */
export async function GET() {
  const filePath = path.join(process.cwd(), "data", "research", "chinext-20cm-latest.json");
  try {
    const raw = await readFile(filePath, "utf-8");
    const data = JSON.parse(raw) as Record<string, unknown>;
    return NextResponse.json(
      { available: true, data },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch {
    return NextResponse.json(
      {
        available: false,
        note: "尚未执行 scripts/pipeline/chinext_20cm_engine.py 生成真实样本外回测与扫描结果。",
      },
      { headers: { "Cache-Control": "no-store" } }
    );
  }
}
