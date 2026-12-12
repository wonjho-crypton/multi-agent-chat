"use client";

import { useEffect, useRef, useState } from "react";
import { ArrowLeft, Check, ChevronRight, FilePen, Play, X } from "lucide-react";
import { canMakeFiles, meetingConcludeSeats, meetingOutputLabel, meetingWriterSeatId, sanitizePreference, type TargetPreference } from "@/lib/chat/clientState";
import { MEETING_LIMITS, MEETING_OUTPUTS, type ChatMeeting, type ChatTargetId, type ChatTargetInfo, type MeetingOutput, type MeetingWriterInput } from "@/lib/chat/types";
import { InputIconButton } from "./ComposerParts";
import { TargetRadios } from "./MeetingSetup";
import type { SeatModelChoice } from "./MeetingSeatsPanel";
import { ModelPopover, SOFT_ACCENT_BORDER } from "./TargetPicker";
import { ICON_BUTTON, TargetLogo, pickDetail, useTargetNames } from "./agentVisual";
import { t } from "@/lib/chat/i18n";

/** 작성자 고르기의 마지막 줄(회의에 없는 도구·모델)의 자리 id. 서버의 작성자 자리 id 와 같다(meetingPlan.ts WRITER_SEAT_ID). */
const OUTSIDE = "w";

const ROW_CLASS =
  "flex min-h-11 min-w-0 cursor-pointer items-center gap-2 rounded-md px-2 text-[11px] transition-colors duration-150 hover:bg-[var(--chat-surface-muted)] active:opacity-70 has-[input:focus-visible]:outline has-[input:focus-visible]:outline-2 has-[input:focus-visible]:outline-offset-[-2px] has-[input:focus-visible]:outline-[var(--chat-focus)] has-[input:disabled]:cursor-not-allowed has-[input:disabled]:opacity-50 sm:min-h-8";
const MARK_CLASS = "h-4 w-4 shrink-0 cursor-pointer accent-[var(--chat-accent)] outline-none disabled:cursor-not-allowed";

/** 회의에 없는 모델을 고를 때 쓰는 목록(참석자 패널과 같은 것). */
export interface WriterPicker {
  targets: ChatTargetInfo[];
  prefs: Partial<Record<ChatTargetId, TargetPreference>>;
  onOpenModels?: (id: ChatTargetId) => void;
}

export type WriterStartRequest = MeetingWriterInput & { outputs: MeetingOutput[]; note?: string };

/**
 * 작성 맡기기. 입력 줄의 깃발 단추를 누르면 입력 상자 위에 펼쳐진다: 누가(회의의 모든 자리 + 회의에 없는 모델) · 무엇을 · 추가 지시와 시작.
 * 처음 값은 이 회의에서 마지막으로 고른 작성자, 없으면 간사, 간사도 없으면 첫 자리다.
 * 워드·엑셀·PPT 는 명령줄 도구인 작성자만 만든다 — 모델 서비스를 고르면 그 칸이 잠기고 회의록만 맡긴다.
 * remember: 자동 회의가 도는 중이거나 시작하기 전 — 작성을 시작하지 않고 결론을 쓸 작성자만 정해 둔다(누가 고르기만 보인다).
 * Esc·바깥 누름으로 닫고 단추로 초점이 돌아간다(모델 목록이 펼쳐져 있으면 작성자 목록으로 돌아간다). 작성자는 방향키로 옮긴다(라디오).
 */
