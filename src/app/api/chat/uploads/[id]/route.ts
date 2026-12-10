import fs from "node:fs";
import { NextRequest, NextResponse } from "next/server";
import { readAttachment, toHttpError, validId } from "@/lib/chat/service";
import { requestGuard } from "@/lib/chat/requestGuard";
import { t } from "@/lib/chat/i18n";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

/**
 * 첨부 내려받기. 같은 출처 요청만 받는다(requestGuard).
 * 저장한 mime 그대로, nosniff, 이미지가 아니면 attachment.
 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const guard = requestGuard(request);
  if (guard) return NextResponse.json({ error: guard }, { status: 403, headers: NO_STORE });
  const { id } = await params;
  if (!validId(id)) return NextResponse.json({ error: "Invalid attachment ID" }, { status: 400, headers: NO_STORE });
  try {
    const found = readAttachment(id);
    const bytes = await fs.promises.readFile(found.path);
    const disposition = found.kind === "image" ? "inline" : "attachment";
    return new NextResponse(new Uint8Array(bytes), {
      status: 200,
      headers: {
        "Content-Type": found.mime,
        "Content-Length": String(bytes.byteLength),
        "X-Content-Type-Options": "nosniff",
        "Content-Disposition": `${disposition}; filename*=UTF-8''${encodeURIComponent(found.name)}`,
        "Content-Security-Policy": "default-src 'none'; img-src 'self'; sandbox",
        // 내용은 id 로 고정이다(같은 id 로 바뀌지 않는다).
        "Cache-Control": "private, max-age=86400, immutable",
      },
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return NextResponse.json({ error: t("attach.error.gone") }, { status: 404, headers: NO_STORE });
    const e = toHttpError(error);
    return NextResponse.json(e.body, { status: e.status, headers: NO_STORE });
  }
}
