/**
 * 화면 상태. 스냅샷과 순번 기록(ChatEvent)을 합치는 순수 함수만 둔다.
 * 같은 기록이 두 번 와도, 순서가 섞여 와도 결과가 같다(id 가 lastEventId 보다 큰 것만 id 순으로 반영).
 */
import { messageMap, t } from "./i18n/index.ts";
import { decisionLine, orderParallel, parseFacilitatorDecision } from "./meetingPlan.ts";
import { parsePipelineText } from "./pipelineParse.ts";
import { CHAT_LIMITS, MEETING_LIMITS, isServiceId, isTargetId } from "./types.ts";
import type {
  ChatConversationSummary,
  ChatEvent,
  ChatMeeting,
  ChatRun,
  ChatRunUsage,
  ChatSnapshot,
  ChatTargetId,
  ChatTargetInfo,
  ChatTargetSelection,
  ChatTurn,
  CreateMeetingResponse,
  MeetingActionResponse,
  MeetingMode,
  MeetingOutput,
  MeetingSeat,
  MeetingSeatInput,
  MeetingSpeak,
  SendTurnResponse,
} from "./types.ts";

export interface ChatClientState {
  conversation: ChatConversationSummary | null;
  turns: ChatTurn[];
  runs: Record<string, ChatRun>;
  /** 회의실 대화일 때만. 스냅샷·meeting.updated 기록·회의 조작 응답으로 바뀐다. */
  meeting: ChatMeeting | null;
  lastEventId: number;
}

export const EMPTY_CHAT_STATE: ChatClientState = {
  conversation: null,
  turns: [],
  runs: {},
  meeting: null,
  lastEventId: 0,
};

/* ---------- 계약 보정 ----------
 * 서버가 새 필드(attachments·participants·steps)를 아직 보내지 않아도 화면이 깨지지 않게 빈 값으로 채운다. */

export function normalizeTurn(turn: ChatTurn): ChatTurn {
  return Array.isArray(turn.attachments) && Array.isArray(turn.targets)
    ? turn
    : { ...turn, targets: Array.isArray(turn.targets) ? turn.targets : [], attachments: Array.isArray(turn.attachments) ? turn.attachments : [] };
}

export function normalizeRun(run: ChatRun): ChatRun {
  return Array.isArray(run.steps) && run.carry ? run : { ...run, steps: Array.isArray(run.steps) ? run.steps : [], carry: run.carry ?? { mode: "none", turns: 0, chars: 0 } };
}

export function normalizeConversation(conversation: ChatConversationSummary): ChatConversationSummary {
  return Array.isArray(conversation.participants) ? conversation : { ...conversation, participants: [] };
}

/**
 * 같은 실행을 두 경로(순번 기록 / 전송·중단 응답)로 받았을 때 고르는 규칙.
 * - 이미 끝난 것으로 아는 실행은 "진행 중" 사본으로 되돌리지 않는다(중간 개입으로 중단된 실행의 늦은 사본).
 * - 순번 밖 응답(outOfBand)의 진행 중 사본은 기록으로 이미 쌓은 부분 답을 덮지 않는다.
 */
export function preferRun(existing: ChatRun | undefined, incoming: ChatRun, outOfBand: boolean): ChatRun {
  if (!existing) return normalizeRun(incoming);
  if (existing.status !== "running") return existing;
  if (incoming.status !== "running") return normalizeRun(incoming);
  return outOfBand ? existing : normalizeRun(incoming);
}

export function stateFromSnapshot(snapshot: ChatSnapshot): ChatClientState {
  const runs: Record<string, ChatRun> = {};
  for (const run of snapshot.runs) runs[run.id] = normalizeRun(run);
  return {
    conversation: normalizeConversation(snapshot.conversation),
    turns: snapshot.turns.map(normalizeTurn).sort((a, b) => a.seq - b.seq),
    runs,
    meeting: snapshot.meeting ?? null,
    lastEventId: snapshot.lastEventId,
  };
}

function upsertTurn(turns: ChatTurn[], rawTurn: ChatTurn): ChatTurn[] {
  const turn = normalizeTurn(rawTurn);
  const index = turns.findIndex((candidate) => candidate.id === turn.id);
  const next = index >= 0 ? turns.map((candidate, i) => (i === index ? turn : candidate)) : [...turns, turn];
  return next.sort((a, b) => a.seq - b.seq);
}

function appendStep(run: ChatRun, at: string, text: string): ChatRun["steps"] {
  const steps = [...run.steps, { at, text }];
  return steps.length > CHAT_LIMITS.maxSteps ? steps.slice(steps.length - CHAT_LIMITS.maxSteps) : steps;
}

function applyOne(state: ChatClientState, event: ChatEvent): ChatClientState {
  switch (event.type) {
    case "turn.created": {
      const runs = { ...state.runs };
      for (const run of event.runs) runs[run.id] = preferRun(runs[run.id], run, false);
      return { ...state, turns: upsertTurn(state.turns, event.turn), runs };
    }
    case "run.started":
      return { ...state, runs: { ...state.runs, [event.run.id]: preferRun(state.runs[event.run.id], event.run, false) } };
    case "run.finished":
      return { ...state, runs: { ...state.runs, [event.run.id]: normalizeRun(event.run) } };
    // 끝난 실행에 늦게 도착한 조각은 버린다 — 중단 응답으로 최종 답을 먼저 받은 경우 같은 글이 두 번 붙는다.
    case "run.delta": {
      const run = state.runs[event.runId];
      if (!run || run.status !== "running") return state;
      return { ...state, runs: { ...state.runs, [run.id]: { ...run, text: run.text + event.text } } };
    }
    case "run.replace": {
      const run = state.runs[event.runId];
      if (!run || run.status !== "running") return state;
      return { ...state, runs: { ...state.runs, [run.id]: { ...run, text: event.text } } };
    }
    case "run.status": {
      const run = state.runs[event.runId];
      if (!run || run.status !== "running") return state;
      const next: ChatRun = { ...run, statusText: event.text };
      if (event.step) next.steps = appendStep(run, event.at, event.text);
      return { ...state, runs: { ...state.runs, [run.id]: next } };
    }
    case "meeting.updated":
      return { ...state, meeting: event.meeting };
    default:
      return state;
  }
}

/** lastEventId 보다 큰 기록만 id 순서대로 반영한다. 모르는 runId 는 무시하되 lastEventId 는 올린다. */
export function applyEvents(state: ChatClientState, events: readonly ChatEvent[]): ChatClientState {
  const fresh = events.filter((event) => event.id > state.lastEventId).sort((a, b) => a.id - b.id);
  let next = state;
  let last = state.lastEventId;
  for (const event of fresh) {
    if (event.id <= last) continue; // 같은 묶음 안의 중복
    next = applyOne(next, event);
    last = event.id;
  }
  return last === state.lastEventId ? state : { ...next, lastEventId: last };
}

/**
 * 전송 응답(202). turn.created 기록과 둘 다 와도 겹치지 않는다.
 * 읽은 위치(lastEventId)는 올리지 않는다 — 응답의 id 는 이 질문의 turn.created 기록 id 라,
 * 그 앞에 아직 읽지 않은 다른 실행의 기록이 있으면 건너뛰게 된다. 위치는 기록을 읽을 때만 올린다.
 */
export function applySendResponse(state: ChatClientState, response: SendTurnResponse): ChatClientState {
  const runs = { ...state.runs };
  for (const run of response.runs) runs[run.id] = preferRun(runs[run.id], run, true);
  const known = state.turns.some((turn) => turn.id === response.turn.id);
  return { ...state, turns: known ? state.turns : upsertTurn(state.turns, response.turn), runs };
}

/** 종합·중단 요청 응답. 읽은 위치는 올리지 않는다(applySendResponse 와 같은 이유). */
export function applyRunAccepted(state: ChatClientState, run: ChatRun): ChatClientState {
  return { ...state, runs: { ...state.runs, [run.id]: preferRun(state.runs[run.id], run, true) } };
}

/**
 * 이 대화의 실행들이 알려 준 context length 를 한 글로 줄인 것(대상·모델·값). 이 글이 바뀌면 새 값이 온 것이다 —
 * 화면은 그때 대상 목록을 다시 읽어 고르는 곳의 값을 맞춘다. 알려 준 값이 없으면 빈 글.
 */
export function reportedContextKey(state: ChatClientState): string {
  const seen = new Set<string>();
  for (const run of Object.values(state.runs)) {
    if (run.usage?.contextWindow) seen.add(`${run.target}|${run.model ?? ""}|${run.servedModel ?? ""}|${run.usage.contextWindow}`);
  }
  return [...seen].sort().join("\n");
}

export function hasRunningRun(state: ChatClientState): boolean {
  return Object.values(state.runs).some((run) => run.status === "running");
}

