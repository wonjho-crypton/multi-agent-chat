import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { nowIso, type Row } from "./db.ts";
import { uploadDir } from "./paths.ts";
import { t } from "./i18n/index.ts";
import { CHAT_FILE_EXTENSIONS, CHAT_IMAGE_MIMES, CHAT_LIMITS, CHAT_TEXT_EXTENSIONS, type ChatAttachment } from "./types.ts";

/**
 * 첨부(사진·파일). 서버가 만든 id + 확장자로만 저장한다 — 사용자가 준 이름은 경로에 쓰지 않는다.
 * 폴더 0700, 파일 0600. 메타는 chat_attachments.
 */

export class AttachmentError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export { uploadDir };

function ensureUploadDir(): string {
  const dir = uploadDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(dir, 0o700); } catch { /* 소유자가 아니면 그대로 */ }
  return dir;
}

const IMAGE_EXT: Record<string, string> = { "image/png": ".png", "image/jpeg": ".jpg", "image/webp": ".webp", "image/gif": ".gif" };
const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);
/** 파일 mime 은 사용자가 준 값을 믿지 않고 확장자로 정한다. */
const FILE_MIME: Record<string, string> = {
  ".pdf": "application/pdf",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".json": "application/json",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xls": "application/vnd.ms-excel",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".ppt": "application/vnd.ms-powerpoint",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

/** 내용 앞머리(매직 바이트)로 이미지 형식을 판정한다. 모르면 null. */
export function sniffImageMime(bytes: Uint8Array): string | null {
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, Math.min(bytes.byteLength, 16));
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.length >= 6 && (b.subarray(0, 6).toString("latin1") === "GIF87a" || b.subarray(0, 6).toString("latin1") === "GIF89a")) return "image/gif";
  if (b.length >= 12 && b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WEBP") return "image/webp";
  return null;
}

/** 화면에 보일 이름. 경로·제어문자를 떼고 길이를 줄인다(저장 경로에는 쓰지 않는다). */
export function cleanUploadName(raw: string): string {
  const base = raw.split(/[\\/]/).pop() ?? "";
   
  const one = base.replace(/[\u0000-\u001f\u007f]/g, "").replace(/\s+/g, " ").trim();
  return (one || "file").slice(-200);
}

export function attachmentUrl(id: string): string {
  return `/api/chat/uploads/${encodeURIComponent(id)}`;
}

function rowToAttachment(row: Row): ChatAttachment {
  const id = String(row.id);
  return { id, kind: row.kind === "image" ? "image" : "file", name: String(row.name), mime: String(row.mime), size: Number(row.size), url: attachmentUrl(id) };
}

export interface StoredAttachment extends ChatAttachment {
  path: string;
}

export function storedPath(storedName: string): string {
  return path.join(uploadDir(), storedName);
}

/** 검증하고 저장한다. 실패하면 AttachmentError(400/413). */
export function saveUpload(db: DatabaseSync, input: { name: string; mime: string; bytes: Uint8Array }): ChatAttachment {
  const name = cleanUploadName(input.name || "");
  const ext = path.extname(name).toLowerCase();
  const declared = (input.mime || "").split(";")[0].trim().toLowerCase();
  const size = input.bytes.byteLength;
  if (size === 0) throw new AttachmentError(400, t("attach.error.empty"));
  const wantsImage = CHAT_IMAGE_MIMES.includes(declared) || IMAGE_EXTENSIONS.has(ext);
  let kind: "image" | "file";
  let mime: string;
  let storedExt: string;
  if (wantsImage) {
    const sniffed = sniffImageMime(input.bytes);
    if (!sniffed || !CHAT_IMAGE_MIMES.includes(sniffed)) throw new AttachmentError(400, t("attach.error.imageType"));
    if (size > CHAT_LIMITS.maxImageBytes) throw new AttachmentError(413, t("attach.error.imageMax", { mb: Math.round(CHAT_LIMITS.maxImageBytes / 1024 / 1024) }));
    kind = "image";
    mime = sniffed;
    storedExt = IMAGE_EXT[sniffed];
  } else {
    if (!CHAT_FILE_EXTENSIONS.includes(ext)) throw new AttachmentError(400, t("attach.error.fileType", { files: t("attach.fileHint") }));
    if (size > CHAT_LIMITS.maxFileBytes) throw new AttachmentError(413, t("attach.error.fileMax", { mb: Math.round(CHAT_LIMITS.maxFileBytes / 1024 / 1024) }));
    kind = "file";
    // 표에 없는 글 파일(코드 등)은 그냥 글로 내려 준다 — 내려받기 응답은 nosniff·attachment 라 브라우저가 실행하지 않는다.
    mime = FILE_MIME[ext] ?? (CHAT_TEXT_EXTENSIONS.includes(ext) ? "text/plain; charset=utf-8" : "application/octet-stream");
    storedExt = ext;
  }
  const id = randomUUID();
  const storedName = `${id}${storedExt}`;
  const dir = ensureUploadDir();
  const file = path.join(dir, storedName);
  fs.writeFileSync(file, input.bytes, { mode: 0o600, flag: "wx" });
  try {
    db.prepare(`INSERT INTO chat_attachments (id, kind, name, mime, size, stored_name, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`).run(id, kind, name, mime, size, storedName, nowIso());
  } catch (error) {
    try { fs.unlinkSync(file); } catch { /* 무시 */ }
    throw error;
  }
  return { id, kind, name, mime, size, url: attachmentUrl(id) };
}

export function getStoredAttachment(db: DatabaseSync, id: string): StoredAttachment | null {
  const row = db.prepare(`SELECT * FROM chat_attachments WHERE id = ?`).get(id) as Row | undefined;
  if (!row) return null;
  const storedName = String(row.stored_name);
  // 저장 이름은 서버가 만든 것이지만, 폴더 밖을 가리키지 않는지 한 번 더 본다.
  if (!/^[0-9a-f-]{36}\.[a-z0-9]+$/.test(storedName)) return null;
  return { ...rowToAttachment(row), path: storedPath(storedName) };
}

/** 전송 때 받은 id 목록을 확인한다. 없는 id·중복·개수 초과는 400. */
export function resolveAttachmentIds(db: DatabaseSync, raw: unknown): ChatAttachment[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new AttachmentError(400, t("attach.error.idsFormat"));
  const ids = [...new Set(raw)];
  if (ids.length > CHAT_LIMITS.maxAttachments) throw new AttachmentError(400, t("attach.error.max", { max: CHAT_LIMITS.maxAttachments }));
  return ids.map((id) => {
    if (typeof id !== "string" || !id) throw new AttachmentError(400, t("attach.error.id"));
    const found = getStoredAttachment(db, id);
    if (!found || !fs.existsSync(found.path)) throw new AttachmentError(400, t("attach.error.missing"));
    const { path: _path, ...pub } = found;
    void _path;
    return pub;
  });
}

/** 첨부의 저장 경로(없으면 null). 실행 준비 때 쓴다. */
export function attachmentPath(db: DatabaseSync, id: string): string | null {
  return getStoredAttachment(db, id)?.path ?? null;
}
