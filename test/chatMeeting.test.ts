import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ChatMeeting, ChatSnapshot, MeetingState } from "../src/lib/chat/types.ts";
import { parsePipelineText } from "../src/lib/chat/pipelineParse.ts";
import { afterStep, buildMeetingPrompt, fitTranscript, nameSeats, publicMeeting, settle, type MeetingStep, type StoredMeeting, type TranscriptEntry } from "../src/lib/chat/meetingPlan.ts";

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

const FIXTURES = path.join(import.meta.dirname, "fixtures/chat");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "chat-meeting-"));
const fakeDir = path.join(root, "fake");
const binDir = path.join(root, "bin");

/** 호출 인자를 적고, 호출 순번이 든 답을 낸다. mode 파일로 실패·느림을 흉내 낸다. */
const FAKE_CLI = `#!/bin/sh
name=$(basename "$0")
D="$FAKE_CLI_DIR"
{ printf '%s' "$name"; for a in "$@"; do printf '\\037%s' "$a"; done; printf '\\036'; } >> "$D/args.log"
n=$(cat "$D/count" 2>/dev/null); [ -n "$n" ] || n=0; n=$((n+1)); printf '%s' "$n" > "$D/count"
last=""; prev=""
for a in "$@"; do
  if [ "$prev" = "-o" ]; then last="$a"; fi
  prev="$a"
done
mode=$(cat "$D/mode" 2>/dev/null)
case "$mode" in
  fail) echo "boom: 실패했습니다" >&2; exit 3;;
  slow) sleep 30; exit 0;;
esac
if [ "$name" = "codex" ]; then
  printf '{"type":"thread.started","thread_id":"t-%s"}\\n{"type":"turn.started"}\\n{"type":"item.completed","item":{"id":"i","type":"agent_message","text":"발언-%s"}}\\n{"type":"turn.completed","usage":{"input_tokens":10,"output_tokens":2}}\\n' "$n" "$n"
  [ -n "$last" ] && printf '발언-%s' "$n" > "$last"
else
  cat "$D/fixtures/$name-turn1.jsonl"
fi
exit 0
`;

type Service = typeof import("../src/lib/chat/service.ts");
type Meetings = typeof import("../src/lib/chat/meetingService.ts");
type Runner = typeof import("../src/lib/chat/runner.ts");
type Db = typeof import("../src/lib/chat/db.ts");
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
    for (const name of ["claude", "codex", "agy"]) fs.writeFileSync(path.join(binDir, name), FAKE_CLI, { mode: 0o755 });
    process.env.FAKE_CLI_DIR = fakeDir;
    process.env.MMC_CLAUDE_BIN = path.join(binDir, "claude");
    process.env.MMC_CODEX_BIN = path.join(binDir, "codex");
    process.env.MMC_AGY_BIN = path.join(binDir, "agy");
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
  });

  beforeEach(() => {
    caseNo += 1;
    runner.resetChatRuntimeForTests();
    process.env.MMC_DB = path.join(root, `case-${caseNo}.sqlite3`);
    process.env.MMC_RUN_DIR = path.join(root, `logs-${caseNo}`);
    runner.configureChat({ summarizer: null });
    fs.writeFileSync(path.join(fakeDir, "mode"), "normal");
    for (const f of ["args.log", "count"]) fs.rmSync(path.join(fakeDir, f), { force: true });
  });

  after(() => {
    runner.resetChatRuntimeForTests();
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    fs.rmSync(root, { recursive: true, force: true });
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
    assert.equal(opened.conversation.title, "단계 진행 · Codex, Claude Code");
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
    await assert.rejects(() => meetings.createMeeting({ ...base, seats: [{ target: "codex" }], clientRequestId: rid() }), /참석자는 2~6명/);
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
