import { NextRequest, NextResponse } from "next/server";
import { requestGuard } from "@/lib/chat/requestGuard";
import { getUpdateInfo } from "@/lib/chat/updateCheck";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

/** 이 앱보다 높은 릴리스가 있는지. 하루 한 번만 GitHub 에 묻는다. */
export async function GET(request: NextRequest) {
  const guard = requestGuard(request);
  if (guard) return NextResponse.json({ error: guard }, { status: 403, headers: NO_STORE });
  return NextResponse.json(await getUpdateInfo(), { headers: NO_STORE });
}