/**
 * 기록을 계속 읽어야 하는 상태인지. 회의는 발언과 발언 사이에 실행 중인 것이 잠깐 없다 —
 * 그 틈에 읽기를 멈추면 다음 발언이 화면에 오지 않는다.
 */
export function isChatLive(state: ChatClientState): boolean {
  return state.meeting?.state === "running" || hasRunningRun(state);
}

export function runsOfTurn(state: ChatClientState, turnId: string): ChatRun[] {
  return Object.values(state.runs)
    .filter((run) => run.turnId === turnId)
    .sort((a, b) => (a.startedAt === b.startedAt ? (a.id < b.id ? -1 : 1) : a.startedAt < b.startedAt ? -1 : 1));
}

/** 대상별 가장 최근 실행(답·종합 모두). 머리 캐릭터의 상태에 쓴다. */
export function latestRunByTarget(state: ChatClientState): Partial<Record<ChatTargetId, ChatRun>> {
  const latest: Partial<Record<ChatTargetId, ChatRun>> = {};
  for (const run of Object.values(state.runs)) {
    const current = latest[run.target];
    const runLive = run.status === "running";
    const currentLive = current?.status === "running";
    // 진행 중인 실행이 끝난 실행보다 먼저, 같으면 나중에 시작한 것.
    if (!current || (runLive && !currentLive) || (runLive === currentLive && run.startedAt > current.startedAt)) {
      latest[run.target] = run;
    }
  }
  return latest;
}

/* ---------- 회의실 ---------- */

/**
 * 회의를 만든 응답(202)으로 새 대화의 첫 상태를 만든다. 읽은 위치는 0 — 이 대화의 기록을 처음부터 읽는다.
 * 주제 없이 방만 열었으면(state "ready") 응답에 질문이 없다 — 발언록은 빈 채로 시작한다.
 */
export function stateFromMeetingCreated(response: CreateMeetingResponse): ChatClientState {
  return {
    ...EMPTY_CHAT_STATE,
    conversation: normalizeConversation(response.conversation),
    turns: response.turn ? [normalizeTurn(response.turn)] : [],
    meeting: response.meeting,
  };
}

/** 회의 조작·발언 응답. 읽은 위치는 올리지 않는다(applySendResponse 와 같은 이유). */
export function applyMeetingResponse(state: ChatClientState, response: MeetingActionResponse): ChatClientState {
  const turn = response.turn;
  const turns = turn && !state.turns.some((candidate) => candidate.id === turn.id) ? upsertTurn(state.turns, turn) : state.turns;
  return { ...state, meeting: response.meeting, turns };
}

/** 자리 id → 자리. 모델 간사("f")도 찾는다. */
export function meetingSeat(meeting: ChatMeeting, seatId: string): MeetingSeat | undefined {
  if (meeting.facilitator.type === "seat" && meeting.facilitator.seat.id === seatId) return meeting.facilitator.seat;
  if (meeting.writer?.seat?.id === seatId) return meeting.writer.seat;
  return meeting.seats.find((seat) => seat.id === seatId) ?? meeting.auto?.workers?.find(s => s.id === seatId);
}

/**
 * 참석자 한 자리를 한 칸 앞(-1)이나 뒤(1)로 옮긴 자리 id 순서. 끝에 있어 옮길 수 없으면 null.
 * 서버에는 이 순서 전체를 보낸다(reorder).
 */
export function movedSeatOrder(meeting: ChatMeeting, seatId: string, delta: -1 | 1): string[] | null {
  const ids = meeting.seats.map((seat) => seat.id);
  const from = ids.indexOf(seatId);
  const to = from + delta;
  if (from < 0 || to < 0 || to >= ids.length) return null;
  [ids[from], ids[to]] = [ids[to], ids[from]];
  return ids;
}

/** 서버 응답을 기다리는 동안 먼저 그릴 회의: 참석자 순서를 바꾼 것. seatIds 가 지금 자리와 다르면 그대로 둔다. */
export function withSeatOrder(meeting: ChatMeeting, seatIds: readonly string[]): ChatMeeting {
  const byId = new Map(meeting.seats.map((seat) => [seat.id, seat]));
  if (seatIds.length !== byId.size || new Set(seatIds).size !== seatIds.length || !seatIds.every((id) => byId.has(id))) return meeting;
  return { ...meeting, seats: seatIds.map((id) => byId.get(id)!) };
}

/**
 * 서버 응답을 기다리는 동안 먼저 그릴 회의: 한 자리의 대상·모델·강도를 바꾼 것(간사 자리 포함).
 * 이름은 건드리지 않는다 — 대상이 바뀌어 이름이 달라지는지는 서버가 정하고 응답으로 온다. 서비스 자리의 이름표(targetLabel)만 받은 값으로 맞춘다.
 */
export function withSeatSelection(meeting: ChatMeeting, seatId: string, selection: ChatTargetSelection, targetLabel?: string): ChatMeeting {
  const change = (seat: MeetingSeat): MeetingSeat => {
    const { target: _target, targetLabel: _label, model: _model, effort: _effort, ...kept } = seat;
    void _target; void _label; void _model; void _effort;
    return {
      ...kept,
      target: selection.id,
      ...(isServiceId(selection.id) && targetLabel ? { targetLabel } : {}),
      ...(selection.model ? { model: selection.model } : {}),
      ...(selection.effort ? { effort: selection.effort } : {}),
    };
  };
  if (meeting.facilitator.type === "seat" && meeting.facilitator.seat.id === seatId) {
    return { ...meeting, facilitator: { type: "seat", seat: change(meeting.facilitator.seat) } };
  }
  if (!meeting.seats.some((seat) => seat.id === seatId)) return meeting;
  return { ...meeting, seats: meeting.seats.map((seat) => (seat.id === seatId ? change(seat) : seat)) };
}

/** 발언 방식을 바꾼 회의 — 응답을 기다리는 동안 먼저 그릴 값이다. 차례로(기본)는 칸을 비운다(서버와 같은 모양). */
export function withMeetingSpeak(meeting: ChatMeeting, mode: MeetingSpeak): ChatMeeting {
  if ((meeting.speak ?? "sequential") === mode) return meeting;
  const { speak: _speak, ...rest } = meeting;
  void _speak;
  return mode === "parallel" ? { ...rest, speak: "parallel" } : rest;
}

/**
 * 자리 줄의 발언 방식 토글이 보일 값. 자동 회의가 도는 중에는 간사가 바퀴마다 정하므로 간사가 정한 값을 보이고 잠근다.
 * 단계 진행에는 토글이 없다(null).
 */
export function meetingSpeakToggle(meeting: ChatMeeting): { mode: MeetingSpeak; locked: boolean } | null {
  if (isPipelineMeeting(meeting)) return null;
  if (isAutoMeeting(meeting) && meeting.facilitator.type === "seat" && !meeting.facilitator.seat.off) return { mode: meeting.auto?.next?.mode ?? "sequential", locked: true };
  return { mode: meeting.speak ?? "sequential", locked: false };
}

/** 자동 회의로 연 회의인지(진행 중이든 끝났든). */
export function isAutoMeeting(meeting: ChatMeeting | null | undefined): boolean {
  return !!meeting?.auto && meeting.mode !== "pipeline";
}

/** 자동 진행이 아직 켜져 있는지(간사가 다음을 정하는 중). 결론이 나면 꺼진다. */
export function isAutoRunning(meeting: ChatMeeting | null | undefined): boolean {
  return isAutoMeeting(meeting) && meeting!.auto!.on;
}

/** 좁은 화면에서 발언 방식 토글을 자리 줄 끝이 아니라 "참석자 순서·모델" 패널에 두는 자리 수(간사 자리 포함). 자리 줄이 넓어지지 않게 한다. */
export const SPEAK_TOGGLE_IN_PANEL_SEATS = 5;

/** 자리 줄에 그리는 자리 수: 참석자 + 간사(모델이든 사용자든). */
export function meetingStripSeatCount(meeting: ChatMeeting): number {
  return meeting.seats.length + (meeting.facilitator.type === "none" ? 0 : 1);
}

/** 참석하지 않고 작성만 맡은 모델의 자리. 지금 작성자로 정해 두었거나 쓴 발언이 있을 때만(자리 줄·토큰에 보인다). */
export function outsideWriterSeat(meeting: ChatMeeting, latestBySeat: Record<string, ChatRun>): MeetingSeat | null {
  const seat = meeting.writer?.seat;
  return seat && (meeting.writer?.seatId === seat.id || latestBySeat[seat.id]) ? seat : null;
}

