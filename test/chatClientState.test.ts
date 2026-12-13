import assert from "node:assert/strict";
import test from "node:test";

import {
  EMPTY_CHAT_STATE,
  activeSeatCount,
  applyEvents,
  applyRunAccepted,
  applyMeetingResponse,
  applySendResponse,
  autoMeetingResult,
  defaultMeetingSetup,
  facilitatorDecisionView,
  hasRunningRun,
  isAutoMeeting,
  isAutoRunning,
  isChatLive,
  latestRunBySeat,
  latestRunByTarget,
  isMeetingReady,
  isOpenMeeting,
  meetingCost,
  meetingSpeakToggle,
  meetingStatusText,
  meetingWriterSeatId,
  meetingOutputsLabel,
  canMakeFiles,
  outsideWriterSeat,
  meetingStripSeatCount,
  meetingTranscript,
  groupMeetingDiscussions,
  movedSeatOrder,
  parseStoredMeetingSetup,
  parseStoredSelection,
  parseStoredSetup,
  pipelineStatusText,
  pipelineStepNumber,
  pipelineStepsFromText,
  sanitizePreference,
  seatUsageTotals,
  serializeStoredSetup,
  shortWorkDir,
  stateFromMeetingCreated,
  stateFromSnapshot,
  toMeetingSeatInput,
  withMeetingSpeak,
  toSelection,
  usageCostLabel,
  withSeatOrder,
  withSeatSelection,
} from "../src/lib/chat/clientState.ts";
import { CHAT_LIMITS, MEETING_LIMITS } from "../src/lib/chat/types.ts";
import type { ChatEvent, ChatMeeting, ChatRun, ChatRunMeta, ChatSnapshot, ChatTargetInfo, ChatTurn } from "../src/lib/chat/types.ts";

const AT = "2026-12-09T00:00:00.000Z";

function run(id: string, patch: Partial<ChatRun> = {}): ChatRun {
  return {
    id,
    conversationId: "c1",
    turnId: "t1",
    target: "claude",
    kind: "answer",
    status: "running",
    text: "",
    steps: [],
    carry: { mode: "none", turns: 0, chars: 0 },
    startedAt: AT,
    ...patch,
  };
}

const turn: ChatTurn = { id: "t1", conversationId: "c1", seq: 1, text: "질문", targets: [{ id: "claude" }], attachments: [], createdAt: AT };

function snapshot(lastEventId: number): ChatSnapshot {
  return {
    conversation: { id: "c1", title: "t", createdAt: AT, updatedAt: AT, archived: false, running: true, participants: ["claude"] },
    turns: [turn],
    runs: [run("r1", { text: "가" })],
    lastEventId,
  };
}

const delta = (id: number, text: string, runId = "r1"): ChatEvent => ({ id, at: AT, type: "run.delta", runId, text });

test("snapshot 이후 기록만 반영한다", () => {
  const state = stateFromSnapshot(snapshot(5));
  const next = applyEvents(state, [delta(4, "X"), delta(5, "Y"), delta(6, "나")]);
  assert.equal(next.runs.r1.text, "가나");
  assert.equal(next.lastEventId, 6);
});

test("같은 기록이 두 번 와도 결과가 같다", () => {
  const state = stateFromSnapshot(snapshot(5));
  const once = applyEvents(state, [delta(6, "나"), delta(7, "다")]);
  const twice = applyEvents(once, [delta(6, "나"), delta(7, "다")]);
  assert.deepEqual(twice, once);
  const dupInBatch = applyEvents(state, [delta(6, "나"), delta(6, "나"), delta(7, "다")]);
  assert.equal(dupInBatch.runs.r1.text, "가나다");
});

test("순서가 섞여 와도 id 순서로 반영한다", () => {
  const state = stateFromSnapshot(snapshot(5));
  const next = applyEvents(state, [delta(8, "다"), delta(6, "나"), delta(7, "-")]);
  assert.equal(next.runs.r1.text, "가나-다");
  assert.equal(next.lastEventId, 8);
});

test("replace 는 답을 통째로 바꾼다", () => {
  const state = stateFromSnapshot(snapshot(0));
  const next = applyEvents(state, [{ id: 1, at: AT, type: "run.replace", runId: "r1", text: "전체" }, delta(2, "+")]);
  assert.equal(next.runs.r1.text, "전체+");
});

test("finished 는 부분 답을 최종 답으로 교체한다", () => {
  const state = stateFromSnapshot(snapshot(0));
  const final = run("r1", { status: "done", text: "최종 답", finishedAt: AT });
  const next = applyEvents(state, [delta(1, "부분"), { id: 2, at: AT, type: "run.finished", run: final }]);
  assert.equal(next.runs.r1.text, "최종 답");
  assert.equal(next.runs.r1.status, "done");
  assert.equal(hasRunningRun(next), false);
});

test("모르는 runId 는 무시하고 lastEventId 만 올린다", () => {
  const state = stateFromSnapshot(snapshot(0));
  const next = applyEvents(state, [delta(1, "x", "nope"), { id: 2, at: AT, type: "run.status", runId: "nope", text: "s" }]);
  assert.deepEqual(next.runs, state.runs);
  assert.equal(next.lastEventId, 2);
});

test("status 는 statusText 를 갱신하고 step:true 면 상세에 쌓는다(최대치 유지)", () => {
  let state = stateFromSnapshot(snapshot(0));
  state = applyEvents(state, [{ id: 1, at: AT, type: "run.status", runId: "r1", text: "검색 중" }]);
  assert.equal(state.runs.r1.statusText, "검색 중");
  assert.equal(state.runs.r1.steps.length, 0);
  const many: ChatEvent[] = [];
  for (let i = 0; i < CHAT_LIMITS.maxSteps + 5; i += 1) {
    many.push({ id: 2 + i, at: AT, type: "run.status", runId: "r1", text: `단계 ${i}`, step: true });
  }
  state = applyEvents(state, many);
  assert.equal(state.runs.r1.steps.length, CHAT_LIMITS.maxSteps);
  assert.equal(state.runs.r1.steps.at(-1)?.text, `단계 ${CHAT_LIMITS.maxSteps + 4}`);
});

test("turn.created 는 turn 과 run 을 추가하고 이미 있으면 덮어쓴다", () => {
  const state = applyEvents(EMPTY_CHAT_STATE, [
    { id: 1, at: AT, type: "turn.created", turn, runs: [run("r1")] },
    { id: 2, at: AT, type: "turn.created", turn: { ...turn, text: "수정" }, runs: [run("r1", { text: "새" })] },
  ]);
  assert.equal(state.turns.length, 1);
  assert.equal(state.turns[0].text, "수정");
  assert.equal(state.runs.r1.text, "새");
});

test("전송 응답과 turn.created 기록이 둘 다 와도 겹치지 않는다", () => {
  const r = run("r1");
  let state = applySendResponse(stateFromSnapshot({ ...snapshot(3), turns: [], runs: [] }), { turn, runs: [r], lastEventId: 10 });
  // 응답이 읽은 위치를 올리지 않는다: 10 앞에 아직 읽지 않은 기록(4~9)이 있을 수 있다.
  assert.equal(state.lastEventId, 3);
  state = applyEvents(state, [{ id: 10, at: AT, type: "turn.created", turn, runs: [r] }, delta(11, "가")]);
  assert.equal(state.turns.length, 1);
  assert.equal(state.runs.r1.text, "가");
  assert.equal(Object.keys(state.runs).length, 1);
  assert.equal(state.lastEventId, 11);
});

test("전송 응답 앞에 쌓인 다른 실행의 기록을 건너뛰지 않는다", () => {
  const other = run("r0", { text: "앞" });
  let state = stateFromSnapshot({ ...snapshot(3), turns: [turn], runs: [other] });
  state = applySendResponse(state, { turn: { ...turn, id: "t2", seq: 2 }, runs: [run("r1")], lastEventId: 10 });
  state = applyEvents(state, [{ id: 5, at: AT, type: "run.delta", runId: "r0", text: "뒤" }]);
  assert.equal(state.runs.r0.text, "앞뒤");
});

test("종합 응답은 run 을 넣고 읽은 위치는 그대로 둔다", () => {
  const state = applyRunAccepted(stateFromSnapshot(snapshot(3)), run("s1", { kind: "synthesis" }));
  assert.equal(state.runs.s1.kind, "synthesis");
  assert.equal(state.lastEventId, 3);
});

test("새 필드가 없는 서버 응답도 빈 값으로 채운다", () => {
  const legacyTurn = { id: "t1", conversationId: "c1", seq: 1, text: "질문", targets: [{ id: "claude" }], createdAt: AT } as unknown as ChatTurn;
  const legacy = {
    conversation: { id: "c1", title: "t", createdAt: AT, updatedAt: AT, archived: false, running: false },
    turns: [legacyTurn],
    runs: [run("r1", { status: "done" })],
    lastEventId: 1,
  } as unknown as ChatSnapshot;
  const state = stateFromSnapshot(legacy);
  assert.deepEqual(state.conversation?.participants, []);
  assert.deepEqual(state.turns[0].attachments, []);
});

test("중간 개입: 중단된 실행의 finished 가 새 질문 응답보다 먼저 와도 맞다", () => {
  let state = stateFromSnapshot({ ...snapshot(3), runs: [run("r1", { text: "부분" })] });
  state = applyEvents(state, [{ id: 4, at: AT, type: "run.finished", run: run("r1", { status: "interrupted", text: "부분", finishedAt: AT }) }]);
  state = applySendResponse(state, { turn: { ...turn, id: "t2", seq: 2 }, runs: [run("r2", { turnId: "t2" })], lastEventId: 5 });
  assert.equal(state.runs.r1.status, "interrupted");
  assert.equal(state.runs.r2.status, "running");
  assert.equal(state.turns.length, 2);
});

test("중간 개입: 새 질문 응답이 먼저 오고 중단 기록이 나중에 와도 맞다", () => {
  let state = stateFromSnapshot({ ...snapshot(3), runs: [run("r1", { text: "부분" })] });
  state = applySendResponse(state, { turn: { ...turn, id: "t2", seq: 2 }, runs: [run("r2", { turnId: "t2" })], lastEventId: 6 });
  assert.equal(state.runs.r1.status, "running");
  state = applyEvents(state, [
    delta(4, "+"),
    { id: 5, at: AT, type: "run.finished", run: run("r1", { status: "interrupted", text: "부분+", finishedAt: AT }) },
    { id: 6, at: AT, type: "turn.created", turn: { ...turn, id: "t2", seq: 2 }, runs: [run("r2", { turnId: "t2" })] },
    delta(7, "새 답", "r2"),
  ]);
  assert.equal(state.runs.r1.status, "interrupted");
  assert.equal(state.runs.r1.text, "부분+");
  assert.equal(state.runs.r2.text, "새 답");
  assert.equal(hasRunningRun(state), true);
});

test("전송 응답이 기록보다 늦게 와도 이미 쌓은 부분 답을 지우지 않는다", () => {
  let state = stateFromSnapshot({ ...snapshot(3), runs: [] });
  state = applyEvents(state, [
    { id: 4, at: AT, type: "turn.created", turn, runs: [run("r1")] },
    delta(5, "가나"),
  ]);
  state = applySendResponse(state, { turn, runs: [run("r1")], lastEventId: 4 });
  assert.equal(state.runs.r1.text, "가나");
});

