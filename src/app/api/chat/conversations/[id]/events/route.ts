import { NextRequest, NextResponse } from "next/server";
import { readEvents, toHttpError, validId } from "@/lib/chat/service";
import { requestGuard } from "@/lib/chat/requestGuard";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

/**
 * after 보다 큰 기록을 돌려준다. wait(0~20초) 가 있으면 새 기록이 생기거나 시간이 다 될 때까지 붙잡는다.
 * 깨우는 것은 프로세스 안의 알림이다 — 연결마다 DB 를 도는 타이머를 만들지 않는다.
 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const guard = requestGuard(request);
  if (guard) return NextResponse.json({ error: guard }, { status: 403, headers: NO_STORE });
  const { id } = await params;
  if (!validId(id)) return NextResponse.json({ error: "Invalid conversation ID" }, { status: 400, headers: NO_STORE });
  try {
    const q = request.nextUrl.searchParams;
    return NextResponse.json(await readEvents(id, q.get("after"), q.get("wait"), request.signal), { headers: NO_STORE });
  } catch (error) {
    const e = toHttpError(error);
    return NextResponse.json(e.body, { status: e.status, headers: NO_STORE });
  }
}
