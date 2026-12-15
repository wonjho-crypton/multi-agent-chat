import { teamSeat } from "./teamRelay.ts";
import {
  isServiceId,
  targetLabel,
  type ChatCarryInfo,
  type ChatMeeting,
  type ChatRunMeta,
  type MeetingAuto,
  type MeetingFacilitator,
  type MeetingMode,
  type MeetingOutput,
  type MeetingPart,
  type MeetingSeat,
  type MeetingSpeak,
  type MeetingState,
  type MeetingWriter,
} from "./types.ts";
import { currentLanguage, messageMap, t, withLanguage } from "./i18n/index.ts";

/**
 * 회의실의 차례 계산과 발언 요청문. DB·프로세스를 모르는 순수 함수만 둔다(시험하기 쉽게).
 *
 * 차례: 바퀴마다 참석자가 앉은 순서대로 한 번씩 말한다. 누가 이번 바퀴를 지났는지는 자리 번호가 아니라 자리 id 로 적어 둔다(passed) —
 * 진행 중에 앉은 순서를 바꿔도 이미 말한 자리가 다시 말하거나 아직 말하지 않은 자리가 빠지지 않는다. 바퀴가 끝나면
 *  - 모델 간사: 정리(마지막 바퀴면 결론)를 말하고 다음 바퀴로.
 *  - 사용자 간사: 멈추고 기다린다(마지막 바퀴면 끝).
 *  - 간사 없음: 바로 다음 바퀴로.
 * 발언은 매번 새 세션으로 보낸다 — 같은 모델이 두 자리에 앉아도 기억이 섞이지 않게,
 * 필요한 맥락(주제·참석자·지금까지의 발언)을 요청문에 전부 넣는다.
 *
 * 발언 방식: 차례마다 "차례로"(위와 같다) 또는 "동시에"(그 차례에 말할 자리가 한꺼번에 답한다 — settleSteps 가 여러 발언을 돌려준다).
 * 방식은 그 차례의 첫 발언을 시작할 때 굳힌다(roundPlan) — 도중에 바꿔도 지금 차례는 그대로 끝난다.
 * 자동 회의(auto.on): 모델 간사가 먼저 열고(open), 바퀴마다 정리하면서 다음을 정한다(계속·결론). 결정은 답 끝의 json 덩어리로 받는다.
 */

export const FACILITATOR_SEAT_ID = "f";
/** 회의에 앉지 않고 작성만 맡은 모델의 자리 id(간사 "f" 와 같은 방식 — seats 에는 넣지 않는다). */
export const WRITER_SEAT_ID = "w";

export interface MeetingStep {
  seatId: string;
  part: MeetingPart;
  round: number;
  /** 동시 차례의 발언(settleSteps 만 붙인다). */
  parallel?: boolean;
  /** 동시 차례에서 발언록에 놓이는 순서(0부터). */
  slot?: number;
}

/** DB 에 저장하는 회의 상태. 화면에는 publicMeeting 으로 줄여 보낸다. */
export interface StoredMeeting {
  team?: ChatMeeting["team"];
  /** Only unfinished seats restart. Keep the current instruction separate from later queued questions. */
  replacing?: string[];
  revisionTurns?: number[];
  activeSeq?: number;
  followUps?: { seq: number; speak?: MeetingSpeak }[];
  /** 열린 회의: 바퀴 수를 미리 정하지 않는다. 사용자 글마다 켜진 자리가 한 번씩 답한다(types.ts ChatMeeting.open). */
  open?: boolean;
  /** 주제 없이 방만 열 때의 접수 번호 — 같은 요청이 두 번 와도 방을 하나만 만든다(이때는 접수 번호를 걸 질문이 없다). */
  createRequestId?: string;
  /** 없으면 회의. pipeline 은 단계 진행 — 자리 순서가 단계이고 한 번 돈다. */
  mode?: MeetingMode;
  /** 이 회의(단계 진행 포함)의 공용 작업 폴더. 도구로 도는 참석자가 만든 자료가 여기에 모인다. 옛 회의에는 없고, 다음 발언을 시작할 때 채운다. */
  workDir?: string;
  topic: string;
  seats: MeetingSeat[];
  /** 번호가 없던 기존 릴레이 실행을 단계 삽입 전에 고정한 값. */
  stepNumbers?: Record<string, number>;
  facilitator: MeetingFacilitator;
  rounds: number;
  state: MeetingState;
  note?: string;
  /** 지금 바퀴와, 그 바퀴에 차례가 지나간 자리 수. index 가 seats.length 면 그 바퀴의 발언이 끝난 것. */
  cursor: { round: number; index: number };
  /**
   * 지금 바퀴에 차례가 지나간 자리의 id(말했거나, 쉬는 중이라 건너뛴 자리). 길이는 cursor.index 와 같다.
   * 없으면(이 칸이 생기기 전에 저장한 회의) 앉은 순서의 앞 cursor.index 자리가 지나간 것으로 읽는다.
   */
  passed?: string[];
  /** 결론을 맡긴 자리(요청 한 번). 끝나면 지운다. */
  conclude?: string;
  /** 맡긴 작성에서 만들 것과 추가 지시. conclude 와 함께 적고 함께 지운다 — 실패한 뒤의 "이어서"는 같은 일을 다시 한다. 없으면 회의록. */
  write?: { outputs: MeetingOutput[]; note?: string };
  /** 기억한 작성자(types.ts MeetingWriter). */
  writer?: MeetingWriter;
  /** 지금 진행 중인 발언. 끝난 것을 확인하면 지우고 차례를 넘긴다. */
  pending?: { runId: string; step: MeetingStep };
  /** 다음에 시작하는 차례의 발언 방식. 없으면 차례로(옛 계획도 그렇다). */
  speak?: MeetingSpeak;
  /** 지금 바퀴(round)의 방식과 말할 순서. 그 바퀴의 첫 발언을 시작할 때 굳힌다 — 도중에 방식·순서를 바꿔도 이 바퀴는 그대로다. */
  roundPlan?: { round: number; mode: MeetingSpeak; order: string[] };
  /** 동시 차례에서 지금 도는 발언들. 끝난 것은 하나씩 passed 로 옮기고 뺀다. */
  pendings?: { runId: string; step: MeetingStep }[];
  /** 동시 차례에서 이번에 실패하거나 끊긴 자리. 차례의 답이 모두 끝나면 이것으로 멈춘다(그때 지운다). */
  failed?: { seatId: string; name: string; text: string; interrupted: boolean }[];
  /** 자동 회의. 없으면 보통 회의(옛 계획도 그렇다). */
  auto?: MeetingAuto;
}