test("중단 응답으로 끝난 실행에 늦은 조각·시작 기록이 와도 되돌리지 않는다", () => {
  let state = stateFromSnapshot(snapshot(3));
  state = applyRunAccepted(state, run("r1", { status: "interrupted", text: "가나", finishedAt: AT }));
  state = applyEvents(state, [delta(4, "나"), { id: 5, at: AT, type: "run.started", run: run("r1") }]);
  assert.equal(state.runs.r1.status, "interrupted");
  assert.equal(state.runs.r1.text, "가나");
  assert.equal(state.lastEventId, 5);
});

test("대상별 최근 실행: 진행 중인 것이 먼저, 같으면 나중 것", () => {
  const state = stateFromSnapshot({
    ...snapshot(0),
    runs: [
      run("a", { status: "done", startedAt: "2026-12-09T00:00:01.000Z" }),
      run("b", { status: "done", startedAt: "2026-12-09T00:00:03.000Z" }),
      run("c", { target: "codex", status: "running", startedAt: "2026-12-09T00:00:01.000Z" }),
      run("d", { target: "codex", status: "done", startedAt: "2026-12-09T00:00:05.000Z" }),
    ],
  });
  const latest = latestRunByTarget(state);
  assert.equal(latest.claude?.id, "b");
  assert.equal(latest.codex?.id, "c");
  assert.equal(latest.agy, undefined);
});

const claudeTarget: ChatTargetInfo = {
  id: "claude",
  label: "Claude Code",
  available: true,
  defaultModel: "opus",
  models: [
    { id: "opus", label: "Opus", efforts: ["low", "high"] },
    { id: "sonnet", label: "Sonnet" },
  ],
};
/** "기본" 없이 늘 모델 하나를 골라 보내는 대상(requiresModel). */
const pinnedTarget: ChatTargetInfo = {
  id: "agy",
  label: "Agy",
  available: true,
  requiresModel: true,
  defaultModel: "g-high",
  models: [{ id: "g-low", label: "G Low" }, { id: "g-high", label: "G High" }],
};

test("기억한 선택: 겹친 대상은 한 번만, 모르는 대상은 버린다", () => {
  assert.deepEqual(parseStoredSelection(JSON.stringify({ targets: ["agy", "nope"] })), { targets: ["agy"], prefs: {} });
  assert.deepEqual(
    parseStoredSelection(JSON.stringify({ targets: ["claude", "claude"], prefs: { claude: { model: "opus", effort: "high" }, x: { model: "y" } } })),
    { targets: ["claude"], prefs: { claude: { model: "opus", effort: "high" } } },
  );
  assert.equal(parseStoredSelection("{not json"), null);
  assert.equal(parseStoredSelection(null), null);
});

test("모델·강도: 목록에 없는 값은 버리고, 모델을 꼭 골라야 하는 대상은 기본 모델을 채운다", () => {
  assert.deepEqual(sanitizePreference(claudeTarget, { model: "opus", effort: "high" }), { model: "opus", effort: "high" });
  assert.deepEqual(sanitizePreference(claudeTarget, { model: "opus", effort: "max" }), { model: "opus" });
  assert.deepEqual(sanitizePreference(claudeTarget, { model: "gone", effort: "high" }), {});
  assert.deepEqual(sanitizePreference(claudeTarget, { model: "sonnet", effort: "high" }), { model: "sonnet" });
  assert.deepEqual(sanitizePreference(pinnedTarget, undefined), { model: "g-high" });
  assert.deepEqual(sanitizePreference(pinnedTarget, { model: "g-low" }), { model: "g-low" });
  assert.deepEqual(sanitizePreference({ ...pinnedTarget, models: [] }, { model: "g-low" }), {});
  assert.deepEqual(sanitizePreference({ ...pinnedTarget, requiresModel: false }, undefined), {});
  assert.deepEqual(toSelection(claudeTarget, "claude", { model: "opus", effort: "low" }), { id: "claude", model: "opus", effort: "low" });
  assert.deepEqual(toSelection(undefined, "codex", { model: "x" }), { id: "codex" });
});

/* ---------- 회의실 ---------- */

function meetingOf(patch: Partial<ChatMeeting> = {}): ChatMeeting {
  return {
    topic: "주제",
    seats: [
      { id: "s1", target: "codex", name: "Codex", role: "찬성" },
      { id: "s2", target: "codex", name: "Codex 2", role: "반대" },
    ],
    facilitator: { type: "none" },
    rounds: 2,
    round: 1,
    state: "running",
    next: { round: 1, seatId: "s1", part: "speak" },
    ...patch,
  };
}

function seatMeta(seatId: string, round: number, patch: Partial<ChatRunMeta> = {}): ChatRunMeta {
  return { seatId, seatName: seatId === "s1" ? "Codex" : seatId === "s2" ? "Codex 2" : "간사", round, part: "speak", ...patch };
}

const at = (second: number) => `2026-12-09T00:00:${String(second).padStart(2, "0")}.000Z`;

function meetingSnapshot(lastEventId: number, runs: ChatRun[] = [], meeting: ChatMeeting = meetingOf()): ChatSnapshot {
  return {
    conversation: { id: "c1", kind: "meeting", title: "주제", createdAt: AT, updatedAt: AT, archived: false, running: true, participants: ["codex"] },
    turns: [{ ...turn, text: "주제", targets: [] }],
    runs,
    meeting,
    lastEventId,
  };
}

test("회의: 스냅샷의 회의 상태와 발언의 자리 정보를 그대로 둔다", () => {
  const legacyRun = { ...run("r1", { target: "codex", meta: seatMeta("s1", 1) }), steps: undefined, carry: undefined } as unknown as ChatRun;
  const state = stateFromSnapshot(meetingSnapshot(3, [legacyRun]));
  assert.equal(state.meeting?.state, "running");
  assert.deepEqual(state.runs.r1.meta, seatMeta("s1", 1));
  assert.deepEqual(state.runs.r1.steps, []);
  assert.equal(stateFromSnapshot(snapshot(1)).meeting, null);
});

test("회의: meeting.updated 기록은 id 순서로 반영하고 이미 읽은 것은 다시 반영하지 않는다", () => {
  let state = stateFromSnapshot(meetingSnapshot(3));
  const waiting = meetingOf({ state: "waiting", next: { round: 2, seatId: "s1", part: "speak" } });
  const second = meetingOf({ next: { round: 1, seatId: "s2", part: "speak" } });
  state = applyEvents(state, [
    { id: 5, at: AT, type: "meeting.updated", meeting: waiting },
    { id: 4, at: AT, type: "meeting.updated", meeting: second },
    { id: 3, at: AT, type: "meeting.updated", meeting: meetingOf({ state: "error" }) },
  ]);
  assert.equal(state.meeting?.state, "waiting");
  assert.equal(state.lastEventId, 5);
  assert.equal(applyEvents(state, [{ id: 4, at: AT, type: "meeting.updated", meeting: second }]), state);
});

test("회의: 발언 사이(실행 중인 것이 없을 때)에도 진행 중이면 계속 읽는다", () => {
  const done = run("r1", { target: "codex", status: "done", finishedAt: AT, meta: seatMeta("s1", 1) });
  const state = stateFromSnapshot(meetingSnapshot(3, [done]));
  assert.equal(hasRunningRun(state), false);
  assert.equal(isChatLive(state), true);
  assert.equal(isChatLive({ ...state, meeting: meetingOf({ state: "waiting" }) }), false);
  assert.equal(isChatLive(stateFromSnapshot(snapshot(1))), true);
  assert.equal(isChatLive(EMPTY_CHAT_STATE), false);
});

test("회의: 새 발언은 run.started 로 하나씩 오고 자리 정보가 남는다", () => {
  let state = stateFromSnapshot(meetingSnapshot(3));
  state = applyEvents(state, [
    { id: 4, at: AT, type: "run.started", run: run("r1", { target: "codex", meta: seatMeta("s1", 1) }) },
    delta(5, "의견"),
    { id: 6, at: AT, type: "run.finished", run: run("r1", { target: "codex", status: "done", text: "의견", finishedAt: AT, meta: seatMeta("s1", 1) }) },
    { id: 7, at: AT, type: "meeting.updated", meeting: meetingOf({ next: { round: 1, seatId: "s2", part: "speak" } }) },
    { id: 8, at: AT, type: "run.started", run: run("r2", { target: "codex", meta: seatMeta("s2", 1) }) },
  ]);
  assert.equal(state.runs.r1.meta?.seatId, "s1");
  assert.equal(state.runs.r2.meta?.seatName, "Codex 2");
  assert.equal(state.meeting?.next?.seatId, "s2");
});

test("회의: 만든 응답으로 첫 상태를 만들고, 조작·발언 응답은 읽은 위치를 올리지 않는다", () => {
  const created = stateFromMeetingCreated({
    conversation: meetingSnapshot(0).conversation,
    turn: { ...turn, text: "주제", targets: [] },
    meeting: meetingOf(),
    lastEventId: 9,
  });
  assert.equal(created.lastEventId, 0);
  assert.equal(created.conversation?.kind, "meeting");
  assert.equal(created.turns.length, 1);
  assert.equal(isChatLive(created), true);

  let state = stateFromSnapshot(meetingSnapshot(3, [], meetingOf({ state: "waiting" })));
  const remark: ChatTurn = { ...turn, id: "t2", seq: 2, text: "내 글", targets: [] };
  state = applyMeetingResponse(state, { meeting: meetingOf({ round: 2 }), turn: remark, lastEventId: 12 });
  assert.equal(state.meeting?.state, "running");
  assert.equal(state.turns.length, 2);
  assert.equal(state.lastEventId, 3);
  // 같은 발언이 기록으로 다시 와도 겹치지 않는다.
  state = applyEvents(state, [{ id: 11, at: AT, type: "turn.created", turn: remark, runs: [] }]);
  assert.equal(state.turns.length, 2);
  state = applyMeetingResponse(state, { meeting: meetingOf({ state: "stopped", note: "멈췄습니다" }), lastEventId: 13 });
  assert.equal(state.meeting?.note, "멈췄습니다");
  assert.equal(state.turns.length, 2);
});

test("회의: 발언록은 질문마다 시작 순서로 놓고 바퀴가 바뀔 때만 구분선을 넣는다", () => {
  const remark: ChatTurn = { ...turn, id: "t2", seq: 2, text: "내 글", targets: [] };
  const state = stateFromSnapshot({
    ...meetingSnapshot(0, [
      run("b", { target: "codex", status: "done", startedAt: at(2), meta: seatMeta("s2", 1) }),
      run("a", { target: "codex", status: "done", startedAt: at(1), meta: seatMeta("s1", 1) }),
      run("c", { target: "codex", status: "done", startedAt: at(3), meta: seatMeta("s1", 2) }),
      run("d", { target: "codex", status: "done", startedAt: at(5), turnId: "t2", meta: seatMeta("s2", 2) }),
      run("e", { target: "claude", status: "running", startedAt: at(6), turnId: "t2", meta: seatMeta("f", 2, { part: "conclude" }) }),
    ]),
    turns: [remark, { ...turn, text: "주제", targets: [] }],
  });
  const keys = meetingTranscript(state).map((item) => (item.type === "turn" ? `turn:${item.turn.id}:${item.first}` : item.type === "round" ? `round:${item.round}` : item.type === "run" ? `run:${item.run.id}` : `parallel:${item.runs.map((r) => r.id).join("+")}`));
  assert.deepEqual(keys, ["turn:t1:true", "round:1", "run:a", "run:b", "round:2", "run:c", "turn:t2:false", "run:d", "run:e"]);
  const conclusionFirst = stateFromSnapshot(meetingSnapshot(0, [run("z", { target: "codex", startedAt: at(1), meta: seatMeta("s1", 3, { part: "conclude" }) })]));
  assert.deepEqual(meetingTranscript(conclusionFirst).map((item) => item.type), ["turn", "run"]);
});

