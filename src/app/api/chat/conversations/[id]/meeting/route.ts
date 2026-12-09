import { NextRequest, NextResponse } from "next/server";
import { meetingAction } from "@/lib/chat/meetingService";
import { toHttpError, validId } from "@/lib/chat/service";
import { requestGuard } from "@/lib/chat/requestGuard";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

/** 회의 조작: 멈춤·이어서·다음 바퀴·바퀴 더하기·사용자 발언·결론 정리. */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const guard = requestGuard(request);
  if (guard) return NextResponse.json({ error: guard }, { status: 403, headers: NO_STORE });
  const { id } = await params;
  if (!validId(id)) return NextResponse.json({ error: "Invalid conversation ID" }, { status: 400, headers: NO_STORE });
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400, headers: NO_STORE });
  }
  try {
    return NextResponse.json(await meetingAction(id, body), { status: 200, headers: NO_STORE });
  } catch (error) {
    const e = toHttpError(error);
    return NextResponse.json(e.body, { status: e.status, headers: NO_STORE });
  }
}
