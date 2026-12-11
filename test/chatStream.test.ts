import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { buildCliCommand, parseCliLine, type CliTarget, type StreamRecord } from "../src/lib/chat/cliStream.ts";
import { buildCarryPrompt, computeUnseen, renderItem, CARRY_HEADER, SYNTHESIS_HEADER, synthesisRequest, type CarryRun, type CarryTurn } from "../src/lib/chat/carryOver.ts";
import { readCompleteLines, spawnCwdFor } from "../src/lib/chat/runner.ts";
import { parseAgyModels } from "../src/lib/chat/models.ts";
import { claudeLimitsFromEvent, mergeLimits, readCodexLimits } from "../src/lib/chat/usageLimits.ts";
import { estimateCostUsd, withEstimatedCost } from "../src/lib/chat/pricing.ts";
import os from "node:os";

const FIXTURES = path.join(import.meta.dirname, "fixtures/chat");

function parseFixture(target: CliTarget, name: string): StreamRecord[] {
  return fs.readFileSync(path.join(FIXTURES, name), "utf8").split("\n").flatMap((line) => parseCliLine(target, line));
}

function summarize(records: StreamRecord[]) {
  return {
    sessions: [...new Set(records.flatMap((r) => (r.kind === "session" ? [r.sessionId] : [])))],
    deltas: records.flatMap((r) => (r.kind === "delta" ? [r.text] : [])).join(""),
    answers: records.flatMap((r) => (r.kind === "answer" ? [r.text] : [])),
    final: records.find((r) => r.kind === "final") as Extract<StreamRecord, { kind: "final" }> | undefined,
    usage: records.filter((r) => r.kind === "usage").map((r) => (r as Extract<StreamRecord, { kind: "usage" }>).usage),
  };
}

