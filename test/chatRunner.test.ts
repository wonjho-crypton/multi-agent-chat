import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ChatEvent, ChatRun, ChatSnapshot } from "../src/lib/chat/types.ts";

/**
 * 가짜 CLI(fixtures 를 줄 단위로 sleep 두고 내보내는 셸 스크립트)와 임시 폴더로 실행 흐름 전체를 시험한다.
 * 실제 claude/codex/agy 는 부르지 않는다.
 */

const FIXTURES = path.join(import.meta.dirname, "fixtures/chat");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "chat-test-"));
const fakeDir = path.join(root, "fake");
const binDir = path.join(root, "bin");

const FAKE_CLI = `#!/bin/sh
name=$(basename "$0")
D="$FAKE_CLI_DIR"
# 남은 한도 묻기(agy usage --json): usage-agy.json 이 있으면 그 내용을, 없으면 실패를 돌려준다. 실행 기록에는 적지 않는다.
if [ "$1" = usage ]; then
  echo usage >> "$D/usage-calls"
  [ -f "$D/usage-agy.json" ] && cat "$D/usage-agy.json" && exit 0
  exit 64
fi
printf '%s|%s|%s\\n' "$name" "$CLAUDE_CONFIG_DIR" "$CODEX_HOME" >> "$D/conf-$FAKE_CLI_CASE.log"
{ printf '%s' "$name"; for a in "$@"; do printf '\\037%s' "$a"; done; printf '\\036'; } >> "$D/args-$name-$FAKE_CLI_CASE.log"
resume=0; last=""; prev=""
for a in "$@"; do
  case "$a" in --resume|--conversation|resume) resume=1;; esac
  if [ "$prev" = "-o" ]; then last="$a"; fi
  prev="$a"
done
mode=$(cat "$D/mode" 2>/dev/null)
delay=$(cat "$D/sleep" 2>/dev/null); [ -n "$delay" ] || delay=0.01
case "$mode" in
  fail) echo "boom: 실패했습니다" >&2; exit 3;;
  silent) sleep 30; exit 0;;
esac
if [ $resume = 1 ]; then f="$D/fixtures/$name-turn2-resume.jsonl"; else f="$D/fixtures/$name-turn1.jsonl"; fi
[ -f "$D/override-$name.jsonl" ] && f="$D/override-$name.jsonl"
while IFS= read -r line || [ -n "$line" ]; do printf '%s\\n' "$line"; sleep "$delay"; done < "$f"
if [ -n "$last" ]; then
  if [ $resume = 1 ]; then printf '6' > "$last"; else printf '5' > "$last"; fi
fi
exit 0
`;

type Service = typeof import("../src/lib/chat/service.ts");
type Runner = typeof import("../src/lib/chat/runner.ts");
type Db = typeof import("../src/lib/chat/db.ts");
type Models = typeof import("../src/lib/chat/models.ts");
let models: Models;
let service: Service;
let runner: Runner;
let db: Db;
let caseNo = 0;

function setMode(mode: string, sleep = "0.01") {
  fs.writeFileSync(path.join(fakeDir, "mode"), mode);
  fs.writeFileSync(path.join(fakeDir, "sleep"), sleep);
}

/**
 * 대상별 호출 기록(같은 대상은 동시에 돌지 않으므로 순서가 보장된다).
 * 기록 파일은 시험 한 건마다 따로 쓴다 — 앞 시험에서 멈춘 프로세스가 늦게 남긴 줄이 섞이지 않게.
 */
function argsLog(): string[][] {
  return ["claude", "codex", "agy"].flatMap((name) => {
    const file = path.join(fakeDir, `args-${name}-${caseNo}.log`);
    const raw = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
    return raw.split("\x1e").filter(Boolean).map((rec) => rec.split("\x1f"));
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitRunsDone(conversationId: string, timeoutMs = 15_000): Promise<ChatSnapshot> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const snap = await service.getSnapshot(conversationId);
    if (snap.runs.length && snap.runs.every((r) => r.status !== "running")) return snap;
    await sleep(40);
  }
  throw new Error("timeout waiting for runs");
}

async function waitRun(conversationId: string, runId: string, pred: (run: ChatRun) => boolean, timeoutMs = 10_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const snap = await service.getSnapshot(conversationId);
    const run = snap.runs.find((r) => r.id === runId);
    if (run && pred(run)) return run;
    await sleep(20);
  }
  throw new Error("timeout waiting for run state");
}

function allEvents(conversationId: string): ChatEvent[] {
  return db.readEventsAfter(db.chatDb(), conversationId, 0, 100_000);
}

function rawRun(runId: string) {
  return db.getRun(db.chatDb(), runId)!;
}

let reqNo = 0;
const rid = () => `req-${Date.now()}-${++reqNo}`;

