import { NextResponse } from "next/server";
import { getPublicThsEnvStatus } from "@/lib/data/ths-config";

export async function GET() {
  const status = getPublicThsEnvStatus();
  return NextResponse.json(status, {
    headers: {
      "Cache-Control": "no-store",
    },
  });
}