export function seatOf(plan: Pick<StoredMeeting, "seats" | "facilitator" | "writer" | "auto" | "team">, seatId: string): MeetingSeat | null {
  if (seatId === FACILITATOR_SEAT_ID) return plan.facilitator.type === "seat" ? plan.facilitator.seat : null;
  if (seatId === WRITER_SEAT_ID) return plan.writer?.seat ?? null;
  return plan.seats.find((s) => s.id === seatId) ?? (plan.team ? plan.auto?.workers?.find(s => s.id === seatId) : null) ?? null;
}

/** 간사가 이끄는 회의의 결론을 쓸 자리: 자동 회의에서 작성자를 정해 두었으면 그 자리, 아니면 간사. */
function concludeSeatId(plan: StoredMeeting): string {
  const chosen = plan.auto ? plan.writer?.seatId : undefined;
  const writer = chosen ? seatOf(plan, chosen) : null;
  return writer && !writer.off ? writer.id : FACILITATOR_SEAT_ID;
}

/** 이전 회차의 결정과 발언 순서만 비운다. 발언록의 round는 방 전체에서 고유하다. */
export function beginAgentCycle(plan: StoredMeeting, offset: number, facilitatorOnly = false): StoredMeeting {
  if (!plan.auto || plan.facilitator.type !== "seat") return plan;
  const { goal, rules, maxRounds } = plan.auto;
  const active = [plan.facilitator.seat, ...(facilitatorOnly ? [] : plan.seats)].filter((seat) => !seat.off);
  const on = !plan.facilitator.seat.off && active.length > 1;
  const next: StoredMeeting = {
    ...plan, state: "running", rounds: offset + (on ? maxRounds : 1),
    cursor: { round: offset + 1, index: 0 },
    auto: { goal, ...(plan.auto.execute && !offset && on ? { execute: true, workers: plan.auto.workers } : {}), ...(rules ? { rules } : {}), maxRounds, on, ...(offset ? { offset } : {}),
      ...(active.length === 1 ? { direct: active[0].id } : {}) },
  };
  delete next.team;
  delete next.passed;
  delete next.roundPlan;
  delete next.conclude;
  delete next.write;
  delete next.note;
  delete next.pending;
  delete next.pendings;
  delete next.failed;
  return next;
}

/**
 * 진행 상태(running)에서 다음에 실행할 발언을 정한다.
 * 실행할 발언이 없으면 step 은 null 이고 plan.state 가 waiting 또는 done 으로 바뀌어 있다.
 */
export function settle(input: StoredMeeting): { plan: StoredMeeting; step: MeetingStep | null } {
  if (input.team) {
    if (input.team.phase === "done" || input.state !== "running") return { plan: input, step: null };
    const seatId = teamSeat(input.team);
    const seat = seatOf(input, seatId);
    if (!seat || seat.off) return { plan: { ...input, state: "error", note: t("team.badPlan") }, step: null };
    return { plan: input, step: { seatId, part: input.team.phase === "review" ? "conclude" : "speak", round: 0 } };
  }
  const plan: StoredMeeting = { ...input, cursor: { ...input.cursor } };
  // 진행 중 간사를 쉬게 하면 이미 시작한 발언까지만 마치고 남은 참석자가 한 번씩 답한다.
  if (plan.auto?.on && plan.facilitator.type === "seat" && plan.facilitator.seat.off) {
    plan.auto = { ...plan.auto, on: false };
    delete plan.auto.next;
    delete plan.conclude;
    plan.rounds = plan.cursor.round;
  }
  if (plan.conclude) {
    const assigned = seatOf(plan, plan.conclude);
    if (plan.auto?.on && assigned?.off) plan.conclude = FACILITATOR_SEAT_ID;
    if (assigned) {
      return { plan, step: { seatId: plan.conclude, part: "conclude", round: Math.max(1, Math.min(plan.cursor.round, plan.rounds)) } };
    }
    delete plan.conclude;
    delete plan.write;
  }
  if (plan.auto?.direct && plan.cursor.round <= plan.rounds) {
    const seat = seatOf(plan, plan.auto.direct);
    if (seat && !seat.off) return { plan, step: { seatId: seat.id, part: "speak", round: plan.cursor.round } };
    return { plan: { ...plan, state: "done" }, step: null };
  }
  // 자동 회의: 간사가 모델일 때만 돈다. 상한(auto.maxRounds)은 바퀴 수를 누가 늘려 놓아도 넘지 않는다.
  const auto = plan.auto?.on && plan.facilitator.type === "seat" && plan.mode !== "pipeline" ? plan.auto : null;
  for (;;) {
    if (plan.cursor.round > plan.rounds) return { plan: { ...plan, state: "done" }, step: null };
    // 자동 회의는 간사가 먼저 연다 — 쟁점과 첫 바퀴의 방식을 정하기 전에는(auto.next 없음) 참석자가 말하지 않는다.
    if (auto && !auto.next) return { plan, step: { seatId: FACILITATOR_SEAT_ID, part: "open", round: plan.cursor.round } };
    const passed = passedSeatIds(plan);
    let next: MeetingSeat | undefined;
    // 동시 차례는 시작할 때 굳힌 자리(roundPlan.order)만 말한다 — 실패해 다시 도는 자리도 그 안에서 고른다.
    const frozen = plan.roundPlan?.round === plan.cursor.round && plan.roundPlan.mode === "parallel" ? plan.roundPlan.order : null;
    if (frozen) {
      next = frozen.flatMap((id) => plan.seats.find((s) => s.id === id) ?? []).find((s) => !s.off && !passed.includes(s.id));
    } else if (auto?.next?.speakers?.length) {
      // 간사가 고른 자리만, 고른 순서로.
      next = roundSeats(plan).find((s) => !passed.includes(s.id));
    } else {
      // 앉은 순서에서 아직 차례가 지나지 않은 첫 자리. 쉬는 자리는 지나간 것으로 적고 넘어간다.
      for (const seat of plan.seats) {
        if (passed.includes(seat.id)) continue;
        if (!seat.off) {
          next = seat;
          break;
        }
        passed.push(seat.id);
      }
    }
    setPassed(plan, plan.cursor.round, passed);
    if (next) return { plan, step: { seatId: next.id, part: "speak", round: plan.cursor.round } };
    const last = plan.cursor.round >= (auto ? Math.min(plan.rounds, (auto.offset ?? 0) + auto.maxRounds) : plan.rounds);
    if (plan.facilitator.type === "seat" && !plan.facilitator.seat.off && (!plan.auto || auto || plan.auto.ended)) {
      if (auto && !plan.seats.some((s) => !s.off)) {
        return { plan, step: { seatId: FACILITATOR_SEAT_ID, part: "conclude", round: plan.cursor.round } };
      }
      return { plan, step: { seatId: last ? concludeSeatId(plan) : FACILITATOR_SEAT_ID, part: last ? "conclude" : "facilitate", round: plan.cursor.round } };
    }
    setPassed(plan, plan.cursor.round + 1, []);
    if (last) return { plan: { ...plan, state: "done" }, step: null };
    if (plan.facilitator.type === "user") return { plan: { ...plan, state: "waiting" }, step: null };
  }
}