test("회의: 같은 대상이 두 자리에 앉아도 자리별로 최근 발언과 토큰을 따로 센다", () => {
  const state = stateFromSnapshot(meetingSnapshot(0, [
    run("a", { target: "codex", status: "done", startedAt: at(1), meta: seatMeta("s1", 1), usage: { inputTokens: 100, outputTokens: 40, thinkingTokens: 10 } }),
    run("b", { target: "codex", status: "done", startedAt: at(2), meta: seatMeta("s2", 1), usage: { outputTokens: 7 } }),
    run("c", { target: "codex", status: "running", startedAt: at(3), meta: seatMeta("s1", 2) }),
    run("d", { target: "codex", status: "done", startedAt: at(4), meta: seatMeta("s1", 2), usage: { inputTokens: 1, outputTokens: 2 } }),
    run("e", { target: "claude", status: "done", startedAt: at(5), meta: seatMeta("f", 2, { part: "facilitate" }), usage: { costUsd: 0.1 } }),
    run("plain", { status: "done", startedAt: at(6), usage: { outputTokens: 999 } }),
  ]));
  const latest = latestRunBySeat(state);
  assert.equal(latest.s1.id, "c");
  assert.equal(latest.s2.id, "b");
  assert.equal(latest.f.id, "e");
  assert.equal(Object.keys(latest).length, 3);
  const usage = seatUsageTotals(state);
  assert.deepEqual(usage.s1, { inputTokens: 101, outputTokens: 42, thinkingTokens: 10 });
  assert.deepEqual(usage.s2, { outputTokens: 7 });
  // 알려 준 토큰이 없으면 0 이 아니라 빈 값.
  assert.deepEqual(usage.f, {});
  assert.equal(usage.s3, undefined);
});

test("회의: 머리줄 상태 문구", () => {
  assert.equal(meetingStatusText(meetingOf({ round: 1, rounds: 3, next: { round: 2, seatId: "s2", part: "speak" } })), "2/3바퀴 · Codex 2 발언 중");
  assert.equal(meetingStatusText(meetingOf({ next: undefined })), "1/2바퀴 · 진행 중");
  const withFacilitator = meetingOf({ facilitator: { type: "seat", seat: { id: "f", target: "claude", name: "Claude Code" } }, next: { round: 1, seatId: "f", part: "facilitate" } });
  assert.equal(meetingStatusText(withFacilitator), "1/2바퀴 · Claude Code 정리 중");
  assert.equal(meetingStatusText({ ...withFacilitator, round: 2, next: { round: 2, seatId: "f", part: "conclude" } }), "2/2바퀴 · Claude Code 결론 작성 중");
  assert.equal(meetingStatusText(meetingOf({ state: "waiting", facilitator: { type: "user" } })), "1/2바퀴 · 내 차례");
  assert.equal(meetingStatusText(meetingOf({ state: "done", round: 2, next: undefined })), "2/2바퀴 · 끝남");
  assert.equal(meetingStatusText(meetingOf({ state: "stopped" })), "1/2바퀴 · 멈춤");
  assert.equal(meetingStatusText(meetingOf({ state: "error", round: 3 })), "3/3바퀴 · 오류로 멈춤");
  // 주제를 받기 전에는 바퀴를 쓰지 않는다.
  assert.equal(meetingStatusText(meetingOf({ state: "ready", topic: "", round: 0, next: undefined })), "주제를 기다리는 중");
});

/* ---------- 열린 회의 ---------- */

function openMeetingOf(patch: Partial<ChatMeeting> = {}): ChatMeeting {
  return meetingOf({
    open: true,
    seats: [
      { id: "s1", target: "claude", name: "Claude Code" },
      { id: "s2", target: "codex", name: "Codex" },
      { id: "s3", target: "agy", name: "Agy" },
    ],
    rounds: 1,
    ...patch,
  });
}

test("열린 회의: 머리줄 상태 문구는 바퀴를 쓰지 않는다", () => {
  assert.equal(isOpenMeeting(openMeetingOf()), true);
  assert.equal(isOpenMeeting(meetingOf()), false);
  assert.equal(isOpenMeeting(null), false);
  // 단계 진행은 open 이 붙어 와도 단계 화면을 쓴다.
  assert.equal(isOpenMeeting(pipelineOf({ open: true })), false);

  // 켜진 자리 중 몇 번째인지.
  assert.equal(meetingStatusText(openMeetingOf({ next: { round: 1, seatId: "s1", part: "speak" } })), "Claude Code 답하는 중 · 1/3");
  assert.equal(meetingStatusText(openMeetingOf({ round: 4, rounds: 4, next: { round: 4, seatId: "s2", part: "speak" } })), "Codex 답하는 중 · 2/3");
  // 쉬는 자리는 세지 않는다.
  const rested = openMeetingOf({ next: { round: 2, seatId: "s3", part: "speak" } });
  rested.seats = rested.seats.map((seat) => (seat.id === "s2" ? { ...seat, off: true } : seat));
  assert.equal(activeSeatCount(rested), 2);
  assert.equal(meetingStatusText(rested), "Agy 답하는 중 · 2/2");
  // 말하는 도중에 그 자리를 꺼도 발언은 끝까지 간다 — 그 자리는 센다.
  const cutting = openMeetingOf({ next: { round: 2, seatId: "s2", part: "speak" } });
  cutting.seats = cutting.seats.map((seat) => (seat.id === "s2" ? { ...seat, off: true } : seat));
  assert.equal(meetingStatusText(cutting), "Codex 답하는 중 · 2/3");
  assert.equal(meetingStatusText(openMeetingOf({ next: { round: 2, seatId: "s2", part: "conclude" } })), "Codex 결론 작성 중");
  assert.equal(meetingStatusText(openMeetingOf({ next: undefined })), "진행 중");

  // done 은 끝이 아니라 내 차례다.
  assert.equal(meetingStatusText(openMeetingOf({ state: "done", round: 3, rounds: 3, next: undefined })), "내 차례");
  assert.equal(meetingStatusText(openMeetingOf({ state: "ready", topic: "", round: 0, next: undefined })), "주제를 기다리는 중");
  assert.equal(meetingStatusText(openMeetingOf({ state: "stopped" })), "멈춤");
  assert.equal(meetingStatusText(openMeetingOf({ state: "error" })), "오류로 멈춤");
});

test("열린 회의: 발언록에 바퀴 구분선이 없고, 글 없이 이어 간 차례에만 '이어서'를 넣는다", () => {
  const second: ChatTurn = { ...turn, id: "t2", seq: 2, text: "두 번째 글", targets: [] };
  const third: ChatTurn = { ...turn, id: "t3", seq: 3, text: "진행 중에 보낸 글", targets: [] };
  const meta = (seatId: string, round: number, part: ChatRunMeta["part"] = "speak") => seatMeta(seatId, round, { part });
  const state = stateFromSnapshot({
    ...meetingSnapshot(0, [
      // 첫 글에 한 번씩 답한다(차례 1).
      run("a", { target: "claude", status: "done", startedAt: at(1), meta: meta("s1", 1) }),
      run("b", { target: "codex", status: "done", startedAt: at(2), meta: meta("s2", 1) }),
      // "한 번 더": 글 없이 차례 2.
      run("c", { target: "claude", status: "done", startedAt: at(3), meta: meta("s1", 2) }),
      run("d", { target: "codex", status: "done", startedAt: at(4), meta: meta("s2", 2) }),
      // 정리(결론)는 차례가 아니다.
      run("e", { target: "claude", status: "done", startedAt: at(5), meta: meta("s1", 2, "conclude") }),
      // 두 번째 글에 답한다(차례 3). 글이 앞에 있으니 구분선이 없다.
      run("f", { target: "claude", status: "done", startedAt: at(6), turnId: "t2", meta: meta("s1", 3) }),
      // 진행 중에 보낸 글 뒤로 같은 차례가 이어진다 — 구분선이 없다.
      run("g", { target: "codex", status: "done", startedAt: at(7), turnId: "t3", meta: meta("s2", 3) }),
      // 그 글 아래에서 "한 번 더"(차례 4).
      run("h", { target: "claude", status: "running", startedAt: at(8), turnId: "t3", meta: meta("s1", 4) }),
    ], openMeetingOf()),
    turns: [{ ...turn, text: "주제", targets: [] }, second, third],
  });
  const keys = meetingTranscript(state).map((item) => (item.type === "turn" ? `turn:${item.turn.id}` : item.type === "round" ? `round:${item.label}` : item.type === "run" ? `run:${item.run.id}` : `parallel:${item.runs.map((r) => r.id).join("+")}`));
  assert.deepEqual(keys, ["turn:t1", "run:a", "run:b", "round:이어서", "run:c", "run:d", "run:e", "turn:t2", "run:f", "turn:t3", "run:g", "round:이어서", "run:h"]);
  // 같은 실행을 바퀴를 정해 둔 옛 회의로 보면 "N바퀴" 구분선 그대로다.
  const closed = stateFromSnapshot({ ...meetingSnapshot(0, Object.values(state.runs)), turns: state.turns });
  assert.deepEqual(
    meetingTranscript(closed).flatMap((item) => (item.type === "round" ? [item.label] : [])),
    ["1바퀴", "2바퀴", "3바퀴", "4바퀴"],
  );
});

test("회의: 주제 없이 연 방은 질문 없이 시작하고, 첫 글이 주제가 된다", () => {
  const ready = meetingOf({ state: "ready", topic: "", round: 0, next: undefined });
  const created = stateFromMeetingCreated({
    conversation: { ...meetingSnapshot(0).conversation, title: "회의실", running: false, participants: [] },
    meeting: ready,
    lastEventId: 4,
  });
  assert.equal(created.lastEventId, 0);
  assert.deepEqual(created.turns, []);
  assert.equal(isMeetingReady(created.meeting), true);
  assert.equal(isMeetingReady(meetingOf()), false);
  assert.equal(isMeetingReady(null), false);
  // 기다리는 방은 읽을 기록이 없다. 발언록도 자리별 값도 비어 있다.
  assert.equal(isChatLive(created), false);
  assert.deepEqual(meetingTranscript(created), []);
  assert.deepEqual(latestRunBySeat(created), {});
  assert.deepEqual(seatUsageTotals(created), {});
  assert.deepEqual(meetingCost([], ready.seats), { costPartial: false, targets: [] });

  // 첫 글(remark) 응답: 질문이 발언록의 첫 줄(주제)이 되고 회의가 돈다.
  const topic: ChatTurn = { ...turn, text: "가격을 올릴까", targets: [] };
  const started = applyMeetingResponse(created, { meeting: meetingOf({ topic: "가격을 올릴까" }), turn: topic, lastEventId: 6 });
  assert.equal(started.lastEventId, 0);
  assert.equal(isMeetingReady(started.meeting), false);
  assert.equal(isChatLive(started), true);
  const items = meetingTranscript(started);
  assert.equal(items.length, 1);
  assert.equal(items[0].type === "turn" && items[0].first, true);
  // 같은 질문이 기록으로 다시 와도 겹치지 않는다.
  assert.equal(applyEvents(started, [{ id: 5, at: AT, type: "turn.created", turn: topic, runs: [] }]).turns.length, 1);
  // 스냅샷으로 다시 들어와도 같다.
  const reopened = stateFromSnapshot({ ...meetingSnapshot(4, [], ready), turns: [] });
  assert.equal(isMeetingReady(reopened.meeting), true);
  assert.deepEqual(meetingTranscript(reopened), []);
});

