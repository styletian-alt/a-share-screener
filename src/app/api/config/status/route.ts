import { NextResponse } from "next/server";
import { getPublicThsEnvStatus } from "@/lib/data/ths-config";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  const status = getPublicThsEnvStatus();
  return NextResponse.json(status, {
    headers: {
      "Cache-Control": "no-store",
    },
  });
}