/** 작성 맡기기에서 처음에 골라 둘 자리: 이 회의에서 마지막으로 고른 작성자, 없으면 간사, 간사도 없으면 첫 자리. */
export function meetingWriterSeatId(meeting: ChatMeeting): string {
  const chosen = meeting.writer?.seatId;
  return chosen && meetingSeat(meeting, chosen) ? chosen : meetingConcludeSeats(meeting)[0]?.id ?? "";
}

const MEETING_OUTPUT_LABEL = messageMap({ minutes: "output.minutes", docx: "output.docx", xlsx: "output.xlsx", pptx: "output.pptx" });

/** 만들 것 하나의 이름("회의록", "워드"). */
export function meetingOutputLabel(output: MeetingOutput): string {
  return MEETING_OUTPUT_LABEL[output];
}

/** 작성을 맡긴 것의 이름("회의록 · PPT"). 옛 결론 정리(outputs 없음)와 자동 회의의 결론은 "결론". */
export function meetingOutputsLabel(outputs: readonly MeetingOutput[] | undefined): string {
  return outputs?.length ? outputs.map(meetingOutputLabel).join(" · ") : t("run.part.conclude");
}

/** 워드·엑셀·PPT 를 맡길 수 있는 대상인지: 명령줄 도구만 파일을 만든다. 모델 서비스에는 회의록만 맡긴다. */
export function canMakeFiles(target: ChatTargetId): boolean {
  return !isServiceId(target);
}

/** 결론을 맡길 수 있는 자리. 모델 간사가 있으면 맨 앞. */
export function meetingConcludeSeats(meeting: ChatMeeting): MeetingSeat[] {
  return meeting.facilitator.type === "seat" ? [meeting.facilitator.seat, ...meeting.seats] : meeting.seats;
}

/** 머리줄에 붙이는 간사 표시. 간사가 없으면 null. */
export function meetingFacilitatorLabel(meeting: ChatMeeting): string | null {
  if (meeting.facilitator.type === "user") return t("meeting.facilitator.me");
  if (meeting.facilitator.type === "seat") return t("meeting.facilitator.seat", { name: meeting.facilitator.seat.name });
  return null;
}

const MEETING_PART_DOING = messageMap({ speak: "meeting.doing.speak", facilitate: "meeting.doing.facilitate", conclude: "meeting.doing.conclude", open: "meeting.doing.open" });

/** 지금 하는 일. 맡긴 작성이면 만들고 있는 것을 적는다("회의록 · PPT 작성 중"). */
function partDoing(next: NonNullable<ChatMeeting["next"]>): string {
  return next.part === "conclude" && next.outputs?.length ? t("meeting.doing.writing", { what: meetingOutputsLabel(next.outputs) }) : MEETING_PART_DOING[next.part];
}

/** 방은 열렸고 첫 글(주제·과제)을 아직 받지 않았는지. 이때는 발언이 없고 아래 입력창만 둔다. */
export function isMeetingReady(meeting: ChatMeeting | null | undefined): boolean {
  return meeting?.state === "ready";
}

/** 열린 회의(채팅처럼 도는 회의)인지. 단계 진행은 열린 회의로 보지 않는다 — 단계 화면을 그대로 쓴다. */
export function isOpenMeeting(meeting: ChatMeeting | null | undefined): boolean {
  return meeting?.open === true && meeting.mode !== "pipeline";
}

/** 켜진 참석자 자리 수(간사 제외). */
export function activeSeatCount(meeting: ChatMeeting): number {
  return meeting.seats.filter((seat) => !seat.off).length;
}

/**
 * 열린 회의의 머리줄 상태. 바퀴를 쓰지 않는다: "Codex 답하는 중 · 2/3"(켜진 자리 중 몇 번째), "내 차례", "멈춤".
 * 말하는 도중에 그 자리를 꺼도 발언은 끝까지 가므로, 지금 말하는 자리는 꺼져 있어도 센다.
 */
function openMeetingStatusText(meeting: ChatMeeting): string {
  switch (meeting.state) {
    case "running": {
      const together = parallelStatusText(meeting, t("meeting.doing.answer"));
      if (together) return together;
      const next = meeting.next;
      const name = next ? meetingSeat(meeting, next.seatId)?.name : undefined;
      if (!next || !name) return t("meeting.status.running");
      if (next.part !== "speak") return t("meeting.status.seatDoing", { name, doing: partDoing(next) });
      const speaking = meeting.seats.filter((seat) => !seat.off || seat.id === next.seatId);
      const order = speaking.findIndex((seat) => seat.id === next.seatId) + 1;
      return order > 0 ? t("meeting.status.seatAnsweringOrder", { name, order, total: speaking.length }) : t("meeting.status.seatDoing", { name, doing: t("meeting.doing.answer") });
    }
    case "done":
    case "waiting":
      return t("meeting.status.myTurn");
    case "stopped":
      return t("meeting.status.stopped");
    default:
      return t("meeting.status.errorStopped");
  }
}

/**
 * 동시 차례가 도는 중이면 "3명 답하는 중 · 1/3"(지금 답하는 자리 수 · 답을 마친 자리/이번 차례에 말하는 자리 전체). 아니면 null.
 * 서버가 알려 주는 speaking(답하는 중)·spoken(마침)·failed(실패하거나 끊김)로 센다.
 * 이번 차례에 말할 자리가 하나뿐이면 차례로와 같은 글("Codex 답하는 중 · 1/1")을 쓴다.
 */
function parallelStatusText(meeting: ChatMeeting, doing: string): string | null {
  const speaking = meeting.speaking;
  if (meeting.state !== "running" || !speaking?.length || meeting.next?.part !== "speak") return null;
  const done = (meeting.spoken ?? []).filter((id) => !speaking.includes(id)).length;
  const total = done + speaking.length + (meeting.failed ?? []).filter((id) => !speaking.includes(id)).length;
  return total > 1 ? t("meeting.status.together", { n: speaking.length, doing, done, total }) : null;
}

/**
 * 자동 회의가 도는 중의 머리줄: "자동 진행 · 2/5 바퀴 · 간사 정리 중"(지금 바퀴/최대 바퀴 · 지금 하는 일).
 * 동시 차례면 "자동 진행 · 1/5 바퀴 · 3명 답하는 중 · 1/3". 멈췄으면 "… · 멈춤", "… · 오류로 멈춤".
 */
function autoMeetingStatusText(meeting: ChatMeeting, maxRounds: number): string {
  const round = Math.max(1, meeting.state === "running" ? meeting.next?.round ?? meeting.round : meeting.round);
  const head = t("meeting.status.autoHead", { round: Math.min(Math.max(1, round - (meeting.auto?.offset ?? 0)), maxRounds), max: maxRounds });
  switch (meeting.state) {
    case "running": {
      const together = parallelStatusText(meeting, t("meeting.doing.answer"));
      if (together) return `${head} · ${together}`;
      const next = meeting.next;
      const name = next ? meetingSeat(meeting, next.seatId)?.name : undefined;
      return next && name ? `${head} · ${t("meeting.status.seatDoing", { name, doing: partDoing(next) })}` : head;
    }
    case "stopped":
      return `${head} · ${t("meeting.status.stopped")}`;
    case "error":
      return `${head} · ${t("meeting.status.errorStopped")}`;
    default:
      return head;
  }
}

/**
 * 머리줄 한 줄 상태. 열린 회의: "Codex 답하는 중 · 2/3", 동시 차례면 "3명 답하는 중 · 1/3", "내 차례".
 * 자동 회의: "자동 진행 · 2/5 바퀴 · 간사 정리 중", 결론이 나면 "자동 회의 끝남 · 2바퀴".
 * 바퀴를 정해 둔 옛 회의: "2/3바퀴 · Codex 발언 중", "2/3바퀴 · 내 차례". 주제를 받기 전에는 바퀴를 쓰지 않는다.
 */
