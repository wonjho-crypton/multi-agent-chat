"use client";

import { useEffect, useRef, useState } from "react";
import { FileText, Sparkles, X } from "lucide-react";
import {
  type ChatAttachment,
  type ChatRun,
  type ChatTargetId,
  type ChatTargetInfo,
  type ChatTurn,
} from "@/lib/chat/types";
import { RunPanel } from "./RunPanel";
import { ICON_BUTTON, TargetLogo, formatBytes, useTargetNames } from "./agentVisual";
import { t } from "@/lib/chat/i18n";

/**
 * 답 배치. 화면 폭이 아니라 대화 영역의 실제 폭으로 열 수를 정한다 —
 * 대화 목록을 뺀 폭이 좁으면 넓은 화면에서도 한 열이 읽을 수 없게 좁아진다.
 * 열 하나의 최소 폭을 주고 자리가 모자라면 아래로 내린다. min(…, 100%) 라 좁은 화면에서도 넘치지 않는다.
 * 칸 구분은 박스 대신 얇은 세로·가로 선(globals.css .chat-answer-grid)으로만 한다.
 * 4칸일 때 26rem 이면 1280px 에서 한 줄에 하나씩 쌓였다 → 개수와 무관하게 20rem(2×2).
 */
const COLUMN_MIN = "20rem";

export function answerGridStyle(count: number): React.CSSProperties | undefined {
  return count >= 2 ? { gridTemplateColumns: `repeat(auto-fit, minmax(min(${COLUMN_MIN}, 100%), 1fr))` } : undefined;
}

/** 답 칸은 시작 시각이 아니라 정해진 순서(도구 셋, 그 뒤에 서비스)로 놓는다. */
function byTargetOrder(rank: (id: ChatTargetId) => number) {
  return (a: ChatRun, b: ChatRun): number => rank(a.target) - rank(b.target) || (a.startedAt < b.startedAt ? -1 : a.startedAt > b.startedAt ? 1 : 0);
}

function UserAttachments({ attachments }: { attachments: ChatAttachment[] }) {
  const [open, setOpen] = useState<ChatAttachment | null>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    closeRef.current?.focus();
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") setOpen(null); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);
  const images = attachments.filter((item) => item.kind === "image");
  const files = attachments.filter((item) => item.kind !== "image");
  return (
    <>
      {images.length > 0 && (
        <div className="mb-1 flex min-w-0 flex-wrap justify-end gap-1">
          {images.map((image) => (
            <button
              key={image.id}
              type="button"
              onClick={() => setOpen(image)}
              className="block max-w-full overflow-hidden rounded border transition-opacity duration-150 hover:opacity-90 active:opacity-70 focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--chat-focus)]"
              style={{ borderColor: "var(--chat-user-border)" }}
              aria-label={t("image.enlargeOf", { name: image.name })}
            >
              <img src={image.url} alt={image.name} className="block h-auto max-h-40 w-auto max-w-full object-contain" loading="lazy" />
            </button>
          ))}
        </div>
      )}
      {files.length > 0 && (
        <ul className="mb-1 flex min-w-0 flex-col gap-0.5">
          {files.map((file) => (
            <li key={file.id} className="min-w-0">
              <a
                href={file.url}
                target="_blank"
                rel="noreferrer"
                className="inline-flex min-h-11 min-w-0 max-w-full items-center gap-1 rounded text-xs underline-offset-2 transition-colors duration-150 hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--chat-focus)] sm:min-h-6"
                style={{ color: "var(--chat-text)" }}
              >
                <FileText size={12} aria-hidden="true" className="shrink-0" />
                <span className="min-w-0 break-words [overflow-wrap:anywhere]">{file.name}</span>
                <span className="shrink-0 text-[10px]" style={{ color: "var(--chat-text-muted)" }}>{formatBytes(file.size)}</span>
              </a>
            </li>
          ))}
        </ul>
      )}
      {open && (
        <div
          className="fixed inset-0 z-[70] flex items-center justify-center p-4"
          style={{ background: "color-mix(in srgb, var(--chat-bg) 88%, transparent)" }}
          role="dialog"
          aria-modal="true"
          aria-label={open.name}
          onClick={() => setOpen(null)}
        >
          <img src={open.url} alt={open.name} className="max-h-full max-w-full rounded-lg object-contain shadow-[var(--chat-shadow)]" onClick={(event) => event.stopPropagation()} />
          <button
            ref={closeRef}
            type="button"
            onClick={() => setOpen(null)}
            className={`${ICON_BUTTON} absolute right-3 top-3 border`}
            style={{ borderColor: "var(--chat-border)", background: "var(--chat-surface)", color: "var(--chat-text)" }}
            aria-label={t("image.enlargeClose")}
          >
            <X size={16} aria-hidden="true" />
          </button>
        </div>
      )}
    </>
  );
}

