"use client";

import { workFileUrl } from "./WorkFiles";

import { Fragment, useEffect, useId, useRef, useState, type ReactNode, type RefObject } from "react";
import { Check, ChevronRight, ChevronDown, Download, Folder, ListChecks, Loader2, Play, Repeat, SendHorizontal, User, X } from "lucide-react";
import {
  CHAT_LIMITS,
  type ChatMeeting,
  type ChatRun,
  type ChatTargetId,
  type ChatTargetInfo,
  type MeetingActionRequest,
  type MeetingSpeak,
  type MeetingState,
} from "@/lib/chat/types";
import {
  groupMeetingDiscussions,
  type MeetingDiscussion,
  isAutoMeeting,
  isAutoRunning,
  isMeetingReady,
  isOpenMeeting,
  isPipelineMeeting,
  meetingFacilitatorLabel,
  meetingStatusText,
  meetingStripSeatCount,
  outsideWriterSeat,
  pipelineStatusText,
  SPEAK_TOGGLE_IN_PANEL_SEATS,
  shortWorkDir,
  type AutoMeetingResult,
  type MeetingCost,
  type MeetingCostLimit,
  type MeetingCostTarget,
  type MeetingCostTight,
  type MeetingTranscriptItem,
  type SeatUsage,
  type TargetPreference,
  costLabelTextOr,
} from "@/lib/chat/clientState";
import { MeetingSeatsButton, SpeakToggle, type SeatModelChoice } from "./MeetingSeatsPanel";
import { RoundStepper } from "./MeetingSetup";
import { RunPanel } from "./RunPanel";
import { isAppleStandalone, useFilePreview } from "./FilePreview";
import { WriterButton, type WriterPicker } from "./WriterPanel";
import { SOFT_ACCENT_BORDER } from "./TargetPicker";
import { UserBubble, answerGridStyle } from "./TurnView";
import { AGENT_STATE_LABEL, AgentAvatar, ICON_BUTTON, TargetLogo, formatTokens, pickDetail, runAgentState, useTargetNames } from "./agentVisual";
import { AttachButton, AttachmentChips, InputIconButton, StopGlyph, pasteImageInto, type ComposerAttachment } from "./ComposerParts";
import { t } from "@/lib/chat/i18n";
import { limitName, resetInText } from "@/lib/chat/limitText";

const LINE_PX = 20;
const MAX_LINES = 6;
/** 바퀴를 정해 둔 옛 회의가 끝났을 때 한 번에 더 돌릴 수 있는 바퀴. */
const MAX_EXTRA_ROUNDS = 3;

const MEETING_STATE_COLOR: Record<MeetingState, string> = {
  ready: "var(--chat-text-muted)",
  running: "var(--chat-accent)",
  waiting: "var(--chat-accent)",
  done: "var(--chat-ok)",
  stopped: "var(--chat-idle)",
  error: "var(--chat-warn)",
};

/**
 * 머리줄의 회의 상태 한 줄. 열린 회의: 지금 답하는 자리와 순서("Codex 답하는 중 · 2/3") 또는 "내 차례".
 * 바퀴를 정해 둔 옛 회의: 바퀴 · 지금 차례 · 간사. 단계 진행은 단계 · 지금 하는 일(간사 없음). 주제를 받기 전에는 "주제를 기다리는 중".
 */
export function MeetingStatusLine({ meeting }: { meeting: ChatMeeting }) {
  const text = isPipelineMeeting(meeting) ? pipelineStatusText(meeting) : [meetingStatusText(meeting), meetingFacilitatorLabel(meeting)].filter(Boolean).join(" · ");
  // 열린 회의의 done 은 끝이 아니라 내 차례다 — 기다림과 같은 색.
  const color = isOpenMeeting(meeting) && meeting.state === "done" ? MEETING_STATE_COLOR.waiting : MEETING_STATE_COLOR[meeting.state];
  return (
    <p role="status" className="flex min-w-0 items-center gap-1 text-[10px] leading-4" title={text}>
      <span
        className={`h-1.5 w-1.5 shrink-0 rounded-full ${meeting.state === "running" ? "motion-safe:animate-pulse" : ""}`}
        style={{ background: color }}
        aria-hidden="true"
      />
      <span className="min-w-0 truncate" style={{ color: "var(--chat-text-secondary)" }}>{text}</span>
    </p>
  );
}

/** 자리 머리 위의 토큰 숫자. 값이 바뀌면(발언이 끝나 사용량이 더해지면) 한 번 깜빡인다 — 처음 그릴 때는 가만히 둔다. */
function SeatTokens({ usage }: { usage: SeatUsage | undefined }) {
  const output = formatTokens(usage?.outputTokens);
  const thinking = formatTokens(usage?.thinkingTokens);
  const [first] = useState(output);
  if (!output) return null;
  return (
    // key 로 다시 그려 깜빡임을 처음부터 돌린다. 말하는 동안 숫자를 지어 올리지 않는다.
    // 좁은 화면은 두 줄(자리 폭이 3rem 까지 줄어든다), 넓은 화면은 "2.8k tok · 생각 2.6k" 한 줄 — 발언록 자리를 덜 차지하게.
    <span key={output} className={`flex flex-col items-center leading-none sm:flex-row sm:items-baseline sm:gap-1 ${output !== first ? "motion-safe:animate-[pulse_700ms_ease-out_1]" : ""}`} aria-hidden="true">
      <span className="whitespace-nowrap text-[11px] font-semibold tabular-nums" style={{ color: "var(--chat-text)" }}>
        {output}
        <span className="pl-0.5 text-[9px] font-normal" style={{ color: "var(--chat-text-muted)" }}>tok</span>
      </span>
      {thinking && <span className="whitespace-nowrap pt-1 text-[9px] tabular-nums sm:pt-0 sm:before:pr-1 sm:before:content-['·']" style={{ color: "var(--chat-text-muted)" }}>{t("usage.thinkingShort", { n: thinking })}</span>}
    </span>
  );
}

