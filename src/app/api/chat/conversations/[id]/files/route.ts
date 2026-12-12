import { NextRequest, NextResponse } from "next/server";
import { listConversationFiles, openConversationFile, toHttpError, validId } from "@/lib/chat/service";
import { requestGuard } from "@/lib/chat/requestGuard";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

/**
 * 회의·단계 진행의 작업 폴더에 있는 자료. path 가 없으면 목록(ConversationFilesResponse), 있으면 그 파일을 내려받는다.
 * 보호는 다른 주소와 같다(requestGuard): 이 앱의 주소(Host)로 온 같은 출처 요청만 받는다. 거기에 nosniff, CSP sandbox 를 붙이고
 * 이미지·PDF 도 모두 attachment 로 보낸다(브라우저가 이 주소에서 바로 열지 않는다). 저장하지 않게 no-store.
 * 작업 폴더 밖(.. · 절대 경로 · 심볼릭 링크)과 숨기는 파일은 404. 크기 상한 없이 흘려보낸다.
 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const guard = requestGuard(request);
  if (guard) return NextResponse.json({ error: guard }, { status: 403, headers: NO_STORE });
  const { id } = await params;
  if (!validId(id)) return NextResponse.json({ error: "Invalid conversation ID" }, { status: 400, headers: NO_STORE });
  try {
    const relative = request.nextUrl.searchParams.get("path");
    if (relative === null) return NextResponse.json(listConversationFiles(id), { headers: NO_STORE });
    const file = openConversationFile(id, relative);
    // PDF 만 미리 보기 창(iframe)에서 열 수 있게 inline 으로 보낸다. PDF 보기는 sandbox 안에서 그려지지 않아 그 줄만 뺀다.
    // 그 밖(HTML·SVG 포함)은 늘 attachment + sandbox 다 — 이 주소에서 스크립트가 돌지 않는다.
    const inlinePdf = request.nextUrl.searchParams.get("inline") === "1" && file.mime === "application/pdf";
    return new NextResponse(file.body, {
      status: 200,
      headers: {
        "Content-Type": file.mime,
        "Content-Length": String(file.size),
        "X-Content-Type-Options": "nosniff",
        "Content-Disposition": `${inlinePdf ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(file.name)}`,
        "Content-Security-Policy": inlinePdf ? "default-src 'none'; frame-ancestors 'self'" : "default-src 'none'; img-src 'self'; sandbox",
        ...NO_STORE,
      },
    });
  } catch (error) {
    const e = toHttpError(error);
    return NextResponse.json(e.body, { status: e.status, headers: NO_STORE });
  }
}
