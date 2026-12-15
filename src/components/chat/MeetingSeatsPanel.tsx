"use client";

import { useEffect, useRef, useState } from "react";
import { ArrowDown, ArrowLeft, ArrowUp, ChevronRight, Columns3, ListOrdered, Plus, SlidersHorizontal, UserMinus, X } from "lucide-react";
import { MEETING_LIMITS, type ChatMeeting, type ChatTargetId, type ChatTargetInfo, type MeetingSeat, type MeetingSpeak } from "@/lib/chat/types";
import { isPipelineMeeting, meetingSpeakToggle, movedSeatOrder, sanitizePreference, type TargetPreference } from "@/lib/chat/clientState";
import { TargetRadios } from "./MeetingSetup";
import { ModelPopover, SOFT_ACCENT_BORDER } from "./TargetPicker";
import { ICON_BUTTON, TargetLogo, pickDetail, useTargetNames, type PickDetail } from "./agentVisual";
import { t } from "@/lib/chat/i18n";

export interface SeatModelChoice {
  target: ChatTargetId;
  model?: string;
  effort?: string;
}

/** 순서 단추 자리만큼 비워 두는 칸 — 순서 단추가 없는 줄(간사·단계)도 모델 칸이 같은 자리에 선다. */
const SLOT = "inline-block min-w-11 shrink-0 sm:min-w-7";

/**
 * 발언 방식 토글. 글자 없는 단추 하나: 차례로(번호 목록 그림) ↔ 동시에(나란한 칸 그림, 강조색).
 * 누르면 다음에 시작하는 차례부터 바뀐다(지금 도는 차례는 그대로). 잠긴 동안에는 지금 값을 보이기만 한다.
 */
export function SpeakToggle({ meeting, onChange, className = "" }: { meeting: ChatMeeting; onChange: (mode: MeetingSpeak) => void; className?: string }) {
  const toggle = meetingSpeakToggle(meeting);
  if (!toggle) return null;
  const parallel = toggle.mode === "parallel";
  const label = t("speak.label", { mode: parallel ? t("speak.parallel") : t("speak.sequential") });
  return (
    <button
      type="button"
      aria-pressed={parallel}
      aria-label={label}
      title={label}
      data-speak={toggle.mode}
      disabled={toggle.locked}
      onClick={() => onChange(parallel ? "sequential" : "parallel")}
      className={`${ICON_BUTTON} self-center disabled:cursor-not-allowed ${className}`}
      style={{ color: parallel ? "var(--chat-accent)" : "var(--chat-text-secondary)", background: parallel ? "var(--chat-accent-soft)" : undefined }}
    >
      {parallel ? <Columns3 size={16} aria-hidden="true" /> : <ListOrdered size={16} aria-hidden="true" />}
    </button>
  );
}

/**
 * 회의 중에 참석자 순서와 자리의 대상·모델·강도를 바꾸는 패널. 자리 줄 끝의 작은 단추로 연다.
 * 640px 이상은 자리 줄 아래에 뜨고, 그보다 좁으면 화면 아래에서 올라오는 시트다. Esc·바깥 누름으로 닫는다.
 * 줄마다: 배지·이름 / 위·아래 / 모델 / 켜짐·쉼. 간사 자리와 단계 진행에는 순서 단추가 없다.
 * 모델 칸을 누르면 같은 패널 안에서 그 자리의 대상·모델 목록으로 바뀐다(패널 위에 또 띄우지 않는다).
 * 바꾼 것은 곧바로 보낸다 — 화면은 먼저 바뀌고, 서버가 거절하면 되돌아가며 이유가 아래 입력 줄 알림에 나온다.
 * onSpeak 를 주면 좁은 화면(640px 미만)에서만 패널 맨 위 줄에 발언 방식 토글을 둔다 — 자리가 많아 자리 줄 끝에 둘 자리가 없을 때 쓴다.
 */