function usageBreakdown(usage: SeatUsage | undefined): string | null {
  const parts = [
    typeof usage?.inputTokens === "number" ? t("usage.inputShort", { n: usage.inputTokens.toLocaleString("en-US") }) : null,
    typeof usage?.outputTokens === "number" ? t("usage.outputShort", { n: usage.outputTokens.toLocaleString("en-US") }) : null,
    typeof usage?.thinkingTokens === "number" ? t("usage.thinkingShort", { n: usage.thinkingTokens.toLocaleString("en-US") }) : null,
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(" · ") : null;
}

/* ---------- 회의 비용 ---------- */

/** 달러. 1센트보다 작은 값은 넷째 자리까지 보인다. 모르는 값은 null(0 으로 채우지 않는다). */
function formatUsd(value: number | undefined): string | null {
  if (value === undefined || !Number.isFinite(value) || value < 0) return null;
  return `$${value.toFixed(value > 0 && value < 0.01 ? 4 : 2)}`;
}

function formatPct(value: number): string {
  return `${Math.round(value)}%`;
}

/**
 * 남은 양으로 적는다: "주간 한도 61% → 59% 남음". 회의 동안 바뀌지 않았으면 "주간 한도 59% 남음".
 * 초기화 시각이 지난 값은 남은 양으로 적지 않는다.
 */
function formatLimit(limit: MeetingCostLimit): string {
  if (limit.expired) return t("limit.expired", { window: limitName(limit) });
  const from = formatPct(Math.max(0, 100 - limit.fromPct));
  const to = formatPct(Math.max(0, 100 - limit.toPct));
  return t("limit.left", { window: limitName(limit), pct: from === to ? to : `${from} → ${to}` });
}

/** "12/14 09:00 초기화"(이 기기의 시각). 읽지 못하는 값이면 null. */
function formatReset(iso: string | undefined): string | null {
  const at = iso ? new Date(iso) : null;
  if (!at || !Number.isFinite(at.getTime())) return null;
  const two = (value: number) => String(value).padStart(2, "0");
  return t("limit.resetAt", { time: `${at.getMonth() + 1}/${at.getDate()} ${two(at.getHours())}:${two(at.getMinutes())}` });
}

function sumKnown(...values: (number | undefined)[]): number | undefined {
  const known = values.filter((value): value is number => value !== undefined);
  return known.length > 0 ? known.reduce((sum, value) => sum + value, 0) : undefined;
}

/** 남은 양이 이 값(%) 이하면 경고색으로 그린다. */
const LOW_REMAINING_PCT = 20;
const WARN_COLOR = "var(--chat-warn)";

/** 줄어든 양(%p). 10 미만은 소수 한 자리까지("2", "0.8"), 반올림해 0 이 되는 양은 "<0.1". */
function formatPoints(value: number): string {
  if (value >= 10) return String(Math.round(value));
  const rounded = Math.round(value * 10) / 10;
  return rounded > 0 ? String(rounded) : "<0.1";
}

/** 한도 정보를 알려 준 도구(게이지를 그릴 수 있는 도구). */
type GaugeTarget = MeetingCostTarget & { tight: MeetingCostTight };

/** 머리 버튼의 큰 글자: 환산 금액(일부 도구만 알면 "+"). 금액을 하나도 모르면 토큰 합(입력+출력). 둘 다 모르면 null. */
function meetingCostHeadline(cost: MeetingCost): { usd: string | null; text: string | null } {
  const amount = formatUsd(cost.costUsd);
  const usd = amount ? `${amount}${cost.costPartial ? "+" : ""}` : null;
  const tokens = formatTokens(sumKnown(cost.inputTokens, cost.outputTokens));
  // 모두 실제 청구액이 아니면 금액 앞에 "추정"을 붙인다(구독 환산·단가 추정이 섞인 값이다).
  const shown = usd && cost.costLabel !== "비용" ? t("cost.estimatedUsd", { usd }) : usd;
  return { usd, text: shown ?? (tokens ? `${tokens} tok` : null) };
}

/** 한도 막대가 없는 대상(API 서비스·한도를 알려 주지 않는 도구)의 머리 칸: 로고 · 금액(없으면 토큰). 넓은 화면에서만 보인다. */
function CostChip({ entry }: { entry: MeetingCostTarget }) {
  const naming = useTargetNames();
  const usd = formatUsd(entry.costUsd);
  const tokens = formatTokens(sumKnown(entry.inputTokens, entry.outputTokens));
  const text = usd ?? (tokens ? `${tokens} tok` : null);
  if (!text) return null;
  return (
    <span className="hidden shrink-0 items-center gap-1 whitespace-nowrap sm:inline-flex" title={`${naming.label(entry.target)} · ${usd ? `${costLabelTextOr(entry.costLabel, entry.target)} ${usd}` : text}`} data-role="cost-chip">
      <TargetLogo target={entry.target} size={12} />
      <span style={{ color: "var(--chat-text-secondary)" }}>{text}</span>
    </span>
  );
}

/** 펼침 맨 위의 한 줄: "5시간 한도 28% 남음 · 이 회의에서 −2%p · 이 속도면 약 14번 더". 한도 정보가 없으면 t("limit.none"). */
function limitSentence(tight: MeetingCostTight | undefined, scope: string): string {
  if (!tight) return t("limit.none");
  return [
    t("limit.left", { window: limitName(tight), pct: formatPct(tight.remainingPct) }),
    tight.dropPct > 0 ? t("limit.drop", { scope, points: formatPoints(tight.dropPct) }) : tight.measured ? t("limit.noChange", { scope }) : null,
    tight.turnsLeft !== undefined ? t("limit.turnsLeft", { n: tight.turnsLeft.toLocaleString("en-US") }) : null,
  ].filter(Boolean).join(" · ");
}

/**
 * 머리 버튼 안의 구독 잔여량 한 칸: 짧은 이름 · 막대(채운 부분 = 남은 양) · 남은 % · 이 회의에서 줄어든 양(▼, 0 이면 없음).
 * 막대와 ▼ 는 sm 부터 보인다. compact 면 좁은 화면에서도 이름과 남은 % 를 보인다(남은 양이 가장 적은 도구 하나).
 */
/**
 * 머리줄에 자료 단추(WorkFilesButton)가 함께 놓인 좁은 화면에서는 한도 표시가 자리를 내준다 — 제목이 두어 글자로 눌리지 않게.
 * 금액·토큰 글이 있을 때만이다(없으면 단추가 비므로 남긴다). 한도는 단추의 읽어 주는 글과 펼침에 그대로 있다.
 */
const GAUGE_YIELDS = "max-sm:group-has-[[data-role=work-files-button]]/head:hidden";

function LimitGauge({ entry, compact, yields = false }: { entry: GaugeTarget; compact: boolean; yields?: boolean }) {
  const { tight } = entry;
  const naming = useTargetNames();
  const low = tight.remainingPct <= LOW_REMAINING_PCT;
  return (
    <span
      className={`shrink-0 items-center gap-1 whitespace-nowrap ${compact ? `inline-flex max-[359px]:hidden ${yields ? GAUGE_YIELDS : ""}` : "hidden sm:inline-flex"}`}
      title={`${naming.label(entry.target)} · ${limitSentence(tight, t("limit.scope.meeting"))}`}
    >
      <span className="max-w-[12ch] truncate" style={{ color: "var(--chat-text-muted)" }}>{naming.short(entry.target)}</span>
      <span className="hidden h-1 w-9 shrink-0 overflow-hidden rounded-full sm:block" style={{ background: "var(--chat-border)" }}>
        <span
          className="block h-full rounded-full transition-[width,background-color] duration-300"
          style={{ width: `${Math.min(100, Math.max(0, tight.remainingPct))}%`, background: low ? WARN_COLOR : "var(--chat-text-secondary)" }}
        />
      </span>
      <span className="font-semibold" style={{ color: low ? WARN_COLOR : "var(--chat-text)" }}>{formatPct(tight.remainingPct)}</span>
      {tight.dropPct > 0 && <span className="hidden sm:inline" style={{ color: "var(--chat-text-muted)" }}>▼{formatPoints(tight.dropPct)}</span>}
    </span>
  );
}

const COST_DASH = "—";

/** 입력·출력·생각·환산(실제 청구면 비용) 네 칸. 값이 없는 칸은 "—". */
function CostFigures({
  inputTokens,
  outputTokens,
  thinkingTokens,
  usd,
  usdLabel,
}: {
  inputTokens: number | undefined;
  outputTokens: number | undefined;
  thinkingTokens: number | undefined;
  usd: string | null;
  usdLabel: string;
}) {
  const cells: { label: string; value: string | null; title?: string }[] = [
    { label: t("usage.input"), value: formatTokens(inputTokens), title: inputTokens?.toLocaleString("ko-KR") },
    { label: t("usage.output"), value: formatTokens(outputTokens), title: outputTokens?.toLocaleString("ko-KR") },
    { label: t("usage.thinking"), value: formatTokens(thinkingTokens), title: thinkingTokens?.toLocaleString("ko-KR") },
    { label: usdLabel, value: usd },
  ];
  return (
    <dl className="grid min-w-0 grid-cols-4 gap-x-2">
      {cells.map((cell) => (
        <div key={cell.label} className="flex min-w-0 flex-col">
          <dt className="truncate text-[10px] leading-4" style={{ color: "var(--chat-text-muted)" }}>{cell.label}</dt>
          <dd className="truncate text-[11px] font-semibold leading-4 tabular-nums" style={{ color: cell.value ? "var(--chat-text)" : "var(--chat-text-muted)" }} title={cell.title}>
            {cell.value ?? COST_DASH}
          </dd>
        </div>
      ))}
    </dl>
  );
}

/**
 * 회의실 머리 오른쪽의 비용 버튼. 늘 보이는 것은 둘뿐이다 —
 * 이 회의가 돈으로 얼마인지("$0.82", 일부 도구만 알면 "+", 하나도 모르면 토큰 합)와, 구독 잔여량이 얼마 남았고 이 회의에서 얼마나 줄었는지(도구별 게이지).
 * 좁은 화면에서는 금액과 남은 양이 가장 적은 도구 하나("Claude 28%")만, 더 좁으면 금액만 남긴다. 값이 하나도 없으면(주제를 받기 전 등) 그리지 않는다.
 * 누르면 도구별 한 줄(남은 한도 · 이 회의에서 줄어든 양 · 이 속도로 몇 번 더)과 세부가 머리 아래에 펼쳐진다 — 펼침은 가까운 position:relative 조상(머리줄) 폭 안에 놓인다.
 */
export function MeetingCostButton({ cost, pipeline = false, now }: { cost: MeetingCost; pipeline?: boolean; /** 지금(ms). 주면 초기화까지 남은 시간으로 적는다. */ now?: number }) {
  const naming = useTargetNames();
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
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

  const headline = meetingCostHeadline(cost);
  const gauges = cost.targets.filter((entry): entry is GaugeTarget => entry.tight !== undefined);
  // 좁은 화면에 남기는 하나: 남은 양이 가장 적은 도구(같으면 앞의 것).
  const tightest = gauges.reduce<GaugeTarget | null>((low, entry) => (!low || entry.tight.remainingPct < low.tight.remainingPct ? entry : low), null);
  // 접근성 이름은 화면 폭과 무관하게 전체 글: "$0.82 · Claude 5시간 28% 남음 · Codex 주간 33% 남음".
  const summary = [
    headline.text,
    ...gauges.map((entry) => t("limit.leftShort", { name: naming.short(entry.target), window: limitName(entry.tight), pct: formatPct(entry.tight.remainingPct) })),
  ].filter(Boolean).join(" · ");
  if (!summary) return null;
  const countLabel = pipeline ? t("cost.count.runs") : t("cost.count.remarks");
  const scope = pipeline ? t("limit.scope.pipeline") : t("limit.scope.meeting");
  const totalRuns = cost.targets.reduce((sum, entry) => sum + entry.runs, 0);

  return (
    // display:contents — 버튼은 머리줄에 그대로 놓이고, 바깥 누름 판정만 버튼과 펼침을 한데 묶는다.
    <div ref={wrapRef} className="contents">
      <button
        ref={buttonRef}
        type="button"
        onClick={() => setOpen((current) => !current)}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={t("cost.titleWith", { summary })}
        title={t("cost.title")}
        className="inline-flex min-h-11 min-w-11 max-w-[70%] shrink items-center justify-start overflow-hidden rounded-md border px-2 text-[10px] font-medium tabular-nums transition-colors duration-150 hover:bg-[var(--chat-surface-muted)] active:opacity-70 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[var(--chat-focus)] sm:min-h-7 sm:text-[11px]"
        style={{ borderColor: open ? SOFT_ACCENT_BORDER : "var(--chat-border)", color: "var(--chat-text-secondary)" }}
      >
        {/* 접근성 이름은 aria-label 이 맡는다(화면 폭과 무관한 전체 글). 안의 글은 눈으로 보는 요약이다. */}
        <span className="flex min-w-0 items-center gap-2 overflow-hidden sm:gap-3">
          {headline.text && <strong className="shrink-0 whitespace-nowrap text-xs font-semibold sm:text-[13px]" style={{ color: "var(--chat-text)" }}>{headline.text}</strong>}
          {gauges.map((entry) => <LimitGauge key={entry.target} entry={entry} compact={entry === tightest} yields={!!headline.text} />)}
          {cost.targets.filter((entry) => entry.tight === undefined).map((entry) => <CostChip key={entry.target} entry={entry} />)}
        </span>
      </button>
      {open && (
        <div
          role="dialog"
          aria-label={t("cost.title")}
          className="absolute right-3 top-full z-40 mt-1 flex max-h-[min(70vh,28rem)] w-[min(22rem,calc(100%-1.5rem))] flex-col gap-3 overflow-y-auto rounded-lg border p-3 shadow-[var(--chat-shadow)] sm:right-4"
          style={{ borderColor: "var(--chat-border)", background: "var(--chat-surface)", color: "var(--chat-text)" }}
        >
          {/* 맨 위: 도구마다 한 줄 — 남은 한도 · 이 회의에서 줄어든 양 · 이 속도로 몇 번 더. */}
          <ul className="flex min-w-0 flex-col gap-1 border-b pb-3" style={{ borderColor: "var(--chat-border)" }} aria-label={t("limit.leftList")}>
            {cost.targets.map((entry) => (
              <li
                key={entry.target}
                className="break-words text-[11px] leading-4 tabular-nums [overflow-wrap:anywhere]"
                style={{ color: entry.tight && entry.tight.remainingPct <= LOW_REMAINING_PCT ? WARN_COLOR : entry.tight ? "var(--chat-text-secondary)" : "var(--chat-text-muted)" }}
              >
                <strong className="font-semibold" style={{ color: "var(--chat-text)" }}>{naming.label(entry.target)}</strong>
                {" · "}
                {limitSentence(entry.tight, scope)}
              </li>
            ))}
          </ul>
          <ul className="flex min-w-0 flex-col gap-3">
            {cost.targets.map((entry) => (
              <li key={entry.target} className="flex min-w-0 flex-col gap-1">
                <div className="flex min-w-0 items-center gap-1 text-[11px] leading-4">
                  <TargetLogo target={entry.target} size={14} />
                  <strong className="min-w-0 truncate font-semibold">{naming.label(entry.target)}</strong>
                  {entry.plan && <span className="min-w-0 truncate text-[10px]" style={{ color: "var(--chat-text-muted)" }}>{entry.plan}</span>}
                  <span className="ml-auto shrink-0 whitespace-nowrap pl-1 text-[10px] tabular-nums" style={{ color: "var(--chat-text-secondary)" }}>{countLabel} {entry.runs}</span>
                </div>
                <CostFigures
                  inputTokens={entry.inputTokens}
                  outputTokens={entry.outputTokens}
                  thinkingTokens={entry.thinkingTokens}
                  usd={formatUsd(entry.costUsd)}
                  usdLabel={costLabelTextOr(entry.costLabel, entry.target)}
                />
                <div className="flex min-w-0 gap-2 text-[10px] leading-4">
                  <span className="shrink-0" style={{ color: "var(--chat-text-muted)" }}>{t("limit.label")}</span>
                  {entry.limits.length > 0 ? (
                    <ul className="flex min-w-0 flex-col tabular-nums" style={{ color: "var(--chat-text-secondary)" }}>
                      {entry.limits.map((limit) => (
                        <li key={`${limit.group ?? ""}:${limit.window}`} className="break-words [overflow-wrap:anywhere]">{[formatLimit(limit), limit.expired ? null : (now !== undefined ? resetInText(limit.resetsAt, now) : null) ?? formatReset(limit.resetsAt)].filter(Boolean).join(" · ")}</li>
                      ))}
                    </ul>
                  ) : (
                    <span style={{ color: "var(--chat-text-muted)" }}>{COST_DASH}</span>
                  )}
                </div>
              </li>
            ))}
          </ul>
          <div className="flex min-w-0 flex-col gap-1 border-t pt-2" style={{ borderColor: "var(--chat-border)" }}>
            <div className="flex min-w-0 items-center gap-1 text-[11px] leading-4">
              <strong className="font-semibold">{t("cost.total")}</strong>
              <span className="ml-auto shrink-0 whitespace-nowrap text-[10px] tabular-nums" style={{ color: "var(--chat-text-secondary)" }}>{countLabel} {totalRuns}</span>
            </div>
            <CostFigures inputTokens={cost.inputTokens} outputTokens={cost.outputTokens} thinkingTokens={cost.thinkingTokens} usd={headline.usd} usdLabel={costLabelTextOr(cost.costLabel)} />
          </div>
        </div>
      )}
    </div>
  );
}

/** 단계 진행의 작업 폴더. 끝 두 토막만 보이고, 누르면 전체 경로를 복사한다. */
function WorkDirButton({ dir }: { dir: string }) {
  const [result, setResult] = useState<"copied" | "failed" | null>(null);
  useEffect(() => {
    if (!result) return;
    const timer = setTimeout(() => setResult(null), 1500);
    return () => clearTimeout(timer);
  }, [result]);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(dir);
      setResult("copied");
    } catch {
      setResult("failed");
    }
  };
  return (
    <button
      type="button"
      onClick={() => void copy()}
      title={dir}
      aria-label={result === "copied" ? t("workdir.copied") : t("workdir.copy")}
      className="ml-auto inline-flex min-h-11 min-w-0 max-w-full items-center gap-1 rounded-md px-1 text-[10px] leading-4 transition-colors duration-150 hover:bg-[var(--chat-surface-muted)] active:opacity-70 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[var(--chat-focus)] sm:min-h-6"
      style={{ color: "var(--chat-text-muted)" }}
    >
      {result === "copied" ? <Check size={10} aria-hidden="true" className="shrink-0" /> : <Folder size={10} aria-hidden="true" className="shrink-0" />}
      <span className="shrink-0 whitespace-nowrap">{t("workdir.label")}</span>
      <span className="min-w-0 truncate" style={{ color: "var(--chat-text-secondary)" }}>
        {result === "copied" ? t("common.copied") : result === "failed" ? t("common.copyFailed") : shortWorkDir(dir)}
      </span>
    </button>
  );
}

