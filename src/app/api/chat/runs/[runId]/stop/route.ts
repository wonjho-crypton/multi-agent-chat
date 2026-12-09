import { NextRequest, NextResponse } from "next/server";
import { stopChatRun, toHttpError, validId } from "@/lib/chat/service";
import { requestGuard } from "@/lib/chat/requestGuard";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

/** 중단 버튼만 실행을 멈춘다. 받은 부분 답은 남긴다. */
export async function POST(request: NextRequest, { params }: { params: Promise<{ runId: string }> }) {
  const guard = requestGuard(request);
  if (guard) return NextResponse.json({ error: guard }, { status: 403, headers: NO_STORE });
  const { runId } = await params;
  if (!validId(runId)) return NextResponse.json({ error: "Invalid run ID" }, { status: 400, headers: NO_STORE });
  try {
    return NextResponse.json(await stopChatRun(runId), { headers: NO_STORE });
  } catch (error) {
    const e = toHttpError(error);
    return NextResponse.json(e.body, { status: e.status, headers: NO_STORE });
  }
}
