import {
  targetLabel,
  type ChatCarryInfo,
  type ChatMeeting,
  type ChatRunMeta,
  type MeetingFacilitator,
  type MeetingMode,
  type MeetingPart,
  type MeetingSeat,
  type MeetingSpeak,
  type MeetingState,
} from "./types.ts";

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
 */

export const FACILITATOR_SEAT_ID = "f";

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
  /** 열린 회의: 바퀴 수를 미리 정하지 않는다. 사용자 글마다 켜진 자리가 한 번씩 답한다(types.ts ChatMeeting.open). */
  open?: boolean;
  /** 주제 없이 방만 열 때의 접수 번호 — 같은 요청이 두 번 와도 방을 하나만 만든다(이때는 접수 번호를 걸 질문이 없다). */
  createRequestId?: string;
  /** 없으면 회의. pipeline 은 단계 진행 — 자리 순서가 단계이고 한 번 돈다. */
  mode?: MeetingMode;
  /** pipeline 의 공용 작업 폴더. */
  workDir?: string;
  topic: string;
  seats: MeetingSeat[];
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
}

export function seatOf(plan: Pick<StoredMeeting, "seats" | "facilitator">, seatId: string): MeetingSeat | null {
  if (seatId === FACILITATOR_SEAT_ID) return plan.facilitator.type === "seat" ? plan.facilitator.seat : null;
  return plan.seats.find((s) => s.id === seatId) ?? null;
}

/**
 * 진행 상태(running)에서 다음에 실행할 발언을 정한다.
 * 실행할 발언이 없으면 step 은 null 이고 plan.state 가 waiting 또는 done 으로 바뀌어 있다.
 */