/**
 * 회의실 머리 아래의 자리 줄. 대상이 아니라 자리마다 하나씩 그린다 — 같은 대상이 두 자리에 앉아도 이름·상태·토큰이 각각 보인다.
 * 자리마다 위에서부터 누적 출력 토큰(있으면 생각 토큰) · 로고(상태) · 이름. 아래를 맞춰 놓아 숫자가 없는 자리도 로고 줄이 나란하다.
 * 자리 폭은 줄을 나눠 갖는다(최소 3rem) — 375px 에서 참석자 6 + 간사가 한 줄에 들어가고, 더 좁으면 줄을 바꾼다(가로로 넘치지 않는다).
 * 이름은 두 줄까지 보인다: 한 줄로 자르면 "Codex"와 "Codex 2"가 같은 글자로 보인다(2026-12-09 375px 확인).
 * 단계 진행: 자리가 단계 순서이고 자리 사이에 작은 화살표(장식)를 둔다. 간사는 없다. 작업 폴더가 있으면 같은 줄 오른쪽(자리가 없으면 아래 줄)에 둔다.
 * 참석자 자리는 켜고 끄는 버튼이다(onToggleSeat 를 주면): 꺼진 자리(seat.off)는 흐리게 그리고 토큰 자리에 t("seat.off")을 적는다 — 줄 높이는 그대로다.
 * 간사 자리("f")와 사용자 간사는 버튼이 아니다. 마지막 켜진 자리를 끄면 서버가 거절하고(400), 그 글은 아래 줄의 알림에 나온다.
 * 줄 끝의 작은 단추(seatEdit 를 주면)는 참석자 순서와 자리의 모델을 바꾸는 패널을 연다 — 줄을 새로 만들지 않는다.
 * 그 앞의 단추(onSpeak 를 주면)는 발언 방식(차례로 ↔ 동시에)을 바꾼다. 좁은 화면에서 자리가 5개 이상이면 이 단추는 패널 맨 위 줄로 옮긴다(자리 줄이 넓어지지 않게).
 * 동시 차례에는 답하는 자리 여럿이 함께 강조된다.
 */
