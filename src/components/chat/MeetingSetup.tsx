"use client";

import { Fragment, useEffect, useRef, useState } from "react";
import { ArrowDown, ArrowUp, Bot, ChevronDown, ListOrdered, Loader2, Minus, Plus, Users, Workflow, X } from "lucide-react";
import {
  CHAT_LIMITS,
  MEETING_LIMITS,
  type ChatTargetId,
  type ChatTargetInfo,
  type CreateMeetingRequest,
  type MeetingMode,
  type MeetingSeatInput,
} from "@/lib/chat/types";
import {
  defaultMeetingSetup,
  parseStoredSetup,
  pipelineStepsFromText,
  sanitizePreference,
  serializeStoredSetup,
  toMeetingSeatInput,
  type MeetingSetupDraft,
  type StoredMeetingSetup,
  type TargetPreference,
} from "@/lib/chat/clientState";
import { ModelPopover, SOFT_ACCENT_BORDER } from "./TargetPicker";
import { ICON_BUTTON, TargetLogo, pickDetail, useTargetNames } from "./agentVisual";
import { t } from "@/lib/chat/i18n";

const STORAGE_KEY = "mmc:meetingSetup";

/**
 * 회의실을 여는 요청에서 화면이 채우는 부분. clientRequestId 는 보내는 쪽(ChatApp)이 붙인다.
 * 주제(과제)는 싣지 않는다 — 방에 들어가서 첫 글로 보낸다.
 */
export type MeetingStartRequest = Omit<CreateMeetingRequest, "clientRequestId" | "topic" | "attachmentIds">;

type SeatModel = Pick<MeetingSeatInput, "target" | "model" | "effort">;

interface SeatDraft extends MeetingSeatInput {
  /** 줄을 빼거나 더해도 입력 중인 줄이 바뀌지 않게 하는 화면 전용 키. */
  key: string;
}

interface SetupState {
  /** 회의(의견을 나눈다) 또는 단계 진행(앞 단계 결과를 다음 단계로 넘긴다). */
  mode: MeetingMode;
  seats: SeatDraft[];
  /** 단계 진행의 단계 줄. 회의 참석자(seats)와 따로 둔다 — 방식을 바꿔도 서로 덮어쓰지 않는다. */
  steps: SeatDraft[];
}

/** 기억할 부분. 손대지 않은(기본값인) 쪽은 저장하지 않는다. */
type SetupPart = "meeting" | "steps";

let seatSeq = 0;
function withKey(seat: MeetingSeatInput): SeatDraft {
  seatSeq += 1;
  return { ...seat, key: `seat-${seatSeq}` };
}

function seatModel(seat: MeetingSeatInput): SeatModel {
  return { target: seat.target, ...(seat.model ? { model: seat.model } : {}), ...(seat.effort ? { effort: seat.effort } : {}) };
}

function seatDraft(seat: SeatDraft): MeetingSeatInput {
  return { ...seatModel(seat), ...(seat.name ? { name: seat.name } : {}), ...(seat.role ? { role: seat.role } : {}) };
}

function toDraft(state: SetupState): MeetingSetupDraft {
  return { seats: state.seats.map(seatDraft) };
}

const LABEL_CLASS = "text-[11px] font-semibold";
// 글자 크기: 좁은 화면은 16px(iOS 가 입력칸을 확대하지 않는 최소), sm 부터 12px.
const FIELD_CLASS =
  "min-h-11 w-full min-w-0 rounded-md border border-[color:var(--chat-border)] bg-transparent px-2 text-[16px] transition-colors duration-150 placeholder:text-[var(--chat-text-muted)] hover:border-[color:var(--chat-text-muted)] focus-visible:border-[color:var(--chat-accent)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-[-1px] focus-visible:outline-[var(--chat-focus)] sm:min-h-8 sm:text-xs";
// t("setup.stepText") 칸. FIELD_CLASS 와 같은 모양에 두 줄 높이(높이 클래스가 겹치지 않게 따로 적는다).
const STEP_TEXT_CLASS =
  "min-h-16 w-full min-w-0 resize-none rounded-md border border-[color:var(--chat-border)] bg-transparent px-2 py-2 text-[16px] leading-6 transition-colors duration-150 placeholder:text-[var(--chat-text-muted)] hover:border-[color:var(--chat-text-muted)] focus-visible:border-[color:var(--chat-accent)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-[-1px] focus-visible:outline-[var(--chat-focus)] sm:min-h-12 sm:text-xs sm:leading-5";
const PILL_CLASS =
  "inline-flex min-h-11 items-center gap-1 rounded-full border px-3 text-[11px] transition-colors duration-150 hover:bg-[var(--chat-surface-muted)] active:opacity-70 focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--chat-focus)] disabled:cursor-not-allowed disabled:opacity-40 sm:min-h-7";
const STEP_CLASS =
  "inline-flex min-h-11 min-w-11 items-center justify-center transition-colors duration-150 hover:bg-[var(--chat-surface-muted)] active:opacity-70 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[var(--chat-focus)] disabled:opacity-40 sm:min-h-8 sm:min-w-8";

/** − 값 + 로 고르는 작은 숫자 칸. 바퀴를 정해 둔 옛 회의의 "더 돌릴 바퀴"와 자동 회의 준비의 t("setup.maxRounds")가 쓴다. */
export function RoundStepper({
  value,
  min,
  max,
  onChange,
  label,
  disabled = false,
}: {
  value: number;
  min: number;
  max: number;
  onChange: (value: number) => void;
  label: string;
  disabled?: boolean;
}) {
  return (
    <div role="group" aria-label={label} className="inline-flex shrink-0 items-center overflow-hidden rounded-md border" style={{ borderColor: "var(--chat-border)", color: "var(--chat-text-secondary)" }}>
      <button type="button" onClick={() => onChange(Math.max(min, value - 1))} disabled={disabled || value <= min} className={STEP_CLASS} aria-label={t("stepper.decrease", { label })}>
        <Minus size={12} aria-hidden="true" />
      </button>
      <output aria-live="polite" className="min-w-8 px-1 text-center text-xs font-semibold tabular-nums" style={{ color: "var(--chat-text)" }}>{value}</output>
      <button type="button" onClick={() => onChange(Math.min(max, value + 1))} disabled={disabled || value >= max} className={STEP_CLASS} aria-label={t("stepper.increase", { label })}>
        <Plus size={12} aria-hidden="true" />
      </button>
    </div>
  );
}

