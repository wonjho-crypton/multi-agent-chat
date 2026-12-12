"use client";

import { useEffect, useRef, useState } from "react";
import { File, FileCode, FileImage, FileSpreadsheet, FileText, Files, Presentation, type LucideIcon } from "lucide-react";
import type { ChatWorkFile, ConversationFilesResponse } from "@/lib/chat/types";
import type { MessageKey } from "@/lib/chat/i18n/ko";
import { ICON_BUTTON, formatBytes } from "./agentVisual";
import { t } from "@/lib/chat/i18n";
import { previewKind, useFilePreview } from "./FilePreview";

const ICONS: readonly [RegExp, LucideIcon, MessageKey][] = [
  [/\.(xlsx?|xlsm|csv|tsv|numbers)$/i, FileSpreadsheet, "files.kind.sheet"],
  [/\.(pptx?|key)$/i, Presentation, "files.kind.slides"],
  [/\.(docx?|pdf|md|txt|rtf|hwpx?|pages)$/i, FileText, "files.kind.doc"],
  [/\.(png|jpe?g|gif|webp|svg|heic)$/i, FileImage, "files.kind.image"],
  [/\.(py|m?js|cjs|ts|sh|rb|pl|ipynb|json|html?|css)$/i, FileCode, "files.kind.code"],
];

function fileIcon(name: string): { Icon: LucideIcon; kind: string } {
  const found = ICONS.find(([pattern]) => pattern.test(name));
  return found ? { Icon: found[1], kind: t(found[2]) } : { Icon: File, kind: t("files.kind.file") };
}

export function workFileUrl(conversationId: string, path?: string): string {
  const base = `/api/chat/conversations/${encodeURIComponent(conversationId)}/files`;
  return path === undefined ? base : `${base}?path=${encodeURIComponent(path)}`;
}

export async function loadWorkFiles(conversationId: string, signal?: AbortSignal): Promise<ConversationFilesResponse | null> {
  try {
    const response = await fetch(workFileUrl(conversationId), { cache: "no-store", signal });
    return response.ok ? ((await response.json()) as ConversationFilesResponse) : null;
  } catch {
    return null;
  }
}

/** 개수 글자. 한도를 넘어 다 세지 못했으면 "500+". */
export function workFileCount(data: ConversationFilesResponse): string {
  return `${data.files.length}${data.more ? "+" : ""}`;
}

const LINK_CLASS =
  "inline-flex min-h-11 min-w-0 max-w-full items-center gap-1.5 rounded-md px-1.5 text-xs transition-colors duration-150 hover:bg-[var(--chat-surface-muted)] active:opacity-70 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[var(--chat-focus)] sm:min-h-7";

/** 파일 하나: 형식 아이콘 · 이름 · 크기. 미리 볼 수 있는 형식(md·글·PDF·사진)은 오른쪽 창에서 열고, 그 밖은 내려받는다. 긴 이름은 끝을 자른다(전체는 title). */
function WorkFileLink({ conversationId, file, className = "" }: { conversationId: string; file: ChatWorkFile; className?: string }) {
  const { Icon, kind } = fileIcon(file.name);
  const size = formatBytes(file.size);
  const openPreview = useFilePreview();
  const url = workFileUrl(conversationId, file.path);
  if (openPreview && previewKind(file.name)) {
    return (
      <button
        type="button"
        onClick={() => openPreview({ conversationId, file, url })}
        className={`${LINK_CLASS} text-left ${className}`}
        style={{ color: "var(--chat-text)" }}
        title={`${file.path} · ${size}`}
        aria-label={t("files.preview", { name: file.name, kind, size })}
        data-role="file-preview-open"
      >
        <Icon size={14} aria-hidden="true" className="shrink-0" style={{ color: "var(--chat-accent)" }} />
        <span className="min-w-0 truncate font-medium">{file.name}</span>
        <span className="shrink-0 text-[10px] tabular-nums" style={{ color: "var(--chat-text-muted)" }}>{size}</span>
      </button>
    );
  }
  return (
    <a
      href={workFileUrl(conversationId, file.path)}
      download={file.name}
      className={`${LINK_CLASS} ${className}`}
      style={{ color: "var(--chat-text)" }}
      title={`${file.path} · ${size}`}
      aria-label={t("files.download", { name: file.name, kind, size })}
    >
      <Icon size={14} aria-hidden="true" className="shrink-0" style={{ color: "var(--chat-accent)" }} />
      <span className="min-w-0 truncate font-medium">{file.name}</span>
      <span className="shrink-0 text-[10px] tabular-nums" style={{ color: "var(--chat-text-muted)" }}>{size}</span>
    </a>
  );
}

