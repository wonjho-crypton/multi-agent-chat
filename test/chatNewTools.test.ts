import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { removeTemp } from "./fakeCli.ts";
import { buildCliCommand, parseCliLine, parseOpenclawOutput } from "../src/lib/chat/cliStream.ts";
import { parseCopilotSession, parseGrokModels, parseHermesStatus, parseOpenclawModels } from "../src/lib/chat/models.ts";
import { parseLoginStatus } from "../src/lib/chat/toolLogin.ts";
import { isFreeModelItem } from "../src/lib/chat/openaiCompat.ts";
import { prefModels, sanitizePreference, toSelections, toggleModel } from "../src/lib/chat/clientState.ts";
import type { ChatTargetInfo } from "../src/lib/chat/types.ts";

const FIXTURES = path.join(import.meta.dirname, "fixtures/chat");

describe("Copilot CLI 출력(2026-12-12 실측 copilot 1.0.125)", () => {
  const lines = fs.readFileSync(path.join(FIXTURES, "copilot-turn1.jsonl"), "utf8").split("\n").filter(Boolean);
  const records = lines.flatMap((line) => parseCliLine("copilot", line));
  it("세션 id·도구 단계·답 조각·최종 답·실제 모델·출력 토큰", () => {
    assert.deepEqual(records.find((r) => r.kind === "session"), { kind: "session", sessionId: "726e3195-36cd-4de0-99a9-8c0a57720fed" });
    assert.ok(records.some((r) => r.kind === "status" && r.step && r.text.includes("Count entries")));
    const delta = records.filter((r) => r.kind === "delta").map((r) => (r as { text: string }).text).join("");
    assert.equal(delta, "이 폴더의 항목은 2개입니다.");
    assert.deepEqual(records.filter((r) => r.kind === "final").at(-1), { kind: "final", text: "이 폴더의 항목은 2개입니다.", isError: false, errorText: null });
    assert.ok(records.some((r) => r.kind === "model" && r.model === "gpt-6-luna"));
    const out = records.filter((r) => r.kind === "usage").reduce((n, r) => n + ((r as { usage: { outputTokens?: number } }).usage.outputTokens ?? 0), 0);
    assert.equal(out, 50);
  });
  it("종료 코드가 0 이 아니면 오류로 끝낸다", () => {
    const [rec] = parseCliLine("copilot", JSON.stringify({ type: "result", exitCode: 1 }));
    assert.equal(rec.kind, "final");
    assert.equal((rec as { isError: boolean }).isError, true);
  });
  it("실행 인자: JSON 출력·안전 판정기·작업 폴더·이어가기", () => {
    const { args } = buildCliCommand("copilot", "/bin/copilot", "질문", "/work", "sess-1", "/tmp/x", { model: "auto", effort: "high" });
    assert.deepEqual(args.slice(0, 4), ["-p", "질문", "--output-format", "json"]);
    assert.ok(args.includes("--assisted-approval"));
    assert.deepEqual(args.slice(args.indexOf("--add-dir"), args.indexOf("--add-dir") + 2), ["--add-dir", "/work"]);
    assert.deepEqual(args.slice(-6), ["--model", "auto", "--reasoning-effort", "high", "--resume", "sess-1"]);
  });
  it("로그인 상태: 묻는 명령이 없어 늘 알 수 없음(지어내지 않는다)", () => {
    assert.equal(parseLoginStatus("copilot", { code: 0, stdout: "GitHub Copilot CLI 1.0.125." }), "unknown");
  });
  it("ACP 세션 응답: 모델 목록이 오면 로그인됨, 없으면 로그인 필요, 응답이 없으면 알 수 없음", () => {
    const loggedIn = parseCopilotSession({ sessionId: "s", models: { availableModels: [{ modelId: "auto", name: "Auto" }, { modelId: "auto", name: "Auto" }, { modelId: "gpt-x", name: "GPT X" }], currentModelId: "auto" } });
    assert.equal(loggedIn.state, "in");
    assert.deepEqual(loggedIn.list.models, [{ id: "auto", label: "Auto" }, { id: "gpt-x", label: "GPT X" }]);
    assert.equal(loggedIn.list.defaultModel, "auto");
    const out = parseCopilotSession({ sessionId: "s", modes: {} });
    assert.equal(out.state, "out");
    assert.deepEqual(out.list.models, []);
    assert.ok(out.list.modelsNote);
    assert.equal(parseCopilotSession(null).state, "unknown");
  });
});