/** 모델 목록 머리에 놓는 대상 고르기(로고 단추 줄)와 고른 대상의 이름. 회의 준비 화면의 자리와, 회의 중 자리 패널이 함께 쓴다. */
export function TargetRadios({
  targets,
  value,
  name,
  reason,
  onPick,
}: {
  targets: ChatTargetInfo[];
  value: ChatTargetId;
  /** 고른 대상의 이름. */
  name: string;
  /** 고른 대상을 지금 쓸 수 없는 이유(없으면 null). */
  reason: string | null;
  onPick: (id: ChatTargetId) => void;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-1 px-1 pt-1">
      <div role="radiogroup" aria-label={t("setup.target")} className="flex min-w-0 flex-wrap gap-1">
        {targets.map((target) => {
          const on = target.id === value;
          const targetName = target.label;
          return (
            <button
              key={target.id}
              type="button"
              role="radio"
              aria-checked={on}
              aria-label={targetName}
              disabled={!target.available}
              onClick={() => onPick(target.id)}
              title={target.available ? targetName : `${targetName}: ${target.reason ?? t("target.unavailable")}`}
              className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-md border transition-colors duration-150 hover:bg-[var(--chat-surface-muted)] active:opacity-70 focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--chat-focus)] disabled:cursor-not-allowed disabled:opacity-40 sm:min-h-7 sm:min-w-7"
              style={{ borderColor: on ? SOFT_ACCENT_BORDER : "var(--chat-border)", background: on ? "var(--chat-accent-soft)" : "transparent" }}
            >
              <TargetLogo target={target.id} name={target.label} size={14} />
            </button>
          );
        })}
      </div>
      <strong className="min-w-0 break-words text-[11px]">{name}</strong>
      {reason && <p className="break-words text-[10px] [overflow-wrap:anywhere]" style={{ color: "var(--chat-warn)" }}>{reason}</p>}
    </div>
  );
}

/**
 * 자리 하나의 대상·모델·추론 강도. 버튼을 누르면 아래로 목록이 열리고, 목록 머리에서 대상을 바꾼다.
 * 목록은 가까운 position:relative 조상(자리 줄) 폭 안에 놓인다 — 좁은 화면에서도 밖으로 나가지 않는다.
 */
