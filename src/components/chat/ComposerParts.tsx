"use client";

import { useEffect, useId, useRef, useState, type ClipboardEvent, type ReactNode, type Ref } from "react";
import { FileText, ImageIcon, Loader2, Paperclip, Plus, X } from "lucide-react";
import { CHAT_FILE_EXTENSIONS, CHAT_IMAGE_MIMES, type ChatAttachment } from "@/lib/chat/types";
import { pickPastedImage } from "@/lib/chat/clientFiles";
import { ICON_BUTTON, formatBytes } from "./agentVisual";
import { t } from "@/lib/chat/i18n";

/**
 * 입력 줄의 공용 조각. 일반 채팅(Composer)과 회의실(MeetingBar)이 함께 쓴다:
 * 자료 붙이기(+ 버튼·고르기·붙여넣기·올리는 중/실패·빼기)와 글자 없는 아이콘 버튼.
 */

/** 올리는 중이거나 올린 첨부. 보낼 때는 status=ready 인 것의 attachment.id 만 싣는다. */
export interface ComposerAttachment {
  localId: string;
  name: string;
  kind: "image" | "file";
  size: number;
  status: "uploading" | "ready" | "error";
  /** 이미지 미리보기(로컬 object URL). */
  previewUrl?: string;
  attachment?: ChatAttachment;
  error?: string;
}

/**
 * 입력 줄 안의 아이콘 버튼: 테두리·글자 없이 아이콘만. 바탕은 투명하고 올렸을 때만 옅게 깔린다.
 * 터치 영역은 640px 미만 44px, 그 이상 36px. 이름은 aria-label 과 title 로 준다.
 */
export const INPUT_ICON_BUTTON =
  "inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-transparent transition-[background-color,opacity] duration-150 hover:bg-[var(--chat-surface-muted)] active:opacity-70 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[var(--chat-focus)] disabled:opacity-40 sm:h-9 sm:w-9";

/**
 * 입력 줄 안의 글자 없는 단추. hint 를 주면 마우스를 올리거나 초점이 오면 곧바로 이름과 한 줄 설명이 단추 위에 뜬다
 * (브라우저 기본 title 은 늦게 뜨고 설명을 담기 어렵다). 설명은 aria-describedby 로도 읽힌다.
 */
export function InputIconButton({
  label,
  hint,
  accent = false,
  className = "",
  children,
  ref,
  ...props
}: { label: string; hint?: string; accent?: boolean; children: ReactNode; ref?: Ref<HTMLButtonElement> } & React.ButtonHTMLAttributes<HTMLButtonElement>) {
  const tipId = useId();
  const button = (
    <button
      ref={ref}
      type="button"
      aria-label={label}
      title={hint ? undefined : label}
      aria-describedby={hint ? tipId : undefined}
      {...props}
      className={`${INPUT_ICON_BUTTON} ${hint ? "" : className}`}
      style={{ color: accent ? "var(--chat-accent)" : "var(--chat-text-secondary)" }}
    >
      {children}
    </button>
  );
  if (!hint) return button;
  return (
    <span className={`group/tip relative inline-flex shrink-0 ${className}`}>
      {button}
      <span
        id={tipId}
        role="tooltip"
        className="pointer-events-none invisible absolute bottom-full right-0 z-30 mb-1.5 w-max max-w-[min(18rem,calc(100vw-2rem))] break-keep rounded-md px-2 py-1.5 text-left text-[11px] leading-4 opacity-0 shadow-[var(--chat-shadow)] transition-opacity duration-100 group-hover/tip:visible group-hover/tip:opacity-100 group-focus-within/tip:visible group-focus-within/tip:opacity-100"
        style={{ background: "var(--chat-text)", color: "var(--chat-bg)" }}
      >
        <strong className="block font-semibold">{label}</strong>
        {hint}
      </span>
    </span>
  );
}

/** 멈춤 표시: 채운 원 안의 네모. 멈추는 중이면 도는 고리. */
export function StopGlyph({ busy = false }: { busy?: boolean }) {
  if (busy) return <Loader2 size={18} aria-hidden="true" className="motion-safe:animate-spin" />;
  return (
    <span aria-hidden="true" className="inline-flex h-[18px] w-[18px] items-center justify-center rounded-full" style={{ background: "var(--chat-text)" }}>
      <span className="block h-1.5 w-1.5 rounded-[1px]" style={{ background: "var(--chat-bg)" }} />
    </span>
  );
}

/** 붙여넣은 것이 그림이면 자료로 붙인다(글은 그대로 입력칸에 들어간다). */
export function pasteImageInto(onAddFiles: (files: File[]) => void) {
  return (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const image = pickPastedImage(event.clipboardData.items);
    if (!image) return;
    event.preventDefault();
    onAddFiles([image]);
  };
}

function MenuItem({ icon, label, onSelect }: { icon: ReactNode; label: string; onSelect: () => void }) {
  return (
    <button
      type="button"
      role="menuitem"
      onClick={onSelect}
      className="flex min-h-11 w-full items-center gap-2 rounded-lg px-2.5 text-left text-xs font-semibold transition-colors duration-150 hover:bg-[var(--chat-surface-muted)] active:opacity-70 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[var(--chat-focus)] disabled:opacity-40 sm:min-h-9"
      style={{ color: "var(--chat-text)" }}
    >
      {icon}
      {label}
    </button>
  );
}