/** 지금 바퀴에 차례가 지나간 자리의 id. 옛 저장분(passed 없음)은 앉은 순서의 앞 cursor.index 자리로 읽는다. */
export function passedSeatIds(plan: Pick<StoredMeeting, "seats" | "cursor" | "passed">): string[] {
  if (!plan.passed) return plan.seats.slice(0, plan.cursor.index).map((seat) => seat.id);
  const known = new Set(plan.seats.map((seat) => seat.id));
  return [...new Set(plan.passed)].filter((id) => known.has(id));
}

/** 바퀴와 지나간 자리를 함께 적는다(cursor.index 는 늘 지나간 자리 수). */
function setPassed(plan: StoredMeeting, round: number, passed: string[]): void {
  plan.cursor = { round, index: passed.length };
  if (passed.length) plan.passed = passed;
  else delete plan.passed;
}

/**
 * 참석자가 앉은 순서를 바꾼다. seatIds 는 지금 자리 전부를 새 순서로 적은 것이어야 한다(아니면 null).
 * 지나간 자리는 id 로 남기므로, 진행 중에 바꿔도 이번 바퀴의 남은 자리만 새 순서를 따른다.
 */
export function reorderSeats(input: StoredMeeting, seatIds: readonly string[]): StoredMeeting | null {
  if (seatIds.length !== input.seats.length || new Set(seatIds).size !== seatIds.length) return null;
  const byId = new Map(input.seats.map((seat) => [seat.id, seat]));
  const seats: MeetingSeat[] = [];
  for (const id of seatIds) {
    const seat = byId.get(id);
    if (!seat) return null;
    seats.push(seat);
  }
  const plan: StoredMeeting = { ...input, seats };
  setPassed(plan, input.cursor.round, passedSeatIds(input));
  return plan;
}

/** 발언 하나가 끝난 뒤의 상태. */
export function afterStep(input: StoredMeeting, step: MeetingStep): StoredMeeting {
  const plan: StoredMeeting = { ...input, cursor: { ...input.cursor } };
  delete plan.pending;
  if (plan.conclude && step.part === "conclude" && step.seatId === plan.conclude) {
    delete plan.conclude;
    delete plan.write;
    return { ...plan, state: "done" };
  }
  if (step.part === "speak" && plan.auto?.direct === step.seatId) {
    setPassed(plan, step.round + 1, []);
    return { ...plan, state: "done" };
  }
  if (step.part === "speak") {
    const passed = passedSeatIds(plan);
    if (!passed.includes(step.seatId)) passed.push(step.seatId);
    setPassed(plan, plan.cursor.round, passed);
  } else if (step.part !== "open") setPassed(plan, plan.cursor.round + 1, []);
  return plan;
}

/**
 * 이번 바퀴에 말할 자리(켜진 자리)와 말할 순서. 보통은 켜진 자리 전부를 앉은 순서로.
 * 자동 회의에서 간사가 자리를 골랐으면 그 자리만 그 순서로 — 고른 자리가 모두 쉬는 중이면 켜진 자리 전부다(고른 자리의 차례가 이미 지나갔다면 더 부르지 않는다).
 */
export function roundSeats(plan: Pick<StoredMeeting, "seats" | "cursor" | "passed" | "auto">): MeetingSeat[] {
  const on = plan.seats.filter((s) => !s.off);
  const picked = plan.auto?.on ? plan.auto.next?.speakers : undefined;
  if (!picked?.length) return on;
  const chosen = picked.flatMap((id) => on.find((s) => s.id === id) ?? []);
  if (chosen.length) return chosen;
  const passed = passedSeatIds(plan);
  return picked.some((id) => passed.includes(id)) ? [] : on;
}

/**
 * 다음에 시작할 발언들. 차례로 도는 바퀴는 하나, 동시에 도는 바퀴는 아직 차례가 지나지 않은 켜진 자리 전부(자리 순서).
 * 바퀴의 첫 발언을 정할 때 그 바퀴의 방식과 순서를 굳힌다(roundPlan) — 자동 회의는 간사가 정한 방식, 아니면 plan.speak. 동시 차례는 그때 켜진 자리가 함께 답한다 —
 * 그때 쉬던 자리는 이번 바퀴를 지나간 것으로 적는다(도중에 켜도 다음 차례부터 말한다). 단계 진행은 늘 하나씩이다.
 */
export function settleSteps(input: StoredMeeting): { plan: StoredMeeting; steps: MeetingStep[] } {
  const settled = settle(input);
  const step = settled.step;
  let plan = settled.plan;
  if (!step) return { plan, steps: [] };
  if (plan.team || step.part !== "speak" || plan.mode === "pipeline" || plan.auto?.direct) return { plan, steps: [step] };
  if (plan.roundPlan?.round !== step.round) {
    const mode: MeetingSpeak = (plan.auto?.on ? plan.auto.next?.mode : plan.speak) === "parallel" ? "parallel" : "sequential";
    const passed = passedSeatIds(plan);
    plan = { ...plan, roundPlan: { round: step.round, mode, order: roundSeats(plan).filter((s) => !passed.includes(s.id)).map((s) => s.id) } };
    if (mode === "parallel") {
      for (const s of plan.seats) if (s.off && !passed.includes(s.id)) passed.push(s.id);
      plan.cursor = { ...plan.cursor };
      setPassed(plan, step.round, passed);
    }
  }
  const round = plan.roundPlan!;
  if (round.mode !== "parallel") return { plan, steps: [step] };
  const passed = passedSeatIds(plan);
  const slotOf = (id: string) => round.order.indexOf(id);
  const steps = round.order
    .flatMap((id) => plan.seats.find((s) => s.id === id) ?? [])
    .filter((s) => !s.off && !passed.includes(s.id))
    .map((s): MeetingStep => ({ seatId: s.id, part: "speak", round: step.round, parallel: true, slot: slotOf(s.id) }))
    .sort((a, b) => (a.slot ?? 0) - (b.slot ?? 0));
  return { plan, steps };
}

/**
 * 같은 동시 차례의 발언을 자리 순서(slot)로 놓는다. 그 발언들이 차지한 자리끼리만 바꾸고 나머지 순서는 그대로 둔다 —
 * 발언록은 끝난 순서나 시작한 순서가 아니라 자리 순서로 적힌다.
 */
