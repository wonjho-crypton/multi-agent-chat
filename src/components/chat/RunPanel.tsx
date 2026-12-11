"use client";

import { useEffect, useState } from "react";
import { Check, Copy, Link2, Sparkles } from "lucide-react";
import { renderMarkdown } from "./Markdown";
import { StopGlyph } from "./ComposerParts";
import { RunFiles } from "./WorkFiles";
import { costLabelText, facilitatorDecisionView, meetingOutputsLabel, usageCostLabel } from "@/lib/chat/clientState";
import { messageMap, t } from "@/lib/chat/i18n";
import { isServiceId, type ChatRun, type ChatTargetInfo } from "@/lib/chat/types";
import {
  AGENT_STATE_COLOR,
  AGENT_STATE_LABEL,
  AgentAvatar,
  ICON_BUTTON,
  describeRunModel,
  describeRunModelTitle,
  formatTokens,
  runAgentState,
  extraStatusText,
  runElapsed,
  useTargetNames,
} from "./agentVisual";

const CARRY_LABEL = messageMap({ verbatim: "carry.verbatim", summarized: "carry.summarized", truncated: "carry.truncated" });

/** 본문 규칙(말풍선 없음, 좁은 줄 간격, 긴 글·코드 줄바꿈). */
const BODY_CLASS =
  "min-w-0 max-w-full overflow-hidden text-sm leading-5 [overflow-wrap:anywhere] [&_*]:min-w-0 [&_a]:break-words [&_a]:underline [&_code]:break-words [&_li]:break-words [&_p]:break-words [&_pre]:max-w-full [&_pre]:overflow-hidden [&_pre]:whitespace-pre-wrap [&_pre]:break-words [&_table]:min-w-0";

/**
 * 답 하나. 박스·테두리 없이 머리줄(로고·이름·모델·상태·시간 … 오른쪽에 토큰·앞 대화·복사·중단)과 본문.
 * 회의 발언(run.meta 가 있음)이면 이름 자리에 자리 이름·역할을 쓰고, 간사 정리·결론을 표시한다.
 * 단계 진행의 결과(step 이 있음)면 머리에 "N단계"를 붙이고 발언 대신 결과라고 부른다.
 */