export function WriterButton({
  meeting,
  picker,
  remember,
  disabled,
  className = "",
  onStart,
  onRemember,
}: {
  meeting: ChatMeeting;
  picker: WriterPicker;
  remember: boolean;
  disabled: boolean;
  className?: string;
  onStart: (request: WriterStartRequest) => void;
  onRemember: (request: MeetingWriterInput) => void;
}) {
  const naming = useTargetNames();
  const [open, setOpen] = useState(false);
  const [picked, setPicked] = useState<string | null>(null);
  const [outside, setOutside] = useState<SeatModelChoice | null>(null);
  const [outputs, setOutputs] = useState<MeetingOutput[]>(["minutes"]);
  const [note, setNote] = useState("");
  // 회의 밖 모델을 고르는 중인지. 아니면 작성자 목록.
  const [editing, setEditing] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const editingRef = useRef(false);
  useEffect(() => { editingRef.current = editing; }, [editing]);
  const label = remember ? t("writer.remember") : t("writer.assign");

  const seats = meetingConcludeSeats(meeting);
  const facilitatorId = meeting.facilitator.type === "seat" ? meeting.facilitator.seat.id : null;
  const chosen = picked ?? meetingWriterSeatId(meeting);
  const remembered = meeting.writer?.seat;
  const firstTarget = picker.targets.find((target) => target.available) ?? picker.targets[0];
  const outsideValue: SeatModelChoice | null = outside
    ?? (remembered
      ? { target: remembered.target, model: remembered.model, effort: remembered.effort }
      : firstTarget ? { target: firstTarget.id, ...sanitizePreference(firstTarget, picker.prefs[firstTarget.id]) } : null);
  const outsideInfo: ChatTargetInfo | null = outsideValue
    ? picker.targets.find((target) => target.id === outsideValue.target) ?? { id: outsideValue.target, label: remembered?.targetLabel ?? naming.label(outsideValue.target), available: false }
    : null;
  const outsideReady = !!outsideInfo?.available;
  // 고른 작성자의 대상: 파일은 명령줄 도구만 만든다.
  const chosenTarget = chosen === OUTSIDE ? outsideValue?.target : seats.find((seat) => seat.id === chosen)?.target;
  const filesAllowed = !!chosenTarget && canMakeFiles(chosenTarget);
  const effective = filesAllowed ? outputs : outputs.filter((output) => output === "minutes");
  const canSubmit = !disabled && (remember || effective.length > 0) && (chosen !== OUTSIDE || outsideReady) && (chosen === OUTSIDE || seats.some((seat) => seat.id === chosen));

  const close = (returnFocus: boolean) => {
    setOpen(false);
    setEditing(false);
    if (returnFocus) buttonRef.current?.focus();
  };

  useEffect(() => {
    if (!open) return;
    const onPointer = (event: PointerEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(event.target as Node)) {
        setOpen(false);
        setEditing(false);
      }
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (editingRef.current) setEditing(false);
      else {
        setOpen(false);
        buttonRef.current?.focus();
      }
    };
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey);
    panelRef.current?.querySelector<HTMLInputElement>("input[type='radio']:checked")?.focus();
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const submit = () => {
    if (!canSubmit) return;
    const who: MeetingWriterInput = chosen === OUTSIDE && outsideValue
      ? { writer: { target: outsideValue.target, ...(outsideValue.model ? { model: outsideValue.model } : {}), ...(outsideValue.effort ? { effort: outsideValue.effort } : {}) } }
      : { seatId: chosen };
    close(true);
    if (remember) onRemember(who);
    else onStart({ ...who, outputs: effective, ...(note.trim() ? { note: note.trim() } : {}) });
  };
  const toggleOutput = (output: MeetingOutput) =>
    setOutputs((current) => MEETING_OUTPUTS.filter((item) => (item === output ? !current.includes(item) : current.includes(item))));
  const pickOutsideTarget = (id: ChatTargetId) => {
    const next = picker.targets.find((target) => target.id === id);
    if (!next?.available || id === outsideValue?.target) return;
    setOutside({ target: id, ...sanitizePreference(next, picker.prefs[id]) });
    setPicked(OUTSIDE);
    picker.onOpenModels?.(id);
  };
  const submitButton = (
    <button type="button" onClick={submit} disabled={!canSubmit} className={ICON_BUTTON} style={{ color: "var(--chat-accent)" }} aria-label={remember ? t("writer.set") : t("writer.start")} title={remember ? t("writer.set") : t("writer.start")}>
      {remember ? <Check size={16} aria-hidden="true" /> : <Play size={16} aria-hidden="true" fill="currentColor" />}
    </button>
  );
  const outsideDetail = outsideInfo && outsideValue ? pickDetail(outsideInfo, sanitizePreference(outsideInfo, outsideValue)) : null;
  const outsideReason = outsideInfo && !outsideInfo.available ? outsideInfo.reason ?? t("target.unavailable") : null;

  return (
    // display:contents — 단추는 입력 줄에 그대로 놓이고, 패널은 입력 상자 폭을 기준으로 그 위 오른쪽에 뜬다(좁은 화면에서도 밖으로 나가지 않는다).
    <div ref={wrapRef} className="contents">
      <InputIconButton ref={buttonRef} label={label} hint={t("hint.writer")} className={className} onClick={() => (open ? close(false) : setOpen(true))} disabled={disabled} aria-expanded={open} aria-haspopup="dialog">
        <FilePen size={18} aria-hidden="true" />
      </InputIconButton>
      {open && (
        <div
          ref={panelRef}
          role="dialog"
          aria-label={label}
          data-role="writer-panel"
          className="absolute bottom-full right-0 z-40 mb-1 flex max-h-[min(70dvh,32rem)] w-[min(22rem,100%)] min-w-0 flex-col gap-1 rounded-lg border p-1 shadow-[var(--chat-shadow)]"
          style={{ borderColor: editing ? SOFT_ACCENT_BORDER : "var(--chat-border)", background: "var(--chat-surface)", color: "var(--chat-text)" }}
        >
          <div className="flex min-w-0 shrink-0 items-center gap-1">
            {editing ? (
              <>
                <button type="button" onClick={() => setEditing(false)} className={ICON_BUTTON} style={{ color: "var(--chat-text-secondary)" }} aria-label={t("writer.back")} title={t("writer.back")}>
                  <ArrowLeft size={14} aria-hidden="true" />
                </button>
                <strong className="min-w-0 flex-1 truncate text-xs font-semibold">{t("writer.outside")}</strong>
              </>
            ) : (
              <>
                <strong className="min-w-0 flex-1 truncate pl-1 text-xs font-semibold">{label}</strong>
                {remember && submitButton}
              </>
            )}
            <button type="button" onClick={() => close(true)} className={ICON_BUTTON} style={{ color: "var(--chat-text-secondary)" }} aria-label={t("common.close")} title={t("common.close")}>
              <X size={14} aria-hidden="true" />
            </button>
          </div>
          {editing && outsideInfo && outsideValue ? (
            <div className="min-h-0 min-w-0 overflow-y-auto">
              <ModelPopover
                key={outsideInfo.id}
                target={outsideInfo}
                pref={sanitizePreference(outsideInfo, outsideValue)}
                onChange={(next) => { setOutside({ target: outsideInfo.id, ...next }); setPicked(OUTSIDE); }}
                onClose={() => setEditing(false)}
                left={0}
                placement="inline"
                header={<TargetRadios targets={picker.targets} value={outsideInfo.id} name={outsideInfo.label} reason={outsideReason} onPick={pickOutsideTarget} />}
              />
            </div>
          ) : (
            <>
              <div role="radiogroup" aria-label={t("writer.who")} className="flex min-h-0 min-w-0 flex-col overflow-y-auto">
                {seats.map((seat) => {
                  const detail = [seat.id === facilitatorId ? t("meeting.facilitator") : seat.role, seat.off ? t("seat.off") : null].filter(Boolean).join(" · ");
                  return (
                    <label key={seat.id} className={ROW_CLASS} title={[seat.name, seat.targetLabel ?? naming.label(seat.target), detail].filter(Boolean).join(" · ")}>
                      <input type="radio" name="meeting-writer" value={seat.id} checked={chosen === seat.id} onChange={() => setPicked(seat.id)} className={MARK_CLASS} />
                      <TargetLogo target={seat.target} name={seat.targetLabel} size={14} />
                      <span className="min-w-0 truncate font-semibold">{seat.name}</span>
                      {detail && <span className="min-w-0 flex-1 truncate text-[10px]" style={{ color: "var(--chat-text-muted)" }}>{detail}</span>}
                    </label>
                  );
                })}
                {outsideValue && outsideInfo && (
                  <div className="grid min-w-0 shrink-0 grid-cols-[auto_minmax(0,1fr)] items-center gap-x-1">
                    <label className={ROW_CLASS}>
                      <input type="radio" name="meeting-writer" value={OUTSIDE} checked={chosen === OUTSIDE} onChange={() => setPicked(OUTSIDE)} className={MARK_CLASS} />
                      <span className="whitespace-nowrap font-semibold">{t("writer.outside")}</span>
                    </label>
                    <button
                      type="button"
                      onClick={() => { setPicked(OUTSIDE); setEditing(true); picker.onOpenModels?.(outsideValue.target); }}
                      className="inline-flex min-h-11 min-w-0 items-center gap-1 rounded-md px-2 text-left text-[11px] transition-colors duration-150 hover:bg-[var(--chat-surface-muted)] active:opacity-70 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[var(--chat-focus)] sm:min-h-8"
                      style={{ color: "var(--chat-text-secondary)" }}
                      aria-label={t("seat.modelChange", { name: t("writer.outside"), target: outsideInfo.label, detail: outsideReason ?? outsideDetail?.text ?? "" })}
                      title={`${outsideInfo.label} · ${outsideReason ?? outsideDetail?.text ?? ""}`}
                    >
                      <TargetLogo target={outsideValue.target} name={outsideInfo.label} size={14} className={outsideReason ? "opacity-60 grayscale" : ""} />
                      <span className="min-w-0 flex-1 truncate" style={{ color: outsideReason ? "var(--chat-warn)" : undefined }}>{outsideReason ?? outsideDetail?.main ?? outsideInfo.label}</span>
                      <ChevronRight size={12} aria-hidden="true" className="shrink-0" style={{ color: "var(--chat-text-muted)" }} />
                    </button>
                  </div>
                )}
              </div>
              {!remember && (
                <div role="group" aria-label={t("writer.what")} className="grid min-w-0 shrink-0 grid-cols-4 border-t pt-1" style={{ borderColor: "var(--chat-border)" }}>
                  {MEETING_OUTPUTS.map((output) => {
                    const locked = output !== "minutes" && !filesAllowed;
                    const name = meetingOutputLabel(output);
                    return (
                      <label key={output} className={`${ROW_CLASS} gap-1.5 px-1.5`} title={locked ? t("writer.filesNeedTool", { what: name }) : name}>
                        <input type="checkbox" checked={effective.includes(output)} disabled={locked} onChange={() => toggleOutput(output)} className={MARK_CLASS} />
                        <span className="min-w-0 truncate whitespace-nowrap">{name}</span>
                      </label>
                    );
                  })}
                </div>
              )}
              {!remember && (
                <div className="flex min-w-0 shrink-0 items-end gap-1">
                  <label className="sr-only" htmlFor="meeting-writer-note">{t("field.writeNote")}</label>
                  <textarea
                    id="meeting-writer-note"
                    value={note}
                    rows={2}
                    maxLength={MEETING_LIMITS.maxWriteNoteChars}
                    onChange={(event) => setNote(event.target.value)}
                    placeholder={t("field.writeNote")}
                    className="min-h-11 min-w-0 flex-1 resize-none rounded-md bg-[var(--chat-bg)] px-2 py-1 text-[16px] leading-5 transition-colors duration-150 placeholder:text-[var(--chat-text-muted)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-[-1px] focus-visible:outline-[var(--chat-focus)] md:text-xs"
                    style={{ color: "var(--chat-text)", caretColor: "var(--chat-accent)" }}
                  />
                  {submitButton}
                </div>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}