/* ---------- 회의 비용 ---------- */

test("회의 비용: 도구별·합계 토큰과 비용, 비용을 모르는 도구가 있으면 일부 표시", () => {
  const cost = meetingCost([
    run("a", { target: "claude", status: "done", startedAt: at(1), usage: { inputTokens: 1000, outputTokens: 200, thinkingTokens: 50, costUsd: 0.25 } }),
    run("b", { target: "codex", status: "done", startedAt: at(2), usage: { inputTokens: 3000, outputTokens: 400 } }),
    // 실패·중단된 실행도 사용량이 있으면 넣는다.
    run("c", { target: "claude", status: "error", startedAt: at(3), usage: { inputTokens: 10, outputTokens: 5, costUsd: 0.5 } }),
    run("d", { target: "codex", status: "interrupted", startedAt: at(4), usage: { outputTokens: 6 } }),
    // 사용량을 알려 주지 않은 실행·진행 중인 실행은 발언 수만 센다.
    run("e", { target: "codex", status: "done", startedAt: at(5) }),
    run("f", { target: "claude", status: "running", startedAt: at(6) }),
  ]);
  assert.deepEqual(cost.targets.map((entry) => entry.target), ["claude", "codex"]);
  // 한도 정보도 서버 셈 표시도 없이 비용만 있으면 실제 청구("비용")다. 한도 정보가 없으니 tight 는 없다.
  assert.deepEqual(cost.targets[0], { target: "claude", runs: 3, subscription: false, limits: [], inputTokens: 1010, outputTokens: 205, thinkingTokens: 50, costUsd: 0.75, costLabel: "비용" });
  assert.deepEqual(cost.targets[1], { target: "codex", runs: 3, subscription: false, limits: [], inputTokens: 3000, outputTokens: 406 });
  assert.equal(cost.costLabel, "비용");
  assert.equal(cost.inputTokens, 4010);
  assert.equal(cost.outputTokens, 611);
  assert.equal(cost.thinkingTokens, 50);
  assert.equal(cost.costUsd, 0.75);
  // Codex 는 토큰은 있는데 비용이 없다 — 합계 비용은 전체가 아니다.
  assert.equal(cost.costPartial, true);

  const full = meetingCost([
    run("a", { target: "claude", status: "done", startedAt: at(1), usage: { inputTokens: 1, outputTokens: 2, costUsd: 0.5 } }),
    // 토큰도 비용도 모르는 도구는 일부 표시의 근거가 아니다.
    run("b", { target: "agy", status: "done", startedAt: at(2) }),
  ]);
  assert.equal(full.costUsd, 0.5);
  assert.equal(full.costPartial, false);
});

test("회의 비용: 모르는 값은 0 으로 채우지 않는다", () => {
  const none = meetingCost([run("a", { target: "codex", status: "done", startedAt: at(1) }), run("b", { target: "agy", status: "done", startedAt: at(2), usage: {} })]);
  assert.deepEqual(none, {
    costPartial: false,
    targets: [
      { target: "codex", runs: 1, subscription: false, limits: [] },
      { target: "agy", runs: 1, subscription: false, limits: [] },
    ],
  });
  assert.equal(none.inputTokens, undefined);
  assert.equal(none.outputTokens, undefined);
  assert.equal(none.thinkingTokens, undefined);
  assert.equal(none.costUsd, undefined);

  // 한 항목만 아는 경우 그 항목만 생긴다. 숫자가 아닌 값·음수는 버린다.
  const partial = meetingCost([
    run("a", { target: "agy", status: "done", startedAt: at(1), usage: { outputTokens: 7 } }),
    run("b", { target: "agy", status: "done", startedAt: at(2), usage: { inputTokens: Number.NaN, outputTokens: -1, costUsd: Number.POSITIVE_INFINITY } }),
  ]);
  assert.deepEqual(partial.targets, [{ target: "agy", runs: 2, subscription: false, limits: [], outputTokens: 7 }]);
  assert.equal(partial.inputTokens, undefined);
  assert.equal(partial.outputTokens, 7);
  assert.equal(partial.costUsd, undefined);
  assert.equal(partial.costPartial, true);
  // 도구가 0 이라고 알려 준 값은 0 그대로 둔다.
  const zero = meetingCost([run("a", { target: "claude", status: "done", startedAt: at(1), usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 } })]);
  assert.equal(zero.inputTokens, 0);
  assert.equal(zero.costUsd, 0);
  assert.equal(zero.costPartial, false);
});

test("회의 비용: 구독 한도는 가장 이른 실행의 처음 값에서 가장 늦은 실행의 마지막 값까지", () => {
  const cost = meetingCost([
    // 받은 순서가 섞여 있어도 시작한 순서로 본다.
    run("late", {
      target: "claude", status: "done", startedAt: at(9),
      usage: { outputTokens: 1, costUsd: 0.25, limits: [{ window: "5h", usedPct: 68 }, { window: "7d", usedPct: 41, startPct: 40, resetsAt: "2026-12-14T00:00:00.000Z" }] },
    }),
    run("early", {
      target: "claude", status: "done", startedAt: at(1),
      usage: { outputTokens: 1, costUsd: 0.25, limits: [{ window: "7d", usedPct: 40, startPct: 39, resetsAt: "2026-12-13T00:00:00.000Z" }, { window: "5h", usedPct: 60 }] },
    }),
    // 한도를 알려 주지 않은 중간 실행은 값을 바꾸지 않는다.
    run("middle", { target: "claude", status: "interrupted", startedAt: at(5), usage: { outputTokens: 1 } }),
    run("codex1", { target: "codex", status: "done", startedAt: at(2), usage: { inputTokens: 5, plan: "prolite", limits: [{ window: "7d", usedPct: 65 }, { window: "300m", usedPct: 12, startPct: 10 }] } }),
    run("agy1", { target: "agy", status: "done", startedAt: at(3), usage: { outputTokens: 9 } }),
  ], [{ target: "codex" }, { target: "claude" }, { target: "codex" }]);
  // 자리 순서가 먼저, 자리에 없는 도구는 처음 발언한 순서로 뒤에.
  assert.deepEqual(cost.targets.map((entry) => entry.target), ["codex", "claude", "agy"]);
  const [codex, claude, agy] = cost.targets;
  assert.equal(claude.subscription, true);
  // 주간이 먼저, 그다음 5시간.
  assert.deepEqual(claude.limits, [
    { window: "7d", fromPct: 39, toPct: 41, resetsAt: "2026-12-14T00:00:00.000Z" },
    { window: "5h", fromPct: 60, toPct: 68 },
  ]);
  assert.equal(claude.costUsd, 0.5);
  assert.equal(codex.subscription, true);
  assert.equal(codex.plan, "prolite");
  // 처음 값이 없으면 그 실행의 사용률에서 시작한다.
  assert.deepEqual(codex.limits, [{ window: "7d", fromPct: 65, toPct: 65 }, { window: "300m", fromPct: 10, toPct: 12 }]);
  assert.equal(codex.costUsd, undefined);
  assert.equal(agy.subscription, false);
  assert.deepEqual(agy.limits, []);
  assert.equal(agy.plan, undefined);
  // 구독이어도 비용(정가 환산)은 알려 준 도구의 것만 더한다.
  assert.equal(cost.costUsd, 0.5);
  assert.equal(cost.costPartial, true);
  // 잘못된 한도 칸은 버린다 — 구독으로 보지 않는다.
  const bad = meetingCost([run("x", { target: "claude", status: "done", startedAt: at(1), usage: { limits: [{ window: "7d", usedPct: Number.NaN }, { window: "", usedPct: 3 }] } })]);
  assert.equal(bad.targets[0].subscription, false);
  assert.deepEqual(bad.targets[0].limits, []);
  assert.equal(bad.targets[0].tight, undefined);
});

test("회의 비용: 남은 양이 가장 적은 한도 창과 이 속도로 남은 횟수", () => {
  const cost = meetingCost([
    // Claude: 세 차례(바퀴 1·2·3)에 걸쳐 5시간 창이 66 → 72, 주간 창이 39 → 41.
    run("c1", { target: "claude", status: "done", startedAt: at(1), meta: seatMeta("s1", 1), usage: { costUsd: 0.3, limits: [{ window: "7d", usedPct: 40, startPct: 39 }, { window: "5h", usedPct: 68, startPct: 66 }] } }),
    // 같은 차례에 두 자리로 답해도 차례는 하나로 센다.
    run("c1b", { target: "claude", status: "done", startedAt: at(2), meta: seatMeta("s2", 1), usage: { costUsd: 0.1, limits: [{ window: "5h", usedPct: 69 }] } }),
    run("c2", { target: "claude", status: "done", startedAt: at(4), meta: seatMeta("s1", 2), usage: { costUsd: 0.2, limits: [{ window: "7d", usedPct: 41 }, { window: "5h", usedPct: 70 }] } }),
    run("c3", { target: "claude", status: "done", startedAt: at(7), meta: seatMeta("s1", 3), usage: { costUsd: 0.2, limits: [{ window: "5h", usedPct: 72 }] } }),
    // Codex: 서버가 단가로 셈한 비용. 주간 창만 알려 주고 이 회의 동안 그대로다 — 속도를 모르니 남은 횟수는 없다.
    run("x1", { target: "codex", status: "done", startedAt: at(3), meta: seatMeta("s2", 1), usage: { inputTokens: 10, costUsd: 0.02, costEstimated: true, limits: [{ window: "7d", usedPct: 67 }] } }),
    // 한도 정보가 없는 도구에는 tight 가 없다.
    run("a1", { target: "agy", status: "done", startedAt: at(5), meta: seatMeta("s1", 2), usage: { outputTokens: 9 } }),
  ]);
  const [claude, codex, agy] = cost.targets;
  // 5시간 창이 28% 남아 주간 창(59%)보다 빠듯하다. 세 차례에 6%p → 차례당 2%p → 14번.
  assert.deepEqual(claude.tight, { window: "5h", remainingPct: 28, dropPct: 6, measured: true, turnsLeft: 14 });
  assert.deepEqual(codex.tight, { window: "7d", remainingPct: 33, dropPct: 0, measured: false });
  assert.equal("turnsLeft" in (codex.tight ?? {}), false);
  assert.equal(agy.tight, undefined);
  // 도구가 준 값(구독)도 서버가 셈한 값도 화면에서는 "환산"이다.
  assert.equal(claude.costLabel, "환산");
  assert.equal(codex.costLabel, "환산");
  assert.equal(agy.costLabel, undefined);
  assert.equal(cost.costLabel, "환산");
  assert.equal(cost.costPartial, true);

  // 자리 정보(meta)가 없는 실행은 실행 수가 차례 수다: 두 번에 3%p → 차례당 1.5%p, 남은 30% → 20번.
  const plain = meetingCost([
    run("p1", { target: "codex", status: "done", startedAt: at(1), usage: { limits: [{ window: "5h", usedPct: 68, startPct: 67 }] } }),
    run("p2", { target: "codex", status: "done", startedAt: at(2), usage: { limits: [{ window: "5h", usedPct: 70 }] } }),
  ]);
  assert.deepEqual(plain.targets[0].tight, { window: "5h", remainingPct: 30, dropPct: 3, measured: true, turnsLeft: 20 });
  // 비용을 모르면 이름도 없다(0 이나 추정치를 쓰지 않는다).
  assert.equal(plain.costUsd, undefined);
  assert.equal(plain.costLabel, undefined);

  // 사용률이 내려갔으면(창 초기화) 줄어든 양은 0 이고 남은 횟수는 없다. 100 을 넘은 사용률은 남은 양 0.
  const reset = meetingCost([
    run("r1", { target: "claude", status: "done", startedAt: at(1), usage: { limits: [{ window: "5h", usedPct: 90 }] } }),
    run("r2", { target: "claude", status: "done", startedAt: at(2), usage: { limits: [{ window: "5h", usedPct: 4 }, { window: "7d", usedPct: 104, startPct: 99 }] } }),
  ]);
  assert.deepEqual(reset.targets[0].tight, { window: "7d", remainingPct: 0, dropPct: 5, measured: true, turnsLeft: 0 });
  assert.deepEqual(meetingCost([run("r1", { target: "claude", status: "done", startedAt: at(1), usage: { limits: [{ window: "5h", usedPct: 90 }] } }), run("r2", { target: "claude", status: "done", startedAt: at(2), usage: { limits: [{ window: "5h", usedPct: 4 }] } })]).targets[0].tight, { window: "5h", remainingPct: 96, dropPct: 0, measured: true });
  // 소수 사용률의 차이도 찌꺼기 없이 셈한다.
  assert.deepEqual(meetingCost([run("f1", { target: "codex", status: "done", startedAt: at(1), usage: { limits: [{ window: "7d", usedPct: 65, startPct: 64.2 }] } })]).targets[0].tight, { window: "7d", remainingPct: 35, dropPct: 0.8, measured: true, turnsLeft: 43 });
});

