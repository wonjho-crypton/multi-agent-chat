"use client";

import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { Download, X } from "lucide-react";
import type { ChatWorkFile } from "@/lib/chat/types";
import { ICON_BUTTON, formatBytes } from "./agentVisual";
import { renderMarkdown } from "./Markdown";
import { t } from "@/lib/chat/i18n";

/**
 * 작업 폴더의 자료를 오른쪽 창에서 미리 본다. 마크다운은 답과 같은 방식으로 그리고, 글 파일은 그대로,
 * PDF 는 브라우저의 PDF 보기로, 사진은 그림으로 보인다. HTML 은 이 주소에서 실행하지 않도록 미리 보지 않는다(내려받기만).
 */
export type PreviewKind = "markdown" | "text" | "pdf" | "image";

const KINDS: readonly [RegExp, PreviewKind][] = [
  [/\.(md|markdown)$/i, "markdown"],
  [/\.(txt|log|csv|tsv|json|ya?ml|toml|ini|py|m?js|cjs|ts|tsx|jsx|sh|rb|sql|css|xml)$/i, "text"],
  [/\.pdf$/i, "pdf"],
  [/\.(png|jpe?g|gif|webp|svg)$/i, "image"],
];

export function previewKind(name: string): PreviewKind | null {
  return KINDS.find(([pattern]) => pattern.test(name))?.[1] ?? null;
}

/** 글을 읽어 보일 상한. 넘으면 앞부분만 보이고 잘렸다고 적는다(전체는 내려받기). */
const TEXT_LIMIT = 400_000;

export interface PreviewTarget {
  conversationId: string;
  file: ChatWorkFile;
  url: string;
}

const PreviewContext = createContext<((target: PreviewTarget) => void) | null>(null);

/** 미리 보기를 여는 함수. 미리 보기 창이 없는 곳(위에 Provider 가 없음)에서는 null — 그때는 내려받기만 한다. */
export function useFilePreview(): ((target: PreviewTarget) => void) | null {
  return useContext(PreviewContext);
}

export function FilePreviewProvider({ open, children }: { open: (target: PreviewTarget) => void; children: ReactNode }) {
  return <PreviewContext.Provider value={open}>{children}</PreviewContext.Provider>;
}

type TextState = { status: "loading" } | { status: "ready"; text: string; cut: boolean } | { status: "error" };

function useText(url: string, enabled: boolean): TextState {
  const [state, setState] = useState<TextState>({ status: "loading" });
  useEffect(() => {
    if (!enabled) return;
    // 창은 파일마다 새로 그려진다(key=url) — 처음 상태가 이미 "불러오는 중"이다.
    const controller = new AbortController();
    fetch(url, { cache: "no-store", signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error(String(response.status));
        const text = await response.text();
        setState({ status: "ready", text: text.slice(0, TEXT_LIMIT), cut: text.length > TEXT_LIMIT });
      })
      .catch(() => { if (!controller.signal.aborted) setState({ status: "error" }); });
    return () => controller.abort();
  }, [url, enabled]);
  return state;
}

/**
 * 미리 보기 창. 넓은 화면에서는 본문 오른쪽에 붙는 칸, 좁은 화면에서는 화면 전체를 덮는 시트다.
 * Esc 나 닫기 단추로 닫고, 닫으면 연 단추로 초점을 돌려놓는 일은 부르는 쪽이 한다.
 */
export function FilePreviewPanel({ target, onClose }: { target: PreviewTarget; onClose: () => void }) {
  const { file, url } = target;
  const kind = previewKind(file.name);
  const panelRef = useRef<HTMLElement>(null);
  const textual = kind === "markdown" || kind === "text";
  const text = useText(url, textual);

  useEffect(() => {
    panelRef.current?.focus();
  }, [url]);

  const body = (() => {
    if (kind === "pdf") return <iframe src={`${url}&inline=1`} title={file.name} className="h-full w-full border-0" />;
    if (kind === "image") {
      return (
        // eslint-disable-next-line @next/next/no-img-element -- 작업 폴더의 파일이라 next/image 의 최적화를 거치지 않는다.
        <img src={url} alt={file.name} className="mx-auto max-h-full max-w-full object-contain p-4" />
      );
    }
    if (!textual) return null;
    if (text.status === "loading") return <p className="p-4 text-xs" style={{ color: "var(--chat-text-muted)" }}>{t("preview.loading")}</p>;
    if (text.status === "error") return <p className="p-4 text-xs" style={{ color: "var(--chat-warn)" }}>{t("preview.failed")}</p>;
    return (
      <div className="min-w-0 p-4">
        {text.cut && <p className="mb-2 text-[11px]" style={{ color: "var(--chat-text-muted)" }}>{t("preview.cut")}</p>}
        {kind === "markdown" ? (
          <div className="min-w-0 max-w-full text-sm leading-6 [overflow-wrap:anywhere] [&_*]:min-w-0 [&_pre]:max-w-full [&_pre]:whitespace-pre-wrap [&_pre]:break-words">{renderMarkdown(text.text)}</div>
        ) : (
          <pre className="whitespace-pre-wrap break-words text-xs leading-5 [overflow-wrap:anywhere]" style={{ fontFamily: "var(--font-mono, ui-monospace, monospace)" }}>{text.text}</pre>
        )}
      </div>
    );
  })();

  return (
    <aside
      ref={panelRef}
      tabIndex={-1}
      role="complementary"
      aria-label={t("preview.title", { name: file.name })}
      data-role="file-preview"
      onKeyDown={(event) => { if (event.key === "Escape") onClose(); }}
      className="fixed inset-0 z-50 flex min-w-0 flex-col pt-[env(safe-area-inset-top)] focus:outline-none md:static md:z-auto md:w-[clamp(20rem,38vw,44rem)] md:shrink-0 md:border-l md:pt-0"
      style={{ borderColor: "var(--chat-border)", background: "var(--chat-surface)", color: "var(--chat-text)" }}
    >
      <div className="flex min-h-12 shrink-0 items-center gap-1 border-b px-2" style={{ borderColor: "var(--chat-border)" }}>
        <strong className="min-w-0 flex-1 truncate pl-1 text-xs font-semibold" title={file.path}>{file.name}</strong>
        <span className="shrink-0 text-[10px] tabular-nums" style={{ color: "var(--chat-text-muted)" }}>{formatBytes(file.size)}</span>
        <a href={url} download={file.name} className={ICON_BUTTON} style={{ color: "var(--chat-text-secondary)" }} aria-label={t("preview.download", { name: file.name })} title={t("preview.download", { name: file.name })}>
          <Download size={14} aria-hidden="true" />
        </a>
        <button type="button" onClick={onClose} className={ICON_BUTTON} style={{ color: "var(--chat-text-secondary)" }} aria-label={t("common.close")} title={t("common.close")}>
          <X size={14} aria-hidden="true" />
        </button>
      </div>
      <div className={`min-h-0 flex-1 ${kind === "pdf" ? "overflow-hidden" : "overflow-auto"}`} style={{ background: kind === "pdf" || kind === "image" ? "var(--chat-surface-muted)" : undefined }}>
        {body}
      </div>
    </aside>
  );
}
