import { NextRequest, NextResponse } from "next/server";
import { synthesizeTurn, toHttpError, validId } from "@/lib/chat/service";
import { requestGuard } from "@/lib/chat/requestGuard";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string; turnId: string }> }) {
  const guard = requestGuard(request);
  if (guard) return NextResponse.json({ error: guard }, { status: 403, headers: NO_STORE });
  const { id, turnId } = await params;
  if (!validId(id) || !validId(turnId)) return NextResponse.json({ error: "Invalid ID" }, { status: 400, headers: NO_STORE });
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400, headers: NO_STORE });
  }
  try {
    return NextResponse.json(await synthesizeTurn(id, turnId, body), { status: 202, headers: NO_STORE });
  } catch (error) {
    const e = toHttpError(error);
    return NextResponse.json(e.body, { status: e.status, headers: NO_STORE });
  }
}