describe("채팅 — 실행 흐름(가짜 CLI)", () => {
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
    // 모델 목록은 임시 홈의 설정 파일에서 읽는다(실제 ~/.codex·~/.claude 를 읽지 않는다).
    const home = path.join(root, "home");
    fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
    fs.mkdirSync(path.join(home, ".codex"), { recursive: true });
    fs.writeFileSync(path.join(home, ".claude", "settings.json"), JSON.stringify({ model: "opus" }));
    fs.writeFileSync(path.join(home, ".codex", "config.toml"), 'model = "gpt-6.1-terra"\nmodel_reasoning_effort = "high"\n[profiles.x]\nmodel = "nope"\n');
    fs.writeFileSync(path.join(home, ".codex", "models_cache.json"), JSON.stringify({ models: [
      // context_window × effective_context_window_percent ÷ 100 = 475000. luna 는 둘 중 하나만 있어 값을 만들지 않는다.
      { slug: "gpt-6.1-terra", display_name: "GPT-6.1 Terra", visibility: "list", default_reasoning_level: "low", supported_reasoning_levels: [{ effort: "low" }, { effort: "medium" }, { effort: "high" }], context_window: 500000, effective_context_window_percent: 95 },
      { slug: "gpt-6-luna", display_name: "GPT-6-Luna", visibility: "list", default_reasoning_level: "medium", supported_reasoning_levels: [{ effort: "low" }, { effort: "medium" }], context_window: 272000 },
      { slug: "gpt-hidden", display_name: "Hidden", visibility: "hide", supported_reasoning_levels: [{ effort: "low" }] },
    ] }));
    process.env.MMC_TOOL_HOME = home;
    process.env.MMC_UPLOAD_DIR = path.join(root, "uploads");
    service = await import("../src/lib/chat/service.ts");
    runner = await import("../src/lib/chat/runner.ts");
    db = await import("../src/lib/chat/db.ts");
    models = await import("../src/lib/chat/models.ts");
    models.resetAgyModelsCache(async () => "Fetching available models...\ngemini-4-neon-high\tGemini 4 Neon (High)\ngemini-4-neon-low\tGemini 4 Neon (Low)\ngemini-pro-orchestrator\tOrchestrator (Carbon)\n");
  });

  beforeEach(() => {
    caseNo += 1;
    runner.resetChatRuntimeForTests();
    process.env.MMC_DB = path.join(root, `case-${caseNo}.sqlite3`);
    process.env.MMC_RUN_DIR = path.join(root, `logs-${caseNo}`);
    runner.configureChat({ summarizer: null });
    process.env.FAKE_CLI_CASE = String(caseNo);
    setMode("normal");
    for (const f of fs.readdirSync(fakeDir)) if (f.startsWith("override-") || f.startsWith("args-")) fs.rmSync(path.join(fakeDir, f));
  });

  after(() => {
    runner.resetChatRuntimeForTests();
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("Windows 실행 경로(이 맥에서 node 실행 프로그램으로 돌림): 긴 질문은 Claude Code 에 표준 입력으로, 종료 코드를 남긴다", async () => {
    setMode("normal", "0");
    const prompt = "가".repeat(31_000);
    const runId = `winpath-${caseNo}`;
    runner.spawnCli({ runId, target: "claude", prompt, cwd: root, resumeSessionId: null, platform: "win32" });
    const f = runner.runFiles(runId);
    const start = Date.now();
    while (!fs.existsSync(f.exit) && Date.now() - start < 10_000) await sleep(20);
    assert.equal(fs.readFileSync(f.exit, "utf8"), "0");
    const [rec] = argsLog();
    assert.equal(rec[0], "claude");
    assert.ok(!rec.includes(prompt), "질문은 명령줄에 없다");
    assert.deepEqual(rec.slice(1, 3), ["-p", "--output-format"]);
    assert.ok(fs.readFileSync(f.out, "utf8").length > 0, "출력은 그대로 파일로");
    assert.equal(fs.existsSync(f.spec), false);
    assert.equal(fs.existsSync(f.stdin), false);
  });

  it("OpenClaw: 여러 줄로 찍힌 봉투에서도 답·답한 모델·사용량을 남긴다(2026-12-12 실측 모양)", async () => {
    const savedBin = process.env.MMC_OPENCLAW_BIN;
    fs.writeFileSync(path.join(binDir, "openclaw"), FAKE_CLI, { mode: 0o755 });
    process.env.MMC_OPENCLAW_BIN = path.join(binDir, "openclaw");
    // OpenClaw 는 끝날 때 봉투를 한꺼번에 찍는다 — 마지막 따라잡기에서 모든 줄을 한 번에 읽는 경우(사용량이 빠졌던 경우)를 만든다.
    setMode("normal", "0");
    try {
      const conv = service.createConversation();
      await service.sendTurn(conv.id, { text: "추천해 줘", targets: [{ id: "openclaw" }], clientRequestId: rid() });
      const snap = await waitRunsDone(conv.id);
      const run = snap.runs[0];
      assert.equal(run.status, "done");
      assert.equal(run.text, "주말에는 책을 읽어 보세요.");
      assert.equal(run.servedModel, "omlx/Qwen3.8-Flash-Next-oQ4e-mtp");
      assert.equal(run.usage?.inputTokens, 7138);
      assert.equal(run.usage?.outputTokens, 60);
    } finally {
      if (savedBin === undefined) delete process.env.MMC_OPENCLAW_BIN;
      else process.env.MMC_OPENCLAW_BIN = savedBin;
    }
  });

  it("세 대상 한 번 실행: 기록 id 엄격 증가, delta 합 = 최종 답, 세션 저장, 이어가기 인자·앞 대화 붙이기", async () => {
    const conv = service.createConversation();
    assert.equal(conv.title, "새 대화");
    const sent = await service.sendTurn(conv.id, { text: "2+3 은?\n둘째 줄", targets: [{ id: "claude" }, { id: "codex" }, { id: "agy" }], clientRequestId: rid() });
    assert.equal(sent.turn.seq, 1);
    assert.equal(sent.runs.length, 3);
    assert.ok(sent.lastEventId > 0);
    const snap = await waitRunsDone(conv.id);
    assert.equal(snap.conversation.title, "2+3 은?");
    const byTarget = Object.fromEntries(snap.runs.map((r) => [r.target, r]));
    assert.equal(byTarget.claude.status, "done");
    assert.equal(byTarget.claude.text, "5");
    assert.equal(byTarget.codex.text, "5");
    assert.equal(byTarget.agy.text, "5\n");
    assert.equal(byTarget.claude.usage?.outputTokens, 3);
    assert.equal(byTarget.codex.usage?.inputTokens, 25748);
    assert.ok(snap.runs.every((r) => r.carry.mode === "none" && !r.statusText && r.finishedAt));

    const events = allEvents(conv.id);
    for (let i = 1; i < events.length; i++) assert.ok(events[i].id > events[i - 1].id, "id 엄격 증가");
    assert.equal(events[events.length - 1].id, snap.lastEventId);
    for (const target of ["claude", "agy"] as const) {
      const run = byTarget[target];
      const deltas = events.filter((e) => e.type === "run.delta" && e.runId === run.id).map((e) => (e as { text: string }).text).join("");
      assert.equal(deltas, run.text, `${target} delta 합`);
    }
    assert.equal(events.filter((e) => e.type === "run.finished").length, 3);
    assert.equal(events.filter((e) => e.type === "run.started").length, 3);
    const sessions = Object.fromEntries((["claude", "codex", "agy"] as const).map((t) => [t, db.getTargetSession(db.chatDb(), conv.id, t)]));
    assert.equal(sessions.claude?.sessionId, "11111111-1111-4111-8111-111111111111");
    assert.equal(sessions.codex?.sessionId, "22222222-2222-7222-8222-222222222222");
    assert.equal(sessions.agy?.sessionId, "33333333-3333-4333-8333-333333333333");
    assert.equal(sessions.claude?.cwd, root);

    // 두 번째 질문: 이어가기 인자 + 못 본 다른 대상 답 붙이기(원문)
    await service.sendTurn(conv.id, { text: "하나 더하면?", targets: [{ id: "claude" }, { id: "codex" }, { id: "agy" }], clientRequestId: rid() });
    const snap2 = await waitRunsDone(conv.id);
    const turn2 = snap2.runs.filter((r) => r.turnId !== sent.turn.id);
    assert.deepEqual(turn2.map((r) => r.text).sort(), ["6", "6", "6\n"].sort());
    const log = argsLog();
    const second = (name: string) => log.filter((a) => a[0] === name)[1];
    const claude2 = second("claude");
    assert.deepEqual(claude2.slice(-2), ["--resume", "11111111-1111-4111-8111-111111111111"]);
    const claudePrompt = claude2[claude2.indexOf("-p") + 1];
    assert.ok(claudePrompt.startsWith("[이 대화에서 아직 보지 못한 앞부분입니다."));
    assert.ok(claudePrompt.includes("(Codex 답) 5") && claudePrompt.includes("(Agy 답) 5"));
    assert.ok(!claudePrompt.includes("(질문 1)"), "자기가 답한 질문은 다시 붙이지 않는다");
    assert.ok(claudePrompt.endsWith("[현재 질문]\n하나 더하면?"));
    const codex2 = second("codex");
    assert.deepEqual(codex2.slice(1, 3), ["exec", "resume"]);
    assert.equal(codex2[codex2.length - 2], "22222222-2222-7222-8222-222222222222");
    assert.ok(!codex2.includes("-C"));
    assert.deepEqual(second("agy").slice(-2), ["--conversation", "33333333-3333-4333-8333-333333333333"]);
    const claudeRun2 = turn2.find((r) => r.target === "claude")!;
    assert.equal(claudeRun2.carry.mode, "verbatim");
    assert.equal(claudeRun2.carry.turns, 1);
    // 세 번째: 이미 붙여 보낸 것은 다시 붙이지 않는다 — claude 가 못 본 것은 turn2 의 다른 답뿐
    await service.sendTurn(conv.id, { text: "셋째", targets: [{ id: "claude" }], clientRequestId: rid() });
    await waitRunsDone(conv.id);
    const claude3 = argsLog().filter((a) => a[0] === "claude")[2];
    const p3 = claude3[claude3.indexOf("-p") + 1];
    assert.ok(p3.includes("(Codex 답) 6") && !p3.includes("(Codex 답) 5"));
  });

  it("스냅샷 lastEventId 이후만 읽어도 빠짐이 없다(출력 도중 스냅샷)", async () => {
    const deltas = ["안녕", "하세요. ", "여러 ", "모델 ", "시험", "입니다", "."];
    const lines = [
      JSON.stringify({ type: "system", subtype: "init", session_id: "sess-long" }),
      ...deltas.map((t) => JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: t } } })),
      JSON.stringify({ type: "result", subtype: "success", is_error: false, result: deltas.join(""), session_id: "sess-long" }),
    ];
    fs.writeFileSync(path.join(fakeDir, "override-claude.jsonl"), lines.join("\n") + "\n");
    setMode("normal", "0.12");
    const conv = service.createConversation();
    const sent = await service.sendTurn(conv.id, { text: "길게", targets: [{ id: "claude" }], clientRequestId: rid() });
    const runId = sent.runs[0].id;
    await waitRun(conv.id, runId, (r) => r.text.length > 0 && r.text.length < deltas.join("").length);
    const mid = await service.getSnapshot(conv.id);
    const midRun = mid.runs.find((r) => r.id === runId)!;
    assert.equal(midRun.status, "running");
    // 스냅샷 텍스트 = lastEventId 까지의 delta 합(같은 시점)
    const upTo = allEvents(conv.id).filter((e) => e.id <= mid.lastEventId && e.type === "run.delta").map((e) => (e as { text: string }).text).join("");
    assert.equal(midRun.text, upTo);
    // 그 뒤 기록만 long-poll 로 읽어 화면 상태를 재구성한다
    let text = midRun.text;
    let cursor = mid.lastEventId;
    let finished: ChatRun | null = null;
    while (!finished) {
      const res = await service.readEvents(conv.id, cursor, 5);
      for (const ev of res.events) {
        assert.ok(ev.id > cursor);
        cursor = ev.id;
        if (ev.type === "run.delta") text += ev.text;
        if (ev.type === "run.replace") text = ev.text;
        if (ev.type === "run.finished") finished = ev.run;
      }
      assert.equal(res.lastEventId, cursor);
    }
    assert.equal(text, deltas.join(""));
    assert.equal(finished.text, deltas.join(""));
  });

  it("출력 도중 재시작(싱글턴 초기화) 뒤 이어 읽어도 같은 줄이 두 번 기록되지 않는다", async () => {
    const deltas = Array.from({ length: 12 }, (_, i) => `조각${i}|`);
    const lines = [
      JSON.stringify({ type: "system", subtype: "init", session_id: "sess-restart" }),
      ...deltas.map((t) => JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: t } } })),
      JSON.stringify({ type: "result", subtype: "success", is_error: false, result: deltas.join(""), session_id: "sess-restart" }),
    ];
    fs.writeFileSync(path.join(fakeDir, "override-claude.jsonl"), lines.join("\n") + "\n");
    setMode("normal", "0.08");
    const conv = service.createConversation();
    const sent = await service.sendTurn(conv.id, { text: "재시작", targets: [{ id: "claude" }], clientRequestId: rid() });
    const runId = sent.runs[0].id;
    await waitRun(conv.id, runId, (r) => r.text.split("|").length > 3);
    const before = rawRun(runId);
    assert.ok(before.outOffset > 0);
    runner.resetChatRuntimeForTests(); // 서버 재시작 흉내: 타이머·DB 연결을 버린다
    await sleep(150);
    runner.resetChatRuntimeForTests();
    runner.configureChat({ summarizer: null });
    const snap = await waitRunsDone(conv.id);
    const run = snap.runs[0];
    assert.equal(run.status, "done");
    assert.equal(run.text, deltas.join(""));
    const joined = allEvents(conv.id).filter((e) => e.type === "run.delta").map((e) => (e as { text: string }).text).join("");
    assert.equal(joined, deltas.join(""), "delta 가 빠지거나 겹치지 않는다");
    assert.equal(rawRun(runId).outOffset, fs.statSync(runner.runFiles(runId).out).size);
  });

  it("부분 줄·한글 멀티바이트 중간까지만 쓰인 출력도 깨지지 않는다", async () => {
    setMode("silent");
    const conv = service.createConversation();
    const sent = await service.sendTurn(conv.id, { text: "부분", targets: [{ id: "claude" }], clientRequestId: rid() });
    const runId = sent.runs[0].id;
    await waitRun(conv.id, runId, () => rawRun(runId).pid !== null);
    const out = runner.runFiles(runId).out;
    const line = (t: string) => JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: t } } }) + "\n";
    const full = Buffer.from(line("안녕") + line("하세요"), "utf8");
    const cut = full.indexOf(Buffer.from("하", "utf8")) + 2; // '하' 3바이트 중 2바이트까지
    fs.appendFileSync(out, full.subarray(0, cut));
    runner.syncCliRun(runId);
    assert.equal(rawRun(runId).text, "안녕");
    assert.equal(rawRun(runId).outOffset, Buffer.byteLength(line("안녕")));
    runner.syncCliRun(runId);
    assert.equal(rawRun(runId).text, "안녕", "다시 읽어도 같은 줄을 두 번 넣지 않는다");
    fs.appendFileSync(out, full.subarray(cut));
    runner.syncCliRun(runId);
    assert.equal(rawRun(runId).text, "안녕하세요");
    assert.ok(!rawRun(runId).text.includes("�"));
    const stopped = await service.stopChatRun(runId);
    assert.equal(stopped.run.status, "interrupted");
    assert.equal(stopped.run.text, "안녕하세요");
    const deltas = allEvents(conv.id).filter((e) => e.type === "run.delta").map((e) => (e as { text: string }).text);
    assert.deepEqual(deltas, ["안녕", "하세요"]);
  });

  it("같은 clientRequestId 재전송 → turn·run 이 늘지 않는다", async () => {
    setMode("silent");
    const conv = service.createConversation();
    const id = rid();
    const body = { text: "한 번만", targets: [{ id: "claude" }, { id: "codex" }], clientRequestId: id };
    const a = await service.sendTurn(conv.id, body);
    const b = await service.sendTurn(conv.id, body);
    const c = await service.sendTurn(conv.id, { ...body, text: "내용이 달라도 같은 접수 번호면 처음 것" });
    assert.equal(b.turn.id, a.turn.id);
    assert.equal(c.turn.id, a.turn.id);
    assert.deepEqual(b.runs.map((r) => r.id), a.runs.map((r) => r.id));
    assert.equal(b.lastEventId, a.lastEventId);
    const counts = db.chatDb().prepare(`SELECT (SELECT COUNT(*) FROM chat_turns) AS t, (SELECT COUNT(*) FROM chat_runs) AS r`).get() as { t: number; r: number };
    assert.deepEqual({ ...counts }, { t: 1, r: 2 });
    // 다른 대화에서 같은 번호 → 거절
    const other = service.createConversation();
    await assert.rejects(service.sendTurn(other.id, body), (e: unknown) => (e as { status: number }).status === 409);
    for (const r of a.runs) await service.stopChatRun(r.id);
  });

  it("실행 중인 대상에 재전송 → 409(busyTargets), 다른 대상은 접수", async () => {
    setMode("silent");
    const conv = service.createConversation();
    const first = await service.sendTurn(conv.id, { text: "첫", targets: [{ id: "claude" }], clientRequestId: rid() });
    await assert.rejects(
      service.sendTurn(conv.id, { text: "둘", targets: [{ id: "claude" }, { id: "codex" }], clientRequestId: rid() }),
      (e: unknown) => {
        const err = service.toHttpError(e);
        assert.equal(err.status, 409);
        assert.deepEqual(err.body.busyTargets, ["claude"]);
        return true;
      }
    );
    const ok = await service.sendTurn(conv.id, { text: "셋", targets: [{ id: "codex" }], clientRequestId: rid() });
    assert.equal(ok.runs[0].target, "codex");
    // 다른 대화의 같은 대상은 무관
    const conv2 = service.createConversation();
    const other = await service.sendTurn(conv2.id, { text: "다른 대화", targets: [{ id: "claude" }], clientRequestId: rid() });
    for (const r of [...first.runs, ...ok.runs, ...other.runs]) await service.stopChatRun(r.id);
  });

  it("종합: 끝난 답 둘 이상일 때만, 같은 대상 세션에서 다른 답을 붙여 실행", async () => {
    const conv = service.createConversation();
    const sent = await service.sendTurn(conv.id, { text: "비교 질문", targets: [{ id: "claude" }, { id: "codex" }], clientRequestId: rid() });
    await assert.rejects(service.synthesizeTurn(conv.id, sent.turn.id, { target: { id: "claude" }, clientRequestId: rid() }), (e: unknown) => (e as { status: number }).status === 400 || (e as { status: number }).status === 409);
    await waitRunsDone(conv.id);
    const synId = rid();
    const syn = await service.synthesizeTurn(conv.id, sent.turn.id, { target: { id: "claude" }, clientRequestId: synId });
    const again = await service.synthesizeTurn(conv.id, sent.turn.id, { target: { id: "claude" }, clientRequestId: synId });
    assert.equal(again.run.id, syn.run.id);
    assert.equal(syn.run.kind, "synthesis");
    const snap = await waitRunsDone(conv.id);
    assert.equal(snap.runs.filter((r) => r.kind === "synthesis").length, 1);
    const call = argsLog().filter((a) => a[0] === "claude")[1];
    assert.deepEqual(call.slice(-2), ["--resume", "11111111-1111-4111-8111-111111111111"]);
    const prompt = call[call.indexOf("-p") + 1];
    assert.ok(prompt.includes("(Codex 답) 5"));
    assert.ok(prompt.endsWith("답에 없는 내용을 지어내지 마십시오."));
    // 어느 질문을 종합하는지와 그 답 전부(자기 답 포함)가 요청 안에 들어 있어야 한다.
    assert.ok(prompt.includes("(질문 1) 비교 질문"));
    assert.ok(prompt.includes("(Claude Code 답)"));
    assert.ok(prompt.includes("위 (질문 1)에 대한 답들을 종합하십시오."));
  });

  it("중단 → interrupted(부분 답 보존), exit≠0 → error, pid 죽고 exit 파일 없음 → interrupted", async () => {
    // 중단
    setMode("silent");
    const conv = service.createConversation();
    const s1 = await service.sendTurn(conv.id, { text: "중단", targets: [{ id: "agy" }], clientRequestId: rid() });
    const r1 = s1.runs[0].id;
    await waitRun(conv.id, r1, () => rawRun(r1).pid !== null);
    fs.appendFileSync(runner.runFiles(r1).out, JSON.stringify({ event: "step_update", step_update: { step_type: "agent_response", text_delta: "부분 답" } }) + "\n");
    const pid = rawRun(r1).pid!;
    const stopped = await service.stopChatRun(r1);
    assert.equal(stopped.run.status, "interrupted");
    assert.equal(stopped.run.text, "부분 답");
    await sleep(100);
    assert.throws(() => process.kill(pid, 0), "프로세스 그룹이 종료됐다");
    assert.equal((await service.stopChatRun(r1)).run.status, "interrupted", "두 번 눌러도 같다");

    // exit≠0
    setMode("fail");
    const s2 = await service.sendTurn(conv.id, { text: "실패", targets: [{ id: "codex" }], clientRequestId: rid() });
    const snap2 = await waitRunsDone(conv.id);
    const failed = snap2.runs.find((r) => r.id === s2.runs[0].id)!;
    assert.equal(failed.status, "error");
    assert.match(failed.errorText ?? "", /boom: 실패했습니다/);
    assert.equal(failed.text, "");

    // pid 강제 종료(SIGKILL) → exit 파일 없음 → interrupted
    setMode("silent");
    const s3 = await service.sendTurn(conv.id, { text: "강제 종료", targets: [{ id: "claude" }], clientRequestId: rid() });
    const r3 = s3.runs[0].id;
    await waitRun(conv.id, r3, () => rawRun(r3).pid !== null);
    process.kill(-rawRun(r3).pid!, "SIGKILL");
    const dead = await waitRun(conv.id, r3, (r) => r.status !== "running");
    assert.equal(dead.status, "interrupted");
    assert.ok(!fs.existsSync(runner.runFiles(r3).exit));
  });

  it("준비 중 서버가 죽어 pid 없이 2분 넘게 남은 run → 조회 때 interrupted", async () => {
    const conv = service.createConversation();
    const old = new Date(Date.now() - 3 * 60_000).toISOString();
    db.tx((d) => {
      d.prepare(`INSERT INTO chat_turns (id, conversation_id, seq, text, targets_json, client_request_id, created_at) VALUES ('t-old', ?, 1, 'q', '[]', 'old-req', ?)`).run(conv.id, old);
      d.prepare(`INSERT INTO chat_runs (id, conversation_id, turn_id, target, kind, status, started_at) VALUES ('r-old', ?, 't-old', 'claude', 'answer', 'running', ?)`).run(conv.id, old);
    });
    const snap = await service.getSnapshot(conv.id);
    assert.equal(snap.runs[0].status, "interrupted");
    assert.equal(snap.conversation.running, false);
  });

  it("기록 읽기 wait: 실행 중이면 새 기록 알림으로 깨어나고, abort 하면 바로 끝난다", async () => {
    setMode("silent");
    const conv = service.createConversation();
    const sent = await service.sendTurn(conv.id, { text: "대기", targets: [{ id: "claude" }], clientRequestId: rid() });
    const runId = sent.runs[0].id;
    await waitRun(conv.id, runId, () => rawRun(runId).pid !== null);
    const base = (await service.getSnapshot(conv.id)).lastEventId;
    const ac = new AbortController();
    const t0 = Date.now();
    setTimeout(() => ac.abort(), 150);
    const aborted = await service.readEvents(conv.id, base, 20, ac.signal);
    assert.ok(Date.now() - t0 < 2000);
    assert.deepEqual(aborted.events, []);
    assert.equal(aborted.lastEventId, base);
    assert.equal(aborted.running, true);
    setTimeout(() => {
      fs.appendFileSync(runner.runFiles(runId).out, JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "깨움" } } }) + "\n");
    }, 200);
    const t1 = Date.now();
    const woke = await service.readEvents(conv.id, base, 20);
    assert.ok(Date.now() - t1 < 5000);
    assert.equal(woke.events.length, 1);
    assert.equal(woke.events[0].type, "run.delta");
    await service.stopChatRun(runId);
    await assert.rejects(service.readEvents(conv.id, "-1", 0), (e: unknown) => service.toHttpError(e).status === 400);
  });

  it("대상 목록: 모델·강도(실제 설정 파일 모양), 고른 모델·강도는 CLI 인자로, 비우면 인자 없음, 목록에 없으면 400", async () => {
    const targets = await service.listTargets();
    const by = Object.fromEntries(targets.map((t) => [t.id, t]));
    assert.deepEqual(by.claude.models?.map((m) => m.id), ["fable", "opus", "sonnet", "haiku"]);
    assert.deepEqual(by.claude.models?.[0].efforts, ["low", "medium", "high", "xhigh", "max"]);
    assert.equal(by.claude.defaultModel, "opus");
    assert.deepEqual(by.codex.models?.map((m) => m.id), ["gpt-6.1-terra", "gpt-6-luna"], "visibility=list 만");
    assert.equal(by.codex.defaultModel, "gpt-6.1-terra");
    assert.equal(by.codex.models?.[0].defaultEffort, "high", "config 의 model_reasoning_effort");
    assert.deepEqual(by.agy.models, [
      { id: "gemini-4-neon", label: "Gemini 4 Neon", efforts: ["low", "high"], defaultEffort: "low" },
      { id: "gemini-pro-orchestrator", label: "Orchestrator (Carbon)" },
    ]);

    const conv = service.createConversation();
    await service.sendTurn(conv.id, {
      text: "모델 고르기",
      targets: [{ id: "claude", model: "haiku", effort: "low" }, { id: "codex", model: "gpt-6-luna", effort: "medium" }, { id: "agy", model: "gemini-4-neon", effort: "high" }],
      clientRequestId: rid(),
    });
    const snap = await waitRunsDone(conv.id);
    const run = (t: string) => snap.runs.find((r) => r.target === t)!;
    assert.deepEqual([run("claude").model, run("claude").effort], ["haiku", "low"]);
    assert.deepEqual([run("agy").model, run("agy").effort], ["gemini-4-neon", "high"]);
    assert.deepEqual(snap.turns[0].targets[0], { id: "claude", model: "haiku", effort: "low" });
    const call = (name: string, i = 0) => argsLog().filter((a) => a[0] === name)[i];
    const c = call("claude");
    assert.equal(c[c.indexOf("--model") + 1], "haiku");
    assert.equal(c[c.indexOf("--effort") + 1], "low");
    const x = call("codex");
    assert.equal(x[x.indexOf("-m") + 1], "gpt-6-luna");
    assert.ok(x.includes('model_reasoning_effort="medium"'));
    assert.equal(x[x.length - 2], "--");
    const a = call("agy");
    assert.equal(a[a.indexOf("--model") + 1], "gemini-4-neon-high");

    // 비우면 인자를 붙이지 않는다(도구 기본값). 이어가기에서도 모델을 바꿀 수 있다(실측: 세 CLI 모두 됨).
    await service.sendTurn(conv.id, { text: "기본값", targets: [{ id: "claude" }, { id: "codex" }, { id: "agy", model: "gemini-4-neon" }], clientRequestId: rid() });
    const snap2 = await waitRunsDone(conv.id);
    const c2 = call("claude", 1);
    assert.ok(!c2.includes("--model") && !c2.includes("--effort"));
    assert.ok(c2.includes("--resume"));
    const x2 = call("codex", 1);
    assert.ok(!x2.includes("-m") && !x2.some((v) => v.startsWith("model_reasoning_effort")));
    const a2 = call("agy", 1);
    assert.equal(a2[a2.indexOf("--model") + 1], "gemini-4-neon-low", "강도를 비우면 그 계열의 defaultEffort(목록에 보이는 값)");
    const agy2 = snap2.runs.filter((r) => r.target === "agy")[1];
    assert.equal(agy2.effort, "low");
    assert.equal(snap2.runs.filter((r) => r.target === "claude")[1].model, undefined);

    for (const bad of [
      [{ id: "claude", model: "gpt-6-luna" }],
      [{ id: "claude", model: "haiku", effort: "ultra" }],
      [{ id: "codex", model: "gpt-hidden" }],
      [{ id: "codex", model: "gpt-6-luna", effort: "high" }],
      [{ id: "agy", effort: "low" }],
      [{ id: "agy", model: "gemini-pro-orchestrator", effort: "low" }],
      [{ id: "agy", model: "gemini-4-neon-low" }],
    ]) {
      await assert.rejects(service.sendTurn(conv.id, { text: "x", targets: bad, clientRequestId: rid() }), (e: unknown) => service.toHttpError(e).status === 400, JSON.stringify(bad));
    }
  });

  it("agy 모델 목록을 못 가져오면 models:[] + modelsNote, 모델을 고르면 400(지어낸 목록 없음)", async () => {
    models.resetAgyModelsCache(async () => { throw new Error("network down"); });
    try {
      const agy = (await service.listTargets()).find((t) => t.id === "agy")!;
      assert.equal(agy.available, true);
      assert.deepEqual(agy.models, []);
      assert.match(agy.modelsNote ?? "", /network down/);
      const conv = service.createConversation();
      await assert.rejects(service.sendTurn(conv.id, { text: "x", targets: [{ id: "agy", model: "gemini-4-neon" }], clientRequestId: rid() }), (e: unknown) => service.toHttpError(e).status === 400);
    } finally {
      models.resetAgyModelsCache(async () => "gemini-4-neon-high\tGemini 4 Neon (High)\ngemini-4-neon-low\tGemini 4 Neon (Low)\ngemini-pro-orchestrator\tOrchestrator (Carbon)\n");
    }
  });

  it("실제 모델 이름(servedModel)·토큰·첫 출력 시각·속도: 아는 값만 채우고 모르면 비운다", async () => {
    const deltas = ["하나 ", "둘 ", "셋"];
    const lines = [
      JSON.stringify({ type: "system", subtype: "init", session_id: "sess-model", model: "claude-haiku-5-5" }),
      ...deltas.map((t) => JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: t } } })),
      JSON.stringify({ type: "result", subtype: "success", is_error: false, result: deltas.join(""), session_id: "sess-model", usage: { input_tokens: 10, output_tokens: 40 }, total_cost_usd: 0.01 }),
    ];
    fs.writeFileSync(path.join(fakeDir, "override-claude.jsonl"), lines.join("\n") + "\n");
    setMode("normal", "0.35");
    const conv = service.createConversation();
    await service.sendTurn(conv.id, { text: "셋까지", targets: [{ id: "claude", model: "haiku" }, { id: "codex" }], clientRequestId: rid() });
    const snap = await waitRunsDone(conv.id);
    const claude = snap.runs.find((r) => r.target === "claude")!;
    assert.equal(claude.servedModel, "claude-haiku-5-5");
    assert.equal(claude.usage?.outputTokens, 40);
    assert.ok(claude.usage?.firstOutputAt && Date.parse(claude.usage.firstOutputAt) <= Date.parse(claude.finishedAt!));
    const secs = (Date.parse(claude.finishedAt!) - Date.parse(claude.usage!.firstOutputAt!)) / 1000;
    assert.ok(secs >= 0.2, `구간 ${secs}`);
    assert.ok(Math.abs(claude.usage!.tokensPerSec! - 40 / secs) < 0.11);
    const codex = snap.runs.find((r) => r.target === "codex")!;
    assert.equal(codex.servedModel, undefined, "codex 는 출력에 모델 이름이 없다");
    assert.equal(codex.usage?.outputTokens, 5);
    // 구간이 0.2초 미만이거나 출력 토큰을 모르면 속도를 비운다(0 으로 쓰지 않는다).
    assert.equal(runner.withSpeed({ outputTokens: 5, firstOutputAt: "2026-12-09T00:00:00.000Z" }, "2026-12-09T00:00:00.100Z")?.tokensPerSec, undefined);
    assert.equal(runner.withSpeed({ firstOutputAt: "2026-12-09T00:00:00.000Z" }, "2026-12-09T00:00:09.000Z")?.tokensPerSec, undefined);
    assert.equal(runner.withSpeed({ outputTokens: 30 }, "2026-12-09T00:00:09.000Z")?.tokensPerSec, undefined);
    assert.equal(runner.withSpeed({ outputTokens: 30, firstOutputAt: "2026-12-09T00:00:00.000Z" }, "2026-12-09T00:00:03.000Z")?.tokensPerSec, 10);
    assert.equal(runner.withSpeed(null, "2026-12-09T00:00:03.000Z"), null);
    // 덩어리로 오는 대상(codex·agy)은 속도를 내지 않는다.
    assert.equal(runner.withSpeed({ outputTokens: 30, firstOutputAt: "2026-12-09T00:00:00.000Z" }, "2026-12-09T00:00:03.000Z", false)?.tokensPerSec, undefined);
    assert.equal(runner.withSpeed({ outputTokens: 30, firstOutputAt: "2026-12-09T00:00:00.000Z" }, "2026-12-09T00:00:00.800Z")?.tokensPerSec, undefined);
    // 생각 토큰은 출력 토큰의 내역이고 첫 글은 생각 뒤에 나온다 — 글의 토큰만 글이 나온 시간으로 나눈다.
    // (실제로 본 값: 출력 14813·생각 14386, 글이 나온 구간 2.752초. 전에는 14813 ÷ 2.752 = 5382.6 으로 나왔다.)
    const thought = { outputTokens: 14813, thinkingTokens: 14386, firstOutputAt: "2026-12-10T10:57:39.707Z" };
    assert.equal(runner.withSpeed(thought, "2026-12-10T10:57:42.459Z")?.tokensPerSec, 155.2);
    assert.equal(runner.withSpeed({ outputTokens: 60, thinkingTokens: 30, firstOutputAt: "2026-12-09T00:00:00.000Z" }, "2026-12-09T00:00:03.000Z")?.tokensPerSec, 10);
    // 생각 조각은 왔는데 생각 토큰 수를 모르거나, 생각 토큰이 출력 이상이면 글의 토큰 수를 알 수 없다 — 비운다.
    assert.equal(runner.withSpeed({ outputTokens: 30, thinkingUncounted: true, firstOutputAt: "2026-12-09T00:00:00.000Z" }, "2026-12-09T00:00:03.000Z")?.tokensPerSec, undefined);
    assert.equal(runner.withSpeed({ outputTokens: 30, thinkingTokens: 30, firstOutputAt: "2026-12-09T00:00:00.000Z" }, "2026-12-09T00:00:03.000Z")?.tokensPerSec, undefined);
    assert.equal(runner.withSpeed({ outputTokens: 30, thinkingTokens: 45, firstOutputAt: "2026-12-09T00:00:00.000Z" }, "2026-12-09T00:00:03.000Z")?.tokensPerSec, undefined);
  });

  it("context length: 목록의 값 → 실행이 알려 주면 그 값으로 바뀐다. 알려 주지 않는 도구는 비어 있다", async () => {
    // 실행 전: Codex 는 모델 목록(models_cache)의 값만, Claude Code·Agy 는 값이 없다.
    const before = Object.fromEntries((await service.listTargets()).map((t) => [t.id, t]));
    assert.deepEqual(before.codex.models?.map((m) => m.context), [{ tokens: 475_000, source: "list" }, undefined]);
    assert.deepEqual(before.codex.defaultContext, { tokens: 475_000, source: "list" });
    assert.equal(before.claude.defaultContext, undefined);
    assert.equal(before.claude.models?.some((m) => m.context), false);
    assert.equal(before.agy.defaultContext, undefined);
    assert.equal(before.agy.models?.some((m) => m.context), false);

    // Claude Code 는 끝 줄(modelUsage), Codex 는 세션 기록(model_context_window)으로 알려 준다.
    fs.copyFileSync(path.join(FIXTURES, "claude-result-context.jsonl"), path.join(fakeDir, "override-claude.jsonl"));
    const sessions = path.join(root, `codex-sessions-${caseNo}`);
    const now = new Date();
    const day = path.join(sessions, String(now.getFullYear()), String(now.getMonth() + 1).padStart(2, "0"), String(now.getDate()).padStart(2, "0"));
    fs.mkdirSync(day, { recursive: true });
    fs.writeFileSync(path.join(day, "rollout-x-22222222-2222-7222-8222-222222222222.jsonl"), [
      { timestamp: "2099-01-01T00:00:00.000Z", type: "turn_context", payload: { model: "gpt-6.1-terra", effort: "high" } },
      { timestamp: "2099-01-01T00:00:00.100Z", type: "event_msg", payload: { type: "task_started", model_context_window: 258_400 } },
      { timestamp: "2099-01-01T00:00:05.000Z", type: "event_msg", payload: { type: "token_count", info: { model_context_window: 258_400 } } },
    ].map((l) => JSON.stringify(l)).join("\n") + "\n");
    process.env.MMC_CODEX_SESSIONS_DIR = sessions;
    try {
      const conv = service.createConversation();
      await service.sendTurn(conv.id, { text: "여섯", targets: [{ id: "claude" }, { id: "codex" }, { id: "agy" }], clientRequestId: rid() });
      const snap = await waitRunsDone(conv.id);
      const run = (id: string) => snap.runs.find((r) => r.target === id)!;
      assert.equal(run("claude").usage?.contextWindow, 1_000_000);
      assert.equal(run("claude").servedModel, "claude-opus-5-5");
      assert.equal(run("codex").usage?.contextWindow, 258_400);
      assert.equal(run("codex").servedModel, "gpt-6.1-terra");
      assert.equal(run("agy").usage?.contextWindow, undefined, "Agy 는 알려 주지 않는다");

      // 저장: 대상 + 요청한 모델(비웠으면 "") + 실제 모델.
      const stored = (id: string) => Object.fromEntries(Object.entries(db.readTx((d) => db.listModelContext(d, id))).map(([model, value]) => [model, value.tokens]));
      assert.deepEqual(stored("claude"), { "": 1_000_000, "claude-opus-5-5": 1_000_000 });
      assert.deepEqual(stored("codex"), { "": 258_400, "gpt-6.1-terra": 258_400 });
      assert.deepEqual(stored("agy"), {});
      // 그 값을 알려 준 실행이 실제로 쓴 모델도 함께 남는다.
      assert.deepEqual(Object.values(db.readTx((d) => db.listModelContext(d, "codex"))).map((value) => value.served), ["gpt-6.1-terra", "gpt-6.1-terra"]);

      // 고르는 곳: 모델을 비우고 보낼 때의 값이 생기고, Codex 의 그 모델은 목록의 값 대신 실행이 알려 준 값을 쓴다.
      const after = Object.fromEntries((await service.listTargets()).map((t) => [t.id, t]));
      assert.deepEqual(after.claude.defaultContext, { tokens: 1_000_000, source: "run" });
      assert.equal(after.claude.models?.some((m) => m.context), false, "별칭(opus)으로 보낸 적이 없으면 그 줄은 비어 있다");
      assert.deepEqual(after.codex.models?.map((m) => m.context), [{ tokens: 258_400, source: "run" }, undefined]);
      assert.deepEqual(after.codex.defaultContext, { tokens: 258_400, source: "run" });
      assert.equal(after.agy.defaultContext, undefined);

      // 모델을 골라 보내면 그 모델 줄에 값이 붙는다.
      await service.sendTurn(conv.id, { text: "한 번 더", targets: [{ id: "claude", model: "opus" }], clientRequestId: rid() });
      await waitRunsDone(conv.id);
      const picked = await service.targetInfo("claude");
      assert.deepEqual(picked.models?.map((m) => `${m.id}:${m.context?.tokens ?? "-"}:${m.context?.source ?? "-"}`), ["fable:-:-", "opus:1000000:run", "sonnet:-:-", "haiku:-:-"]);
      // served 칸이 없던 표(이 기능의 첫 모양)도 열린다: 칸을 더하고 있던 값은 그대로 읽는다.
      db.closeChatDb();
      const raw = new DatabaseSync(process.env.MMC_DB!);
      raw.exec(`ALTER TABLE chat_model_context DROP COLUMN served`);
      raw.close();
      assert.deepEqual(stored("claude"), { "": 1_000_000, "claude-opus-5-5": 1_000_000, opus: 1_000_000 });
      assert.deepEqual((await service.targetInfo("claude")).defaultContext, { tokens: 1_000_000, source: "run" });
    } finally {
      delete process.env.MMC_CODEX_SESSIONS_DIR;
    }
  });

  it("agy 사용량은 이 실행의 단계 합(result 의 대화 누적 값을 쓰지 않는다)", async () => {
    const conv = service.createConversation();
    await service.sendTurn(conv.id, { text: "1", targets: [{ id: "agy" }], clientRequestId: rid() });
    await waitRunsDone(conv.id);
    await service.sendTurn(conv.id, { text: "2", targets: [{ id: "agy" }], clientRequestId: rid() });
    const snap = await waitRunsDone(conv.id);
    assert.deepEqual(snap.runs.map((r) => [r.usage?.inputTokens, r.usage?.outputTokens]), [[14827, 36], [2315, 25]]);
  });

  it("남은 한도: Claude Code 는 실행이 알려 준 값을 남기고, Agy 는 실행이 끝난 뒤에 물어 그 모델의 묶음만 붙인다", async () => {
    const quota = await import("../src/lib/chat/toolQuota.ts");
    const usageFile = path.join(fakeDir, "usage-agy.json");
    const usageCalls = () => (fs.existsSync(path.join(fakeDir, "usage-calls")) ? fs.readFileSync(path.join(fakeDir, "usage-calls"), "utf8").trim().split("\n").length : 0);
    const reset = new Date(Date.now() + 3 * 3_600_000).toISOString();
    // 앞 시험의 실행이 늦게 남긴 물음이 섞이지 않게 잠깐 기다렸다가 센다.
    await sleep(150);
    fs.rmSync(path.join(fakeDir, "usage-calls"), { force: true });
    try {
      // Claude Code 의 실제 출력 모양(2026-12-09)에 지어낸 숫자: 결과 줄 앞에 창별 사용률이 온다.
      const lines = fs.readFileSync(path.join(FIXTURES, "claude-turn1.jsonl"), "utf8").trimEnd().split("\n");
      const soon = Math.floor(Date.now() / 1000) + 3600;
      lines.splice(lines.length - 1, 0, JSON.stringify({ type: "rate_limit_event", rate_limit_info: { status: "allowed", unifiedWindows: { five_hour: { utilization: 0.68, resetsAt: soon }, seven_day: { utilization: 0.39, resetsAt: soon + 86_400 } } } }));
      fs.writeFileSync(path.join(fakeDir, "override-claude.jsonl"), lines.join("\n") + "\n");
      // 도구가 한도를 알려 주지 못하면 실행 기록에 아무것도 붙지 않는다.
      const conv = service.createConversation();
      await service.sendTurn(conv.id, { text: "1", targets: [{ id: "agy" }, { id: "claude" }], clientRequestId: rid() });
      const first = await waitRunsDone(conv.id);
      for (let i = 0; i < 100 && usageCalls() === 0; i += 1) await sleep(20);
      assert.equal(usageCalls(), 1, "끝난 뒤에 한 번 묻는다");
      await sleep(100);
      assert.equal((await service.getSnapshot(conv.id)).runs.find((r) => r.target === "agy")!.usage?.limits, undefined);
      assert.equal(quota.quotaOf("agy"), undefined);
      // Claude Code: 실행 출력(rate_limit_event)의 값이 마지막 값으로 남는다.
      const claude = first.runs.find((r) => r.target === "claude")!;
      assert.deepEqual(claude.usage?.limits?.map((limit) => [limit.window, limit.usedPct]), [["5h", 68], ["7d", 39]]);
      const kept = db.readTx((d) => db.listToolQuota(d, "claude", ""));
      assert.deepEqual(kept.map((row) => [row.window, row.usedPct, row.resetsAt]).sort(), claude.usage!.limits!.map((limit) => [limit.window, limit.usedPct, limit.resetsAt]).sort());
      assert.deepEqual(kept.map((row) => row.at), kept.map(() => claude.finishedAt), "읽은 시각은 그 실행이 끝난 때다");
      assert.deepEqual(quota.quotaOf("claude")?.windows.map((item) => [item.window, item.remainingPct]), [["5h", 32], ["7d", 61]]);

      // 알려 주면: 그 실행의 모델이 드는 묶음만 붙고, 같은 실행의 run.finished 가 한 번 더 간다.
      fs.writeFileSync(usageFile, JSON.stringify({ command: { data: { description: "someone@example.invalid", groups: [
        { name: "Gemini Models", description: "Models within this group: Gemini 4 Neon", buckets: [{ window: "weekly", remaining_fraction: 0.42, reset_time: reset }, { window: "5h", remaining_fraction: 0.9 }] },
        { name: "Claude and GPT models", description: "Models within this group: Claude Opus 5.5", buckets: [{ window: "5h", remaining_fraction: 0.2 }] },
      ] } } }));
      const sent = await service.sendTurn(conv.id, { text: "2", targets: [{ id: "agy", model: "gemini-4-neon", effort: "high" }], clientRequestId: rid() });
      await waitRunsDone(conv.id);
      const runId = sent.runs[0].id;
      let limits: NonNullable<ChatRun["usage"]>["limits"];
      for (let i = 0; i < 150; i += 1) {
        limits = (await service.getSnapshot(conv.id)).runs.find((r) => r.id === runId)!.usage?.limits;
        if (limits) break;
        await sleep(20);
      }
      assert.deepEqual(limits, [{ group: "Gemini", window: "7d", usedPct: 58, resetsAt: reset }, { group: "Gemini", window: "5h", usedPct: 10 }]);
      const finished = (await service.readEvents(conv.id, 0, 0)).events.filter((e: ChatEvent) => e.type === "run.finished" && e.run.id === runId);
      assert.equal(finished.length, 2);
      assert.equal((finished[1] as Extract<ChatEvent, { type: "run.finished" }>).run.usage?.limits?.length, 2);
      // 설정 화면이 보일 마지막 값에는 묶음 전부가 남는다. 계정 정보는 어디에도 없다.
      assert.deepEqual(quota.quotaOf("agy")?.windows.map((item) => `${item.group}/${item.window}:${item.remainingPct}`), ["Gemini/5h:90", "Gemini/7d:42", "Claude · GPT/5h:20"]);
      assert.equal(/someone|example/.test(JSON.stringify([await service.getSnapshot(conv.id), quota.quotaOf("agy")])), false);
    } finally {
      fs.rmSync(usageFile, { force: true });
      fs.rmSync(path.join(fakeDir, "usage-calls"), { force: true });
    }
  });

  it("구독 계정: 계정을 바꾸면 새 세션으로 보내고 앞 대화를 붙인다. 도는 중인 실행은 시작할 때의 계정으로 끝난다", async () => {
    const accounts = await import("../src/lib/chat/accounts.ts");
    const quota = await import("../src/lib/chat/toolQuota.ts");
    const personal = accounts.addAccount("claude", "개인");
    const work = accounts.addAccount("codex", "회사");
    const personalDir = accounts.accountDir("claude", personal.id);
    const workDir = accounts.accountDir("codex", work.id);
    const confLog = () => fs.readFileSync(path.join(fakeDir, `conf-${caseNo}.log`), "utf8").trim().split("\n").map((line) => line.split("|"));
    const claudeCalls = () => argsLog().filter((a) => a[0] === "claude");
    const promptOf = (call: string[]) => call[call.indexOf("-p") + 1];
    const SYSTEM = "11111111-1111-4111-8111-111111111111";
    const soon = Math.floor(Date.now() / 1000) + 3600;
    // 계정 폴더에서 도는 Claude Code 는 다른 세션 id 를 주고, 창별 사용률을 알려 준다.
    const accountOutput = (answer: string) => [
      { type: "system", subtype: "init", session_id: "sess-personal" },
      { type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: answer } }, session_id: "sess-personal" },
      { type: "rate_limit_event", rate_limit_info: { status: "allowed", unifiedWindows: { five_hour: { utilization: 0.2, resetsAt: soon }, seven_day: { utilization: 0.1, resetsAt: soon + 86_400 } } } },
      { type: "result", subtype: "success", is_error: false, result: answer, session_id: "sess-personal" },
    ].map((line) => JSON.stringify(line)).join("\n") + "\n";
    try {
      const conv = service.createConversation();
      // 1) 이 컴퓨터의 로그인으로 첫 질문.
      await service.sendTurn(conv.id, { text: "하나", targets: [{ id: "claude" }], clientRequestId: rid() });
      const first = (await waitRunsDone(conv.id)).runs[0];
      assert.equal(first.accountName, undefined);
      assert.deepEqual(confLog().at(-1), ["claude", "", ""]);

      // 2) 계정을 바꿔 둘째 질문: 옛 세션을 이어가지 않고(이어가기 인자 없음) 앞 질문과 답을 붙여 보낸다.
      accounts.selectAccount("claude", personal.id);
      fs.writeFileSync(path.join(fakeDir, "override-claude.jsonl"), accountOutput("둘째 답"));
      const sent2 = await service.sendTurn(conv.id, { text: "둘", targets: [{ id: "claude" }], clientRequestId: rid() });
      const run2 = (await waitRunsDone(conv.id)).runs.find((r) => r.id === sent2.runs[0].id)!;
      assert.equal(run2.status, "done");
      assert.equal(run2.accountName, "개인", "실행 기록에 계정 이름이 남는다");
      assert.deepEqual(confLog().at(-1), ["claude", personalDir, ""], "그 계정의 설정 폴더로 실행한다");
      assert.equal(claudeCalls()[1].includes("--resume"), false);
      const p2 = promptOf(claudeCalls()[1]);
      assert.ok(p2.includes("(질문 1) 하나") && p2.includes("(Claude Code 답) 5"), p2);
      assert.ok(p2.endsWith("[현재 질문]\n둘"));
      assert.equal(run2.carry.mode, "verbatim");
      // 세션은 계정마다 따로 남는다.
      assert.equal(db.getTargetSession(db.chatDb(), conv.id, "claude")?.sessionId, SYSTEM);
      assert.equal(db.getTargetSession(db.chatDb(), conv.id, "claude", personal.id)?.sessionId, "sess-personal");
      // 남은 한도도 그 계정의 것으로 남는다(이 컴퓨터의 로그인의 값이 되지 않는다).
      assert.deepEqual(quota.quotaOf("claude", personal.id)?.windows.map((item) => [item.window, item.remainingPct]), [["5h", 80], ["7d", 90]]);
      assert.equal(quota.quotaOf("claude"), undefined);

      // 3) 같은 계정으로 셋째 질문: 그 계정의 세션을 이어가고 다시 붙이지 않는다.
      const sent3 = await service.sendTurn(conv.id, { text: "셋", targets: [{ id: "claude" }], clientRequestId: rid() });
      const run3 = (await waitRunsDone(conv.id)).runs.find((r) => r.id === sent3.runs[0].id)!;
      assert.deepEqual(claudeCalls()[2].slice(-2), ["--resume", "sess-personal"]);
      assert.equal(run3.carry.mode, "none");

      // 4) 도는 중에 계정을 바꿔도 그 실행은 시작할 때의 계정으로 끝난다.
      setMode("normal", "0.15");
      const sent4 = await service.sendTurn(conv.id, { text: "넷", targets: [{ id: "claude" }], clientRequestId: rid() });
      await waitRun(conv.id, sent4.runs[0].id, () => rawRun(sent4.runs[0].id).pid !== null);
      accounts.selectAccount("claude", "");
      const run4 = (await waitRunsDone(conv.id)).runs.find((r) => r.id === sent4.runs[0].id)!;
      assert.equal(run4.status, "done");
      assert.equal(run4.accountName, "개인");
      assert.deepEqual(confLog().at(-1), ["claude", personalDir, ""]);
      setMode("normal");

      // 5) 이 컴퓨터의 로그인으로 돌아오면: 그 세션을 이어가고, 그 세션이 못 본 것(계정으로 주고받은 질문과 답)을 붙인다.
      fs.rmSync(path.join(fakeDir, "override-claude.jsonl"));
      const sent5 = await service.sendTurn(conv.id, { text: "다섯", targets: [{ id: "claude" }], clientRequestId: rid() });
      const run5 = (await waitRunsDone(conv.id)).runs.find((r) => r.id === sent5.runs[0].id)!;
      assert.equal(run5.accountName, undefined);
      assert.deepEqual(confLog().at(-1), ["claude", "", ""]);
      assert.deepEqual(claudeCalls()[4].slice(-2), ["--resume", SYSTEM]);
      const p5 = promptOf(claudeCalls()[4]);
      assert.ok(!p5.includes("(질문 1)"), "이 세션이 본 질문은 다시 붙이지 않는다");
      for (const part of ["(질문 2) 둘", "(Claude Code 답) 둘째 답", "(질문 3) 셋", "(질문 4) 넷"]) assert.ok(p5.includes(part), part);

      // Codex: 계정으로 돈 실행의 세션 기록(한도)은 그 계정의 폴더에서 읽는다. 모델 목록도 그 폴더의 것이다.
      accounts.selectAccount("codex", work.id);
      const noList = await service.targetInfo("codex");
      assert.deepEqual(noList.models, [], "그 계정의 폴더에 모델 목록이 없으면 이 컴퓨터의 목록을 대신 쓰지 않는다");
      assert.ok(noList.modelsNote);
      fs.writeFileSync(path.join(workDir, "models_cache.json"), JSON.stringify({ models: [{ slug: "gpt-account", display_name: "GPT Account", visibility: "list" }] }));
      fs.writeFileSync(path.join(workDir, "config.toml"), 'model = "gpt-account"\n');
      const listed = await service.targetInfo("codex");
      assert.deepEqual(listed.models?.map((m) => m.id), ["gpt-account"]);
      assert.equal(listed.defaultModel, "gpt-account");
      const now = new Date();
      const day = path.join(workDir, "sessions", String(now.getFullYear()), String(now.getMonth() + 1).padStart(2, "0"), String(now.getDate()).padStart(2, "0"));
      fs.mkdirSync(day, { recursive: true });
      fs.writeFileSync(path.join(day, "rollout-x-22222222-2222-7222-8222-222222222222.jsonl"), JSON.stringify({ timestamp: "2099-01-01T00:00:05.000Z", type: "event_msg", payload: { type: "token_count", rate_limits: { primary: { used_percent: 15, window_minutes: 10080, resets_at: soon + 86_400 }, secondary: null, plan_type: "plus" } } }) + "\n");
      const sentCodex = await service.sendTurn(conv.id, { text: "여섯", targets: [{ id: "codex" }], clientRequestId: rid() });
      const codexRun = (await waitRunsDone(conv.id)).runs.find((r) => r.id === sentCodex.runs[0].id)!;
      assert.equal(codexRun.accountName, "회사");
      assert.deepEqual(confLog().at(-1), ["codex", "", workDir]);
      assert.deepEqual(codexRun.usage?.limits?.map((limit) => [limit.window, limit.usedPct]), [["7d", 15]]);
      assert.deepEqual(quota.quotaOf("codex", work.id)?.windows.map((item) => [item.window, item.remainingPct]), [["7d", 85]]);
      assert.equal(quota.quotaOf("codex"), undefined);
      // 클로드의 모델 기본값도 쓰는 계정의 폴더에서 읽는다.
      accounts.selectAccount("claude", personal.id);
      assert.equal((await service.targetInfo("claude")).defaultModel, undefined);
      fs.writeFileSync(path.join(personalDir, "settings.json"), JSON.stringify({ model: "sonnet" }));
      assert.equal((await service.targetInfo("claude")).defaultModel, "sonnet");
      accounts.selectAccount("claude", "");
      assert.equal((await service.targetInfo("claude")).defaultModel, "opus");
    } finally {
      setMode("normal");
      accounts.selectAccount("claude", "");
      accounts.selectAccount("codex", "");
      accounts.forgetAccount("claude", personal.id);
      accounts.forgetAccount("codex", work.id);
    }
  });

  it("대화 목록·스냅샷의 참여 모델: 실행이 있는 대상, 처음 참여한 순서", async () => {
    const conv = service.createConversation();
    assert.deepEqual(conv.participants, []);
    const sent = await service.sendTurn(conv.id, { text: "처음", targets: [{ id: "codex" }, { id: "claude" }], clientRequestId: rid() });
    await waitRunsDone(conv.id);
    await service.sendTurn(conv.id, { text: "다음", targets: [{ id: "agy" }, { id: "claude" }], clientRequestId: rid() });
    await waitRunsDone(conv.id);
    await service.synthesizeTurn(conv.id, sent.turn.id, { target: { id: "agy" }, clientRequestId: rid() });
    const snap = await waitRunsDone(conv.id);
    assert.deepEqual(snap.conversation.participants, ["codex", "claude", "agy"]);
    assert.deepEqual(service.listConversations().find((c) => c.id === conv.id)?.participants, ["codex", "claude", "agy"]);
  });

  it("첨부: 검증·저장(0700/0600, 서버 id 이름)·전송 인자·앞 대화 붙이기", async () => {
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32, 1)]);
    const img = service.uploadAttachment({ name: "../../etc/화면.png", mime: "image/png", bytes: png }).attachment;
    assert.equal(img.kind, "image");
    assert.equal(img.mime, "image/png");
    assert.equal(img.name, "화면.png", "경로를 뗀 이름");
    assert.equal(img.url, `/api/chat/uploads/${img.id}`);
    const stored = service.readAttachment(img.id);
    assert.equal(path.dirname(stored.path), path.join(root, "uploads"));
    assert.equal(path.basename(stored.path), `${img.id}.png`);
    assert.equal(fs.statSync(stored.path).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.join(root, "uploads")).mode & 0o777, 0o700);
    const doc = service.uploadAttachment({ name: "보고서.pdf", mime: "text/html", bytes: Buffer.from("%PDF-1.4 ...") }).attachment;
    assert.equal(doc.kind, "file");
    assert.equal(doc.mime, "application/pdf", "mime 은 확장자로 정한다");
    const reject = (input: { name: string; mime: string; bytes: Uint8Array }, status = 400) =>
      assert.throws(() => service.uploadAttachment(input), (e: unknown) => service.toHttpError(e).status === status);
    reject({ name: "가짜.png", mime: "image/png", bytes: Buffer.from("<svg>not png</svg>") });
    reject({ name: "x.svg", mime: "image/svg+xml", bytes: Buffer.from("<svg/>") });
    reject({ name: "run.sh", mime: "text/plain", bytes: Buffer.from("echo") });
    reject({ name: "empty.txt", mime: "text/plain", bytes: new Uint8Array() });
    reject({ name: "big.txt", mime: "text/plain", bytes: new Uint8Array(20 * 1024 * 1024 + 1) }, 413);

    const conv = service.createConversation();
    await assert.rejects(service.sendTurn(conv.id, { text: "x", targets: [{ id: "claude" }], attachmentIds: ["없는-id"], clientRequestId: rid() }), (e: unknown) => service.toHttpError(e).status === 400);
    await assert.rejects(service.sendTurn(conv.id, { text: "x", targets: [{ id: "claude" }], attachmentIds: Array(6).fill(0).map((_, i) => `id-${i}`), clientRequestId: rid() }), (e: unknown) => service.toHttpError(e).status === 400);
    const sent = await service.sendTurn(conv.id, { text: "", targets: [{ id: "claude" }, { id: "codex" }], attachmentIds: [img.id, doc.id], clientRequestId: rid() });
    assert.deepEqual(sent.turn.attachments.map((a) => a.id), [img.id, doc.id]);
    const snap = await waitRunsDone(conv.id);
    assert.equal(snap.conversation.title, "화면.png", "글 없이 첨부만 보내면 첫 첨부 이름이 제목");
    assert.deepEqual(snap.turns[0].attachments, sent.turn.attachments);
    const docPath = service.readAttachment(doc.id).path;
    const c = argsLog().filter((a) => a[0] === "claude")[0];
    const cp = c[c.indexOf("-p") + 1];
    assert.equal(cp, `첨부 파일: ${stored.path}\n첨부 파일: ${docPath}`);
    assert.equal(c[c.indexOf("--add-dir") + 1], path.join(root, "uploads"));
    const x = argsLog().filter((a) => a[0] === "codex")[0];
    assert.ok(x.includes(`--image=${stored.path}`));
    assert.equal(x[x.length - 1], `첨부 파일: ${docPath}`, "codex: 이미지는 --image, 파일은 경로 줄");
    assert.ok(!x.includes("--add-dir"));
    // 다음 질문에서 agy 가 못 본 질문 1 은 "(첨부: 이름, 경로)" 줄과 함께 붙는다.
    await service.sendTurn(conv.id, { text: "이어서", targets: [{ id: "agy" }], clientRequestId: rid() });
    await waitRunsDone(conv.id);
    const a = argsLog().filter((v) => v[0] === "agy")[0];
    const ap = a[a.indexOf("-p") + 1];
    assert.ok(ap.includes(`(질문 1) \n(첨부: 화면.png, ${stored.path})\n(첨부: 보고서.pdf, ${docPath})`) || ap.includes(`(질문 1) (첨부: 화면.png, ${stored.path})\n(첨부: 보고서.pdf, ${docPath})`), ap);
    assert.ok(a.includes(path.join(root, "uploads")), "agy 에도 첨부 폴더를 --add-dir 로");
  });

  it("중간 개입: interrupt=true 면 실행 중인 고른 대상을 먼저 중단(부분 답 보존)하고 접수, 다음 질문에 (중단된 답)을 붙인다", async () => {
    setMode("silent");
    const conv = service.createConversation();
    const first = await service.sendTurn(conv.id, { text: "길게 답해", targets: [{ id: "claude" }, { id: "codex" }], clientRequestId: rid() });
    const claudeRun = first.runs.find((r) => r.target === "claude")!.id;
    const codexRun = first.runs.find((r) => r.target === "codex")!.id;
    await waitRun(conv.id, claudeRun, () => rawRun(claudeRun).pid !== null);
    fs.appendFileSync(runner.runFiles(claudeRun).out, [
      JSON.stringify({ type: "system", subtype: "init", session_id: "sess-int" }),
      JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "중간까지 쓴 답" } } }),
    ].join("\n") + "\n");
    const pid = rawRun(claudeRun).pid!;
    // interrupt 없이 → 409
    await assert.rejects(service.sendTurn(conv.id, { text: "끼어들기", targets: [{ id: "claude" }], clientRequestId: rid() }), (e: unknown) => service.toHttpError(e).status === 409);
    setMode("normal");
    const reqId = rid();
    const second = await service.sendTurn(conv.id, { text: "끼어들기", targets: [{ id: "claude" }], interrupt: true, clientRequestId: reqId });
    const stopped = rawRun(claudeRun);
    assert.equal(stopped.status, "interrupted");
    assert.equal(stopped.text, "중간까지 쓴 답");
    assert.throws(() => process.kill(pid, 0), "프로세스가 끝난 뒤 접수");
    assert.equal(rawRun(codexRun).status, "running", "고르지 않은 대상은 그대로");
    // 같은 접수 번호 재전송은 멱등(다시 멈추거나 만들지 않는다).
    const again = await service.sendTurn(conv.id, { text: "끼어들기", targets: [{ id: "claude" }], interrupt: true, clientRequestId: reqId });
    assert.equal(again.turn.id, second.turn.id);
    const done2 = await waitRun(conv.id, second.runs[0].id, (r) => r.status !== "running");
    assert.equal(done2.status, "done", JSON.stringify(done2));
    // 첫 실행은 곧바로 죽여 가짜 CLI 가 인자 기록 전에 끝났을 수 있다 — 프롬프트로 찾는다.
    const promptOf = (a: string[]) => a[a.indexOf("-p") + 1];
    const call = argsLog().filter((a) => a[0] === "claude" && promptOf(a).endsWith("끼어들기"))[0];
    assert.deepEqual(call.slice(-2), ["--resume", "sess-int"], "같은 세션을 이어간다(실측: 중단 뒤 이어가기 됨)");
    const prompt = call[call.indexOf("-p") + 1];
    assert.ok(prompt.includes("(Claude Code 중단된 답) 중간까지 쓴 답"), prompt);
    assert.ok(!prompt.includes("(질문 1)"), "질문은 이미 보냈다");
    // 한 번 붙였으면 다시 붙이지 않는다.
    await service.sendTurn(conv.id, { text: "셋째", targets: [{ id: "claude" }], clientRequestId: rid() });
    await waitRun(conv.id, (await service.getSnapshot(conv.id)).runs.at(-1)!.id, (r) => r.status !== "running");
    const p3 = argsLog().filter((a) => a[0] === "claude" && promptOf(a).endsWith("셋째"))[0];
    assert.ok(!promptOf(p3).includes("중단된 답"));
    await service.stopChatRun(codexRun);
    await assert.rejects(service.sendTurn(conv.id, { text: "x", targets: [{ id: "claude" }], interrupt: "yes", clientRequestId: rid() }), (e: unknown) => service.toHttpError(e).status === 400);
  });

  it("요청 가드: 내 컴퓨터 주소의 같은 출처 요청만 통과, 다른 출처·다른 호스트·출처 없는 쓰기는 거절", async () => {
    const { requestGuard } = await import("../src/lib/chat/requestGuard.ts");
    const req = (method: string, h: Record<string, string>) => ({ method, headers: { get: (n: string) => h[n.toLowerCase()] ?? null } });
    assert.equal(requestGuard(req("GET", { host: "127.0.0.1:3210", "sec-fetch-site": "same-origin" })), null);
    assert.equal(requestGuard(req("GET", { host: "localhost:3210" })), null, "주소창에서 연 읽기 요청");
    assert.equal(requestGuard(req("POST", { host: "127.0.0.1:3210", origin: "http://127.0.0.1:3210", "sec-fetch-site": "same-origin" })), null);
    assert.notEqual(requestGuard(req("GET", { host: "127.0.0.1:3210", "sec-fetch-site": "cross-site" })), null);
    assert.notEqual(requestGuard(req("POST", { host: "127.0.0.1:3210", origin: "http://evil.example" })), null);
    assert.notEqual(requestGuard(req("POST", { host: "127.0.0.1:3210" })), null, "출처 없는 쓰기");
    assert.notEqual(requestGuard(req("GET", { host: "evil.example" })), null, "다른 호스트 이름(DNS rebinding)");
  });
});