test("회의 비용: 환산과 비용의 이름", () => {
  assert.equal(usageCostLabel(undefined), null);
  assert.equal(usageCostLabel({ outputTokens: 3 }), null);
  assert.equal(usageCostLabel({ costUsd: 0.1 }), "비용");
  assert.equal(usageCostLabel({ costUsd: 0.1, costEstimated: true }), "환산");
  assert.equal(usageCostLabel({ costUsd: 0.1, limits: [{ window: "5h", usedPct: 10 }] }), "환산");
  assert.equal(usageCostLabel({ costUsd: 0.1, limits: [] }), "비용");
  // 실제 청구 실행이 섞여 있으면 합계는 "비용"이다.
  const mixed = meetingCost([
    run("a", { target: "claude", status: "done", startedAt: at(1), usage: { costUsd: 0.5, limits: [{ window: "5h", usedPct: 10 }] } }),
    run("b", { target: "agy", status: "done", startedAt: at(2), usage: { costUsd: 0.25 } }),
  ]);
  assert.deepEqual(mixed.targets.map((entry) => entry.costLabel), ["환산", "비용"]);
  assert.equal(mixed.costLabel, "환산", "실제 청구액과 환산액이 섞인 합계는 실제 청구액이 아니다");
  // 한도 정보를 한 번이라도 준 도구는 구독이다 — 한도 없이 끝난 실행이 섞여 있어도 "환산".
  const sometimes = meetingCost([
    run("a", { target: "claude", status: "done", startedAt: at(1), usage: { costUsd: 0.5, limits: [{ window: "5h", usedPct: 10 }] } }),
    run("b", { target: "claude", status: "done", startedAt: at(2), usage: { costUsd: 0.25 } }),
  ]);
  assert.equal(sometimes.targets[0].costLabel, "환산");
  assert.equal(sometimes.costLabel, "환산");
});

test("회의 준비: 기억한 설정을 읽고 모르는 값은 버린다", () => {
  const stored = parseStoredMeetingSetup(JSON.stringify({
    seats: [
      { target: "codex", model: "gpt", effort: "high", name: "가", role: "찬성" },
      { target: "codex", role: "반대" },
      { target: "nope" },
      "x",
    ],
    rounds: 99,
    facilitator: { type: "seat", seat: { target: "claude", model: "opus" } },
  }));
  // 옛 저장값의 바퀴 수·간사는 읽지 않는다 — 참석자만 남는다.
  assert.deepEqual(stored, {
    seats: [{ target: "codex", model: "gpt", effort: "high", name: "가", role: "찬성" }, { target: "codex", role: "반대" }],
  });
  assert.deepEqual(parseStoredMeetingSetup(JSON.stringify({ seats: [{ target: "codex" }, { target: "agy" }], facilitator: { type: "seat", seat: { target: "x" } } })), {
    seats: [{ target: "codex" }, { target: "agy" }],
  });
  assert.equal(parseStoredMeetingSetup(JSON.stringify({ seats: [{ target: "codex" }] })), null);
  assert.equal(parseStoredMeetingSetup("{not json"), null);
  assert.equal(parseStoredMeetingSetup(null), null);
  const many = parseStoredMeetingSetup(JSON.stringify({ seats: Array.from({ length: 12 }, () => ({ target: "codex" })), rounds: 0, facilitator: { type: "user" } }));
  assert.equal(many?.seats.length, MEETING_LIMITS.maxSeats);
  assert.deepEqual(Object.keys(many ?? {}), ["seats"]);
});

test("회의 준비: 기본 참석자와 전송용 자리", () => {
  const codexTarget: ChatTargetInfo = { id: "codex", label: "Codex", available: true, models: [{ id: "gpt", label: "GPT" }] };
  const codexOff: ChatTargetInfo = { id: "codex", label: "Codex", available: false, reason: "설치 안 됨" };
  const all = [pinnedTarget, claudeTarget, codexOff];
  // 보통 대화에서 둘 이상 골랐으면 그대로(쓸 수 없는 대상은 뺀다).
  assert.deepEqual(defaultMeetingSetup([claudeTarget, codexTarget, { ...pinnedTarget, available: false }], ["codex", "agy", "claude"], { claude: { model: "opus", effort: "high" } }).seats, [
    { target: "codex" },
    { target: "claude", model: "opus", effort: "high" },
  ]);
  // 하나만 골랐으면 쓸 수 있는 대상 앞에서 둘. 모델을 꼭 골라야 하는 대상은 기본 모델을 채운다.
  assert.deepEqual(defaultMeetingSetup(all, ["claude"], {}), { seats: [{ target: "agy", model: "g-high" }, { target: "claude" }] });
  // 쓸 수 있는 대상이 하나뿐이면 그 대상 두 자리.
  assert.deepEqual(defaultMeetingSetup([claudeTarget, codexOff], [], {}).seats, [{ target: "claude" }, { target: "claude" }]);
  assert.deepEqual(defaultMeetingSetup([codexOff], ["codex"], {}).seats, []);

  assert.deepEqual(toMeetingSeatInput(claudeTarget, { target: "claude", model: "opus", effort: "max", name: "  검토자 ", role: " " }), { target: "claude", model: "opus", name: "검토자" });
  assert.deepEqual(toMeetingSeatInput(claudeTarget, { target: "claude", model: "gone", role: "x".repeat(400) }), { target: "claude", role: "x".repeat(MEETING_LIMITS.maxRoleChars) });
  assert.deepEqual(toMeetingSeatInput(undefined, { target: "agy", model: "m" }), { target: "agy" });
});

/* ---------- 단계 진행 ---------- */

function pipelineOf(patch: Partial<ChatMeeting> = {}): ChatMeeting {
  return {
    mode: "pipeline",
    workDir: "/home/x/.multi-agent-chat/work/1a2b3c4d",
    topic: "과제",
    seats: [
      { id: "s1", target: "claude", name: "조사 담당", role: "자료 조사" },
      { id: "s2", target: "codex", name: "Codex", role: "대본 작성" },
      { id: "s3", target: "agy", name: "Agy", role: "연출" },
      { id: "s4", target: "claude", name: "Claude Code", role: "검수" },
    ],
    facilitator: { type: "none" },
    rounds: 1,
    round: 1,
    state: "running",
    next: { round: 1, seatId: "s2", part: "speak" },
    ...patch,
  };
}

test("단계 진행: 머리줄 상태 문구", () => {
  assert.equal(pipelineStatusText(pipelineOf()), "2/4단계 · Codex 대본 작성 중");
  assert.equal(pipelineStatusText(pipelineOf({ next: { round: 1, seatId: "s4", part: "speak" } })), "4/4단계 · Claude Code 검수 중");
  assert.equal(pipelineStatusText(pipelineOf({ state: "done", next: undefined })), "4단계 끝남");
  assert.equal(pipelineStatusText(pipelineOf({ state: "error" })), "2단계에서 오류로 멈춤");
  assert.equal(pipelineStatusText(pipelineOf({ state: "stopped", next: { round: 1, seatId: "s3", part: "speak" } })), "3단계에서 멈춤");
  // 다시 돌린 회차는 앞에 붙인다.
  assert.equal(pipelineStatusText(pipelineOf({ rounds: 2, round: 2, next: { round: 2, seatId: "s1", part: "speak" } })), "2회차 · 1/4단계 · 조사 담당 자료 조사 중");
  assert.equal(pipelineStatusText(pipelineOf({ rounds: 2, round: 2, state: "done", next: undefined })), "2회차 · 4단계 끝남");
  assert.equal(pipelineStatusText(pipelineOf({ rounds: 3, round: 3, state: "error", next: { round: 3, seatId: "s4", part: "speak" } })), "3회차 · 4단계에서 오류로 멈춤");
  // 끝난 뒤 "한 번 더"를 누른 직후: 지난 회차(round 1)가 아니라 다음 차례의 회차를 쓴다.
  assert.equal(pipelineStatusText(pipelineOf({ rounds: 2, round: 1, next: { round: 2, seatId: "s1", part: "speak" } })), "2회차 · 1/4단계 · 조사 담당 자료 조사 중");
  // 맡은 일이 길면 자르고, 없으면 지어내지 않는다. 다음 차례를 모르면 단계 번호를 쓰지 않는다.
  const long = pipelineOf({ seats: [{ id: "s1", target: "codex", name: "Codex", role: "유튜브  쇼츠 대본을 세 가지 버전으로\n나눠 쓴다" }, { id: "s2", target: "claude", name: "Claude Code" }], next: { round: 1, seatId: "s1", part: "speak" } });
  assert.equal(pipelineStatusText(long), "1/2단계 · Codex 유튜브 쇼츠 대본을 세 가지 … 중");
  assert.equal(pipelineStatusText({ ...long, next: { round: 1, seatId: "s2", part: "speak" } }), "2/2단계 · Claude Code 진행 중");
  assert.equal(pipelineStatusText(pipelineOf({ next: undefined })), "4단계 · 진행 중");
  assert.equal(pipelineStatusText(pipelineOf({ state: "stopped", next: undefined })), "멈춤");
  assert.equal(pipelineStatusText(pipelineOf({ state: "error", next: { round: 1, seatId: "gone", part: "speak" } })), "오류로 멈춤");
  // 과제를 받기 전.
  assert.equal(pipelineStatusText(pipelineOf({ state: "ready", topic: "", round: 0, next: undefined })), "과제를 기다리는 중");
  assert.equal(pipelineStepNumber(pipelineOf(), "s3"), 3);
  assert.equal(pipelineStepNumber(pipelineOf(), "f"), 0);
  assert.equal(pipelineStepNumber(pipelineOf(), undefined), 0);
});

