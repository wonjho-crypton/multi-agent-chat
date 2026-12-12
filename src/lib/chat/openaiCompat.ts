import type { ChatRunUsage, ChatTargetModel } from "./types.ts";
import { MESSAGES, isMessage, t } from "./i18n/index.ts";

/**
 * OpenAI 호환 서버(`/v1/chat/completions`, `/v1/models`)를 부르는 부분. `local` 도구가 쓴다.
 * 키는 Authorization 머리에만 싣는다 — 로그·오류 글·DB 에 넣지 않는다.
 */

export interface LocalConfig {
  /** 끝의 `/` 를 뗀 주소. 예: http://localhost:11434/v1 */
  baseUrl: string;
  apiKey?: string;
  /** 기본 모델. 모델 목록을 읽지 못해도 이 이름으로 보낸다. */
  model?: string;
}

export interface LocalMessage {
  role: "user" | "assistant";
  content: string;
}

/** "설정 안 됨"(한국어). 화면에는 지금 언어의 글(target.notConfigured)을 쓴다. */
export const NOT_CONFIGURED = MESSAGES.ko["target.notConfigured"];

/** 주소를 다듬는다. http/https 가 아니거나 주소가 아니면 null. */
export function normalizeBaseUrl(value: string | undefined | null): string | null {
  const raw = (value ?? "").trim();
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    if (url.username || url.password) return null;
    return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
  } catch {
    return null;
  }
}

/** 환경변수만으로 정한 설정. 주소가 없거나 잘못됐으면 null. */
export function localConfigFromEnv(env: Record<string, string | undefined> = process.env): LocalConfig | null {
  const baseUrl = normalizeBaseUrl(env.MMC_OPENAI_BASE_URL);
  if (!baseUrl) return null;
  const apiKey = env.MMC_OPENAI_API_KEY?.trim();
  const model = env.MMC_OPENAI_MODEL?.trim();
  return { baseUrl, ...(apiKey ? { apiKey } : {}), ...(model ? { model } : {}) };
}

function headers(config: LocalConfig, json: boolean): Record<string, string> {
  return {
    Accept: json ? "application/json" : "text/event-stream",
    ...(json ? {} : { "Content-Type": "application/json" }),
    ...(config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {}),
  };
}

/** 키가 오류 글에 섞여 나오지 않게 지운다(서버가 받은 머리를 되돌려 보내는 경우). */
export function scrub(text: string, config: LocalConfig): string {
  return config.apiKey ? text.split(config.apiKey).join("***") : text;
}

/** 서버가 준 오류 본문에서 사람이 읽을 이유를 꺼낸다. */
export function reasonFromBody(body: string): string {
  const text = body.trim();
  if (!text) return "";
  try {
    const data = JSON.parse(text) as unknown;
    if (data && typeof data === "object") {
      const error = (data as { error?: unknown; message?: unknown; detail?: unknown }).error;
      if (typeof error === "string") return error;
      if (error && typeof error === "object" && typeof (error as { message?: unknown }).message === "string") return (error as { message: string }).message;
      const other = (data as { message?: unknown; detail?: unknown }).message ?? (data as { detail?: unknown }).detail;
      if (typeof other === "string") return other;
    }
  } catch {
    /* JSON 이 아니면 글 그대로 */
  }
  return text.replace(/\s+/g, " ").slice(0, 300);
}

function connectReason(error: unknown): string {
  const e = error as { name?: string; message?: string; cause?: { code?: string; message?: string } };
  if (e?.name === "TimeoutError") return t("net.timeout");
  const code = e?.cause?.code;
  if (code === "ECONNREFUSED") return t("net.refused");
  if (code === "ENOTFOUND") return t("net.notFound");
  // fetch 가 막아 둔 포트(예: 9, 25)는 연결을 시도하지도 않는다.
  if (e?.cause?.message === "bad port") return t("net.badPort");
  return e?.cause?.message || e?.message || t("net.failed");
}