export function meetingStatusText(meeting: ChatMeeting): string {
  if (meeting.team) {
    const { phase, steps, index } = meeting.team;
    const label = phase === "work" ? t("team.work") + " " + (index + 1) + "/" + steps.length + " · " + steps[index]?.name
      : phase === "plan" ? t("team.plan") : phase === "review" ? t("team.review") : phase === "reassign" ? t("team.reassign") : t("team.done");
    return ["stopped", "error"].includes(meeting.state) ? label + " · " + t("meeting.status.stopped") : label;
  }
  if (meeting.state === "ready") return t("meeting.status.waitingTopic");
  if (isOpenMeeting(meeting)) return openMeetingStatusText(meeting);
  const auto = isAutoMeeting(meeting) ? meeting.auto : undefined;
  if (auto?.on) return autoMeetingStatusText(meeting, auto.maxRounds);
  if (auto?.direct && meeting.state === "done") return t("meeting.directDone");
  if (auto?.direct && meeting.state === "running") return t("meeting.directRunning", { name: meetingSeat(meeting, auto.direct)?.name ?? t("meeting.seatFallback") });
  if (auto?.ended && meeting.state === "done" && meeting.round <= auto.ended.rounds) return t("meeting.status.autoEnded", { rounds: auto.ended.rounds - (auto.offset ?? 0) });
  const round = meeting.state === "running" ? meeting.next?.round ?? meeting.round : meeting.round;
  const progress = t("meeting.status.progress", { round: Math.max(1, round), total: Math.max(meeting.rounds, round, 1) });
  switch (meeting.state) {
    case "running": {
      const together = parallelStatusText(meeting, t("meeting.doing.speak"));
      if (together) return `${progress} · ${together}`;
      const next = meeting.next;
      const name = next ? meetingSeat(meeting, next.seatId)?.name : undefined;
      return next && name ? `${progress} · ${t("meeting.status.seatDoing", { name, doing: partDoing(next) })}` : `${progress} · ${t("meeting.status.running")}`;
    }
    case "waiting":
      return `${progress} · ${t("meeting.status.myTurn")}`;
    case "done":
      return `${progress} · ${t("meeting.status.ended")}`;
    case "stopped":
      return `${progress} · ${t("meeting.status.stopped")}`;
    default:
      return `${progress} · ${t("meeting.status.errorStopped")}`;
  }
}

/** 자리별 가장 최근 발언. 같은 대상이 두 자리에 앉아도 자리마다 따로 본다. */
export function latestRunBySeat(state: ChatClientState): Record<string, ChatRun> {
  const latest: Record<string, ChatRun> = {};
  for (const run of Object.values(state.runs)) {
    const seatId = run.meta?.seatId;
    if (!seatId) continue;
    const current = latest[seatId];
    const runLive = run.status === "running";
    const currentLive = current?.status === "running";
    if (!current || (runLive && !currentLive) || (runLive === currentLive && run.startedAt > current.startedAt)) latest[seatId] = run;
  }
  return latest;
}

/** 자리 하나가 지금까지 쓴 토큰. 도구가 알려 준 값만 더한다 — 하나도 알려 주지 않은 항목은 비운다(0 으로 쓰지 않는다). */
export interface SeatUsage {
  inputTokens?: number;
  outputTokens?: number;
  /** 출력 토큰의 내역이라 출력에 더하지 않는다. */
  thinkingTokens?: number;
}

const USAGE_KEYS = ["inputTokens", "outputTokens", "thinkingTokens"] as const;

/** 자리별 누적 토큰(그 자리의 모든 발언). 값은 발언이 끝날 때만 바뀐다 — 도구가 끝에 한 번 알려 준다. */
export function seatUsageTotals(state: ChatClientState): Record<string, SeatUsage> {
  const totals: Record<string, SeatUsage> = {};
  for (const run of Object.values(state.runs)) {
    const seatId = run.meta?.seatId;
    if (!seatId || !run.usage) continue;
    const total = (totals[seatId] ??= {});
    for (const key of USAGE_KEYS) {
      const value = run.usage[key];
      if (typeof value === "number" && Number.isFinite(value) && value >= 0) total[key] = (total[key] ?? 0) + value;
    }
  }
  return totals;
}

/* ---------- 회의 비용 ---------- */

/** 구독 한도 한 창의 이 회의 동안 변화. 같은 계정을 다른 곳에서도 쓰므로 변화량이 이 회의만의 몫은 아니다. */
export interface MeetingCostLimit {
  /** 한도가 모델 묶음별로 따로일 때(Agy) 그 묶음의 이름. */
  group?: string;
  /** "7d"(주간), "5h"(5시간), 그 밖은 "<분>m". */
  window: string;
  /** 이 회의에서 그 도구의 가장 이른 실행이 처음 본 사용률(startPct, 없으면 usedPct). */
  fromPct: number;
  /** 가장 늦은 실행이 마지막으로 본 사용률. */
  toPct: number;
  /** 이 창의 사용률을 읽은 횟수(실행 안에서 시작값을 따로 받았으면 2부터). */
  readings?: number;
  /** 초기화 시각(ISO). 값을 알려 준 실행 가운데 가장 늦은 실행의 것. */
  resetsAt?: string;
  /** 초기화 시각이 지났다 — 이 값은 더는 "남은 양"이 아니다(지금 값은 모른다). */
  expired?: boolean;
}

/** 도구의 한도 창 가운데 남은 양이 가장 적은 창 하나. 머리줄 게이지가 이것만 본다. 초기화 시각이 지난 창은 보지 않는다. */
export interface MeetingCostTight {
  group?: string;
  window: string;
  /** 남은 양(100 − toPct, 0 아래로 내려가지 않는다). */
  remainingPct: number;
  /** 이 회의 동안 줄어든 양(toPct − fromPct). 사용률이 내려갔으면(창 초기화) 0. */
  dropPct: number;
  /** 사용률을 두 번 이상 읽었는가. 한 번뿐이면 줄어든 양을 알 수 없다 — dropPct 0 을 "변화 없음"으로 읽으면 안 된다. */
  measured: boolean;
  /**
   * 지금 속도로 몇 번 더 답할 수 있는지: floor(remainingPct ÷ (dropPct ÷ 답한 차례 수)).
   * dropPct 가 0 이면 속도를 모르므로 없다(지어내지 않는다).
   */
  turnsLeft?: number;
}

/**
 * costUsd 를 화면에서 부르는 이름.
 * 환산: 구독으로 돈 실행의 정가 셈(도구가 준 값·서버가 셈한 값 모두). 비용: 실제 API 청구.
 * 추정: 설정에 넣은 서비스 단가로 셈한 값.
 */
export type CostLabel = "환산" | "비용" | "추정";

const COST_LABEL_TEXT = messageMap({ 환산: "cost.converted", 비용: "cost.billed", 추정: "cost.estimated" });

/** 비용 종류의 화면 글. CostLabel 의 값은 종류를 가리키는 이름이고, 보이는 글은 사전에서 읽는다. */
export function costLabelText(label: CostLabel): string {
  return COST_LABEL_TEXT[label];
}

/** 종류가 붙지 않은 금액의 글: 서비스의 것이면 추정, 아니면 환산. */
export function costLabelTextOr(label: CostLabel | undefined, target?: string): string {
  return costLabelText(label ?? (target && isServiceId(target) ? "추정" : "환산"));
}

/** 실행 하나의 costUsd 이름. 한도 정보도 서버 셈 표시도 없이 비용만 있으면 실제 청구로 본다. 비용을 모르면 null. */
export function usageCostLabel(usage: ChatRunUsage | undefined): CostLabel | null {
  if (!usage || !isAmount(usage.costUsd)) return null;
  if (usage.costBasis === "service") return "추정";
  const subscribed = Array.isArray(usage.limits) && usage.limits.some((limit) => limit && isAmount(limit.usedPct));
  return usage.costEstimated === true || subscribed ? "환산" : "비용";
}

/** 도구(target) 하나가 이 회의에서 쓴 것. 도구가 알려 준 값만 더한다 — 하나도 알려 주지 않은 항목은 비운다. */
export interface MeetingCostTarget {
  target: ChatTargetId;
  /** 발언(실행) 수. 진행 중·실패·중단도 센다. */
  runs: number;
  inputTokens?: number;
  outputTokens?: number;
  /** 출력 토큰의 내역이라 출력에 더하지 않는다. */
  thinkingTokens?: number;
  costUsd?: number;
  /** costUsd 의 이름. costUsd 가 있을 때만. 실제 청구 실행이 섞여 있고 한도 정보가 한 번도 없었으면 "비용", 서비스 단가로 셈한 값뿐이면 "추정", 그 밖은 "환산". */
  costLabel?: CostLabel;
  /** 한도 사용률을 한 번이라도 알려 줬다 — 구독으로 돈 것이고, costUsd 는 청구액이 아니라 정가 환산이다. */
  subscription: boolean;
  /** 주간(7d), 5시간(5h), 그 밖의 창은 처음 본 순서. */
  limits: MeetingCostLimit[];
  /** limits 가운데 남은 양이 가장 적은 창. 한도 정보가 없으면 없다. */
  tight?: MeetingCostTight;
  /** 요금제 이름(가장 늦게 알려 준 값). */
  plan?: string;
}

export interface MeetingCost {
  inputTokens?: number;
  outputTokens?: number;
  thinkingTokens?: number;
  /** 비용을 알려 준 도구들의 합. */
  costUsd?: number;
  /** 합계의 이름. costUsd 가 있을 때만. "비용"인 도구가 하나라도 있으면 "비용". */
  costLabel?: CostLabel;
  /** 토큰은 알려 줬는데 비용은 알려 주지 않은 도구가 있다 — costUsd 는 전체가 아니다. */
  costPartial: boolean;
  /** 발언이 있는 도구만. 자리 순서(seats 를 주면), 그 밖은 처음 발언한 순서. */
  targets: MeetingCostTarget[];
}

