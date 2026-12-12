import type { ChatRunPhase, ChatRunUsage, ChatUsageLimit } from "./types.ts";
import { claudeLimitsFromEvent } from "./usageLimits.ts";
import { t } from "./i18n/index.ts";

/**
 * CLI 진행 출력 한 줄 → 기록. 순수 함수(파일·DB 접근 없음).
 * 형식 근거: test/fixtures/chat/*.jsonl (2026-12-09 실제 CLI 출력).
 * 모르는 줄·JSON 이 아닌 줄은 빈 배열을 돌려준다(죽지 않는다).
 */

export type CliTarget = "claude" | "codex" | "agy" | "grok" | "copilot" | "hermes" | "openclaw";

export type StreamRecord =
  /** 이어가기에 쓸 세션 ID. 보이는 즉시 저장한다. */
  | { kind: "session"; sessionId: string }
  /** 답 뒤에 이어 붙일 조각. */
  | { kind: "delta"; text: string }
  /** codex 의 완성된 답 한 덩어리(여러 개면 빈 줄로 이어 붙인다). */
  | { kind: "answer"; text: string }
  /** 진행 상태. step 이면 작업 상세에도 남긴다. phase 가 있으면 그 실행이 지금 하는 일을 바꾼다. */
  | { kind: "status"; text: string; step: boolean; phase?: ChatRunPhase }
  /** 구독 한도 사용률(claude rate_limit_event). 같은 실행 안에서 여러 번 올 수 있다. */
  | { kind: "limits"; limits: ChatUsageLimit[] }
  /** 최종 결과 줄(claude result / agy result). */
  | { kind: "final"; text: string | null; isError: boolean; errorText: string | null }
  /**
   * 사용량. mode 기본(set)은 덮어쓰기, add 는 이 실행 안에서 더하기(agy 단계별),
   * fallback 은 더한 값이 하나도 없을 때만 쓴다(agy result — 대화 누적이라 첫 질문에서만 이 실행 값과 같다).
   */
  | { kind: "usage"; usage: ChatRunUsage; mode?: "set" | "add" | "fallback" }
  /** 도구가 응답에서 알려 준 실제 모델 이름. */
  | { kind: "model"; model: string }
  /** 모델별 context length(claude result 의 modelUsage.<모델>.contextWindow). 답한 모델의 값만 쓴다. */
  | { kind: "context"; windows: Record<string, number> }
  | { kind: "error"; text: string };

type Obj = Record<string, unknown>;

function asObj(value: unknown): Obj | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Obj) : null;
}