export function RunPanel({
  run,
  target,
  now,
  stopping = false,
  onStop,
  step,
}: {
  run: ChatRun;
  target: ChatTargetInfo | undefined;
  now: number;
  stopping?: boolean;
  /** 없으면 중단 버튼을 그리지 않는다 — 회의 발언은 아래 "멈춤" 하나로만 멈춘다(발언 하나만 끊으면 회의 차례가 어긋난다). */
  onStop?: (runId: string) => void;
  /** 단계 진행에서 이 결과의 단계 번호(1부터). */
  step?: number;
}) {
  const state = runAgentState(run);
  const running = run.status === "running";
  const meta = run.meta;
  const naming = useTargetNames();
  const name = meta?.seatName || naming.label(run.target);
  // 자리 이름과 서비스 이름은 길 수 있어 좁은 화면에서 줄바꿈된다(도구의 짧은 이름은 줄이지 않는다).
  const longName = !!meta || isServiceId(run.target);
  const synthesis = run.kind === "synthesis";
  const conclusion = meta?.part === "conclude";
  const stepLabel = step ? t("run.step", { step }) : null;
  const partLabel = conclusion ? meetingOutputsLabel(meta?.outputs) : meta?.part === "open" ? t("run.part.open") : meta?.part === "facilitate" ? t("run.part.facilitate") : stepLabel;
  // 자동 회의의 간사 발언(meta.auto)은 기계가 읽는 결정 덩어리를 빼고 보이며, 끝나면 본문 아래에 "다음: 동시에 · 쟁점 …" 한 줄을 붙인다.
  const decision = facilitatorDecisionView(run);
  const bodyText = decision ? decision.text : run.text;
  const kind = stepLabel ? "result" : meta ? "remark" : "answer";
  const accented = synthesis || conclusion;
  const stateLabel = meta && state === "writing" ? (stepLabel ? t("run.state.stepWriting") : t("run.state.speaking")) : AGENT_STATE_LABEL[state];
  const elapsed = runElapsed(run, now);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);

  const usage = run.usage;
  const input = formatTokens(usage?.inputTokens);
  const output = formatTokens(usage?.outputTokens);
  const tps = typeof usage?.tokensPerSec === "number" && Number.isFinite(usage.tokensPerSec) && usage.tokensPerSec > 0 ? `${usage.tokensPerSec.toFixed(1)} tok/s` : null;
  const thinking = formatTokens(usage?.thinkingTokens);
  const costLabel = usageCostLabel(usage);
  const tokenText = [input ? t("usage.inputShort", { n: input }) : null, output ? `${output} tok` : null, thinking ? t("usage.thinkingShort", { n: thinking }) : null, tps].filter(Boolean).join(" · ");
  const tokenTitle = [
    typeof usage?.inputTokens === "number" ? t("usage.inputTokens", { n: usage.inputTokens.toLocaleString("en-US") }) : null,
    typeof usage?.outputTokens === "number" ? t("usage.outputTokens", { n: usage.outputTokens.toLocaleString("en-US") }) : null,
    typeof usage?.thinkingTokens === "number" ? t("usage.thinkingTokens", { n: usage.thinkingTokens.toLocaleString("en-US") }) : null,
    tps ? t("usage.speed", { tps }) : null,
    // 구독으로 돈 실행(한도 정보가 있거나 서버가 단가로 셈한 값)은 청구액이 아니라 환산이다. 실제 API 청구만 "비용". 서비스 단가로 셈한 값은 "추정".
    costLabel && typeof usage?.costUsd === "number" ? `${costLabelText(costLabel)} $${usage.costUsd.toFixed(4)}` : null,
  ].filter(Boolean).join(" · ");

  const carry = run.carry;
  const carryTitle = carry.mode !== "none" ? t("carry.title", { turns: carry.turns, chars: carry.chars.toLocaleString("en-US"), mode: CARRY_LABEL[carry.mode] }) : "";
  const modelText = describeRunModel(target, run);
  const modelTitle = describeRunModelTitle(target, run);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(bodyText);
      setCopied(true);
    } catch { /* 복사 권한 없음 */ }
  };

  return (
    <section
      className={`flex min-w-0 flex-col py-1 ${accented ? "border-l-2 pl-3" : ""}`}
      style={accented ? { borderColor: "var(--chat-accent)" } : undefined}
      aria-label={`${synthesis ? `${t("run.synthesis")} · ` : partLabel ? `${partLabel} · ` : ""}${t(`run.of.${kind}`, { name })}`}
      aria-busy={running}
    >
      {/* 왼쪽 묶음(로고·이름·모델·상태·시간)은 낱말 단위로만 줄바꿈하고 min-width 를 내용에 맡긴다 —
          자리가 모자라면 오른쪽 묶음(토큰·앞 대화·복사·중단)이 통째로 다음 줄로 내려간다. */}
      <header className="mb-1 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5 text-xs [word-break:keep-all]">
        <div className="flex max-w-full flex-[1_1_auto] flex-wrap items-center gap-x-1.5 gap-y-0.5">
          {/* 자리 이름은 20자까지라 좁은 화면에서 줄어들 수 있어야 한다(보통 답의 짧은 이름은 줄이지 않는다). */}
          <span className={`inline-flex items-center gap-1.5 ${longName ? "min-w-0 max-w-full" : "shrink-0"}`}>
            <AgentAvatar target={run.target} state={state} size={20} />
            {synthesis && (
              <span className="inline-flex shrink-0 items-center gap-0.5 rounded-full px-1.5 text-[10px] font-semibold leading-4" style={{ background: "var(--chat-accent-soft)", color: "var(--chat-accent)" }}>
                <Sparkles size={10} aria-hidden="true" />
                {t("run.synthesis")}
              </span>
            )}
            {partLabel && (
              <span
                className="inline-flex shrink-0 items-center rounded-full px-1.5 text-[10px] font-semibold leading-4"
                style={conclusion ? { background: "var(--chat-accent-soft)", color: "var(--chat-accent)" } : { background: "var(--chat-surface-muted)", color: "var(--chat-text-secondary)" }}
              >
                {partLabel}
              </span>
            )}
            <strong className={`text-xs font-semibold tracking-[-0.01em] ${longName ? "min-w-0 break-words [overflow-wrap:anywhere]" : "whitespace-nowrap"}`} style={{ color: "var(--chat-text)" }}>{name}</strong>
          </span>
          {/* 작성을 맡긴 발언은 역할 대신 그때 적은 추가 지시를 보인다. */}
          {(meta?.note ?? meta?.role) && (
            <span className="min-w-0 max-w-[min(24ch,100%)] truncate text-[10px]" style={{ color: "var(--chat-text-muted)" }} title={meta?.note ?? meta?.role}>{meta?.note ?? meta?.role}</span>
          )}
          <span className="break-words text-[10px]" style={{ color: "var(--chat-text-muted)" }} title={modelTitle}>{modelText}</span>
          <span className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-[10px] font-semibold" style={{ color: AGENT_STATE_COLOR[state] }}>
            <span className={`h-1.5 w-1.5 shrink-0 rounded-full bg-current ${running ? "motion-safe:animate-pulse" : ""}`} aria-hidden="true" />
            {stateLabel}
            {elapsed && <span className="font-normal tabular-nums" style={{ color: "var(--chat-text-muted)" }}>{elapsed}</span>}
          </span>
          {extraStatusText(run) && (
            <span className="min-w-0 break-words text-[10px] [overflow-wrap:anywhere]" style={{ color: "var(--chat-text-secondary)" }}>{extraStatusText(run)}</span>
          )}
        </div>
        {(tokenText || carry.mode !== "none" || bodyText || running) && (
          <div className="ml-auto flex max-w-full shrink-0 flex-wrap items-center justify-end gap-x-1.5">
            {tokenText && (
              <span className="break-words text-[10px] tabular-nums" style={{ color: "var(--chat-text-muted)" }} title={tokenTitle}>{tokenText}</span>
            )}
            {carry.mode !== "none" && (
              <span className="inline-flex shrink-0 items-center gap-0.5 text-[10px]" style={{ color: "var(--chat-text-muted)" }} title={carryTitle} aria-label={carryTitle}>
                <Link2 size={10} aria-hidden="true" />
                {t("carry.short", { turns: carry.turns })}
              </span>
            )}
            {bodyText && !running && (
              <button type="button" onClick={() => void copy()} className={ICON_BUTTON} style={{ color: "var(--chat-text-secondary)" }} aria-label={copied ? t("common.copied") : t(`run.copyOf.${kind}`, { name })} title={copied ? t("common.copied") : t(`run.copy.${kind}`)}>
                {copied ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
              </button>
            )}
            {running && onStop && (
              <button
                type="button"
                onClick={() => onStop(run.id)}
                disabled={stopping}
                className={ICON_BUTTON}
                style={{ color: "var(--chat-text-secondary)" }}
                aria-label={t("run.stopOf", { name })}
                title={stopping ? t("run.stopping") : t("run.stopThis")}
              >
                <StopGlyph busy={stopping} />
              </button>
            )}
          </div>
        )}
      </header>
      {/* 서비스에는 글 파일의 내용만 간다 — 전하지 못한 자료는 답 바로 위에 적는다. */}
      {run.delivery?.undelivered?.length ? (
        <p className="mb-1 min-w-0 break-words text-[11px] leading-4 [overflow-wrap:anywhere]" style={{ color: "var(--chat-warn)" }} data-role="undelivered">
          {t("run.undelivered", { names: run.delivery.undelivered.join(", ") })}
        </p>
      ) : null}
      {run.delivery?.truncated?.length ? (
        <p className="mb-1 min-w-0 break-words text-[11px] leading-4 [overflow-wrap:anywhere]" style={{ color: "var(--chat-text-secondary)" }} data-role="truncated">
          {t("run.truncated", { names: run.delivery.truncated.join(", ") })}
        </p>
      ) : null}
      {bodyText ? (
        <div className={BODY_CLASS} style={{ color: "var(--chat-text)" }}>{renderMarkdown(bodyText)}</div>
      ) : running ? (
        <p className="text-sm leading-5" style={{ color: "var(--chat-text-muted)" }}>{stepLabel ? t("run.waiting.step") : meta ? t("run.waiting.remark") : t("run.waiting.answer")}</p>
      ) : null}
      {decision?.next && (
        <p data-decision className="mt-1 break-words text-[11px] font-semibold leading-4 [overflow-wrap:anywhere]" style={{ color: "var(--chat-text-secondary)" }}>{decision.next}</p>
      )}
      {/* 이 발언 동안 작업 폴더에 생기거나 바뀐 자료. */}
      {meta?.files && <RunFiles conversationId={run.conversationId} files={meta.files} owner={name} />}
      {run.steps.length > 0 && (
        <details className="mt-1 min-w-0 text-[11px]" style={{ color: "var(--chat-text-secondary)" }}>
          <summary className="inline-flex min-h-11 cursor-pointer items-center rounded transition-colors duration-150 hover:text-[var(--chat-text)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--chat-focus)] sm:min-h-6">
            {t("run.steps", { n: run.steps.length })}
          </summary>
          <ol className="min-w-0 space-y-0.5 pb-1 pl-2">
            {run.steps.map((step, index) => (
              <li key={`${step.at}-${index}`} className="break-words [overflow-wrap:anywhere]">{step.text}</li>
            ))}
          </ol>
        </details>
      )}
      {/* 중단은 머리줄의 "중단됨"으로 충분하다 — 서버가 중단 실행에 남기는 종료 사유를 "오류"로 보이지 않는다. */}
      {run.errorText && run.status !== "interrupted" && (
        <p className="mt-1 break-words text-xs leading-5 [overflow-wrap:anywhere]" style={{ color: AGENT_STATE_COLOR.error }}>
          {t("run.error", { text: run.errorText })}
        </p>
      )}
    </section>
  );
}
