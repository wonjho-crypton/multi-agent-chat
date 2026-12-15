"use client";

import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { Copy, Download, File as FileIcon, FileSpreadsheet, FileText, Presentation, Share, X } from "lucide-react";
import { CHAT_LIMITS } from "@/lib/chat/types";
import { previewKind, readPreviewFile, TEXT_LIMIT, type PreviewFile } from "@/lib/chat/filePreview";
import { formatBytes } from "./agentVisual";
import { renderMarkdown } from "./Markdown";
import { t } from "@/lib/chat/i18n";

export interface PreviewTarget {
  conversationId: string;
  file: PreviewFile;
  url: string | null;
  trigger: HTMLButtonElement;
}

const PreviewContext = createContext<((target: PreviewTarget) => void) | null>(null);

export function useFilePreview() {
  const open = useContext(PreviewContext);
  if (!open) throw new Error("Missing FilePreviewProvider");
  return open;
}

export function FilePreviewProvider({ open, children }: { open: (target: PreviewTarget) => void; children: ReactNode }) {
  return <PreviewContext.Provider value={open}>{children}</PreviewContext.Provider>;
}

export function isAppleStandalone() {
  return (navigator as Navigator & { standalone?: boolean }).standalone === true;
}

type Content = { share?: File; src?: string; text?: string; cut?: boolean; failed?: boolean };

function useContent({ file, url }: PreviewTarget): Content | null {
  const [content, setContent] = useState<Content | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    let objectUrl: string | undefined;
    const kind = previewKind(file);
    async function load(): Promise<Content> {
      const supportsShare = typeof navigator.share === "function" && typeof navigator.canShare === "function";
      if (kind === "file" && !supportsShare) return {};
      let original: File | null;
      if (file instanceof File) {
        original = file;
      } else {
        if (!url) throw new Error("Missing file URL");
        const skip = file.size > CHAT_LIMITS.maxFileBytes && kind !== "markdown" && kind !== "text";
        const result = skip ? null : await readPreviewFile(
          await fetch(url, { mode: "same-origin", cache: "no-store", signal: controller.signal }), file,
        );
        if (result && !(result instanceof File)) return result;
        original = result;
        if (!original) {
          // Large generated PDFs and images already have streaming preview routes.
          if (kind === "pdf" && file.path) return { src: url + "&inline=1" };
          if (kind === "image") return { src: url };
          return {};
        }
      }
      if (controller.signal.aborted) return {};
      let share: File | undefined;
      try {
        if (supportsShare && navigator.canShare({ files: [original] })) share = original;
      } catch {
        // A blocked share sheet must not disable the preview or the download action.
      }
      if (kind === "pdf" || kind === "image") {
        objectUrl = URL.createObjectURL(original);
        return { src: objectUrl, share };
      }
      if (kind === "text" || kind === "markdown") {
        const bytes = original.slice(0, TEXT_LIMIT * 4);
        const text = await bytes.text();
        return { text: text.slice(0, TEXT_LIMIT), cut: original.size > bytes.size || text.length > TEXT_LIMIT, share };
      }
      return { share };
    }
    void load().then(
      (value) => { if (!controller.signal.aborted) setContent(value); },
      () => { if (!controller.signal.aborted) setContent({ failed: true }); },
    );
    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [url, file]);
  return content;
}

const ACTION = "inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center gap-1 rounded-lg px-2 text-sm font-semibold transition-colors duration-150 hover:bg-[var(--chat-surface-muted)] active:opacity-70 focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--chat-focus)]";
const PRIMARY = `${ACTION} bg-[var(--chat-accent-soft)] text-[var(--chat-accent)]`;

function fileBadge(name: string) {
  if (/\.ppt[xm]?$/i.test(name)) return { Icon: Presentation, color: "var(--chat-warn)" };
  if (/\.doc[xm]?$/i.test(name)) return { Icon: FileText, color: "var(--chat-accent)" };
  if (/\.xls[xm]?$/i.test(name)) return { Icon: FileSpreadsheet, color: "var(--chat-ok)" };
  return { Icon: FileIcon, color: "var(--chat-text-secondary)" };
}

