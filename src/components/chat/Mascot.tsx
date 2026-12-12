"use client";

import Image from "next/image";
import { useEffect, useRef, useState } from "react";
import { APP_NAME } from "@/lib/chat/appInfo";
import { MASCOT_STATE_LABEL, RUN_PHASE_LABEL, conversationMascot, type MascotState } from "@/lib/chat/appStatus";
import type { ChatAppStatusRun } from "@/lib/chat/types";
import { TargetLogo } from "./agentVisual";
import { t } from "@/lib/chat/i18n";

/**
 * 왼쪽 위 마스코트. 앱 전체에서 실행 중인 답을 보고 쉼·생각·작업·대화 정리·일이 많음·일이 너무 많음 가운데 하나를 그린다.
 * 그림은 public/mascot/ 의 상태별 PNG 다(일이 많음은 busy, 일이 너무 많음은 tired).
 * 누르면 실행 중인 답의 목록이 열리고, 줄을 누르면 그 대화로 간다.
 */

type Pose = "rest" | "thinking" | "working" | "compress" | "busy" | "tired" | "done";

const POSES: readonly Pose[] = ["rest", "thinking", "working", "compress", "busy", "tired", "done"];

const POSE_OF: Record<MascotState, Pose> = {
  rest: "rest",
  thinking: "thinking",
  working: "working",
  compacting: "compress",
  busy: "busy",
  tired: "tired",
};

const MUTED = { color: "var(--chat-text-muted)" } as const;

export function Mascot({ runs, conversationId, justFinished, onOpenConversation }: { runs: ChatAppStatusRun[]; conversationId: string | null; justFinished: boolean; onOpenConversation: (id: string) => void }) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const { state, otherCount } = conversationMascot(runs, conversationId);
  const pose: Pose = state === "rest" && justFinished ? "done" : POSE_OF[state];
  const label = `${APP_NAME} — ${MASCOT_STATE_LABEL[state]}`;

  useEffect(() => {
    if (!open) return;
    const onPointer = (event: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      setOpen(false);
      buttonRef.current?.focus();
    };
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [open]);

  return (
    <div ref={rootRef} className="relative -mx-1.5 shrink-0 sm:mx-0">
      <button
        ref={buttonRef}
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-haspopup="dialog"
        aria-expanded={open}
        title={label}
        className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-md transition-opacity duration-150 hover:opacity-80 active:opacity-60 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[var(--chat-focus)] sm:min-h-10 sm:min-w-10"
      >
        <span role="img" aria-label={label} data-mascot={state} data-pose={pose} className="relative block size-8 rounded-full sm:size-9" style={{ background: "var(--chat-surface-muted)", boxShadow: "inset 0 0 0 1px var(--chat-border)" }}>
          <span className="mascot-body">
            {POSES.map((name) => (
              <Image key={name} src={`/mascot/${name}.png`} alt="" fill sizes="36px" unoptimized loading="eager" draggable={false} data-on={name === pose} className="mascot-pose" />
            ))}
          </span>
          {state === "rest" && !justFinished && (
            <>
              <span aria-hidden="true" className="mascot-mark mascot-z -top-0.5 right-0 text-[8px] font-bold leading-none" style={MUTED}>z</span>
              <span aria-hidden="true" className="mascot-mark mascot-z -top-1.5 -right-1 text-[6px] font-bold leading-none" style={{ ...MUTED, animationDelay: "1.4s" }}>z</span>
            </>
          )}
          {state === "thinking" && (
            <span aria-hidden="true" className="mascot-mark mascot-dots -top-0.5 -right-1 flex gap-px" style={{ color: "var(--chat-accent)" }}>
              <i />
              <i />
              <i />
            </span>
          )}
        </span>
        {otherCount > 0 && <span className="absolute right-0 top-0 rounded-full px-1 text-[10px] font-semibold leading-4 tabular-nums" style={{ background: "var(--chat-accent)", color: "var(--chat-surface)" }} aria-label={t("mascot.otherRuns", { n: otherCount })}>{otherCount}</span>}
      </button>
      {open && (
        <div
          role="dialog"
          aria-label={t("mascot.runs")}
          className="absolute left-0 top-full z-50 mt-1 max-h-[60dvh] w-[min(20rem,calc(100vw-1.5rem))] overflow-y-auto rounded-lg border p-1"
          style={{ background: "var(--chat-surface)", borderColor: "var(--chat-border)", boxShadow: "var(--chat-shadow)" }}
        >
          {runs.length === 0 ? (
            <p className="px-2 py-2 text-xs" style={MUTED}>{t("mascot.resting")}</p>
          ) : (
            <ul className="flex flex-col">
              {runs.map((run) => (
                <li key={run.runId}>
                  <button
                    type="button"
                    onClick={() => {
                      setOpen(false);
                      onOpenConversation(run.conversationId);
                    }}
                    className="flex min-h-11 w-full min-w-0 items-center gap-2 rounded-md px-2 text-left transition-colors duration-150 hover:bg-[var(--chat-surface-muted)] active:opacity-70 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[var(--chat-focus)] sm:min-h-9"
                  >
                    <TargetLogo target={run.target} size={18} name={run.targetLabel} label={run.label} />
                    <span className="min-w-0 flex-1 truncate text-xs font-semibold" style={{ color: "var(--chat-text)" }}>{run.title || t("mascot.untitled")}</span>
                    <span className="max-w-[9ch] shrink-0 truncate text-[11px]" style={{ color: "var(--chat-text-secondary)" }}>{run.label}</span>
                    <span className="shrink-0 text-[11px] font-semibold" style={{ color: "var(--chat-accent)" }}>{RUN_PHASE_LABEL[run.phase]}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
