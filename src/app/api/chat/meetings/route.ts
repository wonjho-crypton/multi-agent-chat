import { NextRequest, NextResponse } from "next/server";
import { createMeeting } from "@/lib/chat/meetingService";
import { toHttpError } from "@/lib/chat/service";
import { requestGuard } from "@/lib/chat/requestGuard";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

/** 회의를 연다. 202: 접수만 하고 돌려준다 — 첫 발언은 서버에서 이어서 시작한다. */
export async function POST(request: NextRequest) {
  const guard = requestGuard(request);
  if (guard) return NextResponse.json({ error: guard }, { status: 403, headers: NO_STORE });
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400, headers: NO_STORE });
  }
  try {
    return NextResponse.json(await createMeeting(body), { status: 202, headers: NO_STORE });
  } catch (error) {
    const e = toHttpError(error);
    return NextResponse.json(e.body, { status: e.status, headers: NO_STORE });
  }
}