describe("Hermes Agent 출력(2026-12-12 실측 형식)", () => {
  const lines = fs.readFileSync(path.join(FIXTURES, "hermes-turn1.jsonl"), "utf8").split("\n").filter(Boolean);
  const records = lines.flatMap((line) => parseCliLine("hermes", line));
  it("세션 id·모델·글 조각·최종·사용량", () => {
    assert.deepEqual(records.filter((r) => r.kind === "session").map((r) => (r as { sessionId: string }).sessionId), ["20261212_000000_abc123", "20261212_000000_abc123"]);
    assert.deepEqual(records.find((r) => r.kind === "model"), { kind: "model", model: "local-model-1" });
    assert.equal(records.filter((r) => r.kind === "delta").map((r) => (r as { text: string }).text).join(""), "I am Hermes Agent running on a local model.");
    assert.deepEqual(records.find((r) => r.kind === "usage"), { kind: "usage", usage: { inputTokens: 20420, outputTokens: 86 } });
    const final = records.find((r) => r.kind === "final") as { isError: boolean; text: string };
    assert.equal(final.isError, false);
  });
  it("종료 코드가 0 이 아니면 오류", () => {
    const final = parseCliLine("hermes", JSON.stringify({ type: "result", exit_code: 2, text: "" })).find((r) => r.kind === "final");
    assert.equal((final as { isError: boolean }).isError, true);
  });
  it("실행 명령: 비대화형 stream-json, 작업 폴더, 모델·강도·이어가기", () => {
    const { args } = buildCliCommand("hermes", "/bin/hermes", "질문", "/work", "sess-9", "/tmp/x", { model: "m1", effort: "high" });
    assert.deepEqual(args.slice(0, 9), ["chat", "-q", "질문", "--format", "stream-json", "--in", "/work", "--source", "multi-agent-chat"]);
    assert.deepEqual(args.slice(-6), ["-m", "m1", "--reasoning", "high", "--resume", "sess-9"]);
  });
  it("상태: 모델 줄이 있으면 준비됨, 그 모델이 기본 모델", () => {
    const text = "  Model:        local-model-1\n  Provider:     openai\n";
    assert.equal(parseLoginStatus("hermes", { code: 0, stdout: text }), "in");
    assert.deepEqual(parseHermesStatus(text), { models: [{ id: "local-model-1", label: "local-model-1" }], defaultModel: "local-model-1" });
    assert.equal(parseLoginStatus("hermes", { code: 0, stdout: "no model" }), "unknown");
    assert.equal(parseHermesStatus("").models.length, 0);
  });
});

