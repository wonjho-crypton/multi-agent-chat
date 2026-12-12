import { NextRequest, NextResponse } from "next/server";
import { deleteConversation, getSnapshot, toHttpError, updateConversation, validId } from "@/lib/chat/service";
import { requestGuard } from "@/lib/chat/requestGuard";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const guard = requestGuard(request);
  if (guard) return NextResponse.json({ error: guard }, { status: 403, headers: NO_STORE });
  const { id } = await params;
  if (!validId(id)) return NextResponse.json({ error: "Invalid conversation ID" }, { status: 400, headers: NO_STORE });
  try {
    return NextResponse.json(await getSnapshot(id), { headers: NO_STORE });
  } catch (error) {
    const e = toHttpError(error);
    return NextResponse.json(e.body, { status: e.status, headers: NO_STORE });
  }
}

export async function PATCH(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const guard = requestGuard(request);
  if (guard) return NextResponse.json({ error: guard }, { status: 403, headers: NO_STORE });
  const { id } = await params;
  if (!validId(id)) return NextResponse.json({ error: "Invalid conversation ID" }, { status: 400, headers: NO_STORE });
  let body: { title?: unknown; archived?: unknown; pinned?: unknown };
  try {
    body = (await request.json()) as { title?: unknown; archived?: unknown; pinned?: unknown };
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400, headers: NO_STORE });
  }
  try {
    return NextResponse.json({ conversation: updateConversation(id, { title: body?.title, archived: body?.archived, pinned: body?.pinned }) }, { headers: NO_STORE });
  } catch (error) {
    const e = toHttpError(error);
    return NextResponse.json(e.body, { status: e.status, headers: NO_STORE });
  }
}

/** 대화를 지운다. 진행 중이면 409 — 멈춘 뒤에 지운다. */
export async function DELETE(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const guard = requestGuard(request);
  if (guard) return NextResponse.json({ error: guard }, { status: 403, headers: NO_STORE });
  const { id } = await params;
  if (!validId(id)) return NextResponse.json({ error: "Invalid conversation ID" }, { status: 400, headers: NO_STORE });
  try {
    return NextResponse.json(await deleteConversation(id), { headers: NO_STORE });
  } catch (error) {
    const e = toHttpError(error);
    return NextResponse.json(e.body, { status: e.status, headers: NO_STORE });
  }
}