export function MeetingSeatStrip({
  meeting,
  latestBySeat,
  usageBySeat,
  onToggleSeat,
  pendingSeats,
  seatEdit,
  onSpeak,
}: {
  meeting: ChatMeeting;
  latestBySeat: Record<string, ChatRun>;
  usageBySeat: Record<string, SeatUsage>;
  /** 자리를 켜고 끈다(active: 켤지). 없으면 자리는 버튼이 아니다. */
  onToggleSeat?: (seatId: string, active: boolean) => void;
  /** 켜고 끄는 요청이 가는 중인 자리. 응답이 올 때까지 그 버튼만 잠근다. */
  pendingSeats?: ReadonlySet<string>;
  /** 주면 줄 끝에 순서·모델을 바꾸는 단추가 생긴다(MeetingSeatsButton). */
  seatEdit?: {
    targets: ChatTargetInfo[];
    prefs: Partial<Record<ChatTargetId, TargetPreference>>;
    onOpenModels?: (id: ChatTargetId) => void;
    onReorder: (seatIds: string[]) => void;
    onSeatModel: (seatId: string, choice: SeatModelChoice) => void;
    /** 회의 중에 참석자를 더한다(단계 진행에는 없다). */
    onAddSeat?: (choice: SeatModelChoice) => void;
    onRemoveSeat?: (seatId: string) => void;
    onAddStep?: (choice: SeatModelChoice & { role: string; index: number }) => void;
  };
  /** 발언 방식을 바꾼다(다음에 시작하는 차례부터). 없으면 단추를 그리지 않는다. 단계 진행에는 없다. */
  onSpeak?: (mode: MeetingSpeak) => void;
}) {
  const naming = useTargetNames();
  const facilitatorSeat = meeting.facilitator.type === "seat" ? meeting.facilitator.seat : null;
  // 회의에 없는 모델을 작성자로 골랐으면 간사처럼 줄 끝에 함께 보인다(켜고 끄는 자리가 아니다).
  const writerSeat = outsideWriterSeat(meeting, latestBySeat);
  const entries = [...meeting.seats.map((seat) => ({ seat, facilitator: false })), ...(facilitatorSeat ? [{ seat: facilitatorSeat, facilitator: true }] : []), ...(writerSeat ? [{ seat: writerSeat, facilitator: true }] : [])];
  // 동시 차례에는 답하는 자리가 여럿이다(meeting.speaking). 차례로 돌 때는 다음 발언 자리 하나.
  const speakingIds = meeting.state !== "running" ? [] : meeting.speaking?.length ? meeting.speaking : meeting.next ? [meeting.next.seatId] : [];
  // 좁은 화면에서 자리가 많으면 발언 방식 토글을 패널 안에 둔다(패널 단추가 있을 때만).
  const speakInPanel = !!onSpeak && !!seatEdit && meetingStripSeatCount(meeting) >= SPEAK_TOGGLE_IN_PANEL_SEATS;
  const pipeline = isPipelineMeeting(meeting);
  const frameStyle = { borderColor: "var(--chat-border)", background: "var(--chat-surface)" };
  // 단계 줄이 한 줄에 서는 데 필요한 폭(자리 4rem + 화살표 1.25rem). 작업 폴더까지 들어갈 자리가 없으면 폴더가 아래 줄로 내려간다 —
  // 폴더 때문에 단계 줄이 좁아져 두 줄로 꺾이지 않게 한다(2026-12-09 375px, 4단계에서 확인).
  // 이름을 한 줄로 둘 수 있는지: 자리가 5개 이하면 375px 에서도 "Claude Code"가 한 줄에 들어간다. 더 많으면 좁은 화면에서만 두 줄.
  const seatCount = entries.length + (meeting.facilitator.type === "user" ? 1 : 0);
  const nameLines = seatCount > 5 ? "line-clamp-2 h-6 sm:line-clamp-1 sm:h-3" : "line-clamp-1 h-3";
  const stripBasis = `calc(${entries.length} * 4rem + ${Math.max(0, entries.length - 1)} * 1.25rem)`;
  const list = (
    <ul
      className={pipeline ? "flex min-w-0 shrink grow flex-wrap items-end gap-y-1 sm:gap-x-1" : "flex min-w-0 flex-1 flex-wrap items-end gap-y-1 sm:gap-x-1"}
      style={pipeline ? { flexBasis: stripBasis } : undefined}
      aria-label={pipeline ? t("seats.usage.pipeline") : t("seats.usage.meeting")}
    >
      {entries.map(({ seat, facilitator }, index) => {
        const run = latestBySeat[seat.id];
        const state = runAgentState(run);
        const active = run?.status === "running" || speakingIds.includes(seat.id);
        const usage = usageBySeat[seat.id];
        const breakdown = usageBreakdown(usage);
        // 그 자리가 보낼 모델 · 생각 수준 · context length. 640px 이상에서만 이름 아래 한 줄로 보이고, 좁은 화면에서는 풀이 글(title·읽어 주는 글)에만 있다 — 자리 줄이 높아지지 않게.
        const model = pickDetail(seatEdit?.targets.find((target) => target.id === seat.target), { model: seat.model, effort: seat.effort });
        const detail = [pipeline ? t("run.step", { step: index + 1 }) : null, seat.name, facilitator ? (seat === writerSeat ? t("writer.who") : t("meeting.facilitator")) : null, seat.targetLabel ?? naming.label(seat.target), model.text, seat.role, seat.off ? t("seat.off") : null, AGENT_STATE_LABEL[state], breakdown].filter(Boolean).join(" · ");
        const toggle = !facilitator || (meeting.auto && seat === facilitatorSeat) ? onToggleSeat : undefined;
        const off = seat.off === true;
        const pending = pendingSeats?.has(seat.id) ?? false;
        const dim = off ? "opacity-40" : "";
        // t("seat.off")은 토큰 숫자 한 줄보다 높지 않게 둔다(leading-none) — 자리를 꺼도 토큰이 보이는 자리 줄이 높아지지 않는다.
        const body = (
          <>
            {off
              ? <span className="text-[10px] font-semibold leading-none" style={{ color: "var(--chat-text-secondary)" }} aria-hidden="true">{t("seat.off")}</span>
              : <SeatTokens usage={usage} />}
            <AgentAvatar target={seat.target} name={seat.targetLabel} state={state} size={24} className={`transition-opacity duration-150 ${dim}`} />
            <span
              className={`${nameLines} w-full min-w-0 break-words text-center text-[10px] leading-3 transition-opacity duration-150 [overflow-wrap:anywhere] ${dim} ${active ? "font-semibold" : "font-medium"}`}
              style={{ color: active ? "var(--chat-accent)" : "var(--chat-text-secondary)" }}
              aria-hidden="true"
            >
              {facilitator ? t(seat === writerSeat ? "writer.seat" : "meeting.facilitator.seat", { name: seat.name }) : seat.name}
            </span>
            <span className={`hidden h-3 w-full min-w-0 items-center justify-center gap-1 text-[10px] leading-3 transition-opacity duration-150 sm:flex ${dim}`} style={{ color: "var(--chat-text-muted)" }} aria-hidden="true" data-role="seat-model">
              <span className="min-w-0 truncate">{model.main}</span>
              {model.context && <span className="shrink-0 tabular-nums">{model.context}</span>}
            </span>
          </>
        );
        return (
          <Fragment key={seat.id}>
          {pipeline && index > 0 && (
            // 앞 단계의 결과가 다음 단계로 넘어간다는 표시(장식). 아래 여백으로 로고 높이에 맞춘다.
            <li aria-hidden="true" role="presentation" className={`flex w-2 shrink-0 justify-center sm:w-3 sm:pb-7 ${seatCount > 5 ? "pb-10" : "pb-7"}`} style={{ color: "var(--chat-text-muted)" }}>
              <ChevronRight size={10} className="shrink-0" />
            </li>
          )}
          <li
            className="relative flex min-w-0 max-w-20 flex-[1_1_3rem] rounded-md transition-colors duration-150 sm:max-w-32"
            style={{ background: active ? "var(--chat-accent-soft)" : "transparent" }}
            title={detail}
            aria-current={active ? "true" : undefined}
          >
            {toggle ? (
              <button
                type="button"
                aria-pressed={!off}
                aria-label={t(off ? "seat.offOf" : "seat.onOf", { name: facilitator ? t("meeting.facilitator.seat", { name: seat.name }) : seat.name })}
                aria-busy={pending || undefined}
                disabled={pending}
                onClick={() => toggle(seat.id, off)}
                className={`${SEAT_CELL} min-h-11 cursor-pointer transition-[background-color,opacity] duration-150 hover:bg-[var(--chat-surface-muted)] active:opacity-70 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[var(--chat-focus)] disabled:cursor-progress sm:min-h-0`}
              >
                {body}
              </button>
            ) : (
              <div className={SEAT_CELL}>{body}</div>
            )}
            <span className="sr-only">{detail}</span>
          </li>
          </Fragment>
        );
      })}
      {meeting.facilitator.type === "user" && (
        <li className="flex min-w-0 max-w-20 flex-[1_1_3rem] flex-col items-center gap-1 py-1 text-center text-[10px] leading-3" style={{ color: "var(--chat-text-muted)" }}>
          <User size={20} aria-hidden="true" />
          <span className={`${nameLines} whitespace-nowrap`}>
            {t("meeting.facilitator")} <span className="font-medium" style={{ color: "var(--chat-text-secondary)" }}>{t("meeting.me")}</span>
          </span>
        </li>
      )}
    </ul>
  );
  const edit = seatEdit && <MeetingSeatsButton meeting={meeting} {...seatEdit} onToggleSeat={onToggleSeat} pendingSeats={pendingSeats} onSpeak={speakInPanel ? onSpeak : undefined} />;
  // relative: 순서·모델 패널이 이 줄 아래, 이 줄 폭 안에 놓인다.
  if (!pipeline) {
    return (
      <div className="relative flex min-w-0 items-center border-b px-3 md:px-5" style={frameStyle}>
        {list}
        {onSpeak && <SpeakToggle meeting={meeting} onChange={onSpeak} className={speakInPanel ? "max-sm:hidden" : ""} />}
        {edit}
      </div>
    );
  }
  return (
    <div className="relative flex min-w-0 flex-wrap items-center gap-x-2 border-b px-3 md:px-5" style={frameStyle}>
      {list}
      {meeting.workDir && <WorkDirButton dir={meeting.workDir} />}
      {edit && <span className="ml-auto flex shrink-0">{edit}</span>}
    </div>
  );
}