/** Keep the desktop side panel and use a modal above the conversation on narrow screens. */
export function FilePreviewPanel({ target, onClose }: { target: PreviewTarget; onClose: () => void }) {
  const { file, url } = target;
  const kind = previewKind(file);
  const panelRef = useRef<HTMLDialogElement>(null);
  const content = useContent(target);
  const [notice, setNotice] = useState("");
  const [shareFailed, setShareFailed] = useState(false);
  const standalone = isAppleStandalone();
  const share = content?.share;
  const { Icon, color } = fileBadge(file.name);

  useEffect(() => {
    const panel = panelRef.current!;
    const wide = window.matchMedia("(min-width: 48rem)");
    const show = () => {
      if (panel.open) panel.close();
      if (wide.matches) panel.show();
      else panel.showModal();
      panel.querySelector("button")?.focus({ preventScroll: true });
    };
    show();
    wide.addEventListener("change", show);
    return () => { wide.removeEventListener("change", show); panel.close(); };
  }, []);

  async function openShare() {
    if (!share) return;
    try {
      await navigator.share({ files: [share] });
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") return;
      setShareFailed(true);
      setNotice(t("preview.shareFailed"));
    }
  }

  async function copy() {
    try {
      await navigator.clipboard.writeText(file instanceof File ? await file.text() : window.location.href);
      setNotice(t(url ? "preview.linkCopied" : "common.copied"));
    } catch {
      setNotice(t("common.copyFailed"));
    }
  }

  const actions = (full: boolean) => (
    <>
      {share && (
        <button type="button" className={PRIMARY} onClick={openShare} aria-label={full ? undefined : t("preview.share")} title={t("preview.share")}>
          <Share size={18} aria-hidden="true" />{full && t(standalone ? "preview.openSave" : "preview.openApp")}
        </button>
      )}
      {!standalone && url && (
        <a href={url} download={file.name} target="_blank" rel="noopener noreferrer" className={full && !share ? PRIMARY : ACTION} aria-label={t("preview.download", { name: file.name })} title={t("preview.download", { name: file.name })}>
          <Download size={18} aria-hidden="true" />{full && t("common.save")}
        </a>
      )}
      {standalone && content && (!share || shareFailed) && (
        <button type="button" className={ACTION} onClick={copy} aria-label={t(url ? "preview.copyLink" : "preview.copyText")}>
          <Copy size={18} aria-hidden="true" />{full && t(url ? "preview.copyLink" : "preview.copyText")}
        </button>
      )}
    </>
  );
  const hint = standalone && content && !share && url ? t("preview.safari") : "";

  const body = (() => {
    if (!content) return <p className="p-4 text-sm" role="status">{t("preview.loading")}</p>;
    if (content.src && kind === "pdf") return <iframe src={content.src} title={file.name} className="h-full w-full border-0" />;
    if (content.src && kind === "image") {
      // eslint-disable-next-line @next/next/no-img-element -- Blob URLs are local to this tab.
      return <img src={content.src} alt={file.name} className="mx-auto max-h-full max-w-full object-contain p-4" onError={() => setNotice(t("preview.failed"))} />;
    }
    if (content.text !== undefined) {
      return (
        <div className="min-w-0 p-4">
          {content.cut && <p className="mb-2 text-[11px]" style={{ color: "var(--chat-text-muted)" }}>{t("preview.cut")}</p>}
          {kind === "markdown" ? (
            <div className="min-w-0 max-w-full text-sm leading-6 [overflow-wrap:anywhere] [&_*]:min-w-0 [&_pre]:max-w-full [&_pre]:whitespace-pre-wrap [&_pre]:break-words">{renderMarkdown(content.text)}</div>
          ) : (
            <pre className="whitespace-pre-wrap break-words text-xs leading-5 [overflow-wrap:anywhere]" style={{ fontFamily: "var(--font-mono, ui-monospace, monospace)" }}>{content.text}</pre>
          )}
        </div>
      );
    }
    return (
      <div className="m-auto flex w-full max-w-sm flex-col items-center gap-3 p-5 text-center">
        <span className="grid size-16 place-items-center rounded-2xl" style={{ color, background: "color-mix(in srgb, currentColor 12%, transparent)" }}><Icon size={36} aria-hidden="true" /></span>
        <strong className="max-w-full text-base [overflow-wrap:anywhere]">{file.name}</strong>
        <span className="text-xs" style={{ color: "var(--chat-text-secondary)" }}>{formatBytes(file.size)}</span>
        {content.failed && <p role="status" className="text-sm" style={{ color: "var(--chat-warn)" }}>{t("preview.failed")}</p>}
        {kind === "file" && <div className="flex w-full flex-wrap justify-center gap-2 [&>*]:flex-1">{actions(true)}</div>}
      </div>
    );
  })();

  return (
    <dialog
      ref={panelRef}
      aria-label={t("preview.title", { name: file.name })}
      data-role="file-preview"
      onKeyDown={(event) => { if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); onClose(); } }}
      onCancel={(event) => { event.preventDefault(); onClose(); }}
      className="fixed inset-0 z-50 m-0 h-full max-h-none w-full min-w-0 max-w-none flex-col overflow-hidden p-0 pt-[env(safe-area-inset-top)] pr-[env(safe-area-inset-right)] pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)] open:flex md:static md:z-auto md:w-[clamp(20rem,38vw,44rem)] md:shrink-0 md:border-l md:px-0 md:pt-0"
      style={{ borderColor: "var(--chat-border)", background: "var(--chat-surface)", color: "var(--chat-text)" }}
    >
      <div className="flex min-h-12 shrink-0 items-center gap-1 border-b px-2" style={{ borderColor: "var(--chat-border)" }}>
        <button type="button" onClick={onClose} className={PRIMARY}><X size={18} aria-hidden="true" />{t("common.close")}</button>
        <strong className="min-w-0 flex-1 truncate px-1 text-xs font-semibold" title={file.path ?? file.name}>{file.name}</strong>
        {kind !== "file" && actions(false)}
      </div>
      {(notice || hint) && <p role="status" className="px-4 py-2 text-xs">{notice || hint}</p>}
      <div className={`flex min-h-0 flex-1 flex-col ${kind === "pdf" && content?.src ? "overflow-hidden" : "overflow-auto"}`} style={{ background: kind === "pdf" || kind === "image" ? "var(--chat-surface-muted)" : undefined }}>
        {body}
      </div>
    </dialog>
  );
}