const COST_WINDOW_ORDER = ["7d", "5h"];

function isAmount(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/** 사용률 차이의 부동소수 찌꺼기(65 − 64.2 = 0.7999…)를 없앤다. */
function roundPct(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

/** limits 가운데 남은 양이 가장 적은 창(같으면 앞의 것)과, turns 번 답하는 동안 줄어든 속도로 본 남은 횟수. */
function tightestLimit(limits: readonly MeetingCostLimit[], turns: number): MeetingCostTight | undefined {
  let tightest: MeetingCostLimit | undefined;
  for (const limit of limits) if (!limit.expired && (!tightest || limit.toPct > tightest.toPct)) tightest = limit;
  if (!tightest) return undefined;
  const remainingPct = roundPct(Math.max(0, 100 - tightest.toPct));
  const dropPct = roundPct(Math.max(0, tightest.toPct - tightest.fromPct));
  const tight: MeetingCostTight = { ...(tightest.group ? { group: tightest.group } : {}), window: tightest.window, remainingPct, dropPct, measured: (tightest.readings ?? 1) > 1 };
  if (dropPct > 0 && turns > 0) tight.turnsLeft = Math.floor(remainingPct / (dropPct / turns) + 1e-9);
  return tight;
}

/**
 * 이 회의(단계 진행)에 든 토큰·비용·구독 한도 변화. 실행을 시작한 순서(같으면 받은 순서)로 본다.
 * 실패·중단된 실행도 사용량이 있으면 넣는다. 모르는 값을 0 으로 채우지 않는다.
 * now 를 주면 초기화 시각이 그보다 앞선 한도 창에 expired 를 붙이고, 남은 양을 따질 때 보지 않는다.
 */
export function meetingCost(runs: readonly ChatRun[], seats?: readonly Pick<MeetingSeat, "target">[], now?: number): MeetingCost {
  const ordered = runs
    .map((run, index) => ({ run, index }))
    .sort((a, b) => (a.run.startedAt === b.run.startedAt ? a.index - b.index : a.run.startedAt < b.run.startedAt ? -1 : 1));
  const byTarget = new Map<ChatTargetId, MeetingCostTarget>();
  // 도구별 답한 차례: 서로 다른 바퀴 번호의 수 + 자리 정보가 없는 실행의 수.
  const turnsByTarget = new Map<ChatTargetId, { rounds: Set<number>; plain: number }>();
  // 실제 청구로 보이는 실행(한도 정보도 서버 셈 표시도 없이 비용만 있음)이 있는 도구.
  const billed = new Set<ChatTargetId>();
  // 금액이 서비스 단가로 셈한 값뿐인 대상(→ "추정"). 다른 종류의 금액이 하나라도 섞이면 뺀다.
  const guessed = new Map<ChatTargetId, boolean>();
  // 도구별로 마지막 한도 값을 준 계정(추가한 계정의 이름, 이 컴퓨터의 로그인은 "").
  const limitAccount = new Map<ChatTargetId, string>();
  for (const { run } of ordered) {
    let entry = byTarget.get(run.target);
    if (!entry) {
      entry = { target: run.target, runs: 0, subscription: false, limits: [] };
      byTarget.set(run.target, entry);
      turnsByTarget.set(run.target, { rounds: new Set(), plain: 0 });
    }
    entry.runs += 1;
    const turns = turnsByTarget.get(run.target);
    if (turns) {
      if (run.meta?.phase) turns.plain += 1;
      else if (typeof run.meta?.round === "number") turns.rounds.add(run.meta.round);
      else turns.plain += 1;
    }
    const usage = run.usage;
    if (!usage) continue;
    const label = usageCostLabel(usage);
    if (label === "비용") billed.add(run.target);
    if (label) guessed.set(run.target, label === "추정" && guessed.get(run.target) !== false);
    for (const key of USAGE_KEYS) {
      const value = usage[key];
      if (isAmount(value)) entry[key] = (entry[key] ?? 0) + value;
    }
    if (isAmount(usage.costUsd)) entry.costUsd = (entry.costUsd ?? 0) + usage.costUsd;
    if (typeof usage.plan === "string" && usage.plan) entry.plan = usage.plan;
    // 한도는 계정마다 따로다 — 이 도구의 계정이 바뀐 뒤의 값은 앞 계정의 값과 잇지 않고 새로 읽는다.
    const account = run.accountName ?? "";
    if (Array.isArray(usage.limits) && usage.limits.length > 0) {
      if (limitAccount.has(run.target) && limitAccount.get(run.target) !== account) entry.limits = [];
      limitAccount.set(run.target, account);
    }
    for (const limit of Array.isArray(usage.limits) ? usage.limits : []) {
      if (!limit || typeof limit.window !== "string" || !limit.window || !isAmount(limit.usedPct)) continue;
      entry.subscription = true;
      const resetsAt = typeof limit.resetsAt === "string" && limit.resetsAt ? limit.resetsAt : undefined;
      const group = typeof limit.group === "string" && limit.group ? limit.group : undefined;
      const seen = entry.limits.find((item) => item.window === limit.window && item.group === group);
      if (seen) {
        seen.readings = (seen.readings ?? 1) + 1;
        seen.toPct = limit.usedPct;
        if (resetsAt) seen.resetsAt = resetsAt;
      } else {
        entry.limits.push({ ...(group ? { group } : {}), window: limit.window, fromPct: isAmount(limit.startPct) ? limit.startPct : limit.usedPct, toPct: limit.usedPct, readings: isAmount(limit.startPct) ? 2 : 1, ...(resetsAt ? { resetsAt } : {}) });
      }
    }
  }
  const windowRank = (window: string) => {
    const rank = COST_WINDOW_ORDER.indexOf(window);
    return rank < 0 ? COST_WINDOW_ORDER.length : rank;
  };
  const seatRank = (target: ChatTargetId) => {
    const rank = seats ? seats.findIndex((seat) => seat.target === target) : -1;
    return rank < 0 ? Number.MAX_SAFE_INTEGER : rank;
  };
  // Array.prototype.sort 는 안정 정렬 — 순위가 같으면 처음 본 순서가 남는다.
  const targets = [...byTarget.values()]
    .map((entry): MeetingCostTarget => {
      // 묶음은 처음 본 순서, 그 안에서 주간·5시간 순서.
      const groupOrder = [...new Set(entry.limits.map((limit) => limit.group ?? ""))];
      const limits = entry.limits
        .map((limit): MeetingCostLimit => {
          const reset = now !== undefined && limit.resetsAt ? Date.parse(limit.resetsAt) : NaN;
          return Number.isFinite(reset) && reset <= now! ? { ...limit, expired: true } : limit;
        })
        .sort((a, b) => groupOrder.indexOf(a.group ?? "") - groupOrder.indexOf(b.group ?? "") || windowRank(a.window) - windowRank(b.window));
      const turns = turnsByTarget.get(entry.target);
      const tight = tightestLimit(limits, turns ? turns.rounds.size + turns.plain : entry.runs);
      // 한도 정보를 한 번이라도 준 도구는 구독이다 — 한도 없이 끝난 실행이 섞여 있어도 청구로 부르지 않는다.
      const costLabel: CostLabel | undefined =
        entry.costUsd === undefined ? undefined : billed.has(entry.target) && !entry.subscription ? "비용" : guessed.get(entry.target) ? "추정" : "환산";
      // readings 는 tight 를 셈하는 데만 쓴다 — 밖으로 내보내지 않는다.
      const shown = limits.map((limit) => {
        const { readings: _readings, ...rest } = limit;
        void _readings;
        return rest;
      });
      return { ...entry, limits: shown, ...(costLabel ? { costLabel } : {}), ...(tight ? { tight } : {}) };
    })
    .sort((a, b) => seatRank(a.target) - seatRank(b.target));
  const total: MeetingCost = { costPartial: false, targets };
  for (const entry of targets) {
    for (const key of USAGE_KEYS) {
      const value = entry[key];
      if (value !== undefined) total[key] = (total[key] ?? 0) + value;
    }
    if (entry.costUsd !== undefined) total.costUsd = (total.costUsd ?? 0) + entry.costUsd;
    else if (USAGE_KEYS.some((key) => entry[key] !== undefined)) total.costPartial = true;
  }
  if (total.costUsd !== undefined) {
    const labels = targets.flatMap((entry) => entry.costLabel ?? []);
    // 모두 실제 청구액일 때만 "비용". 추정·환산이 하나라도 섞이면 합계도 실제 청구액이 아니다.
    total.costLabel = labels.every((label) => label === "비용") ? "비용" : labels.every((label) => label === "추정" || label === "비용") ? "추정" : "환산";
  }
  return total;
}

export type MeetingTranscriptItem =
  | { type: "turn"; key: string; turn: ChatTurn; first: boolean; waiting?: boolean; revised?: boolean }
  /** label: 구분선에 쓰는 글("2바퀴", 단계 진행은 "2회차", 열린 회의는 "이어서"). */
  | { type: "round"; key: string; round: number; label: string }
  /** step: 단계 진행에서 이 발언의 단계 번호(1부터). 회의에서는 없다. */
  | { type: "run"; key: string; run: ChatRun; step?: number }
  /** 동시 차례의 발언 묶음(둘 이상). 자리 순서로 놓여 있다 — 보통 대화의 나란한 답 칸으로 그린다. */
  | { type: "parallel"; key: string; runs: ChatRun[] };

/**
 * 발언록 순서. 질문(첫 질문 = 주제, 그 뒤 = 사용자 발언)마다 그 질문에 붙은 발언을 시작한 순서대로 놓는다 —
 * 발언은 시작할 때의 마지막 질문에 붙으므로 이 순서가 곧 시간 순서다.
 * 바퀴 번호가 바뀌는 첫 발언 앞에 구분선을 넣는다(결론은 바퀴가 아니라 넣지 않는다).
 * 단계 진행은 보통 한 번만 돌므로 1회차에는 구분선을 넣지 않고, 다시 돌린 2회차부터 "N회차"를 넣는다. 발언마다 단계 번호를 붙인다.
 * 열린 회의는 바퀴 구분선이 없다. 사용자 글 없이 다음 차례가 시작됐을 때("한 번 더": 같은 질문 아래에서 차례 번호가 바뀐다)만 "이어서"를 넣는다.
 * 동시 차례의 발언은 끝난 순서가 아니라 자리 순서로 놓고(orderParallel), 둘 이상이면 한 묶음(parallel)으로 낸다.
 */
export function meetingTranscript(state: ChatClientState): MeetingTranscriptItem[] {
  const items: MeetingTranscriptItem[] = [];
  const pipeline = state.meeting && isPipelineMeeting(state.meeting) ? state.meeting : null;
  const open = isOpenMeeting(state.meeting);
  let round = 0;
  state.turns.forEach((turn, index) => {
    items.push({ type: "turn", key: `turn:${turn.id}`, turn, first: index === 0,
      ...(state.meeting?.waitingTurns?.includes(turn.seq) ? { waiting: true } : {}),
      ...(state.meeting?.revisionTurns?.includes(turn.seq) ? { revised: true } : {}),
    });
    // 이 질문 아래에서 이미 발언이 나온 차례. 질문 바로 뒤의 첫 차례에는 구분선이 필요 없다.
    let roundInTurn: number | undefined;
    let group: Extract<MeetingTranscriptItem, { type: "parallel" }> | null = null;
    let groupRound: number | undefined;
    for (const run of orderParallel(runsOfTurn(state, turn.id))) {
      const runRound = run.meta?.phase ? undefined : run.meta?.round;
      const together = run.meta?.parallel === true && run.meta.part === "speak" && !pipeline;
      // 같은 동시 차례의 둘째 발언부터는 앞 묶음에 넣는다(구분선은 첫 발언 앞에 이미 놓였다).
      if (together && group && groupRound === runRound) {
        group.runs.push(run);
        continue;
      }
      group = null;
      if (typeof runRound === "number" && run.meta?.part !== "conclude" && runRound !== round) {
        round = runRound;
        if (open) {
          if (roundInTurn !== undefined) items.push({ type: "round", key: `round:${runRound}:${run.id}`, round: runRound, label: t("round.continued") });
        } else if (!pipeline) items.push({ type: "round", key: `round:${runRound}:${run.id}`, round: runRound, label: t("round.label", { n: runRound }) });
        else if (runRound >= 2) items.push({ type: "round", key: `round:${runRound}:${run.id}`, round: runRound, label: t("round.run", { n: runRound }) });
      }
      if (typeof runRound === "number" && run.meta?.part !== "conclude") roundInTurn = runRound;
      if (together) {
        group = { type: "parallel", key: `parallel:${run.id}`, runs: [run] };
        groupRound = runRound;
        items.push(group);
        continue;
      }
      const step = run.meta?.phase === "work" ? run.meta.stepNumber ?? 0 : pipeline ? (run.meta?.stepNumber ?? pipeline.stepNumbers?.[run.id] ?? pipelineStepNumber(pipeline, run.meta?.seatId)) : 0;
      items.push({ type: "run", key: `run:${run.id}`, run, ...(step > 0 ? { step } : {}) });
    }
  });
  // 발언이 하나뿐인 묶음은 보통 발언으로 낸다(나란히 놓을 것이 없다).
  return items.map((item) => (item.type === "parallel" && item.runs.length === 1 ? { type: "run", key: `run:${item.runs[0].id}`, run: item.runs[0] } : item));
}

/** 화면에서만 접는 묶음. 질문·차례가 바뀌면 구분하고 진행 중인 답과 파일 작성 결과는 밖에 둔다. */
export interface MeetingDiscussion {
  type: "discussion";
  key: string;
  items: MeetingTranscriptItem[];
  runs: ChatRun[];
}

export function groupMeetingDiscussions(items: MeetingTranscriptItem[], finished = false): (MeetingTranscriptItem | MeetingDiscussion)[] {
  const blocks: (MeetingTranscriptItem | MeetingDiscussion)[] = [];
  let group: MeetingDiscussion | undefined;
  for (const item of items) {
    const runs = item.type === "parallel" ? item.runs : item.type === "run" ? [item.run] : [];
    // 자동 회의의 최신 결론은 이미 분리했다. 앞선 결론은 당시 논의에 남긴다.
    const separate = runs.some(({ meta, status }) =>
      !meta || status === "running" ||
      (meta.part === "conclude" && (!finished || status !== "done" || (meta.outputs && !meta.outputs.includes("minutes"))))
    );
    if (!runs.length || separate) {
      group = undefined;
      blocks.push(item);
      continue;
    }
    if (!group || group.runs[0].meta?.round !== runs[0].meta?.round) {
      // 기존 구분선의 차례 번호를 단추에 표시한다. 단계 진행은 이 함수를 거치지 않는다.
      if (blocks.at(-1)?.type === "round") blocks.pop();
      group = { type: "discussion", key: runs[0].id, items: [], runs: [] };
      blocks.push(group);
    }
    group.items.push(item);
    group.runs.push(...runs);
  }
  return blocks;
}

/**
 * 자동 회의에서 간사가 낸 발언(여는 말·정리)을 화면에 보일 모양으로: 기계가 읽는 결정 덩어리를 뺀 글과 "다음: 동시에 · 쟁점 …" 한 줄.
 * 한 줄은 발언이 끝난 뒤에만 붙인다(쓰는 중에는 아직 정하지 않았다). 간사의 결정 발언이 아니면 null.
 */
export function facilitatorDecisionView(run: Pick<ChatRun, "text" | "status" | "meta">): { text: string; next: string | null } | null {
  if (run.meta?.phase && run.status === "done" && (run.meta.phase === "plan" || run.meta.phase === "review" || run.meta.phase === "reassign")) {
    try {
      const data = JSON.parse(run.text.trim().replace(/^\x60{3}(?:json)?\s*|\s*\x60{3}$/gi, ""));
      if (typeof data.seatId === "string") return { text: t("team.reassign") + " · " + data.seatId + " " + (data.reason ?? ""), next: null };
      if (Array.isArray(data.steps)) return { text: data.steps.map((s: { seatId: string; task: string }, i: number) => (i + 1) + ". " + s.seatId + " · " + s.task).join("\n"), next: null };
      if (typeof data.evidence === "string") return { text: [data.evidence, ...(Array.isArray(data.files) ? data.files : [])].join("\n"), next: null };
    } catch { /* Keep the original response visible when it cannot be parsed. */ }
  }
  if (!run.meta?.auto) return null;
  const { decision, body } = parseFacilitatorDecision(run.text);
  return { text: body, next: run.status === "done" ? decisionLine(decision) : null };
}

export interface AutoMeetingResult {
  /** 결론 발언. */
  run: ChatRun;
  goal: string;
  /** 결론까지 돈 바퀴 수. */
  rounds: number;
}

/**
 * 끝난 자동 회의의 결과: 가장 최근의 결론 발언과 목표·걸린 바퀴 수. 화면은 이 결론 위에 차례별 논의를 접어 둔다.
 * 자동 회의가 아직 돌거나, 끝난 뒤 보낸 글로 다시 도는 중이면 null(발언록을 그대로 보인다).
 */
export function autoMeetingResult(state: ChatClientState): AutoMeetingResult | null {
  const meeting = state.meeting;
  if (!meeting || !isAutoMeeting(meeting) || meeting.auto!.on || !meeting.auto!.ended || meeting.state !== "done") return null;
  let run: ChatRun | null = null;
  for (const turn of state.turns) {
    for (const candidate of runsOfTurn(state, turn.id)) {
      // 파일만 맡긴 작성의 화면 글은 "만든 파일" 안내라 결론이 아니다.
      if (!candidate.meta?.phase && candidate.meta?.part === "conclude" && candidate.status === "done" && (candidate.meta.outputs?.includes("minutes") ?? true)) run = candidate;
    }
  }
  return run ? { run, goal: meeting.auto!.goal, rounds: Math.max(meeting.auto!.ended.rounds, meeting.round) - (meeting.auto!.offset ?? 0) } : null;
}

/* ---------- 단계 진행 ---------- */

export function isPipelineMeeting(meeting: ChatMeeting | null | undefined): boolean {
  return meeting?.mode === "pipeline";
}

/** 자리 id → 단계 번호(1부터). 자리 순서가 곧 단계다. 모르는 자리면 0. */
export function pipelineStepNumber(meeting: ChatMeeting, seatId: string | undefined): number {
  return seatId ? meeting.seats.findIndex((seat) => seat.id === seatId) + 1 : 0;
}

/** 상태 줄에 넣는 맡은 일의 최대 글자 수. 넘으면 자르고 … 를 붙인다. */
const PIPELINE_STATUS_ROLE_CHARS = 16;

/**
 * 단계 진행의 머리줄 한 줄 상태. 예: "2/4단계 · Codex 대본 작성 중", "4단계 끝남", "2단계에서 오류로 멈춤".
 * 다시 돌린 회차(2 이상)면 앞에 "2회차 · " 를 붙인다.
 */
export function pipelineStatusText(meeting: ChatMeeting): string {
  if (meeting.state === "ready") return t("pipeline.status.waitingTask");
  const total = meeting.seats.length;
  const next = meeting.state === "done" ? undefined : meeting.next;
  const round = next?.round ?? meeting.round;
  const prefix = round >= 2 ? `${t("round.run", { n: round })} · ` : "";
  const step = pipelineStepNumber(meeting, next?.seatId);
  switch (meeting.state) {
    case "running": {
      const seat = step > 0 ? meeting.seats[step - 1] : undefined;
      if (!seat) return `${prefix}${t("pipeline.status.total", { total })} · ${t("meeting.status.running")}`;
      const role = (seat.role ?? "").replace(/\s+/g, " ").trim();
      const work = role.length > PIPELINE_STATUS_ROLE_CHARS ? `${role.slice(0, PIPELINE_STATUS_ROLE_CHARS)}…` : role;
      return `${prefix}${t("pipeline.status.step", { step, total })} · ${work ? t("pipeline.status.seatWork", { name: seat.name, work }) : t("pipeline.status.seatRunning", { name: seat.name })}`;
    }
    case "done":
      return `${prefix}${t("pipeline.status.done", { total })}`;
    case "error":
      return step > 0 ? `${prefix}${t("pipeline.status.errorAt", { step })}` : `${prefix}${t("meeting.status.errorStopped")}`;
    case "stopped":
      return step > 0 ? `${prefix}${t("pipeline.status.stoppedAt", { step })}` : `${prefix}${t("meeting.status.stopped")}`;
    default:
      // 단계 진행에는 간사가 없어 사용자 차례(waiting)가 오지 않는다. 와도 사실대로만 적는다.
      return step > 0 ? `${prefix}${t("pipeline.status.waitingAt", { step })}` : `${prefix}${t("pipeline.status.waiting")}`;
  }
}

/** 작업 폴더의 짧은 표시: 마지막 두 토막만("…/work/1a2b3c4d"). 토막이 둘 이하면 그대로. */
export function shortWorkDir(dir: string): string {
  const parts = dir.split(/[\\/]/).filter(Boolean);
  if (parts.length <= 2) return dir;
  return `…/${parts.slice(-2).join("/")}`;
}

/** 준비 화면의 "단계를 글로 적기" 결과. */
export interface PipelineStepsFromText {
  /** 단계 줄(최대 MEETING_LIMITS.maxSeats). 쓸 수 없는 대상도 그대로 넣는다 — 화면이 사유를 보이고 시작을 막는다. */
  steps: MeetingSeatInput[];
  /** 첫 이름 앞에 적힌 글(과제로 볼 수 있는 부분). */
  lead: string;
  /** 글에서 찾은 단계 수(넘쳐서 뺀 것 포함). */
  found: number;
}

/**
 * 글을 단계 줄로 바꾼다(규칙만 쓴다 — parsePipelineText). 모델·강도는 보통 대화에서 기억한 값을 지금 목록에 맞춰 넣고,
 * 쓸 수 없는 대상은 모델을 정하지 않는다. 이름이 하나도 없으면 steps 가 빈다.
 */
export function pipelineStepsFromText(
  text: string,
  targets: readonly ChatTargetInfo[],
  prefs: Partial<Record<ChatTargetId, TargetPreference>>,
): PipelineStepsFromText {
  const services = targets.filter((target) => isServiceId(target.id)).map((target) => ({ id: target.id, name: target.label }));
  const parsed = parsePipelineText(text, services);
  return { steps: pipelineStepsFromParsed(parsed.steps, targets, prefs), lead: parsed.lead, found: parsed.steps.length };
}

/** Turns split steps (target · role) into step rows with each target's remembered model and effort. The relay draft (relay-plan) uses it too. */
export function pipelineStepsFromParsed(
  parsed: readonly { target: ChatTargetId; role: string }[],
  targets: readonly ChatTargetInfo[],
  prefs: Partial<Record<ChatTargetId, TargetPreference>>,
): MeetingSeatInput[] {
  return parsed.slice(0, MEETING_LIMITS.maxSeats).map((step): MeetingSeatInput => {
    const info = targets.find((target) => target.id === step.target);
    const pref = info?.available ? sanitizePreference(info, prefs[step.target]) : {};
    const role = step.role.trim().slice(0, MEETING_LIMITS.maxRoleChars);
    return { target: step.target, ...(pref.model ? { model: pref.model } : {}), ...(pref.effort ? { effort: pref.effort } : {}), ...(role ? { role } : {}) };
  });
}

/**
 * 회의 준비 화면의 값. 마지막 설정을 localStorage 에 이 모양으로 기억한다.
 * 참석자만 둔다 — 바퀴 수와 간사는 준비 화면에서 없앴다(열린 회의). 옛 저장값에 남아 있어도 읽지 않는다.
 */
export interface MeetingSetupDraft {
  seats: MeetingSeatInput[];
}

function parseSeatInput(value: unknown): MeetingSeatInput | null {
  if (!value || typeof value !== "object") return null;
  const { target, model, effort, name, role } = value as Record<string, unknown>;
  if (!isTargetId(target)) return null;
  return {
    target,
    ...(typeof model === "string" && model ? { model } : {}),
    ...(typeof effort === "string" && effort ? { effort } : {}),
    ...(typeof name === "string" && name ? { name: name.slice(0, MEETING_LIMITS.maxNameChars) } : {}),
    ...(typeof role === "string" && role ? { role: role.slice(0, MEETING_LIMITS.maxRoleChars) } : {}),
  };
}

/** localStorage 값 해석. 모르는 대상의 자리는 버리고, 남은 자리가 최소 인원보다 적으면 null(기본값을 쓴다). 옛 형식의 rounds·facilitator 는 버린다. */
export function parseStoredMeetingSetup(raw: string | null): MeetingSetupDraft | null {
  if (!raw) return null;
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return null; }
  if (!value || typeof value !== "object") return null;
  const record = value as { seats?: unknown };
  if (!Array.isArray(record.seats)) return null;
  const seats = record.seats.flatMap((seat) => parseSeatInput(seat) ?? []).slice(0, MEETING_LIMITS.maxSeats);
  if (seats.length < MEETING_LIMITS.minSeats) return null;
  return { seats };
}

/** 준비 화면이 기억하는 것 전체. 회의용 자리와 단계용 목록은 따로 둔다 — 방식을 바꿔도 서로 덮어쓰지 않는다. */
export interface StoredMeetingSetup {
  /** 마지막으로 고른 방식. 없으면 회의. */
  mode: MeetingMode;
  /** 회의 설정. 손댄 적이 없으면 null(기본값을 쓴다). */
  meeting: MeetingSetupDraft | null;
  /** 단계 목록. 손댄 적이 없으면 null(기본값을 쓴다). */
  steps: MeetingSeatInput[] | null;
}

/** localStorage 값 해석. 옛 형식(회의 설정만)도 읽는다. 단계 목록도 모르는 대상은 버리고, 남은 것이 최소보다 적으면 null. */
export function parseStoredSetup(raw: string | null): StoredMeetingSetup {
  const meeting = parseStoredMeetingSetup(raw);
  let record: { mode?: unknown; steps?: unknown } = {};
  if (raw) {
    try {
      const value: unknown = JSON.parse(raw);
      if (value && typeof value === "object") record = value as typeof record;
    } catch { /* 읽지 못하면 기본값 */ }
  }
  const parsed = Array.isArray(record.steps) ? record.steps.flatMap((seat) => parseSeatInput(seat) ?? []).slice(0, MEETING_LIMITS.maxSeats) : [];
  return {
    mode: record.mode === "pipeline" ? "pipeline" : "meeting",
    meeting,
    steps: parsed.length >= MEETING_LIMITS.minSeats ? parsed : null,
  };
}

/** localStorage 에 쓸 글. 회의 설정은 옛 형식 그대로 맨 위에 두고(seats), 방식과 단계 목록을 옆에 둔다. 없는 쪽은 쓰지 않는다. */
export function serializeStoredSetup(setup: StoredMeetingSetup): string {
  return JSON.stringify({ mode: setup.mode, ...(setup.meeting ?? {}), ...(setup.steps ? { steps: setup.steps } : {}) });
}

/**
 * 기억한 설정이 없을 때의 참석자. 보통 대화에서 고른 모델이 둘 이상이면 그대로,
 * 아니면 쓸 수 있는 대상 앞에서 둘(쓸 수 있는 대상이 하나뿐이면 그 대상 두 자리).
 */
export function defaultMeetingSetup(
  targets: readonly ChatTargetInfo[],
  selected: readonly ChatTargetId[],
  prefs: Partial<Record<ChatTargetId, TargetPreference>>,
): MeetingSetupDraft {
  const available = targets.filter((target) => target.available).map((target) => target.id);
  const picked = selected.filter((id) => available.includes(id));
  const ids = picked.length >= MEETING_LIMITS.minSeats
    ? picked.slice(0, MEETING_LIMITS.maxSeats)
    : available.length >= MEETING_LIMITS.minSeats ? available.slice(0, MEETING_LIMITS.minSeats) : available.length === 1 ? [available[0], available[0]] : [];
  const seats = ids.map((id): MeetingSeatInput => {
    const info = targets.find((target) => target.id === id);
    const pref = info ? sanitizePreference(info, prefs[id]) : {};
    return { target: id, ...(pref.model ? { model: pref.model } : {}), ...(pref.effort ? { effort: pref.effort } : {}) };
  });
  return { seats };
}

/** 전송용 자리. 모델·강도는 지금 목록에 있는 값만, 이름·역할은 다듬어서 있을 때만 싣는다. */
export function toMeetingSeatInput(target: ChatTargetInfo | undefined, seat: MeetingSeatInput): MeetingSeatInput {
  const selection = toSelection(target, seat.target, { model: seat.model, effort: seat.effort });
  const name = seat.name?.trim().slice(0, MEETING_LIMITS.maxNameChars);
  const role = seat.role?.trim().slice(0, MEETING_LIMITS.maxRoleChars);
  return {
    target: seat.target,
    ...(selection.model ? { model: selection.model } : {}),
    ...(selection.effort ? { effort: selection.effort } : {}),
    ...(name ? { name } : {}),
    ...(role ? { role } : {}),
  };
}

/* ---------- 대상별 모델·강도 기억 ---------- */

export interface TargetPreference {
  /** 비우면 도구 기본값. */
  model?: string;
  effort?: string;
  /** 서비스에서 함께 보낼 다른 모델(채팅만). 같은 질문에 모델마다 따로 답한다. model 과 겹치지 않는다. */
  extraModels?: string[];
}

export interface StoredChatSelection {
  targets: ChatTargetId[];
  prefs: Partial<Record<ChatTargetId, TargetPreference>>;
}

/** localStorage 값 해석. */
export function parseStoredSelection(raw: string | null): StoredChatSelection | null {
  if (!raw) return null;
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return null; }
  if (!value || typeof value !== "object") return null;
  const record = value as { targets?: unknown; prefs?: unknown };
  if (!Array.isArray(record.targets)) return null;
  const targets = [...new Set(record.targets.filter(isTargetId))];
  const prefs: StoredChatSelection["prefs"] = {};
  if (record.prefs && typeof record.prefs === "object") {
    for (const [id, pref] of Object.entries(record.prefs as Record<string, unknown>)) {
      if (!isTargetId(id) || !pref || typeof pref !== "object") continue;
      const { model, effort, extraModels } = pref as { model?: unknown; effort?: unknown; extraModels?: unknown };
      const extras = isServiceId(id) && Array.isArray(extraModels) ? [...new Set(extraModels.filter((item): item is string => typeof item === "string" && !!item && item !== model))] : [];
      prefs[id] = {
        ...(typeof model === "string" && model ? { model } : {}),
        ...(typeof effort === "string" && effort ? { effort } : {}),
        ...(extras.length ? { extraModels: extras } : {}),
      };
    }
  }
  return { targets, prefs };
}