function SynthesisBar({
  turn,
  targets,
  choice,
  onChoice,
  onSynthesize,
  disabled,
}: {
  turn: ChatTurn;
  targets: ChatTargetId[];
  choice: ChatTargetId | null;
  onChoice: (target: ChatTargetId) => void;
  onSynthesize: () => void;
  disabled: boolean;
}) {
  const naming = useTargetNames();
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 py-0.5 text-[11px]" style={{ color: "var(--chat-text-secondary)" }}>
      <span className="inline-flex items-center gap-1 font-semibold">
        <Sparkles size={12} aria-hidden="true" style={{ color: "var(--chat-accent)" }} />
        {t("synthesis.model")}
      </span>
      {targets.length === 0 ? (
        <span style={{ color: "var(--chat-text-muted)" }}>{t("synthesis.none")}</span>
      ) : (
        <div className="flex flex-wrap items-center gap-1" role="radiogroup" aria-label={t("synthesis.modelOf", { seq: turn.seq })}>
          {targets.map((id) => {
            const on = id === choice;
            return (
              <button
                key={id}
                type="button"
                role="radio"
                aria-checked={on}
                onClick={() => onChoice(id)}
                title={naming.label(id)}
                aria-label={naming.label(id)}
                className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-full border transition-colors duration-150 hover:bg-[var(--chat-surface-muted)] active:opacity-70 focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--chat-focus)] sm:min-h-7 sm:min-w-7"
                style={{
                  borderColor: on ? "var(--chat-accent)" : "var(--chat-border)",
                  background: on ? "var(--chat-accent-soft)" : "transparent",
                  boxShadow: on ? "inset 0 0 0 1px var(--chat-accent)" : undefined,
                }}
              >
                <TargetLogo target={id} size={14} />
              </button>
            );
          })}
        </div>
      )}
      <button
        type="button"
        onClick={onSynthesize}
        disabled={disabled || !choice}
        className="inline-flex min-h-11 items-center gap-1 rounded-full px-3 text-[11px] font-semibold transition-[filter,opacity] duration-150 hover:brightness-110 active:opacity-70 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--chat-focus)] disabled:opacity-40 sm:min-h-7"
        style={{ background: "var(--chat-accent)", color: "var(--chat-bg)" }}
        aria-label={choice ? t("synthesis.runWith", { name: naming.label(choice) }) : t("synthesis.run")}
      >
        <Sparkles size={12} aria-hidden="true" />
        {t("run.synthesis")}
      </button>
    </div>
  );
}

/**
 * 사용자가 보낸 글(오른쪽 말풍선). 보통 대화의 질문과 회의실의 주제·내 글이 함께 쓴다.
 * caption 은 말풍선 위의 작은 구분 글(회의실의 "주제"), showTargets=false 면 보낸 대상 로고를 그리지 않는다.
 */