export function orderParallel<T extends { meta?: ChatRunMeta }>(runs: readonly T[]): T[] {
  const out = [...runs];
  const groups = new Map<number, number[]>();
  out.forEach((run, index) => {
    if (!run.meta?.parallel || run.meta.part !== "speak") return;
    const at = groups.get(run.meta.round) ?? [];
    at.push(index);
    groups.set(run.meta.round, at);
  });
  for (const at of groups.values()) {
    if (at.length < 2) continue;
    const sorted = at.map((index) => out[index]).sort((a, b) => (a.meta?.slot ?? 0) - (b.meta?.slot ?? 0));
    at.forEach((index, i) => { out[index] = sorted[i]; });
  }
  return out;
}

// ── 자동 회의: 간사의 결정 ────────────────────────────────────────────

/** 간사 요청문에 넣는 표식. 간사가 답 끝에 결정 덩어리를 붙여야 하는 발언에만 들어간다. */
export const DECISION_MARK = "[간사 결정]";
/** 영어 요청문의 같은 표식. */
export const DECISION_MARK_EN = "[Facilitator decision]";
/** 두 언어의 표식. 요청문이 간사의 결정을 요구하는지는 이 중 하나가 들어 있는지로 본다. */
export const DECISION_MARKS: readonly string[] = [DECISION_MARK, DECISION_MARK_EN];

/** 요청문이 간사의 결정 덩어리를 요구하는지(언어와 무관). */
export function asksDecision(prompt: string): boolean {
  return DECISION_MARKS.some((mark) => prompt.includes(mark));
}

/** 간사가 답 끝에 붙인 덩어리를 읽은 값(이름은 간사가 쓴 그대로). */
export interface FacilitatorDecision {
  next: "continue" | "conclude";
  mode: MeetingSpeak;
  /** 말할 참석자 이름. 비면 켜진 자리 전부. */
  speakers: string[];
  issue: string;
}

function readDecision(source: string): FacilitatorDecision | null {
  let value: unknown;
  try { value = JSON.parse(source); } catch { return null; }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if (raw.next !== "continue" && raw.next !== "conclude") return null;
  return {
    next: raw.next,
    mode: raw.mode === "parallel" ? "parallel" : "sequential",
    speakers: Array.isArray(raw.speakers) ? raw.speakers.filter((name): name is string => typeof name === "string").map((name) => name.trim()).filter(Boolean) : [],
    issue: typeof raw.issue === "string" ? raw.issue.replace(/\s+/g, " ").trim() : "",
  };
}

/**
 * 간사 답에서 결정 덩어리를 찾는다. 코드 블록(```json … ```) 가운데 마지막 것, 없으면 글 안의 마지막 {"next": …} 한 덩어리.
 * body 는 덩어리를 뺀 글이다. 읽지 못하면 decision 은 null — 쓰다 만 코드 블록(스트리밍 중)은 body 에서만 뺀다.
 */