describe("채팅 — CLI 진행 출력 파서 (실제 출력 fixtures)", () => {
  it("claude: 조각·세션 ID·최종 답·사용량", () => {
    for (const [file, answer] of [["claude-turn1.jsonl", "5"], ["claude-turn2-resume.jsonl", "6"]] as const) {
      const s = summarize(parseFixture("claude", file));
      assert.deepEqual(s.sessions, ["11111111-1111-4111-8111-111111111111"]);
      assert.equal(s.deltas, answer);
      assert.equal(s.final?.text, answer);
      assert.equal(s.final?.isError, false);
      assert.equal(s.usage.length, 1);
      assert.ok((s.usage[0].inputTokens ?? 0) > 0);
      assert.equal(s.usage[0].outputTokens, 3);
      assert.ok((s.usage[0].costUsd ?? 0) > 0);
    }
  });

  it("codex: thread_id·agent_message·사용량", () => {
    for (const [file, answer, input, cached] of [["codex-turn1.jsonl", "5", 25748, 13440], ["codex-turn2-resume.jsonl", "6", 61307, 39040]] as const) {
      const s = summarize(parseFixture("codex", file));
      assert.deepEqual(s.sessions, ["22222222-2222-7222-8222-222222222222"]);
      assert.deepEqual(s.answers, [answer]);
      assert.equal(s.final, undefined);
      assert.deepEqual(s.usage, [{ inputTokens: input, outputTokens: answer === "5" ? 5 : 10, thinkingTokens: 0, cachedInputTokens: cached }]);
    }
  });

  it("agy: conversation_id·text_delta·result.response·사용량", () => {
    for (const [file, answer] of [["agy-turn1.jsonl", "5\n"], ["agy-turn2-resume.jsonl", "6\n"]] as const) {
      const records = parseFixture("agy", file);
      const s = summarize(records);
      assert.deepEqual(s.sessions, ["33333333-3333-4333-8333-333333333333"]);
      assert.equal(s.deltas, answer);
      assert.equal(s.final?.text, answer);
      assert.equal(s.final?.isError, false);
      // 단계별 사용량은 더하고(add), result 의 사용량은 대화 누적이라 첫 질문(num_turns 1)에서만 대체값(fallback)으로 쓴다.
      const usageRecs = records.filter((r) => r.kind === "usage") as Extract<StreamRecord, { kind: "usage" }>[];
      assert.deepEqual(usageRecs.filter((r) => r.mode === "add").map((r) => r.usage), file === "agy-turn1.jsonl" ? [{ inputTokens: 14827, outputTokens: 36, thinkingTokens: 34 }] : [{ inputTokens: 2315, outputTokens: 25, thinkingTokens: 23 }]);
      assert.equal(usageRecs.filter((r) => r.mode === "fallback").length, file === "agy-turn1.jsonl" ? 1 : 0);
    }
    // system_message 단계는 작업 상세(step)로 간다. user_input 은 남기지 않는다.
    const steps = parseFixture("agy", "agy-turn2-resume.jsonl").filter((r) => r.kind === "status");
    assert.deepEqual(steps, [{ kind: "status", text: "system_message", step: true }]);
  });

  it("도구 사용·thinking·모르는 줄·JSON 아닌 줄", () => {
    assert.deepEqual(parseCliLine("claude", JSON.stringify({ type: "stream_event", event: { type: "content_block_start", index: 1, content_block: { type: "tool_use", name: "WebSearch" } } })), [
      { kind: "status", text: "도구: WebSearch", step: true, phase: "working" },
    ]);
    assert.deepEqual(parseCliLine("claude", JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "속생각" } } })), []);
    assert.deepEqual(parseCliLine("codex", JSON.stringify({ type: "item.completed", item: { type: "command_execution", command: "ls -la", exit_code: 0 } })), [
      { kind: "status", text: "명령 실행: ls -la (종료 0)", step: true, phase: "working" },
    ]);
    assert.deepEqual(parseCliLine("codex", JSON.stringify({ type: "turn.failed", error: { message: "quota" } })), [{ kind: "error", text: "quota" }]);
    for (const t of ["claude", "codex", "agy"] as const) {
      assert.deepEqual(parseCliLine(t, "Warning: --mode auto is not available"), []);
      assert.deepEqual(parseCliLine(t, "{broken json"), []);
      assert.deepEqual(parseCliLine(t, JSON.stringify({ type: "who-knows", event: "nope" })), []);
      assert.deepEqual(parseCliLine(t, "[1,2]"), []);
    }
    const err = parseCliLine("claude", JSON.stringify({ type: "result", subtype: "error_max_turns", is_error: true, session_id: "s" }));
    assert.equal((err.find((r) => r.kind === "final") as { isError: boolean }).isError, true);
  });

  it("실행 인자: 첫 질문과 이어가기", () => {
    assert.deepEqual(buildCliCommand("claude", "/b/claude", "질문", "/w", null, "/l"), {
      cmd: "/b/claude",
      args: ["-p", "질문", "--output-format", "stream-json", "--verbose", "--include-partial-messages", "--permission-mode", "auto"],
    });
    assert.deepEqual(buildCliCommand("claude", "/b/claude", "질문", "/w", "sess", "/l").args.slice(-2), ["--resume", "sess"]);
    assert.deepEqual(buildCliCommand("codex", "/b/codex", "질문", "/w", null, "/l").args, [
      "exec", "--json", "--skip-git-repo-check", "-c", 'sandbox_mode="workspace-write"', "-o", "/l", "-C", "/w", "--", "질문",
    ]);
    // 회의·단계 진행의 자리는 인터넷도 쓴다. 쓰기 범위(샌드박스)는 그대로다.
    const online = buildCliCommand("codex", "/b/codex", "질문", "/w", null, "/l", { network: true }).args;
    assert.ok(online.includes("sandbox_workspace_write.network_access=true") && online.includes('sandbox_mode="workspace-write"'));
    assert.deepEqual(buildCliCommand("codex", "/b/codex", "질문", "/w", "th", "/l").args, [
      "exec", "resume", "--json", "--skip-git-repo-check", "-c", 'sandbox_mode="workspace-write"', "-o", "/l", "--", "th", "질문",
    ]);
    assert.deepEqual(buildCliCommand("agy", "/b/agy", "질문", "/w", null, "/l").args, ["-p", "질문", "--output-format", "stream-json", "--mode", "auto", "--add-dir", "/w"]);
    assert.deepEqual(buildCliCommand("agy", "/b/agy", "질문", "/w", "cv", "/l").args.slice(-2), ["--conversation", "cv"]);
  });

  it("실행 인자: 모델·강도·이미지·첨부 폴더(2026-12-09 실측 형식)", () => {
    const opts = { model: "haiku", effort: "low", addDirs: ["/u"], images: ["/u/a.png"] };
    const c = buildCliCommand("claude", "/b/claude", "질문", "/w", "sess", "/l", opts).args;
    assert.deepEqual(c.slice(8), ["--model", "haiku", "--effort", "low", "--add-dir", "/u", "--resume", "sess"]);
    assert.ok(!c.some((a) => a.includes("a.png")), "claude 는 이미지를 인자로 받지 않는다(경로 줄 + --add-dir)");
    const x = buildCliCommand("codex", "/b/codex", "질문", "/w", "th", "/l", { model: "gpt-6-luna", effort: "medium", images: ["/u/a.png", "/u/b.png"], addDirs: ["/u"] }).args;
    assert.deepEqual(x.slice(8), ["-m", "gpt-6-luna", "-c", 'model_reasoning_effort="medium"', "--image=/u/a.png", "--image=/u/b.png", "--", "th", "질문"]);
    assert.ok(!x.includes("--add-dir"));
    const a = buildCliCommand("agy", "/b/agy", "질문", "/w", "cv", "/l", { model: "gemini-4-neon", effort: "high", addDirs: ["/u"] }).args;
    assert.deepEqual(a.slice(6), ["--add-dir", "/w", "--add-dir", "/u", "--model", "gemini-4-neon-high", "--conversation", "cv"]);
    assert.deepEqual(buildCliCommand("agy", "/b/agy", "q", "/w", null, "/l", { model: "gemini-pro-orchestrator" }).args.slice(-2), ["--model", "gemini-pro-orchestrator"]);
  });

  it("실제 모델 이름: claude init·assistant, agy init 에서 읽는다", () => {
    assert.deepEqual(parseCliLine("claude", JSON.stringify({ type: "system", subtype: "init", session_id: "s", model: "claude-haiku-5-5" })), [
      { kind: "session", sessionId: "s" },
      { kind: "model", model: "claude-haiku-5-5" },
    ]);
    assert.deepEqual(parseCliLine("claude", JSON.stringify({ type: "assistant", message: { model: "claude-sonnet-5-5", content: [] } })), [{ kind: "model", model: "claude-sonnet-5-5" }]);
    assert.deepEqual(parseCliLine("agy", JSON.stringify({ event: "init", conversation_id: "c", init: { model: "gemini-4-neon-low", cwd: "/x" } })), [
      { kind: "session", sessionId: "c" },
      { kind: "model", model: "gemini-4-neon-low" },
    ]);
    assert.deepEqual(parseCliLine("agy", JSON.stringify({ event: "step_update", step_update: { step_type: "tool", tool_name: "read_file", state: "DONE" } })), [
      { kind: "status", text: "도구: read_file", step: true, phase: "working" },
    ]);
  });

  it("agy models 출력 → 계열 + 강도", () => {
    const out = "Fetching available models...\ngemini-4-neon-high\tGemini 4 Neon (High)\ngemini-4-neon-xhigh\tGemini 4 Neon (XHigh)\ngemini-4-neon-low\tGemini 4 Neon (Low)\ngemini-pro-orchestrator-neon\tOrchestrator (Neon)\nclaude-opus-5-5-medium\tClaude Opus 5.5 (Medium)\n\nbroken line\n";
    assert.deepEqual(parseAgyModels(out), [
      { id: "gemini-4-neon", label: "Gemini 4 Neon", efforts: ["low", "high", "xhigh"], defaultEffort: "low" },
      { id: "gemini-pro-orchestrator-neon", label: "Orchestrator (Neon)" },
      { id: "claude-opus-5-5", label: "Claude Opus 5.5", efforts: ["medium"], defaultEffort: "medium" },
    ]);
    assert.deepEqual(parseAgyModels(""), []);
  });

  it("agy 만 전용 빈 폴더에서 띄운다(홈에서 띄우면 응답 없이 멈춘다 — 운영 실측)", () => {
    const prev = process.env.MMC_RUN_DIR;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "cc-spawncwd-"));
    process.env.MMC_RUN_DIR = root;
    try {
      assert.equal(spawnCwdFor("claude", "/w"), "/w");
      assert.equal(spawnCwdFor("codex", "/w"), "/w");
      const dir = spawnCwdFor("agy", "/w");
      assert.equal(dir, path.join(root, "agy-workspace"));
      assert.equal(fs.readdirSync(dir).length, 0);
    } finally {
      if (prev === undefined) delete process.env.MMC_RUN_DIR;
      else process.env.MMC_RUN_DIR = prev;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("채팅 — 구독 한도 사용률", () => {
  // 2026-12-09 실제 Claude Code 출력의 모양.
  const event = { type: "rate_limit_event", rate_limit_info: { status: "allowed", resetsAt: 1796828400, rateLimitType: "five_hour", unifiedWindows: { five_hour: { utilization: 0.68, resetsAt: 1796828400, status: "allowed" }, seven_day: { utilization: 0.39, resetsAt: 1797235200, status: "allowed" } } } };

  it("Claude Code: rate_limit_event 의 창별 사용률을 읽는다", () => {
    assert.deepEqual(parseCliLine("claude", JSON.stringify(event)), [{ kind: "limits", limits: [
      { window: "5h", usedPct: 68, resetsAt: new Date(1796828400 * 1000).toISOString() },
      { window: "7d", usedPct: 39, resetsAt: new Date(1797235200 * 1000).toISOString() },
    ] }]);
  });

  it("사용률이 없는 줄에서는 값을 만들지 않는다", () => {
    assert.deepEqual(parseCliLine("claude", JSON.stringify({ type: "rate_limit_event", rate_limit_info: { status: "allowed" } })), []);
    assert.deepEqual(claudeLimitsFromEvent({ rate_limit_info: { unifiedWindows: { seven_day: { status: "allowed" } } } }), []);
    assert.deepEqual(claudeLimitsFromEvent({}), []);
  });

  it("같은 실행에서 다시 보면 처음 값은 startPct 로 남는다", () => {
    const first = mergeLimits(undefined, [{ window: "7d", usedPct: 39 }]);
    assert.deepEqual(first, [{ window: "7d", usedPct: 39 }]);
    const second = mergeLimits(first, [{ window: "7d", usedPct: 41, resetsAt: "2026-12-14T00:00:00.000Z" }, { window: "5h", usedPct: 70 }]);
    assert.deepEqual(second, [{ window: "7d", usedPct: 41, startPct: 39, resetsAt: "2026-12-14T00:00:00.000Z" }, { window: "5h", usedPct: 70 }]);
    assert.deepEqual(mergeLimits(second, [{ window: "7d", usedPct: 42 }])[0], { window: "7d", usedPct: 42, startPct: 39, resetsAt: "2026-12-14T00:00:00.000Z" });
  });

  it("Codex: 세션 기록에서 실행 시작 뒤의 값만 읽고, 기록이 없으면 null", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-codex-sessions-"));
    try {
      const day = path.join(dir, "2026", "12", "06"); // 이어가기는 옛 날짜 파일에 붙는다 — 날짜가 달라도 찾는다
      fs.mkdirSync(day, { recursive: true });
      const line = (ts: string, used: number, secondary: unknown = null) => JSON.stringify({ timestamp: ts, type: "event_msg", payload: { type: "token_count", rate_limits: { primary: { used_percent: used, window_minutes: 10080, resets_at: 1796890108 }, secondary, plan_type: "prolite" } } });
      fs.writeFileSync(path.join(day, "rollout-2026-12-06T11-00-00-abcd1234-0000.jsonl"), [
        line("2026-12-06T02:00:00.000Z", 20),
        "깨진 줄 \"rate_limits\"",
        line("2026-12-09T14:29:09.000Z", 64, { used_percent: 12.5, window_minutes: 300, resets_at: 1796828400 }),
        line("2026-12-09T14:30:03.000Z", 66),
      ].join("\n"));
      assert.deepEqual(readCodexLimits("abcd1234-0000", "2026-12-09T14:28:50.000Z", dir), {
        limits: [{ window: "7d", usedPct: 66, startPct: 64, resetsAt: new Date(1796890108 * 1000).toISOString() }, { window: "5h", usedPct: 12.5, resetsAt: new Date(1796828400 * 1000).toISOString() }],
        plan: "prolite",
      });
      assert.equal(readCodexLimits("abcd1234-0000", "2026-12-10T00:00:00.000Z", dir), null); // 시작 뒤 기록이 없다
      assert.equal(readCodexLimits("없는-세션-0000", "2026-12-09T14:28:50.000Z", dir), null);
      assert.equal(readCodexLimits("../../etc", "2026-12-09T14:28:50.000Z", dir), null);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("context length — Claude Code: 끝 줄의 modelUsage.<모델>.contextWindow 를 모델 이름과 함께 읽는다(없으면 기록도 없다)", () => {
    // 실제 끝 줄에서 본 모양(값만 남기고 줄인 것).
    const records = parseFixture("claude", "claude-result-context.jsonl");
    assert.deepEqual(records.filter((r) => r.kind === "context"), [{ kind: "context", windows: { "claude-opus-5-5": 1_000_000 } }]);
    assert.equal(parseFixture("claude", "claude-turn1.jsonl").some((r) => r.kind === "context"), false);
    const result = (modelUsage: unknown) => parseCliLine("claude", JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "x", session_id: "s", modelUsage })).filter((r) => r.kind === "context");
    assert.deepEqual(result({ a: { contextWindow: 200_000 }, b: { contextWindow: 1_000_000 }, c: { outputTokens: 5 } }), [{ kind: "context", windows: { a: 200_000, b: 1_000_000 } }]);
    for (const none of [undefined, null, "x", {}, { a: {} }, { a: { contextWindow: 0 } }, { a: { contextWindow: "200000" } }, { a: { contextWindow: -1 } }]) assert.deepEqual(result(none), [], JSON.stringify(none));
  });

  it("context length — Codex: 세션 기록의 model_context_window(실행 시작 뒤의 마지막 값)", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-codex-context-"));
    try {
      const day = path.join(dir, "2026", "12", "10");
      fs.mkdirSync(day, { recursive: true });
      // 실제 기록에서 본 줄 모양: task_started 의 payload.model_context_window, token_count 의 payload.info.model_context_window.
      fs.copyFileSync(path.join(FIXTURES, "codex-rollout-context.jsonl"), path.join(day, "rollout-2026-12-10T14-00-00-ctx-0001.jsonl"));
      const seen = readCodexLimits("ctx-0001", "2026-12-10T05:00:00.000Z", dir);
      assert.equal(seen?.contextWindow, 258_400);
      assert.equal(seen?.model, "gpt-6.1-terra");
      assert.equal(seen?.limits?.[0].usedPct, 1);
      // 한도 줄이 없어도 context length 만으로 값이 온다.
      const only = (payload: unknown) => JSON.stringify({ timestamp: "2026-12-10T05:00:01.000Z", type: "event_msg", payload });
      fs.writeFileSync(path.join(day, "rollout-2026-12-10T14-00-00-ctx-0002.jsonl"), [only({ type: "task_started", model_context_window: 475_000 }), "깨진 줄 \"model_context_window\""].join("\n"));
      assert.deepEqual(readCodexLimits("ctx-0002", "2026-12-10T05:00:00.000Z", dir), { limits: [], contextWindow: 475_000 });
      // 실행 시작 전의 줄, 숫자가 아닌 값은 읽지 않는다.
      assert.equal(readCodexLimits("ctx-0002", "2026-12-10T06:00:00.000Z", dir), null);
      fs.writeFileSync(path.join(day, "rollout-2026-12-10T14-00-00-ctx-0003.jsonl"), [only({ type: "task_started", model_context_window: "많음" }), only({ type: "token_count", info: { model_context_window: 0 } })].join("\n"));
      assert.equal(readCodexLimits("ctx-0003", "2026-12-10T05:00:00.000Z", dir), null);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("채팅 — 토큰을 달러로 환산", () => {
  it("단가를 아는 모델만 셈하고, 캐시에서 읽은 입력은 캐시 단가로 셈한다", () => {
    // 2026-12-09 실제 Codex 실행 값: 입력 302,163(그중 캐시 252,928), 출력 1,686. (49,235×8 + 252,928×0.4 + 1,686×40) / 100만
    assert.equal(estimateCostUsd("gpt-6.2-astra", { inputTokens: 302163, cachedInputTokens: 252928, outputTokens: 1686 }), 0.562491);
    assert.equal(estimateCostUsd("gpt-6.2-astra", { inputTokens: 1_000_000, outputTokens: 0 }), 8);
    // 2026-12-10 실제 회의 발언(Codex 기본 모델): 입력 34,299(캐시 13,440), 출력 103. (20,859×1 + 13,440×0.05 + 103×5) / 100만
    assert.equal(estimateCostUsd("gpt-6.1-terra", { inputTokens: 34299, cachedInputTokens: 13440, outputTokens: 103 }), 0.022046);
    assert.equal(estimateCostUsd("gpt-6.1-terra-mini", { inputTokens: 1000, outputTokens: 10 }), undefined); // 비슷한 이름은 다른 모델이다
    assert.equal(estimateCostUsd("llama-local-8b", { inputTokens: 5000, outputTokens: 900 }), undefined); // 표에 없는 모델은 0 이 아니라 비운다
    assert.equal(estimateCostUsd("gemini-4-neon-high", { inputTokens: 5000, outputTokens: 900 }), undefined); // 단가를 확인하지 않은 모델
    assert.equal(estimateCostUsd(null, { inputTokens: 5000 }), undefined);
    assert.equal(estimateCostUsd("gpt-6.2-astra", { firstOutputAt: "2026-12-09T00:00:00.000Z" }), undefined); // 토큰 수가 없다
  });

  it("도구가 준 비용은 그대로 두고, 없을 때만 환산값을 붙인다", () => {
    assert.deepEqual(withEstimatedCost({ inputTokens: 100, outputTokens: 10, costUsd: 0.32 }, "gpt-6.2-astra"), { inputTokens: 100, outputTokens: 10, costUsd: 0.32 });
    assert.deepEqual(withEstimatedCost({ inputTokens: 1000, outputTokens: 100 }, "gpt-6.2-astra"), { inputTokens: 1000, outputTokens: 100, costUsd: 0.012, costEstimated: true });
    assert.deepEqual(withEstimatedCost({ inputTokens: 1000, outputTokens: 100 }, "모르는-모델"), { inputTokens: 1000, outputTokens: 100 });
    assert.equal(withEstimatedCost(null, "gpt-6.2-astra"), null);
  });

  it("Codex: 출력의 캐시 입력 토큰을 남긴다", () => {
    const recs = parseCliLine("codex", JSON.stringify({ type: "turn.completed", usage: { input_tokens: 302163, cached_input_tokens: 252928, output_tokens: 1686, reasoning_output_tokens: 229 } }));
    assert.deepEqual(recs, [{ kind: "usage", usage: { inputTokens: 302163, outputTokens: 1686, thinkingTokens: 229, cachedInputTokens: 252928 } }]);
  });

  it("Codex: 세션 기록에서 이 실행이 쓴 모델 이름을 읽는다", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-codex-model-"));
    try {
      const day = path.join(dir, "2026", "12", "09");
      fs.mkdirSync(day, { recursive: true });
      fs.writeFileSync(path.join(day, "rollout-x-abcd-1234.jsonl"), [
        JSON.stringify({ timestamp: "2026-12-09T14:28:51.000Z", type: "turn_context", payload: { model: "gpt-6.2-astra" } }),
        JSON.stringify({ timestamp: "2026-12-09T14:29:09.000Z", type: "event_msg", payload: { type: "token_count", rate_limits: { primary: { used_percent: 64, window_minutes: 10080 }, plan_type: "prolite" } } }),
      ].join("\n"));
      assert.deepEqual(readCodexLimits("abcd-1234", "2026-12-09T14:28:50.000Z", dir), { limits: [{ window: "7d", usedPct: 64 }], plan: "prolite", model: "gpt-6.2-astra" });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("채팅 — 부분 줄 읽기", () => {
  it("줄 중간·한글 멀티바이트 중간에서 끊지 않는다", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-lines-"));
    const file = path.join(dir, "x.out");
    const full = Buffer.from('{"a":"안녕"}\n{"b":"하세요"}\n', "utf8");
    const cut = full.indexOf(Buffer.from("하", "utf8")) + 1; // '하' 의 첫 바이트 뒤
    fs.writeFileSync(file, full.subarray(0, cut));
    const first = readCompleteLines(file, 0, false);
    assert.deepEqual(first.lines, ['{"a":"안녕"}']);
    assert.equal(first.consumed, Buffer.byteLength('{"a":"안녕"}\n'));
    fs.appendFileSync(file, full.subarray(cut));
    const second = readCompleteLines(file, first.consumed, false);
    assert.deepEqual(second.lines, ['{"b":"하세요"}']);
    assert.equal(first.consumed + second.consumed, full.length);
    // 끝까지 읽기(untilEnd)는 개행 없는 마지막 조각도 줄로 친다.
    fs.appendFileSync(file, '{"c":1}');
    assert.deepEqual(readCompleteLines(file, full.length, false).lines, []);
    assert.deepEqual(readCompleteLines(file, full.length, true).lines, ['{"c":1}']);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("채팅 — 앞 대화 붙이기", () => {
  const turns: CarryTurn[] = [
    { id: "t1", seq: 1, text: "질문 하나" },
    { id: "t2", seq: 2, text: "질문 둘" },
    { id: "t3", seq: 3, text: "질문 셋" },
  ];
  const run = (id: string, turnId: string, target: CarryRun["target"], text: string, extra: Partial<CarryRun> = {}): CarryRun => ({
    id, turnId, target, kind: "answer", status: "done", text, startedAt: `2026-12-09T00:00:0${id.length}Z`, carriedTurnIds: [], carriedRunIds: [], ...extra,
  });

  it("본 것 계산: 자기 run 이 있는 질문·자기 답·이미 붙여 보낸 것은 빼고, 끝나지 않은 답도 뺀다", () => {
    const runs = [
      run("c1", "t1", "claude", "claude 답1"),
      run("x1", "t1", "codex", "codex 답1"),
      run("a2", "t2", "agy", "agy 답2"),
      run("x2", "t2", "codex", "codex 답2 실패", { status: "error" }),
      run("c3", "t3", "claude", "", { status: "running" }),
      run("x3", "t3", "codex", "codex 답3"),
    ];
    const forClaude = computeUnseen({ turns, runs, target: "claude", currentTurnId: "t3", synthesis: false, excludeRunId: "c3" });
    assert.deepEqual(forClaude.map((i) => i.id), ["x1", "t2", "a2"]);
    // 이미 붙여 보낸 것은 다시 붙이지 않는다.
    const runs2 = [...runs.slice(0, 5).map((r) => (r.id === "c1" ? { ...r, carriedTurnIds: ["t2"], carriedRunIds: ["a2"] } : r)), runs[5]];
    assert.deepEqual(computeUnseen({ turns, runs: runs2, target: "claude", currentTurnId: "t3", synthesis: false, excludeRunId: "c3" }).map((i) => i.id), ["x1"]);
    // 종합은 대상 질문과 그 답 전부(자기 답 포함)를 이미 본 것이어도 다시 붙인다.
    const syn = computeUnseen({ turns, runs: runs.map((r) => (r.id === "c3" ? { ...r, status: "done", text: "claude 답3" } : r)), target: "claude", currentTurnId: "t3", synthesis: true });
    assert.deepEqual(syn.map((i) => i.id), ["x1", "t2", "a2", "t3", "c3", "x3"]);
  });

  it("중단된 자기 답은 다음 질문에 (중단된 답)으로 한 번 붙이고, 보내지 못한 실행은 본 것으로 치지 않는다", () => {
    const runs = [
      run("c1", "t1", "claude", "쓰다 만 답", { status: "interrupted" }),
      run("x1", "t1", "codex", "codex 답1"),
      run("c2", "t2", "claude", "", { status: "interrupted", delivered: false }),
      run("c3", "t3", "claude", "", { status: "running" }),
    ];
    const items = computeUnseen({ turns, runs, target: "claude", currentTurnId: "t3", synthesis: false, excludeRunId: "c3" });
    assert.deepEqual(items.map((i) => i.id), ["c1", "x1", "t2"]);
    assert.equal(renderItem(items[0]), "(Claude Code 중단된 답) 쓰다 만 답");
    // 한 번 붙여 보냈으면 다시 붙이지 않는다.
    const after = runs.map((r) => (r.id === "c3" ? { ...r, status: "done" as const, text: "a", carriedRunIds: ["c1", "x1"], carriedTurnIds: ["t2"] } : r));
    assert.deepEqual(computeUnseen({ turns, runs: after, target: "claude", currentTurnId: "t3", synthesis: false }).map((i) => i.id), []);
    // 다른 대상의 중단된 답은 붙이지 않는다(끝난 답만).
    assert.deepEqual(computeUnseen({ turns, runs, target: "agy", currentTurnId: "t3", synthesis: false }).map((i) => i.id), ["t1", "x1", "t2"]);
  });

  it("none: 붙일 것이 없으면 사용자 입력만 그대로", async () => {
    const r = await buildCarryPrompt({ items: [], userText: "그대로", synthesis: false });
    assert.equal(r.prompt, "그대로");
    assert.deepEqual(r.carry, { mode: "none", turns: 0, chars: 0 });
  });

  it("verbatim: 형식 그대로", async () => {
    const items = computeUnseen({ turns, runs: [run("c1", "t1", "claude", "C1"), run("x2", "t2", "codex", "X2")], target: "codex", currentTurnId: "t3", synthesis: false });
    const r = await buildCarryPrompt({ items, userText: "지금 질문", synthesis: false });
    assert.equal(r.prompt, `${CARRY_HEADER}\n\n(질문 1) 질문 하나\n\n(Claude Code 답) C1\n\n[현재 질문]\n지금 질문`);
    assert.equal(r.carry.mode, "verbatim");
    assert.equal(r.carry.turns, 1);
    assert.equal(r.carry.chars, "(질문 1) 질문 하나\n\n(Claude Code 답) C1".length);
    assert.deepEqual(r.carriedTurnIds, ["t1"]);
    assert.deepEqual(r.carriedRunIds, ["c1"]);
  });

  it("종합 프롬프트", async () => {
    const items = computeUnseen({ turns, runs: [run("c3", "t3", "claude", "C3"), run("x3", "t3", "codex", "X3")], target: "agy", currentTurnId: "t3", synthesis: true });
    const r = await buildCarryPrompt({ items, userText: "", synthesis: true, synthesisSeq: 3 });
    assert.ok(r.prompt.startsWith(SYNTHESIS_HEADER));
    assert.ok(r.prompt.endsWith(`\n\n${synthesisRequest(3)}`));
    assert.ok(r.prompt.includes("(질문 1) 질문 하나") && r.prompt.includes("(질문 3) 질문 셋\n\n(Claude Code 답) C3\n\n(Codex 답) X3"));
    assert.ok(synthesisRequest(3).startsWith("[요청]\n위 (질문 3)에 대한 답들을 종합하십시오."));
  });

  it("summarized: 넘치면 오래된 쪽을 요약하고 최근 것은 원문", async () => {
    const big = "가".repeat(7000);
    const items = computeUnseen({
      turns,
      runs: [run("c1", "t1", "claude", big), run("c2", "t2", "claude", big), run("c3", "t3", "claude", "최근 짧은 답", { status: "done" })],
      target: "codex", currentTurnId: "t3", synthesis: true,
    });
    let asked = "";
    const r = await buildCarryPrompt({ items, userText: "", synthesis: true, summarizer: async ({ text }) => { asked = text; return "요약본"; } });
    assert.equal(r.carry.mode, "summarized");
    assert.ok(asked.includes("(질문 1)") && asked.includes(big));
    assert.ok(r.prompt.includes("[앞부분 요약 — 모델이 요약한 것이며 원문이 아닙니다.") && r.prompt.includes("요약본"));
    assert.ok(r.prompt.includes("(Claude Code 답) 최근 짧은 답"));
    assert.ok(!r.prompt.includes(big));
    assert.equal(r.carry.turns, 3);
  });

  it("truncated: 요약기가 없거나 실패하면 각 답 앞 800자 + (이하 생략, 전체 N자)", async () => {
    const big = "나".repeat(13000);
    const items = computeUnseen({ turns, runs: [run("c1", "t1", "claude", big)], target: "codex", currentTurnId: "t2", synthesis: false });
    for (const summarizer of [null, async () => { throw new Error("요약기 없음"); }, async () => null]) {
      const r = await buildCarryPrompt({ items, userText: "q", synthesis: false, summarizer });
      assert.equal(r.carry.mode, "truncated");
      assert.ok(r.prompt.includes(`(Claude Code 답) ${"나".repeat(800)}\n(이하 생략, 전체 13000자)`));
      assert.ok(!r.prompt.includes("나".repeat(801)));
      assert.deepEqual(r.carriedRunIds, ["c1"]);
    }
  });

  it("전체 상한을 넘으면 가장 오래된 항목부터 빼고 뺀 개수를 적는다", async () => {
    const items = computeUnseen({ turns, runs: [run("c1", "t1", "claude", "A".repeat(300)), run("c2", "t2", "claude", "B".repeat(300))], target: "codex", currentTurnId: "t3", synthesis: false });
    const r = await buildCarryPrompt({ items, userText: "q", synthesis: false, limits: { carryVerbatimChars: 10_000, maxPromptChars: 500 } });
    assert.ok(r.prompt.length <= 500);
    assert.match(r.prompt, /\(앞부분 \d+개 항목은 분량 때문에 뺐습니다\.\)/);
    assert.ok(!r.carriedTurnIds.includes("t1"));
  });
});