describe("Grok CLI 출력(2026-12-12 실측 grok 1.0.106)", () => {
  const lines = fs.readFileSync(path.join(FIXTURES, "grok-turn1.jsonl"), "utf8").split("\n").filter(Boolean);
  const records = lines.flatMap((line) => parseCliLine("grok", line));
  it("세션 id·실제 모델·도구 단계·글 덩어리·최종·사용량. 생각 조각은 답에 섞이지 않는다", () => {
    assert.deepEqual(records.find((r) => r.kind === "session"), { kind: "session", sessionId: "01a26759-433a-7071-a3a6-c1e50bc05c91" });
    assert.ok(records.some((r) => r.kind === "model" && r.model === "grok-4.7"));
    assert.ok(records.some((r) => r.kind === "status" && r.step && r.text.startsWith("search_replace: /work/hello.txt")));
    const answers = records.filter((r) => r.kind === "answer").map((r) => (r as { text: string }).text);
    assert.deepEqual(answers, ["hello.txt에 '안녕'을 쓰고 확인한 뒤 '완료'만 답하겠습니다.", "완료"]);
    const final = records.find((r) => r.kind === "final") as { isError: boolean };
    assert.equal(final.isError, false);
    const usage = records.find((r) => r.kind === "usage") as { usage: { inputTokens?: number; outputTokens?: number } };
    assert.ok((usage.usage.inputTokens ?? 0) > 0 && (usage.usage.outputTokens ?? 0) > 0);
    assert.equal(records.filter((r) => r.kind === "delta").length, 0);
  });
  it("실패 결과는 오류로 끝낸다", () => {
    const [rec] = parseCliLine("grok", JSON.stringify({ type: "result", subtype: "error_max_turns", is_error: true, result: "한도" }));
    assert.deepEqual(rec, { kind: "final", text: null, isError: true, errorText: "한도" });
  });
  it("실행 인자: stream-json·auto 허가·작업 폴더·이어가기(부분 메시지 없음)", () => {
    const { args } = buildCliCommand("grok", "/bin/grok", "질문", "/work", "sess-1", "/tmp/x", { model: "grok-4.7" });
    assert.deepEqual(args.slice(0, 4), ["-p", "질문", "--output-format", "stream-json"]);
    assert.equal(args.includes("--include-partial-messages"), false);
    assert.deepEqual(args.slice(args.indexOf("--cwd"), args.indexOf("--cwd") + 2), ["--cwd", "/work"]);
    assert.deepEqual(args.slice(-4), ["--model", "grok-4.7", "--resume", "sess-1"]);
  });
  it("모델 목록·로그인 상태: `grok models` 글에서 읽는다", () => {
    const text = "You are logged in with grok.com.\n\nDefault model: grok-4.7\n\nAvailable models:\n  * grok-4.7 (default)\n  * grok-4.7-mini\n";
    assert.deepEqual(parseGrokModels(text), { models: [{ id: "grok-4.7", label: "grok-4.7" }, { id: "grok-4.7-mini", label: "grok-4.7-mini" }], defaultModel: "grok-4.7" });
    assert.deepEqual(parseGrokModels("Error: something"), { models: [] });
    assert.equal(parseLoginStatus("grok", { code: 0, stdout: text }), "in");
    assert.equal(parseLoginStatus("grok", { code: 1, stdout: "You are not logged in. Run grok login." }), "out");
  });
});

describe("모델 고르기 — 무료 표시와 서비스 여러 모델", () => {
  it("무료: `:free` 로 끝나거나 입력·출력 단가가 모두 0. 단가를 모르면 무료로 보지 않는다", () => {
    assert.equal(isFreeModelItem({ id: "meta/llama:free" }), true);
    assert.equal(isFreeModelItem({ id: "a/b", pricing: { prompt: "0", completion: "0" } }), true);
    assert.equal(isFreeModelItem({ id: "a/b", pricing: { prompt: "0", completion: "0.000002" } }), false);
    assert.equal(isFreeModelItem({ id: "a/b" }), false);
  });
  const svc: ChatTargetInfo = { id: "svc:or", label: "OpenRouter", available: true, requiresModel: true, defaultModel: "a/one", models: [{ id: "a/one", label: "a/one" }, { id: "b/two", label: "b/two" }, { id: "c/three", label: "c/three" }] };
  it("서비스에서 모델을 켜고 끄면 모델마다 한 자리로 보낸다. 마지막 하나는 끄지 않는다", () => {
    let pref = toggleModel(svc, {}, "b/two");
    assert.deepEqual(prefModels(pref), ["a/one", "b/two"], "기본 상태에서 켜면 기본 모델과 함께");
    pref = toggleModel(svc, pref, "c/three");
    assert.deepEqual(toSelections(svc, "svc:or", pref), [{ id: "svc:or", model: "a/one" }, { id: "svc:or", model: "b/two" }, { id: "svc:or", model: "c/three" }]);
    pref = toggleModel(svc, pref, "a/one");
    assert.deepEqual(prefModels(pref), ["b/two", "c/three"]);
    pref = toggleModel(svc, pref, "b/two");
    assert.deepEqual(prefModels(pref), ["c/three"]);
    pref = toggleModel(svc, pref, "c/three");
    assert.deepEqual(prefModels(pref), ["c/three"], "마지막 하나는 남는다");
  });
  it("함께 보낼 모델은 채팅에서만 — 회의 자리 등 한 모델만 쓰는 곳에는 싣지 않는다. 목록에 없는 모델은 버린다", () => {
    const pref = { model: "a/one", extraModels: ["b/two", "gone/x", "a/one"] };
    assert.deepEqual(sanitizePreference(svc, pref), { model: "a/one" });
    assert.deepEqual(sanitizePreference(svc, pref, true), { model: "a/one", extraModels: ["b/two"] });
    const tool: ChatTargetInfo = { id: "codex", label: "Codex", available: true, models: [{ id: "m1", label: "m1" }, { id: "m2", label: "m2" }] };
    assert.deepEqual(sanitizePreference(tool, { model: "m1", extraModels: ["m2"] }, true), { model: "m1" }, "도구는 한 모델");
  });
});

