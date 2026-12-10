import { NextRequest, NextResponse } from "next/server";
import { toHttpError } from "@/lib/chat/service";
import { getAppStatus } from "@/lib/chat/statusService";
import { requestGuard } from "@/lib/chat/requestGuard";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

/** 앱 전체에서 실행 중인 답의 수와 각각이 하는 일. */
export async function GET(request: NextRequest) {
  const guard = requestGuard(request);
  if (guard) return NextResponse.json({ error: guard }, { status: 403, headers: NO_STORE });
  try {
    return NextResponse.json(await getAppStatus(), { headers: NO_STORE });
  } catch (error) {
    const e = toHttpError(error);
    return NextResponse.json(e.body, { status: e.status, headers: NO_STORE });
  }
}