/** 입력 줄 왼쪽의 + 버튼: 사진·파일 고르기. 고른 파일은 onAddFiles 로 넘긴다. */
export function AttachButton({ onAddFiles }: { onAddFiles: (files: File[]) => void }) {
  const imageRef = useRef<HTMLInputElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [menuOpen, setMenuOpen] = useState(false);

  useEffect(() => {
    if (!menuOpen) return;
    menuRef.current?.querySelector<HTMLButtonElement>("[role='menuitem']")?.focus();
    const onPointer = (event: PointerEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) setMenuOpen(false);
    };
    document.addEventListener("pointerdown", onPointer);
    return () => document.removeEventListener("pointerdown", onPointer);
  }, [menuOpen]);

  const pick = (files: FileList | null) => {
    if (files && files.length > 0) onAddFiles(Array.from(files));
  };

  return (
    <>
      <input ref={imageRef} type="file" accept={CHAT_IMAGE_MIMES.join(",")} multiple className="hidden" onChange={(event) => { pick(event.target.files); event.target.value = ""; }} />
      <input ref={fileRef} type="file" accept={CHAT_FILE_EXTENSIONS.join(",")} multiple className="hidden" onChange={(event) => { pick(event.target.files); event.target.value = ""; }} />
      <div className="relative shrink-0" ref={menuRef} onKeyDown={(event) => { if (event.key === "Escape") setMenuOpen(false); }}>
        <button
          type="button"
          onClick={() => setMenuOpen((open) => !open)}
          aria-expanded={menuOpen}
          aria-haspopup="menu"
          aria-label={t("attach.add")}
          title={t("attach.addShort")}
          className="inline-flex h-11 w-11 items-center justify-center rounded-full transition-colors duration-150 hover:bg-[var(--chat-surface-muted)] active:opacity-70 focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--chat-focus)] sm:h-9 sm:w-9"
          style={{ color: "var(--chat-text-secondary)" }}
        >
          <Plus size={16} aria-hidden="true" className={`transition-transform duration-150 ${menuOpen ? "rotate-45" : ""}`} />
        </button>
        {menuOpen && (
          <div role="menu" className="absolute bottom-full left-0 z-40 mb-2 flex w-44 flex-col overflow-hidden rounded-xl border p-1 shadow-[var(--chat-shadow)]" style={{ borderColor: "var(--chat-border)", background: "var(--chat-surface)" }}>
            <MenuItem icon={<ImageIcon size={14} aria-hidden="true" />} label={t("attach.image")} onSelect={() => { setMenuOpen(false); imageRef.current?.click(); }} />
            <MenuItem icon={<Paperclip size={14} aria-hidden="true" />} label={t("attach.file")} onSelect={() => { setMenuOpen(false); fileRef.current?.click(); }} />
          </div>
        )}
      </div>
    </>
  );
}

/** 붙인 자료의 칩 줄: 미리보기(사진)·이름·크기 또는 상태(올리는 중/실패 이유)·빼기. 없으면 아무것도 그리지 않는다. */
export function AttachmentChips({ attachments, onRemove }: { attachments: ComposerAttachment[]; onRemove: (localId: string) => void }) {
  if (attachments.length === 0) return null;
  return (
    <ul className="flex min-w-0 flex-wrap gap-1.5" aria-label={t("attach.list")}>
      {attachments.map((item) => (
        <li
          key={item.localId}
          className="flex min-w-0 max-w-full items-center gap-1.5 rounded-lg border py-1 pl-1 pr-0.5 text-[11px]"
          style={{ borderColor: item.status === "error" ? "var(--chat-warn)" : "var(--chat-border)", background: "var(--chat-surface-muted)", color: "var(--chat-text)" }}
          data-status={item.status}
        >
          {item.kind === "image" && item.previewUrl ? (
            <img src={item.previewUrl} alt="" aria-hidden="true" className="h-12 w-12 shrink-0 rounded border object-cover" style={{ borderColor: "var(--chat-border)" }} />
          ) : (
            <span className="inline-flex h-12 w-12 shrink-0 items-center justify-center rounded border" style={{ borderColor: "var(--chat-border)", color: "var(--chat-text-secondary)" }} aria-hidden="true">
              <FileText size={16} />
            </span>
          )}
          <span className="flex min-w-0 flex-col">
            <span className="min-w-0 break-words [overflow-wrap:anywhere]">{item.name}</span>
            <span className="text-[10px]" style={{ color: item.status === "error" ? "var(--chat-warn)" : "var(--chat-text-muted)" }}>
              {item.status === "uploading" ? t("attach.uploading") : item.status === "error" ? item.error ?? t("attach.failed") : formatBytes(item.size)}
            </span>
          </span>
          {item.status === "uploading" && <Loader2 size={12} aria-hidden="true" className="shrink-0 motion-safe:animate-spin" style={{ color: "var(--chat-text-muted)" }} />}
          <button type="button" onClick={() => onRemove(item.localId)} className={ICON_BUTTON} style={{ color: "var(--chat-text-muted)" }} aria-label={t("attach.removeOf", { name: item.name })}>
            <X size={12} aria-hidden="true" />
          </button>
        </li>
      ))}
    </ul>
  );
}