export function settle(input: StoredMeeting): { plan: StoredMeeting; step: MeetingStep | null } {
  const plan: StoredMeeting = { ...input, cursor: { ...input.cursor } };
  if (plan.conclude) {
    if (seatOf(plan, plan.conclude)) {
      return { plan, step: { seatId: plan.conclude, part: "conclude", round: Math.max(1, Math.min(plan.cursor.round, plan.rounds)) } };
    }
    delete plan.conclude;
  }
  for (;;) {
    if (plan.cursor.round > plan.rounds) return { plan: { ...plan, state: "done" }, step: null };
    // 앉은 순서에서 아직 차례가 지나지 않은 첫 자리. 쉬는 자리는 지나간 것으로 적고 넘어간다.
    const passed = passedSeatIds(plan);
    let next: MeetingSeat | undefined;
    for (const seat of plan.seats) {
      if (passed.includes(seat.id)) continue;
      if (!seat.off) {
        next = seat;
        break;
      }
      passed.push(seat.id);
    }
    setPassed(plan, plan.cursor.round, passed);
    if (next) return { plan, step: { seatId: next.id, part: "speak", round: plan.cursor.round } };
    const last = plan.cursor.round >= plan.rounds;
    if (plan.facilitator.type === "seat") {
      return { plan, step: { seatId: FACILITATOR_SEAT_ID, part: last ? "conclude" : "facilitate", round: plan.cursor.round } };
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
    return { ...plan, state: "done" };
  }
  if (step.part === "speak") {
    const passed = passedSeatIds(plan);
    if (!passed.includes(step.seatId)) passed.push(step.seatId);
    setPassed(plan, plan.cursor.round, passed);
  } else setPassed(plan, plan.cursor.round + 1, []);
  return plan;
}

/** 이번 바퀴에 말할 자리(켜진 자리)와 말할 순서. */
export function roundSeats(plan: Pick<StoredMeeting, "seats">): MeetingSeat[] {
  return plan.seats.filter((s) => !s.off);
}

/**
 * 다음에 시작할 발언들. 차례로 도는 바퀴는 하나, 동시에 도는 바퀴는 아직 차례가 지나지 않은 켜진 자리 전부(자리 순서).
 * 바퀴의 첫 발언을 정할 때 그 바퀴의 방식과 순서를 굳힌다(roundPlan). 동시 차례는 그때 켜진 자리가 함께 답한다 —
 * 그때 쉬던 자리는 이번 바퀴를 지나간 것으로 적는다(도중에 켜도 다음 차례부터 말한다). 단계 진행은 늘 하나씩이다.
 */
export function settleSteps(input: StoredMeeting): { plan: StoredMeeting; steps: MeetingStep[] } {
  const settled = settle(input);
  const step = settled.step;
  let plan = settled.plan;
  if (!step) return { plan, steps: [] };
  if (step.part !== "speak" || plan.mode === "pipeline") return { plan, steps: [step] };
  if (plan.roundPlan?.round !== step.round) {
    const mode: MeetingSpeak = plan.speak === "parallel" ? "parallel" : "sequential";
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
  // 굳힌 순서에 없는 자리는 그 뒤에, 지금 앉은 순서로.
  const slotOf = (id: string) => {
    const at = round.order.indexOf(id);
    return at >= 0 ? at : round.order.length + plan.seats.findIndex((s) => s.id === id);
  };
  const steps = roundSeats(plan)
    .filter((s) => !passed.includes(s.id))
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
  };
  if (plan.state !== "done" && plan.state !== "ready") {
    const flying = [...(plan.pendings ?? [])].sort((a, b) => (a.step.slot ?? 0) - (b.step.slot ?? 0));
    const next = plan.pending?.step ?? flying[0]?.step ?? settle({ ...plan, state: "running" }).step;
    if (next) out.next = { round: next.round, seatId: next.seatId, part: next.part };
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
  if (plan.note) out.note = plan.note;
  return out;
}

// ── 발언 요청문 ───────────────────────────────────────────────────────

export type TranscriptEntry =
  | { kind: "user"; text: string }
  | { kind: "speech"; name: string; round: number; part: MeetingPart; text: string; /** 말한 자리. 자리의 도구를 바꿔 이름이 달라진 뒤에도 그 단계의 결과로 찾는다. */ seatId?: string };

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

function seatLine(seat: MeetingSeat): string {
  const model = seatTargetLabel(seat);
  const who = seat.name === model ? seat.name : `${seat.name} (${model})`;
  const line = seat.role ? `- ${who} — 역할: ${seat.role}` : `- ${who}`;
  return seat.off ? `${line} (지금은 쉬는 중 — 이번에는 발언하지 않습니다)` : line;
}

function entryLabel(entry: TranscriptEntry): string {
  if (entry.kind === "user") return "(사용자)";
  if (entry.part === "facilitate") return `(${entry.round}바퀴 정리 · 간사 ${entry.name})`;
  if (entry.part === "conclude") return `(결론 · ${entry.name})`;
  return `(${entry.round}바퀴 · ${entry.name})`;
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
      ? renderEntry(e, `${e.text.slice(0, cut)}\n(이하 생략, 전체 ${e.text.length}자)`)
      : renderEntry(e)
  );
  let dropped = 0;
  while (lines.length > 1 && join(lines).length > limit) {
    lines = lines.slice(1);
    dropped += 1;
  }
  let text = join(lines);
  if (text.length > limit) text = `${text.slice(0, limit)}\n(이하 생략)`;
  if (dropped) text = `(앞의 발언 ${dropped}개는 분량 때문에 뺐습니다.)\n\n${text}`;
  return { text, mode: "truncated", dropped };
}

function instruction(part: MeetingPart, round: number, rounds: number, hasEarlierSpeech: boolean): string {
  if (part === "facilitate") {
    return `당신은 이 회의의 간사입니다. ${round}바퀴 발언에서 의견이 모인 점과 갈린 점을 정리하고, 다음 바퀴에서 다룰 쟁점을 한두 개 제시하십시오. 당신의 의견은 넣지 마십시오.`;
  }
  if (part === "conclude") {
    return "회의 전체를 정리하십시오. 결론, 의견이 모인 점, 남은 이견(누가 어떤 입장인지), 다음에 할 일 순서로 쓰십시오. 발언에 없던 내용을 지어 넣지 마십시오.";
  }
  const lines: string[] = [];
  if (!hasEarlierSpeech) lines.push("주제에 대한 당신의 의견을 말하십시오.");
  else lines.push("앞 발언을 읽고 동의하는 점, 반박할 점, 빠진 점을 짚은 뒤 당신의 의견을 말하십시오. 앞에서 나온 말을 되풀이하지 마십시오.");
  if (rounds > 1 && round >= rounds) lines.push("마지막 바퀴입니다. 최종 입장을 분명히 하십시오.");
  return lines.join(" ");
}

export function buildMeetingPrompt(input: {
  plan: Pick<StoredMeeting, "topic" | "seats" | "facilitator" | "rounds" | "open">;
  seat: MeetingSeat;
  step: MeetingStep;
  /** 주제 뒤의 발언록(사용자 발언 포함), 시간 순. */
  transcript: TranscriptEntry[];
  /** 주제에 붙은 첨부 줄("첨부 파일: 경로"). */
  topicExtra?: string;
  /** 서비스 자리에 보낼 때: 붙인 글 파일의 내용 묶음. 자기 차례 안내 앞에 넣는다. */
  materials?: string;
}): { prompt: string; carry: ChatCarryInfo } {
  const { plan, seat, step } = input;
  const facilitator =
    plan.facilitator.type === "seat"
      ? `간사: ${plan.facilitator.seat.name} (${seatTargetLabel(plan.facilitator.seat)})`
      : plan.facilitator.type === "user"
        ? "간사: 사용자"
        : "간사: 없음";
  const fitted = fitTranscript(input.transcript, step.round);
  const isFacilitator = step.seatId === FACILITATOR_SEAT_ID;
  const limit = step.part === "conclude" ? MEETING_PROMPT_LIMITS.concludeChars : MEETING_PROMPT_LIMITS.speechChars;
  const hasEarlierSpeech = input.transcript.some((e) => e.kind === "speech");
  const blocks = [
    "[회의]\n여러 참석자가 한 주제를 놓고 차례로 발언하는 회의입니다. 아래 발언록은 다른 참석자들이 실제로 한 말입니다.",
    `주제: ${plan.topic}${input.topicExtra ? `\n${input.topicExtra}` : ""}`,
    `참석자:\n${plan.seats.map(seatLine).join("\n")}\n${plan.open ? `진행: ${step.round}번째 차례 (정해 둔 바퀴 수 없음 — 사용자가 글을 보낼 때마다 한 번씩 답합니다)` : `${facilitator}\n진행: 전체 ${plan.rounds}바퀴 중 ${step.round}바퀴째`}`,
  ];
  if (fitted.text) blocks.push(`[지금까지의 발언]\n${fitted.text}`);
  if (input.materials) blocks.push(input.materials);
  blocks.push(
    [
      "[당신의 차례]",
      isFacilitator ? `당신은 간사 "${seat.name}"입니다.` : `당신은 참석자 "${seat.name}"입니다.${seat.role ? ` 맡은 역할: ${seat.role}` : ""}`,
      instruction(step.part, step.round, plan.open ? Number.POSITIVE_INFINITY : plan.rounds, hasEarlierSpeech),
      step.part === "speak" && step.parallel ? "다른 참석자도 지금 같은 글에 동시에 답하고 있습니다. 서로의 이번 답은 보지 못합니다." : null,
      "(사용자)로 표시된 글은 회의를 연 사람의 지시입니다. 그대로 따르십시오.",
      `발언 내용만 ${limit}자 안팎으로 쓰십시오. 인사, 자기소개, "발언하겠습니다" 같은 말은 쓰지 않습니다.`,
      "의견을 나누는 자리입니다. 파일을 만들거나 고치지 마십시오. 사실 확인에 필요한 검색과 읽기는 해도 됩니다.",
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
export function buildPipelinePrompt(input: {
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
    if (e.kind === "user") return "(사용자 지시)";
    const n = order(e.name, e.seatId);
    const role = plan.seats[n - 1]?.role;
    const run = plan.rounds > 1 || e.round > 1 ? `${e.round}회차 ` : "";
    return `(${run}${n > 0 ? `${n}단계` : "단계"} 결과 · ${e.name}${role ? ` · ${role}` : ""})`;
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
    results = `${results.slice(0, PIPELINE_PROMPT_LIMITS.resultsChars)}\n(이하 생략)`;
    mode = "truncated";
  }
  if (dropped) {
    results = `(앞의 결과 ${dropped}개는 분량 때문에 뺐습니다.)\n\n${results}`;
    mode = "truncated";
  }
  const steps = plan.seats.map((s, i) => `${i + 1}. ${s.name}${s.name === seatTargetLabel(s) ? "" : ` (${seatTargetLabel(s)})`} — ${s.role ?? "맡은 일 없음"}`).join("\n");
  const blocks = [
    "[단계 작업]\n한 과제를 여러 담당자가 단계별로 이어서 처리합니다. 앞 단계의 결과가 다음 단계의 입력입니다. 아래 결과는 앞 단계 담당자가 실제로 낸 것입니다.",
    `과제: ${plan.topic}${input.topicExtra ? `\n${input.topicExtra}` : ""}`,
    `단계:\n${steps}`,
  ];
  if (plan.workDir) blocks.push(`작업 폴더: ${plan.workDir}\n파일을 만들 때는 이 폴더 안에 만드십시오. 앞 단계가 만든 파일도 여기에 있습니다.`);
  if (results) blocks.push(`[앞 단계의 결과]\n${results}`);
  if (input.materials) blocks.push(input.materials);
  const last = mine === total;
  blocks.push(
    [
      "[당신의 단계]",
      `당신은 ${mine}단계(전체 ${total}단계) 담당 "${seat.name}"입니다. 맡은 일: ${seat.role ?? "과제에서 당신 몫을 하십시오."}`,
      step.round > 1 ? `${step.round}회차입니다. 지난 회차 결과와 사용자 지시를 반영해 당신의 단계를 다시 하십시오.` : mine === 1 ? "첫 단계입니다. 과제에서 당신이 맡은 일을 하십시오." : "앞 단계의 결과를 입력으로 받아 당신이 맡은 일만 하십시오. 앞 단계를 다시 하지 마십시오. 앞 결과에 문제가 있으면 무엇이 문제인지 적고, 할 수 있는 데까지 진행하십시오.",
      "(사용자 지시)로 표시된 글은 과제를 맡긴 사람의 지시입니다. 그대로 따르십시오.",
      last ? "마지막 단계입니다. 최종 결과와, 만든 파일이 있으면 절대 경로, 확인하지 못한 점을 적으십시오." : "당신의 결과는 다음 단계 담당자가 그대로 받아 씁니다. 결과물 자체를 빠짐없이 쓰고, 만든 파일이 있으면 절대 경로를 적으십시오.",
      "실제로 하지 않은 일을 한 것처럼 쓰지 마십시오. 못 한 일은 못 했다고 쓰십시오.",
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
