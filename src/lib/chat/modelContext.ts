import { listModelContext, readTx, type ReportedContext } from "./db.ts";
import type { ChatModelContext, ChatSettingsModel, ChatTargetInfo, ChatTargetModel } from "./types.ts";

/**
 * 모델 목록에 context length 를 얹는다. 근거가 있는 값만 쓰고, 없으면 아무것도 얹지 않는다.
 * 한 모델에 값이 여럿이면: 설정에서 직접 넣은 값 > 그 모델의 마지막 실행이 알려 준 값 > 모델 목록에 적힌 값.
 */

export type ReportedContexts = Readonly<Record<string, ReportedContext>>;

/** 대상 하나의, 실행이 알려 준 값(DB). 읽지 못하면 빈 값 — 화면에는 그 값이 없는 것으로 보인다. */
export function reportedContexts(target: string): ReportedContexts {
  try {
    return readTx((db) => listModelContext(db, target));
  } catch {
    return {};
  }
}

function pick(id: string, listed: ChatModelContext | undefined, manual: Readonly<Record<string, number>> | undefined, reported: ReportedContexts): ChatModelContext | undefined {
  const typed = manual && Object.hasOwn(manual, id) ? manual[id] : undefined;
  if (typed) return { tokens: typed, source: "manual" };
  const seen = Object.hasOwn(reported, id) ? reported[id] : undefined;
  if (seen) return { tokens: seen.tokens, source: "run" };
  return listed;
}

/** 모델 한 줄(고르는 곳·설정 화면 공통)에 값을 얹는다. */
export function modelWithContext<T extends ChatTargetModel | ChatSettingsModel>(model: T, manual: Readonly<Record<string, number>> | undefined, reported: ReportedContexts): T {
  const context = pick(model.id, model.context, manual, reported);
  if (!context) return model;
  return { ...model, context };
}

/**
 * 고르는 곳의 대상 정보에 값을 얹는다. defaultContext 는 모델을 비우고 보낼 때(도구가 정하는 모델)의 값이다:
 * 기본 모델을 알면 그 모델의 값과 "모델을 비우고 보낸 마지막 실행"이 알려 준 값 가운데 근거가 더 가까운 것을 쓴다
 * (직접 넣은 값이 먼저, 그다음 더 최근의 실행, 그다음 목록).
 */
export function withModelContext(info: ChatTargetInfo, manual: Readonly<Record<string, number>> | undefined, reported: ReportedContexts): ChatTargetInfo {
  if (!info.available) return info;
  const models = (info.models ?? []).map((model) => modelWithContext(model, manual, reported));
  const next: ChatTargetInfo = { ...info, models };
  const blank = Object.hasOwn(reported, "") ? reported[""] : undefined;
  const id = info.defaultModel;
  const row = id ? models.find((model) => model.id === id) : undefined;
  // 목록에 없는 기본 모델(도구 설정의 이름 그대로)도 직접 넣은 값·실행이 알려 준 값은 찾는다.
  const known = row?.context ?? (id ? pick(id, undefined, manual, reported) : undefined);
  let context: ChatModelContext | undefined = known;
  // 모델을 비우고 보낸 그 실행이 실제로는 목록의 다른 모델로 돌았으면(그 뒤 도구의 기본 모델이 바뀐 경우) 그 값은 지금 기본 모델의 값이 아니다 — 쓰지 않는다.
  const otherModel = !!id && !!blank?.served && blank.served !== id && models.some((model) => model.id === blank.served);
  if (blank && !otherModel && known?.source !== "manual") {
    const namedAt = id && known?.source === "run" && Object.hasOwn(reported, id) ? reported[id].at : "";
    if (!known || known.source === "list" || blank.at > namedAt) context = { tokens: blank.tokens, source: "run" };
  }
  // 늘 모델 하나를 골라 보내는 대상(서비스, 기본 모델을 정해 둔 도구)은 그 모델의 값만 쓴다.
  if (info.requiresModel) context = known;
  if (context) next.defaultContext = context;
  return next;
}