test("단계 진행: 발언록은 1회차에 구분선이 없고 2회차부터 넣는다, 발언마다 단계 번호가 붙는다", () => {
  const keysOf = (state: ReturnType<typeof stateFromSnapshot>) =>
    meetingTranscript(state).map((item) => (item.type === "turn" ? `turn:${item.turn.id}:${item.first}` : item.type === "round" ? `round:${item.label}` : item.type === "run" ? `run:${item.run.id}:${item.step ?? "-"}` : "parallel"));
  const stepMeta = (seatId: string, round: number): ChatRunMeta => ({ seatId, seatName: seatId, round, part: "speak" });
  const first = [
    run("a", { target: "claude", status: "done", startedAt: at(1), meta: stepMeta("s1", 1) }),
    run("b", { target: "codex", status: "done", startedAt: at(2), meta: stepMeta("s2", 1) }),
    run("c", { target: "agy", status: "done", startedAt: at(3), meta: stepMeta("s3", 1) }),
    run("d", { target: "claude", status: "done", startedAt: at(4), meta: stepMeta("s4", 1) }),
  ];
  // 한 번만 돌았으면 구분선이 없다.
  assert.deepEqual(keysOf(stateFromSnapshot(meetingSnapshot(0, first, pipelineOf({ state: "done", next: undefined })))), ["turn:t1:true", "run:a:1", "run:b:2", "run:c:3", "run:d:4"]);
  // 새 단계를 앞에 끼워도 과거 발언은 실행 당시 번호를 쓴다. 옛 실행은 삽입 전에 저장한 번호를 쓴다.
  const fixed = first.map((entry, i) => i === 1 ? { ...entry, meta: { ...entry.meta!, stepNumber: 2 } } : entry);
  const inserted = pipelineOf({ state: "done", next: undefined, seats: [pipelineOf().seats[0], { id: "new", target: "codex", name: "새 단계", role: "검토" }, ...pipelineOf().seats.slice(1)], stepNumbers: { c: 3, d: 4 } });
  assert.deepEqual(keysOf(stateFromSnapshot(meetingSnapshot(0, fixed, inserted))), ["turn:t1:true", "run:a:1", "run:b:2", "run:c:3", "run:d:4"]);

  // 지시를 넣어 다시 돌리면 그 지시 뒤에 "2회차", "한 번 더"로 또 돌리면 같은 질문 아래 "3회차".
  const remark: ChatTurn = { ...turn, id: "t2", seq: 2, text: "도입부를 줄여 주세요", targets: [] };
  const again = stateFromSnapshot({
    ...meetingSnapshot(0, [
      ...first,
      run("e", { target: "claude", status: "done", startedAt: at(6), turnId: "t2", meta: stepMeta("s1", 2) }),
      run("f", { target: "codex", status: "done", startedAt: at(7), turnId: "t2", meta: stepMeta("s2", 2) }),
      run("g", { target: "claude", status: "running", startedAt: at(9), turnId: "t2", meta: stepMeta("s1", 3) }),
      run("h", { target: "codex", status: "done", startedAt: at(8), turnId: "t2", meta: stepMeta("gone", 2) }),
    ], pipelineOf({ rounds: 3, round: 3, next: { round: 3, seatId: "s1", part: "speak" } })),
    turns: [{ ...turn, text: "과제", targets: [] }, remark],
  });
  assert.deepEqual(keysOf(again), [
    "turn:t1:true", "run:a:1", "run:b:2", "run:c:3", "run:d:4",
    "turn:t2:false", "round:2회차", "run:e:1", "run:f:2", "run:h:-", "round:3회차", "run:g:1",
  ]);

  // 회의는 그대로: 1바퀴부터 "N바퀴" 구분선, 단계 번호 없음.
  const meeting = stateFromSnapshot(meetingSnapshot(0, [run("a", { target: "codex", status: "done", startedAt: at(1), meta: seatMeta("s1", 1) })]));
  assert.deepEqual(keysOf(meeting), ["turn:t1:true", "round:1바퀴", "run:a:-"]);
});

test("단계 진행 준비: 방식·회의 설정·단계 목록을 따로 기억한다", () => {
  const meeting = { seats: [{ target: "codex" as const, role: "찬성" }, { target: "claude" as const }] };
  const steps = [{ target: "agy" as const, model: "g-high", role: "자료 조사" }, { target: "codex" as const, name: "작가", role: "대본 작성" }];

  // 옛 형식(회의 설정만)은 회의로 읽고 단계 목록은 없다. 옛 저장값의 바퀴 수·간사는 버린다.
  assert.deepEqual(parseStoredSetup(JSON.stringify({ ...meeting, rounds: 3, facilitator: { type: "user" } })), { mode: "meeting", meeting, steps: null });
  assert.deepEqual(parseStoredSetup(JSON.stringify({ mode: "pipeline", ...meeting, rounds: 3, facilitator: { type: "seat", seat: { target: "claude" } }, steps })), { mode: "pipeline", meeting, steps });
  // 다시 저장하면 바퀴 수·간사 키가 남지 않는다.
  assert.deepEqual(Object.keys(JSON.parse(serializeStoredSetup(parseStoredSetup(JSON.stringify({ ...meeting, rounds: 3, facilitator: { type: "user" } }))))), ["mode", "seats"]);
  assert.deepEqual(parseStoredSetup(null), { mode: "meeting", meeting: null, steps: null });
  assert.deepEqual(parseStoredSetup("{not json"), { mode: "meeting", meeting: null, steps: null });

  // 둘 다 손댔으면 둘 다 남는다 — 방식을 바꿔 저장해도 다른 쪽이 그대로다.
  const both = serializeStoredSetup({ mode: "pipeline", meeting, steps });
  assert.deepEqual(parseStoredSetup(both), { mode: "pipeline", meeting, steps });
  assert.deepEqual(parseStoredSetup(serializeStoredSetup({ ...parseStoredSetup(both), mode: "meeting" })), { mode: "meeting", meeting, steps });
  // 옛 화면(회의 설정만 읽는다)도 같은 값을 읽는다.
  assert.deepEqual(parseStoredMeetingSetup(both), meeting);

  // 한쪽만 손댔으면 다른 쪽은 쓰지 않는다(기본값을 쓰게 둔다).
  assert.deepEqual(parseStoredSetup(serializeStoredSetup({ mode: "pipeline", meeting: null, steps })), { mode: "pipeline", meeting: null, steps });
  assert.deepEqual(parseStoredSetup(serializeStoredSetup({ mode: "pipeline", meeting: null, steps: null })), { mode: "pipeline", meeting: null, steps: null });
  assert.deepEqual(parseStoredSetup(serializeStoredSetup({ mode: "meeting", meeting, steps: null })), { mode: "meeting", meeting, steps: null });

  // 모르는 방식은 회의, 모르는 대상의 단계는 버리고 남은 것이 최소보다 적으면 없는 것으로 본다. 넘치면 앞에서 자른다.
  assert.deepEqual(parseStoredSetup(JSON.stringify({ mode: "x", steps: [{ target: "codex", role: "가" }, { target: "nope" }, "y"] })), { mode: "meeting", meeting: null, steps: null });
  assert.equal(parseStoredSetup(JSON.stringify({ mode: "pipeline", steps: Array.from({ length: 12 }, () => ({ target: "codex", role: "가" })) })).steps?.length, MEETING_LIMITS.maxSeats);
  assert.equal(parseStoredSetup(JSON.stringify({ mode: "pipeline", steps: "x" })).steps, null);
});

test("단계 진행 준비: 글을 단계 줄로 바꾼다", () => {
  const codexTarget: ChatTargetInfo = { id: "codex", label: "Codex", available: true, models: [{ id: "gpt", label: "GPT", efforts: ["low", "high"] }] };
  const claudeOff: ChatTargetInfo = { ...claudeTarget, available: false, reason: "설치 안 됨" };
  const all = [pinnedTarget, claudeTarget, codexTarget];
  const prefs = { codex: { model: "gpt", effort: "high" }, claude: { model: "gone" }, agy: { model: "없는-모델" } };

  const four = pipelineStepsFromText("제미나이는 자료 조사, 코덱스는 대본 작성, 클로드는 검수, AGY는 연출", all, prefs);
  assert.deepEqual(four, {
    steps: [
      // 모델을 꼭 골라야 하는 대상은 기본 모델을 채우고, 기억한 모델·강도는 지금 목록에 있는 것만 쓴다.
      { target: "agy", model: "g-high", role: "자료 조사" },
      { target: "codex", model: "gpt", effort: "high", role: "대본 작성" },
      { target: "claude", role: "검수" },
      { target: "agy", model: "g-high", role: "연출" },
    ],
    lead: "",
    found: 4,
  });
  // 쓸 수 없는 대상도 줄은 넣는다(모델은 정하지 않는다) — 화면이 사유를 보이고 시작을 막는다.
  assert.deepEqual(pipelineStepsFromText("클로드는 검수", [claudeOff], { claude: { model: "opus" } }).steps, [{ target: "claude", role: "검수" }]);

  // 첫 이름 앞의 글은 과제로 돌려준다. 같은 대상이 두 번 나와도 단계는 따로다.
  const withLead = pipelineStepsFromText("쇼츠 한 편을 만든다. 코덱스는 초안, 클로드는 검토, 코덱스는 고쳐 쓰기", all, {});
  assert.equal(withLead.lead, "쇼츠 한 편을 만든다");
  assert.deepEqual(withLead.steps, [{ target: "codex", role: "초안" }, { target: "claude", role: "검토" }, { target: "codex", role: "고쳐 쓰기" }]);

  // 이름이 없으면 단계가 없다(화면은 줄을 바꾸지 않는다).
  assert.deepEqual(pipelineStepsFromText("자료를 조사하고 대본을 쓴다", all, {}), { steps: [], lead: "자료를 조사하고 대본을 쓴다", found: 0 });
  assert.deepEqual(pipelineStepsFromText("", all, {}).steps, []);

  // 넘치면 앞에서부터 최대 단계 수만 넣고, 찾은 수는 그대로 알려 준다.
  const many = pipelineStepsFromText(Array.from({ length: 12 }, (_, i) => `${i % 2 ? "코덱스" : "클로드"}는 ${i + 1}번 일`).join(", "), all, {});
  assert.equal(many.steps.length, MEETING_LIMITS.maxSeats);
  assert.equal(many.found, 12);
  assert.equal(many.steps[5].role, "6번 일");

  // 할 일이 없는 단계는 role 을 싣지 않는다(화면이 빈 칸으로 보이고 시작할 때 채우게 한다). 긴 할 일은 한도에서 자른다.
  assert.deepEqual(pipelineStepsFromText("코덱스, 클로드는 검수", all, {}).steps, [{ target: "codex" }, { target: "claude", role: "검수" }]);
  assert.equal(pipelineStepsFromText(`코덱스는 ${"가".repeat(400)}`, all, {}).steps[0].role?.length, MEETING_LIMITS.maxRoleChars);
  // 대상 목록에 없는 대상(목록을 아직 못 받음)도 줄은 만든다.
  assert.deepEqual(pipelineStepsFromText("제미나이는 조사", [], {}).steps, [{ target: "agy", role: "조사" }]);
});

test("단계 진행: 작업 폴더는 끝 두 토막만 보인다", () => {
  assert.equal(shortWorkDir("/home/x/.multi-agent-chat/work/1a2b3c4d"), "…/work/1a2b3c4d");
  assert.equal(shortWorkDir("/home/x/.multi-agent-chat/work/1a2b3c4d/"), "…/work/1a2b3c4d");
  assert.equal(shortWorkDir("/tmp/work"), "/tmp/work");
  assert.equal(shortWorkDir("work"), "work");
});

