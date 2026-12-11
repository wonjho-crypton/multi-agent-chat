import { NextRequest, NextResponse } from "next/server";
import { planRelayFromMeeting } from "@/lib/chat/relayPlan";
import { toHttpError, validId } from "@/lib/chat/service";
import { requestGuard } from "@/lib/chat/requestGuard";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

/** Drafts a relay (steps · task) from a meeting. Starts nothing — the setup screen shows it for the user to edit. */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const guard = requestGuard(request);
  if (guard) return NextResponse.json({ error: guard }, { status: 403, headers: NO_STORE });
  const { id } = await params;
  if (!validId(id)) return NextResponse.json({ error: "Invalid conversation ID" }, { status: 400, headers: NO_STORE });
  try {
    return NextResponse.json(await planRelayFromMeeting(id), { headers: NO_STORE });
  } catch (error) {
    const e = toHttpError(error);
    return NextResponse.json(e.body, { status: e.status, headers: NO_STORE });
  }
}