function Discussion({
  group, finished, children,
}: {
  group: MeetingDiscussion;
  finished: boolean;
  children: ReactNode;
}) {
  const id = useId();
  const [open, setOpen] = useState(!finished);
  const round = group.runs[0].meta!.round;
  const incomplete = group.runs.filter((run) => run.status !== "done").length;
  const count = group.runs.length - incomplete;
  const speeches = finished && open ? group.runs.filter((run) => run.status === "done" && run.meta?.part === "speak" && run.text.trim()) : [];
  return (
    <section className="min-w-0" data-discussion>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen((current) => !current)}
        className="flex min-h-12 w-full min-w-0 items-center gap-2 rounded-lg border bg-[var(--chat-accent-soft)] px-3 py-2 text-left text-sm font-semibold transition-colors duration-150 hover:bg-[var(--chat-surface-muted)] active:opacity-75 focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--chat-focus)]"
        style={{ borderColor: SOFT_ACCENT_BORDER, color: "var(--chat-text)" }}
      >
        <span className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2">
          <span>{t("transcript.round", { n: round })}</span>
          <span className="text-xs font-medium tabular-nums" style={{ color: "var(--chat-text-secondary)" }}>{t(count === 1 ? "transcript.one" : "transcript.many", { n: count })}</span>
          {incomplete > 0 && <span className="text-xs font-semibold">{t("transcript.incomplete", { n: incomplete })}</span>}
        </span>
        <span className="inline-flex shrink-0 items-center gap-1 font-bold" style={{ color: "var(--chat-accent)" }}>
          {open ? t("common.collapse") : t("common.expand")}
          <ChevronDown size={20} aria-hidden="true" className={`transition-transform duration-150 ${open ? "rotate-180" : ""}`} />
        </span>
      </button>
      <div id={id} hidden={!open}>
        {open && <div className="flex min-w-0 flex-col gap-4 pt-3">
          {speeches.length > 0 && (
            <section aria-label={t("transcript.progress")} className="flex min-w-0 flex-col gap-1">
              <h3 className="text-xs font-semibold">{t("transcript.progress")}</h3>
              {speeches.map((run) => {
                const excerpt = run.text.trim().split(/\n\s*\n/)[0].replace(/\s+/g, " ");
                return (
                  <button key={run.id} type="button"
                    className="min-w-0 rounded-md p-1 text-left text-xs leading-5 transition-colors duration-150 [overflow-wrap:anywhere] hover:bg-[var(--chat-surface-muted)] active:opacity-70 focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--chat-focus)]"
                    onClick={() => {
                      const target = document.getElementById(`meeting-run-${run.id}`);
                      target?.focus({ preventScroll: true });
                      target?.scrollIntoView({ block: "center" });
                    }}>
                    <strong>{run.meta?.seatName || run.target}</strong> · {excerpt.slice(0, 200)}{excerpt.length > 200 ? "…" : ""}
                  </button>
                );
              })}
            </section>
          )}
          {children}
        </div>}
      </div>
    </section>
  );
}

/**
 * 회의 발언록. 질문(주제·내 글) 뒤에 그 질문에 붙은 발언을 시작한 순서대로 세로로 놓는다 —
 * 보통 대화의 나란한 칸은 "같은 질문에 대한 여러 답"이라 순서가 없지만, 회의는 앞 발언을 읽고 말하므로 순서가 내용이다.
 * 동시 차례의 발언(서로의 답을 보지 않고 함께 쓴 것)만 보통 대화와 같은 나란한 칸으로 놓는다 — 자리 순서로.
 */
