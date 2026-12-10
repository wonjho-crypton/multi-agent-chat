import assert from "node:assert/strict";
import test from "node:test";

import { contextSourceText, contextText, effortRangeText, formatContextLength, metaLine, parseContextInput, pickMeta, runContext } from "../src/lib/chat/modelMeta.ts";
import { modelWithContext, withModelContext } from "../src/lib/chat/modelContext.ts";
import { EMPTY_CHAT_STATE, reportedContextKey } from "../src/lib/chat/clientState.ts";
import type { ChatRun, ChatTargetInfo } from "../src/lib/chat/types.ts";

test("context length 글: K·M 으로 줄이고, 값이 없으면 글도 없다", () => {
  assert.equal(formatContextLength(200_000), "200K");
  assert.equal(formatContextLength(1_000_000), "1M");
  assert.equal(formatContextLength(475_000), "475K");
  assert.equal(formatContextLength(258_400), "258K");
  assert.equal(formatContextLength(262_144), "262K");
  assert.equal(formatContextLength(131_072), "131K");
  assert.equal(formatContextLength(32_768), "32.8K");
  assert.equal(formatContextLength(8192), "8.2K");
  assert.equal(formatContextLength(4000), "4K");
  assert.equal(formatContextLength(512), "512");
  assert.equal(formatContextLength(1_048_576), "1.05M");
  assert.equal(formatContextLength(2_000_000), "2M");
  assert.equal(formatContextLength(999_999), "1M");
  for (const none of [undefined, null, 0, -5, Number.NaN]) assert.equal(formatContextLength(none), null);
  assert.equal(contextText(undefined), null);
  assert.equal(contextText({ tokens: 200_000, source: "list" }, { markManual: true }), "200K");
  assert.equal(contextText({ tokens: 64_000, source: "manual" }, { markManual: true }), "64K 직접 입력");
  assert.equal(contextText({ tokens: 64_000, source: "manual" }), "64K");
  assert.match(contextSourceText({ tokens: 1_000_000, source: "run" }), /1,000,000 토큰 · 이 모델의 마지막 실행이 알려 준 값/);
  assert.match(contextSourceText({ tokens: 64_000, source: "manual" }), /직접 넣은 값/);
  assert.match(contextSourceText({ tokens: 200_000, source: "list" }), /모델 목록에 적힌 값/);
});

test("직접 넣는 칸: 숫자와 K·M 만 받는다", () => {
  assert.equal(parseContextInput("200000"), 200_000);
  assert.equal(parseContextInput("200,000"), 200_000);
  assert.equal(parseContextInput(" 200k "), 200_000);
  assert.equal(parseContextInput("1M"), 1_000_000);
  assert.equal(parseContextInput("1.5m"), 1_500_000);
  assert.equal(parseContextInput("32.8K"), 32_800);
  for (const bad of ["", "많음", "200kb", "-5", "0", "1.5", "1e6", "200000000000"]) assert.equal(parseContextInput(bad), null, bad);
});

test("생각 수준 범위: 받지 않으면 글이 없다", () => {
  assert.equal(effortRangeText(["low", "medium", "high", "xhigh", "max"]), "low ~ max");
  assert.equal(effortRangeText(["high"]), "high");
  assert.equal(effortRangeText([]), null);
  assert.equal(effortRangeText(undefined), null);
});

const codex: ChatTargetInfo = {
  id: "codex",
  label: "Codex",
  available: true,
  defaultModel: "gpt-a",
  models: [
    { id: "gpt-a", label: "GPT A", efforts: ["low", "high"], defaultEffort: "high", context: { tokens: 475_000, source: "list" } },
    { id: "gpt-b", label: "GPT B", efforts: ["low"], defaultEffort: "low" },
    { id: "gpt-c", label: "GPT C" },
  ],
};