export function parseFacilitatorDecision(text: string): { decision: FacilitatorDecision | null; body: string } {
  const cut = (start: number, end: number) => `${text.slice(0, start).trimEnd()}\n\n${text.slice(end).trimStart()}`.trim();
  const fences = [...text.matchAll(/```[a-zA-Z]*\s*([\s\S]*?)```/g)];
  for (let i = fences.length - 1; i >= 0; i -= 1) {
    const decision = readDecision(fences[i][1].trim());
    if (decision) return { decision, body: cut(fences[i].index, fences[i].index + fences[i][0].length) };
  }
  const bare = [...text.matchAll(/\{[^{}]*"next"[^{}]*\}/g)];
  for (let i = bare.length - 1; i >= 0; i -= 1) {
    const decision = readDecision(bare[i][0]);
    if (decision) return { decision, body: cut(bare[i].index, bare[i].index + bare[i][0].length) };
  }
  // 닫히지 않은 마지막 코드 블록(쓰는 중)은 화면에 보이지 않게 뺀다.
  const open = text.lastIndexOf("```");
  const closed = (text.match(/```/g)?.length ?? 0) % 2 === 0;
  return { decision: null, body: !closed && open >= 0 ? text.slice(0, open).trimEnd() : text.trim() };
}

/** 적용한 결정. speakers 는 자리 id(말할 순서) — 없으면 켜진 자리 전부. */
export interface AppliedDecision {
  next: "continue" | "conclude";
  mode: MeetingSpeak;
  speakers?: string[];
  issue?: string;
  /** 덩어리를 읽지 못해 "계속 · 차례로 · 켜진 자리 전부"로 본 것. */
  unread: boolean;
  /** 간사가 적었지만 뺀 이름(없는 자리·쉬는 자리). */
  ignored: string[];
  /** 여는 말에서 결론을 골라 계속으로 바꾼 것. */
  forced: boolean;
}

const ISSUE_CHARS = 200;

/**
 * 읽은 결정을 지금 자리에 맞춘다. 없는 자리 이름·쉬는 자리는 빼고, 남는 자리가 없으면 켜진 자리 전부(speakers 없음).
 * 읽지 못했으면(decision null) 계속 · 차례로 · 켜진 자리 전부이고, 간사 답 전체가 쟁점 설명이다.
 * opening: 여는 말은 결론을 고를 수 없다(아직 발언이 없다) — 계속으로 본다.
 */
export function resolveDecision(seats: readonly MeetingSeat[], decision: FacilitatorDecision | null, body: string, opening = false): AppliedDecision {
  if (!decision) {
    const issue = body.replace(/\s+/g, " ").trim().slice(0, ISSUE_CHARS);
    return { next: "continue", mode: "sequential", ...(issue ? { issue } : {}), unread: true, ignored: [], forced: false };
  }
  const ids: string[] = [];
  const ignored: string[] = [];
  for (const name of decision.speakers) {
    const seat = seats.find((s) => s.name === name) ?? seats.find((s) => s.id === name);
    if (!seat || seat.off) ignored.push(name);
    else if (!ids.includes(seat.id)) ids.push(seat.id);
  }
  const forced = opening && decision.next === "conclude";
  return {
    next: forced ? "continue" : decision.next,
    mode: decision.mode,
    ...(ids.length ? { speakers: ids } : {}),
    ...(decision.issue ? { issue: decision.issue.slice(0, ISSUE_CHARS) } : {}),
    unread: false,
    ignored,
    forced,
  };
}

const SPEAK_LABEL: Readonly<Record<MeetingSpeak, string>> = messageMap({ parallel: "decision.parallel", sequential: "decision.sequential" });

/** 결정 한 줄: "다음: 동시에 · 기획, 개발 · 쟁점 첫 달 비용 상한", t("decision.conclude"). 화면과 발언록이 덩어리 대신 이 줄을 쓴다. */
export function decisionLine(decision: FacilitatorDecision | null): string {
  if (!decision) return t("decision.unread", { mode: SPEAK_LABEL.sequential });
  if (decision.next === "conclude") return t("decision.conclude");
  return [t("decision.next", { mode: SPEAK_LABEL[decision.mode] }), decision.speakers.length ? decision.speakers.join(", ") : t("decision.everyone"), decision.issue ? t("decision.issue", { issue: decision.issue }) : null].filter(Boolean).join(" · ");
}

/** 자동 회의의 간사 발언(열기·정리)이 끝난 뒤의 상태와, 그 발언에 남길 기록(읽지 못함·뺀 이름 등). fresh: 그 발언을 쓰는 동안 새 글이 오지 않았다. */
export function afterFacilitatorStep(input: StoredMeeting, step: MeetingStep, text: string, fresh = true): { plan: StoredMeeting; applied: AppliedDecision; redo: boolean; record: string | null } {
  const plan: StoredMeeting = { ...input, cursor: { ...input.cursor } };
  delete plan.pending;
  const parsed = parseFacilitatorDecision(text);
  const applied = resolveDecision(plan.seats, parsed.decision, parsed.body, step.part === "open");
  const notes: string[] = [];
  if (applied.unread) notes.push(t("decision.note.unread"));
  if (applied.forced) notes.push(t("decision.note.forced"));
  if (applied.ignored.length) notes.push(t("decision.note.ignored", { names: applied.ignored.join(", ") }));
  const record = notes.length ? notes.join(" ") : null;
  if (!plan.auto) return { plan: afterStep(input, step), applied, redo: false, record };
  if (applied.next === "conclude") {
    // 결정을 쓰는 동안 새 글이 왔으면 그 글을 보고 다시 정한다.
    if (!fresh) return { plan, applied, redo: true, record: t("decision.note.redo") };
    return { plan: { ...plan, conclude: concludeSeatId(plan) }, applied, redo: false, record };
  }
  plan.auto = { ...plan.auto, next: { mode: applied.mode, ...(applied.speakers ? { speakers: applied.speakers } : {}), ...(applied.issue ? { issue: applied.issue } : {}) } };
  if (step.part !== "open") setPassed(plan, plan.cursor.round + 1, []);
  return { plan, applied, redo: false, record };
}

/**
 * 자동 회의가 도는 중에 결론 발언이 끝난 뒤의 상태. 회의가 끝나고(done) 자동 진행이 꺼진다 — 바퀴 수는 실제로 돈 만큼으로 줄인다
 * (새 지시는 beginAgentCycle에서 다시 시작한다). 결론을 쓰는 동안 새 글이 왔으면(fresh false) 결론을 다시 쓴다.
 */
export function afterAutoConclude(input: StoredMeeting, step: MeetingStep, fresh = true): { plan: StoredMeeting; redo: boolean } {
  const plan: StoredMeeting = { ...input, cursor: { ...input.cursor } };
  delete plan.pending;
  if (!plan.auto) return { plan: afterStep(input, step), redo: false };
  if (!fresh) return { plan: { ...plan, conclude: step.seatId }, redo: true };
  delete plan.conclude;
  delete plan.write;
  // 이번 바퀴에 말한 자리가 있으면 이 바퀴까지, 없으면(바퀴가 시작되기 전에 맡긴 결론) 앞 바퀴까지 돈 것이다.
  const spoke = plan.roundPlan?.round === plan.cursor.round ? passedSeatIds(plan).some((id) => plan.roundPlan!.order.includes(id)) : false;
  const rounds = spoke ? plan.cursor.round : plan.cursor.round - 1;
  plan.rounds = Math.max(1, rounds);
  setPassed(plan, plan.rounds + 1, []);
  const { next: _next, ...auto } = plan.auto;
  void _next;
  plan.auto = { ...auto, on: false, ended: { rounds: Math.max(0, rounds) } };
  delete plan.roundPlan;
  return { plan: { ...plan, state: "done" }, redo: false };
}

export function publicMeeting(plan: StoredMeeting): ChatMeeting {
  const resting = plan.state === "waiting" || plan.state === "done";
  const active = resting && plan.cursor.index === 0 ? plan.cursor.round - 1 : plan.cursor.round;
  const out: ChatMeeting = {
    ...(plan.mode === "pipeline" ? { mode: "pipeline" as const } : {}),
    ...(plan.workDir ? { workDir: plan.workDir } : {}),
    ...(plan.open ? { open: true } : {}),
    topic: plan.topic,
    seats: plan.seats,
    facilitator: plan.facilitator,
    rounds: plan.rounds,
    round: Math.max(1, Math.min(active, plan.rounds)),
    state: plan.state,
    ...(plan.team ? { team: plan.team } : {}),
    ...(plan.revisionTurns?.length ? { revisionTurns: plan.revisionTurns } : {}),
    ...(plan.replacing?.length ? { replacing: true } : {}),
    ...(plan.followUps?.length ? { waitingTurns: plan.followUps.map(t => t.seq) } : {}),
  };
  if (plan.state !== "done" && plan.state !== "ready") {
    const flying = [...(plan.pendings ?? [])].sort((a, b) => (a.step.slot ?? 0) - (b.step.slot ?? 0));
    const next = plan.pending?.step ?? flying[0]?.step ?? settle({ ...plan, state: "running" }).step;
    if (next) out.next = { round: next.round, seatId: next.seatId, part: next.part, ...(next.part === "conclude" && plan.write ? { outputs: plan.write.outputs } : {}) };
    if (flying.length) {
      out.speaking = flying.map((p) => p.step.seatId);
      // 이번 차례에 답을 마친 자리: 지나간 자리 가운데 이 차례에 말하기로 한 자리(쉬어서 건너뛴 자리는 세지 않는다).
      const order = plan.roundPlan?.round === plan.cursor.round ? plan.roundPlan.order : null;
      const spoken = passedSeatIds(plan).filter((id) => !out.speaking!.includes(id) && (order ? order.includes(id) : true));
      if (spoken.length) out.spoken = spoken;
      if (plan.failed?.length) out.failed = plan.failed.map((f) => f.seatId);
    }
  }
  if (plan.speak === "parallel" && plan.mode !== "pipeline") out.speak = "parallel";
  if (plan.auto && plan.mode !== "pipeline") out.auto = plan.auto;
  if (plan.writer && plan.mode !== "pipeline") out.writer = plan.writer;
  if (plan.mode === "pipeline" && plan.stepNumbers) out.stepNumbers = plan.stepNumbers;
  if (plan.note) out.note = plan.note;
  return out;
}

// ── 발언 요청문 ───────────────────────────────────────────────────────

export type TranscriptEntry =
  | { kind: "user"; text: string }
  | { kind: "speech"; name: string; round: number; part: MeetingPart; text: string; seatId?: string; stepNumber?: number; role?: string };

export const MEETING_PROMPT_LIMITS = {
  /** 발언록 전체 한도. 넘으면 지난 바퀴 발언을 앞부분만 남긴다. */
  transcriptChars: 40_000,
  /** 줄일 때 발언 하나에 남기는 글자 수. */
  shortenedSpeechChars: 600,
  speechChars: 800,
  concludeChars: 1500,
} as const;

/** 자리의 대상 이름. 서비스 자리는 자리를 만들 때 적어 둔 서비스 이름. */
export function seatTargetLabel(seat: Pick<MeetingSeat, "target" | "targetLabel">): string {
  return seat.targetLabel ?? targetLabel(seat.target);
}

/** writing: 이번에 작성을 맡은 자리 — 쉬는 자리여도 "쉬는 중"이라고 적지 않는다. */
function seatLine(seat: MeetingSeat, writing = false): string {
  const model = seatTargetLabel(seat);
  const who = seat.name === model ? seat.name : `${seat.name} (${model})`;
  const line = seat.role ? t("prompt.seat.role", { who, role: seat.role }) : `- ${who}`;
  return seat.off && !writing ? t("prompt.seat.off", { line }) : line;
}

function entryLabel(entry: TranscriptEntry): string {
  if (entry.kind === "user") return t("prompt.entry.user");
  if (entry.part === "open") return t("prompt.entry.open", { name: entry.name });
  if (entry.part === "facilitate") return t("prompt.entry.facilitate", { round: entry.round, name: entry.name });
  if (entry.part === "conclude") return t("prompt.entry.conclude", { name: entry.name });
  return t("prompt.entry.speak", { round: entry.round, name: entry.name });
}

function renderEntry(entry: TranscriptEntry, text = entry.text): string {
  return `${entryLabel(entry)} ${text}`;
}

/**
 * 발언록을 한도 안으로 맞춘다. 주제(첫 사용자 글)는 요청문 머리에 따로 들어가므로 여기에는 넣지 않는다.
 * 1) 그대로 2) 지금 바퀴가 아닌 발언을 앞부분만 3) 그래도 넘치면 오래된 것부터 뺀다.
 */
export function fitTranscript(entries: TranscriptEntry[], currentRound: number, limit: number = MEETING_PROMPT_LIMITS.transcriptChars): { text: string; mode: ChatCarryInfo["mode"]; dropped: number } {
  if (!entries.length) return { text: "", mode: "none", dropped: 0 };
  const join = (lines: string[]) => lines.join("\n\n");
  const verbatim = entries.map((e) => renderEntry(e));
  if (join(verbatim).length <= limit) return { text: join(verbatim), mode: "verbatim", dropped: 0 };
  const cut = MEETING_PROMPT_LIMITS.shortenedSpeechChars;
  let lines = entries.map((e) =>
    e.kind === "speech" && e.round < currentRound && e.part === "speak" && e.text.length > cut
      ? renderEntry(e, `${e.text.slice(0, cut)}\n${t("prompt.cutTotal", { n: e.text.length })}`)
      : renderEntry(e)
  );
  let dropped = 0;
  while (lines.length > 1 && join(lines).length > limit) {
    lines = lines.slice(1);
    dropped += 1;
  }
  let text = join(lines);
  if (text.length > limit) text = `${text.slice(0, limit)}\n${t("prompt.cut")}`;
  if (dropped) text = `${t("prompt.droppedRemarks", { n: dropped })}\n\n${text}`;
  return { text, mode: "truncated", dropped };
}

/** 자동 회의에서 간사가 답 끝에 붙일 결정의 형식과 예시. 가짜 CLI 와 시험도 이 표식(DECISION_MARK)으로 간사 요청문을 알아본다. */
function decisionFormat(seats: readonly MeetingSeat[], opening: boolean): string {
  const on = seats.filter((s) => !s.off).map((s) => `"${s.name}"`);
  const example = JSON.stringify({ next: "continue", mode: "parallel", speakers: seats.filter((s) => !s.off).slice(0, 2).map((s) => s.name), issue: t("prompt.decision.issueExample") });
  return [
    `${currentLanguage() === "en" ? DECISION_MARK_EN : DECISION_MARK} ${t("prompt.decision.head")}`,
    "```json",
    example,
    "```",
    opening
      ? t("prompt.decision.nextOpen")
      : t("prompt.decision.next"),
    t("prompt.decision.mode"),
    t("prompt.decision.speakers", { names: on.join(", ") }),
    t("prompt.decision.issue"),
  ].join("\n");
}

function autoInstruction(part: "open" | "facilitate", round: number, auto: MeetingAuto, seats: readonly MeetingSeat[]): string {
  const lead = t("prompt.auto.lead");
  if (part === "open") {
    return [lead, t(auto.offset ? "prompt.auto.reopen" : "prompt.auto.open"), decisionFormat(seats, true)].join("\n");
  }
  return [
    lead,
    t("prompt.auto.review", { round }),
    t("prompt.auto.rounds", { round, max: auto.maxRounds }),
    decisionFormat(seats, false),
  ].join("\n");
}

function instruction(part: MeetingPart, round: number, rounds: number, hasEarlierSpeech: boolean): string {
  if (part === "facilitate" || part === "open") {
    return t("prompt.facilitate", { round });
  }
  if (part === "conclude") {
    return t("prompt.conclude");
  }
  const lines: string[] = [];
  if (!hasEarlierSpeech) lines.push(t("prompt.speak.first"));
  else lines.push(t("prompt.speak.later"));
  if (rounds > 1 && round >= rounds) lines.push(t("prompt.speak.last"));
  return lines.join(" ");
}

const OUTPUT_FILE = messageMap({ docx: "output.file.docx", xlsx: "output.file.xlsx", pptx: "output.file.pptx" });

/**
 * 작성 맡기기의 지시. 파일을 고르지 않았으면(회의록만) 지금까지의 결론 정리와 같다.
 * 파일을 골랐으면 작업 폴더에 실제 파일을 만들고 다시 열어 확인하게 한다. 회의록을 고르지 않았으면 화면 글은 짧게.
 */
function writeInstruction(outputs: readonly MeetingOutput[], note: string | undefined, minutes: string): string {
  const files = outputs.flatMap((o) => (o === "minutes" ? [] : [OUTPUT_FILE[o]]));
  const lines: string[] = [];
  if (files.length) {
    lines.push(t("prompt.write.files", { files: files.join(", ") }), t("prompt.write.facts"), t("prompt.write.check"));
    lines.push(outputs.includes("minutes") ? t("prompt.write.screenMinutes", { minutes }) : t("prompt.write.screenShort"));
  } else lines.push(minutes);
  if (note) lines.push(t("prompt.write.note", { note }));
  return lines.join("\n");
}

/**
 * 회의에서 일을 시켰을 때의 규칙. 도구(명령줄 도구)로 도는 참석자는 가진 도구를 모두 쓴다 — 자료(엑셀·PPT·문서)를 만들고 고치는 것도 회의의 일이다.
 * 모델 서비스(대화만 하는 모델)는 도구가 없다: 파일을 만들 수 있다고 말하지 않고, 의견과 글만 내며 만들 내용은 본문에 쓰게 한다.
 */
function workRules(step: MeetingStep, tools: boolean, making = false): string[] {
  if (!tools) return [t("prompt.work.noTools"), t("prompt.work.textOnly")];
  return [
    t("prompt.work.lengthFiles"),
    t("prompt.work.tools"),
    // making: 만들 파일을 정해 맡긴 작성이다.
    making ? t("prompt.work.making") : t("prompt.work.asked"),
    step.parallel ? t("prompt.work.parallel") : t("prompt.work.sequential"),
    t("prompt.work.paths"),
    t("prompt.work.external"),
  ];
}

/** 요청문 하나는 한 언어로 쓴다: 만드는 동안 지금 언어를 붙들어 둔다. */
export function buildMeetingPrompt(input: Parameters<typeof meetingPrompt>[0]): ReturnType<typeof meetingPrompt> {
  return withLanguage(currentLanguage(), () => meetingPrompt(input));
}

function meetingPrompt(input: {
  plan: Pick<StoredMeeting, "topic" | "seats" | "facilitator" | "rounds" | "open"> & Pick<Partial<StoredMeeting>, "auto" | "workDir">;
  seat: MeetingSeat;
  step: MeetingStep;
  /** 작성 맡기기(part "conclude")에서 만들 것과 추가 지시. 없으면 회의록. */
  write?: { outputs?: readonly MeetingOutput[]; note?: string };
  /** 주제 뒤의 발언록(사용자 발언 포함), 시간 순. */
  transcript: TranscriptEntry[];
  /** 주제에 붙은 첨부 줄("첨부 파일: 경로"). */
  topicExtra?: string;
  /** 서비스 자리에 보낼 때: 붙인 글 파일의 내용 묶음. 자기 차례 안내 앞에 넣는다. */
  materials?: string;
}): { prompt: string; carry: ChatCarryInfo } {
  const { plan, seat, step } = input;
  const facilitator =
    plan.facilitator.type === "seat" && !plan.facilitator.seat.off
      ? t("prompt.facilitator.seat", { name: plan.facilitator.seat.name, target: seatTargetLabel(plan.facilitator.seat) })
      : plan.facilitator.type === "user"
        ? t("prompt.facilitator.user")
        : t("prompt.facilitator.none");
  const fitted = fitTranscript(input.transcript, step.round);
  const isFacilitator = step.seatId === FACILITATOR_SEAT_ID;
  // 도구로 도는 자리만 파일을 만들 수 있다. 모델 서비스는 작업 폴더를 열지 못하므로 폴더를 알리지 않는다.
  const tools = !isServiceId(seat.target);
  // 모델 서비스는 파일을 만들지 못한다 — 파일을 맡긴 작성이 서비스로 가면(맡긴 뒤 자리의 모델을 바꾼 경우) 회의록으로 쓴다.
  const asked: readonly MeetingOutput[] = step.part === "conclude" && input.write?.outputs?.length ? input.write.outputs : ["minutes"];
  const outputs: readonly MeetingOutput[] = tools ? asked : ["minutes"];
  const making = outputs.some((o) => o !== "minutes");
  const limit = step.part === "conclude" ? MEETING_PROMPT_LIMITS.concludeChars : MEETING_PROMPT_LIMITS.speechChars;
  const hasEarlierSpeech = input.transcript.some((e) => e.kind === "speech");
  // 발언록 번호와 별개로 지금 지시의 진행률과 최대 바퀴를 전달한다.
  const auto = plan.auto ?? null;
  const running = auto?.on ? auto : null;
  const offset = auto?.offset ?? 0;
  const round = Math.max(1, step.round - offset);
  const cap = Math.max(1, plan.rounds - offset);
  const direct = auto?.direct === seat.id && step.part === "speak";
  const progress = plan.open
    ? t("prompt.progress.open", { round: step.round })
    : `${facilitator}\n${t("prompt.progress.rounds", { cap, round })}${running ? t("prompt.progress.auto") : ""}`;
  const blocks = [
    t("prompt.meeting.head"),
    [`${t("prompt.topic", { topic: plan.topic })}${input.topicExtra ? `\n${input.topicExtra}` : ""}`, auto ? t("prompt.goal", { goal: auto.goal }) : null, running?.rules ? t("prompt.rules", { rules: running.rules }) : null].filter(Boolean).join("\n"),
    `${t("prompt.participants")}\n${(direct ? [] : plan.seats).map((s) => seatLine(s, step.part === "conclude" && s.id === step.seatId)).join("\n")}\n${progress}`,
  ];
  if (tools && plan.workDir && !running?.execute) blocks.push(t("prompt.meeting.workDir", { dir: plan.workDir }));
  if (fitted.text) blocks.push(`${t("prompt.transcript")}\n${fitted.text}`);
  if (input.materials) blocks.push(input.materials);
  blocks.push(
    [
      ...(auto?.changes?.slice(-4) ?? []),
      t("prompt.yourTurn"),
      step.seatId === WRITER_SEAT_ID
        ? t("prompt.you.writer", { name: seat.name })
        : isFacilitator ? t("prompt.you.facilitator", { name: seat.name }) : `${t("prompt.you.participant", { name: seat.name })}${seat.role ? t("prompt.you.role", { role: seat.role }) : ""}`,
      direct ? t("prompt.auto.direct") : running && isFacilitator && (step.part === "open" || step.part === "facilitate")
        ? autoInstruction(step.part, round, running, plan.seats)
        : step.part === "conclude"
          ? writeInstruction(outputs, input.write?.note, instruction("conclude", round, cap, hasEarlierSpeech))
          : instruction(step.part, round, plan.open ? Number.POSITIVE_INFINITY : cap, hasEarlierSpeech),
      auto && step.part === "conclude" && outputs.includes("minutes") ? t("prompt.concludeFirstLine") : null,
      running && step.part === "speak" && running.next?.issue ? t("prompt.roundIssue", { issue: running.next.issue }) : null,
      step.part === "speak" && step.parallel ? t("prompt.parallelNote") : null,
      t(auto && offset > 0 ? "prompt.auto.followup" : "prompt.userNote"),
      t("prompt.length", { limit }),
      ...(running && (step.part === "open" || step.part === "facilitate")
        ? [t("prompt.auto.coordinate"), ...(running.execute ? [t("team.decide")] : [])]
        : running?.execute ? [t("team.discuss")]
        : workRules(step, tools, making)),
    ].filter(Boolean).join("\n")
  );
  const turns = input.transcript.filter((e) => e.kind === "user").length + 1;
  return {
    prompt: blocks.join("\n\n"),
    carry: { mode: fitted.mode === "none" ? "none" : fitted.mode, turns: fitted.mode === "none" ? 0 : turns, chars: fitted.text.length },
  };
}

// ── 단계 진행 요청문 ─────────────────────────────────────────────────

export const PIPELINE_PROMPT_LIMITS = {
  /** 앞 단계 결과 전체 한도. 단계 결과는 다음 단계의 입력이라 회의보다 넉넉히 둔다. */
  resultsChars: 120_000,
} as const;

/**
 * 단계 진행의 요청문. 과제 · 단계 목록 · 앞 단계 결과(원문) · 이번 단계의 일.
 * 앞 단계 결과는 요약하지 않는다 — 다음 단계가 그대로 받아 써야 한다. 한도를 넘으면 오래된 단계부터 빼고 뺐다고 적는다.
 * 다시 돌릴 때(2회차 이상)는 지난 회차 결과와 사용자 지시가 같은 발언록에 들어 있다.
 */
export function buildPipelinePrompt(input: Parameters<typeof pipelinePrompt>[0]): ReturnType<typeof pipelinePrompt> {
  return withLanguage(currentLanguage(), () => pipelinePrompt(input));
}

function pipelinePrompt(input: {
  plan: Pick<StoredMeeting, "topic" | "seats" | "rounds" | "workDir">;
  seat: MeetingSeat;
  step: MeetingStep;
  transcript: TranscriptEntry[];
  topicExtra?: string;
  materials?: string;
}): { prompt: string; carry: ChatCarryInfo } {
  const { plan, seat, step } = input;
  const order = (name: string, seatId?: string) => {
    const byId = seatId ? plan.seats.findIndex((s) => s.id === seatId) : -1;
    return (byId >= 0 ? byId : plan.seats.findIndex((s) => s.name === name)) + 1;
  };
  const total = plan.seats.length;
  const mine = order(seat.name, seat.id);
  const label = (e: TranscriptEntry) => {
    if (e.kind === "user") return t("prompt.step.entry.user");
    const n = e.stepNumber ?? order(e.name, e.seatId);
    const role = e.role ?? plan.seats.find((s) => e.seatId ? s.id === e.seatId : s.name === e.name)?.role;
    const run = plan.rounds > 1 || e.round > 1 ? t("prompt.step.run", { n: e.round }) : "";
    return `(${run}${n > 0 ? t("prompt.step.resultOf", { n }) : t("prompt.step.result")} · ${e.name}${role ? ` · ${role}` : ""})`;
  };
  let lines = input.transcript.map((e) => `${label(e)}\n${e.text}`);
  const join = (ls: string[]) => ls.join("\n\n---\n\n");
  let dropped = 0;
  while (lines.length > 1 && join(lines).length > PIPELINE_PROMPT_LIMITS.resultsChars) {
    lines = lines.slice(1);
    dropped += 1;
  }
  let results = join(lines);
  let mode: ChatCarryInfo["mode"] = lines.length ? "verbatim" : "none";
  if (results.length > PIPELINE_PROMPT_LIMITS.resultsChars) {
    results = `${results.slice(0, PIPELINE_PROMPT_LIMITS.resultsChars)}\n${t("prompt.cut")}`;
    mode = "truncated";
  }
  if (dropped) {
    results = `${t("prompt.step.dropped", { n: dropped })}\n\n${results}`;
    mode = "truncated";
  }
  const steps = plan.seats.map((s, i) => `${i + 1}. ${s.name}${s.name === seatTargetLabel(s) ? "" : ` (${seatTargetLabel(s)})`} — ${s.role ?? t("prompt.step.noRole")}`).join("\n");
  const blocks = [
    t("prompt.step.head"),
    `${t("prompt.step.task", { task: plan.topic })}${input.topicExtra ? `\n${input.topicExtra}` : ""}`,
    `${t("prompt.step.list")}\n${steps}`,
  ];
  // 모델 서비스가 맡은 단계는 도구가 없다 — 작업 폴더를 알리지 않고, 만들 내용을 글로 내게 한다.
  const tools = !isServiceId(seat.target);
  if (tools && plan.workDir) blocks.push(t("prompt.step.workDir", { dir: plan.workDir }));
  if (results) blocks.push(`${t("prompt.step.results")}\n${results}`);
  if (input.materials) blocks.push(input.materials);
  const last = mine === total;
  blocks.push(
    [
      t("prompt.step.yours"),
      t("prompt.step.you", { mine, total, name: seat.name, role: seat.role ?? t("prompt.step.yourPart") }),
      step.round > 1 ? t("prompt.step.rerun", { n: step.round }) : mine === 1 ? t("prompt.step.first") : t("prompt.step.next"),
      t("prompt.step.userNote"),
      last ? t("prompt.step.last") : t("prompt.step.handover"),
      t("prompt.step.honest"),
      ...(tools ? [] : [t("prompt.work.noTools"), t("prompt.work.textOnly")]),
    ].join("\n")
  );
  const turns = input.transcript.filter((e) => e.kind === "user").length + 1;
  return { prompt: blocks.join("\n\n"), carry: { mode, turns: mode === "none" ? 0 : turns, chars: results.length } };
}

/** 자리 이름이 대상 이름에서 자동으로 붙은 것인지("Codex", "Codex 2"). 사용자가 적은 이름은 대상을 바꿔도 그대로 둔다. */
export function isAutoSeatName(name: string, label: string): boolean {
  if (name === label) return true;
  return name.startsWith(`${label} `) && /^[1-9]\d*$/.test(name.slice(label.length + 1));
}

/** 대상을 바꾼 자리에 새로 붙일 이름: 새 대상 이름, 다른 자리가 이미 쓰면 뒤에 번호(2부터). */
export function autoSeatName(label: string, taken: readonly string[]): string {
  if (!taken.includes(label)) return label;
  for (let n = 2; ; n += 1) {
    const name = `${label} ${n}`;
    if (!taken.includes(name)) return name;
  }
}

/** 자리 이름을 채운다. 비어 있으면 대상 이름, 같은 이름이 겹치면 뒤에 번호. */
export function nameSeats<T extends { target: MeetingSeat["target"]; name?: string; targetLabel?: string }>(seats: T[]): string[] {
  const base = seats.map((s) => (s.name && s.name.trim() ? s.name.trim() : seatTargetLabel(s)));
  const total = new Map<string, number>();
  for (const name of base) total.set(name, (total.get(name) ?? 0) + 1);
  const seen = new Map<string, number>();
  return base.map((name) => {
    if ((total.get(name) ?? 0) < 2) return name;
    const n = (seen.get(name) ?? 0) + 1;
    seen.set(name, n);
    return n === 1 ? name : `${name} ${n}`;
  });
}