export function MeetingTranscript({
  items,
  targetInfo,
  now,
  pipeline = false,
  finished = false,
}: {
  items: MeetingTranscriptItem[];
  targetInfo: Partial<Record<ChatTargetId, ChatTargetInfo>>;
  now: number;
  /** 단계 진행이면 첫 질문은 "과제", 그 뒤 질문은 "내 지시"다. */
  pipeline?: boolean;
  finished?: boolean;
}) {
  const captions = pipeline ? { first: t("remark.noun.task"), later: t("remark.my.instruction") } : { first: t("remark.noun.topic"), later: t("remark.my.message") };
  const renderItem = (item: MeetingTranscriptItem) => {
    if (item.type === "turn") {
      return <UserBubble key={item.key} turn={item.turn} caption={item.revised ? t("send.corrected") : item.waiting ? t("send.waiting") : item.first ? captions.first : captions.later} showTargets={false} />;
    }
    if (item.type === "round") {
      return (
        <div key={item.key} role="separator" aria-label={item.label} className="flex min-w-0 items-center gap-2 text-[10px] font-semibold tabular-nums" style={{ color: "var(--chat-text-muted)" }}>
          <span className="h-px min-w-0 flex-1" style={{ background: "var(--chat-border)" }} aria-hidden="true" />
          {item.label}
          <span className="h-px min-w-0 flex-1" style={{ background: "var(--chat-border)" }} aria-hidden="true" />
        </div>
      );
    }
    if (item.type === "parallel") {
      return (
        <div key={item.key} role="group" aria-label={t("meeting.parallelGroup")} data-parallel-turn className="chat-answer-grid grid min-w-0" style={answerGridStyle(item.runs.length)}>
          {item.runs.map((run) => (
            <div key={run.id} id={`meeting-run-${run.id}`} tabIndex={-1} className="chat-answer-cell min-w-0">
              <RunPanel run={run} target={targetInfo[run.target]} now={now} />
            </div>
          ))}
        </div>
      );
    }
    return <div key={item.key} id={`meeting-run-${item.run.id}`} tabIndex={-1}><RunPanel run={item.run} target={targetInfo[item.run.target]} now={now} step={item.step} /></div>;
  };
  if (pipeline) return <>{items.map(renderItem)}</>;
  return (
    <>
      {groupMeetingDiscussions(items, finished).map((item) => item.type === "discussion" ? (
        <Discussion key={`${finished}:${item.key}`} group={item} finished={finished}>
          {item.items.map(renderItem)}
        </Discussion>
      ) : renderItem(item))}
    </>
  );
}