/** noList: 서버는 답했지만 모델 목록을 주지 않는다(경로가 없거나 목록 형식이 아니다). 연결 실패·키 거절과는 다르다. */
export type ModelsResult = { ok: true; ids: string[]; context?: Record<string, number>; free?: string[] } | { ok: false; error: string; noList?: boolean };

/** 목록 항목이 무료인지: id 가 `:free` 로 끝나거나(OpenRouter), 입력·출력 단가가 모두 0. 단가를 주지 않으면 무료로 보지 않는다. */
export function isFreeModelItem(item: Record<string, unknown>): boolean {
  if (typeof item.id === "string" && item.id.endsWith(":free")) return true;
  const pricing = item.pricing as { prompt?: unknown; completion?: unknown } | undefined;
  if (!pricing || typeof pricing !== "object") return false;
  const price = (value: unknown) => (typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN);
  return price(pricing.prompt) === 0 && price(pricing.completion) === 0;
}

/**
 * 모델 목록의 항목에서 context length 로 읽는 이름. 앞의 것이 먼저다. 항목에 실제로 있을 때만 읽고, 없으면 값을 만들지 않는다.
 * 어느 서비스가 어느 이름을 쓰는지와 확인한 근거는 docs/SERVICES.md 에 있다.
 */
export const MODEL_CONTEXT_FIELDS = ["context_length", "max_context_length", "context_window", "max_model_len"] as const;

function contextFromModelItem(item: Record<string, unknown>): number | undefined {
  for (const field of MODEL_CONTEXT_FIELDS) {
    const value = item[field];
    if (typeof value === "number" && Number.isFinite(value) && value > 0) return Math.round(value);
  }
  return undefined;
}

/** 모델 목록(`/models`)이 없는 서버에 붙는 글. 화면에 그대로 보인다. */
/** 모델 목록을 주지 않는 서버의 안내(한국어). 화면에는 지금 언어의 글(service.noModelList)을 쓴다. */
export const NO_MODEL_LIST_NOTE = MESSAGES.ko["service.noModelList"];
/** 이 상태 코드로 답하면 `/models` 경로가 없는 서버로 본다. */
const NO_LIST_STATUS: readonly number[] = [404, 405, 501];

/** 이 컴퓨터나 집안 망의 주소인지(로컬 모델 서버는 키 없이도 돈다). */
export function isOpenRouter(baseUrl: string): boolean {
  try {
    return /(^|\.)openrouter\.ai$/i.test(new URL(baseUrl).hostname);
  } catch {
    return false;
  }
}

export function isLocalAddress(baseUrl: string): boolean {
  let host: string;
  try {
    host = new URL(baseUrl).hostname.replace(/^\[|\]$/g, "");
  } catch {
    return false;
  }
  return host === "localhost" || host.endsWith(".local") || host === "::1" || /^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host) || /^172\.(1[6-9]|2\d|3[01])\./.test(host);
}

/** `GET {base}/models`. 실패하면 이유를 돌려준다(던지지 않는다). */
export async function fetchLocalModels(config: LocalConfig, timeoutMs = 4000): Promise<ModelsResult> {
  let res: Response;
  try {
    res = await fetch(`${config.baseUrl}/models`, { headers: headers(config, true), signal: AbortSignal.timeout(timeoutMs) });
  } catch (error) {
    return { ok: false, error: scrub(connectReason(error), config) };
  }
  const body = await res.text().catch(() => "");
  if (!res.ok) {
    // 키 없이 부른 인터넷 서비스는 401·403 이나 404(Google Gemini)로 답한다 — "목록 없음"이 아니라 키가 없는 것이다.
    if (!config.apiKey && [401, 403, 404].includes(res.status) && !isLocalAddress(config.baseUrl)) return { ok: false, error: t("service.needKey") };
    const error = scrub(`HTTP ${res.status}${reasonFromBody(body) ? `: ${reasonFromBody(body)}` : ""}`, config);
    return { ok: false, error, ...(NO_LIST_STATUS.includes(res.status) ? { noList: true } : {}) };
  }
  try {
    const data = JSON.parse(body) as { data?: unknown };
    const list = Array.isArray(data?.data) ? data.data : Array.isArray(data) ? (data as unknown[]) : null;
    if (!list) return { ok: false, error: t("service.modelListFormat"), noList: true };
    const ids: string[] = [];
    const context: Record<string, number> = {};
    const free: string[] = [];
    for (const item of list) {
      if (!item || typeof item !== "object" || typeof (item as { id?: unknown }).id !== "string") continue;
      const id = (item as { id: string }).id;
      ids.push(id);
      const size = contextFromModelItem(item as Record<string, unknown>);
      if (size !== undefined) context[id] = size;
      if (isFreeModelItem(item as Record<string, unknown>)) free.push(id);
    }
    return { ok: true, ids: [...new Set(ids)], ...(Object.keys(context).length ? { context } : {}), ...(free.length ? { free } : {}) };
  } catch {
    return { ok: false, error: t("service.modelListFormat"), noList: true };
  }
}