describe("대화 즐겨찾기", () => {
  const saved = { ...process.env };
  let root = "";
  before(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "mmc-pin-"));
    process.env.MMC_DB = path.join(root, "pin.sqlite3");
  });
  after(() => {
    process.env = saved;
    removeTemp(root);
  });
  it("고정한 대화가 맨 위에 오고, 고정만 바꾸면 마지막으로 바뀐 때를 건드리지 않는다. true/false 가 아니면 거절", async () => {
    const service = await import("../src/lib/chat/service.ts");
    const a = service.createConversation();
    await new Promise((r) => setTimeout(r, 5));
    const b = service.createConversation();
    const pinned = service.updateConversation(a.id, { pinned: true });
    assert.equal(pinned.pinned, true);
    assert.equal(pinned.updatedAt, a.updatedAt);
    const ids = service.listConversations(10).map((c) => c.id);
    assert.deepEqual(ids.slice(0, 2), [a.id, b.id]);
    assert.throws(() => service.updateConversation(a.id, { pinned: "yes" }), (e: unknown) => service.toHttpError(e).status === 400);
    assert.equal(service.updateConversation(a.id, { pinned: false }).pinned, undefined);
  });
});

// 첫 봉투는 openclaw 2026.11.13 docs/cli/agent.md 의 예시 모양이다. 실측 출력은 아래 "실측" 시험에 있다.
describe("OpenClaw agent exec --json", () => {
  const envelope = {
    ok: true, status: "ok", final: "안녕하세요", payloads: [{ text: "안녕하세요" }],
    usage: { input: 120, output: 8, total: 128 }, costUsd: 0.0021, codeModeEngaged: false, assistantTurns: 2,
    model: "gpt-6-astra", provider: "openai", sessionId: "019abc",
  };
  it("한 줄 봉투: 답·모델·사용량", () => {
    const records = parseCliLine("openclaw", JSON.stringify(envelope));
    assert.deepEqual(records, [
      { kind: "model", model: "openai/gpt-6-astra" },
      { kind: "usage", usage: { inputTokens: 120, outputTokens: 8, costUsd: 0.0021 } },
      { kind: "final", text: "안녕하세요", isError: false, errorText: null },
    ]);
  });
  it("여러 줄로 찍힌 봉투와 앞에 섞인 줄도 읽는다", () => {
    const raw = `warming up\n${JSON.stringify(envelope, null, 2)}\n`;
    assert.equal(parseOpenclawOutput(raw).find((r) => r.kind === "final")?.text, "안녕하세요");
    assert.deepEqual(parseOpenclawOutput("no json here"), []);
  });
  it("실패 봉투는 오류로", () => {
    const final = parseCliLine("openclaw", JSON.stringify({ ok: false, status: "error", model: null, provider: null, error: { message: "No API key", kind: "auth" } })).find((r) => r.kind === "final");
    assert.deepEqual(final, { kind: "final", text: null, isError: true, errorText: "No API key" });
    const timeout = parseCliLine("openclaw", JSON.stringify({ ok: false, status: "timeout" })).find((r) => r.kind === "final");
    assert.equal(timeout?.kind === "final" && timeout.isError, true);
  });
  // 아래 두 출력은 2026-12-12 다른 맥에 설치한 openclaw 2026.12.9 에서 실제로 받은 것이다(oMLX 의 Qwen3.8-Flash 연결, 세션 ID·글만 줄임).
  it("실측 봉투(2026.12.9): provider/model, 사용량, 답", () => {
    const real = `[agent/embedded] warning line\n${JSON.stringify({
      ok: true, status: "ok", final: "안녕하세요, OpenClaw 어시스턴트입니다.", payloads: [{ text: "안녕하세요, OpenClaw 어시스턴트입니다.", mediaUrl: null }],
      usage: { usageReport: { state: "available" }, input: 7138, output: 60, cacheRead: 0, cacheWrite: 0, reasoningTokens: 21, total: 7198 },
      codeModeEngaged: false, assistantTurns: 1, bridgeCalls: { search: 0, describe: 0, call: 0 },
      model: "Qwen3.8-Flash-Next-oQ4e-mtp", provider: "omlx", sessionId: "d3eb",
    }, null, 2)}\n`;
    assert.deepEqual(parseOpenclawOutput(real), [
      { kind: "model", model: "omlx/Qwen3.8-Flash-Next-oQ4e-mtp" },
      { kind: "usage", usage: { inputTokens: 7138, outputTokens: 60 } },
      { kind: "final", text: "안녕하세요, OpenClaw 어시스턴트입니다.", isError: false, errorText: null },
    ]);
  });
  it("실측 모델 목록(models list --json): key 가 ID, default 태그가 기본, 쓸 수 없는 모델은 뺀다", () => {
    const list = parseOpenclawModels(JSON.stringify({ count: 3, models: [
      { key: "omlx/Qwen3.8-Flash-Next-oQ4e-mtp", name: "Qwen3.8 Flash", input: "text", contextWindow: 262144, local: true, available: true, tags: ["default"] },
      { key: "llama-cpp/gemma-4-e4b-it-q4_k_m", name: "Gemma 4 E4B (Q4_K_M)", input: "text", contextWindow: 65536, contextTokens: 32768, local: true, available: true, tags: [] },
      { key: "openai/gpt-x", name: "GPT X", available: false, tags: [] },
    ] }));
    assert.equal(list.defaultModel, "omlx/Qwen3.8-Flash-Next-oQ4e-mtp");
    assert.deepEqual(list.models.map((m) => [m.id, m.label, m.context?.tokens]), [["omlx/Qwen3.8-Flash-Next-oQ4e-mtp", "Qwen3.8 Flash", 262144], ["llama-cpp/gemma-4-e4b-it-q4_k_m", "Gemma 4 E4B (Q4_K_M)", 32768]]);
    assert.equal(parseOpenclawModels("").models.length, 0);
    assert.ok(parseOpenclawModels("not json").modelsNote);
  });
  it("명령: agent exec, 작업 폴더, 모델, 생각 수준, 글은 -- 뒤", () => {
    const { args } = buildCliCommand("openclaw", "/bin/openclaw", "-질문", "/work", "ignored", "/tmp/x", { model: "anthropic/claude-x", effort: "high" });
    assert.deepEqual(args, ["agent", "exec", "--cwd", "/work", "--json", "--model", "anthropic/claude-x", "--thinking", "high", "--", "-질문"]);
    assert.equal(parseLoginStatus("openclaw", { code: 0, stdout: "2026.12.9" }), "unknown");
  });
});
