import { buildLocalModelList, fetchLocalModels, type LocalConfig, type LocalMessage, type LocalModelList } from "./openaiCompat.ts";
import { resolveLocalConfig } from "./settings.ts";
import type { ChatRunStatus } from "./types.ts";

/**
 * `local` 도구: OpenAI 호환 서버 하나. 설정을 읽고, 모델 목록을 잠깐 기억하고, 보낼 messages 를 만든다.
 */

/** 지금 쓸 설정(설정 화면에서 저장한 값이 환경변수보다 우선). 주소가 없으면 null("설정 안 됨"). */
export function currentLocalConfig(): LocalConfig | null {
  return resolveLocalConfig().config;
}

interface CacheEntry {
  key: string;
  at: number;
  pending: Promise<LocalModelList>;
}

declare global {
  var __mmcChatLocalModels: CacheEntry | undefined;
}

/** 성공한 목록은 20초, 실패는 5초 기억한다 — 화면이 목록을 읽을 때마다 서버를 부르지 않게. */
const OK_TTL_MS = 20_000;
const FAIL_TTL_MS = 5_000;

export function resetLocalModelsCache() {
  globalThis.__mmcChatLocalModels = undefined;
}

export function localModels(config: LocalConfig): Promise<LocalModelList> {
  const key = JSON.stringify([config.baseUrl, config.apiKey ? "key" : "", config.model ?? ""]);
  const cached = globalThis.__mmcChatLocalModels;
  if (cached && cached.key === key && Date.now() - cached.at < OK_TTL_MS) return cached.pending;
  const entry: CacheEntry = {
    key,
    at: Date.now(),
    pending: fetchLocalModels(config).then((result) => {
      if (!result.ok) entry.at = Date.now() - (OK_TTL_MS - FAIL_TTL_MS);
      return buildLocalModelList(config, result);
    }),
  };
  globalThis.__mmcChatLocalModels = entry;
  return entry.pending;
}

export interface PriorLocalRun {
  status: ChatRunStatus;
  text: string;
  /** 그때 실제로 보낸 글. 없으면 서버에 보내지 못한 실행이다. */
  prompt?: string;
}

/**
 * 이어가기. 이 서버는 대화를 기억하지 않으므로, 이 대화에서 이 도구에 보냈던 글과 받은 답을 순서대로 다시 싣는다.
 * 보낸 글에는 그때 붙여 보낸 다른 도구의 앞 답이 이미 들어 있다. 답이 끝까지 오지 않은 실행은 보낸 글만 남기고
 * 다음 사용자 글에 합친다(끊긴 답은 앞 대화 붙이기가 "(중단된 답)"으로 한 번 넘긴다).
 */
export function buildLocalMessages(prior: readonly PriorLocalRun[], prompt: string): LocalMessage[] {
  const messages: LocalMessage[] = [];
  let waiting: string[] = [];
  for (const run of prior) {
    if (run.prompt === undefined) continue;
    waiting.push(run.prompt);
    if (run.status === "done" && run.text.trim()) {
      messages.push({ role: "user", content: waiting.join("\n\n") }, { role: "assistant", content: run.text });
      waiting = [];
    }
  }
  messages.push({ role: "user", content: [...waiting, prompt].join("\n\n") });
  return messages;
}
