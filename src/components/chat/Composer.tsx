"use client";

import { useEffect, type RefObject } from "react";
import { Loader2, SendHorizontal, X, Zap } from "lucide-react";
import type { ChatTargetId, ChatTargetInfo } from "@/lib/chat/types";
import type { TargetPreference } from "@/lib/chat/clientState";
import { TargetPicker } from "./TargetPicker";
import { ICON_BUTTON, useTargetNames } from "./agentVisual";
import { AttachButton, AttachmentChips, InputIconButton, StopGlyph, pasteImageInto, type ComposerAttachment } from "./ComposerParts";
import { t } from "@/lib/chat/i18n";

export type { ComposerAttachment } from "./ComposerParts";

const LINE_PX = 20;
const MAX_LINES = 8;

/**
 * 일반 채팅의 입력 줄. 한 줄에 모두 둔다: 왼쪽 자료 붙이기(+), 가운데 글, 오른쪽에 (답하는 중이면) 모두 중단 · 보내기.
 */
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
  useEffect(() => {
    const area = textareaRef.current;
    if (!area) return;
    area.style.height = "auto";
    area.style.height = `${Math.min(area.scrollHeight, LINE_PX * MAX_LINES + 16)}px`;
  }, [text, textareaRef]);

  const interrupting = interruptTargets.length > 0;
  const naming = useTargetNames();
  const interruptNames = interruptTargets.map((id) => naming.label(id)).join(", ");
  const sendLabel = sending ? t("send.sending") : retrying ? t("send.retry") : interrupting ? t("send.interrupt") : t("send.send");
  const sendTitle = interrupting ? t("send.interruptTitle", { names: interruptNames }) : retrying ? t("send.retryTitle") : t("send.send");
  const notice = errorText ?? targetsError;

  return (
    <div className="border-t px-3 pt-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] md:px-5" style={{ borderColor: "var(--chat-border)", background: "var(--chat-surface)" }}>
      <div className="mx-auto flex w-full min-w-0 max-w-[880px] flex-col gap-1.5">
        {notice && (
          <div role="alert" className="flex min-w-0 items-start gap-1 text-xs leading-5" style={{ color: "var(--chat-text)" }}>
            <p className="min-w-0 flex-1 break-words [overflow-wrap:anywhere]">{notice}</p>
            {errorText && (
              <button type="button" onClick={onDismissError} className={ICON_BUTTON} style={{ color: "var(--chat-text-muted)" }} aria-label={t("common.dismiss")}>
                <X size={12} aria-hidden="true" />
              </button>
            )}
          </div>
        )}
        <TargetPicker targets={targets} selected={selected} onToggle={onToggle} prefs={prefs} onPrefChange={onPrefChange} busyTargets={busyTargets} onOpenModels={onOpenModels} />
        <AttachmentChips attachments={attachments} onRemove={onRemoveAttachment} />
        <div
          className="flex w-full min-w-0 items-end gap-1 rounded-2xl border p-1.5 shadow-[var(--chat-shadow)] transition-shadow duration-150 focus-within:ring-1 focus-within:ring-[var(--chat-focus)]"
          style={{ borderColor: interrupting ? "var(--chat-accent)" : "var(--chat-border)", background: "var(--chat-bg)" }}
        >
          <AttachButton onAddFiles={onAddFiles} />
          <label className="sr-only" htmlFor="chat-input">{t("composer.label")}</label>
          <textarea
            id="chat-input"
            ref={textareaRef}
            value={text}
            rows={1}
            onChange={(event) => onTextChange(event.target.value)}
            onPaste={pasteImageInto(onAddFiles)}
            onKeyDown={(event) => {
              const touch = typeof window !== "undefined" && window.matchMedia("(pointer: coarse)").matches;
              if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing && !touch) {
                event.preventDefault();
                if (canSend && !sending) onSend();
              }
            }}
            placeholder={interrupting ? t("composer.interruptPlaceholder") : t("composer.placeholder")}
            className="min-h-11 min-w-0 flex-1 resize-none bg-transparent px-1 py-2.5 text-[16px] leading-6 outline-none placeholder:text-[var(--chat-text-muted)] sm:min-h-9 sm:py-2 md:text-sm md:leading-5"
            style={{ color: "var(--chat-text)", caretColor: "var(--chat-accent)" }}
          />
          {anyRunning && (
            <InputIconButton label={t("composer.stopAll")} onClick={onStopAll} disabled={stoppingAll} data-role="stop-all">
              <StopGlyph busy={stoppingAll} />
            </InputIconButton>
          )}
          <button
            type="button"
            onClick={onSend}
            disabled={!canSend || sending}
            title={sendTitle}
            aria-label={sendTitle}
            className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-full transition-[filter,opacity] duration-150 hover:brightness-110 active:opacity-70 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--chat-focus)] disabled:opacity-40 sm:h-9 sm:w-9"
            style={{ background: "var(--chat-accent)", color: "var(--chat-bg)" }}
          >
            {sending ? <Loader2 size={14} aria-hidden="true" className="motion-safe:animate-spin" /> : interrupting ? <Zap size={14} aria-hidden="true" /> : <SendHorizontal size={14} aria-hidden="true" />}
            <span className="sr-only">{sendLabel}</span>
          </button>
        </div>
        {interrupting && (
          <p className="break-words px-1 text-[10px] leading-4 [overflow-wrap:anywhere]" style={{ color: "var(--chat-accent)" }}>
            {t("composer.interruptNote", { names: interruptNames })}
          </p>
        )}
      </div>
    </div>
  );
}