test("고른 값의 한 줄: 모델 · 생각 수준 · context length. 없는 칸은 빠진다", () => {
  // 모델을 비우면 기본 모델과 그 모델에서 쓰일 생각 수준.
  assert.equal(metaLine(pickMeta(codex, {})), "GPT A · high · 475K");
  assert.equal(metaLine(pickMeta(codex, { model: "gpt-a", effort: "low" })), "GPT A · low · 475K");
  // context length 를 모르는 모델은 그 칸이 없다("알 수 없음"을 쓰지 않는다).
  assert.equal(metaLine(pickMeta(codex, { model: "gpt-b" })), "GPT B · low");
  // 생각 수준을 받지 않는 모델에는 생각 수준이 없다 — 고른 값이 남아 있어도.
  assert.equal(metaLine(pickMeta(codex, { model: "gpt-c" })), "GPT C");
  assert.equal(metaLine(pickMeta(codex, { model: "gpt-c", effort: "high" })), "GPT C");
  // 기본 모델도 모르면 모델 칸은 emptyModel 글.
  const claude: ChatTargetInfo = { id: "claude", label: "Claude Code", available: true, models: [{ id: "opus", label: "Opus", efforts: ["low", "max"] }] };
  assert.equal(metaLine(pickMeta(claude, {}), { emptyModel: "기본" }), "기본");
  assert.equal(metaLine(pickMeta(claude, {})), "");
  assert.equal(metaLine(pickMeta(claude, { model: "opus", effort: "max" })), "Opus · max");
  // 모델을 비우고 보낼 때의 값(defaultContext)이 있으면 그 값을 쓴다.
  assert.equal(metaLine(pickMeta({ ...claude, defaultContext: { tokens: 1_000_000, source: "run" } }, {}), { emptyModel: "기본" }), "기본 · 1M");
  assert.equal(pickMeta({ ...claude, defaultContext: { tokens: 1_000_000, source: "run" } }, { model: "opus" }).context, null);
  // Agy 는 모델을 골라야 생각 수준이 정해진다.
  const agy: ChatTargetInfo = { id: "agy", label: "Agy", available: true, defaultModel: "neon", models: [{ id: "neon", label: "Neon", efforts: ["low", "medium"], defaultEffort: "medium" }] };
  assert.equal(pickMeta(agy, {}).effort, null);
  assert.equal(pickMeta(agy, { model: "neon" }).effort, "medium");
  // 목록을 모르는 대상(지운 서비스 등)은 고른 값을 그대로 보인다.
  assert.equal(metaLine(pickMeta(undefined, { model: "m1", effort: "high" })), "m1 · high");
  assert.equal(metaLine(pickMeta(undefined, {}), { emptyModel: "기본" }), "기본");
  assert.equal(metaLine(pickMeta(codex, { model: "gpt-a" }), { markManual: true }), "GPT A · high · 475K");
});

test("실행의 context length: 그 실행이 알려 준 값이 먼저, 없으면 그 모델의 값", () => {
  const run = (patch: Partial<ChatRun>): Pick<ChatRun, "model" | "usage"> => ({ ...patch });
  assert.deepEqual(runContext(codex, run({ model: "gpt-a", usage: { contextWindow: 258_400 } })), { tokens: 258_400, source: "run" });
  assert.deepEqual(runContext(codex, run({ model: "gpt-a" })), { tokens: 475_000, source: "list" });
  assert.deepEqual(runContext(codex, run({})), { tokens: 475_000, source: "list" });
  assert.equal(runContext(codex, run({ model: "gpt-b", usage: { outputTokens: 5 } })), null);
  assert.equal(runContext(undefined, run({ model: "x" })), null);
});