/** 자동 회의가 끝나면 차례별 논의를 접고 마지막 결론은 아래에 한 번만 표시한다. */
export function MeetingBody({
  items,
  result,
  cost,
  targetInfo,
  now,
  pipeline = false,
}: {
  items: MeetingTranscriptItem[];
  /** 끝난 자동 회의의 결과(autoMeetingResult). 없으면 발언록만 그린다. */
  result: AutoMeetingResult | null;
  cost: MeetingCost | null;
  targetInfo: Partial<Record<ChatTargetId, ChatTargetInfo>>;
  now: number;
  pipeline?: boolean;
}) {
  const openPreview = useFilePreview();
  if (!result) return <MeetingTranscript items={items} targetInfo={targetInfo} now={now} pipeline={pipeline} />;
  const headline = cost ? meetingCostHeadline(cost) : null;
  const tokens = cost ? formatTokens(sumKnown(cost.inputTokens, cost.outputTokens)) : null;
  const figures = [t(result.rounds === 1 ? "round.count.one" : "round.count.many", { n: result.rounds }), headline?.usd ?? null, tokens ? `${tokens} tok` : null].filter(Boolean).join(" · ");
  const exportTranscript = (event: React.MouseEvent<HTMLButtonElement>) => {
    const lines = items.flatMap((item) => {
      if (item.type === "round") return [`## ${item.label}`];
      if (item.type === "turn") return [`## ${t("meeting.me")}\n\n${item.turn.text}`];
      const runs = item.type === "run" ? [item.run] : item.runs;
      return runs.map((run) => `## ${run.meta?.seatName || run.target}\n\n${run.text}`);
    });
    const file = new File([lines.join("\n\n") + "\n"], "meeting-transcript.md", { type: "text/markdown" });
    if (isAppleStandalone()) {
      openPreview({ conversationId: result.run.conversationId, file, url: null, trigger: event.currentTarget });
      return;
    }
    const url = URL.createObjectURL(file);
    const link = document.createElement("a");
    link.href = url;
    link.download = file.name;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  return (
    <>
      <section aria-label={t("meeting.result")} data-meeting-result className="flex min-w-0 flex-col gap-3">
        <p className="min-w-0 text-xs leading-5 [overflow-wrap:anywhere]" style={{ color: "var(--chat-text-secondary)" }}>
          <span className="font-semibold" style={{ color: "var(--chat-text)" }}>{t("meeting.goal")}</span> {result.goal}
          <span className="tabular-nums" style={{ color: "var(--chat-text-muted)" }}> · {figures}</span>
        </p>
        <MeetingTranscript
          items={items.filter((item) => !(item.type === "run" && item.run.id === result.run.id))}
          targetInfo={targetInfo} now={now} finished
        />
        <RunPanel run={result.run} target={targetInfo[result.run.target]} now={now} />
        <div className="flex flex-wrap">
          <button type="button" onClick={exportTranscript} className="inline-flex min-h-11 items-center gap-2 rounded-md px-2 text-xs font-semibold transition-colors duration-150 active:opacity-70 hover:bg-[var(--chat-surface-muted)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--chat-focus)]" style={{ color: "var(--chat-text-secondary)" }}><Download size={16} />{t("transcript.download")}</button>
        </div>
      </section>
    </>
  );
}

/** 자리 한 칸의 안쪽 묶음(버튼이든 아니든 같은 모양): 토큰(또는 t("seat.off")) · 로고 · 이름을 아래로 맞춰 쌓는다. */
const SEAT_CELL = "flex w-full min-w-0 flex-col items-center justify-end gap-1 rounded-md py-1 sm:px-1";

/**
 * 회의 조작 가운데 아래 줄의 버튼으로 보내는 것(발언은 입력칸으로, 자리 켜고 끄기는 자리 줄에서 따로 보낸다).
 * 열린 회의의 t("action.onceMore")는 rounds 없이 { action: "more" } 만 보낸다.
 */
export type MeetingControlRequest =
  | Exclude<MeetingActionRequest, { action: "remark" } | { action: "more" } | { action: "seat" } | { action: "reorder" } | { action: "seatModel" }>
  | { action: "more"; rounds?: number };

/**
 * 회의실의 아래 줄. 보통 대화의 입력칸 자리에 놓인다. 조작 버튼 줄을 따로 두지 않고 입력 줄 하나에 모두 둔다:
 * 왼쪽 자료 붙이기(+), 가운데 내 글, 오른쪽에 상태에 맞는 아이콘 버튼과 보내기. 아이콘 버튼의 이름은 aria-label·title 로 준다.
 * 모델 칩은 없다 — 누가 말할지는 회의를 만들 때 정했다.
 * 주제를 받기 전(ready): 조작 버튼 없이 입력창과 "시작"만 둔다. 보낸 첫 글이 주제(단계 진행은 과제)가 되어 시작한다.
 * 진행 중: "멈춤". 멈춤·오류: "이어서". 단계 진행이 끝남: t("action.onceMore")(전 단계를 한 번 더). 결론 정리·다음 바퀴는 단계 진행에 없다(서버가 받지 않는다).
 * 열린 회의(meeting.open)의 내 차례: t("action.onceMore")(글 없이 참석자끼리 한 번 더) · "작성 맡기기"(누가 · 무엇을 · 추가 지시 — WriterPanel.tsx, 입력 상자 위로 열린다).
 *   작성 맡기기는 진행 중이 아닐 때 늘 있다(끝남·내 차례·멈춤·오류). 자동 회의가 도는 중이거나 시작하기 전에는 같은 단추가 결론을 쓸 작성자만 정한다.
 *   바퀴 수 조절은 없고, 글을 보낼 때도 rounds 를 싣지 않는다.
 * 좁은 화면(640px 미만)에서는 글을 적는 동안 t("action.onceMore")·"작성 맡기기"를 감춰 입력칸을 넓힌다. "멈춤"·"이어서"는 늘 보인다.
 */
export function MeetingBar({
  conversationId,
  meeting,
  text,
  onTextChange,
  onRemark,
  facilitatorOnly,
  onFacilitatorOnly,
  changingSeats,
  sending,
  retrying,
  busy,
  onAction,
  errorText,
  onDismissError,
  attachments,
  onAddFiles,
  onRemoveAttachment,
  textareaRef,
  writerPicker,
  onRelay,
  relayBusy = false,
}: {
  conversationId: string;
  meeting: ChatMeeting;
  /** Hand a meeting or agent meeting off to a relay (drafts the steps, then opens the relay setup). Not given in a relay. */
  onRelay?: () => void;
  /** The relay draft is being made. */
  relayBusy?: boolean;
  /** 작성 맡기기에서 회의에 없는 모델을 고를 때 쓰는 목록(참석자 패널과 같은 것). */
  writerPicker: WriterPicker;
  text: string;
  onTextChange: (value: string) => void;
  /** 내 글 보내기. rounds 는 바퀴를 정해 둔 옛 회의가 끝났을 때 이어 돌릴 바퀴 수(열린 회의는 싣지 않는다). */
  onRemark: (rounds?: number, interrupt?: boolean) => void;
  facilitatorOnly: boolean;
  onFacilitatorOnly: (checked: boolean) => void;
  changingSeats: boolean;
  sending: boolean;
  /** 네트워크 실패 뒤 같은 발언을 다시 보내는 상태. */
  retrying: boolean;
  /** 지금 처리 중인 조작. 있으면 버튼을 잠근다. */
  busy: MeetingActionRequest["action"] | null;
  onAction: (request: MeetingControlRequest) => void;
  errorText: string | null;
  onDismissError: () => void;
  /** 이 방의 입력칸에 붙인 자료. 보낸 글과 함께 그 차례의 자리 모두에게 간다. */
  attachments: ComposerAttachment[];
  onAddFiles: (files: File[]) => void;
  onRemoveAttachment: (localId: string) => void;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
}) {
  const [extra, setExtra] = useState(1);

  useEffect(() => {
    const area = textareaRef.current;
    if (!area) return;
    area.style.height = "auto";
    area.style.height = `${Math.min(area.scrollHeight, LINE_PX * MAX_LINES + 16)}px`;
  }, [text, textareaRef]);

  // 방금 연 방(주제를 기다리는 중)에 들어오면 바로 적을 수 있게 입력창을 잡는다. 터치 기기는 화면 키보드가 올라와 방을 가리므로 두지 않는다.
  const ready = isMeetingReady(meeting);
  useEffect(() => {
    if (!ready || !window.matchMedia("(pointer: fine)").matches) return;
    const area = textareaRef.current;
    if (!area) return;
    area.focus();
    // 채워 둔 초안이 있으면 그 끝에서 이어 적는다.
    area.setSelectionRange(area.value.length, area.value.length);
  }, [ready, textareaRef]);

  const state = meeting.state;
  const pipeline = isPipelineMeeting(meeting);
  const open = isOpenMeeting(meeting);
  // 자동 회의는 바퀴를 간사가 정한다 — 더 돌릴 바퀴 수를 고르지 않고 열린 회의와 같은 버튼을 쓴다.
  const auto = isAutoMeeting(meeting);
  const locked = busy !== null || sending || changingSeats;
  const chair = auto && meeting.facilitator.type === "seat" ? meeting.facilitator.seat : null;
  const members = meeting.seats.filter((seat) => !seat.off);
  const none = !!chair?.off && !members.length;
  const directBusy = state === "running" && !!meeting.auto?.direct;
  const directSeat = chair && !chair.off && (facilitatorOnly || !members.length) ? chair : chair?.off && members.length === 1 ? members[0] : null;
  const hasText = text.trim().length > 0;
  const uploading = attachments.some((item) => item.status === "uploading");
  const hasFiles = attachments.some((item) => item.status === "ready" && item.attachment);
  // 주제(과제)는 글이 있어야 한다. 그 뒤에는 자료만 보내도 된다.
  const canRemark = (hasText || (hasFiles && !ready)) && !locked && !uploading && !none && !meeting.replacing && !(facilitatorOnly && chair?.off);
  const continuingTeam = meeting.team && meeting.team.phase !== "done";
  const intervene = state === "running";
  const remark = () => { if (canRemark) onRemark(open ? undefined : state === "done" ? (pipeline || auto ? 1 : extra) : undefined, intervene); };
  // 작성은 진행 중이 아닐 때 맡긴다(오류로 멈춘 뒤에도 — 작성자가 실패했으면 다른 작성자에게 다시 맡긴다). 단계 진행에는 없다(마지막 단계의 결과가 결론이다).
  // 자동 회의가 도는 중이거나 시작하기 전에는 결론을 쓸 작성자만 정해 둔다.
  const remember = isAutoRunning(meeting) && (ready || state === "running");
  const canWrite = !continuingTeam && !meeting.auto?.execute && !pipeline && !none && !(remember && (directSeat || chair?.off || directBusy)) && (remember || (!ready && state !== "running"));
  // 입력칸에 적는 것: 주제를 받기 전에는 주제(과제), 그 뒤에는 내 발언(지시). 열린 회의는 채팅처럼 "글".
  const kind = ready ? (pipeline ? "task" : "topic") : pipeline || continuingTeam ? "instruction" : open ? "message" : "remark";
  const noun = t(`remark.noun.${kind}`);
  const sendLabel = sending ? t("send.sending") : retrying ? t("send.retry") : ready ? t("send.start") : intervene ? t("send.correct") : open ? t("send.send") : noun;
  const sendTitle = retrying ? t(`remark.retry.${kind}`) : ready ? t(`remark.start.${kind}`) : intervene ? t("send.correct") : open ? t("send.send") : t(`remark.send.${kind}`);
  // 글을 적는 동안 좁은 화면에서 감추는 버튼(글 없이 돌리기·결론 맡기기). 멈춤·이어서에는 붙이지 않는다.
  const tuck = hasText ? "max-sm:hidden" : "";
  const moreLabel = extra === 1 ? t("meeting.more.one") : t("meeting.more.many", { n: extra });
  const writerButton = (
    <WriterButton
      key={remember ? "remember" : "write"}
      meeting={meeting}
      picker={writerPicker}
      remember={remember}
      disabled={locked}
      className={ready ? "" : tuck}
      onStart={(request) => onAction({ action: "conclude", ...request })}
      onRemember={(request) => onAction({ action: "writer", ...request })}
    />
  );

  return (
    <div className="border-t px-3 pt-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] md:px-5" style={{ borderColor: "var(--chat-border)", background: "var(--chat-surface)" }}>
      <div className="mx-auto flex w-full min-w-0 max-w-[880px] flex-col gap-2">
        {errorText && (
          <div role="alert" className="flex min-w-0 items-start gap-1 text-xs leading-5" style={{ color: "var(--chat-text)" }}>
            <p className="min-w-0 flex-1 break-words [overflow-wrap:anywhere]">{errorText}</p>
            <button type="button" onClick={onDismissError} className={ICON_BUTTON} style={{ color: "var(--chat-text-muted)" }} aria-label={t("common.dismiss")}>
              <X size={12} aria-hidden="true" />
            </button>
          </div>
        )}
        {chair && !continuingTeam && state !== "running" && (
          <div className="flex min-w-0 flex-wrap items-center gap-x-3 text-xs" style={{ color: "var(--chat-text-secondary)" }}>
            {(facilitatorOnly || (!chair.off && members.length > 0)) && (
              <label className="inline-flex min-h-9 cursor-pointer items-center gap-2">
                <input type="checkbox" className="size-4 cursor-pointer transition-opacity duration-150 hover:opacity-80 active:opacity-70 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--chat-focus)]" checked={facilitatorOnly} disabled={locked || retrying}
                  onChange={(event) => onFacilitatorOnly(event.target.checked)} style={{ accentColor: "var(--chat-accent)" }} />
                {t("meeting.onlyChair")}
              </label>
            )}
            <span role="status">{none ? t("error.noAgent") : facilitatorOnly && chair.off ? t("error.chairAsleep")
              : directSeat ? t("meeting.directTo", { name: directSeat === chair ? t("meeting.facilitator.seat", { name: directSeat.name }) : directSeat.name })
              : chair.off ? t("meeting.membersOnly") : null}</span>
          </div>
        )}
        {!!meeting.auto?.changes?.length && (
          <details className="max-h-[16dvh] overflow-auto text-xs leading-5 [overflow-wrap:anywhere]" style={{ color: "var(--chat-text-secondary)" }}>
            <summary className="cursor-pointer py-1 font-medium">{t("team.changes")} · {meeting.auto.changes.length}</summary>
            {meeting.auto.changes.map((change, i) => <div key={i}>{change}</div>)}
          </details>
        )}
        {meeting.team && (
          <details className="max-h-[22dvh] overflow-y-auto rounded-lg px-2 text-xs leading-5 [overflow-wrap:anywhere]" style={{ background: "var(--chat-surface-muted)" }}>
            <summary className="cursor-pointer py-2 font-medium transition-opacity hover:opacity-80 active:opacity-70 focus-visible:outline-2">
              {meeting.team.phase === "reassign" ? t("team.reassign") : meeting.team.phase === "plan" ? t("team.plan") : meeting.team.phase === "review" ? t("team.review") :
                meeting.team.phase === "done" ? t("team.done") : t("team.work") + " " + (meeting.team.index + 1) + "/" + meeting.team.steps.length + " · " + meeting.team.steps[meeting.team.index]?.name}
            </summary>
            <ol className="pb-2">
              {meeting.team.steps.map((step, i) => <li key={i} className="py-1">
                {step.runId ? "✓ " : i === meeting.team?.index ? "→ " : ""}{i + 1}. {step.name} · {step.task}
              </li>)}
            </ol>
            {meeting.team.evidence && <p>{meeting.team.evidence}</p>}
            {meeting.team.files?.map(f => (
              <a key={f} href={workFileUrl(conversationId, f)} download
                className="block rounded py-2 font-medium underline underline-offset-4 transition-opacity hover:opacity-80 active:opacity-70 focus-visible:outline-2">
                <span aria-hidden>↓ </span>{f}
              </a>
            ))}
          </details>
        )}
        {intervene && (hasText || attachments.length > 0 || !!meeting.waitingTurns?.length || meeting.replacing) && (
          <div className="flex min-w-0 flex-wrap items-center gap-x-3 text-xs leading-5" style={{ color: "var(--chat-text-secondary)" }}>
            <span role="status">{meeting.replacing ? t("send.revising") : t("send.correctHint")}</span>
            {open && !auto && !retrying && (
              <button type="button" disabled={!canRemark} onClick={() => onRemark(undefined, false)}
                className="min-h-10 rounded px-1 font-medium underline underline-offset-4 transition-opacity hover:opacity-80 active:opacity-70 focus-visible:outline-2 focus-visible:outline-offset-2 disabled:opacity-50"
                style={{ color: "var(--chat-accent)" }}>
                {t("send.later")}
              </button>
            )}
            {!!meeting.waitingTurns?.length && <span>{t("send.waiting")} · {meeting.waitingTurns.length}</span>}
          </div>
        )}
        {meeting.note && (
          <p className="break-words text-[11px] leading-4 [overflow-wrap:anywhere]" style={{ color: state === "error" ? "var(--chat-warn)" : "var(--chat-text-secondary)" }}>{meeting.note}</p>
        )}
        <AttachmentChips attachments={attachments} onRemove={onRemoveAttachment} />
        <div className="relative min-w-0">
          <div
            className="flex w-full min-w-0 items-end gap-1 rounded-2xl border p-1.5 shadow-[var(--chat-shadow)] transition-shadow duration-150 focus-within:ring-1 focus-within:ring-[var(--chat-focus)]"
            style={{ borderColor: "var(--chat-border)", background: "var(--chat-bg)" }}
            data-role="meeting-input-row"
          >
            <AttachButton onAddFiles={onAddFiles} />
            <label className="sr-only" htmlFor="chat-meeting-remark">{ready ? noun : t(`remark.my.${kind}`)}</label>
            <textarea
              id="chat-meeting-remark"
              ref={textareaRef}
              value={text}
              rows={1}
              maxLength={CHAT_LIMITS.maxTextChars}
              onChange={(event) => onTextChange(event.target.value)}
              onPaste={pasteImageInto(onAddFiles)}
              onKeyDown={(event) => {
                const touch = typeof window !== "undefined" && window.matchMedia("(pointer: coarse)").matches;
                if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing && !touch) {
                  event.preventDefault();
                  remark();
                }
              }}
              placeholder={t(`remark.enter.${kind}`)}
              className="min-h-11 min-w-0 flex-1 resize-none bg-transparent px-1 py-2.5 text-[16px] leading-6 outline-none placeholder:text-[var(--chat-text-muted)] sm:min-h-9 sm:py-2 md:text-sm md:leading-5"
              style={{ color: "var(--chat-text)", caretColor: "var(--chat-accent)" }}
            />
            {ready && canWrite && writerButton}
            {!ready && (
              <div className="flex shrink-0 items-end gap-1" role="group" aria-label={pipeline ? t("controls.pipeline") : t("controls.meeting")}>
                {state === "running" && (
                  <InputIconButton label={busy === "stop" ? t("action.stopping") : t("action.stop")} onClick={() => onAction({ action: "stop" })} disabled={locked}>
                    <StopGlyph busy={busy === "stop"} />
                  </InputIconButton>
                )}
                {(state === "stopped" || state === "error") && (
                  <InputIconButton label={t("action.resume")} accent onClick={() => onAction({ action: "resume" })} disabled={locked || none}>
                    <Play size={18} aria-hidden="true" fill="currentColor" />
                  </InputIconButton>
                )}
                {state === "waiting" && !pipeline && !open && (
                  <InputIconButton label={t("action.nextRound")} hint={t("hint.nextRound")} accent className={tuck} onClick={() => onAction({ action: "next" })} disabled={locked}>
                    <Play size={18} aria-hidden="true" fill="currentColor" />
                  </InputIconButton>
                )}
                {state === "done" && pipeline && (
                  <InputIconButton label={t("action.onceMore")} hint={t("hint.onceMore")} className={tuck} onClick={() => onAction({ action: "more", rounds: 1 })} disabled={locked}>
                    <Play size={18} aria-hidden="true" />
                  </InputIconButton>
                )}
                {(state === "done" || state === "waiting") && open && (
                  // 글 없이 참석자끼리 한 번 더 돈다. rounds 는 보내지 않는다.
                  <InputIconButton label={t("action.onceMore")} hint={t("hint.onceMore")} className={tuck} onClick={() => onAction({ action: "more" })} disabled={locked}>
                    <Repeat size={18} aria-hidden="true" />
                  </InputIconButton>
                )}
                {state === "done" && auto && !open && !directSeat && !none && !facilitatorOnly && !meeting.auto?.direct && (
                  // 간사가 새 회차의 역할을 다시 배분한다.
                  <InputIconButton label={t("action.onceMore")} hint={t("hint.onceMore")} className={tuck} onClick={() => onAction({ action: "more", rounds: 1 })} disabled={locked}>
                    <Repeat size={18} aria-hidden="true" />
                  </InputIconButton>
                )}
                {state === "done" && !pipeline && !open && !auto && (
                  <>
                    {/* 바퀴를 정해 둔 옛 회의: 더 돌릴 바퀴 수는 넓은 화면에서만 고른다(좁은 화면은 한 바퀴). */}
                    <span className="hidden items-center sm:inline-flex">
                      <RoundStepper value={extra} min={1} max={MAX_EXTRA_ROUNDS} onChange={setExtra} label={t("action.extraRounds")} disabled={locked} />
                    </span>
                    <InputIconButton label={moreLabel} accent className={tuck} onClick={() => onAction({ action: "more", rounds: extra })} disabled={locked}>
                      <Play size={18} aria-hidden="true" />
                    </InputIconButton>
                  </>
                )}
                {canWrite && writerButton}
                {onRelay && !pipeline && state !== "running" && (
                  <InputIconButton label={t(relayBusy ? "relay.busy" : "relay.action")} hint={t("hint.relay")} className={tuck} onClick={onRelay} disabled={locked || relayBusy} aria-busy={relayBusy || undefined}>
                    {relayBusy ? <Loader2 size={18} aria-hidden="true" className="animate-spin motion-reduce:animate-none" /> : <ListChecks size={18} aria-hidden="true" />}
                  </InputIconButton>
                )}
              </div>
            )}
            <button
              type="button"
              onClick={remark}
              disabled={!canRemark}
              title={sendTitle}
              aria-label={sendTitle}
              className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-full transition-[filter,opacity] duration-150 hover:brightness-110 active:opacity-70 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--chat-focus)] disabled:opacity-40 sm:h-9 sm:w-9"
              style={{ background: "var(--chat-accent)", color: "var(--chat-bg)" }}
            >
              {sending ? <Loader2 size={14} aria-hidden="true" className="motion-safe:animate-spin" /> : ready ? <Play size={12} aria-hidden="true" fill="currentColor" /> : <SendHorizontal size={14} aria-hidden="true" />}
              <span className="sr-only">{sendLabel}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
