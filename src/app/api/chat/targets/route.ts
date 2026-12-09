import { NextRequest, NextResponse } from "next/server";
import { defaultTargets, listTargets, toHttpError } from "@/lib/chat/service";
import { requestGuard } from "@/lib/chat/requestGuard";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

export async function GET(request: NextRequest) {
  const guard = requestGuard(request);
  if (guard) return NextResponse.json({ error: guard }, { status: 403, headers: NO_STORE });
  try {
    return NextResponse.json({ targets: await listTargets(), defaultTargets: defaultTargets() }, { headers: NO_STORE });
  } catch (error) {
    const e = toHttpError(error);
    return NextResponse.json(e.body, { status: e.status, headers: NO_STORE });
  }
}
