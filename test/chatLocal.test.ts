import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import type { ChatEvent, ChatRun, ChatSnapshot } from "../src/lib/chat/types.ts";
import { buildLocalModelList, localConfigFromEnv, normalizeBaseUrl, reasonFromBody, usageFromOpenAi } from "../src/lib/chat/openaiCompat.ts";
import { buildLocalMessages } from "../src/lib/chat/localTool.ts";
import { parsePipelineText } from "../src/lib/chat/pipelineParse.ts";

/**
 * local 도구(OpenAI 호환 서버). node:http 로 띄운 가짜 서버만 부른다 — 실제 모델 서버는 부르지 않는다.
 */

describe("local — 설정·형식(순수 함수)", () => {
  it("주소는 http/https 만 받고 끝의 / 를 뗀다", () => {
    assert.equal(normalizeBaseUrl("http://localhost:11434/v1/"), "http://localhost:11434/v1");
    assert.equal(normalizeBaseUrl(" https://example.test/api/v1 "), "https://example.test/api/v1");
    assert.equal(normalizeBaseUrl("file:///etc/passwd"), null);
    assert.equal(normalizeBaseUrl("javascript:alert(1)"), null);
    assert.equal(normalizeBaseUrl("http://user:pw@localhost/v1"), null);
    assert.equal(normalizeBaseUrl("localhost:11434"), null);
    assert.equal(normalizeBaseUrl(""), null);
    assert.equal(localConfigFromEnv({}), null);
    assert.deepEqual(localConfigFromEnv({ MMC_OPENAI_BASE_URL: "http://localhost:1/v1", MMC_OPENAI_MODEL: " m " }), { baseUrl: "http://localhost:1/v1", model: "m" });
  });

  it("사용량: 서버가 준 값만 싣고 없는 값은 0 으로 채우지 않는다", () => {
    assert.deepEqual(usageFromOpenAi({ prompt_tokens: 12, completion_tokens: 34, completion_tokens_details: { reasoning_tokens: 5 }, prompt_tokens_details: { cached_tokens: 8 } }), {
      inputTokens: 12, outputTokens: 34, thinkingTokens: 5, cachedInputTokens: 8,
    });
    assert.deepEqual(usageFromOpenAi({ prompt_tokens: 12 }), { inputTokens: 12 });
    assert.equal(usageFromOpenAi(null), null);
    assert.equal(usageFromOpenAi({}), null);
    assert.equal(usageFromOpenAi({ prompt_tokens: "12" }), null);
  });

  it("오류 본문에서 서버가 준 이유를 꺼낸다", () => {
    assert.equal(reasonFromBody('{"error":{"message":"model not found","type":"x"}}'), "model not found");
    assert.equal(reasonFromBody('{"error":"bad key"}'), "bad key");
    assert.equal(reasonFromBody('{"detail":"nope"}'), "nope");
    assert.equal(reasonFromBody("  plain   text \n here "), "plain text here");
    assert.equal(reasonFromBody(""), "");
  });

  it("모델 목록: 읽지 못하면 기본 모델 하나, 기본 모델이 목록에 없으면 앞에 넣는다", () => {
    const config = { baseUrl: "http://x/v1", model: "mine" };
    assert.deepEqual(buildLocalModelList(config, { ok: false, error: "연결이 거절됐습니다" }), {
      models: [{ id: "mine", label: "mine" }], defaultModel: "mine", modelsNote: "모델 목록을 읽지 못했습니다: 연결이 거절됐습니다",
    });
    assert.deepEqual(buildLocalModelList(config, { ok: true, ids: ["a", "b"] }).models.map((m) => m.id), ["mine", "a", "b"]);
    assert.deepEqual(buildLocalModelList({ baseUrl: "http://x/v1" }, { ok: true, ids: ["a", "b"] }), { models: [{ id: "a", label: "a" }, { id: "b", label: "b" }], defaultModel: "a" });
    assert.deepEqual(buildLocalModelList({ baseUrl: "http://x/v1" }, { ok: false, error: "x" }).models, []);
  });

  it("단계 글에서 로컬·올라마 같은 이름을 local 로 읽는다", () => {
    assert.deepEqual(parsePipelineText("로컬은 초안, 클로드는 검토").steps, [{ target: "local", role: "초안" }, { target: "claude", role: "검토" }]);
    assert.deepEqual(parsePipelineText("1. Ollama - 요약\n2. Codex - local 서버 설정 점검").steps, [{ target: "local", role: "요약" }, { target: "codex", role: "local 서버 설정 점검" }]);
  });

  it("이어가기 messages: 보낸 글과 끝난 답을 번갈아, 답이 없는 실행의 글은 다음 사용자 글에 합친다", () => {
    assert.deepEqual(buildLocalMessages([], "q1"), [{ role: "user", content: "q1" }]);
    assert.deepEqual(buildLocalMessages([{ status: "done", text: "a1", prompt: "q1" }], "q2"), [
      { role: "user", content: "q1" }, { role: "assistant", content: "a1" }, { role: "user", content: "q2" },
    ]);
    assert.deepEqual(
      buildLocalMessages([
        { status: "done", text: "a1", prompt: "q1" },
        { status: "error", text: "", prompt: "q2" },
        { status: "interrupted", text: "반쯤", prompt: "q3" },
        { status: "error", text: "", prompt: undefined }, // 서버에 보내지 못한 실행
      ], "q4"),
      [{ role: "user", content: "q1" }, { role: "assistant", content: "a1" }, { role: "user", content: "q2\n\nq3\n\nq4" }],
    );
  });
});

