import { NextRequest, NextResponse } from "next/server";
import { toHttpError } from "@/lib/chat/service";
import { checkLocalConnection } from "@/lib/chat/settingsService";
import { requestGuard } from "@/lib/chat/requestGuard";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

/** 저장된 Local 서버 주소로 모델 목록을 읽어 본다. */
export async function POST(request: NextRequest) {
  const guard = requestGuard(request);
  if (guard) return NextResponse.json({ error: guard }, { status: 403, headers: NO_STORE });
  try {
    return NextResponse.json({ result: await checkLocalConnection() }, { headers: NO_STORE });
  } catch (error) {
    const e = toHttpError(error);
    return NextResponse.json(e.body, { status: e.status, headers: NO_STORE });
  }
}
