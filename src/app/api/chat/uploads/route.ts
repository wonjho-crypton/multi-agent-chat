import { NextRequest, NextResponse } from "next/server";
import { toHttpError, uploadAttachment } from "@/lib/chat/service";
import { CHAT_LIMITS } from "@/lib/chat/types";
import { requestGuard } from "@/lib/chat/requestGuard";
import { t } from "@/lib/chat/i18n";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };
/** multipart 머리·경계 여유. 이보다 큰 본문은 읽기 전에 거절한다. */
const MAX_BODY = Math.max(CHAT_LIMITS.maxFileBytes, CHAT_LIMITS.maxImageBytes) + 1024 * 1024;

/** multipart/form-data, 필드 `file` 하나 → UploadResponse. 저장 이름은 서버가 만든 id 다. */
export async function POST(request: NextRequest) {
  const guard = requestGuard(request);
  if (guard) return NextResponse.json({ error: guard }, { status: 403, headers: NO_STORE });
  const length = Number(request.headers.get("content-length") ?? "");
  if (Number.isFinite(length) && length > MAX_BODY) {
    return NextResponse.json({ error: t("attach.error.fileMax", { mb: Math.round(CHAT_LIMITS.maxFileBytes / 1024 / 1024) }) }, { status: 413, headers: NO_STORE });
  }
  let file: FormDataEntryValue | null;
  try {
    const form = await request.formData();
    const files = form.getAll("file");
    if (files.length !== 1) return NextResponse.json({ error: t("attach.error.oneFile") }, { status: 400, headers: NO_STORE });
    file = files[0];
  } catch {
    return NextResponse.json({ error: t("attach.error.multipart") }, { status: 400, headers: NO_STORE });
  }
  if (!file || typeof file === "string") return NextResponse.json({ error: t("attach.error.noFile") }, { status: 400, headers: NO_STORE });
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    return NextResponse.json(uploadAttachment({ name: file.name, mime: file.type, bytes }), { status: 201, headers: NO_STORE });
  } catch (error) {
    const e = toHttpError(error);
    return NextResponse.json(e.body, { status: e.status, headers: NO_STORE });
  }
}