/** 답 아래에 늘어놓는 개수. 나머지는 머리줄의 전체 목록에서 본다. */
const MAX_CHIPS = 8;

/**
 * 답 아래의 파일. 이 발언 동안 작업 폴더에 새로 생기거나 바뀐 자료다.
 * 동시 차례에서 어느 답도 이름을 적지 않은 파일(shared)은 이 답이 만들었다고 할 수 없으므로 "이 차례에서 나온 파일"로 따로 놓는다.
 */
export function RunFiles({ conversationId, files, owner }: { conversationId: string; files: readonly ChatWorkFile[]; owner: string }) {
  if (!files.length) return null;
  const shown = files.slice(0, MAX_CHIPS);
  const own = shown.filter((file) => !file.shared);
  const shared = shown.filter((file) => file.shared);
  const rest = files.length - shown.length;
  const row = (items: ChatWorkFile[], label: string, more: number) => (
    <ul aria-label={label} className="-ml-1.5 flex min-w-0 flex-wrap items-center gap-x-1">
      {items.map((file) => (
        <li key={file.path} className="flex min-w-0 max-w-full">
          <WorkFileLink conversationId={conversationId} file={file} />
        </li>
      ))}
      {more > 0 && <li className="px-1.5 text-[10px]" style={{ color: "var(--chat-text-muted)" }}>{t("files.more", { n: more })}</li>}
    </ul>
  );
  return (
    <div data-run-files className="mt-1 flex min-w-0 flex-col">
      {own.length > 0 && row(own, t("files.of", { name: owner }), shared.length ? 0 : rest)}
      {shared.length > 0 && (
        <>
          <span className="text-[10px] leading-4" style={{ color: "var(--chat-text-muted)" }} title={t("files.sharedHint")}>{t("files.shared")}</span>
          {row(shared, t("files.shared"), rest)}
        </>
      )}
    </div>
  );
}

/**
 * 머리줄의 자료 단추(아이콘 + 개수)와 전체 목록. 자료가 없으면 그리지 않는다.
 * version 이 바뀔 때(발언이 끝날 때)와 펼칠 때 다시 읽는다. Esc·바깥 누름으로 닫는다.
 */
export function WorkFilesButton({ conversationId, version }: { conversationId: string; version: number }) {
  const [data, setData] = useState<ConversationFilesResponse | null>(null);
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const control = new AbortController();
    void loadWorkFiles(conversationId, control.signal).then((next) => { if (next && !control.signal.aborted) setData(next); });
    return () => control.abort();
  }, [conversationId, version, open]);
  useEffect(() => {
    if (!open) return;
    const onPointer = (event: PointerEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setOpen(false);
      buttonRef.current?.focus();
    };
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  if (!data?.files.length) return null;
  const count = workFileCount(data);
  const label = t("files.count", { count });
  return (
    // display:contents — 단추는 머리줄에 그대로 놓이고, 목록은 머리줄 폭 안에 펼쳐진다(회의 비용과 같은 방식).
    <div ref={wrapRef} className="contents">
      <button
        ref={buttonRef}
        type="button"
        onClick={() => setOpen((current) => !current)}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={label}
        title={label}
        data-role="work-files-button"
        className={`${ICON_BUTTON} gap-1 px-1 text-[11px] font-semibold tabular-nums`}
        style={{ color: open ? "var(--chat-accent)" : "var(--chat-text-secondary)", background: open ? "var(--chat-accent-soft)" : undefined }}
      >
        <Files size={14} aria-hidden="true" />
        {count}
      </button>
      {open && (
        <div
          role="dialog"
          aria-label={t("files.list")}
          data-role="work-files-list"
          className="absolute right-3 top-full z-40 mt-1 flex max-h-[min(70dvh,28rem)] w-[min(22rem,calc(100%-1.5rem))] flex-col overflow-y-auto rounded-lg border p-1 shadow-[var(--chat-shadow)] sm:right-4"
          style={{ borderColor: "var(--chat-border)", background: "var(--chat-surface)", color: "var(--chat-text)" }}
        >
          <ul className="flex min-w-0 flex-col">
            {data.files.map((file) => (
              <li key={file.path} className="flex min-w-0">
                <WorkFileLink conversationId={conversationId} file={file} className="w-full [&>span:nth-child(2)]:flex-1" />
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