export function UserBubble({ turn, caption, showTargets = true }: { turn: ChatTurn; caption?: string; showTargets?: boolean }) {
  const attachments = turn.attachments ?? [];
  const naming = useTargetNames();
  return (
    <div className="flex w-full min-w-0 flex-col items-end gap-1">
      {caption && <span className="px-1 text-[10px] font-semibold" style={{ color: "var(--chat-text-muted)" }}>{caption}</span>}
      {/* 테두리 없는 둥근 말풍선(보낸 쪽 아래 모서리만 덜 둥글게). 보낸 대상 로고는 말풍선 밖 아래에 작게. */}
      <div
        className="min-w-0 max-w-[88%] rounded-[20px] rounded-br-md px-3.5 py-2 [overflow-wrap:anywhere] md:max-w-[75%]"
        style={{ background: "var(--chat-user-bg)", color: "var(--chat-text)" }}
      >
        {attachments.length > 0 && <UserAttachments attachments={attachments} />}
        {turn.text && <p className="whitespace-pre-wrap break-words text-[15px] leading-6 [overflow-wrap:anywhere]">{turn.text}</p>}
      </div>
      {showTargets && turn.targets.length > 0 && (
        <p className="flex flex-wrap items-center justify-end gap-1 px-1 opacity-70" aria-label={t("turn.sentTo", { names: turn.targets.map((target) => naming.label(target.id)).join(", ") })}>
          {turn.targets.map((target, index) => <TargetLogo key={`${target.id}-${index}`} target={target.id} size={12} />)}
        </p>
      )}
    </div>
  );
}

export function TurnView({
  turn,
  runs,
  targetInfo,
  now,
  stoppingIds,
  onStop,
  synthTargets,
  synthTarget,
  onSynthTargetChange,
  onSynthesize,
  synthesizing,
}: {
  turn: ChatTurn;
  runs: ChatRun[];
  targetInfo: Partial<Record<ChatTargetId, ChatTargetInfo>>;
  now: number;
  stoppingIds: ReadonlySet<string>;
  onStop: (runId: string) => void;
  /** 지금 종합에 쓸 수 있는 대상(이 질문에 쓴 대상 중). */
  synthTargets: ChatTargetId[];
  synthTarget: ChatTargetId | null;
  onSynthTargetChange: (turnId: string, target: ChatTargetId) => void;
  onSynthesize: (turn: ChatTurn, target: ChatTargetId) => void;
  synthesizing: boolean;
}) {
  const naming = useTargetNames();
  const answers = runs.filter((run) => run.kind === "answer").sort(byTargetOrder(naming.rank));
  const syntheses = runs.filter((run) => run.kind === "synthesis");
  const doneCount = answers.filter((run) => run.status === "done").length;
  const synthRunning = syntheses.some((run) => run.status === "running");
  const selected = synthTarget && synthTargets.includes(synthTarget) ? synthTarget : synthTargets[0] ?? null;
  return (
    <article className="flex min-w-0 flex-col gap-2" aria-label={t("turn.question", { seq: turn.seq })}>
      <UserBubble turn={turn} />
      {answers.length > 0 && (
        <div className={`chat-answer-grid grid min-w-0 ${answers.length === 1 ? "grid-cols-1" : ""}`} style={answerGridStyle(answers.length)}>
          {answers.map((run) => (
            <div key={run.id} className="chat-answer-cell min-w-0">
              <RunPanel run={run} target={targetInfo[run.target]} now={now} stopping={stoppingIds.has(run.id)} onStop={onStop} />
            </div>
          ))}
        </div>
      )}
      {doneCount >= 2 && (
        <SynthesisBar
          turn={turn}
          targets={synthTargets}
          choice={selected}
          onChoice={(target) => onSynthTargetChange(turn.id, target)}
          onSynthesize={() => selected && onSynthesize(turn, selected)}
          disabled={synthRunning || synthesizing}
        />
      )}
      {syntheses.map((run) => (
        <RunPanel key={run.id} run={run} target={targetInfo[run.target]} now={now} stopping={stoppingIds.has(run.id)} onStop={onStop} />
      ))}
    </article>
  );
}
