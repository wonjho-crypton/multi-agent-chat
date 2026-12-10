"use client";

import { useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { FileText, ImageIcon, Loader2, Paperclip, Plus, SendHorizontal, Square, X, Zap } from "lucide-react";
import {
  CHAT_FILE_EXTENSIONS,
  CHAT_IMAGE_MIMES,
  type ChatAttachment,
  type ChatTargetId,
  type ChatTargetInfo,
} from "@/lib/chat/types";
import type { TargetPreference } from "@/lib/chat/clientState";
import { pickPastedImage } from "@/lib/chat/clientFiles";
import { TargetPicker } from "./TargetPicker";
import { ICON_BUTTON, formatBytes, useTargetNames } from "./agentVisual";

const LINE_PX = 20;
const MAX_LINES = 8;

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

export function Composer({
  targets,
  selected,
  onToggle,
  prefs,
  onPrefChange,
  onOpenModels,
  busyTargets,
  interruptTargets,
  text,
  onTextChange,
  onSend,
  sending,
  canSend,
  errorText,
  onDismissError,
  retrying,
  targetsError,
  attachments,
  onAddFiles,
  onRemoveAttachment,
  anyRunning,
  onStopAll,
  stoppingAll,
  textareaRef,
}: {
  targets: ChatTargetInfo[];
  selected: ReadonlySet<ChatTargetId>;
  onToggle: (id: ChatTargetId) => void;
  prefs: Partial<Record<ChatTargetId, TargetPreference>>;
  onPrefChange: (id: ChatTargetId, pref: TargetPreference) => void;
  onOpenModels?: (id: ChatTargetId) => void;
  busyTargets: ReadonlySet<ChatTargetId>;
  /** 고른 대상 가운데 지금 답하는 중인 것 — 있으면 보내기가 "개입"(중단하고 보내기)이 된다. */
  interruptTargets: ChatTargetId[];
  text: string;
  onTextChange: (value: string) => void;
  onSend: () => void;
  sending: boolean;
  canSend: boolean;
  errorText: string | null;
  onDismissError: () => void;
  /** 네트워크 실패 뒤 같은 요청을 다시 보내는 상태. */
  retrying: boolean;
  targetsError: string | null;
  attachments: ComposerAttachment[];
  onAddFiles: (files: File[]) => void;
  onRemoveAttachment: (localId: string) => void;
  anyRunning: boolean;
  onStopAll: () => void;
  stoppingAll: boolean;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
}) {
  const imageRef = useRef<HTMLInputElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [menuOpen, setMenuOpen] = useState(false);

  useEffect(() => {
    const area = textareaRef.current;
    if (!area) return;
    area.style.height = "auto";
    area.style.height = `${Math.min(area.scrollHeight, LINE_PX * MAX_LINES + 16)}px`;
  }, [text, textareaRef]);

  useEffect(() => {
    if (!menuOpen) return;
    menuRef.current?.querySelector<HTMLButtonElement>("[role='menuitem']")?.focus();
    const onPointer = (event: PointerEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) setMenuOpen(false);
    };
    document.addEventListener("pointerdown", onPointer);
    return () => document.removeEventListener("pointerdown", onPointer);
  }, [menuOpen]);

  const interrupting = interruptTargets.length > 0;
  const naming = useTargetNames();
  const interruptNames = interruptTargets.map((id) => naming.label(id)).join(", ");
  const sendLabel = sending ? "보내는 중" : retrying ? "다시 보내기" : interrupting ? "개입" : "보내기";
  const sendTitle = interrupting ? `진행 중인 ${interruptNames} 답을 멈추고 이 지시를 보냅니다` : retrying ? "같은 요청으로 다시 보내기" : "보내기";
  const notice = errorText ?? targetsError;

  const pick = (files: FileList | null) => {
    if (files && files.length > 0) onAddFiles(Array.from(files));
  };

  return (
    <div className="border-t px-3 pt-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] md:px-5" style={{ borderColor: "var(--chat-border)", background: "var(--chat-surface)" }}>
      <div className="mx-auto flex w-full min-w-0 max-w-[880px] flex-col gap-1.5">
        {notice && (
          <div role="alert" className="flex min-w-0 items-start gap-1 text-xs leading-5" style={{ color: "var(--chat-text)" }}>
            <p className="min-w-0 flex-1 break-words [overflow-wrap:anywhere]">{notice}</p>
            {errorText && (
              <button type="button" onClick={onDismissError} className={ICON_BUTTON} style={{ color: "var(--chat-text-muted)" }} aria-label="알림 닫기">
                <X size={12} aria-hidden="true" />
              </button>
            )}
          </div>
        )}
        <TargetPicker targets={targets} selected={selected} onToggle={onToggle} prefs={prefs} onPrefChange={onPrefChange} busyTargets={busyTargets} onOpenModels={onOpenModels} />
        {attachments.length > 0 && (
          <ul className="flex min-w-0 flex-wrap gap-1.5" aria-label="첨부">
            {attachments.map((item) => (
              <li
                key={item.localId}
                className="flex min-w-0 max-w-full items-center gap-1.5 rounded-lg border py-1 pl-1 pr-0.5 text-[11px]"
                style={{ borderColor: item.status === "error" ? "var(--chat-warn)" : "var(--chat-border)", background: "var(--chat-surface-muted)", color: "var(--chat-text)" }}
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
                    {item.status === "uploading" ? "올리는 중…" : item.status === "error" ? item.error ?? "올리지 못했습니다" : formatBytes(item.size)}
                  </span>
                </span>
                {item.status === "uploading" && <Loader2 size={12} aria-hidden="true" className="shrink-0 motion-safe:animate-spin" style={{ color: "var(--chat-text-muted)" }} />}
                <button type="button" onClick={() => onRemoveAttachment(item.localId)} className={ICON_BUTTON} style={{ color: "var(--chat-text-muted)" }} aria-label={`${item.name} 첨부 빼기`}>
                  <X size={12} aria-hidden="true" />
                </button>
              </li>
            ))}
          </ul>
        )}
        <div
          className="flex w-full min-w-0 items-end gap-1.5 rounded-2xl border p-1.5 shadow-[var(--chat-shadow)] transition-shadow duration-150 focus-within:ring-1 focus-within:ring-[var(--chat-focus)]"
          style={{ borderColor: interrupting ? "var(--chat-accent)" : "var(--chat-border)", background: "var(--chat-bg)" }}
        >
          <input ref={imageRef} type="file" accept={CHAT_IMAGE_MIMES.join(",")} multiple className="hidden" onChange={(event) => { pick(event.target.files); event.target.value = ""; }} />
          <input ref={fileRef} type="file" accept={CHAT_FILE_EXTENSIONS.join(",")} multiple className="hidden" onChange={(event) => { pick(event.target.files); event.target.value = ""; }} />
          <div className="relative shrink-0" ref={menuRef} onKeyDown={(event) => { if (event.key === "Escape") setMenuOpen(false); }}>
            <button
              type="button"
              onClick={() => setMenuOpen((open) => !open)}
              aria-expanded={menuOpen}
              aria-haspopup="menu"
              aria-label="사진·파일 붙이기"
              title="사진·파일"
              className="inline-flex h-11 w-11 items-center justify-center rounded-xl border transition-colors duration-150 hover:brightness-110 active:opacity-70 focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--chat-focus)] sm:h-9 sm:w-9"
              style={{ borderColor: "var(--chat-accent)", background: "var(--chat-accent-soft)", color: "var(--chat-accent)" }}
            >
              <Plus size={16} aria-hidden="true" className={`transition-transform duration-150 ${menuOpen ? "rotate-45" : ""}`} />
            </button>
            {menuOpen && (
              <div role="menu" className="absolute bottom-full left-0 z-40 mb-2 flex w-44 flex-col overflow-hidden rounded-xl border p-1 shadow-[var(--chat-shadow)]" style={{ borderColor: "var(--chat-border)", background: "var(--chat-surface)" }}>
                <MenuItem icon={<ImageIcon size={14} aria-hidden="true" />} label="사진" onSelect={() => { setMenuOpen(false); imageRef.current?.click(); }} />
                <MenuItem icon={<Paperclip size={14} aria-hidden="true" />} label="파일" onSelect={() => { setMenuOpen(false); fileRef.current?.click(); }} />
              </div>
            )}
          </div>
          <label className="sr-only" htmlFor="chat-input">메시지</label>
          <textarea
            id="chat-input"
            ref={textareaRef}
            value={text}
            rows={1}
            onChange={(event) => onTextChange(event.target.value)}
            onPaste={(event) => {
              const image = pickPastedImage(event.clipboardData.items);
              if (image) {
                event.preventDefault();
                onAddFiles([image]);
              }
            }}
            onKeyDown={(event) => {
              const touch = typeof window !== "undefined" && window.matchMedia("(pointer: coarse)").matches;
              if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing && !touch) {
                event.preventDefault();
                if (canSend && !sending) onSend();
              }
            }}
            placeholder={interrupting ? "멈추고 보낼 지시 입력" : "메시지 입력"}
            className="min-h-11 min-w-0 flex-1 resize-none bg-transparent px-1 py-2.5 text-[16px] leading-6 outline-none placeholder:text-[var(--chat-text-muted)] sm:min-h-9 sm:py-2 md:text-sm md:leading-5"
            style={{ color: "var(--chat-text)", caretColor: "var(--chat-accent)" }}
          />
          <button
            type="button"
            onClick={onSend}
            disabled={!canSend || sending}
            title={sendTitle}
            aria-label={sendTitle}
            className="inline-flex h-11 min-w-11 shrink-0 items-center justify-center gap-1 rounded-xl px-2.5 text-xs font-semibold transition-[filter,opacity] duration-150 hover:brightness-110 active:opacity-70 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--chat-focus)] disabled:opacity-40 sm:h-9"
            style={{ background: "var(--chat-accent)", color: "var(--chat-bg)" }}
          >
            {sending ? <Loader2 size={14} aria-hidden="true" className="motion-safe:animate-spin" /> : interrupting ? <Zap size={14} aria-hidden="true" /> : <SendHorizontal size={14} aria-hidden="true" />}
            <span className={interrupting || retrying ? "" : "sr-only sm:not-sr-only"}>{sendLabel}</span>
          </button>
          {anyRunning && (
            <button
              type="button"
              onClick={onStopAll}
              disabled={stoppingAll}
              title="진행 중인 답을 모두 중단"
              aria-label="진행 중인 답을 모두 중단"
              className="inline-flex h-11 min-w-11 shrink-0 items-center justify-center gap-1 rounded-xl border px-2.5 text-xs font-semibold transition-colors duration-150 hover:bg-[var(--chat-surface-muted)] active:opacity-70 focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--chat-focus)] disabled:opacity-40 sm:h-9"
              style={{ borderColor: "var(--chat-border)", color: "var(--chat-text-secondary)" }}
            >
              <Square size={12} aria-hidden="true" fill="currentColor" />
              <span className="sr-only sm:not-sr-only">{stoppingAll ? "중단 중" : "모두 중단"}</span>
            </button>
          )}
        </div>
        {interrupting && (
          <p className="break-words px-1 text-[10px] leading-4 [overflow-wrap:anywhere]" style={{ color: "var(--chat-accent)" }}>
            개입: 보내면 {interruptNames}의 진행 중인 답을 멈추고(받은 부분은 남김) 이 지시를 보냅니다.
          </p>
        )}
      </div>
    </div>
  );
}
