import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fakeBinPath, removeTemp, writeFakeCli } from "./fakeCli.ts";
import type { ChatMeeting, ChatSnapshot, MeetingState } from "../src/lib/chat/types.ts";
import { mascotState } from "../src/lib/chat/appStatus.ts";
import { parsePipelineText } from "../src/lib/chat/pipelineParse.ts";
import { setLanguageSource } from "../src/lib/chat/i18n/index.ts";
import {
  DECISION_MARK,
  afterAutoConclude,
  afterFacilitatorStep,
  afterStep,
  autoSeatName,
  buildMeetingPrompt,
  buildPipelinePrompt,
  decisionLine,
  fitTranscript,
  isAutoSeatName,
  nameSeats,
  orderParallel,
  parseFacilitatorDecision,
  passedSeatIds,
  publicMeeting,
  reorderSeats,
  resolveDecision,
  roundSeats,
  settle,
  settleSteps,
  type MeetingStep,
  type StoredMeeting,
  type TranscriptEntry,
} from "../src/lib/chat/meetingPlan.ts";

/** 회의실: 차례 계산(순수 함수)과 가짜 CLI 로 도는 진행 흐름. 실제 모델은 부르지 않는다. */

const seat = (id: string, target: "claude" | "codex" | "agy", name: string, role?: string) => ({ id, target, name, ...(role ? { role } : {}) });

function plan(over: Partial<StoredMeeting> = {}): StoredMeeting {
  return {
    topic: "주제",
    seats: [seat("s1", "codex", "Codex", "찬성"), seat("s2", "codex", "Codex 2", "반대")],
    facilitator: { type: "none" },
    rounds: 2,
    state: "running",
    cursor: { round: 1, index: 0 },
    ...over,
  };
}

/** 실패 없이 끝까지 돌렸을 때의 발언 순서. waiting 이면 "wait" 를 적고 이어 간다. */
function walk(start: StoredMeeting, limit = 40): string[] {
  const out: string[] = [];
  let p = start;
  for (let i = 0; i < limit; i += 1) {
    const s = settle(p);
    p = s.plan;
    if (!s.step) {
      out.push(p.state);
      if (p.state !== "waiting") return out;
      p = { ...p, state: "running" };
      continue;
    }
    out.push(`${s.step.round}:${s.step.seatId}:${s.step.part}`);
    p = afterStep(p, s.step);
  }
  throw new Error("끝나지 않습니다");
}

describe("회의실 — 차례 계산", () => {
  it("간사 없음: 바퀴마다 앉은 순서대로 돌고 끝난다", () => {
    assert.deepEqual(walk(plan()), ["1:s1:speak", "1:s2:speak", "2:s1:speak", "2:s2:speak", "done"]);
  });

  it("사용자 간사: 바퀴가 끝날 때마다 기다리고, 마지막 바퀴 뒤에는 끝난다", () => {
    assert.deepEqual(walk(plan({ facilitator: { type: "user" }, rounds: 3 })), [
      "1:s1:speak", "1:s2:speak", "waiting", "2:s1:speak", "2:s2:speak", "waiting", "3:s1:speak", "3:s2:speak", "done",
    ]);
  });

  it("모델 간사: 바퀴마다 정리하고 마지막 바퀴 뒤에 결론을 쓴다", () => {
    const p = plan({ facilitator: { type: "seat", seat: seat("f", "claude", "Claude Code") } });
    assert.deepEqual(walk(p), ["1:s1:speak", "1:s2:speak", "1:f:facilitate", "2:s1:speak", "2:s2:speak", "2:f:conclude", "done"]);
  });

  it("결론 요청은 한 번 실행하고 끝난 상태로 돌아간다", () => {
    const done = plan({ state: "running", cursor: { round: 3, index: 0 }, conclude: "s2" });
    const s = settle(done);
    assert.deepEqual(s.step, { seatId: "s2", part: "conclude", round: 2 });
    const next = afterStep(s.plan, s.step as MeetingStep);
    assert.equal(next.state, "done");
    assert.equal(next.conclude, undefined);
    assert.deepEqual(next.cursor, { round: 3, index: 0 });
  });

  it("작성자: 자동 회의의 결론 자리는 작성자, 없거나 사라졌으면 간사. 간사의 결정으로 결론에 갈 때도 같다", () => {
    const fac = { type: "seat" as const, seat: { id: "f", target: "claude" as const, name: "간사" } };
    const auto = { goal: "g", maxRounds: 1, on: true, next: { mode: "sequential" as const } };
    const at = (writer?: StoredMeeting["writer"]) => settle(plan({ state: "running", rounds: 1, facilitator: fac, auto, passed: ["s1", "s2"], cursor: { round: 1, index: 2 }, ...(writer ? { writer } : {}) })).step;
    assert.equal(at()?.seatId, "f");
    assert.deepEqual(at({ seatId: "s2" }), { seatId: "s2", part: "conclude", round: 1 });
    assert.equal(at({ seatId: "w", seat: { id: "w", target: "agy", name: "Agy" } })?.seatId, "w");
    assert.equal(at({ seatId: "s9" })?.seatId, "f");
    const decided = afterFacilitatorStep(plan({ state: "running", rounds: 3, facilitator: fac, auto: { ...auto, maxRounds: 3 }, writer: { seatId: "s1" } }), { seatId: "f", part: "facilitate", round: 1 }, '```json\n{"next":"conclude"}\n```');
    assert.equal(decided.plan.conclude, "s1");
    // 자동이 아닌 옛 회의의 마지막 결론은 예전처럼 간사가 쓴다.
    assert.equal(settle(plan({ state: "running", rounds: 1, facilitator: fac, writer: { seatId: "s1" }, passed: ["s1", "s2"], cursor: { round: 1, index: 2 } })).step?.seatId, "f");
    // 맡긴 작성이 끝나면 만들 것·추가 지시도 함께 지운다. 화면용 상태에는 만들고 있는 것이 실린다.
    const writing = plan({ state: "running", cursor: { round: 3, index: 0 }, conclude: "s2", write: { outputs: ["pptx"], note: "짧게" }, writer: { seatId: "s2" } });
    assert.deepEqual(publicMeeting(writing).next, { round: 2, seatId: "s2", part: "conclude", outputs: ["pptx"] });
    assert.deepEqual(publicMeeting(writing).writer, { seatId: "s2" });
    const ended = afterStep(settle(writing).plan, settle(writing).step as MeetingStep);
    assert.deepEqual([ended.state, ended.conclude, ended.write, ended.writer], ["done", undefined, undefined, { seatId: "s2" }]);
  });

  it("작성 요청문: 파일을 고르면 실제 파일·다시 열어 확인·절대 경로를 적고, 글자 수는 화면 글에만 건다. 회사 양식 같은 바깥 지침은 넣지 않는다", () => {
    const p = { ...plan({ state: "running", rounds: 1 }), workDir: "/w/room1" };
    const resting = { ...p.seats[1], off: true };
    const make = (write?: { outputs?: ("minutes" | "docx" | "xlsx" | "pptx")[]; note?: string }, who: Parameters<typeof buildMeetingPrompt>[0]["seat"] = resting) =>
      buildMeetingPrompt({ plan: { ...p, seats: [p.seats[0], resting] }, seat: who, step: { seatId: who.id, part: "conclude", round: 1 }, transcript: [], ...(write ? { write } : {}) }).prompt;
    const plain = make();
    assert.equal(make({ outputs: ["minutes"] }), plain);
    assert.match(plain, /회의 전체를 정리하십시오/);
    assert.doesNotMatch(plain, /파일을 만드십시오|SKILL\.md|쉬는 중/);
    const files = make({ outputs: ["docx", "xlsx"], note: "표는 세로로" });
    assert.match(files, /워드\(\.docx\), 엑셀\(\.xlsx\) 파일을 만드십시오/);
    assert.match(files, /다시 열어/);
    assert.match(files, /지어내지 마십시오/);
    assert.match(files, /화면에는 만든 파일과 그 안에 담은 핵심만 짧게/);
    assert.match(files, /1500자 안팎[\s\S]*파일 내용에는 적용하지 않습니다/);
    assert.match(files, /위에서 맡긴 파일은 의견이나 제안으로 대신하지 말고 직접 끝까지 만드십시오/);
    assert.match(files, /사용자의 추가 지시: 표는 세로로/);
    assert.doesNotMatch(files, /회의 전체를 정리하십시오|시킨 작업이 없으면|SKILL\.md|양식/);
    const both = make({ outputs: ["minutes", "pptx"] });
    assert.match(both, /PPT\(\.pptx\) 파일을 만드십시오/);
    assert.match(both, /화면에는 회의록을 쓰십시오\. 회의 전체를 정리하십시오/);
    assert.doesNotMatch(both, /SKILL\.md|양식/);
    // 회의에 앉지 않은 작성자("w")는 참석자가 아니라 작성자로 부른다.
    const outside = { id: "w", target: "agy" as const, name: "Agy" };
    assert.match(make({ outputs: ["pptx"] }, outside), /당신은 이 회의의 작성자 "Agy"입니다\. 회의에는 참석하지 않았습니다/);
    // 모델 서비스는 파일을 만들지 못한다 — 파일을 맡긴 작성이 서비스로 가도 회의록으로 쓰고, 만들 수 있다고 적지 않는다.
    const svc = { id: "w", target: "svc:abc" as const, targetLabel: "가 서버", name: "가 서버" };
    const text = make({ outputs: ["docx"] }, svc);
    assert.match(text, /회의 전체를 정리하십시오/);
    assert.match(text, /도구를 쓸 수 없습니다/);
    assert.doesNotMatch(text, /파일을 만드십시오|작업 폴더|\/w\/room1|다시 열어/);
    setLanguageSource(() => "en");
    try {
      const english = make({ outputs: ["minutes", "docx", "xlsx", "pptx"], note: "keep it short" });
      assert.match(english, /Create Word \(\.docx\), Excel \(\.xlsx\), PowerPoint \(\.pptx\) from what was said/);
      assert.match(english, /On screen, write the minutes\. Summarize the whole meeting/);
      assert.match(english, /Extra instruction from the user: keep it short/);
      assert.doesNotMatch(english.replace("주제", "").replace(/찬성|반대/g, ""), /[가-힣]/);
    } finally {
      setLanguageSource(() => "ko");
    }
  });

  it("화면용 상태: 지금 바퀴와 다음 차례", () => {
    const mid = publicMeeting(plan({ cursor: { round: 1, index: 1 } }));
    assert.equal(mid.round, 1);
    assert.deepEqual(mid.next, { round: 1, seatId: "s2", part: "speak" });
    const waiting = publicMeeting(plan({ facilitator: { type: "user" }, state: "waiting", cursor: { round: 2, index: 0 } }));
    assert.equal(waiting.round, 1);
    assert.deepEqual(waiting.next, { round: 2, seatId: "s1", part: "speak" });
    const done = publicMeeting(plan({ state: "done", cursor: { round: 3, index: 0 } }));
    assert.equal(done.round, 2);
    assert.equal(done.next, undefined);
  });

  it("순서 바꾸기: 이번 바퀴에 지나간 자리는 그대로 두고 남은 자리만 새 순서로 돈다", () => {
    const three = (over: Partial<StoredMeeting> = {}) => plan({ seats: [seat("s1", "codex", "가"), seat("s2", "codex", "나"), seat("s3", "codex", "다")], ...over });
    // 쉬는 동안(바퀴 시작 전): 다음 바퀴부터 새 순서.
    assert.deepEqual(walk(reorderSeats(three(), ["s3", "s1", "s2"])!), ["1:s3:speak", "1:s1:speak", "1:s2:speak", "2:s3:speak", "2:s1:speak", "2:s2:speak", "done"]);
    // s1 이 말하는 중(아직 지나가지 않음)에 s1 을 맨 뒤로 보내도, s1 이 끝난 뒤 다시 말하지 않고 남은 자리가 새 순서로 간다.
    const speaking = three({ pending: { runId: "r", step: { seatId: "s1", part: "speak", round: 1 } } });
    const moved = reorderSeats(speaking, ["s3", "s2", "s1"])!;
    assert.deepEqual(publicMeeting(moved).next, { round: 1, seatId: "s1", part: "speak" }, "지금 발언은 그대로다");
    assert.deepEqual(walk(afterStep(moved, moved.pending!.step)), ["1:s3:speak", "1:s2:speak", "2:s3:speak", "2:s2:speak", "2:s1:speak", "done"]);
    // 옛 저장분(passed 없이 cursor.index 만 있는 회의): 앞 자리가 지나간 것으로 읽어 id 로 옮겨 적는다.
    const old = three({ cursor: { round: 1, index: 1 } });
    assert.deepEqual(passedSeatIds(old), ["s1"]);
    const oldMoved = reorderSeats(old, ["s3", "s1", "s2"])!;
    assert.deepEqual(oldMoved.passed, ["s1"]);
    assert.deepEqual(oldMoved.cursor, { round: 1, index: 1 });
    assert.deepEqual(walk(oldMoved), ["1:s3:speak", "1:s2:speak", "2:s3:speak", "2:s1:speak", "2:s2:speak", "done"]);
    // 쉬는 자리는 새 순서에서도 건너뛰고, 건너뛴 자리를 그 바퀴에 다시 부르지 않는다.
    const resting = three({ seats: [seat("s1", "codex", "가"), { ...seat("s2", "codex", "나"), off: true }, seat("s3", "codex", "다")] });
    assert.deepEqual(walk(reorderSeats(resting, ["s2", "s3", "s1"])!), ["1:s3:speak", "1:s1:speak", "2:s3:speak", "2:s1:speak", "done"]);
    // 모델 간사·사용자 간사에서도 바퀴 끝의 정리·기다림은 그대로다.
    const fac = three({ facilitator: { type: "seat", seat: seat("f", "claude", "Claude Code") }, rounds: 1, cursor: { round: 1, index: 2 } });
    assert.deepEqual(walk(reorderSeats(fac, ["s3", "s2", "s1"])!), ["1:s3:speak", "1:f:conclude", "done"]);
    // 자리 목록이 지금 자리와 다르면 바꾸지 않는다.
    for (const bad of [["s1", "s2"], ["s1", "s2", "s2"], ["s1", "s2", "s4"], ["s1", "s2", "s3", "f"], []]) assert.equal(reorderSeats(three(), bad), null, bad.join(","));
    // 바꾼 뒤에도 지나간 자리 수와 cursor.index 가 같다.
    const mid = settle(afterStep(reorderSeats(three(), ["s2", "s3", "s1"])!, { seatId: "s2", part: "speak", round: 1 }));
    assert.deepEqual(mid.plan.cursor, { round: 1, index: 1 });
    assert.deepEqual(mid.plan.passed, ["s2"]);
    assert.deepEqual(mid.step, { seatId: "s3", part: "speak", round: 1 });
  });

  it("자동으로 붙은 자리 이름만 알아보고, 새 이름은 겹치지 않게 붙인다", () => {
    assert.equal(isAutoSeatName("Codex", "Codex"), true);
    assert.equal(isAutoSeatName("Codex 2", "Codex"), true);
    assert.equal(isAutoSeatName("Codex 12", "Codex"), true);
    for (const name of ["Codex 0", "Codex2", "Codex 2a", "Codex 검토", "검토자", "Claude Code"]) assert.equal(isAutoSeatName(name, "Codex"), false, name);
    assert.equal(autoSeatName("Claude Code", ["Codex", "검토자"]), "Claude Code");
    assert.equal(autoSeatName("Codex", ["Codex", "검토자"]), "Codex 2");
    assert.equal(autoSeatName("Codex", ["Codex", "Codex 2", "Codex 4"]), "Codex 3");
  });

  it("단계 요청문: 자리의 도구를 바꿔 이름이 달라져도 앞 결과를 그 단계의 결과로 적는다", () => {
    const p = plan({ mode: "pipeline", rounds: 1, seats: [seat("s1", "claude", "Claude Code", "초안"), seat("s2", "codex", "Codex", "검토")] });
    const built = buildPipelinePrompt({ plan: p, seat: p.seats[1], step: { seatId: "s2", part: "speak", round: 1 }, transcript: [{ kind: "speech", name: "Codex", seatId: "s1", round: 1, part: "speak", text: "초안입니다" }] });
    assert.ok(built.prompt.includes("(1단계 결과 · Codex · 초안)\n초안입니다"), built.prompt);
    assert.ok(built.prompt.includes('당신은 2단계(전체 2단계) 담당 "Codex"입니다.'));
    const old = buildPipelinePrompt({ plan: { ...p, seats: [p.seats[0], seat("new", "codex", "검토", "새 단계"), p.seats[1]], rounds: 2 }, seat: p.seats[1], step: { seatId: "s2", part: "speak", round: 2 }, transcript: [{ kind: "speech", name: "Codex", seatId: "s2", stepNumber: 2, role: "이전 검토", round: 1, part: "speak", text: "이전 결과" }] });
    assert.ok(old.prompt.includes("2단계 결과 · Codex · 이전 검토"), old.prompt);
  });

  it("자리 이름: 비면 대상 이름, 겹치면 번호", () => {
    assert.deepEqual(nameSeats([{ target: "codex" }, { target: "codex" }, { target: "claude" }, { target: "codex", name: "법무" }]), ["Codex", "Codex 2", "Claude Code", "법무"]);
  });

  it("요청문: 역할·참석자·발언록·사용자 발언이 들어간다", () => {
    const transcript: TranscriptEntry[] = [
      { kind: "speech", name: "Codex", round: 1, part: "speak", text: "찬성합니다" },
      { kind: "user", text: "비용도 따져 보십시오" },
    ];
    const p = plan();
    const built = buildMeetingPrompt({ plan: p, seat: p.seats[1], step: { seatId: "s2", part: "speak", round: 1 }, transcript });
    assert.match(built.prompt, /주제: 주제/);
    assert.match(built.prompt, /당신은 참석자 "Codex 2"입니다\. 맡은 역할: 반대/);
    assert.match(built.prompt, /\(1바퀴 · Codex\) 찬성합니다/);
    assert.match(built.prompt, /\(사용자\) 비용도 따져 보십시오/);
    assert.match(built.prompt, /전체 2바퀴 중 1바퀴째/);
    assert.equal(built.carry.mode, "verbatim");
    const first = buildMeetingPrompt({ plan: p, seat: p.seats[0], step: { seatId: "s1", part: "speak", round: 1 }, transcript: [] });
    assert.equal(first.carry.mode, "none");
    assert.doesNotMatch(first.prompt, /지금까지의 발언/);
  });

  it("요청문: 도구로 도는 자리에는 자료 만들기를 막지 않고 작업 폴더와 일하는 규칙을 적는다(두 언어)", () => {
    const tool = seat("s1", "codex", "Codex");
    const make = (parallel: boolean) =>
      buildMeetingPrompt({
        plan: { topic: "엑셀로 정리해 줘", seats: [tool], facilitator: { type: "none" }, rounds: 1, open: true, workDir: "/w/room1" },
        seat: tool,
        step: { seatId: "s1", part: "speak", round: 1, ...(parallel ? { parallel: true } : {}) },
        transcript: [],
      }).prompt;
    for (const prompt of [make(false), make(true)]) {
      assert.doesNotMatch(prompt, /만들거나 고치지 마십시오/);
      assert.match(prompt, /도구를 모두 쓸 수 있습니다\. 설치된 스킬도 맞는 것이 있으면 쓰십시오/);
      assert.match(prompt, /작업 폴더: \/w\/room1/);
      assert.match(prompt, /의견이나 제안으로 대신하지 말고 직접 끝까지 하십시오/);
      assert.match(prompt, /시킨 작업이 없으면 자료를 만들지 말고 의견만 말하십시오/);
      assert.match(prompt, /절대 경로를 적으십시오/);
      assert.match(prompt, /외부 발송과 삭제는 사용자가 이 회의에서 직접 시킨 것만/);
    }
    assert.match(make(true), /파일 이름에 당신의 이름을 넣고/);
    assert.doesNotMatch(make(true), /앞 참석자가 이미 만든 자료/);
    assert.match(make(false), /앞 참석자가 이미 만든 자료/);
    setLanguageSource(() => "en");
    try {
      const english = make(true);
      assert.doesNotMatch(english, /Do not create or change files/);
      assert.match(english, /You may use every tool you have\. Use an installed skill when one fits/);
      assert.match(english, /Work folder: \/w\/room1/);
      assert.match(english, /do it yourself to the end/);
      assert.match(english, /Put your name in the file name/);
      assert.match(english, /absolute path/);
      assert.match(english, /only when the user asked for it directly in this meeting/);
      assert.doesNotMatch(english.replace("엑셀로 정리해 줘", ""), /[가-힣]/, "주제 말고는 한글이 없다");
    } finally {
      setLanguageSource(() => "ko");
    }
  });

  it("요청문: 모델 서비스 자리는 도구가 없다 — 파일을 만들 수 있다고 말하지 않고 내용을 본문에 쓰게 한다", () => {
    const tool = seat("s1", "codex", "Codex");
    const svc = { id: "s2", target: "svc:abc" as const, targetLabel: "가 서버", name: "가 서버" };
    const make = (parallel: boolean) =>
      buildMeetingPrompt({
        plan: { topic: "엑셀로 정리해 줘", seats: [tool, svc], facilitator: { type: "none" }, rounds: 1, open: true, workDir: "/w/room1" },
        seat: svc,
        step: { seatId: "s2", part: "speak", round: 1, ...(parallel ? { parallel: true } : {}) },
        transcript: [],
      }).prompt;
    for (const prompt of [make(false), make(true)]) {
      assert.match(prompt, /도구를 쓸 수 없습니다/);
      assert.match(prompt, /파일을 만들었다거나 확인했다고 쓰지 마십시오/);
      assert.match(prompt, /자료에 들어갈 내용을 본문에 그대로 쓰십시오/);
      // 도구 자리에만 가는 글은 없다: 만들 수 있다는 말, 작업 폴더, 파일 이름·경로 규칙.
      assert.doesNotMatch(prompt, /도구를 모두 쓸 수 있습니다|파일 만들기와 고치기|작업 폴더|\/w\/room1|절대 경로|파일 이름에 당신의 이름/);
    }
    setLanguageSource(() => "en");
    try {
      const english = make(false);
      assert.match(english, /You have no tools in this meeting/);
      assert.match(english, /Do not write that you created or checked a file/);
      assert.match(english, /write what should go into it in your answer/);
      assert.doesNotMatch(english, /You may use every tool|Work folder|\/w\/room1/);
    } finally {
      setLanguageSource(() => "ko");
    }
  });

  it("단계 요청문: 모델 서비스가 맡은 단계에는 작업 폴더를 알리지 않고 도구가 없다고 적는다", () => {
    const seats = [seat("s1", "codex", "Codex", "초안"), { id: "s2", target: "svc:abc" as const, targetLabel: "가 서버", name: "가 서버", role: "검토" }];
    const p = { mode: "pipeline" as const, topic: "보고서", seats, facilitator: { type: "none" as const }, rounds: 1, workDir: "/w/room1" };
    const of = (i: number) => buildPipelinePrompt({ plan: p, seat: seats[i], step: { seatId: seats[i].id, part: "speak", round: 1 }, transcript: [] }).prompt;
    assert.match(of(0), /작업 폴더: \/w\/room1/);
    assert.doesNotMatch(of(0), /도구를 쓸 수 없습니다/);
    assert.doesNotMatch(of(1), /작업 폴더|\/w\/room1/);
    assert.match(of(1), /도구를 쓸 수 없습니다[\s\S]*자료에 들어갈 내용을 본문에 그대로 쓰십시오/);
  });

  it("발언록이 길면 지난 바퀴 발언을 앞부분만 남긴다(지금 바퀴는 그대로)", () => {
    const long = "가".repeat(3000);
    const entries: TranscriptEntry[] = [
      { kind: "speech", name: "A", round: 1, part: "speak", text: long },
      { kind: "speech", name: "B", round: 1, part: "speak", text: long },
      { kind: "speech", name: "A", round: 2, part: "speak", text: long },
    ];
    const fitted = fitTranscript(entries, 2, 5000);
    assert.equal(fitted.mode, "truncated");
    assert.ok(fitted.text.length <= 5100);
    assert.match(fitted.text, /이하 생략, 전체 3000자/);
    assert.ok(fitted.text.includes(`(2바퀴 · A) ${long}`));
  });
});