test("회의 자리 먼저 그리기: 순서를 한 칸 옮기고, 한 자리의 대상·모델만 바꾼다", () => {
  const meeting: ChatMeeting = {
    topic: "주제",
    seats: [
      { id: "s1", target: "codex", model: "gpt-a", effort: "low", name: "가", role: "찬성" },
      { id: "s2", target: "svc:one1", targetLabel: "My Server", model: "m1", name: "나", off: true },
      { id: "s3", target: "claude", name: "다" },
    ],
    facilitator: { type: "seat", seat: { id: "f", target: "codex", name: "Codex" } },
    rounds: 1,
    round: 1,
    state: "running",
    next: { round: 1, seatId: "s1", part: "speak" },
  };
  assert.deepEqual(movedSeatOrder(meeting, "s2", -1), ["s2", "s1", "s3"]);
  assert.deepEqual(movedSeatOrder(meeting, "s2", 1), ["s1", "s3", "s2"]);
  assert.equal(movedSeatOrder(meeting, "s1", -1), null, "맨 앞은 더 앞으로 가지 않는다");
  assert.equal(movedSeatOrder(meeting, "s3", 1), null);
  assert.equal(movedSeatOrder(meeting, "f", 1), null, "간사 자리는 순서에 없다");

  const moved = withSeatOrder(meeting, ["s3", "s1", "s2"]);
  assert.deepEqual(moved.seats.map((seat) => seat.id), ["s3", "s1", "s2"]);
  assert.deepEqual(moved.seats[1], meeting.seats[0], "자리 내용은 그대로다");
  assert.deepEqual(moved.next, meeting.next);
  for (const bad of [["s1", "s2"], ["s1", "s2", "s2"], ["s1", "s2", "s9"], ["s1", "s2", "s3", "f"]]) assert.equal(withSeatOrder(meeting, bad), meeting);

  // 도구 → 다른 도구: 모델·강도·서비스 이름표를 새 값으로 바꾸고 이름·역할·쉼은 둔다.
  const toClaude = withSeatSelection(meeting, "s1", { id: "claude" });
  assert.deepEqual(toClaude.seats[0], { id: "s1", target: "claude", name: "가", role: "찬성" });
  const toService = withSeatSelection(meeting, "s3", { id: "svc:two2", model: "big" }, "Other");
  assert.deepEqual(toService.seats[2], { id: "s3", target: "svc:two2", targetLabel: "Other", model: "big", name: "다" });
  const offTool = withSeatSelection(meeting, "s2", { id: "codex", model: "gpt-a", effort: "high" }, "쓰지 않는 이름표");
  assert.deepEqual(offTool.seats[1], { id: "s2", target: "codex", model: "gpt-a", effort: "high", name: "나", off: true });
  assert.equal(offTool.seats[0], meeting.seats[0]);
  // 간사 자리.
  const fac = withSeatSelection(meeting, "f", { id: "claude", model: "opus" });
  assert.deepEqual(fac.facilitator, { type: "seat", seat: { id: "f", target: "claude", model: "opus", name: "Codex" } });
  assert.equal(fac.seats, meeting.seats);
  assert.equal(withSeatSelection(meeting, "s9", { id: "claude" }), meeting);
  assert.equal(withSeatSelection({ ...meeting, facilitator: { type: "user" } }, "f", { id: "claude" }).facilitator.type, "user");
});

/* ---------- 동시에 답하기 ---------- */

test("동시 차례: 머리줄은 답하는 자리 수와 마친 자리/전체를 적는다", () => {
  const together = openMeetingOf({ speak: "parallel", next: { round: 1, seatId: "s1", part: "speak" }, speaking: ["s1", "s2", "s3"] });
  assert.equal(meetingStatusText(together), "3명 답하는 중 · 0/3");
  assert.equal(meetingStatusText({ ...together, speaking: ["s1", "s3"], spoken: ["s2"] }), "2명 답하는 중 · 1/3");
  // 실패한 자리도 이번 차례의 전체에 든다.
  assert.equal(meetingStatusText({ ...together, speaking: ["s1"], spoken: ["s2"], failed: ["s3"] }), "1명 답하는 중 · 1/3");
  // 이번 차례에 말할 자리가 하나뿐이면 차례로와 같은 글이다.
  assert.equal(meetingStatusText({ ...together, speaking: ["s1"] }), "Claude Code 답하는 중 · 1/3");
  // 바퀴를 정해 둔 회의.
  assert.equal(meetingStatusText(meetingOf({ speak: "parallel", speaking: ["s1", "s2"] })), "1/2바퀴 · 2명 발언 중 · 0/2");
  // 멈춘 뒤에는 보통 글.
  assert.equal(meetingStatusText({ ...together, state: "stopped", speaking: undefined }), "멈춤");
});

test("동시 차례: 발언록은 같은 차례의 발언을 자리 순서로 한 묶음에 놓는다", () => {
  const keysOf = (state: ReturnType<typeof stateFromSnapshot>) =>
    meetingTranscript(state).map((item) => (item.type === "turn" ? `turn:${item.turn.id}` : item.type === "round" ? `round:${item.label}` : item.type === "run" ? `run:${item.run.id}` : `parallel:${item.runs.map((r) => r.id).join("+")}`));
  const second: ChatTurn = { ...turn, id: "t2", seq: 2, text: "두 번째 글", targets: [] };
  const state = stateFromSnapshot({
    ...meetingSnapshot(0, [
      // 끝난 순서·시작 순서와 상관없이 자리 순서(slot)로 놓는다.
      run("c", { target: "agy", status: "done", startedAt: at(1), meta: seatMeta("s3", 1, { parallel: true, slot: 2 }) }),
      run("a", { target: "claude", status: "done", startedAt: at(2), meta: seatMeta("s1", 1, { parallel: true, slot: 0 }) }),
      run("b", { target: "codex", status: "error", startedAt: at(3), meta: seatMeta("s2", 1, { parallel: true, slot: 1 }) }),
      // 실패한 자리를 다시 돌린 발언도 같은 묶음에 든다.
      run("b2", { target: "codex", status: "done", startedAt: at(4), meta: seatMeta("s2", 1, { parallel: true, slot: 1 }) }),
      // 다음 차례는 차례로.
      run("d", { target: "claude", status: "done", startedAt: at(5), turnId: "t2", meta: seatMeta("s1", 2) }),
      run("e", { target: "codex", status: "running", startedAt: at(6), turnId: "t2", meta: seatMeta("s2", 2) }),
    ], openMeetingOf({ round: 2, rounds: 2 })),
    turns: [{ ...turn, text: "주제", targets: [] }, second],
  });
  assert.deepEqual(keysOf(state), ["turn:t1", "parallel:a+b+b2+c", "turn:t2", "run:d", "run:e"]);
  // 한 자리만 말한 동시 차례는 보통 발언으로 낸다.
  const single = stateFromSnapshot(meetingSnapshot(0, [run("a", { target: "claude", status: "done", startedAt: at(1), meta: seatMeta("s1", 1, { parallel: true, slot: 0 }) })], openMeetingOf()));
  assert.deepEqual(keysOf(single), ["turn:t1", "run:a"]);
  // 바퀴를 정해 둔 회의: 구분선은 묶음 앞에 한 번.
  const rounds = stateFromSnapshot(meetingSnapshot(0, [
    run("a", { target: "codex", status: "done", startedAt: at(1), meta: seatMeta("s1", 1, { parallel: true, slot: 0 }) }),
    run("b", { target: "codex", status: "done", startedAt: at(2), meta: seatMeta("s2", 1, { parallel: true, slot: 1 }) }),
    run("f", { target: "claude", status: "done", startedAt: at(3), meta: seatMeta("f", 1, { part: "facilitate" }) }),
  ]));
  assert.deepEqual(keysOf(rounds), ["turn:t1", "round:1바퀴", "parallel:a+b", "run:f"]);
});

test("발언 방식 토글: 먼저 그릴 값과 토글이 보일 값. 자리가 5개 이상이면 좁은 화면에서 패널로 옮긴다", () => {
  const base = openMeetingOf();
  assert.deepEqual(meetingSpeakToggle(base), { mode: "sequential", locked: false });
  const parallel = withMeetingSpeak(base, "parallel");
  assert.equal(parallel.speak, "parallel");
  assert.deepEqual(meetingSpeakToggle(parallel), { mode: "parallel", locked: false });
  assert.equal(withMeetingSpeak(parallel, "parallel"), parallel);
  const back = withMeetingSpeak(parallel, "sequential");
  assert.equal("speak" in back, false);
  assert.equal(withMeetingSpeak(base, "sequential"), base);
  assert.equal(meetingSpeakToggle(pipelineOf()), null);
  assert.equal(meetingStripSeatCount(base), 3);
  assert.equal(meetingStripSeatCount({ ...base, facilitator: { type: "user" } }), 4);
  assert.equal(meetingStripSeatCount({ ...base, facilitator: { type: "seat", seat: { id: "f", target: "claude", name: "간사" } } }), 4);
});

/* ---------- 자동 회의 ---------- */

function autoMeetingOf(patch: Partial<ChatMeeting> = {}): ChatMeeting {
  return meetingOf({
    facilitator: { type: "seat", seat: { id: "f", target: "claude", name: "간사" } },
    rounds: 5,
    auto: { goal: "출시 여부를 정한다", maxRounds: 5, on: true },
    next: { round: 1, seatId: "f", part: "open" },
    ...patch,
  });
}

test("자동 회의: 머리줄은 지금 바퀴/최대 바퀴와 하는 일을 적고, 결론이 나면 끝남과 돈 바퀴 수를 적는다", () => {
  assert.equal(isAutoMeeting(autoMeetingOf()), true);
  assert.equal(isAutoRunning(autoMeetingOf()), true);
  assert.equal(isAutoMeeting(meetingOf()), false);
  assert.equal(isAutoMeeting(null), false);
  assert.equal(meetingStatusText(autoMeetingOf({ state: "ready", topic: "", round: 0, next: undefined })), "주제를 기다리는 중");
  assert.equal(meetingStatusText(autoMeetingOf()), "에이전트 회의 · 1/5 바퀴 · 간사 여는 중");
  assert.equal(meetingStatusText(autoMeetingOf({ round: 2, next: { round: 2, seatId: "s2", part: "speak" } })), "에이전트 회의 · 2/5 바퀴 · Codex 2 발언 중");
  assert.equal(meetingStatusText(autoMeetingOf({ round: 2, next: { round: 2, seatId: "f", part: "facilitate" } })), "에이전트 회의 · 2/5 바퀴 · 간사 정리 중");
  assert.equal(meetingStatusText(autoMeetingOf({ round: 3, next: { round: 3, seatId: "f", part: "conclude" } })), "에이전트 회의 · 3/5 바퀴 · 간사 결론 작성 중");
  assert.equal(meetingStatusText(autoMeetingOf({ next: { round: 1, seatId: "s1", part: "speak" }, speaking: ["s1", "s2"] })), "에이전트 회의 · 1/5 바퀴 · 2명 답하는 중 · 0/2");
  assert.equal(meetingStatusText(autoMeetingOf({ state: "stopped", round: 2 })), "에이전트 회의 · 2/5 바퀴 · 멈춤");
  assert.equal(meetingStatusText(autoMeetingOf({ state: "error", round: 2 })), "에이전트 회의 · 2/5 바퀴 · 오류로 멈춤");
  const ended = autoMeetingOf({ state: "done", round: 2, rounds: 2, next: undefined, auto: { goal: "출시 여부를 정한다", maxRounds: 5, on: false, ended: { rounds: 2 } } });
  assert.equal(isAutoRunning(ended), false);
  assert.equal(meetingStatusText(ended), "에이전트 회의 끝남 · 2바퀴");
  // 끝난 뒤 글을 보내 다시 돌면 보통 회의처럼 바퀴로 적는다.
  assert.equal(meetingStatusText({ ...ended, state: "running", round: 3, rounds: 3, next: { round: 3, seatId: "s1", part: "speak" } }), "3/3바퀴 · Codex 발언 중");
  assert.equal(meetingStatusText({ ...ended, round: 3, rounds: 3 }), "3/3바퀴 · 끝남");
});

