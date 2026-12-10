import { CONTEXT_LIMITS, type ChatModelContext, type ChatRun, type ChatTargetInfo, type ChatTargetModel } from "./types.ts";
import { t } from "./i18n/index.ts";

/**
 * 모델 옆에 붙이는 글: context length 와 생각 수준. 화면과 서버가 함께 쓴다(순수 함수).
 * 값이 없으면 글도 없다 — "알 수 없음" 같은 글을 만들지 않는다.
 */

function trimNumber(value: number, digits: number): string {
  const text = value.toFixed(digits);
  // 소수점 아래의 0 만 뗀다("8.20" → "8.2", "1.00" → "1"). 정수의 0("200")은 건드리지 않는다.
  return text.includes(".") ? text.replace(/\.?0+$/, "") : text;
}

/** 200000 → "200K", 1000000 → "1M", 8192 → "8.2K", 1048576 → "1.05M". 값이 없거나 0 이하면 null. */
export function formatContextLength(tokens: number | undefined | null): string | null {
  if (typeof tokens !== "number" || !Number.isFinite(tokens) || tokens <= 0) return null;
  if (tokens < 1000) return String(Math.round(tokens));
  if (tokens < 999_500) return `${trimNumber(tokens / 1000, tokens < 100_000 ? 1 : 0)}K`;
  return `${trimNumber(tokens / 1_000_000, 2)}M`;
}

/** 설정 칸에 적은 글 → 토큰 수. "200000", "200,000", "200k", "1m", "1.5M" 을 받는다. 읽을 수 없거나 범위를 벗어나면 null. */
export function parseContextInput(text: string): number | null {
  const m = /^(\d+(?:\.\d+)?)([km]?)$/i.exec(text.replace(/[,\s_]/g, ""));
  if (!m) return null;
  const unit = m[2].toLowerCase();
  const value = Math.round(Number(m[1]) * (unit === "m" ? 1_000_000 : unit === "k" ? 1000 : 1));
  if (!unit && m[1].includes(".")) return null;
  return Number.isSafeInteger(value) && value >= CONTEXT_LIMITS.min && value <= CONTEXT_LIMITS.max ? value : null;
}

/** context length 한 칸의 글. 직접 넣은 값은 "직접 입력"을 붙여 가린다. */
export function contextText(context: ChatModelContext | undefined | null, options: { markManual?: boolean } = {}): string | null {
  const text = formatContextLength(context?.tokens);
  if (!text) return null;
  return options.markManual && context?.source === "manual" ? t("context.manualMark", { text }) : text;
}

/** 값의 출처를 풀어 쓴 글(title·aria 용). */
export function contextSourceText(context: ChatModelContext): string {
  const n = context.tokens.toLocaleString("en-US");
  if (context.source === "manual") return t("context.source.manual", { n });
  if (context.source === "run") return t("context.source.run", { n });
  return t("context.source.list", { n });
}

/** 모델이 받는 생각 수준의 범위. 하나면 그 값, 여럿이면 "low ~ max". 받지 않으면 null. */
export function effortRangeText(efforts: readonly string[] | undefined): string | null {
  if (!efforts?.length) return null;
  return efforts.length === 1 ? efforts[0] : `${efforts[0]} ~ ${efforts[efforts.length - 1]}`;
}

export interface ModelMeta {
  /** 화면에 보일 모델 이름. 도구가 정하는 모델을 모르면 null. */
  model: string | null;
  /** 보낼(또는 도구가 쓸) 생각 수준. 모델이 받지 않거나 모르면 null. */
  effort: string | null;
  context: ChatModelContext | null;
}

function findModel(target: Pick<ChatTargetInfo, "models"> | undefined, id: string | undefined): ChatTargetModel | undefined {
  return id ? target?.models?.find((option) => option.id === id) : undefined;
}

/**
 * 고른 값으로 보낼 때의 모델·생각 수준·context length.
 * 모델을 비우면 기본 모델(알 때만), 생각 수준을 비우면 그 모델에서 쓰일 값(설정의 기본 생각 수준이나 도구의 기본값 — 알 때만)이다.
 * Agy 는 모델을 골라야 생각 수준이 정해진다.
 */
export function pickMeta(target: ChatTargetInfo | undefined, pick: { model?: string; effort?: string } = {}): ModelMeta {
  const id = pick.model ?? target?.defaultModel;
  const row = findModel(target, id);
  const fallbackEffort = target?.id === "agy" && !pick.model ? undefined : row?.defaultEffort;
  const effort = pick.effort ?? fallbackEffort;
  const context = pick.model ? row?.context : target?.defaultContext ?? row?.context;
  return {
    model: row?.label ?? id ?? null,
    effort: effort && (!row || row.efforts?.includes(effort)) ? effort : null,
    context: context ?? null,
  };
}

/**
 * 끝났거나 도는 실행의 context length: 그 실행에서 도구가 알려 준 값이 먼저, 없으면 그 모델의 값(목록·직접 입력·앞선 실행).
 */
export function runContext(target: ChatTargetInfo | undefined, run: Pick<ChatRun, "model" | "usage">): ChatModelContext | null {
  if (run.usage?.contextWindow) return { tokens: run.usage.contextWindow, source: "run" };
  return pickMeta(target, { model: run.model }).context;
}

/** "모델 · 생각 수준 · context length" 한 줄. 없는 칸은 뺀다. 모델을 모르면 emptyModel 글을 쓴다(없으면 그 칸도 뺀다). */
export function metaLine(meta: ModelMeta, options: { emptyModel?: string; markManual?: boolean } = {}): string {
  return [meta.model ?? options.emptyModel ?? null, meta.effort, contextText(meta.context, options)].filter((part): part is string => !!part).join(" · ");
}
