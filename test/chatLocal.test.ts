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
import { buildServiceMaterials, readTextFile, SERVICE_MATERIALS_HEADER } from "../src/lib/chat/serviceFiles.ts";
import { buildMeetingPrompt, buildPipelinePrompt } from "../src/lib/chat/meetingPlan.ts";
import { CHAT_FILE_EXTENSIONS, CHAT_LIMITS, CHAT_TEXT_EXTENSIONS } from "../src/lib/chat/types.ts";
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
    assert.deepEqual(usageFromOpenAi({ prompt_tokens: 12, completion_tokens: 3, cost: 0.00042 }), { inputTokens: 12, outputTokens: 3, costUsd: 0.00042 }, "OpenRouter 의 실제 청구액");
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

  it("서비스에 전하는 자료: 글 파일은 내용을, 사진·그 밖의 파일은 전하지 못했다고 적는다. 한도를 넘으면 그 자리에 잘랐다고 적는다", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chat-materials-"));
    const write = (name: string, body: string | Buffer) => {
      const file = path.join(dir, name);
      fs.writeFileSync(file, body);
      return file;
    };
    try {
      const note = write("n.md", "\uFEFF# 메모\r\n둘째 줄");
      const long = write("l.csv", "가".repeat(50));
      const code = write("c.ts", "export const a = 1;\n");
      const bin = write("b.txt", Buffer.from([0x66, 0x00, 0x6f]));
      const latin = write("x.json", Buffer.from([0xff, 0xfe, 0x41]));
      const pdf = write("p.pdf", "%PDF-1.4 text only");
      assert.equal(readTextFile(note, "노트.MD"), "# 메모\n둘째 줄", "BOM 을 떼고 줄바꿈을 맞춘다(확장자는 대소문자 무시)");
      assert.equal(readTextFile(bin, "b.txt"), null, "NUL 이 있으면 글이 아니다");
      assert.equal(readTextFile(latin, "x.json"), null, "UTF-8 로 읽히지 않으면 글이 아니다");
      assert.equal(readTextFile(pdf, "p.pdf"), null, "글 형식이 아닌 확장자는 읽지 않는다");
      assert.equal(readTextFile(path.join(dir, "없음.txt"), "없음.txt"), null);
      for (const ext of CHAT_TEXT_EXTENSIONS) assert.ok(CHAT_FILE_EXTENSIONS.includes(ext), `${ext} 는 올릴 수 있어야 한다`);
      assert.ok(!CHAT_TEXT_EXTENSIONS.includes(".pdf"));

      const item = (id: string, name: string, file: string | null, kind: "file" | "image" = "file") => ({ attachment: { id, name, kind }, path: file });
      const none = buildServiceMaterials([]);
      assert.deepEqual([none.block, none.delivery], ["", undefined]);
      const all = buildServiceMaterials([item("1", "노트.md", note), item("2", "표.csv", long), item("3", "화면.png", path.join(dir, "x.png"), "image"), item("4", "보고서.pdf", pdf), item("5", "c.ts", code), item("1", "노트.md", note)], { fileChars: 20, totalChars: 1000 });
      assert.ok(all.block.startsWith(`${SERVICE_MATERIALS_HEADER}\n`));
      assert.ok(all.block.includes("--- 파일: 노트.md ---\n# 메모\n둘째 줄\n--- 파일 끝: 노트.md ---"));
      assert.ok(all.block.includes(`--- 파일: 표.csv (전체 50자 가운데 앞 20자) ---\n${"가".repeat(20)}\n(이하 생략`), "자른 자리에 잘랐다고 적는다");
      assert.ok(!all.block.includes("가".repeat(21)));
      assert.ok(all.block.includes("--- 파일: c.ts ---\nexport const a = 1;"));
      assert.ok(all.block.includes("내용을 전하지 못한 자료: 화면.png, 보고서.pdf"));
      assert.equal(all.block.split("--- 파일: 노트.md ---").length, 2, "같은 자료는 한 번만 싣는다");
      assert.deepEqual(all.delivery, { undelivered: ["화면.png", "보고서.pdf"], truncated: ["표.csv"] });
      assert.match(all.lineOf({ id: "1", name: "노트.md" }), /^첨부 파일: 노트\.md \(내용은 아래 \[붙인 자료\]/);
      assert.match(all.lineOf({ id: "2", name: "표.csv" }), /앞부분만/);
      assert.match(all.lineOf({ id: "3", name: "화면.png" }), /내용을 전하지 못했습니다/);
      assert.match(all.lineOf({ id: "없는-id", name: "?" }), /내용을 전하지 못했습니다/);

      // 합계 한도: 앞의 파일이 자리를 다 쓰면 뒤의 파일은 싣지 못한다(전하지 못한 자료로 적는다).
      const tight = buildServiceMaterials([item("2", "표.csv", long), item("1", "노트.md", note), item("5", "c.ts", code)], { fileChars: 100, totalChars: 55 });
      assert.deepEqual(tight.delivery, { undelivered: ["c.ts"], truncated: ["노트.md"] });
      assert.ok(tight.block.includes("--- 파일: 노트.md (전체 9자 가운데 앞 5자) ---"));
      // 모두 그대로 전했으면 delivery 가 없다.
      assert.equal(buildServiceMaterials([item("1", "노트.md", note)]).delivery, undefined);
      assert.deepEqual([CHAT_LIMITS.serviceFileChars, CHAT_LIMITS.serviceFilesTotalChars], [20_000, 40_000]);

      // 회의·단계 요청문: 자료 묶음은 자기 차례 안내 앞에 들어간다.
      const seat = { id: "s1", target: "local" as const, name: "가" };
      const plan = { topic: "주제", seats: [seat], facilitator: { type: "none" as const }, rounds: 1 };
      const step = { seatId: "s1", part: "speak" as const, round: 1 };
      const meet = buildMeetingPrompt({ plan, seat, step, transcript: [], materials: all.block }).prompt;
      assert.ok(meet.indexOf(SERVICE_MATERIALS_HEADER) > meet.indexOf("주제: 주제") && meet.indexOf(SERVICE_MATERIALS_HEADER) < meet.indexOf("[당신의 차례]"));
      const pipe = buildPipelinePrompt({ plan: { ...plan, seats: [{ ...seat, role: "초안" }] }, seat: { ...seat, role: "초안" }, step, transcript: [], materials: all.block }).prompt;
      assert.ok(pipe.indexOf(SERVICE_MATERIALS_HEADER) > 0 && pipe.indexOf(SERVICE_MATERIALS_HEADER) < pipe.indexOf("[당신의 단계]"));
      assert.ok(!buildMeetingPrompt({ plan, seat, step, transcript: [] }).prompt.includes(SERVICE_MATERIALS_HEADER));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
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
/** think: 생각 조각을 먼저 흘린 뒤 답을 천천히 준다. thinkbare: 같은데 usage 에 생각 토큰 수가 없다. */
let mode: "normal" | "slow" | "error" | "drop" | "nousage" | "empty" | "think" | "thinkbare" = "normal";
let seen: Seen[] = [];

function startFakeServer(): Promise<http.Server> {
  const server = http.createServer((req, res) => {
    // 조각 경계에서 한글이 깨지지 않게 바이트로 모아 한 번에 읽는다.
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => { chunks.push(chunk); });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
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
      const thinks = mode === "think" || mode === "thinkbare";
      let thought = thinks ? 0 : 3;
      const step = () => {
        if (res.destroyed) return;
        if (thought < 3) {
          // 생각 조각 셋(0.6초) — 이 구간은 답 글의 속도에 들어가면 안 된다.
          send({ id: "c1", model, choices: [{ index: 0, delta: { reasoning_content: "생각 " } }] });
          thought += 1;
          setTimeout(step, 200);
          return;
        }
        if (mode === "drop" && i === 2) {
          res.destroy();
          return;
        }
        if (i < pieces.length) {
          send({ id: "c1", model, choices: [{ index: 0, delta: { content: pieces[i] } }] });
          i += 1;
          setTimeout(step, mode === "slow" || thinks ? 400 : 15);
          return;
        }
        send({ id: "c1", model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
        if (mode === "think") send({ id: "c1", model, choices: [], usage: { prompt_tokens: 300, completion_tokens: 14800, completion_tokens_details: { reasoning_tokens: 14400 } } });
        else if (mode === "thinkbare") send({ id: "c1", model, choices: [], usage: { prompt_tokens: 300, completion_tokens: 14800 } });
        else if (mode !== "nousage") send({ id: "c1", model, choices: [], usage: { prompt_tokens: 1000, completion_tokens: 200, completion_tokens_details: { reasoning_tokens: 50 } } });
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
{ for a in "$@"; do printf '%s\\037' "$a"; done; printf '\\036'; } >> "$FAKE_CODEX_ARGS"
last=""; prev=""
for a in "$@"; do if [ "$prev" = "-o" ]; then last="$a"; fi; prev="$a"; done
printf '%s\\n' '{"type":"thread.started","thread_id":"22222222-2222-7222-8222-222222222222"}'
printf '%s\\n' '{"type":"item.completed","item":{"id":"item_0","type":"agent_message","text":"코덱스의 답"}}'
printf '%s\\n' '{"type":"turn.completed","usage":{"input_tokens":10,"output_tokens":2}}'
[ -n "$last" ] && printf '코덱스의 답' > "$last"
# FAKE_CODEX_WRITE: 그 이름의 파일을 작업 폴더(-C)에 만든다. 내용은 받은 요청문이다.
if [ -n "$FAKE_CODEX_WRITE" ]; then
  dir=""; prev=""; p=""
  for a in "$@"; do if [ "$prev" = "-C" ]; then dir="$a"; fi; prev="$a"; p="$a"; done
  [ -n "$dir" ] && printf '%s' "$p" > "$dir/$FAKE_CODEX_WRITE"
fi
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

/** 가짜 codex 가 받은 요청문(마지막 인자)들, 부른 순서대로. */
function codexPrompts(): string[] {
  const file = path.join(root, "codex-args.log");
  const raw = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  return raw.split("\x1e").filter(Boolean).map((rec) => rec.split("\x1f").filter(Boolean).at(-1) ?? "");
}

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");

async function waitMeetingDone(conversationId: string, timeoutMs = 20_000): Promise<ChatSnapshot> {
  const start = Date.now();
  let snap = await service.getSnapshot(conversationId);
  while (!(snap.meeting!.state === "done" && snap.runs.every((r) => r.status !== "running")) && Date.now() - start < timeoutMs) {
    await sleep(40);
    snap = await service.getSnapshot(conversationId);
  }
  assert.equal(snap.meeting!.state, "done", JSON.stringify(snap.meeting));
  return snap;
}

describe("local — 실행 흐름(가짜 HTTP 서버)", () => {
  const saved = { ...process.env };

  before(async () => {
    server = await startFakeServer();
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    const binDir = path.join(root, "bin");
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(path.join(binDir, "codex"), FAKE_CODEX, { mode: 0o755 });
    process.env.MMC_CODEX_BIN = path.join(binDir, "codex");
    process.env.FAKE_CODEX_ARGS = path.join(root, "codex-args.log");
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
    fs.rmSync(path.join(root, "codex-args.log"), { force: true });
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

  it("한 서비스의 두 모델: 모델마다 따로 답하고, 이어갈 때 자기 답만 자기 기록으로 싣고 다른 모델의 답은 앞에 붙인다", async () => {
    const conv = service.createConversation();
    const sent = await service.sendTurn(conv.id, { text: "첫 질문", targets: [{ id: "local", model: "fake-small" }, { id: "local", model: "fake-large" }, { id: "local", model: "fake-small" }], clientRequestId: rid() });
    assert.deepEqual(sent.runs.map((r) => r.model), ["fake-small", "fake-large"], "같은 모델은 한 번만");
    await waitRunsDone(conv.id);
    await service.sendTurn(conv.id, { text: "둘째 질문", targets: [{ id: "local", model: "fake-small" }, { id: "local", model: "fake-large" }], clientRequestId: rid() });
    const snap = await waitRunsDone(conv.id);
    assert.equal(snap.runs.filter((r) => r.status === "done").length, 4);
    const second = chats().slice(2);
    for (const call of second) {
      const messages = call.body!.messages!;
      const other = call.body!.model === "fake-small" ? "fake-large" : "fake-small";
      assert.deepEqual(messages.slice(0, 2), [{ role: "user", content: "첫 질문" }, { role: "assistant", content: PIECES.join("") }]);
      // 다른 모델의 첫 답은 그 모델 이름을 단 앞 대화로 붙는다.
      assert.ok(messages[2].content.includes(`· ${other} 답)`), messages[2].content);
      assert.ok(messages[2].content.endsWith("[현재 질문]\n둘째 질문"));
    }
    // 한 번에 보낼 수 있는 자리 수(12)를 넘으면 거절한다.
    const many = Array.from({ length: 13 }, (_, i) => ({ id: "local", model: `extra-${i}` }));
    await assert.rejects(service.sendTurn(conv.id, { text: "q", targets: many, clientRequestId: rid() }), (e: unknown) => service.toHttpError(e).status === 400);
  });

  it("속도: 생각 토큰을 뺀 출력을 글이 나온 시간으로 나눈다. 생각 토큰 수를 모르면 속도를 내지 않는다", async () => {
    mode = "think";
    const conv = service.createConversation();
    await service.sendTurn(conv.id, { text: "생각하고 답해", targets: [{ id: "local" }], clientRequestId: rid() });
    const run = (await waitRunsDone(conv.id)).runs[0];
    assert.equal(run.status, "done");
    assert.equal(run.text, PIECES.join(""));
    assert.equal(run.usage?.outputTokens, 14800);
    assert.equal(run.usage?.thinkingTokens, 14400);
    assert.equal(run.usage?.thinkingUncounted, undefined);
    const secs = (Date.parse(run.finishedAt!) - Date.parse(run.usage!.firstOutputAt!)) / 1000;
    assert.ok(secs >= 1 && secs < 3, `글이 나온 구간 ${secs}`);
    // 글의 토큰(14800 − 14400 = 400) ÷ 글이 나온 시간. 전체 출력(14800)을 같은 시간으로 나눈 값이 아니다.
    assert.ok(Math.abs(run.usage!.tokensPerSec! - 400 / secs) < 0.11, `속도 ${run.usage!.tokensPerSec}`);
    assert.ok(run.usage!.tokensPerSec! < 14800 / secs / 10);

    mode = "thinkbare";
    const bare = service.createConversation();
    await service.sendTurn(bare.id, { text: "생각하고 답해", targets: [{ id: "local" }], clientRequestId: rid() });
    const noCount = (await waitRunsDone(bare.id)).runs[0];
    assert.equal(noCount.status, "done");
    assert.equal(noCount.usage?.outputTokens, 14800);
    assert.equal(noCount.usage?.thinkingTokens, undefined);
    assert.equal(noCount.usage?.thinkingUncounted, true);
    assert.equal(noCount.usage?.tokensPerSec, undefined, "글의 토큰 수를 모르면 속도를 비운다");
    mode = "normal";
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

  it("자료를 붙여 보내기: 글 파일은 내용이 요청문에 실리고, 사진은 답 옆에 전하지 못한 자료로 남는다(거절하지 않는다)", async () => {
    const img = service.uploadAttachment({ name: "화면.png", mime: "image/png", bytes: PNG }).attachment;
    const note = service.uploadAttachment({ name: "메모.md", mime: "text/markdown", bytes: Buffer.from("# 회의 메모\n예산은 300만 원") }).attachment;
    const big = service.uploadAttachment({ name: "긴글.txt", mime: "text/plain", bytes: Buffer.from("나".repeat(CHAT_LIMITS.serviceFileChars + 5)) }).attachment;
    const code = service.uploadAttachment({ name: "a.ts", mime: "", bytes: Buffer.from("export const a = 1;\n") }).attachment;
    assert.deepEqual([code.kind, code.mime], ["file", "text/plain; charset=utf-8"]);
    const conv = service.createConversation();
    const sent = await service.sendTurn(conv.id, { text: "이 자료를 봐 줘", targets: [{ id: "local" }, { id: "codex" }], attachmentIds: [img.id, note.id, big.id], clientRequestId: rid() });
    const snap = await waitRunsDone(conv.id);
    const localRun = snap.runs.find((r) => r.target === "local")!;
    const codexRun = snap.runs.find((r) => r.target === "codex")!;
    assert.deepEqual([localRun.status, codexRun.status], ["done", "done"]);
    assert.deepEqual(localRun.delivery, { undelivered: ["화면.png"], truncated: ["긴글.txt"] });
    assert.equal(codexRun.delivery, undefined, "도구에는 경로가 그대로 간다");
    const body = chats()[0].body!.messages!;
    assert.equal(body.length, 1);
    const prompt = body[0].content;
    assert.ok(prompt.startsWith("이 자료를 봐 줘\n\n첨부 파일: 화면.png (내용을 전하지 못했습니다)\n첨부 파일: 메모.md (내용은 아래 [붙인 자료] 에 있습니다)\n첨부 파일: 긴글.txt (앞부분만 아래 [붙인 자료] 에 있습니다)"), prompt.slice(0, 300));
    assert.ok(prompt.includes("--- 파일: 메모.md ---\n# 회의 메모\n예산은 300만 원\n--- 파일 끝: 메모.md ---"));
    assert.ok(prompt.includes(`--- 파일: 긴글.txt (전체 20,005자 가운데 앞 20,000자) ---\n${"나".repeat(50)}`));
    assert.ok(prompt.includes("(이하 생략 — 분량 한도 때문에 여기서 잘랐습니다."));
    assert.ok(!prompt.includes("나".repeat(CHAT_LIMITS.serviceFileChars + 1)));
    assert.ok(prompt.includes("내용을 전하지 못한 자료: 화면.png"));
    assert.ok(!prompt.includes(path.join(root, "uploads")), "서비스에는 내 컴퓨터의 경로를 보내지 않는다");
    // 도구(codex)는 지금처럼 경로를 받는다.
    const notePath = service.readAttachment(note.id).path;
    assert.ok(codexPrompts()[0].includes(`첨부 파일: ${notePath}`));
    // 실행을 알리는 기록에도 같은 값이 실려 화면이 바로 보인다.
    const started = allEvents(conv.id).find((e) => e.type === "run.started" && e.run.id === localRun.id);
    assert.deepEqual(started?.type === "run.started" ? started.run.delivery : null, localRun.delivery);
    assert.deepEqual(sent.turn.attachments.map((a) => a.name), ["화면.png", "메모.md", "긴글.txt"]);

    // 같은 대화에서 다시 보내면 앞 요청문(자료 내용 포함)을 그대로 다시 싣는다. 새 질문에는 새 자료만 붙는다.
    seen = [];
    await service.sendTurn(conv.id, { text: "코드도 봐 줘", targets: [{ id: "local" }], attachmentIds: [code.id], clientRequestId: rid() });
    const again = await waitRunsDone(conv.id);
    const next = chats()[0].body!.messages!;
    assert.deepEqual(next.map((m) => m.role), ["user", "assistant", "user"]);
    assert.equal(next[0].content, prompt);
    assert.ok(next[2].content.includes("--- 파일: a.ts ---\nexport const a = 1;"));
    assert.ok(!next[2].content.includes("메모.md ---"), "앞 질문의 자료를 두 번 싣지 않는다");
    assert.equal(again.runs.at(-1)!.delivery, undefined);

    // 사진만 붙여도 보낸다 — 답 옆에 전하지 못했다고 남는다.
    seen = [];
    const only = service.createConversation();
    await service.sendTurn(only.id, { text: "이 그림은?", targets: [{ id: "local" }], attachmentIds: [img.id], clientRequestId: rid() });
    const one = await waitRunsDone(only.id);
    assert.deepEqual([one.runs[0].status, one.runs[0].delivery], ["done", { undelivered: ["화면.png"] }]);
    assert.ok(chats()[0].body!.messages![0].content.includes("내용을 전하지 못한 자료: 화면.png"));
  });

  it("회의·단계 진행에 붙인 자료: 그 차례의 켜진 자리 모두가 받는다 — 도구는 경로, 서비스는 글 파일의 내용", async () => {
    const img = service.uploadAttachment({ name: "도면.png", mime: "image/png", bytes: PNG }).attachment;
    const note = service.uploadAttachment({ name: "안건.md", mime: "text/markdown", bytes: Buffer.from("안건: 사무실 이전") }).attachment;
    const extra = service.uploadAttachment({ name: "견적.csv", mime: "text/csv", bytes: Buffer.from("항목,금액\n이사,120") }).attachment;
    const p = (id: string) => service.readAttachment(id).path;

    // 방을 열고 자리 하나를 끈 뒤 첫 글(주제)에 자료를 붙인다 → 켜진 두 자리(도구·서비스)가 받고, 꺼 둔 자리는 부르지 않는다.
    const created = await meetings.createMeeting({ seats: [{ target: "codex", name: "도구 자리" }, { target: "local", name: "서비스 자리" }, { target: "local", name: "쉬는 자리" }], clientRequestId: rid() });
    const id = created.conversation.id;
    await meetings.meetingAction(id, { action: "seat", seatId: created.meeting.seats[2].id, active: false });
    await assert.rejects(meetings.meetingAction(id, { action: "remark", text: "", attachmentIds: [note.id], clientRequestId: rid() }), (e: unknown) => service.toHttpError(e).status === 400, "주제 글 없이 자료만 보내지는 않는다");
    await meetings.meetingAction(id, { action: "remark", text: "이전할지 말지", attachmentIds: [img.id, note.id], clientRequestId: rid() });
    let snap = await waitMeetingDone(id);
    assert.deepEqual(snap.turns[0].attachments.map((a) => a.name), ["도면.png", "안건.md"], "내 글에 붙인 자료가 대화에 남는다");
    assert.deepEqual(snap.runs.map((r) => `${r.meta?.seatName}:${r.status}`), ["도구 자리:done", "서비스 자리:done"]);
    assert.equal(codexPrompts().length, 1);
    assert.ok(codexPrompts()[0].includes(`주제: 이전할지 말지\n첨부 파일: ${p(img.id)}\n첨부 파일: ${p(note.id)}`), codexPrompts()[0].slice(0, 400));
    let svc = chats()[0].body!.messages![0].content;
    assert.ok(svc.includes("주제: 이전할지 말지\n첨부 파일: 도면.png (내용을 전하지 못했습니다)\n첨부 파일: 안건.md (내용은 아래 [붙인 자료] 에 있습니다)"), svc.slice(0, 500));
    assert.ok(svc.includes("--- 파일: 안건.md ---\n안건: 사무실 이전\n--- 파일 끝: 안건.md ---"));
    assert.ok(svc.indexOf("[붙인 자료]\n") < svc.indexOf("[당신의 차례]"));
    assert.ok(!svc.includes(path.join(root, "uploads")));
    assert.deepEqual(snap.runs[1].delivery, { undelivered: ["도면.png"] });
    assert.equal(snap.runs[0].delivery, undefined);

    // 뒤에 보낸 글에 붙인 자료: 그 바퀴의 두 자리가 모두 받는다. 서비스는 방의 앞 자료도 다시 받는다(매번 새 요청이다).
    seen = [];
    fs.rmSync(path.join(root, "codex-args.log"), { force: true });
    await meetings.meetingAction(id, { action: "remark", text: "견적도 보세요", attachmentIds: [extra.id], clientRequestId: rid() });
    snap = await waitMeetingDone(id);
    assert.deepEqual(snap.turns.map((t) => t.attachments.map((a) => a.name)), [["도면.png", "안건.md"], ["견적.csv"]]);
    assert.ok(codexPrompts()[0].includes(`(사용자) 견적도 보세요\n첨부 파일: ${p(extra.id)}`));
    assert.ok(codexPrompts()[0].includes(`첨부 파일: ${p(note.id)}`));
    svc = chats()[0].body!.messages![0].content;
    assert.ok(svc.includes("(사용자) 견적도 보세요\n첨부 파일: 견적.csv (내용은 아래 [붙인 자료] 에 있습니다)"));
    assert.ok(svc.includes("--- 파일: 견적.csv ---\n항목,금액\n이사,120\n--- 파일 끝: 견적.csv ---"));
    assert.ok(svc.includes("--- 파일: 안건.md ---"));
    assert.ok(svc.indexOf("--- 파일: 견적.csv ---") < svc.indexOf("--- 파일: 안건.md ---"), "이번 글의 자료를 먼저 싣는다");

    // 주제와 함께 방을 열 때 붙인 자료(바퀴를 정한 회의).
    seen = [];
    fs.rmSync(path.join(root, "codex-args.log"), { force: true });
    const fixed = await meetings.createMeeting({ topic: "주제와 함께", seats: [{ target: "local", name: "가" }, { target: "codex", name: "나" }], facilitator: { type: "none" }, rounds: 1, attachmentIds: [note.id], clientRequestId: rid() });
    await waitMeetingDone(fixed.conversation.id);
    assert.ok(chats()[0].body!.messages![0].content.includes("--- 파일: 안건.md ---\n안건: 사무실 이전"));
    assert.ok(codexPrompts()[0].includes(`첨부 파일: ${p(note.id)}`));

    // 단계 진행: 할 일에 붙인 자료가 모든 단계에 간다.
    seen = [];
    fs.rmSync(path.join(root, "codex-args.log"), { force: true });
    const pipe = await meetings.createMeeting({ mode: "pipeline", topic: "이전 계획서", seats: [{ target: "codex", role: "초안" }, { target: "local", role: "검토" }], attachmentIds: [note.id, img.id], clientRequestId: rid() });
    const ps = await waitMeetingDone(pipe.conversation.id);
    assert.ok(codexPrompts()[0].includes(`과제: 이전 계획서\n첨부 파일: ${p(note.id)}\n첨부 파일: ${p(img.id)}`), codexPrompts()[0].slice(0, 400));
    const review = chats()[0].body!.messages![0].content;
    assert.ok(review.includes("과제: 이전 계획서\n첨부 파일: 안건.md (내용은 아래 [붙인 자료] 에 있습니다)\n첨부 파일: 도면.png (내용을 전하지 못했습니다)"));
    assert.ok(review.includes("--- 파일: 안건.md ---\n안건: 사무실 이전") && review.indexOf("[붙인 자료]\n") < review.indexOf("[당신의 단계]"));
    assert.deepEqual(ps.runs.map((r) => r.delivery), [undefined, { undelivered: ["도면.png"] }]);
  });

  it("회의 도중 자리를 도구에서 서비스로 바꾸면 그 자리의 다음 발언부터 서비스로 간다", async () => {
    const created = await meetings.createMeeting({ seats: [{ target: "codex" }, { target: "codex", name: "검토자" }], clientRequestId: rid() });
    const id = created.conversation.id;
    await meetings.meetingAction(id, { action: "remark", text: "첫 주제", clientRequestId: rid() });
    let snap = await waitMeetingDone(id);
    assert.deepEqual(snap.runs.map((r) => `${r.meta?.seatName}:${r.target}`), ["Codex:codex", "검토자:codex"]);
    assert.equal(chats().length, 0);
    // 첫 자리를 서비스로 옮긴다. 자동으로 붙은 이름은 서비스 이름이 되고, 자리에 서비스 이름이 적힌다.
    const moved = await meetings.meetingAction(id, { action: "seatModel", seatId: "s1", target: "local", model: "fake-large" });
    assert.deepEqual(moved.meeting.seats[0], { id: "s1", target: "local", targetLabel: "Local", model: "fake-large", name: "Local" });
    assert.deepEqual(moved.meeting.seats[1], created.meeting.seats[1]);
    await meetings.meetingAction(id, { action: "remark", text: "둘째 글", clientRequestId: rid() });
    snap = await waitMeetingDone(id);
    assert.deepEqual(snap.runs.map((r) => `${r.meta?.round}:${r.meta?.seatName}:${r.target}:${r.model ?? ""}:${r.status}`), [
      "1:Codex:codex::done", "1:검토자:codex::done", "2:Local:local:fake-large:done", "2:검토자:codex::done",
    ], "지난 발언의 도구 표시는 그대로다");
    assert.equal(chats().length, 1, "바꾼 자리의 발언만 서비스로 갔다");
    assert.equal(chats()[0].body!.model, "fake-large");
    const sent = chats()[0].body!.messages![0].content;
    assert.ok(sent.includes("- Local\n- 검토자 (Codex)"), sent.slice(0, 400));
    assert.ok(sent.includes('당신은 참석자 "Local"입니다.'));
    assert.ok(sent.includes("(1바퀴 · Codex) "), "앞 발언은 그때의 이름으로 남는다");
    // 모델을 비우면 서비스의 기본 모델을 적어 둔다. 목록에 없는 모델은 거절한다.
    const def = await meetings.meetingAction(id, { action: "seatModel", seatId: "s2", target: "local" });
    assert.deepEqual(def.meeting.seats[1], { id: "s2", target: "local", targetLabel: "Local", model: "fake-small", name: "검토자" });
    await assert.rejects(meetings.meetingAction(id, { action: "seatModel", seatId: "s2", target: "local", model: "없는-모델" }), (e: unknown) => service.toHttpError(e).status === 400);
    // 설치되지 않은 도구로는 옮기지 못한다.
    await assert.rejects(meetings.meetingAction(id, { action: "seatModel", seatId: "s2", target: "claude" }), (e: unknown) => service.toHttpError(e).status === 400 && service.toHttpError(e).body.error === "Claude Code: 설치 안 됨");
  });

  it("작성 맡기기: 모델 서비스에는 회의록만 맡긴다 — 워드·엑셀·PPT 는 거절하고, 서비스가 받는 글에는 파일을 만들라는 말이 없다", async () => {
    const created = await meetings.createMeeting({ seats: [{ target: "local", name: "가" }, { target: "codex", name: "나" }], clientRequestId: rid() });
    const id = created.conversation.id;
    await meetings.meetingAction(id, { action: "remark", text: "점심 메뉴", clientRequestId: rid() });
    await waitMeetingDone(id);
    const needsTool = (e: unknown) => service.toHttpError(e).status === 400 && /명령줄 도구.*만 만들 수 있습니다.*회의록만/.test(String(service.toHttpError(e).body.error));
    // 서비스 자리·회의 밖 서비스 모두 파일은 거절한다. 거절한 요청은 아무것도 바꾸지 않는다.
    await assert.rejects(meetings.meetingAction(id, { action: "conclude", seatId: "s1", outputs: ["docx"] }), needsTool);
    await assert.rejects(meetings.meetingAction(id, { action: "conclude", seatId: "s1", outputs: ["minutes", "pptx"] }), needsTool);
    await assert.rejects(meetings.meetingAction(id, { action: "conclude", writer: { target: "local" }, outputs: ["xlsx"] }), needsTool);
    let snap = await service.getSnapshot(id);
    assert.deepEqual([snap.meeting!.state, snap.meeting!.writer, snap.runs.length], ["done", undefined, 2]);
    // 회의록은 서비스에 맡길 수 있다. 서비스가 받는 글: 앞 발언 전부, 도구가 없다는 말, 파일·작업 폴더 이야기는 없다.
    const before = chats().length;
    await meetings.meetingAction(id, { action: "conclude", seatId: "s1", outputs: ["minutes"], note: "세 줄로" });
    snap = await waitMeetingDone(id);
    assert.deepEqual(snap.runs.map((r) => `${r.meta?.seatName}:${r.meta?.part}:${r.target}:${r.status}`), ["가:speak:local:done", "나:speak:codex:done", "가:conclude:local:done"]);
    assert.deepEqual(snap.runs[2].meta?.outputs, ["minutes"]);
    assert.equal(chats().length, before + 1);
    const minutes = chats().at(-1)!.body!.messages![0].content;
    assert.ok(minutes.includes("회의 전체를 정리하십시오") && minutes.includes("사용자의 추가 지시: 세 줄로"));
    assert.ok(minutes.includes(`(1바퀴 · 가) ${PIECES.join("")}`) && minutes.includes("(1바퀴 · 나) 코덱스의 답"));
    assert.ok(minutes.includes("도구를 쓸 수 없습니다"));
    assert.ok(!/파일을 만드십시오|작업 폴더|도구를 모두 쓸 수 있습니다|절대 경로/.test(minutes), minutes);
    // 도구 자리에는 파일을 맡길 수 있다. 파일을 맡겨 둔 채 실패한 작성자를 서비스로 바꾸지는 못한다.
    const sent = await meetings.meetingAction(id, { action: "conclude", seatId: "s2", outputs: ["docx"] });
    assert.deepEqual(sent.meeting.next?.outputs, ["docx"]);
    snap = await waitMeetingDone(id);
    assert.equal(snap.runs[3].meta?.seatName, "나");
    const prompt = codexPrompts().at(-1)!;
    assert.ok(prompt.includes("워드(.docx) 파일을 만드십시오") && prompt.includes(`작업 폴더: ${snap.meeting!.workDir}`));
    db.tx((d) => db.saveMeetingPlan(d, id, { ...db.getMeetingPlan(d, id)!, state: "error", conclude: "s2", write: { outputs: ["docx"] } }));
    await assert.rejects(meetings.meetingAction(id, { action: "seatModel", seatId: "s2", target: "local" }), needsTool);
    assert.equal((await service.getSnapshot(id)).meeting!.seats[1].target, "codex");
  });

  it("사용 흐름: 모델 서비스 자리 둘이 두 바퀴 의견을 주고받고, 회의 밖 도구에 워드 작성을 맡긴다 — 작성자는 앞 의견을 다 받고, 만든 파일이 답 아래와 목록에 붙고 내려받아진다", async () => {
    const created = await meetings.createMeeting({ seats: [{ target: "local", model: "fake-small", name: "가" }, { target: "local", model: "fake-large", name: "나" }], rounds: 2, clientRequestId: rid() });
    const id = created.conversation.id;
    await meetings.meetingAction(id, { action: "remark", text: "첫 달 운영 방식", clientRequestId: rid(), rounds: 2 });
    let snap = await waitMeetingDone(id);
    assert.deepEqual(snap.runs.map((r) => `${r.meta?.round}:${r.meta?.seatName}:${r.target}:${r.status}`), ["1:가:local:done", "1:나:local:done", "2:가:local:done", "2:나:local:done"]);
    // 서비스 자리는 도구가 없다: 받은 글에 작업 폴더·파일 만들기 이야기가 없고, 폴더에도 아무것도 없다. 뒤 자리는 앞 의견을 받는다.
    const asked = chats().map((c) => c.body!.messages![0].content);
    assert.equal(asked.length, 4);
    for (const text of asked) assert.ok(text.includes("도구를 쓸 수 없습니다") && !/작업 폴더|파일을 만드십시오/.test(text), text);
    const opinion = PIECES.join("");
    assert.ok(asked[1].includes(`(1바퀴 · 가) ${opinion}`) && asked[3].includes(`(2바퀴 · 가) ${opinion}`) && asked[2].includes(`(1바퀴 · 나) ${opinion}`));
    assert.deepEqual(service.listConversationFiles(id), { files: [], more: false, keptOnDelete: true });
    assert.equal(codexPrompts().length, 0);

    // 회의 밖 도구(codex)에 회의록과 워드를 맡긴다.
    process.env.FAKE_CODEX_WRITE = "첫달-운영.docx";
    try {
      const sent = await meetings.meetingAction(id, { action: "conclude", writer: { target: "codex" }, outputs: ["minutes", "docx"], note: "표로" });
      assert.deepEqual([sent.meeting.next?.seatId, sent.meeting.next?.outputs, sent.meeting.writer?.seat?.target], ["w", ["minutes", "docx"], "codex"]);
      snap = await waitMeetingDone(id);
    } finally {
      delete process.env.FAKE_CODEX_WRITE;
    }
    const written = snap.runs[4];
    assert.deepEqual([written.target, written.status, written.meta?.part, written.meta?.outputs, written.meta?.note], ["codex", "done", "conclude", ["minutes", "docx"], "표로"]);
    // 작성자가 받은 글: 네 발언 전부, 워드를 만들라는 말, 작업 폴더. 도구는 그 작업 폴더에서 돈다.
    const prompt = codexPrompts().at(-1)!;
    for (const line of [`(1바퀴 · 가) ${opinion}`, `(1바퀴 · 나) ${opinion}`, `(2바퀴 · 가) ${opinion}`, `(2바퀴 · 나) ${opinion}`]) assert.ok(prompt.includes(line), line);
    assert.ok(prompt.includes("작성자") && prompt.includes("워드(.docx) 파일을 만드십시오") && prompt.includes("사용자의 추가 지시: 표로") && prompt.includes(`작업 폴더: ${snap.meeting!.workDir}`));
    // 만든 파일: 작성자의 답 아래에만 붙고(서비스의 답에는 없다), 전체 목록에 있고, 내려받으면 그 내용이다.
    assert.deepEqual(snap.runs.map((r) => (r.meta?.files ?? []).map((f) => f.name)), [[], [], [], [], ["첫달-운영.docx"]]);
    const listed = service.listConversationFiles(id);
    assert.deepEqual(listed.files.map((f) => [f.path, f.size > 0]), [["첫달-운영.docx", true]]);
    const file = service.openConversationFile(id, "첫달-운영.docx");
    assert.match(file.mime, /wordprocessingml/);
    assert.equal(await new Response(file.body).text(), prompt);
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

  it("동시 차례: 도구 자리와 서비스 자리가 함께 답하고, 같은 서비스에 요청이 동시에 간다. 서로의 이번 답은 요청문에 없다", async () => {
    mode = "slow";
    const created = await meetings.createMeeting({
      topic: "점심 메뉴",
      seats: [{ target: "codex", name: "도구" }, { target: "local", name: "가" }, { target: "local", name: "나", model: "fake-large" }],
      facilitator: { type: "none" },
      rounds: 1,
      speak: "parallel",
      clientRequestId: rid(),
    });
    const id = created.conversation.id;
    // 두 서비스 요청이 모두 도착했는데 아직 둘 다 답하는 중이다.
    const start = Date.now();
    let snap = await service.getSnapshot(id);
    while (chats().length < 2 && Date.now() - start < 10_000) {
      await sleep(20);
      snap = await service.getSnapshot(id);
    }
    assert.equal(chats().length, 2);
    snap = await service.getSnapshot(id);
    assert.deepEqual(snap.runs.filter((r) => r.target === "local").map((r) => r.status), ["running", "running"]);
    assert.deepEqual(snap.meeting!.speaking?.filter((seatId) => seatId !== "s1"), ["s2", "s3"]);
    mode = "normal";
    snap = await waitMeetingDone(id);
    assert.deepEqual(snap.runs.map((r) => `${r.meta?.seatName}:${r.status}:${r.meta?.parallel}:${r.meta?.slot}`), ["도구:done:true:0", "가:done:true:1", "나:done:true:2"]);
    const sent = [...chats().map((call) => call.body!.messages![0].content), ...codexPrompts()];
    assert.equal(sent.length, 3);
    for (const prompt of sent) {
      assert.match(prompt, /서로의 이번 답은 보지 못합니다/);
      assert.doesNotMatch(prompt, /\(1바퀴 · /);
    }
  });
});
