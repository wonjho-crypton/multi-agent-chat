import { test } from "node:test";
import assert from "node:assert/strict";
import { previewKind, readPreviewFile, TEXT_LIMIT } from "../src/lib/chat/filePreview.ts";
import { CHAT_TEXT_EXTENSIONS, CHAT_LIMITS } from "../src/lib/chat/types.ts";
import { workFileMime } from "../src/lib/chat/workFiles.ts";

test("Office files retain their original bytes, name and type for sharing", async () => {
  const bytes = Uint8Array.of(80, 75, 3, 4, 255, 0);
  for (const ext of ["DOC", "DOCX", "PPT", "PPTX", "XLS", "XLSX"]) {
    const name = "report." + ext;
    const info = { name, size: bytes.length };
    assert.equal(previewKind(info), "file");
    const mime = workFileMime(name);
    assert.match(mime, /^application\/(msword|vnd\.)/);
    const result = await readPreviewFile(new Response(bytes, { headers: { "Content-Type": mime } }), info);
    assert.ok(result instanceof File);
    assert.equal(result.name, name);
    assert.equal(result.type, mime);
    assert.deepEqual(new Uint8Array(await result.arrayBuffer()), bytes);
  }
});

test("preview separates source text, images, Markdown and download-only formats", () => {
  const kind = (ext: string) => previewKind({ name: "test" + ext, size: 1 });
  for (const ext of CHAT_TEXT_EXTENSIONS) {
    assert.equal(kind(ext), ext === ".md" ? "markdown" : ext === ".html" ? "file" : "text");
  }
  for (const ext of [".htm", ".SVG", ".zip", ".pages", ".key"]) assert.equal(kind(ext), "file");
  for (const ext of [".PNG", ".jpg", ".jpeg", ".webp", ".gif"]) assert.equal(kind(ext), "image");
  assert.equal(kind(".MD"), "markdown");
});

test("rejects errors, HTML and mislabeled PDF responses", async () => {
  const pdf = { name: "sample.PDF", size: 8 };
  const headers = { "Content-Type": "application/pdf" };
  await assert.rejects(readPreviewFile(new Response("missing", { status: 404 }), pdf));
  await assert.rejects(readPreviewFile(new Response("<html>", { headers: { "Content-Type": "text/html" } }), { name: "test.txt", size: 6 }));
  await assert.rejects(readPreviewFile(new Response("%PDF-1.7"), pdf));
  await assert.rejects(readPreviewFile(new Response("invalid", { headers }), pdf));
  assert.ok((await readPreviewFile(new Response("%PDF-1.7", { headers }), pdf)) instanceof File);
});

test("bounds file reads even when a size is missing or out of date", async () => {
  const size = CHAT_LIMITS.maxFileBytes + 1;
  const info = { name: "large.xlsx", size: 8 };
  assert.equal(await readPreviewFile(new Response("data", { headers: { "Content-Length": String(size) } }), info), null);
  assert.equal(await readPreviewFile(new Response(new Uint8Array(size)), info), null);
});

test("large generated text retains a bounded preview without sharing a partial file", async () => {
  const size = CHAT_LIMITS.maxFileBytes + 1;
  for (const name of ["notes.md", "large.txt"]) {
    let cancelled = false;
    const stream = new ReadableStream({
      pull(controller) { controller.enqueue(new TextEncoder().encode("Sample ".repeat(10000))); },
      cancel() { cancelled = true; },
    });
    const result = await readPreviewFile(new Response(stream, { headers: { "Content-Length": String(size) } }), { name, size });
    assert.ok(result && !(result instanceof File) && result.cut);
    assert.equal(result.text.length, TEXT_LIMIT);
    assert.ok(result.text.startsWith("Sample "));
    assert.ok(cancelled);
  }
});