test("값 얹기: 직접 넣은 값 > 마지막 실행이 알려 준 값 > 목록의 값. 근거가 없으면 얹지 않는다", () => {
  const reported = { "gpt-a": { tokens: 258_400, at: "2026-12-10T05:00:00.000Z" }, "gpt-c": { tokens: 128_000, at: "2026-12-09T05:00:00.000Z" } };
  assert.deepEqual(modelWithContext(codex.models![0], undefined, {}).context, { tokens: 475_000, source: "list" });
  assert.deepEqual(modelWithContext(codex.models![0], undefined, reported).context, { tokens: 258_400, source: "run" });
  assert.deepEqual(modelWithContext(codex.models![0], { "gpt-a": 300_000 }, reported).context, { tokens: 300_000, source: "manual" });
  const plain = modelWithContext(codex.models![1], { "gpt-a": 300_000 }, reported);
  assert.equal(plain, codex.models![1], "근거가 없는 모델은 그대로다");
  assert.equal("context" in plain, false);
  // 이름이 Object 의 기본 속성과 같은 모델도 값을 지어내지 않는다.
  assert.equal("context" in modelWithContext({ id: "constructor", label: "c" }, {}, {}), false);

  const info = withModelContext(codex, { "gpt-b": 64_000 }, reported);
  assert.deepEqual(info.models!.map((model) => model.context), [{ tokens: 258_400, source: "run" }, { tokens: 64_000, source: "manual" }, { tokens: 128_000, source: "run" }]);
  // 모델을 비우고 보낼 때: 기본 모델의 값.
  assert.deepEqual(info.defaultContext, { tokens: 258_400, source: "run" });
  // 모델을 비우고 보낸 실행("")이 알려 준 값: 기본 모델의 값이 목록의 값이거나 더 오래됐으면 이 값을 쓴다.
  const blankNew = { "": { tokens: 1_000_000, at: "2026-12-10T06:00:00.000Z" } };
  assert.deepEqual(withModelContext(codex, undefined, blankNew).defaultContext, { tokens: 1_000_000, source: "run" });
  assert.deepEqual(withModelContext(codex, undefined, { ...reported, ...blankNew }).defaultContext, { tokens: 1_000_000, source: "run" });
  assert.deepEqual(withModelContext(codex, undefined, { ...reported, "": { tokens: 1_000_000, at: "2026-12-01T00:00:00.000Z" } }).defaultContext, { tokens: 258_400, source: "run" });
  // 모델을 비우고 보낸 실행이 목록의 다른 모델로 돌았으면(그 뒤 기본 모델이 바뀐 경우) 그 값을 지금 기본 모델의 값으로 쓰지 않는다.
  const moved = { "": { tokens: 128_000, at: "2026-12-10T07:00:00.000Z", served: "gpt-c" }, "gpt-c": { tokens: 128_000, at: "2026-12-10T08:00:00.000Z", served: "gpt-c" } };
  assert.deepEqual(withModelContext(codex, undefined, moved).defaultContext, { tokens: 475_000, source: "list" });
  assert.deepEqual(withModelContext({ ...codex, defaultModel: "gpt-c" }, undefined, moved).defaultContext, { tokens: 128_000, source: "run" });
  // 실제 모델 이름이 목록의 이름과 다른 도구(별칭으로 고르는 도구)는 가릴 수 없으므로 그 값을 쓴다.
  assert.deepEqual(withModelContext(codex, undefined, { "": { ...moved[""], served: "served-full-name" } }).defaultContext, { tokens: 128_000, source: "run" });
  // 직접 넣은 값은 늘 먼저다.
  assert.deepEqual(withModelContext(codex, { "gpt-a": 300_000 }, { ...reported, ...blankNew }).defaultContext, { tokens: 300_000, source: "manual" });
  // 늘 모델 하나를 골라 보내는 대상(서비스 등)은 그 모델의 값만 쓴다.
  assert.deepEqual(withModelContext({ ...codex, requiresModel: true }, undefined, blankNew).defaultContext, { tokens: 475_000, source: "list" });
  // 기본 모델을 모르는 도구: 모델을 비우고 보낸 실행의 값만.
  const claude: ChatTargetInfo = { id: "claude", label: "Claude Code", available: true, models: [{ id: "opus", label: "Opus" }] };
  assert.equal(withModelContext(claude, undefined, {}).defaultContext, undefined);
  assert.deepEqual(withModelContext(claude, undefined, blankNew).defaultContext, { tokens: 1_000_000, source: "run" });
  assert.equal(withModelContext(claude, undefined, blankNew).models![0].context, undefined);
  // 쓸 수 없는 대상은 그대로.
  const off: ChatTargetInfo = { id: "agy", label: "Agy", available: false, reason: "설치 안 됨" };
  assert.equal(withModelContext(off, { x: 1000 }, blankNew), off);
});

test("화면이 대상 목록을 다시 읽는 때: 실행이 알려 준 context length 가 새로 생겼을 때만 글이 바뀐다", () => {
  const run = (id: string, patch: Partial<ChatRun>): ChatRun => ({
    id, conversationId: "c", turnId: "t", target: "claude", kind: "answer", status: "done", text: "", steps: [], carry: { mode: "none", turns: 0, chars: 0 }, startedAt: "2026-12-10T00:00:00.000Z", ...patch,
  });
  const state = (runs: ChatRun[]) => ({ ...EMPTY_CHAT_STATE, runs: Object.fromEntries(runs.map((r) => [r.id, r])) });
  assert.equal(reportedContextKey(state([])), "");
  assert.equal(reportedContextKey(state([run("a", { usage: { outputTokens: 5 } })])), "");
  const one = reportedContextKey(state([run("a", { servedModel: "claude-opus-5-5", usage: { contextWindow: 1_000_000 } })]));
  assert.equal(one, "claude||claude-opus-5-5|1000000");
  // 같은 값을 알려 준 실행이 더 와도 글은 같다.
  assert.equal(reportedContextKey(state([run("a", { servedModel: "claude-opus-5-5", usage: { contextWindow: 1_000_000 } }), run("b", { servedModel: "claude-opus-5-5", usage: { contextWindow: 1_000_000 } })])), one);
  assert.notEqual(reportedContextKey(state([run("a", { servedModel: "claude-opus-5-5", usage: { contextWindow: 1_000_000 } }), run("b", { target: "codex", model: "gpt-a", usage: { contextWindow: 258_400 } })])), one);
});