// ── 진행 흐름 ─────────────────────────────────────────────────────────

describe("회의실 — 동시에 답하기(차례 계산)", () => {
  const four = () => plan({ open: true, rounds: 1, speak: "parallel", seats: [seat("s1", "codex", "가"), seat("s2", "codex", "나"), { ...seat("s3", "codex", "다"), off: true }, seat("s4", "claude", "라")] });

  it("동시 차례: 차례가 지나지 않은 켜진 자리를 한꺼번에 돌려주고, 방식은 그 차례의 첫 발언 때 굳는다. 그때 쉬던 자리는 건너뛴다", () => {
    const first = settleSteps(four());
    assert.deepEqual(first.steps, [
      { seatId: "s1", part: "speak", round: 1, parallel: true, slot: 0 },
      { seatId: "s2", part: "speak", round: 1, parallel: true, slot: 1 },
      { seatId: "s4", part: "speak", round: 1, parallel: true, slot: 2 },
    ]);
    assert.deepEqual(first.plan.roundPlan, { round: 1, mode: "parallel", order: ["s1", "s2", "s4"] });
    assert.deepEqual(passedSeatIds(first.plan), ["s3"]);
    assert.equal(first.plan.cursor.index, 1);
    // 도중에 방식을 차례로 바꾸고 쉬던 자리를 켜도 이 차례는 그대로다: 남은 자리만, 같은 순서 번호로.
    const { speak: _speak, ...sequential } = afterStep(first.plan, first.steps[0]);
    void _speak;
    const mid = settleSteps({ ...sequential, seats: sequential.seats.map((s) => ({ ...s, off: false })) });
    assert.deepEqual(mid.steps.map((s) => `${s.seatId}:${s.slot}`), ["s2:1", "s4:2"]);
    const done = settleSteps(afterStep(afterStep(mid.plan, mid.steps[0]), mid.steps[1]));
    assert.deepEqual(done.steps, []);
    assert.equal(done.plan.state, "done");
    // 다음 차례는 그때의 방식(차례로)으로 새로 굳힌다.
    const next = settleSteps({ ...done.plan, state: "running", rounds: 2 });
    assert.deepEqual(next.steps, [{ seatId: "s1", part: "speak", round: 2 }]);
    assert.deepEqual(next.plan.roundPlan, { round: 2, mode: "sequential", order: ["s1", "s2", "s3", "s4"] });
  });

  it("차례로(기본)와 단계 진행은 발언을 하나씩 돌려준다. 옛 계획(방식 칸 없음)은 차례로다", () => {
    const one = settleSteps(plan());
    assert.deepEqual(one.steps, [{ seatId: "s1", part: "speak", round: 1 }]);
    assert.equal(one.plan.roundPlan?.mode, "sequential");
    const pipe = settleSteps(plan({ mode: "pipeline", speak: "parallel", rounds: 1 }));
    assert.deepEqual(pipe.steps, [{ seatId: "s1", part: "speak", round: 1 }]);
    assert.equal(pipe.plan.roundPlan, undefined);
    assert.equal(publicMeeting(plan({ mode: "pipeline", speak: "parallel" })).speak, undefined);
    // 모델 간사의 정리는 동시 차례 뒤에도 하나다.
    const fac = plan({ speak: "parallel", facilitator: { type: "seat", seat: seat("f", "claude", "간사") }, cursor: { round: 1, index: 2 }, passed: ["s1", "s2"] });
    assert.deepEqual(settleSteps(fac).steps, [{ seatId: "f", part: "facilitate", round: 1 }]);
  });

  it("화면용 상태: 동시 차례에는 답하는 자리·마친 자리·실패한 자리가 들어가고, 발언록은 자리 순서로 놓인다", () => {
    const started = settleSteps(four());
    const flying = started.steps.map((step, i) => ({ runId: `r${i}`, step }));
    const all = publicMeeting({ ...started.plan, pendings: [flying[2], flying[0], flying[1]] });
    assert.deepEqual(all.speaking, ["s1", "s2", "s4"]);
    assert.equal(all.spoken, undefined);
    assert.deepEqual(all.next, { round: 1, seatId: "s1", part: "speak" });
    assert.equal(all.speak, "parallel");
    // s4 가 끝나고 s2 가 실패했다: 쉬어서 건너뛴 s3 은 마친 자리로 세지 않는다.
    const later = publicMeeting({ ...afterStep(started.plan, flying[2].step), pendings: [flying[0]], failed: [{ seatId: "s2", name: "나", text: "boom", interrupted: false }] });
    assert.deepEqual([later.speaking, later.spoken, later.failed], [["s1"], ["s4"], ["s2"]]);
    // 차례로 도는 회의에는 이 칸들이 없다.
    const plain = publicMeeting(plan({ pending: { runId: "r", step: { seatId: "s1", part: "speak", round: 1 } } }));
    assert.deepEqual([plain.speaking, plain.spoken, plain.failed, plain.speak], [undefined, undefined, undefined, undefined]);

    const run = (id: string, meta?: { round: number; slot?: number; parallel?: boolean; part?: "speak" | "conclude" }) =>
      ({ id, ...(meta ? { meta: { seatId: id, seatName: id, round: meta.round, part: meta.part ?? ("speak" as const), ...(meta.parallel ? { parallel: true, slot: meta.slot ?? 0 } : {}) } } : {}) });
    const ordered = orderParallel([run("c", { round: 1, parallel: true, slot: 2 }), run("x", { round: 1 }), run("a", { round: 1, parallel: true, slot: 0 }), run("b", { round: 1, parallel: true, slot: 1 }), run("z", { round: 2, parallel: true, slot: 0 }), run("plain")]);
    assert.deepEqual(ordered.map((r) => r.id), ["a", "x", "b", "c", "z", "plain"]);
  });

  it("요청문: 동시 차례에는 서로의 이번 답을 보지 못한다고 적는다", () => {
    const p = four();
    const together = buildMeetingPrompt({ plan: p, seat: p.seats[0], step: { seatId: "s1", part: "speak", round: 1, parallel: true }, transcript: [] });
    assert.match(together.prompt, /다른 참석자도 지금 같은 글에 동시에 답하고 있습니다\. 서로의 이번 답은 보지 못합니다\./);
    const alone = buildMeetingPrompt({ plan: p, seat: p.seats[0], step: { seatId: "s1", part: "speak", round: 1 }, transcript: [] });
    assert.doesNotMatch(alone.prompt, /동시에 답하고/);
  });
});

describe("회의실 — 자동 회의(차례 계산)", () => {
  it("간사 결정 읽기: 코드 블록·맨 글의 덩어리를 읽고, 형식이 틀리면 읽지 못한 것으로 본다", () => {
    const fenced = parseFacilitatorDecision('쟁점을 정리합니다.\n\n```json\n{"next":"continue","mode":"parallel","speakers":["기획"," 개발 "],"issue":"첫 달  비용 상한"}\n```');
    assert.deepEqual(fenced.decision, { next: "continue", mode: "parallel", speakers: ["기획", "개발"], issue: "첫 달 비용 상한" });
    assert.equal(fenced.body, "쟁점을 정리합니다.");
    // 코드 블록이 여럿이면 결정으로 읽히는 마지막 것. 예시로 든 다른 블록은 글에 남는다.
    const two = parseFacilitatorDecision('```\n표 예시\n```\n정리.\n```json\n{"next":"conclude"}\n```');
    assert.deepEqual(two.decision, { next: "conclude", mode: "sequential", speakers: [], issue: "" });
    assert.equal(two.body, "```\n표 예시\n```\n정리.");
    // 코드 블록 없이 글 끝에 붙인 덩어리.
    const bare = parseFacilitatorDecision('정리합니다. {"next":"continue","mode":"sequential","speakers":[],"issue":"중단 기준"}');
    assert.equal(bare.decision?.issue, "중단 기준");
    assert.equal(bare.body, "정리합니다.");
    // 형식 오류: 깨진 JSON, next 없음·모르는 값, 배열.
    for (const bad of ['```json\n{"next":"continue",}\n```', '```json\n{"mode":"parallel"}\n```', '```json\n{"next":"later"}\n```', '```json\n["continue"]\n```', "결정 없이 글만 씁니다."]) {
      assert.equal(parseFacilitatorDecision(bad).decision, null, bad);
    }
    // 모르는 mode 는 차례로, speakers 가 배열이 아니면 전원.
    assert.deepEqual(parseFacilitatorDecision('{"next":"continue","mode":"둘 다","speakers":"기획"}').decision, { next: "continue", mode: "sequential", speakers: [], issue: "" });
    // 쓰는 중인(닫히지 않은) 코드 블록은 글에서만 뺀다.
    assert.deepEqual(parseFacilitatorDecision('정리 중입니다.\n```json\n{"next":"cont'), { decision: null, body: "정리 중입니다." });
    assert.equal(decisionLine(fenced.decision), "다음: 동시에 · 기획, 개발 · 쟁점 첫 달 비용 상한");
    assert.equal(decisionLine(two.decision), "다음: 결론");
    assert.match(decisionLine(null), /^다음: 차례로 · 전원 \(결정을 읽지 못해/);
  });

  it("간사 결정 적용: 없는 자리·쉬는 자리는 빼고, 남는 자리가 없으면 전원. 읽지 못하면 계속·차례로·전원", () => {
    const seats = [seat("s1", "codex", "기획"), { ...seat("s2", "codex", "개발"), off: true }, seat("s3", "claude", "법무")];
    const pick = (speakers: string[], next: "continue" | "conclude" = "continue") => resolveDecision(seats, { next, mode: "parallel", speakers, issue: "쟁점" }, "글");
    assert.deepEqual(pick(["법무", "기획", "법무"]), { next: "continue", mode: "parallel", speakers: ["s3", "s1"], issue: "쟁점", unread: false, ignored: [], forced: false });
    assert.deepEqual(pick(["개발", "없는 사람", "기획"]).speakers, ["s1"]);
    assert.deepEqual(pick(["개발", "없는 사람", "기획"]).ignored, ["개발", "없는 사람"]);
    // 남는 자리가 없으면 켜진 자리 전부(speakers 없음).
    assert.equal("speakers" in pick(["개발", "없는 사람"]), false);
    assert.equal("speakers" in pick([]), false);
    // 읽지 못함: 간사 답 전체가 쟁점 설명이다.
    assert.deepEqual(resolveDecision(seats, null, "비용부터\n따져 봅시다."), { next: "continue", mode: "sequential", issue: "비용부터 따져 봅시다.", unread: true, ignored: [], forced: false });
    // 여는 말은 결론을 고를 수 없다.
    assert.equal(resolveDecision(seats, { next: "conclude", mode: "sequential", speakers: [], issue: "" }, "", true).next, "continue");
    assert.equal(resolveDecision(seats, { next: "conclude", mode: "sequential", speakers: [], issue: "" }, "", true).forced, true);
    assert.equal(pick([], "conclude").next, "conclude");
  });

  const say = (next: string, mode = "sequential", speakers: string[] = [], issue = "쟁점") => `정리.\n\`\`\`json\n${JSON.stringify({ next, mode, speakers, issue })}\n\`\`\``;
  const fac = { type: "seat" as const, seat: seat("f", "claude", "간사") };
  /** 간사의 답을 순서대로 주며 끝까지 돌린 발언 순서. */
  const run = (start: StoredMeeting, replies: string[]) => {
    let p = start;
    const log: string[] = [];
    for (let i = 0; i < 40 && p.state === "running"; i += 1) {
      const { plan: settled, steps } = settleSteps(p);
      p = settled;
      if (!steps.length) break;
      log.push(steps.map((s) => `${s.round}:${s.seatId}:${s.part}${s.parallel ? ":p" : ""}`).join("+"));
      for (const step of steps) {
        if (step.seatId === "f" && step.part !== "conclude") p = afterFacilitatorStep(p, step, replies.shift() ?? "글만").plan;
        else if (step.part === "conclude") p = afterAutoConclude(p, step).plan;
        else p = afterStep(p, step);
      }
    }
    return { plan: p, log };
  };

  it("자동 회의: 간사가 열고 → 바퀴 → 계속 → 결론. 말할 자리와 방식은 간사가 정한 대로, 최대 바퀴에서는 묻지 않고 결론", () => {
    const auto = { goal: "결정", maxRounds: 3, on: true };
    const first = run(plan({ facilitator: fac, rounds: 3, auto }), [say("continue", "parallel"), say("continue", "sequential", ["Codex 2"]), say("conclude")]);
    assert.deepEqual(first.log, ["1:f:open", "1:s1:speak:p+1:s2:speak:p", "1:f:facilitate", "2:s2:speak", "2:f:facilitate", "2:f:conclude"]);
    assert.equal(first.plan.state, "done");
    assert.deepEqual(first.plan.auto, { goal: "결정", maxRounds: 3, on: false, ended: { rounds: 2 } });
    // 끝난 뒤에는 실제로 돈 바퀴 수가 계획이 된다 — 글을 보내 한 바퀴 더하면 참석자가 돌고 간사가 결론을 다시 쓴다.
    assert.equal(first.plan.rounds, 2);
    assert.deepEqual(first.plan.cursor, { round: 3, index: 0 });
    assert.deepEqual(walk({ ...first.plan, state: "running", rounds: 3 }), ["3:s1:speak", "3:s2:speak", "3:f:conclude", "done"]);
    // 간사가 계속만 고르면 최대 바퀴에서 서버가 결론으로 보낸다. 바퀴 수를 누가 늘려 놓아도 상한은 넘지 않는다.
    const capped = run(plan({ facilitator: fac, rounds: 9, auto: { goal: "결정", maxRounds: 2, on: true } }), [say("continue"), say("continue"), say("continue"), say("continue")]);
    assert.deepEqual(capped.log, ["1:f:open", "1:s1:speak", "1:s2:speak", "1:f:facilitate", "2:s1:speak", "2:s2:speak", "2:f:conclude"]);
    assert.deepEqual(capped.plan.auto?.ended, { rounds: 2 });
    // 간사가 고른 자리는 동시 차례에서도 그 자리만 돈다.
    const picked = run(plan({ facilitator: fac, rounds: 2, auto: { goal: "결정", maxRounds: 2, on: true }, seats: [seat("s1", "codex", "가"), seat("s2", "codex", "나"), seat("s3", "codex", "다")] }), [say("continue", "parallel", ["다", "가"]), say("conclude")]);
    assert.deepEqual(picked.log, ["1:f:open", "1:s3:speak:p+1:s1:speak:p", "1:f:facilitate", "1:f:conclude"]);
    assert.deepEqual(picked.plan.auto?.ended, { rounds: 1 });
  });

  it("자동 회의: 읽지 못한 결정·여는 말의 결론·뺀 이름은 기록하고 이어 간다. 결정을 쓰는 동안 새 글이 왔으면 다시 정한다", () => {
    const base = plan({ facilitator: fac, rounds: 3, auto: { goal: "결정", maxRounds: 3, on: true } });
    const open: MeetingStep = { seatId: "f", part: "open", round: 1 };
    const unread = afterFacilitatorStep(base, open, "비용부터 봅시다.");
    assert.deepEqual(unread.plan.auto?.next, { mode: "sequential", issue: "비용부터 봅시다." });
    assert.match(unread.record ?? "", /결정을 읽지 못해 차례로, 켜진 자리 전부로 이어 갑니다/);
    assert.deepEqual(unread.plan.cursor, { round: 1, index: 0 });
    const forced = afterFacilitatorStep(base, open, say("conclude"));
    assert.equal(forced.plan.conclude, undefined);
    assert.match(forced.record ?? "", /여는 말에서는 결론을 낼 수 없어/);
    assert.match(afterFacilitatorStep(base, open, '```json\n{"next":"continue","speakers":["없는 자리","Codex"]}\n```').record ?? "", /없거나 쉬는 자리는 뺐습니다: 없는 자리/);
    // 정리에서 계속: 다음 바퀴로 넘어간다. 결론: 바퀴는 그대로 두고 간사에게 결론을 맡긴다.
    const mid: StoredMeeting = { ...base, cursor: { round: 1, index: 2 }, passed: ["s1", "s2"], auto: { ...base.auto!, next: { mode: "sequential" } } };
    const facilitate: MeetingStep = { seatId: "f", part: "facilitate", round: 1 };
    const more = afterFacilitatorStep(mid, facilitate, say("continue", "parallel", [], "남은 쟁점"));
    assert.deepEqual([more.plan.cursor, more.plan.auto?.next], [{ round: 2, index: 0 }, { mode: "parallel", issue: "남은 쟁점" }]);
    const end = afterFacilitatorStep(mid, facilitate, say("conclude"));
    assert.deepEqual([end.plan.conclude, end.plan.cursor.round, end.redo], ["f", 1, false]);
    // 결론을 고르는 동안 새 글이 왔다: 결론으로 가지 않고 같은 정리를 다시 맡긴다.
    const stale = afterFacilitatorStep(mid, facilitate, say("conclude"), false);
    assert.deepEqual([stale.plan.conclude, stale.redo, stale.plan.cursor], [undefined, true, { round: 1, index: 2 }]);
    assert.match(stale.record ?? "", /새 글이 와서 다시 정합니다/);
    assert.deepEqual(settleSteps(stale.plan).steps, [facilitate]);
    // 결론을 쓰는 동안 새 글이 왔다: 결론을 다시 쓴다.
    const conclude: MeetingStep = { seatId: "f", part: "conclude", round: 1 };
    const again = afterAutoConclude({ ...end.plan, roundPlan: { round: 1, mode: "sequential", order: ["s1", "s2"] } }, conclude, false);
    assert.deepEqual([again.redo, again.plan.conclude, again.plan.state, again.plan.auto?.on], [true, "f", "running", true]);
    // 간사가 고른 자리가 그 사이 모두 쉬게 됐으면 켜진 자리 전부가 말한다. 고른 자리의 차례가 이미 지나간 뒤라면 더 부르지 않는다.
    const picked: StoredMeeting = { ...base, cursor: { round: 2, index: 0 }, auto: { ...base.auto!, next: { mode: "sequential", speakers: ["s2"] } } };
    assert.deepEqual(roundSeats(picked).map((s) => s.id), ["s2"]);
    const resting = { ...picked, seats: picked.seats.map((s) => (s.id === "s2" ? { ...s, off: true } : s)) };
    assert.deepEqual(roundSeats(resting).map((s) => s.id), ["s1"]);
    assert.deepEqual(roundSeats({ ...resting, passed: ["s2"], cursor: { round: 2, index: 1 } }), []);
  });

  it("자동 회의 요청문: 목표·규칙·결정 형식이 간사에게 가고, 참석자는 이번 바퀴의 쟁점을 받는다. 옛 계획의 요청문은 그대로다", () => {
    const p = plan({ facilitator: fac, rounds: 4, auto: { goal: "출시 여부를 정한다", rules: "숫자로 말한다", maxRounds: 4, on: true, next: { mode: "parallel", issue: "첫 달 비용" } } });
    const open = buildMeetingPrompt({ plan: p, seat: fac.seat, step: { seatId: "f", part: "open", round: 1 }, transcript: [] }).prompt;
    assert.ok(open.includes(DECISION_MARK));
    assert.match(open, /목표: 출시 여부를 정한다/);
    assert.match(open, /회의 규칙:\n숫자로 말한다/);
    assert.match(open, /여는 말에서는 "continue" 만 씁니다/);
    assert.match(open, /쓸 수 있는 이름: "Codex", "Codex 2"/);
    assert.match(open, /```json\n\{"next":"continue","mode":"parallel","speakers":\["Codex","Codex 2"\],"issue":"[^"]+"\}\n```/);
    const decide = buildMeetingPrompt({ plan: p, seat: fac.seat, step: { seatId: "f", part: "facilitate", round: 2 }, transcript: [] }).prompt;
    assert.match(decide, /지금까지 2바퀴를 돌았고 최대 4바퀴입니다/);
    assert.match(decide, /"conclude"\(결론으로/);
    const speak = buildMeetingPrompt({ plan: p, seat: p.seats[0], step: { seatId: "s1", part: "speak", round: 1, parallel: true }, transcript: [] }).prompt;
    assert.match(speak, /이번 바퀴의 쟁점: 첫 달 비용/);
    assert.match(speak, /목표: 출시 여부를 정한다/);
    assert.equal(speak.includes(DECISION_MARK), false);
    const conclude = buildMeetingPrompt({ plan: p, seat: fac.seat, step: { seatId: "f", part: "conclude", round: 4 }, transcript: [] }).prompt;
    assert.match(conclude, /첫 줄에 목표에 답하는 결론을 한 문장으로/);
    assert.equal(conclude.includes(DECISION_MARK), false);
    // 옛 계획(자동 회의 없음): 간사 요청문에 결정 형식이 없고 목표 줄도 없다. 차례 계산도 그대로다.
    const old = plan({ facilitator: fac });
    const legacy = buildMeetingPrompt({ plan: old, seat: fac.seat, step: { seatId: "f", part: "facilitate", round: 1 }, transcript: [] }).prompt;
    assert.equal(legacy.includes(DECISION_MARK) || legacy.includes("목표:"), false);
    assert.deepEqual(settleSteps(old).steps, [{ seatId: "s1", part: "speak", round: 1 }]);
    assert.equal(publicMeeting(old).auto, undefined);
    assert.deepEqual(publicMeeting(p).auto, p.auto);
  });
});

const FIXTURES = path.join(import.meta.dirname, "fixtures/chat");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "chat-meeting-"));
const fakeDir = path.join(root, "fake");
const binDir = path.join(root, "bin");

/** 호출 인자를 적고, 호출 순번이 든 답을 낸다. mode 파일로 실패·느림을 흉내 낸다. hold 는 go 파일이 생길 때까지 기다렸다가 평소처럼 답한다. */
const FAKE_CLI = fs.readFileSync(path.join(import.meta.dirname, "fixtures/fake/meeting.cjs"), "utf8");