function SeatModelPicker({
  targets,
  value,
  onChange,
  prefs,
  onOpenModels,
  label,
  className = "",
}: {
  targets: ChatTargetInfo[];
  value: SeatModel;
  onChange: (next: SeatModel) => void;
  /** 보통 대화에서 대상별로 기억한 모델·강도. 대상을 바꿀 때 처음 값으로 쓴다. */
  prefs: Partial<Record<ChatTargetId, TargetPreference>>;
  onOpenModels?: (id: ChatTargetId) => void;
  /** 접근성 이름 앞에 붙일 말(예: "1번 참석자"). */
  label: string;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onPointer = (event: PointerEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") setOpen(false); };
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const naming = useTargetNames();
  const known = targets.find((target) => target.id === value.target);
  const name = known?.label ?? naming.label(value.target);
  const info: ChatTargetInfo = known ?? { id: value.target, label: name, available: false };
  const pref = sanitizePreference(info, value);
  const reason = info.available ? null : info.reason ?? t("target.unavailable");
  const meta = reason ? null : pickDetail(info, pref);
  const detail = reason ?? meta?.text ?? "";

  const pickTarget = (id: ChatTargetId) => {
    const next = targets.find((target) => target.id === id);
    if (!next?.available || id === value.target) return;
    onChange({ target: id, ...sanitizePreference(next, prefs[id]) });
    onOpenModels?.(id);
  };

  return (
    // display:contents — 버튼은 자리 줄의 칸에 그대로 놓이고, 바깥 누름 판정만 버튼과 목록을 한데 묶는다.
    <div ref={wrapRef} className="contents">
      <button
        type="button"
        onClick={() => {
          setOpen((current) => !current);
          if (!open) onOpenModels?.(value.target);
        }}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={`${label}: ${name}${detail ? ` (${detail})` : ""} · ${t("setup.chooseModel")}`}
        title={reason ?? `${t("picker.choose")} · ${detail}`}
        className={`inline-flex min-h-11 min-w-0 items-center gap-1 rounded-md border px-2 text-left text-[11px] font-medium transition-colors duration-150 hover:bg-[var(--chat-surface-muted)] active:opacity-70 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[var(--chat-focus)] sm:min-h-8 ${className}`}
        style={{ borderColor: open ? SOFT_ACCENT_BORDER : "var(--chat-border)", color: "var(--chat-text)" }}
      >
        <TargetLogo target={value.target} name={name} size={16} className={reason ? "opacity-60 grayscale" : ""} />
        <span className="max-w-[12ch] shrink-0 truncate whitespace-nowrap">{known ? naming.short(value.target) : name}</span>
        <span className="min-w-0 flex-1 truncate text-[10px] font-normal" style={{ color: reason ? "var(--chat-warn)" : "var(--chat-text-secondary)" }}>{reason ?? meta?.main}</span>
        {meta?.context && <span className="shrink-0 text-[10px] font-normal tabular-nums" style={{ color: "var(--chat-text-muted)" }} data-role="seat-context">{meta.context}</span>}
        <ChevronDown size={12} aria-hidden="true" className={`shrink-0 transition-transform duration-150 ${open ? "rotate-180" : ""}`} style={{ color: "var(--chat-text-muted)" }} />
      </button>
      {open && (
        <ModelPopover
          key={info.id}
          target={info}
          pref={pref}
          onChange={(next) => onChange({ target: info.id, ...next })}
          onClose={() => setOpen(false)}
          left={0}
          placement="below"
          header={
            <TargetRadios targets={targets} value={info.id} name={name} reason={reason} onPick={pickTarget} />
          }
        />
      )}
    </div>
  );
}

function loadSetup(
  targets: ChatTargetInfo[],
  selected: ChatTargetId[],
  prefs: Partial<Record<ChatTargetId, TargetPreference>>,
  initialMode: MeetingMode | undefined,
  prefill?: RelayPrefill,
): { setup: SetupState; kept: Record<SetupPart, boolean> } {
  let stored: StoredMeetingSetup = { mode: "meeting", meeting: null, steps: null };
  try { stored = parseStoredSetup(localStorage.getItem(STORAGE_KEY)); } catch { /* 저장소 없음 */ }
  const fallback = defaultMeetingSetup(targets, selected, prefs);
  // 옛 저장값의 바퀴 수·간사는 parseStoredSetup 이 버린다 — 참석자만 읽는다.
  const draft = stored.meeting ?? fallback;
  return {
    setup: {
      mode: prefill ? "pipeline" : initialMode ?? stored.mode,
      seats: draft.seats.map(withKey),
      steps: (prefill?.steps ?? stored.steps ?? fallback.seats).map(withKey),
    },
    kept: { meeting: stored.meeting !== null, steps: stored.steps !== null },
  };
}

/** 방식 고르기의 칸. "자동 회의"는 회의(mode: "meeting")에 간사 모델과 자동 진행을 더한 것이다. */
type ModeChoice = "meeting" | "auto" | "pipeline";
const MODE_OPTIONS: readonly { choice: ModeChoice; readonly label: string }[] = [
  { choice: "meeting", get label() { return t("mode.meeting"); } },
  { choice: "auto", get label() { return t("mode.auto"); } },
  { choice: "pipeline", get label() { return t("mode.pipeline"); } },
];

// 단계 줄. 폭은 화면이 아니라 이 목록의 실제 폭으로 본다(768px 화면도 옆 목록이 열려 있으면 좁다):
// 좁으면 두 줄(번호·모델·순서·빼기 / 이름·맡을 일), 38rem 부터 한 줄.
const STEP_ROW_CLASS =
  "relative grid min-w-0 grid-cols-[1.25rem_minmax(0,1fr)_auto_auto_auto] items-center gap-1 sm:gap-x-2 @[38rem]:grid-cols-[1.25rem_minmax(0,12rem)_minmax(0,7rem)_minmax(0,1fr)_auto_auto_auto]";
const STEP_CELL_RESET = "@[38rem]:col-start-auto @[38rem]:row-start-auto";
const NOTE_COLOR = { error: "var(--chat-warn)", info: "var(--chat-text-secondary)" } as const;

/**
 * 회의 준비. 맨 위에서 방식(회의 / 단계 진행)을 고른다.
 * 회의: 참석자(같은 대상을 여러 자리에 둘 수 있다)만 정하고 방을 연다. 바퀴 수·간사는 없다 —
 *   rounds·facilitator 를 보내지 않으면 서버가 열린 회의(meeting.open)로 만든다.
 * 자동 회의: 회의에 간사 모델·목표(필수)·규칙(선택)·최대 바퀴(1~12, 기본 5)를 더한다 — 방에 들어가 주제를 보내면
 *   간사가 열고, 바퀴마다 계속할지 정하고, 결론을 쓴다(facilitator: 모델 자리 + auto 를 보낸다). 목표·규칙은 기억하지 않는다(회의마다 다르다).
 * 단계 진행: 단계(순서대로 한 번 돈다)와 단계마다 맡을 일을 정하고 방을 연다. 글로 적어 단계 줄로 나눌 수 있다.
 * 주제(과제)는 여기서 받지 않는다 — 방에 들어가 채팅하듯 첫 글로 보낸다.
 * 대상 목록이 온 뒤에만 그린다(첫 값을 그 목록으로 정한다).
 */
/** Values filled in when a meeting is handed off to a relay (the server's relay-plan answer, matched to the targets). */
export interface RelayPrefill {
  steps: MeetingSeatInput[];
  lead: string;
  note: string;
  /** Split by rule → shown as a warning, not as info. */
  by: "model" | "rule";
}

export function MeetingSetup({
  targets,
  selected,
  prefs,
  onOpenModels,
  starting,
  errorText,
  onStart,
  initialMode,
  prefill,
}: {
  targets: ChatTargetInfo[];
  /** 보통 대화에서 지금 고른 대상 — 기억한 설정이 없을 때의 참석자. */
  selected: ChatTargetId[];
  prefs: Partial<Record<ChatTargetId, TargetPreference>>;
  onOpenModels?: (id: ChatTargetId) => void;
  starting: boolean;
  errorText: string | null;
  /** draftText: t("setup.stepText")에서 첫 이름 앞에 적힌 글. 방에 들어가면 입력창에 채워 둔다(보내지는 않는다). */
  onStart: (request: MeetingStartRequest, draftText?: string) => void;
  /** 주소(?mode=pipeline)가 정한 방식. 없으면 마지막으로 고른 방식. */
  initialMode?: MeetingMode;
  /** Relay draft when coming from "Hand off to a relay". Opens as a relay with the steps and the first message filled in. */
  prefill?: RelayPrefill;
}) {
  const naming = useTargetNames();
  const [initial] = useState(() => loadSetup(targets, selected, prefs, initialMode, prefill));
  const [setup, setSetupState] = useState<SetupState>(initial.setup);
  const [kept, setKept] = useState(initial.kept);
  const [touched, setTouched] = useState(false);
  // t("setup.stepText")에서 첫 이름 앞에 적힌 글(과제로 볼 수 있는 부분). 방을 열 때 입력창 초안으로 넘긴다.
  const [lead, setLead] = useState(() => prefill?.lead ?? "");
  const [stepText, setStepText] = useState("");
  const [parseNote, setParseNote] = useState<{ tone: keyof typeof NOTE_COLOR; text: string } | null>(() =>
    prefill ? { tone: prefill.by === "model" ? "info" : "error", text: `${prefill.note} ${t("relay.note.prefilled")}` } : null,
  );
  // 시작을 눌렀는데 맡을 일이 빈 단계가 있었다 — 그때부터 빈 칸 아래에 알린다.
  const [roleCheck, setRoleCheck] = useState(false);
  const roleRefs = useRef(new Map<string, HTMLInputElement>());
  // 자동 회의: 간사 모델 · 목표 · 규칙 · 최대 바퀴. 간사의 처음 값은 쓸 수 있는 첫 대상(보통 대화에서 기억한 모델·강도).
  const [auto, setAuto] = useState(false);
  const [facilitator, setFacilitator] = useState<SeatModel>(() => {
    const first = targets.find((target) => target.available) ?? targets[0];
    return { target: first.id, ...sanitizePreference(first, prefs[first.id]) };
  });
  const [goal, setGoal] = useState("");
  const [execute, setExecute] = useState(false);
  const [workers, setWorkers] = useState<SeatDraft[]>([]);
  const [rules, setRules] = useState("");
  const [maxRounds, setMaxRounds] = useState<number>(MEETING_LIMITS.autoDefaultRounds);
  // 시작을 눌렀는데 목표가 비어 있었다 — 그때부터 칸 아래에 알린다.
  const [goalCheck, setGoalCheck] = useState(false);
  const goalRef = useRef<HTMLInputElement>(null);

  // 손댄 설정만 기억한다 — 열어 보기만 한 기본값을 저장하면, 다음부터 보통 대화에서 고른 모델이 참석자로 들어오지 않는다.
  // part: 손댄 쪽(회의 설정 / 단계 목록). 방식만 바꾼 것이면 비운다.
  const setSetup = (update: (current: SetupState) => SetupState, part?: SetupPart) => {
    setTouched(true);
    if (part) setKept((current) => (current[part] ? current : { ...current, [part]: true }));
    setSetupState(update);
  };
  const setMeeting = (update: (current: SetupState) => SetupState) => setSetup(update, "meeting");
  const setSteps = (update: (steps: SeatDraft[]) => SeatDraft[]) => setSetup((current) => ({ ...current, steps: update(current.steps) }), "steps");
  useEffect(() => {
    if (!touched) return;
    const stored: StoredMeetingSetup = { mode: setup.mode, meeting: kept.meeting ? toDraft(setup) : null, steps: kept.steps ? setup.steps.map(seatDraft) : null };
    try { localStorage.setItem(STORAGE_KEY, serializeStoredSetup(stored)); } catch { /* 저장 불가 */ }
  }, [setup, kept, touched]);

  const infoOf = (id: ChatTargetId) => targets.find((target) => target.id === id);
  const { mode, seats, steps } = setup;
  const pipeline = mode === "pipeline";
  const full = seats.length >= MEETING_LIMITS.maxSeats;
  const seatsReady = seats.length >= MEETING_LIMITS.minSeats && seats.length <= MEETING_LIMITS.maxSeats && seats.every((seat) => infoOf(seat.target)?.available);
  const stepsFull = steps.length >= MEETING_LIMITS.maxSeats;
  const stepsReady = steps.length >= MEETING_LIMITS.minSeats && steps.length <= MEETING_LIMITS.maxSeats && steps.every((step) => infoOf(step.target)?.available);
  // 단계 진행은 맡을 일이 비어 있어도 버튼을 잠그지 않는다 — 누르면 빈 칸으로 데려간다.
  const autoOn = auto && !pipeline;
  const goalMissing = !execute && goalCheck && !goal.trim();
  // 자동 회의는 목표가 비어 있어도 버튼을 잠그지 않는다 — 누르면 목표 칸으로 데려간다. 간사 모델은 쓸 수 있어야 한다.
  const canStart = (pipeline ? stepsReady : seatsReady && (!autoOn || infoOf(facilitator.target)?.available === true)) && !starting;
  const choice: ModeChoice = pipeline ? "pipeline" : autoOn ? "auto" : "meeting";
  const choose = (next: ModeChoice) => {
    const nextMode: MeetingMode = next === "pipeline" ? "pipeline" : "meeting";
    setAuto(next === "auto");
    setSetup((current) => (current.mode === nextMode ? current : { ...current, mode: nextMode }));
  };
  const unavailable = targets.filter((target) => !target.available);

  const patchSeat = (key: string, patch: Partial<MeetingSeatInput>) =>
    setMeeting((current) => ({ ...current, seats: current.seats.map((seat) => (seat.key === key ? { ...seat, ...patch } : seat)) }));
  // 대상·모델을 바꿀 때는 앞 값의 model·effort 가 남지 않게 통째로 바꾼다(이름·역할은 둔다).
  const withModel = (seat: SeatDraft, next: SeatModel): SeatDraft => ({ key: seat.key, ...next, ...(seat.name ? { name: seat.name } : {}), ...(seat.role ? { role: seat.role } : {}) });
  const setSeatModel = (key: string, next: SeatModel) =>
    setMeeting((current) => ({ ...current, seats: current.seats.map((seat) => (seat.key === key ? withModel(seat, next) : seat)) }));
  const addSeat = (target: ChatTargetInfo) => {
    const seat = withKey({ target: target.id, ...sanitizePreference(target, prefs[target.id]) });
    setMeeting((current) => (current.seats.length >= MEETING_LIMITS.maxSeats ? current : { ...current, seats: [...current.seats, seat] }));
  };
  const removeSeat = (key: string) =>
    setMeeting((current) => (current.seats.length <= MEETING_LIMITS.minSeats ? current : { ...current, seats: current.seats.filter((seat) => seat.key !== key) }));

  const patchStep = (key: string, patch: Partial<MeetingSeatInput>) => setSteps((current) => current.map((step) => (step.key === key ? { ...step, ...patch } : step)));
  const setStepModel = (key: string, next: SeatModel) => setSteps((current) => current.map((step) => (step.key === key ? withModel(step, next) : step)));
  const addStep = (target: ChatTargetInfo) => {
    const step = withKey({ target: target.id, ...sanitizePreference(target, prefs[target.id]) });
    setSteps((current) => (current.length >= MEETING_LIMITS.maxSeats ? current : [...current, step]));
  };
  const removeStep = (key: string) => setSteps((current) => (current.length <= MEETING_LIMITS.minSeats ? current : current.filter((step) => step.key !== key)));
  const moveStep = (index: number, offset: -1 | 1) =>
    setSteps((current) => {
      const to = index + offset;
      if (to < 0 || to >= current.length) return current;
      const next = [...current];
      [next[index], next[to]] = [next[to], next[index]];
      return next;
    });

  // 글 → 단계 줄. 찾은 단계로 아래 줄을 통째로 바꾼다. 이름을 하나도 못 찾으면 줄은 그대로 둔다.
  const splitSteps = () => {
    const result = pipelineStepsFromText(stepText, targets, prefs);
    if (result.steps.length === 0) {
      setParseNote({ tone: "error", text: t("setup.parse.none") });
      return;
    }
    setSteps(() => result.steps.map(withKey));
    setRoleCheck(false);
    // 단계 줄을 통째로 바꿨으니 앞머리 글도 이번 글의 것으로 바꾼다.
    setLead(result.lead.trim().slice(0, CHAT_LIMITS.maxTextChars));
    if (result.found > result.steps.length) setParseNote({ tone: "info", text: t("setup.parse.tooMany", { found: result.found, used: result.steps.length }) });
    else if (result.steps.length < MEETING_LIMITS.minSeats) setParseNote({ tone: "error", text: t("setup.parse.one", { min: MEETING_LIMITS.minSeats }) });
    else setParseNote(null);
  };

  const start = () => {
    if (!canStart) return;
    if (pipeline) {
      const blank = steps.find((step) => !step.role?.trim());
      if (blank) {
        setRoleCheck(true);
        roleRefs.current.get(blank.key)?.focus();
        return;
      }
      // 고치지 않고 시작해도 "마지막으로 쓴 설정"이다.
      setSteps((current) => current);
      // rounds·facilitator 는 보내지 않는다(서버가 쓰지 않는다: 한 번 돈다, 간사 없음).
      onStart({ mode: "pipeline", seats: steps.map((step) => toMeetingSeatInput(infoOf(step.target), step)) }, lead || undefined);
      return;
    }
    if (autoOn && !execute && !goal.trim()) {
      setGoalCheck(true);
      goalRef.current?.focus();
      return;
    }
    // 고치지 않고 시작해도 "마지막으로 쓴 설정"이다.
    setMeeting((current) => current);
    const seatInputs = seats.map((seat) => toMeetingSeatInput(infoOf(seat.target), seat));
    if (autoOn) {
      // 자동 회의: 간사는 모델 자리, 바퀴 수는 최대 바퀴(서버가 auto.maxRounds 로 정한다).
      const rulesText = rules.trim();
      onStart({
        seats: seatInputs,
        facilitator: { type: "seat", seat: toMeetingSeatInput(infoOf(facilitator.target), facilitator) },
        auto: { goal: goal.trim(), ...(execute ? { execute: true, workers: workers.map(w => toMeetingSeatInput(infoOf(w.target), w)) } : {}), ...(rulesText ? { rules: rulesText } : {}), maxRounds },
      });
      return;
    }
    // rounds·facilitator 키를 넣지 않는다 — 둘 다 없어야 열린 회의가 된다.
    onStart({ seats: seatInputs });
  };

  return (
    <section className="mx-auto flex w-full min-w-0 max-w-[720px] flex-col gap-4" aria-label={pipeline ? t("setup.title.pipeline") : autoOn ? t("setup.title.auto") : t("setup.title")} style={{ color: "var(--chat-text)" }}>
      <div className="flex min-w-0 flex-col gap-2">
        <h2 className={LABEL_CLASS} style={{ color: "var(--chat-text-secondary)" }}>{t("setup.mode")}</h2>
        <div role="radiogroup" aria-label={t("setup.mode")} className="flex min-w-0 flex-wrap items-center gap-1">
          {MODE_OPTIONS.map((option) => {
            const on = choice === option.choice;
            return (
              <button
                key={option.choice}
                type="button"
                role="radio"
                aria-checked={on}
                onClick={() => choose(option.choice)}
                className={PILL_CLASS}
                style={{
                  borderColor: on ? SOFT_ACCENT_BORDER : "var(--chat-border)",
                  background: on ? "var(--chat-accent-soft)" : "transparent",
                  color: on ? "var(--chat-text)" : "var(--chat-text-secondary)",
                  fontWeight: on ? 600 : 400,
                }}
              >
                {option.label}
              </button>
            );
          })}
        </div>
      </div>

      {pipeline && (
        <>
          <div className="flex min-w-0 flex-col gap-2">
            <label htmlFor="chat-pipeline-text" className={LABEL_CLASS} style={{ color: "var(--chat-text-secondary)" }}>{t("setup.stepText")}</label>
            <textarea
              id="chat-pipeline-text"
              value={stepText}
              rows={2}
              maxLength={CHAT_LIMITS.maxTextChars}
              onChange={(event) => setStepText(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && !event.nativeEvent.isComposing && stepText.trim()) {
                  event.preventDefault();
                  splitSteps();
                }
              }}
              placeholder={t("setup.stepTextExample")}
              aria-describedby={parseNote ? "chat-pipeline-note" : undefined}
              className={STEP_TEXT_CLASS}
              style={{ color: "var(--chat-text)", caretColor: "var(--chat-accent)" }}
            />
            <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
              <button
                type="button"
                onClick={splitSteps}
                disabled={!stepText.trim()}
                className={`${PILL_CLASS} shrink-0 font-semibold`}
                style={{ borderColor: "var(--chat-border)", color: "var(--chat-accent)" }}
              >
                <ListOrdered size={12} aria-hidden="true" />
                {t("setup.split")}
              </button>
              {parseNote && (
                <p
                  id="chat-pipeline-note"
                  role={parseNote.tone === "error" ? "alert" : "status"}
                  className="min-w-0 flex-[1_1_12rem] break-words text-[11px] leading-4 [overflow-wrap:anywhere]"
                  style={{ color: NOTE_COLOR[parseNote.tone] }}
                >
                  {parseNote.text}
                </p>
              )}
            </div>
          </div>

          <div className="flex min-w-0 flex-col gap-2">
            <h2 className={`${LABEL_CLASS} flex items-center gap-1`} style={{ color: "var(--chat-text-secondary)" }}>
              <ListOrdered size={12} aria-hidden="true" />
              {t("seats.steps")}
              <span className="font-normal tabular-nums" style={{ color: "var(--chat-text-muted)" }}>{steps.length}/{MEETING_LIMITS.maxSeats}</span>
            </h2>
            <div className="@container min-w-0">
              <ul className="flex min-w-0 flex-col gap-1">
                {steps.map((step, index) => {
                  const order = t("run.step", { step: index + 1 });
                  const roleMissing = roleCheck && !step.role?.trim();
                  const errorId = `chat-step-role-error-${step.key}`;
                  return (
                    <Fragment key={step.key}>
                      {index > 0 && (
                        // 앞 단계의 결과가 다음 단계로 넘어간다는 표시(장식).
                        <li aria-hidden="true" role="presentation" className="flex w-5 justify-center" style={{ color: "var(--chat-text-muted)" }}>
                          <ArrowDown size={12} />
                        </li>
                      )}
                      <li className={STEP_ROW_CLASS}>
                        <span className={`col-start-1 row-start-1 text-center text-[11px] font-semibold tabular-nums ${STEP_CELL_RESET}`} style={{ color: "var(--chat-text-secondary)" }} aria-hidden="true">
                          {index + 1}
                        </span>
                        <SeatModelPicker
                          targets={targets}
                          value={step}
                          onChange={(next) => setStepModel(step.key, next)}
                          prefs={prefs}
                          onOpenModels={onOpenModels}
                          label={order}
                          className={`col-start-2 row-start-1 ${STEP_CELL_RESET}`}
                        />
                        {/* 좁을 때는 둘째 줄을 이름 2 : 맡을 일 3 으로 나누고, 넓을 때는 이 묶음을 풀어 한 줄의 칸으로 놓는다. */}
                        <div className="col-span-4 col-start-2 row-start-2 grid min-w-0 grid-cols-[minmax(0,2fr)_minmax(0,3fr)] gap-1 @[38rem]:contents">
                          <input
                            value={step.name ?? ""}
                            onChange={(event) => patchStep(step.key, { name: event.target.value })}
                            maxLength={MEETING_LIMITS.maxNameChars}
                            placeholder={t("setup.name")}
                            aria-label={t("setup.nameOf", { order })}
                            className={FIELD_CLASS}
                            style={{ color: "var(--chat-text)" }}
                          />
                          <input
                            ref={(element) => {
                              if (element) roleRefs.current.set(step.key, element);
                              else roleRefs.current.delete(step.key);
                            }}
                            value={step.role ?? ""}
                            onChange={(event) => patchStep(step.key, { role: event.target.value })}
                            maxLength={MEETING_LIMITS.maxRoleChars}
                            placeholder={t("setup.work")}
                            aria-label={t("setup.workOf", { order })}
                            aria-required="true"
                            aria-invalid={roleMissing || undefined}
                            aria-describedby={roleMissing ? errorId : undefined}
                            className={FIELD_CLASS}
                            style={{ color: "var(--chat-text)", ...(roleMissing ? { borderColor: NOTE_COLOR.error } : {}) }}
                          />
                          {roleMissing && (
                            <p id={errorId} className="col-start-2 text-[11px] leading-4 @[38rem]:col-start-4 @[38rem]:row-start-2" style={{ color: NOTE_COLOR.error }}>
                              {t("setup.workMissing")}
                            </p>
                          )}
                        </div>
                        <button
                          type="button"
                          onClick={() => moveStep(index, -1)}
                          disabled={index === 0}
                          className={`${ICON_BUTTON} col-start-3 row-start-1 ${STEP_CELL_RESET}`}
                          style={{ color: "var(--chat-text-muted)" }}
                          aria-label={t("seat.moveUpOf", { name: order })}
                          title={t("seat.moveUp")}
                        >
                          <ArrowUp size={12} aria-hidden="true" />
                        </button>
                        <button
                          type="button"
                          onClick={() => moveStep(index, 1)}
                          disabled={index === steps.length - 1}
                          className={`${ICON_BUTTON} col-start-4 row-start-1 ${STEP_CELL_RESET}`}
                          style={{ color: "var(--chat-text-muted)" }}
                          aria-label={t("seat.moveDownOf", { name: order })}
                          title={t("seat.moveDown")}
                        >
                          <ArrowDown size={12} aria-hidden="true" />
                        </button>
                        <button
                          type="button"
                          onClick={() => removeStep(step.key)}
                          disabled={steps.length <= MEETING_LIMITS.minSeats}
                          className={`${ICON_BUTTON} col-start-5 row-start-1 ${STEP_CELL_RESET}`}
                          style={{ color: "var(--chat-text-muted)" }}
                          aria-label={t("setup.removeOf", { name: order })}
                          title={t("setup.remove")}
                        >
                          <X size={12} aria-hidden="true" />
                        </button>
                      </li>
                    </Fragment>
                  );
                })}
              </ul>
            </div>
            <div role="group" aria-label={t("setup.addStep")} className="flex min-w-0 flex-wrap items-center gap-1">
              <span className="inline-flex items-center gap-1 pr-1 text-[11px] font-semibold" style={{ color: "var(--chat-text-secondary)" }}>
                <Plus size={12} aria-hidden="true" />
                {t("seats.steps")}
              </span>
              {targets.map((target) => {
                const targetName = target.label;
                return (
                  <button
                    key={target.id}
                    type="button"
                    onClick={() => addStep(target)}
                    disabled={!target.available || stepsFull}
                    aria-label={t("setup.addStepOf", { name: targetName })}
                    title={!target.available ? `${targetName}: ${target.reason ?? t("target.unavailable")}` : stepsFull ? t("setup.stepsMax", { max: MEETING_LIMITS.maxSeats }) : t("setup.addOf", { name: targetName })}
                    className={PILL_CLASS}
                    style={{ borderColor: "var(--chat-border)", color: "var(--chat-text-secondary)" }}
                  >
                    <TargetLogo target={target.id} name={target.label} size={14} className={target.available ? "" : "opacity-60 grayscale"} />
                    <span className="max-w-[14ch] truncate">{naming.short(target.id)}</span>
                  </button>
                );
              })}
            </div>
            {unavailable.length > 0 && (
              <p className="break-words text-[10px] leading-4 [overflow-wrap:anywhere]" style={{ color: "var(--chat-text-muted)" }}>
                {unavailable.map((target) => `${target.label}: ${target.reason ?? t("target.unavailable")}`).join(" · ")}
              </p>
            )}
          </div>
        </>
      )}

      {autoOn && (
        <div className="flex min-w-0 flex-col gap-2" role="group" aria-label={t("setup.auto")}>
          {/* 최대 바퀴는 제목 줄 오른쪽에 둔다 — 숫자 칸 하나를 위한 줄을 만들지 않는다(375px 에서도 한 줄). */}
          <div className="flex min-w-0 items-center gap-2">
            <h2 className={`${LABEL_CLASS} flex min-w-0 flex-1 items-center gap-1`} style={{ color: "var(--chat-text-secondary)" }}>
              <Bot size={12} aria-hidden="true" />
              {t("setup.auto")}
            </h2>
            <span className={`${LABEL_CLASS} shrink-0`} style={{ color: "var(--chat-text-secondary)" }} aria-hidden="true">{t("setup.maxRounds")}</span>
            <RoundStepper value={maxRounds} min={1} max={MEETING_LIMITS.autoMaxRounds} onChange={setMaxRounds} label={t("setup.maxRounds")} />
          </div>
          <label className="flex min-h-11 cursor-pointer items-center gap-2 rounded-lg px-2 text-sm font-medium transition-colors hover:bg-[var(--chat-surface-muted)] active:opacity-80">
            <input type="checkbox" checked={execute} onChange={e => setExecute(e.target.checked)} disabled={starting}
              className="size-4 shrink-0 accent-[var(--chat-accent)] focus-visible:outline-2 focus-visible:outline-offset-2" />
            {t("team.enable")}
          </label>
          {execute && <p className="text-xs leading-5" style={{ color: "var(--chat-text-secondary)" }}>{t("team.hint")}</p>}
          <input
            ref={goalRef}
            value={goal}
            onChange={(event) => setGoal(event.target.value)}
            maxLength={MEETING_LIMITS.maxGoalChars}
            placeholder={t(execute ? "team.mission" : "setup.goalExample")}
            aria-label={t("meeting.goal")}
            aria-required={!execute}
            aria-invalid={goalMissing || undefined}
            aria-describedby={goalMissing ? "mmc-auto-goal-error" : undefined}
            className={FIELD_CLASS}
            style={{ color: "var(--chat-text)", ...(goalMissing ? { borderColor: NOTE_COLOR.error } : {}) }}
          />
          {goalMissing && <p id="mmc-auto-goal-error" className="text-[11px] leading-4" style={{ color: NOTE_COLOR.error }}>{t("setup.goalMissing")}</p>}
          <textarea
            value={rules}
            rows={2}
            onChange={(event) => setRules(event.target.value)}
            maxLength={MEETING_LIMITS.maxRulesChars}
            placeholder={t("setup.rulesExample")}
            aria-label={t("setup.rules")}
            className={STEP_TEXT_CLASS}
            style={{ color: "var(--chat-text)", caretColor: "var(--chat-accent)" }}
          />
          {/* relative: 간사 모델 목록이 이 줄 폭 안에 놓인다. */}
          <div className="relative flex min-w-0 items-center gap-2">
            <span className={`${LABEL_CLASS} shrink-0`} style={{ color: "var(--chat-text-secondary)" }} aria-hidden="true">{t("meeting.facilitator")}</span>
            <SeatModelPicker
              targets={targets}
              value={facilitator}
              onChange={setFacilitator}
              prefs={prefs}
              onOpenModels={onOpenModels}
              label={t("meeting.facilitator")}
              className="flex-1 sm:max-w-48 sm:flex-none sm:basis-48"
            />
          </div>
        </div>
      )}

      {!pipeline && (
      <div className="flex min-w-0 flex-col gap-2">
        <h2 className={`${LABEL_CLASS} flex items-center gap-1`} style={{ color: "var(--chat-text-secondary)" }}>
          <Users size={12} aria-hidden="true" />
          {t("seats.participants")}
          <span className="font-normal tabular-nums" style={{ color: "var(--chat-text-muted)" }}>{seats.length}/{MEETING_LIMITS.maxSeats}</span>
        </h2>
        {/* 좁은 화면에서는 한 자리가 두 줄이라, 자리 사이를 줄 사이보다 넓게 띄워 묶음이 보이게 한다. */}
        <ul className="flex min-w-0 flex-col gap-3 sm:gap-2">
          {seats.map((seat, index) => {
            const order = t("setup.participantNo", { n: index + 1 });
            return (
              <li
                key={seat.key}
                className="relative grid min-w-0 grid-cols-[minmax(0,2fr)_minmax(0,3fr)_auto] items-center gap-1 sm:grid-cols-[minmax(0,12rem)_minmax(0,7rem)_minmax(0,1fr)_auto] sm:gap-2"
              >
                <SeatModelPicker
                  targets={targets}
                  value={seat}
                  onChange={(next) => setSeatModel(seat.key, next)}
                  prefs={prefs}
                  onOpenModels={onOpenModels}
                  label={order}
                  className="col-span-2 sm:col-span-1"
                />
                <input
                  value={seat.name ?? ""}
                  onChange={(event) => patchSeat(seat.key, { name: event.target.value })}
                  maxLength={MEETING_LIMITS.maxNameChars}
                  placeholder={t("setup.name")}
                  aria-label={t("setup.nameOf", { order })}
                  className={`${FIELD_CLASS} col-start-1 row-start-2 sm:col-start-auto sm:row-start-auto`}
                  style={{ color: "var(--chat-text)" }}
                />
                <input
                  value={seat.role ?? ""}
                  onChange={(event) => patchSeat(seat.key, { role: event.target.value })}
                  maxLength={MEETING_LIMITS.maxRoleChars}
                  placeholder={t("setup.role")}
                  aria-label={t("setup.roleOf", { order })}
                  className={`${FIELD_CLASS} col-span-2 col-start-2 row-start-2 sm:col-span-1 sm:col-start-auto sm:row-start-auto`}
                  style={{ color: "var(--chat-text)" }}
                />
                <button
                  type="button"
                  onClick={() => removeSeat(seat.key)}
                  disabled={seats.length <= MEETING_LIMITS.minSeats}
                  className={`${ICON_BUTTON} col-start-3 row-start-1 sm:col-start-auto sm:row-start-auto`}
                  style={{ color: "var(--chat-text-muted)" }}
                  aria-label={t("setup.removeOf", { name: order })}
                  title={t("setup.remove")}
                >
                  <X size={12} aria-hidden="true" />
                </button>
              </li>
            );
          })}
        </ul>
        <div role="group" aria-label={t("setup.addParticipant")} className="flex min-w-0 flex-wrap items-center gap-1">
          <span className="inline-flex items-center gap-1 pr-1 text-[11px] font-semibold" style={{ color: "var(--chat-text-secondary)" }}>
            <Plus size={12} aria-hidden="true" />
            {t("seats.participants")}
          </span>
          {targets.map((target) => {
            const targetName = target.label;
            return (
              <button
                key={target.id}
                type="button"
                onClick={() => addSeat(target)}
                disabled={!target.available || full}
                aria-label={t("setup.addParticipantOf", { name: targetName })}
                title={!target.available ? `${targetName}: ${target.reason ?? t("target.unavailable")}` : full ? t("setup.participantsMax", { max: MEETING_LIMITS.maxSeats }) : t("setup.addOf", { name: targetName })}
                className={PILL_CLASS}
                style={{ borderColor: "var(--chat-border)", color: "var(--chat-text-secondary)" }}
              >
                <TargetLogo target={target.id} name={target.label} size={14} className={target.available ? "" : "opacity-60 grayscale"} />
                <span className="max-w-[14ch] truncate">{naming.short(target.id)}</span>
              </button>
            );
          })}
        </div>
        {unavailable.length > 0 && (
          <p className="break-words text-[10px] leading-4 [overflow-wrap:anywhere]" style={{ color: "var(--chat-text-muted)" }}>
            {unavailable.map((target) => `${target.label}: ${target.reason ?? t("target.unavailable")}`).join(" · ")}
          </p>
        )}
      </div>
      )}

      {autoOn && execute && (
        <section aria-label={t("team.workers")} className="flex min-w-0 flex-col gap-2 border-t pt-4" style={{ borderColor: "var(--chat-border)" }}>
          <h2 className={LABEL_CLASS}>{t("team.workers")} · {workers.length}/{MEETING_LIMITS.maxSeats}</h2>
          <p className="text-xs leading-5" style={{ color: "var(--chat-text-secondary)" }}>{t("team.workerGuide")}</p>
          {workers.map((worker, i) => {
            const label = t("team.roleNo", { n: i + 1 });
            return (
              <div key={worker.key} className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-1 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]">
                <SeatModelPicker targets={targets} value={worker} prefs={prefs} onOpenModels={onOpenModels} label={label}
                  onChange={next => setWorkers(rows => rows.map(w => w.key === worker.key ? withModel(w, next) : w))} />
                <input className={FIELD_CLASS + " col-span-2 row-start-2 sm:col-span-1 sm:row-auto"} aria-label={label + " · " + t("setup.role")}
                  value={worker.role ?? ""} maxLength={MEETING_LIMITS.maxRoleChars} placeholder={t("team.workerRole")}
                  onChange={event => { const role = event.target.value; setWorkers(rows => rows.map(w => w.key === worker.key ? { ...w, role } : w)); }} />
                <button type="button" className={ICON_BUTTON} aria-label={t("setup.removeOf", { name: label })}
                  onClick={() => setWorkers(rows => rows.filter(w => w.key !== worker.key))}><X size={14} /></button>
              </div>
            );
          })}
          <div className="flex min-w-0 flex-wrap gap-1">
            {targets.filter(target => target.available).map(target => (
              <button key={target.id} type="button" className={ICON_BUTTON + " gap-1 px-2 text-xs"} disabled={starting || workers.length >= MEETING_LIMITS.maxSeats}
                onClick={() => { const row = withKey({ target: target.id, ...sanitizePreference(target, prefs[target.id]) }); setWorkers(rows => [...rows, row]); }}>
                <Plus size={12} /> {target.label}
              </button>
            ))}
          </div>
        </section>
      )}

      {errorText && <p role="alert" className="break-words text-xs leading-5 [overflow-wrap:anywhere]" style={{ color: "var(--chat-warn)" }}>{errorText}</p>}

      <div className="flex min-w-0 justify-end">
        <button
          type="button"
          onClick={start}
          disabled={!canStart}
          className="inline-flex min-h-11 items-center gap-1 rounded-md px-4 text-xs font-semibold transition-[filter,opacity] duration-150 hover:brightness-110 active:opacity-70 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--chat-focus)] disabled:opacity-40 sm:min-h-9"
          style={{ background: "var(--chat-accent)", color: "var(--chat-bg)" }}
        >
          {starting ? <Loader2 size={14} aria-hidden="true" className="motion-safe:animate-spin" /> : pipeline ? <Workflow size={14} aria-hidden="true" /> : autoOn ? <Bot size={14} aria-hidden="true" /> : <Users size={14} aria-hidden="true" />}
          {starting ? t("setup.opening") : t("setup.open")}
        </button>
      </div>
    </section>
  );
}
