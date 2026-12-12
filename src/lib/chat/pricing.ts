import type { ChatRunUsage } from "./types.ts";

/**
 * 토큰 → 달러 환산에 쓰는 공개 API 단가(100만 토큰당 달러).
 * 구독으로 쓰는 도구는 실제로 이 돈이 나가지 않는다 — "API 로 썼다면 얼마"를 보이기 위한 값이다.
 * 확인한 단가만 넣는다. 표에 없는 모델은 환산하지 않는다(짐작으로 채우지 않는다).
 */
export interface ModelPrice {
  match: RegExp;
  inputPerM: number;
  /** 캐시에서 읽은 입력. 없으면 입력 단가를 쓴다. */
  cachedInputPerM?: number;
  outputPerM: number;
  source: string;
  asOf: string;
}

export const MODEL_PRICES: readonly ModelPrice[] = [
  // 2026-12-10 공식 단가표 확인(표준 등급, 입력 27.2만 토큰 이하 요청 기준). 한 실행의 토큰은 여러 요청의 합이라 긴 문맥 할증은 가려내지 못한다 — 이 단가로만 셈한다.
  ...(
    [
      ["gpt-6.1-terra", 1, 0.05, 5],
      ["gpt-6.2-astra", 8, 0.4, 40],
      ["gpt-6.2-sol", 2, 0.1, 10],
      ["gpt-6.1-sol", 2, 0.1, 10],
      ["gpt-6-astra", 10, 1, 50],
      ["gpt-6-sol", 2, 0.2, 10],
      ["gpt-6-luna", 0.1, 0.01, 0.5],
    ] as const
  ).map(([id, inputPerM, cachedInputPerM, outputPerM]): ModelPrice => ({
    match: new RegExp(`^${id.replace(/\./g, "\\.")}$`, "i"),
    inputPerM,
    cachedInputPerM,
    outputPerM,
    source: "https://developers.openai.com/api/docs/pricing",
    asOf: "2026-12-10",
  })),
];

export function priceFor(model: string | null | undefined): ModelPrice | null {
  if (!model) return null;
  return MODEL_PRICES.find((p) => p.match.test(model)) ?? null;
}

/** 단가를 아는 모델이고 토큰 수가 있으면 달러로 셈한다. 모르면 undefined. */
export function estimateCostUsd(model: string | null | undefined, usage: ChatRunUsage | null | undefined): number | undefined {
  const price = priceFor(model);
  if (!price || !usage) return undefined;
  if (usage.inputTokens === undefined && usage.outputTokens === undefined) return undefined;
  const input = usage.inputTokens ?? 0;
  const cached = Math.min(usage.cachedInputTokens ?? 0, input);
  const cost = ((input - cached) * price.inputPerM + cached * (price.cachedInputPerM ?? price.inputPerM) + (usage.outputTokens ?? 0) * price.outputPerM) / 1_000_000;
  return Math.round(cost * 1_000_000) / 1_000_000;
}

/** 도구가 비용을 주지 않은 실행에 환산값을 붙인다. 도구가 준 값(Claude Code)은 건드리지 않는다. */
export function withEstimatedCost(usage: ChatRunUsage | null, model: string | null | undefined): ChatRunUsage | null {
  if (!usage || (usage.costUsd !== undefined && !usage.costEstimated)) return usage;
  const cost = estimateCostUsd(model, usage);
  if (cost === undefined) return usage;
  return { ...usage, costUsd: cost, costEstimated: true };
}

/** 설정 화면에 넣은 서비스 단가(100만 토큰당 달러). */
export interface ServicePrice {
  inputPerM?: number;
  outputPerM?: number;
}

/**
 * 서비스 단가로 달러를 셈한다. 입력·출력 단가가 둘 다 있고 토큰 수를 하나라도 알 때만 — 아니면 undefined(금액을 보이지 않는다).
 * 캐시에서 읽은 입력도 입력 단가로 셈한다(서비스 단가에는 캐시 단가 칸이 없다).
 */
export function estimateServiceCostUsd(price: ServicePrice | null | undefined, usage: ChatRunUsage | null | undefined): number | undefined {
  if (!price || price.inputPerM === undefined || price.outputPerM === undefined || !usage) return undefined;
  if (usage.inputTokens === undefined && usage.outputTokens === undefined) return undefined;
  const cost = ((usage.inputTokens ?? 0) * price.inputPerM + (usage.outputTokens ?? 0) * price.outputPerM) / 1_000_000;
  return Math.round(cost * 1_000_000) / 1_000_000;
}

/**
 * 서비스로 돈 실행의 금액. 서비스가 청구액을 알려 주면 그 값(실제 비용), 아니면 단가를 넣어 둔 서비스만 추정값을 붙이고(costBasis "service"),
 * 비워 둔 서비스는 금액 없이 토큰만 남긴다.
 * 모델 이름으로 공개 단가표를 찾아 셈하지 않는다 — 같은 이름의 모델이라도 서비스마다 값이 다르다.
 */
export function withServiceCost(usage: ChatRunUsage | null, price: ServicePrice | null | undefined): ChatRunUsage | null {
  if (!usage) return usage;
  // 서비스가 실제 청구액을 알려 줬으면(OpenRouter usage.cost) 그 값을 쓴다 — 넣어 둔 단가로 다시 셈하지 않는다.
  if (usage.costUsd !== undefined && !usage.costEstimated && !usage.costBasis) return usage;
  const { costUsd: _cost, costEstimated: _estimated, costBasis: _basis, ...rest } = usage;
  void _cost; void _estimated; void _basis;
  const cost = estimateServiceCostUsd(price, rest);
  if (cost === undefined) return Object.keys(rest).length ? rest : null;
  return { ...rest, costUsd: cost, costEstimated: true, costBasis: "service" };
}