export interface LocalModelList {
  models: ChatTargetModel[];
  defaultModel?: string;
  modelsNote?: string;
}

/** 서버 목록과 기본 모델로 고르는 곳의 목록을 만든다. 목록을 읽지 못하면 기본 모델 하나만 남긴다. */
export function buildLocalModelList(config: LocalConfig, result: ModelsResult): LocalModelList {
  const ids = result.ok ? [...result.ids] : [];
  if (config.model && !ids.includes(config.model)) ids.unshift(config.model);
  const defaultModel = config.model ?? ids[0];
  return {
    models: ids.map((id) => {
      const tokens = result.ok ? result.context?.[id] : undefined;
      const free = result.ok && result.free?.includes(id);
      return { id, label: id, ...(tokens ? { context: { tokens, source: "list" as const } } : {}), ...(free ? { free: true } : {}) };
    }),
    ...(defaultModel ? { defaultModel } : {}),
    ...(result.ok ? {} : { modelsNote: result.noList ? t("service.noModelList") : isMessage(result.error, "service.needKey") ? result.error : t("service.modelListFailed", { reason: result.error }) }),
  };
}

/** OpenAI 형식의 usage 를 화면이 쓰는 모양으로. 서버가 주지 않은 값은 넣지 않는다(0 으로 채우지 않는다). */
export function usageFromOpenAi(raw: unknown): ChatRunUsage | null {
  if (!raw || typeof raw !== "object") return null;
  const u = raw as { prompt_tokens?: unknown; completion_tokens?: unknown; cost?: unknown; completion_tokens_details?: { reasoning_tokens?: unknown }; prompt_tokens_details?: { cached_tokens?: unknown } };
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined);
  const out: ChatRunUsage = {};
  const input = num(u.prompt_tokens);
  const output = num(u.completion_tokens);
  const thinking = num(u.completion_tokens_details?.reasoning_tokens);
  const cached = num(u.prompt_tokens_details?.cached_tokens);
  if (input !== undefined) out.inputTokens = input;
  if (output !== undefined) out.outputTokens = output;
  if (thinking !== undefined && thinking > 0) out.thinkingTokens = thinking;
  if (cached !== undefined && cached > 0) out.cachedInputTokens = cached;
  // OpenRouter 는 그 요청에 실제로 청구한 금액(달러)을 usage.cost 로 준다. 주지 않으면 비워 둔다(0 으로 채우지 않는다).
  const cost = num(u.cost);
  if (cost !== undefined) out.costUsd = cost;
  return Object.keys(out).length ? out : null;
}

export interface StreamHandlers {
  onDelta: (text: string) => void;
  /** 답 글자가 아닌 생각(추론) 조각이 오고 있다. */
  onThinking?: () => void;
  onModel?: (model: string) => void;
}

export interface StreamResult {
  usage: ChatRunUsage | null;
  model: string | null;
}

export class LocalRequestError extends Error {}