/** requiresModel 인 도구는 "기본" 없이 늘 모델 하나를 고른다. 그 밖의 도구는 비우면 도구 기본값. */
export function targetRequiresModel(target: ChatTargetInfo): boolean {
  return target.requiresModel === true && (target.models?.length ?? 0) > 0;
}

/**
 * 기억해 둔 모델·강도를 지금의 대상 목록에 맞춘다. 목록에 없는 모델·강도는 버린다.
 * 모델을 꼭 골라야 하는 도구는 모델이 비면 defaultModel(없으면 첫 모델)로 채운다.
 */
export function sanitizePreference(target: ChatTargetInfo, pref: TargetPreference | undefined, multi = false): TargetPreference {
  const models = target.models ?? [];
  let model = pref?.model && models.some((option) => option.id === pref.model) ? pref.model : undefined;
  if (!model && targetRequiresModel(target)) {
    model = models.some((option) => option.id === target.defaultModel) ? target.defaultModel : models[0]?.id;
  }
  const efforts = models.find((option) => option.id === model)?.efforts ?? [];
  const effort = model && pref?.effort && efforts.includes(pref.effort) ? pref.effort : undefined;
  // 함께 보낼 모델은 서비스에서, 목록에 있고 고른 모델과 다른 것만.
  // 회의 자리·종합 등 한 모델만 쓰는 곳(multi=false)에는 싣지 않는다.
  const extras = multi && model && isServiceId(target.id)
    ? [...new Set((pref?.extraModels ?? []).filter((id) => id !== model && models.some((option) => option.id === id)))].slice(0, CHAT_LIMITS.maxTurnTargets - 1)
    : [];
  return { ...(model ? { model } : {}), ...(effort ? { effort } : {}), ...(extras.length ? { extraModels: extras } : {}) };
}