export function MeetingSeatsButton({
  meeting,
  targets,
  prefs,
  onOpenModels,
  onReorder,
  onSeatModel,
  onAddSeat,
  onRemoveSeat,
  onAddStep,
  onToggleSeat,
  pendingSeats,
  onSpeak,
}: {
  meeting: ChatMeeting;
  targets: ChatTargetInfo[];
  /** 보통 대화에서 대상별로 기억한 모델·강도. 대상을 바꿀 때 처음 값으로 쓴다. */
  prefs: Partial<Record<ChatTargetId, TargetPreference>>;
  onOpenModels?: (id: ChatTargetId) => void;
  /** 참석자 자리 전부를 새 순서로. */
  onReorder: (seatIds: string[]) => void;
  onSeatModel: (seatId: string, choice: SeatModelChoice) => void;
  /** 참석자를 더한다. 주지 않으면(단계 진행) 더하기 단추가 없다. */
  onAddSeat?: (choice: SeatModelChoice) => void;
  onRemoveSeat?: (seatId: string) => void;
  onAddStep?: (choice: SeatModelChoice & { role: string; index: number }) => void;
  onToggleSeat?: (seatId: string, active: boolean) => void;
  pendingSeats?: ReadonlySet<string>;
  /** 좁은 화면에서 패널 맨 위 줄에 둘 발언 방식 토글. 없으면 그리지 않는다. */
  onSpeak?: (mode: MeetingSpeak) => void;
}) {
  const naming = useTargetNames();
  const pipeline = isPipelineMeeting(meeting);
  const title = pipeline ? t("seats.title.pipeline") : t("seats.title.meeting");
  const [open, setOpen] = useState(false);
  // 모델을 고르는 중인 자리. 없으면 자리 목록.
  const [editing, setEditing] = useState<string | null>(null);
  // 더할 참석자를 고르는 중.
  const [adding, setAdding] = useState(false);
  const [newTarget, setNewTarget] = useState<ChatTargetId | null>(null);
  const [newPref, setNewPref] = useState<TargetPreference>({});
  const [newRole, setNewRole] = useState("");
  const [newIndex, setNewIndex] = useState<number | null>(null);
  const activeIndex = meeting.next ? meeting.seats.findIndex((s) => s.id === meeting.next?.seatId) : -1;
  const firstIndex = meeting.state === "ready" ? 0 : activeIndex < 0 ? meeting.seats.length : activeIndex + (meeting.state === "running" ? 1 : 0);
  const canAdd = meeting.seats.length < MEETING_LIMITS.maxSeats && (pipeline ? !!onAddStep && meeting.state !== "done" : !!onAddSeat);
  const wrapRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  // 줄이 자리를 바꾼 뒤, 목록으로 돌아온 뒤에 초점을 돌려놓을 단추(data-seat-control 값, 앞의 것부터 시도). n 은 요청 번호 — 한 번만 옮긴다.
  const [focusWant, setFocusWant] = useState<{ keys: string[]; n: number } | null>(null);
  const focusDoneRef = useRef(0);
  const wantFocus = (keys: string[]) => setFocusWant((current) => ({ keys, n: (current?.n ?? 0) + 1 }));
  const editingRef = useRef<string | null>(null);
  useEffect(() => { editingRef.current = editing; }, [editing]);

  const close = (returnFocus: boolean) => {
    setOpen(false);
    setEditing(null);
    setAdding(false);
    if (returnFocus) buttonRef.current?.focus();
  };

  useEffect(() => {
    if (!open) return;
    panelRef.current?.focus();
    const onPointer = (event: PointerEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(event.target as Node)) {
        setOpen(false);
        setEditing(null);
      }
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (editingRef.current) {
        // 모델 목록에서는 자리 목록으로 돌아가고, 그 자리의 모델 칸에 초점을 둔다.
        const seatId = editingRef.current;
        setFocusWant((current) => ({ keys: [`${seatId}:model`], n: (current?.n ?? 0) + 1 }));
        setEditing(null);
      } else {
        setOpen(false);
        buttonRef.current?.focus();
      }
    };
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const order = meeting.seats.map((seat) => seat.id).join(" ");
  useEffect(() => {
    if (!focusWant || editing || focusDoneRef.current === focusWant.n) return;
    focusDoneRef.current = focusWant.n;
    for (const key of focusWant.keys) {
      const el = panelRef.current?.querySelector<HTMLButtonElement>(`[data-seat-control="${CSS.escape(key)}"]`);
      if (el && !el.disabled) {
        el.focus();
        return;
      }
    }
  }, [order, editing, focusWant]);

  const backToList = (seatId: string) => {
    wantFocus([`${seatId}:model`]);
    setEditing(null);
  };

  const move = (seatId: string, delta: -1 | 1) => {
    const next = movedSeatOrder(meeting, seatId, delta);
    if (!next) return;
    // 끝까지 가서 그 단추가 잠기면 반대쪽 단추로 초점을 옮긴다.
    wantFocus(delta < 0 ? [`${seatId}:up`, `${seatId}:down`] : [`${seatId}:down`, `${seatId}:up`]);
    onReorder(next);
  };

  const facilitatorSeat = meeting.facilitator.type === "seat" ? meeting.facilitator.seat : null;
  const infoOf = (seat: MeetingSeat): ChatTargetInfo =>
    targets.find((target) => target.id === seat.target) ?? { id: seat.target, label: seat.targetLabel ?? naming.label(seat.target), available: false };
  // 그 자리가 보낼 모델 · 생각 수준 · context length.
  const detailOf = (seat: MeetingSeat): PickDetail => pickDetail(infoOf(seat), { model: seat.model, effort: seat.effort });

  const editingSeat = editing ? (facilitatorSeat?.id === editing ? facilitatorSeat : meeting.seats.find((seat) => seat.id === editing)) ?? null : null;
  const failedSeat = meeting.state === "error" && meeting.next ? (meeting.seats.find((seat) => seat.id === meeting.next?.seatId) ?? (facilitatorSeat?.id === meeting.next.seatId ? facilitatorSeat : null)) : null;

  const row = (seat: MeetingSeat, index: number, facilitator: boolean) => {
    const off = seat.off === true;
    const pending = pendingSeats?.has(seat.id) ?? false;
    const targetName = seat.targetLabel ?? naming.label(seat.target);
    const detail = detailOf(seat);
    const shown = facilitator ? t("meeting.facilitator.seat", { name: seat.name }) : pipeline ? `${index + 1}. ${seat.name}` : seat.name;
    return (
      <li key={seat.id} className="flex min-w-0 items-center gap-1">
        <TargetLogo target={seat.target} name={seat.targetLabel} size={16} className={`shrink-0 transition-opacity duration-150 ${off ? "opacity-40" : ""}`} />
        <span className={`min-w-0 flex-1 truncate text-xs font-medium transition-opacity duration-150 ${off ? "opacity-50" : ""}`} title={seat.role ? `${shown} · ${seat.role}` : shown}>{shown}</span>
        {!pipeline && (facilitator ? (
          <>
            <span className={SLOT} aria-hidden="true" />
            <span className={SLOT} aria-hidden="true" />
          </>
        ) : (
          <>
            <button type="button" data-seat-control={`${seat.id}:up`} onClick={() => move(seat.id, -1)} disabled={index === 0} className={ICON_BUTTON} style={{ color: "var(--chat-text-secondary)" }} aria-label={t("seat.moveUpOf", { name: seat.name })} title={t("seat.moveUp")}>
              <ArrowUp size={14} aria-hidden="true" />
            </button>
            <button type="button" data-seat-control={`${seat.id}:down`} onClick={() => move(seat.id, 1)} disabled={index === meeting.seats.length - 1} className={ICON_BUTTON} style={{ color: "var(--chat-text-secondary)" }} aria-label={t("seat.moveDownOf", { name: seat.name })} title={t("seat.moveDown")}>
              <ArrowDown size={14} aria-hidden="true" />
            </button>
          </>
        ))}
        <button
          type="button"
          data-seat-control={`${seat.id}:model`}
          onClick={() => {
            setEditing(seat.id);
            onOpenModels?.(seat.target);
          }}
          className="inline-flex min-h-11 w-[36%] min-w-0 shrink-0 items-center gap-1 rounded-md px-2 text-left text-[11px] transition-colors duration-150 hover:bg-[var(--chat-surface-muted)] active:opacity-70 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[var(--chat-focus)] sm:min-h-7 sm:w-40"
          style={{ color: "var(--chat-text-secondary)" }}
          aria-label={t("seat.modelChange", { name: seat.name, target: targetName, detail: detail.text })}
          title={`${t("seat.changeTarget")} · ${targetName} · ${detail.text}`}
        >
          <span className="min-w-0 flex-1 truncate">{detail.main}</span>
          {detail.context && <span className="shrink-0 tabular-nums" style={{ color: "var(--chat-text-muted)" }} data-role="seat-context">{detail.context}</span>}
          <ChevronRight size={12} aria-hidden="true" className="shrink-0" style={{ color: "var(--chat-text-muted)" }} />
        </button>
        {(facilitator && !meeting.auto) || !onToggleSeat ? (
          <span className={SLOT} aria-hidden="true" />
        ) : (
          <button
            type="button"
            role="switch"
            aria-checked={!off}
            aria-label={t(off ? "seat.offOf" : "seat.onOf", { name: shown })}
            aria-busy={pending || undefined}
            disabled={pending}
            title={off ? t("seat.off") : t("seat.on")}
            onClick={() => onToggleSeat(seat.id, off)}
            className={`${ICON_BUTTON} disabled:cursor-progress`}
          >
            <span aria-hidden="true" className="relative inline-flex h-4 w-7 rounded-full transition-colors duration-150" style={{ background: off ? "var(--chat-border)" : "var(--chat-accent)" }}>
              <span className={`absolute top-0.5 h-3 w-3 rounded-full transition-transform duration-150 ${off ? "translate-x-0.5" : "translate-x-3.5"}`} style={{ background: "var(--chat-surface)" }} />
            </span>
          </button>
        )}
        {!pipeline && !facilitator && onRemoveSeat && <button type="button" onClick={() => onRemoveSeat(seat.id)} className={ICON_BUTTON} style={{ color: "var(--chat-text-secondary)" }} aria-label={t("seat.remove", { name: seat.name })} title={t("seat.remove", { name: seat.name })}><UserMinus size={14} aria-hidden="true" /></button>}
      </li>
    );
  };

  const editor = (seat: MeetingSeat) => {
    const info = infoOf(seat);
    const pref = sanitizePreference(info, { model: seat.model, effort: seat.effort });
    const reason = info.available ? null : info.reason ?? t("target.unavailable");
    const pickTarget = (id: ChatTargetId) => {
      const next = targets.find((target) => target.id === id);
      if (!next?.available || id === seat.target) return;
      onSeatModel(seat.id, { target: id, ...sanitizePreference(next, prefs[id]) });
      onOpenModels?.(id);
    };
    return (
      <div className="min-h-0 min-w-0 overflow-y-auto">
        <ModelPopover
          key={`${seat.id}:${info.id}`}
          target={info}
          pref={pref}
          onChange={(next) => onSeatModel(seat.id, { target: info.id, ...next })}
          onClose={() => backToList(seat.id)}
          left={0}
          placement="inline"
          header={<TargetRadios targets={targets} value={info.id} name={info.label} reason={reason} onPick={pickTarget} />}
        />
      </div>
    );
  };

  return (
    // display:contents — 단추는 자리 줄 끝에 그대로 놓이고, 바깥 누름 판정만 단추와 패널을 한데 묶는다.
    <div ref={wrapRef} className="contents">
      {failedSeat && <button type="button" onClick={() => { setOpen(true); setEditing(failedSeat.id); onOpenModels?.(failedSeat.target); }} className="inline-flex min-h-11 min-w-0 max-w-32 items-center gap-1 rounded-md px-2 text-left text-[11px] font-semibold transition-colors hover:bg-[var(--chat-surface-muted)] active:opacity-70 focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--chat-focus)]" style={{ color: "var(--chat-accent)" }}><span className="truncate">{failedSeat.name}: {t("seat.changeTarget")}</span></button>}
      <button
        ref={buttonRef}
        type="button"
        onClick={() => (open ? close(false) : setOpen(true))}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={title}
        title={title}
        className={`${ICON_BUTTON} self-center`}
        style={{ color: open ? "var(--chat-accent)" : "var(--chat-text-secondary)", background: open ? "var(--chat-accent-soft)" : undefined }}
      >
        <SlidersHorizontal size={16} aria-hidden="true" />
      </button>
      {open && (
        <>
          {/* 좁은 화면의 시트 뒤를 가린다. 누르면 닫힌다. */}
          <div aria-hidden="true" onClick={() => close(false)} className="fixed inset-0 z-40 sm:hidden" style={{ background: "color-mix(in srgb, var(--chat-text) 28%, transparent)" }} />
          <div
            ref={panelRef}
            role="dialog"
            aria-label={title}
            tabIndex={-1}
            className="fixed left-[env(safe-area-inset-left)] right-[env(safe-area-inset-right)] bottom-0 z-50 flex max-h-[75dvh] min-w-0 flex-col gap-1 rounded-t-xl border-t px-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] pt-1 shadow-[var(--chat-shadow)] focus:outline-none sm:absolute sm:inset-x-auto sm:bottom-auto sm:right-3 sm:top-full sm:z-40 sm:mt-1 sm:max-h-[min(70vh,28rem)] sm:w-[min(26rem,calc(100%-1.5rem))] sm:rounded-lg sm:border sm:pb-2 md:right-5"
            style={{ borderColor: editingSeat ? SOFT_ACCENT_BORDER : "var(--chat-border)", background: "var(--chat-surface)", color: "var(--chat-text)" }}
          >
            <div className="flex min-w-0 shrink-0 items-center gap-1">
              {editingSeat ? (
                <>
                  <button type="button" onClick={() => backToList(editingSeat.id)} className={ICON_BUTTON} style={{ color: "var(--chat-text-secondary)" }} aria-label={t("seats.back")} title={t("seats.back")}>
                    <ArrowLeft size={14} aria-hidden="true" />
                  </button>
                  <TargetLogo target={editingSeat.target} name={editingSeat.targetLabel} size={16} className="shrink-0" />
                  <strong className="min-w-0 flex-1 truncate text-xs font-semibold">{t("seat.changeTarget")} · {editingSeat.id === facilitatorSeat?.id ? t("meeting.facilitator.seat", { name: editingSeat.name }) : editingSeat.name}</strong>
                </>
              ) : (
                <>
                  {adding && (
                    <button type="button" onClick={() => setAdding(false)} className={ICON_BUTTON} style={{ color: "var(--chat-text-secondary)" }} aria-label={t("seats.back")} title={t("seats.back")}>
                      <ArrowLeft size={14} aria-hidden="true" />
                    </button>
                  )}
                  <strong className="min-w-0 flex-1 truncate pl-1 text-xs font-semibold">{adding ? t(pipeline ? "setup.addStep" : "seat.addPick") : pipeline ? t("seats.steps") : t("seats.participants")}</strong>
                  {!adding && onSpeak && <SpeakToggle meeting={meeting} onChange={onSpeak} className="sm:hidden" />}
                  {!adding && canAdd && (
                    <button type="button" onClick={() => setAdding(true)} className={ICON_BUTTON} style={{ color: "var(--chat-accent)" }} aria-label={t(pipeline ? "setup.addStep" : "seat.add")} title={t(pipeline ? "setup.addStep" : "seat.add")} data-role="seat-add">
                      <Plus size={14} aria-hidden="true" />
                    </button>
                  )}
                </>
              )}
              <button type="button" onClick={() => close(true)} className={ICON_BUTTON} style={{ color: "var(--chat-text-secondary)" }} aria-label={t("common.close")} title={t("common.close")}>
                <X size={14} aria-hidden="true" />
              </button>
            </div>
            {editingSeat ? editor(editingSeat) : adding && pipeline && onAddStep ? (
              <div className="flex min-h-0 min-w-0 flex-col gap-2 overflow-y-auto p-2">
                <TargetRadios targets={targets} value={newTarget ?? "" as ChatTargetId} name={targets.find((target) => target.id === newTarget)?.label ?? t("setup.target")} reason={null} onPick={(id) => { const target = targets.find((item) => item.id === id); if (target) { setNewTarget(id); setNewPref(sanitizePreference(target, prefs[id])); onOpenModels?.(id); } }} />
                {newTarget && targets.find((target) => target.id === newTarget) && <ModelPopover key={newTarget} target={targets.find((target) => target.id === newTarget)!} pref={newPref} onChange={setNewPref} onClose={() => {}} left={0} placement="inline" />}
                <label className="flex flex-col gap-1 text-xs">{t("setup.work")}<input value={newRole} onChange={(event) => setNewRole(event.target.value)} maxLength={MEETING_LIMITS.maxRoleChars} className="min-h-11 rounded-md border bg-transparent px-2 text-base" style={{ borderColor: "var(--chat-border)" }} /></label>
                <label className="flex flex-col gap-1 text-xs">{t("step.position")}<select value={newIndex ?? firstIndex} onChange={(event) => setNewIndex(Number(event.target.value))} className="min-h-11 rounded-md border bg-transparent px-2 text-base" style={{ borderColor: "var(--chat-border)" }}>{Array.from({ length: meeting.seats.length - firstIndex + 1 }, (_, i) => firstIndex + i).map((index) => <option key={index} value={index}>{t("step.insertAt", { n: index + 1 })}</option>)}</select></label>
                <button type="button" disabled={!newTarget || !newRole.trim()} onClick={() => { if (!newTarget) return; onAddStep({ target: newTarget, ...newPref, role: newRole.trim(), index: newIndex ?? firstIndex }); setAdding(false); setNewRole(""); setNewIndex(null); }} className="min-h-11 rounded-md px-2 text-xs font-semibold disabled:opacity-40" style={{ background: "var(--chat-accent-soft)", color: "var(--chat-accent)" }}>{t("setup.addStep")}</button>
              </div>
            ) : adding && onAddSeat ? (
              <ul className="flex min-h-0 min-w-0 flex-col overflow-y-auto" aria-label={t("seat.addPick")}>
                {targets.filter((target) => target.available).map((target) => (
                  <li key={target.id}>
                    <button
                      type="button"
                      data-role="seat-add-target"
                      onClick={() => {
                        onAddSeat({ target: target.id, ...sanitizePreference(target, prefs[target.id]) });
                        setAdding(false);
                      }}
                      className="flex min-h-11 w-full min-w-0 items-center gap-2 rounded-md px-2 text-left text-xs transition-colors duration-150 hover:bg-[var(--chat-surface-muted)] active:opacity-70 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[var(--chat-focus)] sm:min-h-8"
                    >
                      <TargetLogo target={target.id} name={target.label} size={16} className="shrink-0" />
                      <span className="min-w-0 flex-1 truncate font-medium">{target.label}</span>
                      <span className="min-w-0 max-w-[45%] truncate text-[11px]" style={{ color: "var(--chat-text-muted)" }}>{pickDetail(target, sanitizePreference(target, prefs[target.id])).main}</span>
                    </button>
                  </li>
                ))}
              </ul>
            ) : (
              <ul className="flex min-h-0 min-w-0 flex-col overflow-y-auto" aria-label={pipeline ? t("seats.steps") : t("seats.participants")}>
                {meeting.seats.map((seat, index) => row(seat, index, false))}
                {facilitatorSeat && row(facilitatorSeat, meeting.seats.length, true)}
              </ul>
            )}
          </div>
        </>
      )}
    </div>
  );
}