type Service = typeof import("../src/lib/chat/service.ts");
type Meetings = typeof import("../src/lib/chat/meetingService.ts");
type Runner = typeof import("../src/lib/chat/runner.ts");
type Db = typeof import("../src/lib/chat/db.ts");
type Status = typeof import("../src/lib/chat/statusService.ts");
let status: Status;
let service: Service;
let meetings: Meetings;
let runner: Runner;
let db: Db;
let caseNo = 0;
let reqNo = 0;
const rid = () => `meet-${Date.now()}-${++reqNo}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function calls(): string[][] {
  const file = path.join(fakeDir, "args.log");
  const raw = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  return raw.split("\x1e").filter(Boolean).map((rec) => rec.split("\x1f"));
}

async function waitState(conversationId: string, want: MeetingState | ((m: ChatMeeting, snap: ChatSnapshot) => boolean), timeoutMs = 20_000): Promise<ChatSnapshot> {
  const start = Date.now();
  let last: ChatSnapshot | null = null;
  while (Date.now() - start < timeoutMs) {
    const snap = await service.getSnapshot(conversationId);
    last = snap;
    const ok = typeof want === "function" ? want(snap.meeting!, snap) : snap.meeting!.state === want && snap.runs.every((r) => r.status !== "running");
    if (ok) return snap;
    await sleep(40);
  }
  throw new Error(`timeout: ${JSON.stringify(last?.meeting)} runs=${last?.runs.map((r) => r.status).join(",")}`);
}

const speakers = (snap: ChatSnapshot) => snap.runs.map((r) => `${r.meta?.round}:${r.meta?.seatId}:${r.meta?.part}:${r.status}`);

describe("회의실 — 진행 흐름(가짜 CLI)", () => {
  const saved = { ...process.env };

  before(async () => {
    fs.mkdirSync(path.join(fakeDir, "fixtures"), { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });
    for (const f of fs.readdirSync(FIXTURES)) fs.copyFileSync(path.join(FIXTURES, f), path.join(fakeDir, "fixtures", f));
    for (const name of ["claude", "codex", "agy"]) writeFakeCli(binDir, name, FAKE_CLI);
    process.env.FAKE_CLI_DIR = fakeDir;
    process.env.MMC_CLAUDE_BIN = fakeBinPath(binDir, "claude");
    process.env.MMC_CODEX_BIN = fakeBinPath(binDir, "codex");
    process.env.MMC_AGY_BIN = fakeBinPath(binDir, "agy");
    process.env.MMC_CWD = root;
    process.env.MMC_HOME = path.join(root, "mmc-home");
    const home = path.join(root, "home");
    fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
    fs.mkdirSync(path.join(home, ".codex"), { recursive: true });
    fs.writeFileSync(path.join(home, ".claude", "settings.json"), JSON.stringify({ model: "opus" }));
    fs.writeFileSync(path.join(home, ".codex", "config.toml"), 'model = "gpt-6.1-terra"\n');
    fs.writeFileSync(path.join(home, ".codex", "models_cache.json"), JSON.stringify({ models: [
      { slug: "gpt-6.1-terra", display_name: "GPT-6.1 Terra", visibility: "list", default_reasoning_level: "low", supported_reasoning_levels: [{ effort: "low" }, { effort: "high" }] },
      { slug: "gpt-6-luna", display_name: "GPT-6-Luna", visibility: "list", default_reasoning_level: "medium", supported_reasoning_levels: [{ effort: "low" }] },
    ] }));
    process.env.MMC_TOOL_HOME = home;
    process.env.MMC_UPLOAD_DIR = path.join(root, "uploads");
    process.env.MMC_WORK_DIR = path.join(root, "work");
    service = await import("../src/lib/chat/service.ts");
    meetings = await import("../src/lib/chat/meetingService.ts");
    runner = await import("../src/lib/chat/runner.ts");
    db = await import("../src/lib/chat/db.ts");
    status = await import("../src/lib/chat/statusService.ts");
  });

  beforeEach(() => {
    caseNo += 1;
    runner.resetChatRuntimeForTests();
    process.env.MMC_DB = path.join(root, `case-${caseNo}.sqlite3`);
    process.env.MMC_RUN_DIR = path.join(root, `logs-${caseNo}`);
    runner.configureChat({ summarizer: null });
    fs.writeFileSync(path.join(fakeDir, "mode"), "normal");
    for (const f of fs.readdirSync(fakeDir)) if (/^(args\.log|count|dcount|lock|go(-\d+)?|decide-\d+\.(jsonl|txt))$/.test(f)) fs.rmSync(path.join(fakeDir, f), { force: true, recursive: true });
  });

  after(() => {
    runner.resetChatRuntimeForTests();
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    removeTemp(root);
  });

  it("같은 모델 두 자리 + 간사 없음: 정한 바퀴를 순서대로 돌고, 발언마다 새 세션에 앞 발언을 넣어 보낸다", async () => {
    const created = await meetings.createMeeting({
      topic: "사내 도구를 새로 만들지 사서 쓸지",
      seats: [
        { target: "codex", role: "직접 만들자는 입장" },
        { target: "codex", model: "gpt-6-luna", role: "사서 쓰자는 입장" },
      ],
      facilitator: { type: "none" },
      rounds: 2,
      clientRequestId: rid(),
    });
    assert.equal(created.conversation.kind, "meeting");
    assert.equal(created.conversation.title, "사내 도구를 새로 만들지 사서 쓸지");
    assert.deepEqual(created.meeting.seats.map((s) => s.name), ["Codex", "Codex 2"]);
    const snap = await waitState(created.conversation.id, "done");
    assert.deepEqual(speakers(snap), ["1:s1:speak:done", "1:s2:speak:done", "2:s1:speak:done", "2:s2:speak:done"]);
    assert.deepEqual(snap.runs.map((r) => r.text), ["발언-1", "발언-2", "발언-3", "발언-4"]);
    assert.equal(snap.runs[1].model, "gpt-6-luna");
    assert.equal(snap.conversation.running, false);
    const log = calls();
    assert.equal(log.length, 4);
    // 이어가기 인자가 없다(매번 새 세션) — 같은 모델 두 자리의 기억이 섞이지 않는다.
    for (const c of log) assert.ok(!c.includes("resume"), c.join(" "));
    const prompt = (i: number) => log[i].find((a) => a.includes("[회의]")) ?? "";
    assert.match(prompt(0), /당신은 참석자 "Codex"입니다\. 맡은 역할: 직접 만들자는 입장/);
    assert.doesNotMatch(prompt(0), /지금까지의 발언/);
    assert.match(prompt(1), /당신은 참석자 "Codex 2"입니다\. 맡은 역할: 사서 쓰자는 입장/);
    assert.match(prompt(1), /\(1바퀴 · Codex\) 발언-1/);
    assert.match(prompt(3), /\(2바퀴 · Codex\) 발언-3/);
    assert.match(prompt(3), /마지막 바퀴입니다/);
    // 회의 발언은 대상별 이어가기 세션으로 저장하지 않는다.
    assert.equal(db.getTargetSession(db.chatDb(), created.conversation.id, "codex")?.sessionId ?? null, null);
    // 회의마다 작업 폴더가 있고, 자리는 그 폴더에서 돈다(codex 의 쓰기 범위가 그 폴더다). 회의의 자리는 인터넷도 쓴다.
    const workDir = created.meeting.workDir!;
    assert.equal(workDir, path.join(root, "work", created.conversation.id.slice(0, 8)));
    assert.equal(fs.statSync(workDir).isDirectory(), true);
    for (const c of log) {
      assert.equal(c[c.indexOf("-C") + 1], workDir);
      assert.ok(c.includes("sandbox_workspace_write.network_access=true") && c.includes('sandbox_mode="workspace-write"'));
      assert.match(c.find((a) => a.includes("[회의]")) ?? "", new RegExp(`작업 폴더: ${workDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
    }
    assert.doesNotMatch(prompt(0), /만들거나 고치지 마십시오/);
    // 같은 접수 번호로 다시 보내면 새 회의를 만들지 않는다.
    const events = db.readEventsAfter(db.chatDb(), created.conversation.id, 0, 10_000);
    assert.ok(events.some((e) => e.type === "meeting.updated" && e.meeting.state === "done"));
  });

  it("주제 없이 방을 열고, 방에서 보낸 첫 글이 주제가 되어 시작한다", async () => {
    const requestId = rid();
    const body = { seats: [{ target: "codex" as const, role: "찬성" }, { target: "codex" as const, role: "반대" }], facilitator: { type: "none" as const }, rounds: 2, clientRequestId: requestId };
    const opened = await meetings.createMeeting(body);
    assert.equal(opened.turn, undefined);
    assert.equal(opened.meeting.state, "ready");
    assert.equal(opened.meeting.next, undefined);
    assert.equal(opened.meeting.topic, "");
    assert.equal(opened.conversation.title, "회의 · Codex, Codex 2");
    const id = opened.conversation.id;
    // 같은 접수 번호로 다시 보내도 방은 하나다.
    assert.equal((await meetings.createMeeting(body)).conversation.id, id);
    await sleep(120);
    let snap = await service.getSnapshot(id);
    assert.equal(snap.runs.length, 0);
    assert.equal(snap.turns.length, 0);
    assert.equal(snap.conversation.running, false);
    assert.equal(calls().length, 0);
    // 주제를 받기 전에는 다른 조작을 받지 않는다.
    await assert.rejects(meetings.meetingAction(id, { action: "more", rounds: 1 }), /주제를 먼저 입력해 주세요/);
    await assert.rejects(meetings.meetingAction(id, { action: "resume" }), /주제를 먼저 입력해 주세요/);
    await assert.rejects(meetings.meetingAction(id, { action: "remark", text: "  ", clientRequestId: rid() }), /보낼 내용을 입력해 주세요|주제를 입력해 주세요/);
    assert.equal((await meetings.meetingAction(id, { action: "stop" })).meeting.state, "ready");

    // Codex 는 구독 한도를 세션 기록에 남긴다 — 가짜 기록을 두고 실행에 붙는지 본다.
    const threadId = "t-1"; // 가짜 codex 의 첫 실행 세션 번호
    const sessions = path.join(root, `codex-sessions-${caseNo}`);
    const now = new Date();
    const day = path.join(sessions, String(now.getFullYear()), String(now.getMonth() + 1).padStart(2, "0"), String(now.getDate()).padStart(2, "0"));
    fs.mkdirSync(day, { recursive: true });
    const rate = (used: number) => ({ primary: { used_percent: used, window_minutes: 10080, resets_at: 1796890108 }, secondary: null, plan_type: "prolite" });
    fs.writeFileSync(path.join(day, `rollout-x-${threadId}.jsonl`), [
      { timestamp: "2000-01-01T00:00:00.000Z", type: "event_msg", payload: { type: "token_count", rate_limits: rate(10) } },
      { timestamp: "2099-01-01T00:00:00.000Z", type: "event_msg", payload: { type: "token_count", rate_limits: rate(64) } },
      { timestamp: "2099-01-01T00:00:05.000Z", type: "event_msg", payload: { type: "token_count", rate_limits: rate(65) } },
    ].map((l) => JSON.stringify(l)).join("\n") + "\n");
    process.env.MMC_CODEX_SESSIONS_DIR = sessions;

    const sent = await meetings.meetingAction(id, { action: "remark", text: "재택 근무를 주 3일로 늘릴지\n배경: 사무실 임대 만료", clientRequestId: rid(), rounds: 5 });
    assert.equal(sent.turn?.seq, 1);
    assert.equal(sent.meeting.topic, "재택 근무를 주 3일로 늘릴지\n배경: 사무실 임대 만료");
    assert.equal(sent.meeting.rounds, 2); // 정해 둔 바퀴 그대로(remark 의 rounds 는 쓰지 않는다)
    snap = await waitState(id, "done");
    delete process.env.MMC_CODEX_SESSIONS_DIR;
    assert.equal(snap.conversation.title, "재택 근무를 주 3일로 늘릴지");
    assert.deepEqual(speakers(snap), ["1:s1:speak:done", "1:s2:speak:done", "2:s1:speak:done", "2:s2:speak:done"]);
    const log = calls();
    const prompt = (i: number) => log[i].find((a) => a.includes("[회의]")) ?? "";
    assert.match(prompt(0), /주제: 재택 근무를 주 3일로 늘릴지/);
    assert.doesNotMatch(prompt(1), /\(사용자\) 재택/); // 첫 글은 주제다 — 사용자 발언으로 한 번 더 넣지 않는다
    // 시작 전 기록(10%)은 빼고, 이 실행에서 본 처음(64)과 마지막(65)만 남는다.
    assert.deepEqual(snap.runs[0].usage?.limits, [{ window: "7d", usedPct: 65, startPct: 64, resetsAt: new Date(1796890108 * 1000).toISOString() }]);
    assert.equal(snap.runs[0].usage?.plan, "prolite");
    assert.equal(typeof snap.runs[0].usage?.outputTokens, "number");
  });

  it("열린 회의: 바퀴·간사 없이 글마다 켜진 자리가 한 번씩 답하고, 자리를 켜고 끌 수 있다", async () => {
    const opened = await meetings.createMeeting({ seats: [{ target: "codex", name: "가" }, { target: "codex", name: "나" }, { target: "codex", name: "다" }], clientRequestId: rid() });
    const id = opened.conversation.id;
    assert.equal(opened.meeting.open, true);
    assert.equal(opened.meeting.state, "ready");
    assert.deepEqual(opened.meeting.facilitator, { type: "none" });
    // 주제를 받기 전에 한 자리를 끈다.
    const off = await meetings.meetingAction(id, { action: "seat", seatId: "s2", active: false });
    assert.deepEqual(off.meeting.seats.map((s) => s.off === true), [false, true, false]);
    assert.equal(off.meeting.state, "ready");
    await meetings.meetingAction(id, { action: "remark", text: "설 연휴 여행지", clientRequestId: rid() });
    let snap = await waitState(id, "done");
    assert.deepEqual(speakers(snap), ["1:s1:speak:done", "1:s3:speak:done"]);
    const first = calls()[0].find((a) => a.includes("[회의]")) ?? "";
    assert.match(first, /진행: 1번째 차례/);
    assert.doesNotMatch(first, /전체 \d+바퀴|간사:|마지막 바퀴/);
    assert.match(first, /- 나 \(Codex\) \(지금은 쉬는 중/);
    // 다시 켜고 다른 자리를 끈 뒤 글을 보내면 그 구성으로 한 번 돈다. 합계 바퀴 한도가 없다.
    await meetings.meetingAction(id, { action: "seat", seatId: "s2", active: true });
    await meetings.meetingAction(id, { action: "seat", seatId: "s1", active: false });
    for (let i = 0; i < 11; i += 1) {
      await meetings.meetingAction(id, { action: "remark", text: `질문 ${i + 2}`, clientRequestId: rid() });
      snap = await waitState(id, "done");
    }
    assert.equal(snap.meeting!.rounds, 12);
    assert.deepEqual(speakers(snap).slice(2, 4), ["2:s2:speak:done", "2:s3:speak:done"]);
    assert.equal(snap.runs.length, 2 + 11 * 2);
    const last = calls()[calls().length - 1].find((a) => a.includes("[회의]")) ?? "";
    assert.doesNotMatch(last, /마지막 바퀴/);
    // 글 없이 한 번 더(바퀴 수를 보내지 않는다).
    await meetings.meetingAction(id, { action: "more" });
    snap = await waitState(id, "done");
    assert.equal(snap.meeting!.rounds, 13);
    // 마지막 켜진 자리는 끌 수 없다.
    await meetings.meetingAction(id, { action: "seat", seatId: "s2", active: false });
    await assert.rejects(meetings.meetingAction(id, { action: "seat", seatId: "s3", active: false }), /한 자리는 켜 두어야 합니다/);
    await assert.rejects(meetings.meetingAction(id, { action: "seat", seatId: "없음", active: true }), /자리를 다시 골라/);
    await assert.rejects(meetings.meetingAction(id, { action: "seat", seatId: "s1" }), /켬\/끔/);
  });

  it("바퀴 수나 간사를 정해 만든 회의는 예전처럼 돈다(열린 회의가 아니다)", async () => {
    const made = await meetings.createMeeting({ topic: "주제", seats: [{ target: "codex" }, { target: "codex" }], rounds: 1, clientRequestId: rid() });
    assert.equal(made.meeting.open, undefined);
    const withFac = await meetings.createMeeting({ topic: "주제", seats: [{ target: "codex" }, { target: "codex" }], facilitator: { type: "user" }, clientRequestId: rid() });
    assert.equal(withFac.meeting.open, undefined);
    assert.equal(withFac.meeting.rounds, 1);
    await waitState(made.conversation.id, "done");
    await waitState(withFac.conversation.id, "done");
  });

  it("단계 진행도 과제 없이 열 수 있다", async () => {
    const opened = await meetings.createMeeting({ mode: "pipeline", seats: [{ target: "codex", role: "조사" }, { target: "claude", role: "정리" }], facilitator: { type: "none" }, rounds: 1, clientRequestId: rid() });
    assert.equal(opened.meeting.state, "ready");
    assert.equal(opened.meeting.mode, "pipeline");
    assert.equal(opened.conversation.title, "릴레이 작업 · Codex, Claude Code");
    assert.ok(opened.meeting.workDir && fs.existsSync(opened.meeting.workDir));
    await assert.rejects(meetings.meetingAction(opened.conversation.id, { action: "remark", text: "", clientRequestId: rid() }), /보낼 내용을 입력해 주세요|과제를 입력해 주세요/);
    await meetings.meetingAction(opened.conversation.id, { action: "remark", text: "경쟁사 가격표 정리", clientRequestId: rid() });
    const snap = await waitState(opened.conversation.id, "done");
    assert.deepEqual(snap.runs.map((r) => r.status), ["done", "done"]);
    assert.match(calls()[0].find((a) => a.includes("[단계 작업]")) ?? "", /과제: 경쟁사 가격표 정리/);
  });

  it("사용자 간사: 바퀴마다 기다리고, 발언을 보내면 다음 바퀴가 그 발언을 읽는다", async () => {
    const created = await meetings.createMeeting({
      topic: "출시 일정을 당길지",
      seats: [{ target: "codex" }, { target: "claude", role: "위험 점검" }],
      facilitator: { type: "user" },
      rounds: 2,
      clientRequestId: rid(),
    });
    const id = created.conversation.id;
    let snap = await waitState(id, "waiting");
    assert.deepEqual(speakers(snap), ["1:s1:speak:done", "1:s2:speak:done"]);
    assert.equal(snap.meeting!.round, 1);
    assert.equal(snap.conversation.running, false);
    await assert.rejects(() => service.sendTurn(id, { text: "보통 질문", targets: [{ id: "codex" }], clientRequestId: rid() }), /회의실에서는/);
    const remarkId = rid();
    const res = await meetings.meetingAction(id, { action: "remark", text: "비용 숫자를 넣어 말하십시오", clientRequestId: remarkId });
    assert.equal(res.turn?.seq, 2);
    assert.equal(res.meeting.state, "running");
    // 같은 접수 번호의 재전송은 발언을 하나 더 만들지 않는다.
    const again = await meetings.meetingAction(id, { action: "remark", text: "비용 숫자를 넣어 말하십시오", clientRequestId: remarkId });
    assert.equal(again.turn?.id, res.turn?.id);
    snap = await waitState(id, "done");
    assert.equal(snap.turns.length, 2);
    assert.deepEqual(speakers(snap), ["1:s1:speak:done", "1:s2:speak:done", "2:s1:speak:done", "2:s2:speak:done"]);
    // 2바퀴 발언은 사용자 발언(두 번째 질문) 아래에 붙는다.
    assert.deepEqual(snap.runs.map((r) => r.turnId === res.turn!.id), [false, false, true, true]);
    const third = calls()[2].find((a) => a.includes("[회의]")) ?? "";
    assert.match(third, /\(사용자\) 비용 숫자를 넣어 말하십시오/);
    assert.match(third, /간사: 사용자/);
  });

  it("사용자 간사: 발언 없이 '다음 바퀴', 끝난 뒤 바퀴 더하기와 결론 정리", async () => {
    const created = await meetings.createMeeting({ topic: "주제", seats: [{ target: "codex" }, { target: "codex" }], facilitator: { type: "user" }, rounds: 2, clientRequestId: rid() });
    const id = created.conversation.id;
    await waitState(id, "waiting");
    await assert.rejects(() => meetings.meetingAction(id, { action: "resume" }), /할 수 없습니다/);
    await meetings.meetingAction(id, { action: "next" });
    let snap = await waitState(id, "done");
    assert.equal(snap.runs.length, 4);
    await meetings.meetingAction(id, { action: "more", rounds: 1 });
    snap = await waitState(id, "done");
    assert.equal(snap.meeting!.rounds, 3);
    assert.deepEqual(speakers(snap).slice(4), ["3:s1:speak:done", "3:s2:speak:done"]);
    await assert.rejects(() => meetings.meetingAction(id, { action: "conclude", seatId: "nope" }), /자리를 다시/);
    await meetings.meetingAction(id, { action: "conclude", seatId: "s2" });
    snap = await waitState(id, (m, s) => m.state === "done" && s.runs.length === 7 && s.runs.every((r) => r.status !== "running"));
    assert.equal(speakers(snap)[6], "3:s2:conclude:done");
    assert.match(calls()[6].find((a) => a.includes("[회의]")) ?? "", /회의 전체를 정리하십시오/);
    await assert.rejects(() => meetings.meetingAction(id, { action: "more", rounds: 8 }), /모두 합쳐 10까지/);
  });

  it("작성 맡기기: 쉬는 자리·회의 밖 모델·여러 형식. 작성자가 기억되고, 실패하면 이어서가 같은 일을 다시 한다", async () => {
    const opened = await meetings.createMeeting({ seats: [{ target: "codex" }, { target: "claude" }], clientRequestId: rid() });
    const id = opened.conversation.id;
    await assert.rejects(meetings.meetingAction(id, { action: "conclude", seatId: "s1" }), bad(409, /주제를 먼저/));
    await meetings.meetingAction(id, { action: "seat", seatId: "s2", active: false });
    await meetings.meetingAction(id, { action: "remark", text: "설 연휴 여행지", clientRequestId: rid() });
    let snap = await waitState(id, "done");
    const lastPrompt = () => calls()[calls().length - 1].find((a) => a.includes("[회의]")) ?? "";
    const concluded = (count: number) => waitState(id, (m, s) => m.state === "done" && s.runs.length === count && s.runs.every((r) => r.status !== "running"));

    // 쉬는 자리에 PPT 와 회의록을 맡긴다. 쉼은 그대로다.
    const sent = await meetings.meetingAction(id, { action: "conclude", seatId: "s2", outputs: ["pptx", "minutes"], note: "표지는 빼고" });
    assert.deepEqual(sent.meeting.next, { round: 1, seatId: "s2", part: "conclude", outputs: ["minutes", "pptx"] });
    await assert.rejects(meetings.meetingAction(id, { action: "conclude", seatId: "s1" }), bad(409, /./));
    snap = await concluded(2);
    assert.deepEqual(snap.runs[1].meta, { seatId: "s2", seatName: "Claude Code", round: 1, part: "conclude", outputs: ["minutes", "pptx"], note: "표지는 빼고" });
    assert.deepEqual(snap.meeting!.writer, { seatId: "s2" });
    assert.equal(snap.meeting!.seats[1].off, true);
    assert.match(lastPrompt(), /PPT\(\.pptx\) 파일을 만드십시오/);
    assert.match(lastPrompt(), /사용자의 추가 지시: 표지는 빼고/);
    assert.ok(lastPrompt().includes(`작업 폴더: ${snap.meeting!.workDir}`));
    assert.doesNotMatch(lastPrompt(), /쉬는 중/);
    assert.equal(db.getMeetingPlan(db.chatDb(), id)!.write, undefined);

    // 회의에 없는 모델: 자리는 늘지 않고 "w" 로 쓴다. 이름은 다른 자리와 겹치지 않는다.
    snap = (await meetings.meetingAction(id, { action: "conclude", writer: { target: "codex", model: "gpt-6-luna" }, outputs: ["xlsx"] }), await concluded(3));
    assert.equal(snap.meeting!.seats.length, 2);
    assert.deepEqual(snap.meeting!.writer, { seatId: "w", seat: { id: "w", target: "codex", model: "gpt-6-luna", name: "Codex 2" } });
    assert.equal(snap.runs[2].meta?.seatId, "w");
    assert.equal(snap.runs[2].target, "codex");
    assert.ok(calls()[calls().length - 1].includes("gpt-6-luna"));
    assert.match(lastPrompt(), /작성자 "Codex 2"입니다/);
    // 작성자는 회의의 작업 폴더에서 돌고, 앞 발언을 발언록으로 받는다.
    assert.equal(calls()[calls().length - 1][calls()[calls().length - 1].indexOf("-C") + 1], snap.meeting!.workDir);
    assert.match(lastPrompt(), /\(1바퀴 · Codex\) 발언-1/);

    // 실패: 이어서 하면 같은 작성자가 같은 것을 다시 만든다.
    setMode("fail");
    await meetings.meetingAction(id, { action: "conclude", seatId: "w", outputs: ["docx"], note: "한 쪽으로" });
    snap = await waitState(id, "error");
    setMode("normal");
    await meetings.meetingAction(id, { action: "resume" });
    snap = await concluded(5);
    assert.deepEqual(snap.runs.slice(3).map((r) => `${r.meta?.seatId}:${r.meta?.outputs}:${r.meta?.note}:${r.status}`), ["w:docx:한 쪽으로:error", "w:docx:한 쪽으로:done"]);

    // 다른 자리로 바꿔도 회의 밖 모델의 자리는 남는다(지난 발언의 이름·토큰). 다음 글에는 켜진 참석자만 답한다.
    await meetings.meetingAction(id, { action: "writer", seatId: "s1" });
    await meetings.meetingAction(id, { action: "remark", text: "더 싼 곳", clientRequestId: rid() });
    snap = await concluded(6);
    assert.equal(snap.runs[5].meta?.seatId, "s1");
    assert.equal(snap.meeting!.writer?.seatId, "s1");
    assert.equal(snap.meeting!.writer?.seat?.name, "Codex 2");
    // 회의 밖 작성자의 모델도 자리처럼 바꾼다.
    const changed = await meetings.meetingAction(id, { action: "seatModel", seatId: "w", target: "agy" });
    assert.deepEqual([changed.meeting.writer?.seat?.target, changed.meeting.writer?.seat?.name], ["agy", "Agy"]);

    for (const wrong of [{ seatId: "s9" }, { seatId: "f" }, {}, { seatId: "s1", writer: { target: "codex" } }]) {
      await assert.rejects(meetings.meetingAction(id, { action: "conclude", ...wrong }), bad(400, /자리를 다시/));
    }
    await assert.rejects(meetings.meetingAction(id, { action: "conclude", writer: { target: "codex", model: "없는-모델" } }), bad(400, /./));
    await assert.rejects(meetings.meetingAction(id, { action: "conclude", seatId: "s1", outputs: [] }), bad(400, /무엇을 만들지/));
    await assert.rejects(meetings.meetingAction(id, { action: "conclude", seatId: "s1", outputs: ["pdf"] }), bad(400, /무엇을 만들지/));
    await assert.rejects(meetings.meetingAction(id, { action: "conclude", seatId: "s1", note: "가".repeat(1001) }), bad(400, /추가 지시은\(는\) 1000자/));
  });

  it("작성자: 자동 회의의 결론은 정해 둔 작성자가 쓴다. 단계 진행에는 없다", async () => {
    const opened = await meetings.createMeeting({
      seats: [{ target: "codex", name: "기획" }, { target: "codex", name: "개발" }],
      facilitator: { type: "seat", seat: { target: "claude" } },
      auto: { goal: "정하기", maxRounds: 1 },
      clientRequestId: rid(),
    });
    const id = opened.conversation.id;
    const set = await meetings.meetingAction(id, { action: "writer", writer: { target: "agy" } });
    assert.equal(set.meeting.state, "ready");
    assert.equal(set.meeting.writer?.seat?.name, "Agy");
    await meetings.meetingAction(id, { action: "remark", text: "주제", clientRequestId: rid() });
    const snap = await waitState(id, "done");
    assert.deepEqual(speakers(snap), ["1:f:open:done", "1:s1:speak:done", "1:s2:speak:done", "1:w:conclude:done"]);
    assert.equal(snap.runs[3].target, "agy");
    assert.equal(snap.runs[3].meta?.outputs, undefined);
    assert.equal(snap.meeting!.auto?.on, false);
    const pipeline = await meetings.createMeeting({ mode: "pipeline", seats: [{ target: "codex", role: "조사" }, { target: "codex", role: "정리" }], clientRequestId: rid() });
    await assert.rejects(meetings.meetingAction(pipeline.conversation.id, { action: "writer", seatId: "s1" }), bad(400, /릴레이 작업/));
  });

  it("릴레이로 넘기기: 배분 모델의 안을 쓰고, 못 쓰면 규칙으로 나눴다고 밝힌다. 아무것도 시작하지 않는다", async () => {
    const relay = await import("../src/lib/chat/relayPlan.ts");
    const opened = await meetings.createMeeting({ seats: [{ target: "codex" }, { target: "codex" }], clientRequestId: rid() });
    const id = opened.conversation.id;
    await assert.rejects(relay.planRelayFromMeeting(id), bad(400, /회의 내용/));
    await meetings.meetingAction(id, { action: "remark", text: "코덱스는 로그인 화면 코드 작성, 클로드는 코드 검토", clientRequestId: rid() });
    const done = await waitState(id, "done");
    const runsBefore = done.runs.length;
    let seen = "";
    relay.configureRelayPlanner(async ({ user }) => {
      seen = user;
      return { model: "fake-planner", text: '<think>x</think>{"task":"로그인 화면 만들기","steps":[{"target":"codex","role":"로그인 화면 코드 작성"},{"target":"nope","role":"무시"},{"target":"claude","role":"코드 검토"}]}' };
    });
    try {
      const plan = await relay.planRelayFromMeeting(id);
      assert.equal(plan.by, "model");
      assert.equal(plan.model, "fake-planner");
      assert.deepEqual(plan.steps, [{ target: "codex", role: "로그인 화면 코드 작성" }, { target: "claude", role: "코드 검토" }]);
      assert.match(plan.lead, /^로그인 화면 만들기\n\n참고 — 회의 「/);
      assert.match(seen, /코덱스는 로그인 화면 코드 작성/);
      relay.configureRelayPlanner(async () => null);
      const rule = await relay.planRelayFromMeeting(id);
      assert.equal(rule.by, "rule");
      assert.equal(rule.model, undefined);
      assert.deepEqual(rule.steps.map((step) => step.target), ["codex", "claude"]);
      relay.configureRelayPlanner(async () => ({ model: "fake-planner", text: "알아서 정하세요" }));
      assert.match((await relay.planRelayFromMeeting(id)).note, /fake-planner의 답을 단계로 읽지 못해/);
      assert.equal((await service.getSnapshot(id)).runs.length, runsBefore, "배분안만 짜고 실행은 하지 않는다");
    } finally {
      relay.configureRelayPlanner(null);
    }
    // 배분 모델로 쓸 서비스가 없으면(이 시험 환경) 규칙으로 나누고 그렇다고 적는다.
    assert.match((await relay.planRelayFromMeeting(id)).note, /기본 모델을 정한 서비스가 없어/);
    const pipeline = await meetings.createMeeting({ mode: "pipeline", seats: [{ target: "codex", role: "가" }, { target: "codex", role: "나" }], clientRequestId: rid() });
    await assert.rejects(relay.planRelayFromMeeting(pipeline.conversation.id), bad(400, /이미 릴레이 작업/));
  });

  it("모델 간사: 바퀴마다 정리하고 마지막에 결론을 쓴다", async () => {
    const created = await meetings.createMeeting({
      topic: "주제",
      seats: [{ target: "codex", name: "기획" }, { target: "codex", name: "개발" }],
      facilitator: { type: "seat", seat: { target: "claude" } },
      rounds: 2,
      clientRequestId: rid(),
    });
    assert.equal(created.meeting.facilitator.type, "seat");
    const snap = await waitState(created.conversation.id, "done");
    assert.deepEqual(speakers(snap), [
      "1:s1:speak:done", "1:s2:speak:done", "1:f:facilitate:done", "2:s1:speak:done", "2:s2:speak:done", "2:f:conclude:done",
    ]);
    assert.equal(snap.runs[2].target, "claude");
    const facilitate = calls()[2].find((a) => a.includes("[회의]")) ?? "";
    assert.match(facilitate, /당신은 간사 "Claude Code"입니다/);
    assert.match(facilitate, /\(1바퀴 · 개발\) 발언-2/);
  });

  it("발언이 실패하면 그 자리에서 멈추고, 이어서 하면 같은 자리부터 다시 한다", async () => {
    fs.writeFileSync(path.join(fakeDir, "mode"), "fail");
    const created = await meetings.createMeeting({ topic: "주제", seats: [{ target: "codex" }, { target: "codex" }], facilitator: { type: "none" }, rounds: 1, clientRequestId: rid() });
    const id = created.conversation.id;
    let snap = await waitState(id, "error");
    assert.deepEqual(speakers(snap), ["1:s1:speak:error"]);
    assert.match(snap.meeting!.note ?? "", /^Codex: /);
    assert.deepEqual(snap.meeting!.next, { round: 1, seatId: "s1", part: "speak" });
    fs.writeFileSync(path.join(fakeDir, "mode"), "normal");
    await meetings.meetingAction(id, { action: "resume" });
    snap = await waitState(id, "done");
    assert.deepEqual(speakers(snap), ["1:s1:speak:error", "1:s1:speak:done", "1:s2:speak:done"]);
    // 실패한 발언은 발언록에 들어가지 않는다.
    assert.doesNotMatch(calls()[2].find((a) => a.includes("[회의]")) ?? "", /boom/);
  });

  it("멈춤: 지금 발언을 끊고 멈춘다. 다음 발언은 시작되지 않는다", async () => {
    fs.writeFileSync(path.join(fakeDir, "mode"), "slow");
    const created = await meetings.createMeeting({ topic: "주제", seats: [{ target: "codex" }, { target: "codex" }], facilitator: { type: "none" }, rounds: 2, clientRequestId: rid() });
    const id = created.conversation.id;
    await waitState(id, (_m, s) => s.runs.length === 1 && db.getRun(db.chatDb(), s.runs[0].id)!.pid !== null);
    const res = await meetings.meetingAction(id, { action: "stop" });
    assert.equal(res.meeting.state, "stopped");
    await sleep(1200); // 진행 타이머가 두 번 돌 시간
    let snap = await service.getSnapshot(id);
    assert.deepEqual(speakers(snap), ["1:s1:speak:interrupted"]);
    assert.equal(snap.conversation.running, false);
    fs.writeFileSync(path.join(fakeDir, "mode"), "normal");
    await meetings.meetingAction(id, { action: "resume" });
    snap = await waitState(id, "done");
    assert.equal(snap.runs.filter((r) => r.status === "done").length, 4);
  });

  it("입력 확인: 참석자 수·바퀴 수·없는 모델", async () => {
    const base = { topic: "주제", facilitator: { type: "none" }, rounds: 2 };
    await assert.rejects(() => meetings.createMeeting({ ...base, seats: [{ target: "codex" }], clientRequestId: rid() }), /참석자는 2~10명/);
    await assert.rejects(() => meetings.createMeeting({ ...base, rounds: 11, seats: [{ target: "codex" }, { target: "codex" }], clientRequestId: rid() }), /1~10 사이/);
    await assert.rejects(() => meetings.createMeeting({ ...base, seats: [{ target: "codex", model: "없는모델" }, { target: "codex" }], clientRequestId: rid() }), /목록에 없는 모델/);
    await assert.rejects(() => meetings.createMeeting({ ...base, seats: [{ target: "없는도구" }, { target: "codex" }], clientRequestId: rid() }));
    // 빈 주제는 거절하지 않고 방만 연다. 글자가 아닌 주제는 거절한다.
    assert.equal((await meetings.createMeeting({ ...base, topic: " ", seats: [{ target: "codex" }, { target: "codex" }], clientRequestId: rid() })).meeting.state, "ready");
    await assert.rejects(() => meetings.createMeeting({ ...base, topic: 3, seats: [{ target: "codex" }, { target: "codex" }], clientRequestId: rid() }), /주제 형식/);
  });

  it("단계 진행: 단계 순서대로 한 번 돌고, 앞 단계의 결과를 다음 단계 요청문에 그대로 넣는다", async () => {
    const created = await meetings.createMeeting({
      mode: "pipeline",
      topic: "신제품 소개 글을 만든다",
      seats: [
        { target: "codex", role: "자료 조사" },
        { target: "codex", model: "gpt-6-luna", role: "초안 작성" },
        { target: "codex", name: "검수", role: "틀린 내용 찾기" },
      ],
      // 단계 진행은 바퀴 수·간사를 받지 않는다(보내도 1바퀴·간사 없음).
      facilitator: { type: "user" },
      rounds: 5,
      clientRequestId: rid(),
    });
    assert.equal(created.meeting.mode, "pipeline");
    assert.equal(created.meeting.rounds, 1);
    assert.deepEqual(created.meeting.facilitator, { type: "none" });
    assert.ok(created.meeting.workDir?.startsWith(path.join(root, "work")));
    assert.ok(fs.existsSync(created.meeting.workDir!));
    const snap = await waitState(created.conversation.id, "done");
    assert.deepEqual(speakers(snap), ["1:s1:speak:done", "1:s2:speak:done", "1:s3:speak:done"]);
    const log = calls();
    assert.equal(log.length, 3);
    for (const c of log) assert.ok(!c.includes("resume"), c.join(" "));
    const prompt = (i: number) => log[i].find((x) => x.includes("[단계 작업]")) ?? "";
    assert.match(prompt(0), /당신은 1단계\(전체 3단계\) 담당 "Codex"입니다\. 맡은 일: 자료 조사/);
    assert.match(prompt(0), /첫 단계입니다/);
    assert.doesNotMatch(prompt(0), /앞 단계의 결과\]/);
    assert.match(prompt(0), new RegExp(`작업 폴더: ${created.meeting.workDir!.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
    assert.match(prompt(1), /\(1단계 결과 · Codex · 자료 조사\)\n발언-1/);
    assert.match(prompt(1), /당신은 2단계\(전체 3단계\) 담당 "Codex 2"입니다\. 맡은 일: 초안 작성/);
    assert.match(prompt(2), /\(1단계 결과 · Codex · 자료 조사\)\n발언-1/);
    assert.match(prompt(2), /\(2단계 결과 · Codex 2 · 초안 작성\)\n발언-2/);
    assert.match(prompt(2), /마지막 단계입니다/);
    assert.doesNotMatch(prompt(2), /\[회의\]/);
    // 결론 정리는 쓰지 않는다.
    await assert.rejects(() => meetings.meetingAction(created.conversation.id, { action: "conclude", seatId: "s1" }), /결론 정리를 쓰지 않습니다/);
    // 끝난 뒤 지시를 보내면 그 지시를 넣어 전 단계를 다시 돈다.
    await meetings.meetingAction(created.conversation.id, { action: "remark", text: "분량을 반으로 줄여 주세요.", clientRequestId: rid() });
    const again = await waitState(created.conversation.id, (m, sn) => m.state === "done" && sn.runs.length === 6);
    assert.equal(again.meeting!.rounds, 2);
    const second = calls()[3].find((x) => x.includes("[단계 작업]")) ?? "";
    assert.match(second, /\(사용자 지시\)\n분량을 반으로 줄여 주세요\./);
    assert.match(second, /\(1회차 3단계 결과 · 검수 · 틀린 내용 찾기\)\n발언-3/);
    assert.match(second, /2회차입니다/);
  });

  it("단계 진행: 단계가 실패하면 거기서 멈추고, 이어서 하면 그 단계부터 다시 한다. 할 일이 빈 단계는 받지 않는다", async () => {
    await assert.rejects(
      () => meetings.createMeeting({ mode: "pipeline", topic: "과제", seats: [{ target: "codex", role: "조사" }, { target: "codex" }], clientRequestId: rid() }),
      /2단계\(Codex 2\)가 맡을 일을 적어 주세요/
    );
    await assert.rejects(() => meetings.createMeeting({ mode: "엉뚱", topic: "과제", seats: [{ target: "codex", role: "a" }, { target: "codex", role: "b" }], clientRequestId: rid() }), /방식 형식/);
    fs.writeFileSync(path.join(fakeDir, "mode"), "fail");
    const created = await meetings.createMeeting({ mode: "pipeline", topic: "과제", seats: [{ target: "codex", role: "조사" }, { target: "codex", role: "정리" }], clientRequestId: rid() });
    const stopped = await waitState(created.conversation.id, "error");
    assert.match(stopped.meeting!.note ?? "", /^Codex: /);
    assert.deepEqual(speakers(stopped), ["1:s1:speak:error"]);
    fs.writeFileSync(path.join(fakeDir, "mode"), "normal");
    await meetings.meetingAction(created.conversation.id, { action: "resume" });
    const done = await waitState(created.conversation.id, "done");
    assert.deepEqual(speakers(done), ["1:s1:speak:error", "1:s1:speak:done", "1:s2:speak:done"]);
  });

  /** n 번째 호출이 받은 모델(-m 뒤). 없으면 "". */
  const modelArg = (call: string[]) => (call.includes("-m") ? call[call.indexOf("-m") + 1] : "");
  const release = () => {
    fs.writeFileSync(path.join(fakeDir, "mode"), "normal");
    fs.writeFileSync(path.join(fakeDir, "go"), "");
  };
  const bad = (status: number, text: RegExp | string) => (e: unknown) => {
    const http = service.toHttpError(e);
    return http.status === status && (typeof text === "string" ? http.body.error === text : text.test(String(http.body.error)));
  };

  it("순서 바꾸기: 쉬는 동안 바꾸면 다음 바퀴부터, 진행 중에 바꾸면 지금 발언 뒤의 남은 자리부터 새 순서로 돈다", async () => {
    const opened = await meetings.createMeeting({ seats: [{ target: "codex", name: "가" }, { target: "codex", name: "나" }, { target: "codex", name: "다" }, { target: "codex", name: "라" }], clientRequestId: rid() });
    const id = opened.conversation.id;
    // 주제를 받기 전(쉬는 동안)에 바꾼다.
    const first = await meetings.meetingAction(id, { action: "reorder", seatIds: ["s2", "s1", "s3", "s4"] });
    assert.deepEqual(first.meeting.seats.map((s) => s.name), ["나", "가", "다", "라"]);
    assert.equal(first.meeting.state, "ready");
    // 첫 발언(나)이 도는 동안 바꾼다: 나를 맨 뒤로, 라를 맨 앞으로.
    fs.writeFileSync(path.join(fakeDir, "mode"), "hold");
    await meetings.meetingAction(id, { action: "remark", text: "주제", clientRequestId: rid() });
    await waitState(id, (m, snap) => m.state === "running" && snap.runs.length === 1 && snap.runs[0].status === "running");
    const during = await meetings.meetingAction(id, { action: "reorder", seatIds: ["s4", "s3", "s1", "s2"] });
    assert.deepEqual(during.meeting.seats.map((s) => s.id), ["s4", "s3", "s1", "s2"]);
    assert.equal(during.meeting.state, "running");
    assert.deepEqual(during.meeting.next, { round: 1, seatId: "s2", part: "speak" }, "지금 발언은 그대로 간다");
    assert.equal((await service.getSnapshot(id)).runs.length, 1, "순서를 바꿔도 발언이 겹쳐 시작되지 않는다");
    release();
    let snap = await waitState(id, "done");
    assert.deepEqual(speakers(snap), ["1:s2:speak:done", "1:s4:speak:done", "1:s3:speak:done", "1:s1:speak:done"], "말한 자리는 다시 말하지 않고, 남은 자리는 빠짐없이 새 순서로");
    // 다음 바퀴는 처음부터 새 순서. 쉬는 자리는 건너뛴다.
    await meetings.meetingAction(id, { action: "seat", seatId: "s3", active: false });
    await meetings.meetingAction(id, { action: "remark", text: "한 번 더", clientRequestId: rid() });
    snap = await waitState(id, "done");
    assert.deepEqual(speakers(snap).slice(4), ["2:s4:speak:done", "2:s1:speak:done", "2:s2:speak:done"]);
    // 요청문의 참석자 목록도 새 순서다. 지난 발언록은 말한 순서 그대로 남는다.
    const prompt = calls().at(-1)!.find((a) => a.includes("[회의]")) ?? "";
    assert.ok(prompt.indexOf("- 라 (Codex)") < prompt.indexOf("- 다 (Codex)") && prompt.indexOf("- 다 (Codex)") < prompt.indexOf("- 가 (Codex)") && prompt.indexOf("- 가 (Codex)") < prompt.indexOf("- 나 (Codex)"), prompt.slice(0, 400));
    assert.ok(prompt.indexOf("(1바퀴 · 나) 발언-1") < prompt.indexOf("(1바퀴 · 라) 발언-2"));
    // 자리 목록이 지금 자리와 다르면 거절하고 아무것도 바꾸지 않는다.
    for (const seatIds of [["s1", "s2", "s3"], ["s1", "s2", "s3", "s3"], ["s1", "s2", "s3", "s9"], ["s1", "s2", "s3", "s4", "f"], "s1,s2,s3,s4", [1, 2, 3, 4], undefined]) {
      await assert.rejects(meetings.meetingAction(id, { action: "reorder", seatIds }), bad(400, "자리를 다시 골라 주세요."));
    }
    assert.deepEqual((await service.getSnapshot(id)).meeting!.seats.map((s) => s.id), ["s4", "s3", "s1", "s2"]);
  });

  it("순서 바꾸기: 바퀴를 정한 회의(사용자 간사·모델 간사)에서도 되고, 단계 진행에서는 거절한다", async () => {
    // 사용자 간사: 내 차례에 바꾸면 다음 바퀴가 새 순서로 돈다.
    const user = await meetings.createMeeting({ topic: "주제", seats: [{ target: "codex", name: "가" }, { target: "codex", name: "나" }], facilitator: { type: "user" }, rounds: 2, clientRequestId: rid() });
    let snap = await waitState(user.conversation.id, "waiting");
    await meetings.meetingAction(user.conversation.id, { action: "reorder", seatIds: ["s2", "s1"] });
    assert.equal((await service.getSnapshot(user.conversation.id)).meeting!.state, "waiting", "순서만 바꾸고 다음 바퀴를 시작하지 않는다");
    await meetings.meetingAction(user.conversation.id, { action: "next" });
    snap = await waitState(user.conversation.id, "done");
    assert.deepEqual(speakers(snap), ["1:s1:speak:done", "1:s2:speak:done", "2:s2:speak:done", "2:s1:speak:done"]);

    // 모델 간사: 첫 발언 중에 바꾼다. 간사의 정리·결론은 바퀴 끝에 그대로 온다. 간사 자리는 순서 목록에 넣지 않는다.
    fs.rmSync(path.join(fakeDir, "go"), { force: true });
    fs.writeFileSync(path.join(fakeDir, "mode"), "hold");
    const fac = await meetings.createMeeting({ topic: "주제", seats: [{ target: "codex", name: "가" }, { target: "codex", name: "나" }, { target: "codex", name: "다" }], facilitator: { type: "seat", seat: { target: "codex", name: "간사" } }, rounds: 2, clientRequestId: rid() });
    const fid = fac.conversation.id;
    await waitState(fid, (m, s) => m.state === "running" && s.runs.some((r) => r.status === "running"));
    await assert.rejects(meetings.meetingAction(fid, { action: "reorder", seatIds: ["f", "s3", "s2", "s1"] }), bad(400, "자리를 다시 골라 주세요."));
    await meetings.meetingAction(fid, { action: "reorder", seatIds: ["s3", "s2", "s1"] });
    release();
    snap = await waitState(fid, "done");
    assert.deepEqual(speakers(snap), [
      "1:s1:speak:done", "1:s3:speak:done", "1:s2:speak:done", "1:f:facilitate:done",
      "2:s3:speak:done", "2:s2:speak:done", "2:s1:speak:done", "2:f:conclude:done",
    ]);

    // 단계 진행은 단계 순서를 바꾸지 않는다.
    const pipe = await meetings.createMeeting({ mode: "pipeline", seats: [{ target: "codex", role: "초안" }, { target: "codex", role: "검토" }], clientRequestId: rid() });
    await assert.rejects(meetings.meetingAction(pipe.conversation.id, { action: "reorder", seatIds: ["s2", "s1"] }), bad(400, "릴레이 작업에서는 순서를 바꾸지 않습니다."));
    assert.deepEqual((await service.getSnapshot(pipe.conversation.id)).meeting!.seats.map((s) => s.role), ["초안", "검토"]);
    await assert.rejects(meetings.meetingAction("00000000-0000-4000-8000-000000000000", { action: "reorder", seatIds: [] }), bad(404, "대화를 찾지 못했습니다."));
  });

  it("참석자 더하기: 맨 뒤에 앉고 이번 바퀴부터 말한다. 릴레이 작업에는 더하지 않는다", async () => {
    fs.writeFileSync(path.join(fakeDir, "mode"), "hold");
    const created = await meetings.createMeeting({ topic: "주제", seats: [{ target: "codex", name: "가" }, { target: "codex", name: "나" }], facilitator: { type: "none" }, rounds: 2, clientRequestId: rid() });
    const id = created.conversation.id;
    await waitState(id, (m, snap) => m.state === "running" && snap.runs.length === 1 && snap.runs[0].status === "running");
    const added = await meetings.meetingAction(id, { action: "addSeat", target: "codex", model: "gpt-6-luna" });
    const addedId = added.meeting.seats[2].id;
    assert.deepEqual(added.meeting.seats.map((s) => [s.id, s.name, s.model]), [["s1", "가", undefined], ["s2", "나", undefined], [addedId, "Codex", "gpt-6-luna"]]);
    assert.equal((await service.getSnapshot(id)).runs.length, 1, "더해도 발언이 새로 시작되지 않는다");
    release();
    const snap = await waitState(id, "done");
    assert.deepEqual(snap.runs.map((r) => `${r.meta?.round}:${r.meta?.seatId}`), ["1:s1", "1:s2", `1:${addedId}`, "2:s1", "2:s2", `2:${addedId}`], "이번 바퀴부터 더한 자리도 말한다");
    const pipe = await meetings.createMeeting({ mode: "pipeline", seats: [{ target: "codex", role: "초안" }, { target: "codex", role: "검토" }], clientRequestId: rid() });
    await assert.rejects(meetings.meetingAction(pipe.conversation.id, { action: "addSeat", target: "codex" }), bad(400, "릴레이 작업에는 참석자를 더할 수 없습니다."));
  });

  it("참석자 빼기: 지난 발언은 남고, 작성자·발언 중·최소 인원은 보호한다", async () => {
    fs.writeFileSync(path.join(fakeDir, "mode"), "hold");
    const created = await meetings.createMeeting({ topic: "주제", seats: [{ target: "codex" }, { target: "codex" }, { target: "codex" }], clientRequestId: rid() });
    const id = created.conversation.id;
    await waitState(id, (m, snap) => m.state === "running" && snap.runs.length === 1 && snap.runs[0].status === "running");
    await assert.rejects(meetings.meetingAction(id, { action: "removeSeat", seatId: "s1" }), /발언이 끝난 뒤/);
    await meetings.meetingAction(id, { action: "writer", seatId: "s3" });
    await assert.rejects(meetings.meetingAction(id, { action: "removeSeat", seatId: "s3" }), /작성자/);
    await meetings.meetingAction(id, { action: "writer", seatId: "s2" });
    const removed = await meetings.meetingAction(id, { action: "removeSeat", seatId: "s3" });
    assert.deepEqual(removed.meeting.seats.map((s) => s.id), ["s1", "s2"]);
    await assert.rejects(meetings.meetingAction(id, { action: "removeSeat", seatId: "s2" }), /최소 2명/);
    release();
    const snap = await waitState(id, "done");
    assert.deepEqual(snap.runs.map((r) => r.meta?.seatId), ["s1", "s2"]);
    const added = await meetings.meetingAction(id, { action: "addSeat", target: "codex" });
    assert.notEqual(added.meeting.seats[2].id, "s3", "옛 발언의 자리 ID를 재사용하지 않는다");
    const oldName = snap.runs[0].meta?.seatName;
    await meetings.meetingAction(id, { action: "removeSeat", seatId: "s1" });
    const after = await service.getSnapshot(id);
    assert.equal(after.runs[0].meta?.seatName, oldName);
  });

  it("릴레이 단계 추가: 실행 중인 단계 뒤에만 삽입하고 역할을 검증한다", async () => {
    fs.writeFileSync(path.join(fakeDir, "mode"), "hold");
    const created = await meetings.createMeeting({ mode: "pipeline", topic: "과제", seats: [{ target: "codex", role: "초안" }, { target: "codex", role: "마무리" }], clientRequestId: rid() });
    const id = created.conversation.id;
    await waitState(id, (m, snap) => m.state === "running" && snap.runs.length === 1 && snap.runs[0].status === "running");
    await assert.rejects(meetings.meetingAction(id, { action: "addStep", target: "codex", role: "검토", index: 0 }), /완료했거나/);
    await assert.rejects(meetings.meetingAction(id, { action: "addStep", target: "codex", role: " ", index: 1 }));
    await assert.rejects(meetings.meetingAction(id, { action: "addStep", target: "codex", role: "가".repeat(301), index: 1 }));
    const added = await meetings.meetingAction(id, { action: "addStep", target: "codex", role: "빠진 가정과 반례 검토", index: 1 });
    const addedId = added.meeting.seats[1].id;
    assert.equal(added.meeting.seats[1].role, "빠진 가정과 반례 검토");
    release();
    const snap = await waitState(id, "done");
    assert.deepEqual(snap.runs.map((r) => r.meta?.seatId), ["s1", addedId, "s2"]);
    await assert.rejects(meetings.meetingAction(id, { action: "addStep", target: "codex", role: "검토", index: 3 }), /완료했거나/);
  });

  it("릴레이에 단계를 넣어도 지난 회차의 단계 번호는 보존한다", async () => {
    const created = await meetings.createMeeting({ mode: "pipeline", topic: "과제", seats: [{ target: "codex", role: "초안" }, { target: "codex", role: "마무리" }], clientRequestId: rid() });
    const id = created.conversation.id;
    const first = await waitState(id, "done");
    assert.deepEqual(first.runs.map((run) => run.meta?.stepNumber), [1, 2]);
    // 예전 버전에서 만든 실행은 번호가 없다. 삽입 전 순서를 따로 고정해야 한다.
    const old = db.getRun(db.chatDb(), first.runs[1].id)!;
    const { stepNumber: _number, ...legacyMeta } = old.meta!;
    void _number;
    db.patchRun(db.chatDb(), old.id, { meta: legacyMeta });
    fs.writeFileSync(path.join(fakeDir, "mode"), "hold");
    await meetings.meetingAction(id, { action: "more" });
    await waitState(id, (m, snap) => m.state === "running" && snap.runs.length === 3 && snap.runs[2].status === "running");
    const added = await meetings.meetingAction(id, { action: "addStep", target: "codex", role: "검토", index: 1 });
    assert.equal(added.meeting.stepNumbers?.[old.id], 2);
    release();
    const result = await waitState(id, "done");
    assert.deepEqual(result.runs.map((run) => run.meta?.stepNumber ?? result.meeting?.stepNumbers?.[run.id]), [1, 2, 1, 2, 3]);
  });

  it("자리의 모델 바꾸기: 지금 발언은 시작할 때의 모델로 끝나고, 그 자리의 다음 발언부터 새 모델을 쓴다", async () => {
    fs.writeFileSync(path.join(fakeDir, "mode"), "hold");
    const created = await meetings.createMeeting({ topic: "주제", seats: [{ target: "codex", name: "가" }, { target: "codex", name: "나", role: "반대" }], facilitator: { type: "none" }, rounds: 2, clientRequestId: rid() });
    const id = created.conversation.id;
    assert.deepEqual(created.meeting.seats.map((s) => [s.model, s.effort]), [[undefined, undefined], [undefined, undefined]], "모델을 고르지 않은 자리(도구의 기본값)");
    await waitState(id, (m, snap) => m.state === "running" && snap.runs.length === 1 && snap.runs[0].status === "running");
    // 말하는 중인 자리(가)와 아직 말하지 않은 자리(나)를 모두 바꾼다.
    const a = await meetings.meetingAction(id, { action: "seatModel", seatId: "s1", model: "gpt-6-luna", effort: "low" });
    assert.deepEqual(a.meeting.seats[0], { id: "s1", target: "codex", model: "gpt-6-luna", effort: "low", name: "가" });
    assert.equal(a.meeting.state, "running");
    assert.deepEqual(a.meeting.next, { round: 1, seatId: "s1", part: "speak" });
    const b = await meetings.meetingAction(id, { action: "seatModel", seatId: "s2", target: "codex", model: "gpt-6.1-terra", effort: "high" });
    assert.deepEqual(b.meeting.seats[1], { id: "s2", target: "codex", model: "gpt-6.1-terra", effort: "high", name: "나", role: "반대" }, "이름·역할은 그대로다");
    assert.equal((await service.getSnapshot(id)).runs.length, 1, "모델을 바꿔도 발언이 새로 시작되지 않는다");
    release();
    const snap = await waitState(id, "done");
    assert.deepEqual(snap.runs.map((r) => `${r.meta?.round}:${r.meta?.seatId}:${r.model}:${r.effort ?? ""}`), [
      "1:s1:undefined:", "1:s2:gpt-6.1-terra:high", "2:s1:gpt-6-luna:low", "2:s2:gpt-6.1-terra:high",
    ], "지난 발언의 모델 표시는 그대로 남는다");
    assert.deepEqual(calls().map(modelArg), ["", "gpt-6.1-terra", "gpt-6-luna", "gpt-6.1-terra"], "도구에 실제로 넘긴 모델");
    assert.ok(calls()[2].includes('model_reasoning_effort="low"') && calls()[1].includes('model_reasoning_effort="high"'));
    // 모델을 비우면 그 도구의 기본값으로 돌아간다(회의를 만들 때와 같다).
    const reset = await meetings.meetingAction(id, { action: "seatModel", seatId: "s1" });
    assert.deepEqual(reset.meeting.seats[0], { id: "s1", target: "codex", name: "가" });
    assert.equal(reset.meeting.state, "done", "끝난 회의의 상태는 바뀌지 않는다");
  });

  it("자리의 모델 바꾸기: 발언이 실패해 멈춘 자리를 바꾸고 이어서 하면 그 차례를 새 설정으로 다시 한다", async () => {
    fs.writeFileSync(path.join(fakeDir, "mode"), "fail");
    const created = await meetings.createMeeting({ topic: "주제", seats: [{ target: "codex", name: "가" }, { target: "codex", name: "나" }], facilitator: { type: "none" }, rounds: 1, clientRequestId: rid() });
    const id = created.conversation.id;
    let snap = await waitState(id, "error");
    assert.deepEqual(speakers(snap), ["1:s1:speak:error"]);
    const changed = await meetings.meetingAction(id, { action: "seatModel", seatId: "s1", model: "gpt-6-luna", effort: "low" });
    assert.equal(changed.meeting.state, "error", "바꾸기만 하고 스스로 이어 가지 않는다");
    assert.deepEqual(changed.meeting.next, { round: 1, seatId: "s1", part: "speak" });
    assert.equal((await service.getSnapshot(id)).runs.length, 1);
    fs.writeFileSync(path.join(fakeDir, "mode"), "normal");
    await meetings.meetingAction(id, { action: "resume" });
    snap = await waitState(id, "done");
    assert.deepEqual(snap.runs.map((r) => `${r.meta?.round}:${r.meta?.seatId}:${r.status}:${r.model}:${r.effort ?? ""}`), [
      "1:s1:error:undefined:", "1:s1:done:gpt-6-luna:low", "1:s2:done:undefined:",
    ]);
    assert.deepEqual(calls().map(modelArg), ["", "gpt-6-luna", ""]);

    // 단계 진행의 실패한 단계도 같은 방식으로 다른 도구에 맡길 수 있다.
    fs.writeFileSync(path.join(fakeDir, "mode"), "fail");
    const pipe = await meetings.createMeeting({ mode: "pipeline", topic: "보고서", seats: [{ target: "codex", role: "초안" }, { target: "codex", role: "검토" }], clientRequestId: rid() });
    const pid = pipe.conversation.id;
    await waitState(pid, "error");
    const moved = await meetings.meetingAction(pid, { action: "seatModel", seatId: "s1", target: "claude" });
    assert.deepEqual(moved.meeting.seats.map((s) => [s.target, s.name, s.role]), [["claude", "Claude Code", "초안"], ["codex", "Codex 2", "검토"]]);
    fs.writeFileSync(path.join(fakeDir, "mode"), "normal");
    await meetings.meetingAction(pid, { action: "resume" });
    snap = await waitState(pid, "done");
    assert.deepEqual(snap.runs.map((r) => `${r.meta?.seatId}:${r.target}:${r.status}:${r.meta?.seatName}`), ["s1:codex:error:Codex", "s1:claude:done:Claude Code", "s2:codex:done:Codex 2"]);
    const review = calls().at(-1)!.find((a) => a.includes("[단계 작업]")) ?? "";
    assert.match(review, /\(1단계 결과 · Claude Code · 초안\)/);
  });

  it("자리의 도구 바꾸기: 자동으로 붙은 이름만 새 도구 이름으로 바꾸고, 쓸 수 없는 대상은 거절한다", async () => {
    const created = await meetings.createMeeting({
      seats: [{ target: "codex" }, { target: "codex" }, { target: "codex", name: "검토자", role: "꼼꼼히" }],
      facilitator: { type: "seat", seat: { target: "codex" } },
      rounds: 1,
      clientRequestId: rid(),
    });
    const id = created.conversation.id;
    assert.deepEqual(created.meeting.seats.map((s) => s.name), ["Codex", "Codex 2", "검토자"]);
    const names = (m: ChatMeeting) => m.seats.map((s) => `${s.target}:${s.name}`);
    // 자동 이름은 새 도구 이름으로, 다른 자리의 이름은 그대로.
    let res = await meetings.meetingAction(id, { action: "seatModel", seatId: "s1", target: "claude" });
    assert.deepEqual(names(res.meeting), ["claude:Claude Code", "codex:Codex 2", "codex:검토자"]);
    assert.equal(res.meeting.seats[0].model, undefined, "모델을 꼭 고르지 않아도 되는 도구는 모델을 적지 않는다");
    // 직접 적은 이름과 역할은 도구를 바꿔도 그대로.
    res = await meetings.meetingAction(id, { action: "seatModel", seatId: "s3", target: "claude" });
    assert.deepEqual(res.meeting.seats[2], { id: "s3", target: "claude", name: "검토자", role: "꼼꼼히" });
    // 같은 도구가 이미 앉아 있으면 번호가 붙는다. 쉬는 자리의 쉼 표시는 그대로.
    await meetings.meetingAction(id, { action: "seat", seatId: "s2", active: false });
    res = await meetings.meetingAction(id, { action: "seatModel", seatId: "s2", target: "claude" });
    assert.deepEqual(names(res.meeting), ["claude:Claude Code", "claude:Claude Code 2", "claude:검토자"]);
    assert.equal(res.meeting.seats[1].off, true);
    // 같은 도구 안에서 모델만 바꾸면 이름은 그대로.
    res = await meetings.meetingAction(id, { action: "seatModel", seatId: "s2", target: "codex", model: "gpt-6-luna" });
    assert.deepEqual(names(res.meeting), ["claude:Claude Code", "codex:Codex", "claude:검토자"]);
    res = await meetings.meetingAction(id, { action: "seatModel", seatId: "s2", model: "gpt-6.1-terra", effort: "high" });
    assert.deepEqual(res.meeting.seats[1], { id: "s2", target: "codex", model: "gpt-6.1-terra", effort: "high", name: "Codex", off: true });
    // 간사 자리("f")도 바꾼다.
    res = await meetings.meetingAction(id, { action: "seatModel", seatId: "f", target: "agy" });
    assert.equal(res.meeting.facilitator.type, "seat");
    const fac = res.meeting.facilitator.type === "seat" ? res.meeting.facilitator.seat : null;
    assert.deepEqual([fac?.id, fac?.target, fac?.name], ["f", "agy", "Agy"]);

    // 쓸 수 없는 대상·모델은 회의를 만들 때와 같은 글로 거절하고, 자리는 그대로 둔다.
    const before = (await service.getSnapshot(id)).meeting!;
    await assert.rejects(meetings.meetingAction(id, { action: "seatModel", seatId: "s1", target: "codex", model: "없는-모델" }), bad(400, /목록에 없는 모델/));
    await assert.rejects(meetings.meetingAction(id, { action: "seatModel", seatId: "s1", target: "codex", effort: "아주세게" }), (e: unknown) => service.toHttpError(e).status === 400);
    await assert.rejects(meetings.meetingAction(id, { action: "seatModel", seatId: "s1", target: "없는도구" }), (e: unknown) => service.toHttpError(e).status === 400);
    await assert.rejects(meetings.meetingAction(id, { action: "seatModel", seatId: "s1", target: "svc:gone1" }), bad(400, /설정에서 지운 서비스입니다/));
    await assert.rejects(meetings.meetingAction(id, { action: "seatModel", seatId: "s9", target: "codex" }), bad(400, "자리를 다시 골라 주세요."));
    await assert.rejects(meetings.meetingAction(id, { action: "seatModel", target: "codex" }), bad(400, "자리를 다시 골라 주세요."));
    const settingsService = await import("../src/lib/chat/settingsService.ts");
    await settingsService.updateSettings({ tools: { agy: { enabled: false } } });
    try {
      await assert.rejects(meetings.meetingAction(id, { action: "seatModel", seatId: "s1", target: "agy" }), bad(400, "Agy: 설정에서 꺼 둔 도구입니다"));
      // 꺼 둔 도구가 앉아 있는 자리(간사)는 다른 도구로 옮길 수 있다.
      res = await meetings.meetingAction(id, { action: "seatModel", seatId: "f", target: "codex" });
      assert.deepEqual(res.meeting.facilitator, { type: "seat", seat: { id: "f", target: "codex", name: "Codex" } });
      await meetings.meetingAction(id, { action: "seatModel", seatId: "f", target: "claude" });
    } finally {
      await settingsService.updateSettings({ tools: { agy: { enabled: true } } });
    }
    const after = (await service.getSnapshot(id)).meeting!;
    assert.deepEqual(after.seats, before.seats);
    // 사용자 간사·간사 없는 회의에는 간사 자리가 없다.
    const open = await meetings.createMeeting({ seats: [{ target: "codex" }, { target: "codex" }], clientRequestId: rid() });
    await assert.rejects(meetings.meetingAction(open.conversation.id, { action: "seatModel", seatId: "f", target: "codex" }), bad(400, "자리를 다시 골라 주세요."));
  });

  // 타이머의 회의 훅을 꺼 두면 조회(getSnapshot)가 실행만 done 으로 만들고 계획은 그대로 남는다. 시간에 기대지 않는다.
  const pauseMeetingTick = () => runner.registerTickHook("meeting", () => {});
  const resumeMeetingTick = () => runner.registerTickHook("meeting", service.advanceMeetings);
  const storedPlan = (id: string) => db.getMeetingPlan(db.chatDb(), id)!;
  /** count 번째까지의 실행이 모두 끝났고(done) 계획에는 아직 반영되지 않은 상태가 될 때까지. */
  const waitUnreflected = (id: string, count: number) => waitState(id, (_m, s) => s.runs.length === count && s.runs.every((r) => r.status === "done"));
  const doneSpeeches = (snap: ChatSnapshot) => speakers(snap).filter((line) => line.endsWith(":speak:done"));
  const twoCodex = [{ target: "codex" as const }, { target: "codex" as const }];

  it("경합: 발언이 끝난 직후·계획에 반영되기 전에 멈추면, 끝난 발언은 지나간 것으로 남고 이어서가 그 자리를 다시 돌리지 않는다", async () => {
    pauseMeetingTick();
    try {
      const created = await meetings.createMeeting({ topic: "주제", seats: twoCodex, facilitator: { type: "none" }, rounds: 1, clientRequestId: rid() });
      const id = created.conversation.id;
      let snap = await waitUnreflected(id, 1);
      // 실행은 끝났지만 계획은 아직 s1 이 말하는 중으로 적혀 있다.
      assert.equal(storedPlan(id).pending?.runId, snap.runs[0].id);
      assert.deepEqual(passedSeatIds(storedPlan(id)), []);
      const stopped = await meetings.meetingAction(id, { action: "stop" });
      assert.equal(stopped.meeting.state, "stopped");
      assert.deepEqual(passedSeatIds(storedPlan(id)), ["s1"]);
      assert.deepEqual(stopped.meeting.next, { round: 1, seatId: "s2", part: "speak" });
      resumeMeetingTick();
      await meetings.meetingAction(id, { action: "resume" });
      snap = await waitState(id, "done");
      assert.deepEqual(speakers(snap), ["1:s1:speak:done", "1:s2:speak:done"]);
      assert.equal(calls().length, 2);
    } finally {
      resumeMeetingTick();
    }
  });

  it("경합: 간사의 정리가 끝난 직후·반영 전에 멈춰도, 이어서가 간사에게 같은 바퀴를 다시 맡기지 않는다. 마지막 발언이 끝난 뒤의 멈춤은 끝난 회의를 멈춤으로 바꾸지 않는다", async () => {
    pauseMeetingTick();
    try {
      const created = await meetings.createMeeting({ topic: "주제", seats: twoCodex, facilitator: { type: "seat", seat: { target: "codex", name: "간사" } }, rounds: 2, clientRequestId: rid() });
      const id = created.conversation.id;
      await waitUnreflected(id, 1);
      service.advanceMeeting(id);
      await waitUnreflected(id, 2);
      service.advanceMeeting(id);
      let snap = await waitUnreflected(id, 3);
      assert.deepEqual(speakers(snap), ["1:s1:speak:done", "1:s2:speak:done", "1:f:facilitate:done"]);
      assert.equal(storedPlan(id).pending?.runId, snap.runs[2].id);
      const stopped = await meetings.meetingAction(id, { action: "stop" });
      assert.equal(stopped.meeting.state, "stopped");
      assert.deepEqual(stopped.meeting.next, { round: 2, seatId: "s1", part: "speak" });
      resumeMeetingTick();
      await meetings.meetingAction(id, { action: "resume" });
      snap = await waitState(id, "done");
      assert.deepEqual(speakers(snap), ["1:s1:speak:done", "1:s2:speak:done", "1:f:facilitate:done", "2:s1:speak:done", "2:s2:speak:done", "2:f:conclude:done"]);
      assert.equal(calls().length, 6);

      // 마지막 발언이 끝났고 계획만 모르는 상태에서 멈춤: 회의는 끝난 것이다.
      pauseMeetingTick();
      const last = await meetings.createMeeting({ topic: "한 바퀴", seats: twoCodex, facilitator: { type: "none" }, rounds: 1, clientRequestId: rid() });
      await waitUnreflected(last.conversation.id, 1);
      service.advanceMeeting(last.conversation.id);
      await waitUnreflected(last.conversation.id, 2);
      assert.equal(storedPlan(last.conversation.id).state, "running");
      const ended = await meetings.meetingAction(last.conversation.id, { action: "stop" });
      assert.equal(ended.meeting.state, "done");
      assert.equal(ended.meeting.note, undefined);
    } finally {
      resumeMeetingTick();
    }
  });

  it("경합: 순서 바꾸기·모델 바꾸기·쉼·글 보내기가 끝난 발언의 반영보다 먼저 와도 그 자리는 한 번만 말한다", async () => {
    const ops: Record<string, (id: string) => Promise<unknown>> = {
      reorder: (id) => meetings.meetingAction(id, { action: "reorder", seatIds: ["s2", "s1"] }),
      seatModel: (id) => meetings.meetingAction(id, { action: "seatModel", seatId: "s1", target: "codex", model: "gpt-6-luna" }),
      seat: (id) => meetings.meetingAction(id, { action: "seat", seatId: "s1", active: false }),
      remark: (id) => meetings.meetingAction(id, { action: "remark", text: "한 가지 더", clientRequestId: rid() }),
    };
    ops.speak = (id) => meetings.meetingAction(id, { action: "speak", mode: "parallel" });
    for (const [name, op] of Object.entries(ops)) {
      const before = calls().length;
      pauseMeetingTick();
      try {
        const created = await meetings.createMeeting({ topic: `주제 ${name}`, seats: twoCodex, facilitator: { type: "none" }, rounds: 1, clientRequestId: rid() });
        const id = created.conversation.id;
        await waitUnreflected(id, 1);
        assert.deepEqual(passedSeatIds(storedPlan(id)), [], name);
        await op(id);
        assert.deepEqual(passedSeatIds(storedPlan(id)), ["s1"], name);
        resumeMeetingTick();
        const snap = await waitState(id, "done");
        assert.deepEqual(doneSpeeches(snap), ["1:s1:speak:done", "1:s2:speak:done"], name);
        assert.equal(calls().length - before, 2, name);
      } finally {
        resumeMeetingTick();
      }
    }
  });

  /** 끝난 발언을 반영하지 않고 멈춘 계획으로 바꿔 쓴다(고치기 전의 멈춤이 하던 일). */
  const forgetAndStop = (id: string, change: (plan: StoredMeeting) => StoredMeeting = (plan) => plan) => {
    db.tx((handle) => {
      const next: StoredMeeting = { ...change(storedPlan(id)), state: "stopped" };
      delete next.pending;
      delete next.pendings;
      delete next.failed;
      service.writeMeeting(handle, id, next);
    });
  };

  it("방어: 계획이 끝난 발언을 잊은 채 멈춰 있어도(옛 멈춤이 남긴 상태), 이어서는 이번 바퀴에 끝난 발언이 있는 자리를 다시 돌리지 않는다 — 지금 계획·옛 계획", async () => {
    pauseMeetingTick();
    try {
      // s1 이 끝났는데 계획은 모른다.
      let created = await meetings.createMeeting({ topic: "차례로", seats: twoCodex, facilitator: { type: "none" }, rounds: 1, clientRequestId: rid() });
      let id = created.conversation.id;
      await waitUnreflected(id, 1);
      forgetAndStop(id);
      assert.deepEqual(passedSeatIds(storedPlan(id)), []);
      resumeMeetingTick();
      await meetings.meetingAction(id, { action: "resume" });
      let snap = await waitState(id, "done");
      assert.deepEqual(speakers(snap), ["1:s1:speak:done", "1:s2:speak:done"]);

      // 옛 계획(passed 없이 자리 번호만): 같은 상황.
      pauseMeetingTick();
      created = await meetings.createMeeting({ topic: "옛 계획", seats: twoCodex, facilitator: { type: "none" }, rounds: 2, clientRequestId: rid() });
      id = created.conversation.id;
      await waitUnreflected(id, 1);
      forgetAndStop(id, (plan) => {
        const { passed: _passed, roundPlan: _roundPlan, speak: _speak, ...old } = plan;
        void _passed;
        void _roundPlan;
        void _speak;
        return { ...old, cursor: { round: 1, index: 0 } };
      });
      assert.equal(storedPlan(id).passed, undefined);
      resumeMeetingTick();
      await meetings.meetingAction(id, { action: "resume" });
      snap = await waitState(id, "done");
      assert.deepEqual(speakers(snap), ["1:s1:speak:done", "1:s2:speak:done", "2:s1:speak:done", "2:s2:speak:done"]);

      // 동시에: 두 자리가 모두 끝났는데 계획은 모른다 — 이어서는 아무도 다시 부르지 않고 끝난다.
      pauseMeetingTick();
      const before = calls().length;
      const open = await meetings.createMeeting({ seats: twoCodex, clientRequestId: rid() });
      id = open.conversation.id;
      await meetings.meetingAction(id, { action: "remark", text: "동시에", speak: "parallel", clientRequestId: rid() });
      await waitUnreflected(id, 2);
      assert.equal(storedPlan(id).pendings?.length, 2);
      forgetAndStop(id);
      resumeMeetingTick();
      await meetings.meetingAction(id, { action: "resume" });
      snap = await waitState(id, "done");
      assert.deepEqual(speakers(snap), ["1:s1:speak:done", "1:s2:speak:done"]);
      assert.equal(calls().length - before, 2);
    } finally {
      resumeMeetingTick();
    }
  });

  /** 요청문(가짜 CLI 가 받은 인자 가운데 회의 요청문) 전부, 호출 순서대로. */
  const prompts = () => calls().map((args) => args.find((a) => a.includes("[회의]")) ?? "");
  const setMode = (mode: string) => fs.writeFileSync(path.join(fakeDir, "mode"), mode);
  const mixed = [{ target: "codex" as const, name: "가" }, { target: "claude" as const, name: "나" }, { target: "codex" as const, name: "다" }];
  const hasPid = (runId: string) => db.getRun(db.chatDb(), runId)!.pid !== null;

  it("동시 차례: 켜진 자리가 한꺼번에 시작하고, 서로의 이번 답은 요청문에 없으며, 발언록은 자리 순서다", async () => {
    setMode("hold-codex");
    const opened = await meetings.createMeeting({ seats: mixed, speak: "parallel", clientRequestId: rid() });
    const id = opened.conversation.id;
    assert.equal(opened.meeting.speak, "parallel");
    await meetings.meetingAction(id, { action: "remark", text: "설 연휴 여행지", clientRequestId: rid() });
    // 세 자리가 함께 시작한다. 나(claude)는 바로 끝나고 가·다(codex)는 기다린다.
    let snap = await waitState(id, (m, s) => s.runs.length === 3 && m.speaking?.length === 2 && s.runs.filter((r) => r.status === "running").every((r) => hasPid(r.id)));
    assert.deepEqual(speakers(snap), ["1:s1:speak:running", "1:s2:speak:done", "1:s3:speak:running"]);
    assert.deepEqual(snap.runs.map((r) => `${r.meta?.parallel}:${r.meta?.slot}`), ["true:0", "true:1", "true:2"]);
    assert.deepEqual([snap.meeting!.speaking, snap.meeting!.spoken, snap.meeting!.next], [["s1", "s3"], ["s2"], { round: 1, seatId: "s1", part: "speak" }]);
    assert.equal((await status.getAppStatus()).running.filter((r) => r.conversationId === id).length, 2);
    release();
    snap = await waitState(id, "done");
    assert.deepEqual(speakers(snap), ["1:s1:speak:done", "1:s2:speak:done", "1:s3:speak:done"]);
    assert.equal(snap.meeting!.speaking, undefined);
    const first = prompts();
    assert.equal(first.length, 3);
    for (const prompt of first) {
      assert.match(prompt, /서로의 이번 답은 보지 못합니다/);
      assert.doesNotMatch(prompt, /지금까지의 발언|\(1바퀴 · /);
    }
    // 다음 차례를 차례로 돌리면, 앞 차례의 답이 끝난 순서가 아니라 자리 순서로 발언록에 들어간다.
    const res = await meetings.meetingAction(id, { action: "remark", text: "비용은", speak: "sequential", clientRequestId: rid() });
    assert.equal(res.meeting.speak, undefined);
    snap = await waitState(id, "done");
    assert.deepEqual(snap.runs.slice(3).map((r) => r.meta?.parallel), [undefined, undefined, undefined]);
    const later = prompts()[3];
    const at = ["(1바퀴 · 가)", "(1바퀴 · 나)", "(1바퀴 · 다)"].map((label) => later.indexOf(label));
    assert.ok(at[0] >= 0 && at[0] < at[1] && at[1] < at[2], JSON.stringify(at));
    assert.doesNotMatch(later, /동시에 답하고/);
  });

  it("동시 차례: 일부 자리만 실패하면 나머지는 끝까지 가고 오류로 멈춘다. 이어서는 실패한 자리만 다시 돌린다", async () => {
    setMode("fail-claude");
    const created = await meetings.createMeeting({ topic: "주제", seats: mixed, facilitator: { type: "none" }, rounds: 1, speak: "parallel", clientRequestId: rid() });
    const id = created.conversation.id;
    let snap = await waitState(id, "error");
    assert.deepEqual(speakers(snap), ["1:s1:speak:done", "1:s2:speak:error", "1:s3:speak:done"]);
    assert.match(snap.meeting!.note ?? "", /^나: /);
    assert.deepEqual(snap.meeting!.next, { round: 1, seatId: "s2", part: "speak" });
    assert.deepEqual([storedPlan(id).pendings, storedPlan(id).failed], [undefined, undefined]);
    setMode("normal");
    await meetings.meetingAction(id, { action: "resume" });
    snap = await waitState(id, "done");
    assert.deepEqual(speakers(snap), ["1:s1:speak:done", "1:s2:speak:error", "1:s3:speak:done", "1:s2:speak:done"]);
    assert.deepEqual([snap.runs[3].meta?.parallel, snap.runs[3].meta?.slot], [true, 1]);
    assert.equal(calls().length, 4);
    // 다시 도는 자리도 같은 차례의 다른 답은 보지 못한다.
    assert.doesNotMatch(prompts()[3], /\(1바퀴 · /);
    assert.match(prompts()[3], /서로의 이번 답은 보지 못합니다/);
  });

  it("동시 차례: 멈춤은 도는 답을 모두 멈춘다. 이미 끝난 자리는 남고, 이어서는 멈춘 자리만 다시 돌린다", async () => {
    setMode("hold-codex");
    const created = await meetings.createMeeting({ topic: "주제", seats: mixed, facilitator: { type: "none" }, rounds: 1, speak: "parallel", clientRequestId: rid() });
    const id = created.conversation.id;
    await waitState(id, (m, s) => s.runs.length === 3 && m.speaking?.length === 2 && s.runs.filter((r) => r.status === "running").every((r) => hasPid(r.id)));
    const stopped = await meetings.meetingAction(id, { action: "stop" });
    assert.equal(stopped.meeting.state, "stopped");
    let snap = await service.getSnapshot(id);
    assert.deepEqual(speakers(snap), ["1:s1:speak:interrupted", "1:s2:speak:done", "1:s3:speak:interrupted"]);
    assert.equal(snap.conversation.running, false);
    assert.deepEqual(passedSeatIds(storedPlan(id)), ["s2"]);
    setMode("normal");
    await meetings.meetingAction(id, { action: "resume" });
    snap = await waitState(id, "done");
    assert.deepEqual(speakers(snap).slice(3), ["1:s1:speak:done", "1:s3:speak:done"]);
    assert.equal(calls().length, 5);
  });

  it("발언 방식 바꾸기: 지금 도는 차례는 그대로 끝나고 다음에 시작하는 차례부터 바뀐다. 단계 진행은 받지 않는다", async () => {
    setMode("hold");
    const opened = await meetings.createMeeting({ seats: twoCodex, clientRequestId: rid() });
    const id = opened.conversation.id;
    assert.equal(opened.meeting.speak, undefined);
    await meetings.meetingAction(id, { action: "remark", text: "주제", clientRequestId: rid() });
    await waitState(id, (_m, s) => s.runs.length === 1 && hasPid(s.runs[0].id));
    const changed = await meetings.meetingAction(id, { action: "speak", mode: "parallel" });
    assert.equal(changed.meeting.speak, "parallel");
    assert.equal(changed.meeting.state, "running");
    release();
    let snap = await waitState(id, "done");
    // 차례로 시작한 차례는 차례로 끝난다.
    assert.deepEqual(snap.runs.map((r) => r.meta?.parallel), [undefined, undefined]);
    assert.match(prompts()[1], /\(1바퀴 · Codex\)/);
    await meetings.meetingAction(id, { action: "more" });
    snap = await waitState(id, "done");
    assert.deepEqual(snap.runs.slice(2).map((r) => `${r.meta?.round}:${r.meta?.parallel}:${r.meta?.slot}`), ["2:true:0", "2:true:1"]);
    const back = await meetings.meetingAction(id, { action: "speak", mode: "sequential" });
    assert.equal(back.meeting.speak, undefined);
    assert.equal(storedPlan(id).speak, undefined);
    await assert.rejects(meetings.meetingAction(id, { action: "speak", mode: "함께" }), bad(400, /발언 방식/));
    await assert.rejects(meetings.meetingAction(id, { action: "speak" }), bad(400, /발언 방식/));
    await assert.rejects(meetings.createMeeting({ seats: twoCodex, speak: "both", clientRequestId: rid() }), bad(400, /발언 방식/));
    const pipe = await meetings.createMeeting({ mode: "pipeline", seats: [{ target: "codex", role: "초안" }, { target: "codex", role: "검토" }], speak: "parallel", clientRequestId: rid() });
    assert.equal(pipe.meeting.speak, undefined);
    await assert.rejects(meetings.meetingAction(pipe.conversation.id, { action: "speak", mode: "parallel" }), bad(400, /단계 순서대로만/));
  });

  /** 실행 중이고 프로세스가 뜬 발언 수가 count 가 될 때까지. */
  const waitLive = (id: string, count: number) => waitState(id, (_m, s) => s.runs.filter((r) => r.status === "running" && hasPid(r.id)).length === count);
  /** 자동 회의에서 간사가 낼 답을 순서대로 준비한다(k 번째 결정 요청의 답). */
  const decide = (k: number, body: string, decision?: Record<string, unknown>) => {
    const text = decision ? `${body}\n\n\`\`\`json\n${JSON.stringify(decision)}\n\`\`\`` : body;
    const lines = [{ type: "thread.started", thread_id: `d-${k}` }, { type: "turn.started" }, { type: "item.completed", item: { id: "i", type: "agent_message", text } }, { type: "turn.completed", usage: { input_tokens: 10, output_tokens: 2 } }];
    fs.writeFileSync(path.join(fakeDir, `decide-${k}.jsonl`), `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
    fs.writeFileSync(path.join(fakeDir, `decide-${k}.txt`), text);
  };
  /** 가짜 CLI 가 n 번째 호출을 기록할 때까지(프로세스가 뜬 직후에는 아직 적지 않았을 수 있다). */
  const waitCalls = async (n: number) => {
    const start = Date.now();
    while (calls().length < n) {
      if (Date.now() - start > 10_000) throw new Error(`timeout: 호출 ${calls().length}/${n}`);
      await sleep(20);
    }
  };
  const decisions = () => Number(fs.existsSync(path.join(fakeDir, "dcount")) ? fs.readFileSync(path.join(fakeDir, "dcount"), "utf8") : 0);
  it("팀장 릴레이는 미참석자 배정과 파일 없는 완료를 차단하고 검토 반려 시 한 번만 보완한다", async () => {
    const { beginTeam, finishTeam } = await import("../src/lib/chat/teamRelay.ts");
    const opened = await meetings.createMeeting({
      seats: [{ target: "codex" }, { target: "codex" }],
      facilitator: { type: "seat", seat: { target: "codex" } },
      auto: { goal: "개발", execute: true }, clientRequestId: rid(),
    });
    const plan = beginTeam(db.getMeetingPlan(db.chatDb(), opened.conversation.id)!, "결정");
    const file = { name: "app.html", path: "app.html", size: 10, mtime: 1 };
    const result = (body: unknown, written = false) => ({
      id: rid(), status: "done" as const, text: JSON.stringify(body),
      meta: { seatId: "s1", seatName: "개발", part: "speak" as const, round: 1, files: written ? [file] : [] },
    });
    const assign = (seatId: string) => finishTeam(plan, result({ steps: [
      { seatId, task: "개발", produce: true }, { seatId: "s2", task: "검토", produce: false },
    ] }), []);
    assert.equal(assign("other").state, "error");
    const start = assign("s1");
    assert.equal(finishTeam(start, result("file claimed"), []).state, "error");
    const check = finishTeam(finishTeam(start, result("built", true), [file]), result("checked"), [file]);
    const valid = result({ approved: true, evidence: "tested", files: [file.path] });
    assert.equal(finishTeam(check, valid, []).state, "error");
    assert.equal(finishTeam(check, valid, [file]).state, "done");
    const reject = result({ approved: false, evidence: "fix" });
    const repair = finishTeam(check, reject, [file]);
    assert.equal(repair.team?.phase, "work");
    const retry = finishTeam(repair, result("fixed", true), [file]);
    assert.equal(finishTeam(retry, reject, [file]).state, "error");
  });

  it("첨부 50개 밖 최종 파일은 해당 단계의 실제 변경 기록과 지시로 대조한다", async () => {
    const { beginTeam, finishTeam } = await import("../src/lib/chat/teamRelay.ts");
    const opened = await meetings.createMeeting({
      seats: [{ target: "codex" }, { target: "claude" }],
      facilitator: { type: "seat", seat: { target: "codex" } },
      auto: { goal: "제작", execute: true }, clientRequestId: rid(),
    });
    const start = beginTeam(db.getMeetingPlan(db.chatDb(), opened.conversation.id)!, "제작");
    const preview = Array.from({ length: 50 }, (_, i) => ({
      name: i + ".png", path: i + ".png", size: 12, mtime: 1030,
    }));
    const script = { name: "script.txt", path: "script.txt", size: 23, mtime: 1080 };
    const run = { id: rid(), status: "done" as const, text: "완료",
      startedAt: new Date(1000).toISOString(), finishedAt: new Date(1100).toISOString(),
      meta: { phase: "work" as const, stepNumber: 1, round: 0, part: "speak" as const, seatId: "s1", seatName: "제작", files: preview },
      runtime: { workFiles: {} } };
    const check = { ...start, team: { ...start.team!, phase: "review" as const, index: 1, steps: [
      { seatId: "s1", name: "제작", task: "script.txt 작성", produce: true, runId: run.id, written: preview.map(f => f.path) },
    ] } };
    const approval = { id: rid(), status: "done" as const, text: JSON.stringify({ approved: true, evidence: "검수", files: [script.path] }) };
    assert.equal(finishTeam(check, approval, [script]).state, "error");
    const { verifiedStepOutputs } = await import("../src/lib/chat/workFiles.ts");
    const ok = finishTeam(check, approval, [script], (step, n, missing) => verifiedStepOutputs(run, step, n, missing));
    assert.equal(ok.state, "done");
    assert.equal(ok.team!.steps[0].written!.length, 51);
    const step = check.team.steps[0];
    assert.deepEqual(verifiedStepOutputs(run, step, 1, [{ ...script, mtime: 999 }]), []);
    assert.deepEqual(verifiedStepOutputs({ ...run, status: "error" }, step, 1, [script]), []);
    assert.deepEqual(verifiedStepOutputs({ ...run, runtime: { workFiles: { "script.txt": "23:1080" } } }, step, 1, [script]), []);
    assert.deepEqual(verifiedStepOutputs(run, step, 2, [script]), []);
  });

  it("검수 보고서를 쓴 모델 대신 보완할 파일의 제작자에게 돌려주고 중복 간사도 쉰다", async () => {
    const { beginTeam, finishTeam, recoverAgent } = await import("../src/lib/chat/teamRelay.ts");
    const opened = await meetings.createMeeting({
      seats: [{ target: "codex" }, { target: "claude" }],
      facilitator: { type: "seat", seat: { target: "codex" } },
      auto: { goal: "제작", execute: true }, clientRequestId: rid(),
    });
    const plan = beginTeam(db.getMeetingPlan(db.chatDb(), opened.conversation.id)!, "제작 결정");
    const run = (data: unknown) => ({ id: rid(), status: "done" as const, text: JSON.stringify(data) });
    const work = finishTeam(plan, run({ steps: [
      { seatId: "s1", task: "영상", produce: true }, { seatId: "s2", task: "검수", produce: true },
    ] }), []);
    const files = ["final/video.mp4", "report.md"].map(path => ({ path, name: path, size: 1, mtime: 1 }));
    const review = files.reduce((state, file, i) => finishTeam(state, { ...run("ok"),
      meta: { seatId: state.seats[i].id, seatName: "담당", part: "speak", round: 0, files: [file] },
    }, files), work);
    const reject = (fixFile: string) => finishTeam(review, run({ approved: false, evidence: "보완", fixFile }), files);
    const fix = reject(files[0].path);
    assert.equal(fix.team!.steps[2].seatId, "s1");
    assert.match(fix.team!.steps[2].task, /final\/video.mp4/);
    assert.equal(reject("other.mp4").state, "error");
    const next = recoverAgent(fix, fix.seats[0], "token limit", { ...run("partial"), status: "error" });
    assert.equal(next.seats[0].off, true);
    assert.equal(next.facilitator.type === "seat" && next.facilitator.seat.target, "claude");
    assert.equal(next.team?.phase, "reassign");
    const resumed = finishTeam(next, run({ seatId: "s2", reason: "대행" }), files);
    assert.equal(resumed.team!.index, 2);
    assert.equal(resumed.team!.steps[2].seatId, "s2");
    assert.deepEqual(resumed.team!.steps.slice(0, 2), review.team!.steps);
  });

  it("팀장은 결정이 부족하면 멈추고 보충 지시를 받으면 배정부터 계속한다", async () => {
    setMode("team");
    decide(1, "안건 선택", { next: "continue", mode: "sequential", speakers: ["s1", "s2"] });
    decide(5, JSON.stringify({ blocked: "필요한 형식을 알려 주세요." }));
    const opened = await meetings.createMeeting({
      seats: [{ target: "codex" }, { target: "codex" }],
      facilitator: { type: "seat", seat: { target: "codex" } },
      auto: { goal: "완성", maxRounds: 1, execute: true }, clientRequestId: rid(),
    });
    const id = opened.conversation.id;
    await meetings.meetingAction(id, { action: "remark", text: "주제 선정과 실행", clientRequestId: rid() });
    const blocked = await waitState(id, "error");
    assert.match(blocked.meeting!.note!, /필요한 형식/);
    assert.equal(calls().length, 5);
    assert.match(calls()[1].join(" "), /다음 릴레이 단계/);
    assert.match(calls()[3].join(" "), /최종 산출물·검증 기준/);
    await meetings.meetingAction(id, { action: "remark", text: "HTML로 만들어", clientRequestId: rid() });
    await waitCalls(6);
    assert.match(calls()[5].join(" "), /HTML로 만들어/);
    assert.equal((await service.getSnapshot(id)).meeting?.team?.phase, "plan");
    await meetings.meetingAction(id, { action: "stop" });
  });

  it("팀장 릴레이: 회의 → 배정 → 제작 파일 → 검토 → 팀장 확인, 재지시는 새 회의", async () => {
    setMode("team");
    decide(1, "안건 선택", { next: "continue", mode: "sequential", speakers: ["s1", "s2"] });
    decide(5, JSON.stringify({ steps: [
      { seatId: "s2", task: "선정된 안건 제작", produce: true },
      { seatId: "s1", task: "결과 파일 검토", produce: false },
    ] }));
    decide(8, JSON.stringify({ approved: true, evidence: "검사 기록", files: ["result.txt"] }));
    const opened = await meetings.createMeeting({
      seats: [{ target: "codex", name: "기획" }, { target: "codex", name: "개발" }],
      facilitator: { type: "seat", seat: { target: "codex", name: "팀장" } },
      auto: { goal: "파일 완성", maxRounds: 1, execute: true },
      clientRequestId: rid(),
    });
    const id = opened.conversation.id;
    await meetings.meetingAction(id, { action: "remark", text: "주제 선정과 실행", clientRequestId: rid() });
    await waitCalls(6);
    assert.equal((await service.getSnapshot(id)).meeting?.team?.phase, "work");
    fs.writeFileSync(path.join(opened.meeting.workDir!, "result.txt"), "test output");
    fs.writeFileSync(path.join(fakeDir, "go"), "");
    const snap = await waitState(id, "done");
    assert.deepEqual(snap.runs.slice(4).map(r => [r.meta?.seatId, r.meta?.phase]), [["f", "plan"], ["s2", "work"], ["s1", "work"], ["f", "review"]]);
    assert.equal(snap.meeting?.team?.phase, "done");
    // An upgrade can validate an already accepted review after the old preview limit stopped it.
    const prior = db.getMeetingPlan(db.chatDb(), id)!;
    const before = calls().length;
    db.tx(d => db.saveMeetingPlan(d, id, { ...prior, state: "error", team: {
      ...prior.team!, phase: "review", files: undefined, evidence: undefined,
    } }));
    await meetings.meetingAction(id, { action: "resume" });
    const rechecked = await waitState(id, "done");
    assert.equal(calls().length, before);
    assert.deepEqual(rechecked.meeting?.team?.files, ["result.txt"]);
    assert.deepEqual(snap.meeting?.team?.files, ["result.txt"]);
    assert.match(calls()[6].join(" "), /result.txt/);
    assert.match(calls()[7].join(" "), /검토/);
    await meetings.meetingAction(id, { action: "remark", text: "다음 질문", facilitatorOnly: true, clientRequestId: rid() });
    const next = await waitState(id, "done");
    assert.equal(next.meeting?.team, undefined);
    assert.equal(next.runs.length, 9);
  });

  it("중간 개입은 실행 중인 답을 끊고 같은 자리로 돌아간다. 대기 글은 먼저 읽지 않는다", async () => {
    setMode("hold");
    const { conversation: { id } } = await meetings.createMeeting({
      seats: [{ target: "codex" }, { target: "codex" }], clientRequestId: rid(),
    });
    await meetings.meetingAction(id, { action: "seat", seatId: "s2", active: false });
    const send = (text: string, interrupt = false, clientRequestId = rid()) =>
      meetings.meetingAction(id, { action: "remark", text, clientRequestId, interrupt });
    await send("처음 질문");
    await waitCalls(1);
    await send("따로 묻기");
    const key = rid();
    await send("기준을 바꿔", true, key);
    await send("기준을 바꿔", true, key);
    await waitCalls(2);
    const changed = await waitLive(id, 1);
    assert.deepEqual(speakers(changed), ["1:s1:speak:interrupted", "1:s1:speak:running"]);
    assert.equal(changed.runs[1].turnId, changed.turns[2].id);
    assert.deepEqual(changed.meeting?.waitingTurns, [2]);
    assert.deepEqual(changed.meeting?.revisionTurns, [3]);
    assert.match(prompts()[1], /기준을 바꿔/);
    assert.doesNotMatch(prompts()[1], /따로 묻기/);
    await meetings.meetingAction(id, { action: "stop" });
    release();
    await meetings.meetingAction(id, { action: "resume" });
    const snap = await waitState(id, "done");
    assert.deepEqual(snap.runs.filter(r => r.status === "done").map(r => r.turnId), [snap.turns[2].id, snap.turns[1].id]);
    assert.equal(snap.meeting?.seats[1].off, true);
    assert.match(prompts().at(-1)!, /따로 묻기/);
    assert.equal(snap.meeting?.waitingTurns, undefined);
  });

  it("동시 개입은 완료된 자리를 다시 부르지 않는다", async () => {
    setMode("hold-codex");
    const { conversation: { id } } = await meetings.createMeeting({
      seats: [{ target: "codex" }, { target: "claude" }, { target: "codex" }], speak: "parallel", clientRequestId: rid(),
    });
    await meetings.meetingAction(id, { action: "remark", text: "동시 질문", clientRequestId: rid() });
    await waitState(id, (_m, s) => s.runs.length === 3 && s.runs[1].status === "done");
    await waitCalls(3);
    await meetings.meetingAction(id, { action: "remark", text: "추가 조건", interrupt: true, clientRequestId: rid() });
    await waitCalls(5);
    release();
    const snap = await waitState(id, "done");
    assert.equal(snap.runs.length, 5);
    assert.equal(snap.runs.filter(r => r.status === "interrupted").length, 2);
    assert.deepEqual(snap.runs.filter(r => r.turnId === snap.turns[1].id).map(r => r.meta?.seatId).sort(), ["s1", "s3"]);
    for (const prompt of prompts().slice(-2)) assert.match(prompt, /추가 조건/);
  });

  const go = (name: string) => fs.writeFileSync(path.join(fakeDir, name), "");
  const stepTexts = (run: ChatSnapshot["runs"][number]) => run.steps.map((step) => step.text).join(" ");

  it("자동 회의: 간사가 열고, 바퀴마다 다음을 정해 손대지 않아도 결론까지 간다. 새 지시도 간사가 먼저 역할을 정한다", async () => {
    decide(1, "쟁점은 비용입니다.", { next: "continue", mode: "parallel", speakers: [], issue: "첫 달 비용" });
    decide(2, "비용은 모였습니다.", { next: "continue", mode: "sequential", speakers: ["개발", "없는 자리"], issue: "중단 기준" });
    decide(3, "충분합니다.", { next: "conclude" });
    const opened = await meetings.createMeeting({
      seats: [{ target: "codex", name: "기획" }, { target: "codex", name: "개발" }],
      facilitator: { type: "seat", seat: { target: "codex", name: "간사" } },
      auto: { goal: "출시 여부를 정한다", rules: "숫자로 말한다" },
      clientRequestId: rid(),
    });
    const id = opened.conversation.id;
    assert.deepEqual(opened.meeting.auto, { goal: "출시 여부를 정한다", rules: "숫자로 말한다", maxRounds: 5, on: true });
    assert.equal(opened.meeting.rounds, 5);
    assert.equal(opened.meeting.open, undefined);
    assert.equal(opened.meeting.state, "ready");
    assert.equal(opened.conversation.concluded, undefined);
    await meetings.meetingAction(id, { action: "remark", text: "신제품 출시", clientRequestId: rid() });
    // 자동 회의가 도는 중에는 발언 방식을 바꾸지 않는다(간사가 정한다).
    await assert.rejects(meetings.meetingAction(id, { action: "speak", mode: "parallel" }), bad(409, /간사가 바퀴마다/));
    const snap = await waitState(id, "done");
    assert.deepEqual(speakers(snap), [
      "1:f:open:done", "1:s1:speak:done", "1:s2:speak:done", "1:f:facilitate:done", "2:s2:speak:done", "2:f:facilitate:done", "2:f:conclude:done",
    ]);
    assert.deepEqual(snap.runs.map((r) => `${r.meta?.parallel ?? ""}:${r.meta?.auto ?? ""}`), [":true", "true:", "true:", ":true", ":", ":true", ":"]);
    assert.deepEqual(snap.meeting!.auto, { goal: "출시 여부를 정한다", rules: "숫자로 말한다", maxRounds: 5, on: false, ended: { rounds: 2 } });
    assert.equal(snap.meeting!.rounds, 2);
    assert.equal(snap.conversation.concluded, true);
    assert.equal(service.listConversations().find((c) => c.id === id)?.concluded, true);
    assert.equal(decisions(), 3);
    // 없는 자리를 뺀 사실이 그 간사 발언의 기록에 남는다.
    assert.match(stepTexts(snap.runs[3]), /없거나 쉬는 자리는 뺐습니다: 없는 자리/);
    const sentPrompts = prompts();
    assert.ok(sentPrompts[0].includes(DECISION_MARK) && /목표: 출시 여부를 정한다/.test(sentPrompts[0]) && /회의 규칙:\n숫자로 말한다/.test(sentPrompts[0]));
    // 참석자는 간사의 여는 말을 덩어리 없이(읽을 수 있는 한 줄로) 받고, 이번 바퀴의 쟁점을 받는다.
    assert.match(sentPrompts[1], /\(여는 말 · 간사 간사\) 쟁점은 비용입니다\.\n\(다음: 동시에 · 전원 · 쟁점 첫 달 비용\)/);
    assert.doesNotMatch(sentPrompts[1], /```json|"next"/);
    assert.match(sentPrompts[1], /이번 바퀴의 쟁점: 첫 달 비용/);
    assert.match(sentPrompts[4], /이번 바퀴의 쟁점: 중단 기준/);
    assert.match(sentPrompts[6], /첫 줄에 목표에 답하는 결론을 한 문장으로/);
    // 새 지시에서는 이전의 발언 대상과 방식 대신 새로 정한 자리만 부른다.
    decide(4, "기획이 가격을 검토합니다.", { next: "continue", mode: "sequential", speakers: ["기획"], issue: "가격" });
    decide(5, "완료", { next: "conclude" });
    const res = await meetings.meetingAction(id, { action: "remark", text: "가격도 정해 주세요", clientRequestId: rid(), speak: "parallel" });
    assert.equal(res.meeting.auto?.on, true);
    const again = await waitState(id, "done");
    assert.deepEqual(speakers(again).slice(7), ["3:f:open:done", "3:s1:speak:done", "3:f:facilitate:done", "3:f:conclude:done"]);
    assert.match(prompts()[7], /가격도 정해 주세요/);
    assert.match(prompts()[7], /숫자로 말한다/);
    assert.match(prompts()[7], /새 회의를 열고/);
    assert.equal(decisions(), 5);
    assert.equal(again.conversation.concluded, true);
  });

  it("에이전트 회의 개설과 자리 삭제는 기존 최소 참석자 수를 지킨다", async () => {
    const room = {
      facilitator: { type: "seat", seat: { target: "codex" } },
      auto: { goal: "자료 정리" }, clientRequestId: rid(),
    };
    for (const seats of [[], [{ target: "codex" }]]) {
      await assert.rejects(meetings.createMeeting({ ...room, seats }), bad(400, /참석자는 2~10명/));
    }
    const opened = await meetings.createMeeting({ ...room, seats: [{ target: "codex" }, { target: "codex" }] });
    await assert.rejects(meetings.meetingAction(opened.conversation.id, { action: "removeSeat", seatId: "s1" }), bad(400, /최소 2명/));
    assert.equal(calls().length, 0);
  });

  it("기존 방에서 참석자를 모두 쉬게 하면 지시당 간사만 한 번 호출하고 재전송에도 중복 실행하지 않는다", async () => {
    const opened = await meetings.createMeeting({
      seats: [{ target: "codex" }, { target: "codex" }], facilitator: { type: "seat", seat: { target: "codex" } },
      auto: { goal: "자료 정리" }, clientRequestId: rid(),
    });
    const id = opened.conversation.id;
    for (const seat of opened.meeting.seats) await meetings.meetingAction(id, { action: "seat", seatId: seat.id, active: false });
    const ask = { action: "remark", text: "자료 정리", clientRequestId: rid() };
    await meetings.meetingAction(id, { action: "seat", seatId: "f", active: false });
    await assert.rejects(meetings.meetingAction(id, ask), bad(400, /모두 쉬고/));
    assert.equal(calls().length, 0);
    await meetings.meetingAction(id, { action: "seat", seatId: "f", active: true });
    await meetings.meetingAction(id, ask);
    await waitState(id, "done");
    await meetings.meetingAction(id, ask);
    await meetings.meetingAction(id, { ...ask, text: "정리한 내용에서 제목만 추출", clientRequestId: rid() });
    const snap = await waitState(id, "done");
    assert.deepEqual(speakers(snap), ["1:f:speak:done", "2:f:speak:done"]);
    assert.equal(calls().length, 2);
    assert.equal(decisions(), 0);
    assert.equal(snap.turns.length, 2);
    assert.match(prompts()[1], /당신 한 명/);
    assert.match(prompts()[1], /제목만 추출/);
    assert.doesNotMatch(prompts()[1], /첫 줄에 목표에 답하는 결론/);
  });

  it("간사만 한 번 지시, 참석자 전원 쉼, 간사 쉼, 복귀와 재배분", async () => {
    const { conversation: { id } } = await meetings.createMeeting({
      seats: [{ target: "codex", name: "기획" }, { target: "codex", name: "검토" }],
      facilitator: { type: "seat", seat: { target: "codex" } }, auto: { goal: "준비" }, clientRequestId: rid(),
    });
    const toggle = (seatId: string, active: boolean) => meetings.meetingAction(id, { action: "seat", seatId, active });
    const ask = async (facilitatorOnly = false) => {
      await meetings.meetingAction(id, { action: "remark", text: "요청", facilitatorOnly, clientRequestId: rid() });
      return waitState(id, "done");
    };
    await meetings.meetingAction(id, { action: "writer", seatId: "s2" });
    const one = await ask(true);
    assert.deepEqual(speakers(one), ["1:f:speak:done"]);
    assert.ok(one.meeting!.seats.every((s) => !s.off));
    await toggle("s1", false);
    await toggle("s2", false);
    assert.deepEqual(speakers(await ask()).slice(1), ["2:f:speak:done"]);
    await toggle("f", false);
    await toggle("s1", true);
    await assert.rejects(ask(true), bad(409, /간사를 켠/));
    assert.deepEqual(speakers(await ask()).slice(2), ["3:s1:speak:done"]);
    await toggle("s2", true);
    assert.deepEqual(speakers(await ask()).slice(3), ["4:s1:speak:done", "4:s2:speak:done"]);
    await toggle("s2", false);
    await toggle("f", true);
    decide(1, "기획 검토", { next: "continue", speakers: ["기획"] });
    decide(2, "종료", { next: "conclude" });
    assert.deepEqual(speakers(await ask()).slice(5), ["5:f:open:done", "5:s1:speak:done", "5:f:facilitate:done", "5:f:conclude:done"]);
  });

  it("5/5가 끝난 뒤 재지시하면 1/5부터 간사가 다시 열고 이전 발언은 보존한다", async () => {
    for (let i = 1; i <= 6; ++i) decide(i, "담당 지정", { next: "continue", speakers: ["검토"], mode: "sequential" });
    decide(7, "검토 완료", { next: "conclude" });
    const { conversation: { id } } = await meetings.createMeeting({
      topic: "첫 과제", seats: [{ target: "codex", name: "검토" }, { target: "codex", name: "기획" }],
      facilitator: { type: "seat", seat: { target: "codex" } }, auto: { goal: "점검", maxRounds: 5 }, clientRequestId: rid(),
    });
    const first = await waitState(id, "done");
    assert.equal(first.meeting?.round, 5);
    const follow = await meetings.meetingAction(id, { action: "remark", text: "다음 과제", clientRequestId: rid() });
    assert.equal(follow.meeting.auto?.offset, 5);
    assert.equal(follow.meeting.rounds, 10);
    const again = await waitState(id, "done");
    assert.deepEqual(speakers(again).slice(first.runs.length), ["6:f:open:done", "6:s1:speak:done", "6:f:facilitate:done", "6:f:conclude:done"]);
    assert.deepEqual(speakers(again).slice(0, first.runs.length), speakers(first));
    await meetings.meetingAction(id, { action: "remark", text: "결과 정리", facilitatorOnly: true, clientRequestId: rid() });
    const direct = await waitState(id, "done");
    assert.deepEqual(speakers(direct).slice(again.runs.length), ["7:f:speak:done"]);
    assert.deepEqual(direct.meeting?.seats, first.meeting?.seats);
    assert.match(prompts()[first.runs.length], /다음 과제/);
    assert.match(prompts()[first.runs.length + 2], /지금까지 1바퀴를 돌았고 최대 5바퀴/);
  });

  it("자동 회의: 최대 바퀴에 닿으면 간사에게 묻지 않고 결론을 쓴다. 결정을 읽지 못하면 차례로·전원으로 이어 가고 기록을 남긴다. 입력 확인", async () => {
    decide(1, "결정 없이 글만 씁니다.");
    decide(2, "더 봅시다.", { next: "continue", mode: "parallel", speakers: [], issue: "남은 쟁점" });
    const created = await meetings.createMeeting({
      topic: "신제품 출시",
      seats: [{ target: "codex", name: "기획" }, { target: "codex", name: "개발" }],
      facilitator: { type: "seat", seat: { target: "codex", name: "간사" } },
      auto: { goal: "출시 여부를 정한다", maxRounds: 2 },
      rounds: 9,
      speak: "parallel",
      clientRequestId: rid(),
    });
    const id = created.conversation.id;
    assert.equal(created.meeting.rounds, 2);
    const snap = await waitState(id, "done");
    // 여는 말의 결정을 읽지 못했다: 1바퀴는 차례로·전원. 2바퀴는 간사가 정한 대로 동시에. 2바퀴(최대) 뒤에는 결정 없이 결론.
    assert.deepEqual(speakers(snap), ["1:f:open:done", "1:s1:speak:done", "1:s2:speak:done", "1:f:facilitate:done", "2:s1:speak:done", "2:s2:speak:done", "2:f:conclude:done"]);
    assert.deepEqual(snap.runs.map((r) => r.meta?.parallel ?? false), [false, false, false, false, true, true, false]);
    assert.equal(decisions(), 2);
    assert.match(stepTexts(snap.runs[0]), /결정을 읽지 못해 차례로, 켜진 자리 전부로 이어 갑니다/);
    assert.equal(snap.meeting!.auto?.ended?.rounds, 2);
    assert.match(prompts()[1], /이번 바퀴의 쟁점: 결정 없이 글만 씁니다\./);
    // 입력 확인: 간사가 모델이 아니면, 목표가 없으면, 최대 바퀴가 범위를 벗어나면 받지 않는다.
    const seats = [{ target: "codex" }, { target: "codex" }];
    const fac = { type: "seat", seat: { target: "codex" } };
    await assert.rejects(meetings.createMeeting({ seats, auto: { goal: "목표" }, clientRequestId: rid() }), bad(400, /간사가 모델일 때만/));
    await assert.rejects(meetings.createMeeting({ seats, facilitator: { type: "user" }, auto: { goal: "목표" }, clientRequestId: rid() }), bad(400, /간사가 모델일 때만/));
    await assert.rejects(meetings.createMeeting({ seats, facilitator: fac, auto: { goal: "  " }, clientRequestId: rid() }), bad(400, /목표를 적어/));
    await assert.rejects(meetings.createMeeting({ seats, facilitator: fac, auto: { goal: "가".repeat(301) }, clientRequestId: rid() }), bad(400, /300자까지/));
    await assert.rejects(meetings.createMeeting({ seats, facilitator: fac, auto: { goal: "목표", rules: "가".repeat(2001) }, clientRequestId: rid() }), bad(400, /2000자까지/));
    await assert.rejects(meetings.createMeeting({ seats, facilitator: fac, auto: { goal: "목표", maxRounds: 13 }, clientRequestId: rid() }), bad(400, /최대 바퀴는 1~12/));
    await assert.rejects(meetings.createMeeting({ seats, facilitator: fac, auto: { goal: "목표", maxRounds: 0 }, clientRequestId: rid() }), bad(400, /최대 바퀴는 1~12/));
    await assert.rejects(meetings.createMeeting({ mode: "pipeline", seats: [{ target: "codex", role: "가" }, { target: "codex", role: "나" }], auto: { goal: "목표" }, clientRequestId: rid() }), bad(400, /릴레이 작업에는/));
    assert.equal((await meetings.createMeeting({ seats, facilitator: fac, auto: { goal: "목표", maxRounds: 12 }, clientRequestId: rid() })).meeting.rounds, 12);
  });

  for (const mode of ["parallel", "sequential"]) {
    it("자동 회의 실패 모델 쉼 후 자동 진행 · " + mode, async () => {
      setMode("fail-claude");
      decide(1, "시작", { next: "continue", mode, speakers: ["s1", "s2"] });
      const created = await meetings.createMeeting({
        topic: "선정", seats: [{ target: "claude" }, { target: "codex" }],
        facilitator: { type: "seat", seat: { target: "codex" } },
        auto: { goal: "검토", maxRounds: 1 }, clientRequestId: rid(),
      });
      const snap = await waitState(created.conversation.id, "done");
      assert.equal(snap.meeting!.seats[0].off, true);
      assert.equal(snap.runs.filter(r => r.meta?.seatId === "s2").length, 1);
      assert.equal(snap.runs.at(-1)?.meta?.part, "conclude");
      assert.match(snap.meeting!.auto!.changes!.join(" "), /한도/);
    });
  }
  it("간사 실패 시 대행으로 교체하고 같은 회의를 계속한다", async () => {
    setMode("fail-claude");
    const created = await meetings.createMeeting({
      topic: "선정", seats: [{ target: "codex" }, { target: "claude" }],
      facilitator: { type: "seat", seat: { target: "claude" } },
      auto: { goal: "검토", maxRounds: 1 }, clientRequestId: rid(),
    });
    const snap = await waitState(created.conversation.id, "done");
    assert.equal(snap.runs[0].status, "error");
    assert.equal(snap.runs[1].target, "codex");
    assert.equal(snap.runs.at(-1)?.meta?.part, "conclude");
    assert.match(snap.meeting!.auto!.changes!.join(" "), /간사/);
  });
  it("모든 모델 실패 시 반복하지 않고 교체 후 재개한다", async () => {
    setMode("fail");
    const created = await meetings.createMeeting({
      topic: "선정", seats: [{ target: "codex" }, { target: "claude" }],
      facilitator: { type: "seat", seat: { target: "claude" } },
      auto: { goal: "검토", maxRounds: 1 }, clientRequestId: rid(),
    });
    const id = created.conversation.id;
    const snap = await waitState(id, "error");
    assert.equal(snap.runs.length, 2);
    assert.match(snap.meeting!.note!, /대신 맡을/);
    setMode("normal");
    await meetings.meetingAction(id, { action: "seatModel", seatId: "f", target: "codex" });
    await meetings.meetingAction(id, { action: "resume" });
    assert.equal((await waitState(id, "done")).runs.at(-1)?.status, "done");
  });

  it("별도 릴레이 인력과 역할, 제작 중 한도 실패 후 팀장이 재배정, 회의 바퀴와 분리", async () => {
    setMode("team-reassign");
    decide(1, "논의 시작", { next: "continue", mode: "sequential", speakers: ["s1", "s2"] });
    decide(5, JSON.stringify({ steps: [
      { seatId: "r1", task: "제작", produce: true },
      { seatId: "s2", task: "검수", produce: false },
    ] }));
    decide(7, JSON.stringify({ seatId: "s1", reason: "제작을 대신 수행" }));
    decide(10, JSON.stringify({ approved: true, evidence: "검수", files: ["finished.html"] }));
    const opened = await meetings.createMeeting({
      seats: [{ target: "codex", name: "개발" }, { target: "codex", name: "검토" }],
      facilitator: { type: "seat", seat: { target: "codex" } },
      auto: { execute: true, workers: [{ target: "claude", role: "디자인" }], maxRounds: 1 },
      clientRequestId: rid(),
    });
    const id = opened.conversation.id;
    await meetings.meetingAction(id, { action: "remark", text: "미션", clientRequestId: rid() });
    await waitCalls(8);
    fs.writeFileSync(path.join(opened.meeting.workDir!, "finished.html"), "content");
    fs.writeFileSync(path.join(fakeDir, "go"), "");
    const snap = await waitState(id, "done");
    assert.equal(snap.meeting!.auto!.goal, "미션");
    assert.equal(snap.meeting!.auto!.workers![0].off, true);
    assert.equal(snap.meeting!.auto!.ended!.rounds, 1);
    assert.equal(snap.meeting!.team!.steps[0].seatId, "s1");
    assert.equal(snap.runs.filter(r => !r.meta?.phase && r.target === "claude").length, 0);
    assert.deepEqual(snap.runs.slice(4).map(r => r.meta?.phase), ["plan", "work", "reassign", "work", "work", "review"]);
    assert.ok(snap.runs.slice(4).every(r => r.meta?.round === 0));
    assert.match(calls()[4].join(" "), /디자인/);
    assert.match(calls()[6].join(" "), /token limit/);
    assert.equal(snap.meeting?.team?.phase, "done");
  });

  it("자동 회의: 중간에 보낸 글은 발언록에 들어가 간사가 반영한다. 결론을 정하는 동안 온 글이면 간사가 다시 정한다. 멈춤·쉼도 그대로다", async () => {
    decide(1, "엽니다.", { next: "continue", mode: "sequential", speakers: [], issue: "비용" });
    decide(2, "충분합니다.", { next: "conclude" });
    decide(3, "새 조건을 반영해 한 바퀴 더.", { next: "continue", mode: "sequential", speakers: [], issue: "새 조건" });
    decide(4, "이제 충분합니다.", { next: "conclude" });
    setMode("hold-decide");
    const created = await meetings.createMeeting({
      topic: "신제품 출시",
      seats: [{ target: "codex", name: "기획" }, { target: "codex", name: "개발" }, { target: "codex", name: "법무" }],
      facilitator: { type: "seat", seat: { target: "codex", name: "간사" } },
      auto: { goal: "출시 여부를 정한다", maxRounds: 4 },
      clientRequestId: rid(),
    });
    const id = created.conversation.id;
    await waitLive(id, 1);
    // 간사가 여는 동안: 법무를 쉬게 하고 글을 보낸다. 지금 발언은 그대로 가고, 자동 회의는 계속된다.
    await meetings.meetingAction(id, { action: "seat", seatId: "s3", active: false });
    let res = await meetings.meetingAction(id, { action: "remark", text: "예산은 1억 이내", clientRequestId: rid() });
    assert.equal(res.meeting.state, "running");
    assert.equal(res.meeting.auto?.on, true);
    go("go-1");
    // 1바퀴(법무는 쉰다)가 돌고 간사가 2번째 결정(결론)을 쓰는 중에 멈춘다.
    let snap = await waitState(id, (_m, s) => s.runs.length === 4 && s.runs[3].status === "running" && hasPid(s.runs[3].id));
    assert.deepEqual(speakers(snap), ["1:f:open:done", "1:s1:speak:done", "1:s2:speak:done", "1:f:facilitate:running"]);
    await waitCalls(4);
    assert.match(prompts()[1], /\(사용자\) 예산은 1억 이내/);
    assert.match(prompts()[3], /\(사용자\) 예산은 1억 이내/);
    // 결론을 정하는 동안 글이 온다: 그 결정(결론)은 쓰지 않고, 글을 본 간사가 다시 정한다.
    res = await meetings.meetingAction(id, { action: "remark", text: "해외 출시도 같이 봐 주세요", clientRequestId: rid() });
    // 이제부터 뜨는 참석자 발언은 붙잡아 둔다(go 파일이 생길 때까지) — 2바퀴 첫 발언이 말하는 도중에 멈추기 위해서다.
    setMode("hold-speak");
    go("go-2");
    go("go-3");
    snap = await waitState(id, (_m, s) => s.runs.length === 6 && s.runs[5].status === "running" && hasPid(s.runs[5].id));
    await waitCalls(6);
    assert.deepEqual(speakers(snap), ["1:f:open:done", "1:s1:speak:done", "1:s2:speak:done", "1:f:facilitate:done", "1:f:facilitate:done", "2:s1:speak:running"]);
    assert.match(stepTexts(snap.runs[3]), /새 글이 와서 다시 정합니다/);
    assert.match(prompts()[4], /\(사용자\) 해외 출시도 같이 봐 주세요/);
    // 멈춘 회의는 자동 회의인 채로 남고, 이어서 하면 계속된다.
    const stopped = await meetings.meetingAction(id, { action: "stop" });
    assert.equal(stopped.meeting.state, "stopped");
    assert.equal(stopped.meeting.auto?.on, true);
    assert.deepEqual(speakers(await service.getSnapshot(id)).slice(5), ["2:s1:speak:interrupted"]);
    go("go");
    go("go-4");
    await meetings.meetingAction(id, { action: "resume" });
    snap = await waitState(id, "done");
    // 끊긴 발언 하나만 다시 돈다.
    assert.deepEqual(speakers(snap).slice(5), ["2:s1:speak:interrupted", "2:s1:speak:done", "2:s2:speak:done", "2:f:facilitate:done", "2:f:conclude:done"]);
    assert.equal(decisions(), 4);
    assert.deepEqual(snap.meeting!.auto?.ended, { rounds: 2 });
  });

  it("경합·방어(자동 회의): 간사의 결정이 끝난 직후·반영 전에 멈춰도 이어서가 간사에게 다시 묻지 않는다. 끝난 발언을 잊은 계획도 그 자리를 다시 돌리지 않는다", async () => {
    decide(1, "엽니다.", { next: "continue", mode: "sequential", speakers: [], issue: "비용" });
    const autoOf = (topic: string) => ({
      topic,
      seats: twoCodex,
      facilitator: { type: "seat", seat: { target: "codex", name: "간사" } },
      auto: { goal: "출시 여부를 정한다", maxRounds: 1 },
      clientRequestId: rid(),
    });
    pauseMeetingTick();
    try {
      let created = await meetings.createMeeting(autoOf("신제품 출시"));
      let id = created.conversation.id;
      let snap = await waitUnreflected(id, 1);
      assert.equal(storedPlan(id).pending?.runId, snap.runs[0].id);
      assert.equal(storedPlan(id).auto?.next, undefined);
      const stopped = await meetings.meetingAction(id, { action: "stop" });
      assert.equal(stopped.meeting.state, "stopped");
      assert.equal(storedPlan(id).auto?.next?.issue, "비용");
      resumeMeetingTick();
      await meetings.meetingAction(id, { action: "resume" });
      snap = await waitState(id, "done");
      assert.deepEqual(speakers(snap), ["1:f:open:done", "1:s1:speak:done", "1:s2:speak:done", "1:f:conclude:done"]);
      assert.equal(decisions(), 1);
      assert.equal(calls().length, 4);

      // 방어: 간사가 연 뒤 s1 이 끝났는데 계획은 모른다.
      pauseMeetingTick();
      const before = calls().length;
      fs.rmSync(path.join(fakeDir, "dcount"), { force: true });
      created = await meetings.createMeeting(autoOf("자동"));
      id = created.conversation.id;
      await waitUnreflected(id, 1);
      service.advanceMeeting(id); // 여는 말을 반영하고 s1 을 시작한다
      await waitUnreflected(id, 2);
      forgetAndStop(id);
      assert.deepEqual(storedPlan(id).passed ?? [], []);
      resumeMeetingTick();
      await meetings.meetingAction(id, { action: "resume" });
      snap = await waitState(id, "done");
      assert.deepEqual(speakers(snap), ["1:f:open:done", "1:s1:speak:done", "1:s2:speak:done", "1:f:conclude:done"]);
      assert.equal(calls().length - before, 4);
    } finally {
      resumeMeetingTick();
    }
  });

  it("대화 지우기: 그 대화의 행·올린 파일·출력 파일·작업 폴더를 지우고, 다른 대화와 함께 쓰는 파일은 남긴다. 진행 중이면 거절한다", async () => {
    const count = (table: string, id: string) => Number((db.chatDb().prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${table === "chat_conversations" ? "id" : "conversation_id"} = ?`).get(id) as { n: number }).n);
    const TABLES = ["chat_conversations", "chat_turns", "chat_runs", "chat_events", "chat_target_sessions"];
    const own = service.uploadAttachment({ name: "혼자.md", mime: "text/markdown", bytes: Buffer.from("이 대화에만 붙인 글") }).attachment;
    const shared = service.uploadAttachment({ name: "함께.md", mime: "text/markdown", bytes: Buffer.from("두 대화에 붙인 글") }).attachment;
    const loose = service.uploadAttachment({ name: "안보냄.md", mime: "text/markdown", bytes: Buffer.from("올리기만 한 글") }).attachment;
    const ownPath = service.readAttachment(own.id).path;
    const sharedPath = service.readAttachment(shared.id).path;

    // 보통 대화: 답 하나가 끝난 뒤 지운다.
    const chat = service.createConversation();
    await service.sendTurn(chat.id, { text: "질문", targets: [{ id: "codex" }], attachmentIds: [own.id, shared.id], clientRequestId: rid() });
    const keep = service.createConversation();
    await service.sendTurn(keep.id, { text: "다른 대화", targets: [{ id: "codex" }], attachmentIds: [shared.id], clientRequestId: rid() });
    const wait = async (id: string) => {
      const start = Date.now();
      for (;;) {
        const snap = await service.getSnapshot(id);
        if (snap.runs.length && snap.runs.every((r) => r.status !== "running")) return snap;
        if (Date.now() - start > 15_000) throw new Error("timeout");
        await sleep(30);
      }
    };
    const chatSnap = await wait(chat.id);
    const keepSnap = await wait(keep.id);
    const logs = (runId: string) => Object.values(runner.runFiles(runId)).filter((file) => fs.existsSync(file));
    assert.ok(logs(chatSnap.runs[0].id).length > 0, "지우기 전에는 출력 파일이 있다");
    for (const table of TABLES) assert.ok(count(table, chat.id) > 0, `${table} 에 행이 있다`);

    assert.deepEqual(await service.deleteConversation(chat.id), { deleted: true });
    for (const table of TABLES) assert.equal(count(table, chat.id), 0, `${table} 의 행이 남지 않는다`);
    assert.deepEqual(logs(chatSnap.runs[0].id), [], "출력 파일을 지운다");
    assert.equal(fs.existsSync(ownPath), false, "이 대화에만 붙은 파일을 지운다");
    assert.throws(() => service.readAttachment(own.id));
    assert.equal(fs.existsSync(sharedPath), true, "다른 대화도 쓰는 파일은 남긴다");
    assert.equal(service.readAttachment(shared.id).name, "함께.md");
    assert.equal(service.readAttachment(loose.id).name, "안보냄.md", "어느 대화에도 붙이지 않은 파일은 건드리지 않는다");
    assert.ok(logs(keepSnap.runs[0].id).length > 0, "다른 대화의 출력 파일은 그대로다");
    assert.deepEqual(service.listConversations().map((c) => c.id), [keep.id]);
    await assert.rejects(service.getSnapshot(chat.id), (e: unknown) => service.toHttpError(e).status === 404);
    await assert.rejects(service.deleteConversation(chat.id), (e: unknown) => service.toHttpError(e).status === 404 && /대화를 찾지 못했습니다/.test(String(service.toHttpError(e).body.error)));
    // 함께 쓰던 대화까지 지우면 그 파일도 지운다.
    await service.deleteConversation(keep.id);
    assert.equal(fs.existsSync(sharedPath), false);
    for (const table of TABLES) assert.equal(count(table, keep.id), 0);

    // 진행 중인 답이 있으면 거절하고, 아무것도 지우지 않는다. 멈춘 뒤에는 지운다.
    fs.writeFileSync(path.join(fakeDir, "mode"), "slow");
    const busy = service.createConversation();
    const sent = await service.sendTurn(busy.id, { text: "느린 질문", targets: [{ id: "codex" }], clientRequestId: rid() });
    const refused = (e: unknown) => service.toHttpError(e).status === 409 && service.toHttpError(e).body.error === "진행 중인 대화는 멈춘 뒤 지울 수 있습니다.";
    await assert.rejects(service.deleteConversation(busy.id), refused);
    assert.equal(count("chat_runs", busy.id), 1);
    await service.stopChatRun(sent.runs[0].id);
    await service.deleteConversation(busy.id);
    assert.equal(count("chat_conversations", busy.id), 0);

    // 진행 중인 회의도 거절한다. 멈추면 지우고, 단계 진행의 작업 폴더도 함께 지운다.
    const pipe = await meetings.createMeeting({ mode: "pipeline", topic: "보고서", seats: [{ target: "codex", role: "초안" }, { target: "codex", role: "검토" }], clientRequestId: rid() });
    const pid = pipe.conversation.id;
    const workDir = pipe.meeting.workDir!;
    assert.equal(fs.existsSync(workDir), true);
    fs.writeFileSync(path.join(workDir, "초안.md"), "단계가 만든 파일");
    await waitState(pid, (m, snap) => m.state === "running" && snap.runs.some((r) => r.status === "running"));
    await assert.rejects(service.deleteConversation(pid), refused);
    await meetings.meetingAction(pid, { action: "stop" });
    await waitState(pid, "stopped");
    await service.deleteConversation(pid);
    for (const table of TABLES) assert.equal(count(table, pid), 0);
    assert.equal(fs.existsSync(workDir), false, "이 대화의 작업 폴더를 지운다");
    assert.equal(fs.existsSync(path.join(root, "work")), true, "작업 폴더의 뿌리는 남는다");
    await assert.rejects(meetings.meetingAction(pid, { action: "resume" }), (e: unknown) => service.toHttpError(e).status === 404);
    assert.deepEqual(service.listConversations(), []);

    // 회의: 만든 자료가 있으면 폴더를 남기고, 비어 있으면 폴더도 치운다.
    fs.writeFileSync(path.join(fakeDir, "mode"), "normal");
    const room = await meetings.createMeeting({ topic: "정리해 줘", seats: [{ target: "codex" }, { target: "codex" }], clientRequestId: rid() });
    await waitState(room.conversation.id, "done");
    fs.writeFileSync(path.join(room.meeting.workDir!, "결과.xlsx"), "결과");
    await service.deleteConversation(room.conversation.id);
    assert.equal(fs.readFileSync(path.join(room.meeting.workDir!, "결과.xlsx"), "utf8"), "결과", "회의에서 만든 자료는 지우지 않는다");
    const empty = await meetings.createMeeting({ topic: "의견만", seats: [{ target: "codex" }, { target: "codex" }], clientRequestId: rid() });
    await waitState(empty.conversation.id, "done");
    await service.deleteConversation(empty.conversation.id);
    assert.equal(fs.existsSync(empty.meeting.workDir!), false, "빈 폴더는 치운다");
    // 작업 폴더가 없던 옛 회의에는 다음 발언을 시작할 때 생기고, 그 발언은 그 폴더에서 돈다.
    const old = await meetings.createMeeting({ seats: [{ target: "codex" }, { target: "codex" }], clientRequestId: rid() });
    fs.rmdirSync(old.meeting.workDir!);
    db.tx((d) => { const { workDir: _gone, ...rest } = db.getMeetingPlan(d, old.conversation.id)!; void _gone; db.saveMeetingPlan(d, old.conversation.id, rest); });
    assert.equal((await service.getSnapshot(old.conversation.id)).meeting!.workDir, undefined);
    const before = calls().length;
    await meetings.meetingAction(old.conversation.id, { action: "remark", text: "정리해 줘", clientRequestId: rid() });
    const again = await waitState(old.conversation.id, "done");
    assert.equal(again.meeting!.workDir, old.meeting.workDir);
    assert.equal(fs.existsSync(old.meeting.workDir!), true);
    for (const c of calls().slice(before)) assert.equal(c[c.indexOf("-C") + 1], old.meeting.workDir);
    // 폴더를 만들 수 없으면(그 자리에 파일이 있다) 보통 대화의 폴더에서 돈다 — 발언은 한다.
    const blocked = await meetings.createMeeting({ seats: [{ target: "codex" }, { target: "codex" }], clientRequestId: rid() });
    fs.rmdirSync(blocked.meeting.workDir!);
    fs.writeFileSync(blocked.meeting.workDir!, "폴더 자리에 놓인 파일");
    const mark = calls().length;
    await meetings.meetingAction(blocked.conversation.id, { action: "remark", text: "의견", clientRequestId: rid() });
    await waitState(blocked.conversation.id, "done");
    for (const c of calls().slice(mark)) assert.equal(c[c.indexOf("-C") + 1], root);
    fs.rmSync(blocked.meeting.workDir!);
  });

  it("앱 상태: 실행 중인 답마다 지금 하는 일을 알려 주고, 셋 이상이면 일이 많음, 다섯 이상이면 일이 너무 많음이다", async () => {
    const waitPhases = async (want: string) => {
      const start = Date.now();
      let got = "";
      while (Date.now() - start < 10_000) {
        got = (await status.getAppStatus()).running.map((r) => r.phase).join(",");
        if (got === want) return;
        await sleep(40);
      }
      throw new Error(`timeout: ${got} (want ${want})`);
    };
    const stateNow = async () => mascotState((await status.getAppStatus()).running.map((r) => r.phase));
    assert.deepEqual(await status.getAppStatus(), { running: [] });
    assert.equal(await stateNow(), "rest");

    // 생각 중: 아직 아무것도 내지 않은 답.
    fs.writeFileSync(path.join(fakeDir, "mode"), "status");
    const a = service.createConversation();
    await service.sendTurn(a.id, { text: "첫 질문", targets: [{ id: "codex" }], clientRequestId: rid() });
    const first = await status.getAppStatus();
    const titleA = (await service.getSnapshot(a.id)).conversation.title;
    assert.deepEqual(first.running.map((r) => [r.conversationId, r.title, r.target, r.label, r.phase]), [[a.id, titleA, "codex", "Codex", "thinking"]]);
    assert.ok(first.running[0].runId && first.running[0].startedAt);
    assert.equal(await stateNow(), "thinking");

    // 작업 중: 도구가 명령을 실행하는 중(다른 대화의 답도 함께 센다).
    const b = service.createConversation();
    await service.sendTurn(b.id, { text: "명령을 실행하는 질문", targets: [{ id: "codex" }], clientRequestId: rid() });
    await waitPhases("thinking,working");
    assert.equal(await stateNow(), "working");

    // 대화 정리 중: 도구가 그렇게 알린 때만이다. 셋이 함께 돌면 하는 일보다 "일이 많음"이 먼저다.
    const c = service.createConversation();
    await service.sendTurn(c.id, { text: "셋째 질문", targets: [{ id: "claude" }], clientRequestId: rid() });
    await waitPhases("thinking,working,compacting");
    const three = (await status.getAppStatus()).running.map((r) => r.phase);
    assert.equal(mascotState(three.slice(1)), "compacting");
    assert.equal(await stateNow(), "busy");

    // 회의의 발언은 자리 이름으로 알린다. 넷까지는 일이 많음.
    const meeting = await meetings.createMeeting({ topic: "주제", seats: [{ target: "codex", name: "가" }, { target: "codex", name: "나" }], facilitator: { type: "none" }, rounds: 1, clientRequestId: rid() });
    await waitPhases("thinking,working,compacting,thinking");
    const four = await status.getAppStatus();
    assert.deepEqual([four.running[3].conversationId, four.running[3].label, four.running[3].title], [meeting.conversation.id, "가", "주제"]);
    assert.equal(await stateNow(), "busy");

    // 다섯이 함께 돌면 일이 너무 많음.
    const d = service.createConversation();
    await service.sendTurn(d.id, { text: "다섯째 질문", targets: [{ id: "codex" }], clientRequestId: rid() });
    await waitPhases("thinking,working,compacting,thinking,thinking");
    assert.equal(await stateNow(), "tired");

    // 풀어 주면 모두 끝나고 쉼으로 돌아간다. 정리했다는 줄은 그 답의 작업 내역에 남는다.
    release();
    await waitState(meeting.conversation.id, "done");
    await waitPhases("");
    assert.equal(await stateNow(), "rest");
    const compacted = (await service.getSnapshot(c.id)).runs[0];
    assert.equal(compacted.status, "done");
    assert.deepEqual(compacted.steps.map((step) => step.text).filter((text) => text.startsWith("대화 정리")), ["대화 정리 중", "대화 정리함"]);
    assert.equal((await service.getSnapshot(b.id)).runs[0].status, "done");
  });
});

describe("단계 진행 — 글을 단계 목록으로 나누기", () => {
  const parse = (t: string) => parsePipelineText(t);
  it("이름과 할 일을 순서대로 뽑고, 끝의 군말을 뗀다", () => {
    assert.deepEqual(parse("제미나이는 자료 조사, 코덱스는 대본 작성, AGY는 연출 및 영상 제작, 클로드는 검수하는 역할로 파이프라인을 구축해서 하는거야"), {
      lead: "",
      steps: [
        { target: "agy", role: "자료 조사" },
        { target: "codex", role: "대본 작성" },
        { target: "agy", role: "연출 및 영상 제작" },
        { target: "claude", role: "검수" },
      ],
    });
  });
  it("첫 이름 앞의 글은 과제로 돌려주고, 이름 없는 토막은 앞 단계에 붙인다", () => {
    assert.deepEqual(parse("유튜브 쇼츠를 만들어줘. 제미나이: 자료 조사 → 코덱스: 대본 작성 → agy: 연출, 영상 제작 → 클로드 코드: 검수"), {
      lead: "유튜브 쇼츠를 만들어줘",
      steps: [
        { target: "agy", role: "자료 조사" },
        { target: "codex", role: "대본 작성" },
        { target: "agy", role: "연출, 영상 제작" },
        { target: "claude", role: "검수" },
      ],
    });
  });
  it("같은 모델이 두 번 나오면 두 단계다. 번호 목록·다른 이름(GPT·제미나이)도 읽는다", () => {
    assert.deepEqual(parse("코덱스가 초안을 쓰고 클로드가 검토한 뒤 코덱스가 고친다").steps.map((s) => s.target), ["codex", "claude", "codex"]);
    assert.deepEqual(parse("1. 제미나이 - 시장 자료 모으기\n2. Codex - 표로 정리\n3. Claude - 틀린 숫자 찾기"), {
      lead: "",
      steps: [
        { target: "agy", role: "시장 자료 모으기" },
        { target: "codex", role: "표로 정리" },
        { target: "claude", role: "틀린 숫자 찾기" },
      ],
    });
    assert.deepEqual(parse("GPT한테 번역을 맡기고 제미나이한테 감수를 맡겨").steps, [{ target: "codex", role: "번역" }, { target: "agy", role: "감수" }]);
  });
  it("할 일 안에 나온 모델 이름은 단계로 자르지 않는다", () => {
    assert.deepEqual(parse("제미나이는 Claude 문서 조사, 코덱스는 요약").steps, [{ target: "agy", role: "Claude 문서 조사" }, { target: "codex", role: "요약" }]);
    assert.deepEqual(parse("코덱스는 GPT 가격표 정리, 클로드는 검수").steps, [{ target: "codex", role: "GPT 가격표 정리" }, { target: "claude", role: "검수" }]);
    // 조사 없이 토막 첫머리에 이름만 써도 단계다.
    assert.deepEqual(parse("제미나이 자료 조사, 코덱스 대본 작성").steps, [{ target: "agy", role: "자료 조사" }, { target: "codex", role: "대본 작성" }]);
  });
  it("이름이 없으면 단계를 만들지 않는다(지어내지 않는다)", () => {
    assert.deepEqual(parse("그냥 잘 해줘"), { steps: [], lead: "그냥 잘 해줘" });
  });
});