function str(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function num(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function clip(text: string, max: number): string {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

function cleanUsage(usage: ChatRunUsage): ChatRunUsage | null {
  const out: ChatRunUsage = {};
  if (usage.inputTokens !== undefined) out.inputTokens = usage.inputTokens;
  if (usage.outputTokens !== undefined) out.outputTokens = usage.outputTokens;
  if (usage.thinkingTokens !== undefined) out.thinkingTokens = usage.thinkingTokens;
  if (usage.costUsd !== undefined) out.costUsd = usage.costUsd;
  if (usage.cachedInputTokens !== undefined) out.cachedInputTokens = usage.cachedInputTokens;
  return Object.keys(out).length ? out : null;
}

export function parseCliLine(target: CliTarget, line: string): StreamRecord[] {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return [];
  }
  const obj = asObj(parsed);
  if (!obj) return [];
  try {
    if (target === "claude") return parseClaude(obj);
    if (target === "codex") return parseCodex(obj);
    if (target === "grok") return parseGrok(obj);
    if (target === "copilot") return parseCopilot(obj);
    if (target === "hermes") return parseHermes(obj);
    if (target === "openclaw") return parseOpenclaw(obj);
    return parseAgy(obj);
  } catch {
    return [];
  }
}

function parseClaude(obj: Obj): StreamRecord[] {
  const type = str(obj.type);
  if (type === "system") {
    if (obj.subtype === "init") {
      const out: StreamRecord[] = [];
      if (str(obj.session_id)) out.push({ kind: "session", sessionId: String(obj.session_id) });
      if (str(obj.model)) out.push({ kind: "model", model: String(obj.model) });
      return out;
    }
    if (obj.subtype === "status" && obj.status === "requesting") return [{ kind: "status", text: t("status.requesting"), step: false, phase: "thinking" }];
    // 긴 대화를 줄이는 중. status 줄의 모양은 fixture(requesting)로, "compacting" 값과 compact_boundary 는 Agent SDK 문서로 확인했다.
    if (obj.subtype === "status" && obj.status === "compacting") return [{ kind: "status", text: t("phase.compacting"), step: true, phase: "compacting" }];
    if (obj.subtype === "compact_boundary") return [{ kind: "status", text: t("status.compacted"), step: true, phase: "thinking" }];
    return [];
  }
  if (type === "stream_event") {
    const ev = asObj(obj.event);
    if (!ev) return [];
    if (ev.type === "content_block_delta") {
      const delta = asObj(ev.delta);
      if (delta?.type === "text_delta" && typeof delta.text === "string" && delta.text) return [{ kind: "delta", text: delta.text }];
      return []; // thinking_delta, input_json_delta 등은 답에 넣지 않는다
    }
    if (ev.type === "content_block_start") {
      const block = asObj(ev.content_block);
      if (block?.type === "tool_use" || block?.type === "server_tool_use") {
        const name = str(block.name) || t("status.toolWord");
        return [{ kind: "status", text: t("status.tool", { name }), step: true, phase: "working" }];
      }
      if (block?.type === "thinking") return [{ kind: "status", text: t("phase.thinking"), step: false, phase: "thinking" }];
      return [];
    }
    return [];
  }
  if (type === "rate_limit_event") {
    const limits = claudeLimitsFromEvent(obj);
    return limits.length ? [{ kind: "limits", limits }] : [];
  }
  if (type === "assistant") {
    const message = asObj(obj.message);
    const model = str(message?.model);
    return model ? [{ kind: "model", model }] : [];
  }
  if (type === "result") {
    const out: StreamRecord[] = [];
    if (str(obj.session_id)) out.push({ kind: "session", sessionId: String(obj.session_id) });
    const resultText = str(obj.result);
    const isError = obj.is_error === true || (typeof obj.subtype === "string" && obj.subtype !== "success");
    const errors = Array.isArray(obj.errors) ? obj.errors.filter((e): e is string => typeof e === "string") : [];
    out.push({
      kind: "final",
      text: resultText && resultText.trim() ? resultText : null,
      isError,
      errorText: isError
        ? (resultText && resultText.trim()) || errors.join("\n") || t("cli.claudeExit", { status: String(obj.subtype ?? "error") })
        : null,
    });
    const usage = asObj(obj.usage);
    const input = usage
      ? (num(usage.input_tokens) ?? 0) + (num(usage.cache_creation_input_tokens) ?? 0) + (num(usage.cache_read_input_tokens) ?? 0)
      : undefined;
    const cleaned = cleanUsage({
      inputTokens: usage ? input : undefined,
      outputTokens: usage ? num(usage.output_tokens) : undefined,
      thinkingTokens: num(asObj(usage?.output_tokens_details)?.thinking_tokens),
      costUsd: num(obj.total_cost_usd),
      cachedInputTokens: num(usage?.cache_read_input_tokens),
    });
    if (cleaned) out.push({ kind: "usage", usage: cleaned });
    // 형식 근거: 2026-12-10 실제 출력 — result.modelUsage["<모델>"].contextWindow (숫자, 토큰).
    const windows: Record<string, number> = {};
    for (const [model, raw] of Object.entries(asObj(obj.modelUsage) ?? {})) {
      const size = num(asObj(raw)?.contextWindow);
      if (size !== undefined && size > 0) windows[model] = size;
    }
    if (Object.keys(windows).length) out.push({ kind: "context", windows });
    return out;
  }
  return [];
}

function codexItemSummary(item: Obj): string {
  const type = str(item.type) || "item";
  if (type === "command_execution") {
    const cmd = str(item.command);
    const code = num(item.exit_code);
    return `${t("status.command")}${cmd ? `: ${clip(cmd, 120)}` : ""}${code !== undefined ? t("status.exitCode", { code }) : ""}`;
  }
  if (type === "reasoning") {
    const text = str(item.text);
    return `${t("status.reasoning")}${text ? `: ${clip(text, 120)}` : ""}`;
  }
  if (type === "file_change") {
    const changes = Array.isArray(item.changes) ? item.changes.map(asObj).filter(Boolean) as Obj[] : [];
    const paths = changes.map((c) => str(c.path)).filter(Boolean) as string[];
    return `${t("status.fileChange")}${paths.length ? `: ${clip(paths.join(", "), 120)}` : ""}`;
  }
  if (type === "web_search") {
    const q = str(item.query);
    return `${t("status.webSearch")}${q ? `: ${clip(q, 120)}` : ""}`;
  }
  if (type === "mcp_tool_call") {
    const server = str(item.server);
    const tool = str(item.tool);
    return t("status.tool", { name: [server, tool].filter(Boolean).join(".") || "MCP" });
  }
  if (type === "todo_list") {
    const items = Array.isArray(item.items) ? item.items.length : 0;
    return t("status.todo", { items });
  }
  if (type === "error") {
    // 항목 단위 error 는 실행을 멈추지 않는 경고다(실측: 이어가기에서 모델을 바꾸면
    // "This session was recorded with model …" 이 item.completed type=error 로 오고 답은 정상으로 나온다).
    // 실행을 멈추는 오류는 최상위 error / turn.failed 로 온다.
    const msg = str(item.message);
    return `${t("status.warning")}${msg ? `: ${clip(msg, 160)}` : ""}`;
  }
  return type;
}

/** codex 항목이 뜻하는 일: 생각(reasoning)은 생각 중, 명령·파일·검색·도구는 작업 중, 경고(error)는 바꾸지 않는다. */
function codexItemPhase(item: Obj): ChatRunPhase | undefined {
  if (item.type === "reasoning") return "thinking";
  if (item.type === "error") return undefined;
  return "working";
}

function withPhase(record: { kind: "status"; text: string; step: boolean }, phase: ChatRunPhase | undefined): StreamRecord {
  return phase ? { ...record, phase } : record;
}

function parseCodex(obj: Obj): StreamRecord[] {
  const type = str(obj.type);
  if (type === "thread.started" && str(obj.thread_id)) return [{ kind: "session", sessionId: String(obj.thread_id) }];
  if (type === "turn.started") return [{ kind: "status", text: t("status.turnStarted"), step: false, phase: "thinking" }];
  if (type === "item.started" || type === "item.updated") {
    const item = asObj(obj.item);
    if (!item || item.type === "agent_message") return [];
    return [withPhase({ kind: "status", text: codexItemSummary(item), step: false }, codexItemPhase(item))];
  }
  if (type === "item.completed") {
    const item = asObj(obj.item);
    if (!item) return [];
    if (item.type === "agent_message") {
      const text = str(item.text);
      return text && text.trim() ? [{ kind: "answer", text }] : [];
    }
    return [withPhase({ kind: "status", text: codexItemSummary(item), step: true }, codexItemPhase(item))];
  }
  if (type === "turn.completed") {
    const usage = asObj(obj.usage);
    const cleaned = usage ? cleanUsage({ inputTokens: num(usage.input_tokens), outputTokens: num(usage.output_tokens), thinkingTokens: num(usage.reasoning_output_tokens), cachedInputTokens: num(usage.cached_input_tokens) }) : null;
    return cleaned ? [{ kind: "usage", usage: cleaned }] : [];
  }
  if (type === "turn.failed") {
    const err = asObj(obj.error);
    return [{ kind: "error", text: str(err?.message) || t("cli.codexFailed") }];
  }
  if (type === "error") {
    return [{ kind: "error", text: str(obj.message) || t("cli.codexError") }];
  }
  return [];
}

function parseAgy(obj: Obj): StreamRecord[] {
  const event = str(obj.event);
  if (event === "init") {
    const out: StreamRecord[] = [];
    const id = str(obj.conversation_id);
    if (id) out.push({ kind: "session", sessionId: id });
    const model = str(asObj(obj.init)?.model);
    if (model) out.push({ kind: "model", model });
    return out;
  }
  if (event === "step_update") {
    const step = asObj(obj.step_update);
    if (!step) return [];
    const stepType = str(step.step_type) || "step";
    const out: StreamRecord[] = [];
    const stepUsage = asObj(step.usage);
    if (stepUsage) {
      const cleaned = cleanUsage({ inputTokens: num(stepUsage.input_tokens), outputTokens: num(stepUsage.output_tokens), thinkingTokens: num(stepUsage.thinking_tokens) });
      if (cleaned) out.push({ kind: "usage", usage: cleaned, mode: "add" });
    }
    if (stepType === "agent_response") {
      const text = str(step.text_delta);
      return text ? [{ kind: "delta", text }, ...out] : out;
    }
    if (stepType === "user_input") return out;
    const done = step.state === "DONE";
    const tool = stepType === "tool" ? str(step.tool_name) : null;
    return [withPhase({ kind: "status", text: tool ? t("status.tool", { name: tool }) : stepType, step: done }, tool ? "working" : undefined), ...out];
  }
  if (event === "result") {
    const result = asObj(obj.result);
    if (!result) return [];
    const out: StreamRecord[] = [];
    if (str(result.conversation_id)) out.push({ kind: "session", sessionId: String(result.conversation_id) });
    const response = str(result.response);
    const status = String(result.status ?? "").toUpperCase();
    const denied = Array.isArray(result.denied_actions) && result.denied_actions.length > 0;
    const error = str(result.error);
    const isError = Boolean(result.error) || (status !== "" && status !== "SUCCESS") || denied;
    out.push({
      kind: "final",
      text: response && response.trim() ? response : null,
      isError,
      errorText: !isError
        ? null
        : denied
          ? t("cli.agyDenied")
          : error || (status ? t("cli.agyExit", { status }) : t("cli.agyRunError")),
    });
    // result.usage 는 대화 누적이다(실측: 이어가기 result 의 input = 첫 질문 + 이번 질문). 이 실행만의 값일 때(num_turns 1)만 쓴다.
    const usage = asObj(result.usage);
    const cleaned = usage && result.num_turns === 1 ? cleanUsage({ inputTokens: num(usage.input_tokens), outputTokens: num(usage.output_tokens), thinkingTokens: num(usage.thinking_tokens) }) : null;
    if (cleaned) out.push({ kind: "usage", usage: cleaned, mode: "fallback" });
    return out;
  }
  if (event === "error") {
    return [{ kind: "error", text: str(obj.message) || str(obj.error) || t("cli.agyError") }];
  }
  return [];
}

/**
 * Grok Build CLI `--output-format stream-json`(부분 메시지 없이). 형식 근거: test/fixtures/chat/grok-turn1.jsonl
 * (2026-12-12 실제 grok 1.0.106 출력). assistant 줄은 도구 앞뒤로 끊긴 글 한 덩어리씩 온다 — 덩어리를 빈 줄로 잇는다.
 * --include-partial-messages 를 켜면 조각과 완성본이 같은 모양으로 함께 와 구별할 수 없어 쓰지 않는다.
 * result.result 는 덩어리를 빈칸 없이 붙인 글이라 답으로는 이어 붙인 덩어리를 쓴다(runner cliOutcome).
 */
function parseGrok(obj: Obj): StreamRecord[] {
  const type = str(obj.type);
  const subtype = str(obj.subtype);
  if (type === "system" && subtype === "init") {
    const out: StreamRecord[] = [];
    const id = str(obj.session_id);
    if (id) out.push({ kind: "session", sessionId: id });
    const model = str(obj.model);
    if (model) out.push({ kind: "model", model });
    return out;
  }
  if (type === "assistant") {
    const content = asObj(obj.message)?.content;
    const text = Array.isArray(content)
      ? content.map((part) => { const o = asObj(part); return o?.type === "text" ? str(o.text) ?? "" : ""; }).join("")
      : "";
    return text.trim() ? [{ kind: "answer", text }] : [];
  }
  if (type === "tool_call" && subtype === "started") {
    const call = asObj(obj.tool_call) ?? {};
    const shell = asObj(asObj(call.shellToolCall)?.args);
    const fn = asObj(call.function);
    let detail = str(shell?.description) || str(shell?.command) || "";
    const name = shell ? t("status.commandWord") : str(fn?.name) || t("status.toolWord");
    if (fn && !detail) {
      try {
        const args = asObj(JSON.parse(str(fn.arguments) ?? "{}"));
        detail = str(args?.file_path) || str(args?.path) || str(args?.query) || str(args?.url) || "";
      } catch {
        /* 인자를 못 읽어도 도구 이름은 남긴다 */
      }
    }
    return [{ kind: "status", text: clip(detail ? `${name}: ${detail}` : name, 120), step: true, phase: "working" }];
  }
  if (type === "result") {
    const out: StreamRecord[] = [];
    const usage = asObj(obj.usage);
    if (usage) {
      const clean = cleanUsage({
        inputTokens: num(usage.inputTokens),
        outputTokens: num(usage.outputTokens),
        thinkingTokens: num(usage.reasoningTokens),
        cachedInputTokens: num(usage.cacheReadTokens),
      });
      if (clean) out.push({ kind: "usage", usage: clean });
    }
    const isError = obj.is_error === true || (subtype !== null && subtype !== "success");
    const text = str(obj.result);
    out.push({ kind: "final", text: isError ? null : text, isError, errorText: isError ? text || t("cli.error.ended", { name: "Grok", reason: subtype ?? "error" }) : null });
    return out;
  }
  if (type === "error" || subtype === "error") {
    return [{ kind: "error", text: str(obj.message) || str(obj.error) || t("cli.error.generic", { name: "Grok" }) }];
  }
  return [];
}

/**
 * Hermes Agent `hermes chat -q … --format stream-json`(JSONL). 형식 근거: test/fixtures/chat/hermes-turn1.jsonl
 * (2026-12-12 실제 출력). system/init(모델·세션) → text 조각 여럿 → result(text·tokens·exit_code·session_id).
 * 도구 줄은 형식을 확인하지 못했다 — type 이 tool 로 시작하는 줄은 이름만 진행 상태로 보이고, 모르는 줄은 버린다.
 */
function parseHermes(obj: Obj): StreamRecord[] {
  const type = str(obj.type);
  if (type === "system" && obj.subtype === "init") {
    const out: StreamRecord[] = [];
    const id = str(obj.session_id);
    if (id) out.push({ kind: "session", sessionId: id });
    const model = str(obj.model);
    if (model) out.push({ kind: "model", model });
    return out;
  }
  if (type === "text") {
    const text = str(obj.text);
    return text ? [{ kind: "delta", text }] : [];
  }
  if (type && /^tool/.test(type)) {
    const name = str(obj.name) || str(obj.tool) || t("status.toolWord");
    return [{ kind: "status", text: clip(name, 120), step: true, phase: "working" }];
  }
  if (type === "result") {
    const out: StreamRecord[] = [];
    const id = str(obj.session_id);
    if (id) out.push({ kind: "session", sessionId: id });
    const tokens = asObj(obj.tokens);
    if (tokens) {
      const clean = cleanUsage({ inputTokens: num(tokens.input), outputTokens: num(tokens.output), cachedInputTokens: num(tokens.cache_read) || undefined });
      if (clean) out.push({ kind: "usage", usage: clean });
    }
    const code = num(obj.exit_code);
    const isError = obj.is_error === true || (code !== undefined && code !== 0);
    const text = str(obj.text);
    out.push({ kind: "final", text: isError ? null : text, isError, errorText: isError ? str(obj.error) || text || t("cli.error.exit", { name: "Hermes", code: code ?? "?" }) : null });
    return out;
  }
  if (type === "error") return [{ kind: "error", text: str(obj.message) || str(obj.error) || t("cli.error.generic", { name: "Hermes" }) }];
  return [];
}

/**
 * OpenClaw `openclaw agent exec … --json`: 끝에 봉투(envelope) 하나를 찍는다. 중간 조각(스트리밍)은 없다.
 * 형식 근거: openclaw 2026.11.13 의 docs/cli/agent.md("stable envelope") — 실제 출력은 확인하지 못했다(이 컴퓨터에 설치돼 있지 않음).
 * { ok, status: "ok"|"error"|"timeout", final, payloads[{text}], usage{input,output,total}, costUsd, model, provider, sessionId, error{message,kind} }
 */
function parseOpenclaw(obj: Obj): StreamRecord[] {
  if (obj.ok === undefined && obj.status === undefined && obj.final === undefined && obj.payloads === undefined) return [];
  const out: StreamRecord[] = [];
  const model = str(obj.model);
  const provider = str(obj.provider);
  if (model) out.push({ kind: "model", model: provider && !model.includes("/") ? `${provider}/${model}` : model });
  const usage = asObj(obj.usage);
  const cost = num(obj.costUsd);
  const clean = cleanUsage({ inputTokens: usage ? num(usage.input) : undefined, outputTokens: usage ? num(usage.output) : undefined, costUsd: cost });
  if (clean) out.push({ kind: "usage", usage: clean });
  const payloads = Array.isArray(obj.payloads) ? obj.payloads.map((p) => str(asObj(p)?.text)).filter(Boolean) : [];
  const text = str(obj.final) || payloads.join("\n\n");
  const status = str(obj.status);
  const isError = obj.ok === false || (status !== "" && status !== "ok");
  const error = asObj(obj.error);
  const errorText = isError
    ? str(error?.message) || (status === "timeout" ? t("cli.error.timeout", { name: "OpenClaw" }) : t("cli.error.generic", { name: "OpenClaw" }))
    : null;
  out.push({ kind: "final", text: isError ? null : text || null, isError, errorText });
  return out;
}

/** OpenClaw 의 출력 전체에서 봉투를 찾는다. 봉투가 여러 줄로 찍혀도(들여쓰기) 읽는다. 없으면 빈 배열. */
export function parseOpenclawOutput(raw: string): StreamRecord[] {
  const text = raw.trim();
  const tryParse = (chunk: string): StreamRecord[] => {
    try {
      const obj = asObj(JSON.parse(chunk));
      return obj ? parseOpenclaw(obj) : [];
    } catch {
      return [];
    }
  };
  const whole = tryParse(text);
  if (whole.length) return whole;
  // 앞에 다른 줄이 섞였으면 마지막으로 줄 머리에서 시작하는 { 부터 끝까지를 읽는다.
  const starts = [...text.matchAll(/(^|\n)\{/g)].map((m) => m.index + m[1].length);
  for (let i = starts.length - 1; i >= 0; i--) {
    const found = tryParse(text.slice(starts[i]));
    if (found.length) return found;
  }
  return [];
}

/**
 * GitHub Copilot CLI `--output-format json`(JSONL). 형식 근거: test/fixtures/chat/copilot-turn1.jsonl
 * (2026-12-12 실제 copilot 1.0.125 출력). 한 줄 = { type, data }. 답은 assistant.message 중 phase "final_answer" 의 content.
 * 도구 전에 쓴 글도 delta 로 오므로 화면에는 이어 붙이고, 끝난 뒤에는 마지막 final_answer 로 바꾼다.
 */
function parseCopilot(obj: Obj): StreamRecord[] {
  const type = str(obj.type);
  const data = asObj(obj.data) ?? {};
  if (type === "session.start") {
    const id = str(data.sessionId);
    return id ? [{ kind: "session", sessionId: id }] : [];
  }
  if (type === "assistant.message_delta") {
    const piece = str(data.deltaContent);
    return piece ? [{ kind: "delta", text: piece }] : [];
  }
  if (type === "tool.execution_start") {
    const args = asObj(data.arguments);
    const detail = str(args?.description) || str(args?.command) || str(args?.path) || "";
    const name = str(data.toolTitle) || str(data.toolName) || t("status.toolWord");
    return [{ kind: "status", text: clip(detail ? `${name}: ${detail}` : name, 120), step: true, phase: "working" }];
  }
  if (type === "assistant.message") {
    const out: StreamRecord[] = [];
    const model = str(data.model);
    if (model) out.push({ kind: "model", model });
    const outputTokens = num(data.outputTokens);
    if (outputTokens !== undefined) out.push({ kind: "usage", usage: { outputTokens }, mode: "add" });
    const content = str(data.content);
    if (data.phase === "final_answer" && content?.trim()) out.push({ kind: "final", text: content, isError: false, errorText: null });
    return out;
  }
  if (type === "result") {
    const code = num(obj.exitCode);
    return code !== undefined && code !== 0 ? [{ kind: "final", text: null, isError: true, errorText: t("cli.error.exit", { name: "Copilot", code }) }] : [];
  }
  if (type && /(^|\.)error$/.test(type)) {
    return [{ kind: "error", text: str(data.message) || str(data.error) || t("cli.error.generic", { name: "Copilot" }) }];
  }
  return [];
}

export interface CliRunOptions {
  /** 고른 모델(agy 는 계열 id). 비우면 인자를 붙이지 않는다. */
  model?: string;
  effort?: string;
  /** codex 에 --image 로 넘길 이미지 절대경로. */
  images?: string[];
  /** claude·agy 에 --add-dir 로 더 넘길 폴더(첨부 폴더). */
  addDirs?: string[];
  /** codex 의 작업 샌드박스에서 인터넷을 쓸 수 있게 한다(회의·단계 진행의 자리용 — 쓰기 범위는 그대로 둔다). */
  network?: boolean;
}

/**
 * 실측으로 확인한 실행 인자(2026-12-09). 프롬프트는 인자 하나로 그대로 넘긴다(셸 해석 없음).
 * codex 는 --image 가 여러 값을 받으므로(`-i <FILE>...`) `--image=<path>` 로 주고, 위치 인자 앞에 `--` 를 둔다.
 */
/**
 * 질문을 명령줄 대신 표준 입력으로 넘기는 인자(Windows 명령줄 한도를 넘을 때). 2026-12-12 실측으로 확인한 도구만:
 * Claude Code 는 -p 뒤 글을 빼면 표준 입력을 읽고, Codex 는 글 자리에 "-" 를 두면 읽는다(이어가기도 같다).
 * 다른 도구는 확인하지 않아 null.
 */
export function stdinPromptArgs(target: CliTarget, args: readonly string[], prompt: string): string[] | null {
  if (target === "claude") {
    const at = args.indexOf("-p");
    if (at < 0 || args[at + 1] !== prompt) return null;
    return [...args.slice(0, at + 1), ...args.slice(at + 2)];
  }
  if (target === "codex") {
    if (args[args.length - 1] !== prompt) return null;
    return [...args.slice(0, -1), "-"];
  }
  return null;
}

export function buildCliCommand(
  target: CliTarget,
  bin: string,
  prompt: string,
  cwd: string,
  resumeSessionId: string | null,
  lastMessageFile: string,
  options: CliRunOptions = {}
): { cmd: string; args: string[] } {
  const addDirs = (options.addDirs ?? []).flatMap((d) => ["--add-dir", d]);
  if (target === "claude") {
    const args = ["-p", prompt, "--output-format", "stream-json", "--verbose", "--include-partial-messages", "--permission-mode", "auto"];
    if (options.model) args.push("--model", options.model);
    if (options.effort) args.push("--effort", options.effort);
    args.push(...addDirs);
    if (resumeSessionId) args.push("--resume", resumeSessionId);
    return { cmd: bin, args };
  }
  if (target === "codex") {
    const common = ["--json", "--skip-git-repo-check", "-c", 'sandbox_mode="workspace-write"', "-o", lastMessageFile];
    if (options.network) common.push("-c", "sandbox_workspace_write.network_access=true");
    if (options.model) common.push("-m", options.model);
    if (options.effort) common.push("-c", `model_reasoning_effort="${options.effort}"`);
    for (const image of options.images ?? []) common.push(`--image=${image}`);
    return resumeSessionId
      ? { cmd: bin, args: ["exec", "resume", ...common, "--", resumeSessionId, prompt] }
      : { cmd: bin, args: ["exec", ...common, "-C", cwd, "--", prompt] };
  }
  if (target === "grok") {
    // 도구 허가는 Claude Code 와 같은 auto 판정 모드.
    const args = ["-p", prompt, "--output-format", "stream-json", "--permission-mode", "auto", "--cwd", cwd, ...addDirs];
    if (options.model) args.push("--model", options.model);
    if (options.effort) args.push("--reasoning-effort", options.effort);
    if (resumeSessionId) args.push("--resume", resumeSessionId);
    return { cmd: bin, args };
  }
  if (target === "copilot") {
    // 도구 허가는 Copilot 의 안전 판정기(--assisted-approval)가 본다. 업데이트 확인·질문 창은 끈다.
    const args = ["-p", prompt, "--output-format", "json", "--allow-all-tools", "--assisted-approval", "--no-ask-user", "--no-auto-update", "--add-dir", cwd, ...addDirs];
    if (options.model) args.push("--model", options.model);
    if (options.effort) args.push("--reasoning-effort", options.effort);
    if (resumeSessionId) args.push("--resume", resumeSessionId);
    return { cmd: bin, args };
  }
  if (target === "openclaw") {
    // 머리 없는 한 번 실행(agent exec). 세션을 이어가는 인자가 문서에 없다 — 앞 대화는 이 앱이 요청문 앞에 붙인다(carryOver STATELESS_TARGETS).
    // 글은 -- 뒤에 둔다(글이 - 로 시작해도 옵션으로 읽히지 않게).
    const args = ["agent", "exec", "--cwd", cwd, "--json"];
    if (options.model) args.push("--model", options.model);
    if (options.effort) args.push("--thinking", options.effort);
    args.push("--", prompt);
    return { cmd: bin, args };
  }
  if (target === "hermes") {
    // 비대화형(-q + stream-json)은 답하고 끝난다. --source 는 Hermes 의 세션 목록에서 이 앱이 연 대화를 가린다.
    const args = ["chat", "-q", prompt, "--format", "stream-json", "--in", cwd, "--source", "multi-agent-chat"];
    if (options.model) args.push("-m", options.model);
    if (options.effort) args.push("--reasoning", options.effort);
    if (resumeSessionId) args.push("--resume", resumeSessionId);
    return { cmd: bin, args };
  }
  const args = ["-p", prompt, "--output-format", "stream-json", "--mode", "auto", "--add-dir", cwd, ...addDirs];
  if (options.model) args.push("--model", options.effort ? `${options.model}-${options.effort}` : options.model);
  if (resumeSessionId) args.push("--conversation", resumeSessionId);
  return { cmd: bin, args };
}
