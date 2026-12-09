import { NextRequest, NextResponse } from "next/server";
import { toHttpError } from "@/lib/chat/service";
import { getSettingsView, updateSettings } from "@/lib/chat/settingsService";
import { requestGuard } from "@/lib/chat/requestGuard";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

export async function GET(request: NextRequest) {
  const guard = requestGuard(request);
  if (guard) return NextResponse.json({ error: guard }, { status: 403, headers: NO_STORE });
  try {
    return NextResponse.json({ settings: await getSettingsView() }, { headers: NO_STORE });
  } catch (error) {
    const e = toHttpError(error);
    return NextResponse.json(e.body, { status: e.status, headers: NO_STORE });
  }
}

export async function PUT(request: NextRequest) {
  const guard = requestGuard(request);
  if (guard) return NextResponse.json({ error: guard }, { status: 403, headers: NO_STORE });
  let body: unknown;
  try {
    body = JSON.parse(await request.text());
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400, headers: NO_STORE });
  }
  try {
    return NextResponse.json({ settings: await updateSettings(body) }, { headers: NO_STORE });
  } catch (error) {
    const e = toHttpError(error);
    return NextResponse.json(e.body, { status: e.status, headers: NO_STORE });
  }
}
