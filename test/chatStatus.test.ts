import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { BUSY_RUN_COUNT, MASCOT_STATE_LABEL, TIRED_RUN_COUNT, STATUS_POLL_MS, conversationMascot, mascotState, runPhase, statusPollMs } from "../src/lib/chat/appStatus.ts";
import { parseCliLine, type StreamRecord } from "../src/lib/chat/cliStream.ts";
import type { ChatRunPhase } from "../src/lib/chat/types.ts";

/** 왼쪽 위 마스코트의 상태 계산과, 도구 출력에서 "지금 하는 일"을 읽는 부분. */

const phaseOf = (records: StreamRecord[]): ChatRunPhase | undefined => {
  const status = records.find((record) => record.kind === "status");
  return status && status.kind === "status" ? status.phase : undefined;
};

describe("앱 상태 — 마스코트", () => {
  it("각 창은 열린 대화의 상태를 그리고 다른 대화는 개수만 표시한다", () => {
    const runs = [
      { runId: "1", conversationId: "a", phase: "working" as const, target: "codex" as const, title: "A", label: "A", startedAt: "" },
      { runId: "2", conversationId: "b", phase: "thinking" as const, target: "codex" as const, title: "B", label: "B", startedAt: "" },
    ];
    assert.deepEqual(conversationMascot(runs, "a"), { state: "working", otherCount: 1 });
    assert.deepEqual(conversationMascot(runs, "b"), { state: "thinking", otherCount: 1 });
    assert.deepEqual(conversationMascot(runs, "c"), { state: "rest", otherCount: 2 });
  });
  it("우선순위: 일이 너무 많음 > 일이 많음 > 대화 정리 중 > 작업 중 > 생각 중 > 쉼", () => {
    assert.equal(mascotState([]), "rest");
    assert.equal(mascotState(["thinking"]), "thinking");
    assert.equal(mascotState(["thinking", "working"]), "working");
    assert.equal(mascotState(["thinking", "compacting"]), "compacting");
    assert.equal(mascotState(["compacting"]), "compacting");
    assert.deepEqual([BUSY_RUN_COUNT, TIRED_RUN_COUNT], [3, 5]);
    assert.equal(mascotState(["compacting", "working"]), "compacting", "둘까지는 하는 일을 따른다");
    assert.equal(mascotState(["thinking", "thinking", "thinking"]), "busy");
    assert.equal(mascotState(["compacting", "working", "thinking"]), "busy", "셋이 돌면 정리 중보다 먼저다");
    assert.equal(mascotState(["thinking", "thinking", "thinking", "thinking"]), "busy", "넷까지는 일이 많음");
    assert.equal(mascotState(["compacting", "working", "thinking", "thinking", "working"]), "tired");
    assert.equal(mascotState(Array.from({ length: 9 }, () => "working" as const)), "tired");
    assert.equal(mascotState(["thinking", "working"], 2), "busy", "기준 수는 바꿀 수 있다");
    assert.equal(mascotState(["thinking", "working", "working"], 2, 3), "tired");
    assert.deepEqual(Object.values(MASCOT_STATE_LABEL), ["쉼", "생각 중", "작업 중", "대화 정리 중", "일이 많음", "일이 너무 많음"]);
  });

  it("답 하나가 하는 일: 정리 알림이 먼저, 글이 나오거나 단계 작업이면 작업 중, 아니면 생각 중", () => {
    assert.equal(runPhase({ text: "" }), "thinking");
    assert.equal(runPhase({ text: "  \n" }), "thinking");
    assert.equal(runPhase({ text: "", phase: "thinking" }), "thinking");
    assert.equal(runPhase({ text: "", phase: "working" }), "working");
    assert.equal(runPhase({ text: "답", phase: "thinking" }), "working", "글이 나오기 시작했으면 작업 중");
    assert.equal(runPhase({ text: "답" }), "working");
    assert.equal(runPhase({ text: "답", phase: "compacting" }), "compacting");
    assert.equal(runPhase({ text: "", phase: "compacting" }), "compacting");
  });

  it("다시 묻는 간격: 실행 중이면 1~2초, 쉬는 동안은 길게", () => {
    assert.equal(statusPollMs(0, false), STATUS_POLL_MS.idle);
    assert.equal(statusPollMs(2, false), STATUS_POLL_MS.running);
    assert.equal(statusPollMs(0, true), STATUS_POLL_MS.running, "열어 둔 대화에서 답이 돌면 바로 따라간다");
    assert.ok(STATUS_POLL_MS.running >= 1000 && STATUS_POLL_MS.running <= 2000);
    assert.ok(STATUS_POLL_MS.idle >= 5000, "쉬는 동안은 5초보다 자주 묻지 않는다");
  });
});

describe("앱 상태 — 도구 출력에서 읽는 일", () => {
  it("claude: 대화 정리는 status=compacting 과 compact_boundary 로만 안다", () => {
    const compacting = parseCliLine("claude", JSON.stringify({ type: "system", subtype: "status", session_id: "s", status: "compacting" }));
    assert.deepEqual(compacting, [{ kind: "status", text: "대화 정리 중", step: true, phase: "compacting" }]);
    const boundary = parseCliLine("claude", JSON.stringify({ type: "system", subtype: "compact_boundary", session_id: "s", compact_metadata: { trigger: "auto", pre_tokens: 1000 } }));
    assert.deepEqual(boundary, [{ kind: "status", text: "대화 정리함", step: true, phase: "thinking" }]);
    assert.equal(phaseOf(parseCliLine("claude", JSON.stringify({ type: "system", subtype: "status", status: "requesting" }))), "thinking");
    assert.deepEqual(parseCliLine("claude", JSON.stringify({ type: "system", subtype: "status", status: null })), [], "모르는 상태 값은 넘긴다");
    assert.equal(phaseOf(parseCliLine("claude", JSON.stringify({ type: "stream_event", event: { type: "content_block_start", content_block: { type: "thinking" } } }))), "thinking");
    assert.equal(phaseOf(parseCliLine("claude", JSON.stringify({ type: "stream_event", event: { type: "content_block_start", content_block: { type: "tool_use", name: "Read" } } }))), "working");
  });

  it("codex·agy: 생각과 단계 작업만 나누고, 대화 정리는 알리지 않는다", () => {
    const codex = (item: Record<string, unknown>, type = "item.started") => phaseOf(parseCliLine("codex", JSON.stringify({ type, item })));
    assert.equal(phaseOf(parseCliLine("codex", JSON.stringify({ type: "turn.started" }))), "thinking");
    assert.equal(codex({ type: "reasoning", text: "살펴보는 중" }), "thinking");
    assert.equal(codex({ type: "command_execution", command: "ls" }), "working");
    assert.equal(codex({ type: "file_change", changes: [] }, "item.completed"), "working");
    assert.equal(codex({ type: "error", message: "경고" }, "item.completed"), undefined, "경고는 하는 일을 바꾸지 않는다");
    const agy = (step: Record<string, unknown>) => phaseOf(parseCliLine("agy", JSON.stringify({ event: "step_update", step_update: step })));
    assert.equal(agy({ step_type: "tool", tool_name: "read_file", state: "ACTIVE" }), "working");
    assert.equal(agy({ step_type: "planning", state: "ACTIVE" }), undefined);
    // 어느 도구든 status 기록의 phase 로 compacting 을 내는 줄은 claude 의 그 한 줄뿐이다.
    for (const line of [{ type: "item.started", item: { type: "compaction" } }, { type: "compacting" }]) {
      assert.notEqual(phaseOf(parseCliLine("codex", JSON.stringify(line))), "compacting");
    }
  });
});