/**
 * `POST {base}/chat/completions` 를 스트리밍으로 부른다. 조각이 올 때마다 onDelta 를 부르고, 끝나면 사용량과 답한 모델을 돌려준다.
 * 서버가 오류를 주면 그 이유를 담아 던진다. signal 이 끊기면 AbortError 가 그대로 올라간다.
 */
export async function streamChatCompletion(input: { config: LocalConfig; model: string; messages: LocalMessage[]; signal: AbortSignal }, handlers: StreamHandlers): Promise<StreamResult> {
  const { config } = input;
  let res: Response;
  try {
    res = await fetch(`${config.baseUrl}/chat/completions`, {
      method: "POST",
      headers: headers(config, false),
      // OpenRouter: 마지막 조각의 usage 에 실제 청구액(cost)을 싣게 한다.
      body: JSON.stringify({ model: input.model, messages: input.messages, stream: true, stream_options: { include_usage: true }, ...(isOpenRouter(config.baseUrl) ? { usage: { include: true } } : {}) }),
      signal: input.signal,
    });
  } catch (error) {
    if (input.signal.aborted) throw error;
    throw new LocalRequestError(scrub(t("net.connectFailed", { reason: connectReason(error) }), config));
  }
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    const reason = reasonFromBody(body);
    throw new LocalRequestError(scrub(`${t("net.httpError", { status: res.status })}${reason ? `: ${reason}` : ""}`, config));
  }
  let usage: ChatRunUsage | null = null;
  let model: string | null = null;
  // 생각을 따로 내보내는 모델은 답 앞에 빈 줄을 붙이는 일이 있다 — 첫 글자가 나올 때까지의 공백은 버린다.
  let started = false;
  const take = (chunk: unknown) => {
    if (!chunk || typeof chunk !== "object") return;
    const data = chunk as { error?: unknown; model?: unknown; usage?: unknown; choices?: { delta?: { content?: unknown; reasoning_content?: unknown; reasoning?: unknown }; message?: { content?: unknown } }[] };
    if (data.error) throw new LocalRequestError(scrub(t("net.serverError", { reason: reasonFromBody(JSON.stringify({ error: data.error })) }), config));
    if (typeof data.model === "string" && data.model && data.model !== model) {
      model = data.model;
      handlers.onModel?.(model);
    }
    const parsed = usageFromOpenAi(data.usage);
    if (parsed) usage = parsed;
    const choice = data.choices?.[0];
    const piece = choice?.delta?.content ?? choice?.message?.content;
    if (typeof piece === "string" && piece) {
      const text = started ? piece : piece.trimStart();
      if (text) {
        started = true;
        handlers.onDelta(text);
      }
    }
    else if (typeof choice?.delta?.reasoning_content === "string" || typeof choice?.delta?.reasoning === "string") handlers.onThinking?.();
  };
  // 스트리밍을 무시하고 JSON 한 덩어리로 답하는 서버도 받는다.
  if (!(res.headers.get("content-type") ?? "").includes("text/event-stream")) {
    const body = await res.text();
    try {
      take(JSON.parse(body));
    } catch (error) {
      if (error instanceof LocalRequestError) throw error;
      throw new LocalRequestError(t("net.badFormat"));
    }
    return { usage, model };
  }
  if (!res.body) throw new LocalRequestError(t("net.noBody"));
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const handleLine = (line: string): boolean => {
    const trimmed = line.trim();
    if (!trimmed.startsWith("data:")) return false;
    const payload = trimmed.slice(5).trim();
    if (payload === "[DONE]") return true;
    let chunk: unknown;
    try {
      chunk = JSON.parse(payload);
    } catch {
      return false; // 깨진 줄은 건너뛴다
    }
    take(chunk);
    return false;
  };
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (handleLine(line)) return { usage, model };
        newline = buffer.indexOf("\n");
      }
    }
    if (buffer.trim()) handleLine(buffer);
  } catch (error) {
    if (input.signal.aborted || error instanceof LocalRequestError) throw error;
    throw new LocalRequestError(scrub(t("net.dropped", { reason: connectReason(error) }), config));
  }
  return { usage, model };
}
