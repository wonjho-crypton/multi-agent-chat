import { CHAT_IMAGE_MIMES, CHAT_LIMITS, CHAT_TEXT_EXTENSIONS } from "./types.ts";

export type PreviewFile = { name: string; size: number; path?: string; mime?: string };
export type PreviewKind = "markdown" | "text" | "pdf" | "image" | "file";

export function previewKind({ name, mime }: PreviewFile): PreviewKind {
  if (mime && CHAT_IMAGE_MIMES.includes(mime)) return "image";
  if (mime === "application/pdf" || /\.pdf$/i.test(name)) return "pdf";
  if (/\.(png|jpe?g|gif|webp)$/i.test(name)) return "image";
  if (/\.(md|markdown)$/i.test(name)) return "markdown";
  // HTML and SVG stay downloads. Source files are displayed only as plain text.
  const ext = name.slice(name.lastIndexOf(".")).toLowerCase();
  if (ext !== ".html" && (CHAT_TEXT_EXTENSIONS.includes(ext) || ext === ".cjs" || ext === ".sh")) return "text";
  return "file";
}

export const TEXT_LIMIT = 400_000;

/** A partial text preview must never be shared as the original file. */
type PreviewRead = File | { text: string; cut: true } | null;

export async function readPreviewFile(response: Response, info: PreviewFile): Promise<PreviewRead> {
  if (!response.ok || !response.body) throw new Error("File unavailable");
  const kind = previewKind(info);
  const type = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  if (type === "text/html" || (kind === "pdf" && type !== "application/pdf")) throw new Error("Unexpected file type");

  const text = kind === "markdown" || kind === "text";
  const large = Number(response.headers.get("content-length")) > CHAT_LIMITS.maxFileBytes;
  if (large && !text) {
    await response.body.cancel();
    return null;
  }
  // Count decoded bytes too. The length header can be missing or refer to compressed data.
  const limit = large ? TEXT_LIMIT * 4 : CHAT_LIMITS.maxFileBytes;
  const reader = response.body.getReader();
  const parts: BlobPart[] = [];
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (bytes + value.byteLength > limit) {
      await reader.cancel();
      if (!text) return null;
      parts.push(value.slice(0, Math.max(0, TEXT_LIMIT * 4 - bytes)));
      const prefix = await new Blob(parts).slice(0, TEXT_LIMIT * 4).text();
      return { text: prefix.slice(0, TEXT_LIMIT), cut: true };
    }
    parts.push(value.slice());
    bytes += value.byteLength;
  }
  const file = new File(parts, info.name, { type: type || info.mime || "application/octet-stream" });
  if (kind === "pdf" && await file.slice(0, 5).text() !== "%PDF-") throw new Error("Invalid PDF");
  return file;
}