// ── 가짜 서버 ─────────────────────────────────────────────────────────

interface Seen {
  method: string;
  url: string;
  auth: string | undefined;
  body: { model?: string; stream?: boolean; stream_options?: unknown; messages?: { role: string; content: string }[] } | null;
  closedEarly: boolean;
}

const KEY = "sk-test-do-not-log-12345";
const PIECES = ["가짜 ", "서버의 ", "답", "입니다."];
let mode: "normal" | "slow" | "error" | "drop" | "nousage" | "empty" = "normal";
let seen: Seen[] = [];

function startFakeServer(): Promise<http.Server> {
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", () => {
      const entry: Seen = { method: req.method ?? "", url: req.url ?? "", auth: req.headers.authorization, body: raw ? JSON.parse(raw) : null, closedEarly: false };
      seen.push(entry);
      if (req.method === "GET" && req.url === "/v1/models") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ object: "list", data: [{ id: "fake-small" }, { id: "fake-large" }, { id: "gpt-6.2-astra" }] }));
        return;
      }
      if (req.method !== "POST" || req.url !== "/v1/chat/completions") {
        res.writeHead(404).end();
        return;
      }
      if (mode === "error") {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: `model '${entry.body?.model}' is not loaded`, type: "server_error" } }));
        return;
      }
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      let finished = false;
      res.on("close", () => { if (!finished) entry.closedEarly = true; });
      const send = (obj: unknown) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
      const model = entry.body?.model === "fake-small" ? "fake-small-q4" : entry.body?.model;
      const pieces = mode === "empty" ? [] : PIECES;
      let i = 0;
      const step = () => {
        if (res.destroyed) return;
        if (mode === "drop" && i === 2) {
          res.destroy();
          return;
        }
        if (i < pieces.length) {
          send({ id: "c1", model, choices: [{ index: 0, delta: { content: pieces[i] } }] });
          i += 1;
          setTimeout(step, mode === "slow" ? 400 : 15);
          return;
        }
        send({ id: "c1", model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
        if (mode !== "nousage") send({ id: "c1", model, choices: [], usage: { prompt_tokens: 1000, completion_tokens: 200, completion_tokens_details: { reasoning_tokens: 50 } } });
        res.write("data: [DONE]\n\n");
        finished = true;
        res.end();
      };
      setTimeout(step, 15);
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

const FAKE_CODEX = `#!/bin/sh
last=""; prev=""
for a in "$@"; do if [ "$prev" = "-o" ]; then last="$a"; fi; prev="$a"; done
printf '%s\\n' '{"type":"thread.started","thread_id":"22222222-2222-7222-8222-222222222222"}'
printf '%s\\n' '{"type":"item.completed","item":{"id":"item_0","type":"agent_message","text":"코덱스의 답"}}'
printf '%s\\n' '{"type":"turn.completed","usage":{"input_tokens":10,"output_tokens":2}}'
[ -n "$last" ] && printf '코덱스의 답' > "$last"
exit 0
`;

/** 아무도 듣지 않는 포트의 주소. 잠깐 열었다 닫은 포트를 쓴다. */
async function closedBase(): Promise<string> {
  const probe = http.createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", () => resolve()));
  const port = (probe.address() as AddressInfo).port;
  await new Promise((resolve) => probe.close(resolve));
  return `http://127.0.0.1:${port}/v1`;
}

type Service = typeof import("../src/lib/chat/service.ts");
type Meetings = typeof import("../src/lib/chat/meetingService.ts");
type Runner = typeof import("../src/lib/chat/runner.ts");
type Db = typeof import("../src/lib/chat/db.ts");
type LocalTool = typeof import("../src/lib/chat/localTool.ts");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "chat-local-test-"));
let service: Service;
let meetings: Meetings;
let runner: Runner;
let db: Db;
let localTool: LocalTool;
let server: http.Server;
let base = "";
let caseNo = 0;
let reqNo = 0;
const rid = () => `local-${Date.now()}-${++reqNo}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const chats = () => seen.filter((s) => s.method === "POST");

async function waitRunsDone(conversationId: string, timeoutMs = 15_000): Promise<ChatSnapshot> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const snap = await service.getSnapshot(conversationId);
    if (snap.runs.length && snap.runs.every((r) => r.status !== "running")) return snap;
    await sleep(30);
  }
  throw new Error("timeout waiting for runs");
}

async function waitRun(conversationId: string, runId: string, pred: (run: ChatRun) => boolean, timeoutMs = 10_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const run = (await service.getSnapshot(conversationId)).runs.find((r) => r.id === runId);
    if (run && pred(run)) return run;
    await sleep(20);
  }
  throw new Error("timeout waiting for run state");
}

const allEvents = (conversationId: string): ChatEvent[] => db.readEventsAfter(db.chatDb(), conversationId, 0, 100_000);

describe("local — 실행 흐름(가짜 HTTP 서버)", () => {
  const saved = { ...process.env };

  before(async () => {
    server = await startFakeServer();
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    const binDir = path.join(root, "bin");
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(path.join(binDir, "codex"), FAKE_CODEX, { mode: 0o755 });
    process.env.MMC_CODEX_BIN = path.join(binDir, "codex");
    process.env.MMC_CLAUDE_BIN = path.join(binDir, "없는-claude");
    process.env.MMC_AGY_BIN = path.join(binDir, "없는-agy");
    process.env.PATH = "/usr/bin:/bin";
    process.env.MMC_HOME = path.join(root, "mmc-home");
    process.env.MMC_CWD = root;
    process.env.MMC_TOOL_HOME = path.join(root, "home");
    process.env.MMC_UPLOAD_DIR = path.join(root, "uploads");
    process.env.MMC_WORK_DIR = path.join(root, "work");
    process.env.MMC_CODEX_SESSIONS_DIR = path.join(root, "codex-sessions");
    service = await import("../src/lib/chat/service.ts");
    meetings = await import("../src/lib/chat/meetingService.ts");
    runner = await import("../src/lib/chat/runner.ts");
    db = await import("../src/lib/chat/db.ts");
    localTool = await import("../src/lib/chat/localTool.ts");
  });

  beforeEach(() => {
    caseNo += 1;
    runner.resetChatRuntimeForTests();
    localTool.resetLocalModelsCache();
    process.env.MMC_DB = path.join(root, `case-${caseNo}.sqlite3`);
    process.env.MMC_RUN_DIR = path.join(root, `logs-${caseNo}`);
    process.env.MMC_OPENAI_BASE_URL = base;
    process.env.MMC_OPENAI_API_KEY = KEY;
    process.env.MMC_OPENAI_MODEL = "fake-small";
    runner.configureChat({ summarizer: null });
    mode = "normal";
    seen = [];
  });

  after(async () => {
    runner.resetChatRuntimeForTests();
    await new Promise((resolve) => server.close(resolve));
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("대상 정보: 주소가 없으면 '설정 안 됨', 있으면 서버 목록과 기본 모델", async () => {
    const info = await service.targetInfo("local");
    assert.equal(info.available, true);
    assert.equal(info.requiresModel, true);
    assert.deepEqual(info.models?.map((m) => m.id), ["fake-small", "fake-large", "gpt-6.2-astra"]);
    assert.equal(info.defaultModel, "fake-small");
    assert.equal(seen[0].auth, `Bearer ${KEY}`);
    assert.ok(!JSON.stringify(info).includes(KEY));

    delete process.env.MMC_OPENAI_BASE_URL;
    localTool.resetLocalModelsCache();
    assert.deepEqual(await service.targetInfo("local"), { id: "local", label: "Local", available: false, reason: "설정 안 됨" });
    const conv = service.createConversation();
    await assert.rejects(service.sendTurn(conv.id, { text: "q", targets: [{ id: "local" }], clientRequestId: rid() }), (e: unknown) => {
      const err = service.toHttpError(e);
      return err.status === 400 && /설정 안 됨/.test(String(err.body.error));
    });

    // 서버가 꺼져 있어도 기본 모델이 있으면 고를 수 있다(목록은 기본 모델 하나). 기본 모델도 없으면 쓸 수 없다.
    process.env.MMC_OPENAI_BASE_URL = await closedBase();
    localTool.resetLocalModelsCache();
    const down = await service.targetInfo("local");
    assert.equal(down.available, true);
    assert.deepEqual(down.models?.map((m) => m.id), ["fake-small"]);
    assert.match(down.modelsNote ?? "", /모델 목록을 읽지 못했습니다/);
    delete process.env.MMC_OPENAI_MODEL;
    localTool.resetLocalModelsCache();
    const none = await service.targetInfo("local");
    assert.equal(none.available, false);
    assert.match(none.reason ?? "", /모델 목록을 읽지 못했습니다/);
  });

  it("스트리밍: 조각의 합 = 최종 답, 사용량·답한 모델 기록, 키는 머리에만 싣고 DB 에 남기지 않는다", async () => {
    const conv = service.createConversation();
    const sent = await service.sendTurn(conv.id, { text: "안녕?", targets: [{ id: "local" }], clientRequestId: rid() });
    assert.equal(sent.runs[0].model, "fake-small", "모델을 고르지 않으면 기본 모델을 적는다");
    const snap = await waitRunsDone(conv.id);
    const run = snap.runs[0];
    assert.equal(run.status, "done");
    assert.equal(run.text, PIECES.join(""));
    assert.equal(run.servedModel, "fake-small-q4");
    assert.equal(run.usage?.inputTokens, 1000);
    assert.equal(run.usage?.outputTokens, 200);
    assert.equal(run.usage?.thinkingTokens, 50);
    assert.equal(run.usage?.costUsd, undefined, "단가표에 없는 모델은 금액을 셈하지 않는다");
    assert.ok(!run.statusText && run.finishedAt);
    const events = allEvents(conv.id);
    assert.equal(events.filter((e) => e.type === "run.delta").map((e) => (e as { text: string }).text).join(""), run.text);
    assert.equal(events.filter((e) => e.type === "run.started").length, 1);
    assert.equal(events.filter((e) => e.type === "run.finished").length, 1);

    const call = chats()[0];
    assert.equal(call.auth, `Bearer ${KEY}`);
    assert.equal(call.body?.model, "fake-small");
    assert.equal(call.body?.stream, true);
    assert.deepEqual(call.body?.stream_options, { include_usage: true });
    assert.deepEqual(call.body?.messages, [{ role: "user", content: "안녕?" }]);

    db.chatDb().exec("PRAGMA wal_checkpoint(TRUNCATE)");
    for (const file of fs.readdirSync(root).filter((f) => f.startsWith(`case-${caseNo}.sqlite3`))) {
      assert.ok(!fs.readFileSync(path.join(root, file)).includes(KEY), `${file} 에 키가 없어야 한다`);
    }
    assert.ok(!JSON.stringify(events).includes(KEY));
  });

  it("금액은 모델 이름의 공개 단가표로 셈하지 않는다(서비스 단가는 설정에서 넣는다)", async () => {
    const conv = service.createConversation();
    await service.sendTurn(conv.id, { text: "q", targets: [{ id: "local", model: "gpt-6.2-astra" }], clientRequestId: rid() });
    const run = (await waitRunsDone(conv.id)).runs[0];
    assert.equal(run.model, "gpt-6.2-astra");
    assert.equal(run.usage?.inputTokens, 1000);
    // 같은 이름의 모델이라도 서비스마다 값이 다르다 — 단가를 넣지 않은 서비스는 토큰만 남긴다.
    assert.equal(run.usage?.costUsd, undefined);
    assert.equal(run.usage?.costEstimated, undefined);
    await assert.rejects(service.sendTurn(conv.id, { text: "q", targets: [{ id: "local", model: "없는-모델" }], clientRequestId: rid() }), (e: unknown) => service.toHttpError(e).status === 400);
  });

  it("이어가기: 앞선 내 글과 이 도구의 답을 다시 싣고, 다른 도구의 답은 사용자 글 앞에 붙인다", async () => {
    const conv = service.createConversation();
    await service.sendTurn(conv.id, { text: "첫 질문", targets: [{ id: "codex" }], clientRequestId: rid() });
    await waitRunsDone(conv.id);
    await service.sendTurn(conv.id, { text: "둘째 질문", targets: [{ id: "local" }], clientRequestId: rid() });
    const snap2 = await waitRunsDone(conv.id);
    const local2 = snap2.runs.find((r) => r.target === "local")!;
    assert.equal(local2.carry.mode, "verbatim");
    const first = chats()[0].body!.messages!;
    assert.equal(first.length, 1);
    assert.equal(first[0].role, "user");
    assert.ok(first[0].content.startsWith("[이 대화에서 아직 보지 못한 앞부분입니다."));
    assert.ok(first[0].content.includes("(질문 1) 첫 질문") && first[0].content.includes("(Codex 답) 코덱스의 답"));
    assert.ok(first[0].content.endsWith("[현재 질문]\n둘째 질문"));

    await service.sendTurn(conv.id, { text: "셋째 질문", targets: [{ id: "local" }], clientRequestId: rid() });
    await waitRunsDone(conv.id);
    const second = chats()[1].body!.messages!;
    assert.deepEqual(second, [
      { role: "user", content: first[0].content },
      { role: "assistant", content: PIECES.join("") },
      { role: "user", content: "셋째 질문" },
    ]);

    // 오류로 끝난 실행은 보낸 글만 남아 다음 사용자 글에 합쳐진다.
    mode = "error";
    await service.sendTurn(conv.id, { text: "넷째 질문", targets: [{ id: "local" }], clientRequestId: rid() });
    await waitRunsDone(conv.id);
    mode = "normal";
    await service.sendTurn(conv.id, { text: "다섯째 질문", targets: [{ id: "local" }], clientRequestId: rid() });
    await waitRunsDone(conv.id);
    const last = chats().at(-1)!.body!.messages!;
    assert.deepEqual(last.map((m) => m.role), ["user", "assistant", "user", "assistant", "user"]);
    assert.equal(last[4].content, "넷째 질문\n\n다섯째 질문");
  });

  it("멈춤: 요청을 끊고 받은 데까지 남긴다", async () => {
    mode = "slow";
    const conv = service.createConversation();
    const sent = await service.sendTurn(conv.id, { text: "긴 답", targets: [{ id: "local" }], clientRequestId: rid() });
    const runId = sent.runs[0].id;
    await waitRun(conv.id, runId, (r) => r.text.length > 0);
    const stopped = await service.stopChatRun(runId);
    assert.equal(stopped.run.status, "interrupted");
    assert.ok(stopped.run.text.length > 0 && stopped.run.text.length < PIECES.join("").length);
    assert.ok(PIECES.join("").startsWith(stopped.run.text));
    assert.equal(stopped.run.errorText, undefined);
    await sleep(600);
    assert.equal(chats()[0].closedEarly, true, "서버 쪽 연결이 끊겼다");
    const after = (await service.getSnapshot(conv.id)).runs[0];
    assert.equal(after.text, stopped.run.text, "멈춘 뒤에는 더 쓰지 않는다");
    assert.equal(after.usage?.outputTokens, undefined);
    // 끊긴 답은 다음 질문에 "(중단된 답)"으로 한 번 넘어간다.
    mode = "normal";
    await service.sendTurn(conv.id, { text: "이어서", targets: [{ id: "local" }], clientRequestId: rid() });
    await waitRunsDone(conv.id);
    const messages = chats().at(-1)!.body!.messages!;
    assert.equal(messages.length, 1);
    assert.ok(messages[0].content.startsWith("긴 답\n\n"));
    assert.ok(messages[0].content.includes(`(Local 중단된 답) ${stopped.run.text}`));
  });

  it("오류: 서버가 준 이유를 그대로 보이고 실행을 오류로 끝낸다", async () => {
    mode = "error";
    const conv = service.createConversation();
    await service.sendTurn(conv.id, { text: "q", targets: [{ id: "local", model: "fake-large" }], clientRequestId: rid() });
    const run = (await waitRunsDone(conv.id)).runs[0];
    assert.equal(run.status, "error");
    assert.match(run.errorText ?? "", /HTTP 500/);
    assert.match(run.errorText ?? "", /model 'fake-large' is not loaded/);
    assert.equal(run.text, "");
    assert.equal(run.usage, undefined);
  });

  it("답 도중 연결이 끊기면 오류로 끝내고 받은 데까지 남긴다. 답이 비면 지어내지 않는다", async () => {
    mode = "drop";
    const conv = service.createConversation();
    await service.sendTurn(conv.id, { text: "q", targets: [{ id: "local" }], clientRequestId: rid() });
    const run = (await waitRunsDone(conv.id)).runs[0];
    assert.equal(run.status, "error");
    assert.equal(run.text, PIECES.slice(0, 2).join(""));
    assert.match(run.errorText ?? "", /연결이 끊겼습니다/);

    mode = "empty";
    const conv2 = service.createConversation();
    await service.sendTurn(conv2.id, { text: "q", targets: [{ id: "local" }], clientRequestId: rid() });
    const empty = (await waitRunsDone(conv2.id)).runs[0];
    assert.equal(empty.status, "error");
    assert.match(empty.errorText ?? "", /답변을 내지 않았습니다/);
  });

  it("서버가 꺼져 있으면 연결 실패 이유와 함께 오류로 끝난다", async () => {
    process.env.MMC_OPENAI_BASE_URL = await closedBase();
    localTool.resetLocalModelsCache();
    const conv = service.createConversation();
    await service.sendTurn(conv.id, { text: "q", targets: [{ id: "local" }], clientRequestId: rid() });
    const run = (await waitRunsDone(conv.id)).runs[0];
    assert.equal(run.status, "error");
    assert.match(run.errorText ?? "", /서버에 연결하지 못했습니다: 연결이 거절됐습니다/);
    assert.ok(!(run.errorText ?? "").includes(KEY));
  });

  it("사용량을 주지 않는 서버: 토큰 수를 비워 둔다", async () => {
    mode = "nousage";
    const conv = service.createConversation();
    await service.sendTurn(conv.id, { text: "q", targets: [{ id: "local" }], clientRequestId: rid() });
    const run = (await waitRunsDone(conv.id)).runs[0];
    assert.equal(run.status, "done");
    assert.equal(run.usage?.inputTokens, undefined);
    assert.equal(run.usage?.outputTokens, undefined);
    assert.equal(run.usage?.costUsd, undefined);
  });

  it("첨부가 있으면 local 로는 보내지 않는다", async () => {
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");
    const img = service.uploadAttachment({ name: "a.png", mime: "image/png", bytes: png }).attachment;
    const conv = service.createConversation();
    await assert.rejects(service.sendTurn(conv.id, { text: "이 그림은?", targets: [{ id: "local" }], attachmentIds: [img.id], clientRequestId: rid() }), (e: unknown) => {
      const err = service.toHttpError(e);
      return err.status === 400 && /첨부 파일을 읽지 못합니다/.test(String(err.body.error));
    });
    assert.equal(chats().length, 0);
  });

  it("서버 재시작으로 요청을 잃은 실행은 끊긴 것으로 끝난다", async () => {
    mode = "slow";
    const conv = service.createConversation();
    const sent = await service.sendTurn(conv.id, { text: "q", targets: [{ id: "local" }], clientRequestId: rid() });
    await waitRun(conv.id, sent.runs[0].id, (r) => r.text.length > 0);
    runner.resetChatRuntimeForTests(); // 재시작 흉내: 진행 중인 요청과 DB 연결을 버린다
    runner.configureChat({ summarizer: null });
    const run = (await service.getSnapshot(conv.id)).runs[0];
    assert.equal(run.status, "interrupted");
    assert.equal(run.errorText, runner.LOCAL_LOST_NOTE);
    assert.ok(run.text.length > 0);
  });

  it("회의·단계 진행: 요청문을 user 메시지 한 건으로 보낸다", async () => {
    const created = await meetings.createMeeting({ topic: "점심 메뉴", seats: [{ target: "local", name: "가" }, { target: "local", name: "나", model: "fake-large" }], facilitator: { type: "none" }, rounds: 1, clientRequestId: rid() });
    const id = created.conversation.id;
    const start = Date.now();
    let snap = await service.getSnapshot(id);
    while (snap.meeting!.state !== "done" && Date.now() - start < 20_000) {
      await sleep(50);
      snap = await service.getSnapshot(id);
    }
    assert.equal(snap.meeting!.state, "done");
    assert.deepEqual(snap.runs.map((r) => `${r.meta?.seatName}:${r.status}:${r.model}`), ["가:done:fake-small", "나:done:fake-large"]);
    const calls = chats();
    assert.equal(calls.length, 2);
    for (const call of calls) {
      assert.equal(call.body!.messages!.length, 1);
      assert.equal(call.body!.messages![0].role, "user");
      assert.ok(call.body!.messages![0].content.includes("[회의]") && call.body!.messages![0].content.includes("주제: 점심 메뉴"));
    }
    assert.ok(calls[1].body!.messages![0].content.includes(`(1바퀴 · 가) ${PIECES.join("")}`), "둘째 자리는 첫 자리의 발언을 발언록으로 받는다");

    const pipe = await meetings.createMeeting({ mode: "pipeline", topic: "글 한 편", seats: [{ target: "codex", role: "초안" }, { target: "local", role: "검토" }], clientRequestId: rid() });
    const pid = pipe.conversation.id;
    const t0 = Date.now();
    let ps = await service.getSnapshot(pid);
    while (ps.meeting!.state !== "done" && Date.now() - t0 < 20_000) {
      await sleep(50);
      ps = await service.getSnapshot(pid);
    }
    assert.equal(ps.meeting!.state, "done");
    const review = chats().at(-1)!.body!.messages!;
    assert.equal(review.length, 1);
    assert.ok(review[0].content.includes("코덱스의 답") && review[0].content.includes("검토"));
  });
});