test("자동 회의: 도는 중에는 발언 방식 토글이 간사가 정한 값을 보이고 잠긴다. 새 회차도 간사에게 맡긴다", () => {
  assert.deepEqual(meetingSpeakToggle(autoMeetingOf()), { mode: "sequential", locked: true });
  assert.deepEqual(meetingSpeakToggle(autoMeetingOf({ speak: "sequential", auto: { goal: "목표", maxRounds: 5, on: true, next: { mode: "parallel" } } })), { mode: "parallel", locked: true });
  assert.deepEqual(meetingSpeakToggle(autoMeetingOf({ speak: "parallel", auto: { goal: "목표", maxRounds: 5, on: false, ended: { rounds: 1 } } })), { mode: "sequential", locked: true });
  const next = autoMeetingOf({ round: 6, rounds: 10, next: { round: 6, seatId: "f", part: "open" }, auto: { goal: "목표", maxRounds: 5, on: true, offset: 5 } });
  assert.equal(meetingStatusText(next), "에이전트 회의 · 1/5 바퀴 · 간사 여는 중");
  assert.equal(meetingStatusText({ ...next, state: "done", auto: { ...next.auto!, on: false, ended: { rounds: 6 } } }), "에이전트 회의 끝남 · 1바퀴");
});

test("자동 회의: 간사 발언은 결정 덩어리를 빼고 보이고, 끝난 뒤에만 다음 한 줄을 붙인다", () => {
  const text = '쟁점을 정리합니다.\n\n```json\n{"next":"continue","mode":"parallel","speakers":["기획"],"issue":"첫 달 비용"}\n```';
  const done = run("a", { target: "claude", status: "done", text, meta: seatMeta("f", 1, { part: "open", auto: true }) });
  assert.deepEqual(facilitatorDecisionView(done), { text: "쟁점을 정리합니다.", next: "다음: 동시에 · 기획 · 쟁점 첫 달 비용" });
  // 쓰는 중: 닫히지 않은 덩어리는 감추고 한 줄은 아직 없다.
  assert.deepEqual(facilitatorDecisionView({ ...done, status: "running", text: '쟁점을 정리합니다.\n\n```json\n{"next":"cont' }), { text: "쟁점을 정리합니다.", next: null });
  // 읽지 못한 결정.
  assert.match(facilitatorDecisionView({ ...done, text: "글만 씁니다." })?.next ?? "", /^다음: 차례로 · 전원 \(결정을 읽지 못해/);
  assert.equal(facilitatorDecisionView({ ...done, text: '정리.\n```json\n{"next":"conclude"}\n```' })?.next, "다음: 결론");
  // 간사의 결정 발언이 아니면 손대지 않는다.
  assert.equal(facilitatorDecisionView(run("b", { target: "codex", status: "done", text, meta: seatMeta("s1", 1) })), null);
  assert.equal(facilitatorDecisionView(run("c", { target: "codex", status: "done", text })), null);
});

test("자동 회의: 결론이 나고 끝난 회의만 결과(가장 최근 결론·목표·바퀴 수)를 낸다", () => {
  const ended = autoMeetingOf({ state: "done", round: 2, rounds: 2, next: undefined, auto: { goal: "출시 여부를 정한다", maxRounds: 5, on: false, ended: { rounds: 2 } } });
  const runs = [
    run("a", { target: "claude", status: "done", startedAt: at(1), meta: seatMeta("f", 1, { part: "open", auto: true }) }),
    run("b", { target: "codex", status: "done", startedAt: at(2), meta: seatMeta("s1", 1) }),
    run("c", { target: "claude", status: "done", startedAt: at(3), text: "결론: 출시한다", meta: seatMeta("f", 2, { part: "conclude" }) }),
  ];
  const state = stateFromSnapshot(meetingSnapshot(0, runs, ended));
  const result = autoMeetingResult(state);
  assert.deepEqual([result?.run.id, result?.goal, result?.rounds], ["c", "출시 여부를 정한다", 2]);
  // 도는 중·멈춘 회의, 자동 회의가 아닌 회의는 결과가 없다(발언록을 그대로 보인다).
  assert.equal(autoMeetingResult(stateFromSnapshot(meetingSnapshot(0, runs, autoMeetingOf({ round: 2 })))), null);
  assert.equal(autoMeetingResult(stateFromSnapshot(meetingSnapshot(0, runs, { ...ended, state: "running", round: 3, rounds: 3 }))), null);
  assert.equal(autoMeetingResult(stateFromSnapshot(meetingSnapshot(0, runs, meetingOf({ state: "done" })))), null);
  // 끝난 뒤 한 바퀴 더 돌고 다시 쓴 결론이 결과가 된다.
  const second: ChatTurn = { ...turn, id: "t2", seq: 2, text: "가격도", targets: [] };
  const again = stateFromSnapshot({
    ...meetingSnapshot(0, [...runs, run("d", { target: "codex", status: "done", startedAt: at(4), turnId: "t2", meta: seatMeta("s1", 3) }), run("e", { target: "claude", status: "done", startedAt: at(5), turnId: "t2", meta: seatMeta("f", 3, { part: "conclude" }) })], { ...ended, round: 3, rounds: 3 }),
    turns: [{ ...turn, text: "주제", targets: [] }, second],
  });
  assert.deepEqual([autoMeetingResult(again)?.run.id, autoMeetingResult(again)?.rounds], ["e", 3]);
});

test("작성자: 처음에 골라 둘 자리, 회의 밖 작성자의 이름·토큰·상태 문구, 파일만 만든 답은 결론으로 보지 않는다", () => {
  const facilitated = meetingOf({ facilitator: { type: "seat", seat: { id: "f", target: "claude", name: "Claude Code" } } });
  assert.equal(meetingWriterSeatId(meetingOf()), "s1");
  assert.equal(meetingWriterSeatId(facilitated), "f");
  assert.equal(meetingWriterSeatId({ ...facilitated, writer: { seatId: "s2" } }), "s2");
  assert.equal(meetingWriterSeatId({ ...facilitated, writer: { seatId: "s9" } }), "f");
  const outside = { id: "w", target: "agy" as const, name: "Agy" };
  const meeting = openMeetingOf({ writer: { seatId: "w", seat: outside }, next: { round: 2, seatId: "w", part: "conclude", outputs: ["xlsx", "pptx"] } });
  assert.equal(meetingStatusText(meeting), "Agy 엑셀 · PPT 작성 중");
  // 옛 결론 정리(만들 것 없음)는 예전 문구 그대로다.
  assert.equal(meetingStatusText({ ...meeting, next: { round: 2, seatId: "w", part: "conclude" } }), "Agy 결론 작성 중");
  assert.equal(meetingOutputsLabel(undefined), "결론");
  assert.equal(meetingOutputsLabel(["minutes", "docx"]), "회의록 · 워드");
  assert.equal(outsideWriterSeat(meeting, {}), outside);
  const written = run("w1", { target: "agy", status: "done", usage: { outputTokens: 9 }, meta: seatMeta("w", 2, { part: "conclude", outputs: ["pptx"] }) });
  assert.equal(outsideWriterSeat({ ...meeting, writer: { seatId: "s1", seat: outside } }, {}), null);
  assert.equal(outsideWriterSeat({ ...meeting, writer: { seatId: "s1", seat: outside } }, { w: written }), outside);
  assert.deepEqual(seatUsageTotals(stateFromSnapshot(meetingSnapshot(0, [written], meeting))).w, { outputTokens: 9 });
  assert.equal(meetingCost([written], [...meeting.seats, outside]).outputTokens, 9);
  // 워드·엑셀·PPT 는 명령줄 도구만 만든다.
  assert.deepEqual(["claude", "codex", "agy", "local", "svc:abc"].map((id) => canMakeFiles(id as never)), [true, true, true, false, false]);

  const ended = autoMeetingOf({ state: "done", round: 2, rounds: 2, next: undefined, auto: { goal: "g", maxRounds: 5, on: false, ended: { rounds: 2 } } });
  const conclusion = run("c1", { status: "done", startedAt: at(1), meta: seatMeta("f", 2, { part: "conclude" }) });
  const deck = { ...written, startedAt: at(2) };
  assert.equal(autoMeetingResult(stateFromSnapshot(meetingSnapshot(0, [conclusion, deck], ended)))?.run.id, "c1");
  const minutes = run("c2", { status: "done", startedAt: at(3), meta: seatMeta("s1", 2, { part: "conclude", outputs: ["minutes", "docx"] }) });
  assert.equal(autoMeetingResult(stateFromSnapshot(meetingSnapshot(0, [conclusion, deck, minutes], ended)))?.run.id, "c2");
});

test("회의: 턴·바퀴별로 완료한 논의만 접고 동시 발언과 결론·실행 중인 답을 보존한다", () => {
  const done = (id: string, round: number, meta: Partial<ChatRunMeta> = {}) =>
    run(id, { status: "done", meta: seatMeta("s1", round, meta) });
  const pair = [done("b", 1), done("c", 1)];
  const blocks = groupMeetingDiscussions([
    { type: "round", key: "r1", round: 1, label: "1" },
    { type: "run", key: "a", run: done("a", 1, { part: "open" }) },
    { type: "parallel", key: "p", runs: pair },
    { type: "turn", key: "t", turn, first: false },
    { type: "run", key: "d", run: done("d", 1) },
    { type: "round", key: "r2", round: 2, label: "2" },
    { type: "run", key: "e", run: done("e", 2) },
    { type: "run", key: "f", run: done("f", 2, { part: "conclude" }) },
    { type: "run", key: "g", run: run("g", { meta: seatMeta("s1", 2) }) },
  ]);
  assert.deepEqual(blocks.map((item) => item.type === "discussion" ? item.runs.map((r) => r.id) : item.key),
    [["a", "b", "c"], "t", ["d"], ["e"], "f", "g"]);
  assert.equal(blocks[0].type === "discussion" && blocks[0].items[1].type, "parallel");
});

test("회의: 병렬 재시도 이력과 이전 결론은 같은 차례에 남기고 파일 작성은 분리한다", () => {
  const pair = [run("failed", { status: "error", meta: seatMeta("s1", 1) }),
    run("retry", { status: "done", meta: seatMeta("s1", 1) })];
  const blocks = groupMeetingDiscussions([
    { type: "parallel", key: "pair", runs: pair },
    { type: "run", key: "old", run: run("old", { status: "done", meta: seatMeta("f", 1, { part: "conclude" }) }) },
    { type: "run", key: "file", run: run("file", { status: "done", meta: seatMeta("f", 1, { part: "conclude", outputs: ["pptx"] }) }) },
  ], true);
  assert.deepEqual(blocks.map((item) => item.type === "discussion" ? item.runs.map((r) => r.id) : item.key),
    [["failed", "retry", "old"], "file"]);
});
