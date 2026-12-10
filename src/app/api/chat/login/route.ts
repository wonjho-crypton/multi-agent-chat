import { NextRequest, NextResponse } from "next/server";
import { isLocalRequest, requestGuard } from "@/lib/chat/requestGuard";
import { loginAction, LoginError, loginView } from "@/lib/chat/toolLogin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

/** 구독 도구의 계정별 로그인 상태와 남은 한도. 쓰는 사람이 적은 계정 이름과 상태만 돌려준다 — 계정 정보(이메일 등)는 싣지 않는다. */
export async function GET(request: NextRequest) {
  const guard = requestGuard(request);
  if (guard) return NextResponse.json({ error: guard }, { status: 403, headers: NO_STORE });
  const fresh = request.nextUrl.searchParams.get("fresh") === "1";
  return NextResponse.json({ login: await loginView({ local: isLocalRequest(request), fresh }) }, { headers: NO_STORE });
}

/** 로그인 시작·취소, 로그아웃, 계정 추가·고르기·빼기. 고르기와 취소 말고는 이 컴퓨터에서 연 화면에서만 받는다. */
export async function POST(request: NextRequest) {
  const guard = requestGuard(request);
  if (guard) return NextResponse.json({ error: guard }, { status: 403, headers: NO_STORE });
  let body: unknown;
  try {
    body = JSON.parse(await request.text());
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400, headers: NO_STORE });
  }
  try {
    return NextResponse.json({ login: await loginAction(body, isLocalRequest(request)) }, { headers: NO_STORE });
  } catch (error) {
    const status = error instanceof LoginError ? error.status : 500;
    return NextResponse.json({ error: error instanceof Error ? error.message : String(error) }, { status, headers: NO_STORE });
  }
}