/** 서비스에서 고른 모델 전부(첫째가 model). 모델을 고르지 않았으면 빈 목록. */
export function prefModels(pref: TargetPreference): string[] {
  return pref.model ? [pref.model, ...(pref.extraModels ?? [])] : [];
}

/**
 * 여러 모델 고르기에서 한 모델을 켜고 끈다. 마지막 하나는 끄지 않는다. 첫째(남은 것 가운데 맨 앞)가 model 이 된다.
 * 모델을 고르지 않았던(기본) 상태에서 켜면 기본 모델과 그 모델 둘을 고른 것으로 본다.
 */
export function toggleModel(target: ChatTargetInfo, pref: TargetPreference, id: string): TargetPreference {
  const current = prefModels(pref);
  const base = current.length ? current : target.defaultModel && target.defaultModel !== id ? [target.defaultModel] : [];
  const next = base.includes(id) ? (base.length > 1 ? base.filter((item) => item !== id) : base) : [...base, id];
  const [model, ...extraModels] = next;
  return sanitizePreference(target, { model, effort: model === pref.model ? pref.effort : undefined, extraModels }, true);
}

/** 채팅 전송용: 서비스에서 여러 모델을 골랐으면 모델마다 한 자리. */
export function toSelections(target: ChatTargetInfo | undefined, id: ChatTargetId, pref: TargetPreference | undefined): ChatTargetSelection[] {
  const first = toSelection(target, id, pref);
  if (!target) return [first];
  const extras = sanitizePreference(target, pref, true).extraModels ?? [];
  return [first, ...extras.map((model) => ({ id, model }))];
}

/** 전송용 대상 선택. 쓸 수 있는 값만 싣는다. */
export function toSelection(target: ChatTargetInfo | undefined, id: ChatTargetId, pref: TargetPreference | undefined): ChatTargetSelection {
  if (!target) return { id };
  const clean = sanitizePreference(target, pref);
  return { id, ...(clean.model ? { model: clean.model } : {}), ...(clean.effort ? { effort: clean.effort } : {}) };
}
