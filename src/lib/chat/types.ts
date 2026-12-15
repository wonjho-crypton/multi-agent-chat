/**
 * 서버와 화면이 함께 쓰는 계약. Node 전용 모듈을 import 하지 않는다(브라우저 번들에 들어간다).
 */

import { t } from "./i18n/index.ts";

/** 명령줄 도구. 이 셋은 고정이다. */
export type ChatToolId = "claude" | "codex" | "agy" | "grok" | "copilot" | "hermes" | "openclaw";

export const CHAT_TOOL_IDS: readonly ChatToolId[] = ["claude", "codex", "agy", "grok", "copilot", "hermes", "openclaw"];

export const CHAT_TOOL_LABEL: Record<ChatToolId, string> = {
  claude: "Claude Code",
  codex: "Codex",
  agy: "Agy",
  grok: "Grok",
  copilot: "Copilot",
  hermes: "Hermes Agent",
  openclaw: "OpenClaw",
};

/**
 * 모델 서비스(OpenAI 호환 서버) 하나의 id. 설정 화면에서 추가한 서비스는 `svc:<짧은 id>`,
 * 예전의 한 칸짜리 서버 설정과 환경변수(MMC_OPENAI_BASE_URL)로 정한 서비스는 "local" 을 그대로 쓴다 — 옛 대화 기록의 target 과 맞는다.
 */
export type ChatServiceId = "local" | `svc:${string}`;

export const LOCAL_SERVICE_ID = "local";

/** 답할 수 있는 대상: 도구 셋 + 설정에 등록한 서비스들. */
export type ChatTargetId = ChatToolId | ChatServiceId;

const SERVICE_ID = /^svc:[a-z0-9]{2,24}$/;

export function isToolId(value: unknown): value is ChatToolId {
  return typeof value === "string" && (CHAT_TOOL_IDS as readonly string[]).includes(value);
}

/** 서비스 id 의 모양인지. 그 서비스가 지금 설정에 있는지는 보지 않는다. */
export function isServiceId(value: unknown): value is ChatServiceId {
  return value === LOCAL_SERVICE_ID || (typeof value === "string" && SERVICE_ID.test(value));
}

export function isTargetId(value: unknown): value is ChatTargetId {
  return isToolId(value) || isServiceId(value);
}

/**
 * 대상의 화면 이름. 도구는 고정된 이름, 서비스는 names(지금 설정의 이름이나 기록에 남은 이름)에서 찾는다.
 * 이름을 모르는 서비스(지워진 뒤 이름이 남지 않은 것)는 "Local"(옛 한 칸) 또는 "서비스".
 */
/** 서비스 모델 id 의 짧은 이름: 공급자 접두("openai/")를 뗀다. 화면과 앞 대화 머리말에 쓴다. */
export function shortModelName(model: string): string {
  const tail = model.slice(model.lastIndexOf("/") + 1);
  return tail || model;
}

/**
 * 한 질문 안에서 답하는 자리를 가르는 열쇠. 서비스는 모델마다 따로 답하므로(OpenRouter 의 두 모델 등) "서비스::모델",
 * 도구는 대상 하나가 한 자리다.
 */
export function selectionKey(selection: { id: string; model?: string | null }): string {
  return isServiceId(selection.id) ? `${selection.id}::${selection.model ?? ""}` : selection.id;
}

export function targetLabel(id: string, names?: Readonly<Record<string, string | undefined>>): string {
  if (isToolId(id)) return CHAT_TOOL_LABEL[id];
  return names?.[id] || (id === LOCAL_SERVICE_ID ? "Local" : t("service.unnamed"));
}

/**
 * 새 서비스 id 의 `svc:` 뒤 첫 글자(숫자)를 고르게 나누는 가짓수. 예전에는 이 숫자가 배지 색 자리였다.
 * 지금 배지 색은 서비스 이름에서 정한다(serviceBadgeHue) — id 의 모양은 그대로 둔다.
 */
export const SERVICE_COLOR_SLOTS = 6;

export function serviceColorSlot(id: string): number {
  if (id === LOCAL_SERVICE_ID) return 0;
  const digit = Number.parseInt(id.slice(4, 5), 36);
  return Number.isFinite(digit) ? digit % SERVICE_COLOR_SLOTS : 0;
}

/** 서비스 배지 색의 가짓수(색상환을 이만큼으로 나눈다). */
export const SERVICE_BADGE_HUES = 12;

/** 배지에 쓰는 이름의 모양: 앞뒤 공백을 떼고 대소문자를 가리지 않는다. */
function badgeKey(name: string): string {
  return name.normalize("NFC").trim().toLowerCase();
}

/**
 * 서비스 이름 → 배지 색의 색상(0~359, 30도 간격). 같은 이름이면 늘 같은 값이다(대소문자·앞뒤 공백 무시).
 * 서비스를 지웠다가 같은 이름으로 다시 넣어도, 지운 서비스의 옛 답에서도 같은 색이 된다.
 */
export function serviceBadgeHue(name: string): number {
  let hash = 0x811c9dc5;
  for (const char of badgeKey(name)) {
    hash ^= char.codePointAt(0) ?? 0;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  // 마지막에 한 번 더 섞는다 — 그대로 나누면 비슷한 이름이 같은 색으로 몰린다.
  hash ^= hash >>> 16;
  hash = Math.imul(hash, 0x85ebca6b) >>> 0;
  hash ^= hash >>> 13;
  hash = Math.imul(hash, 0xc2b2ae35) >>> 0;
  hash = (hash ^ (hash >>> 16)) >>> 0;
  return (hash % SERVICE_BADGE_HUES) * (360 / SERVICE_BADGE_HUES);
}

/** 서비스 배지의 글자: 이름의 첫 글자(영문은 대문자). 이름이 비면 "?". */
export function serviceBadgeLetter(name: string): string {
  return (Array.from(name.normalize("NFC").trim())[0] ?? "?").toUpperCase();
}

/** 출발점의 묶음: 내 컴퓨터에서 도는 서버 / 인터넷의 서비스 / 직접 입력. */
export type ServicePresetGroup = "local" | "cloud" | "custom";

export const SERVICE_PRESET_GROUPS: readonly { key: ServicePresetGroup; readonly label: string }[] = [
  { key: "local", get label() { return t("service.group.local"); } },
  { key: "cloud", get label() { return t("service.group.cloud"); } },
  { key: "custom", get label() { return t("service.group.custom"); } },
];

/**
 * 서비스를 추가할 때 고르는 출발점. 주소만 미리 채운다(이름은 고칠 수 있다). 단가는 채우지 않는다.
 * 주소는 각 서비스의 공식 문서에서 확인한 것만 둔다 — 근거 문서와 확인한 날은 docs/SERVICES.md.
 */
/** models: 모델 목록(/models)을 주지 않는 서비스에 처음부터 넣어 둘 모델 ID(공식 문서 근거, docs/SERVICES.md). */
export const SERVICE_PRESETS: readonly { key: string; group: ServicePresetGroup; name: string; baseUrl: string; models?: readonly string[] }[] = [
  { key: "omlx", group: "local", name: "oMLX", baseUrl: "http://localhost:8000/v1" },
  { key: "ollama", group: "local", name: "Ollama", baseUrl: "http://localhost:11434/v1" },
  { key: "lmstudio", group: "local", name: "LM Studio", baseUrl: "http://localhost:1234/v1" },
  { key: "llamacpp", group: "local", name: "llama.cpp", baseUrl: "http://localhost:9931/v1" },
  { key: "vllm", group: "local", name: "vLLM", baseUrl: "http://localhost:8000/v1" },
  { key: "openrouter", group: "cloud", name: "OpenRouter", baseUrl: "https://openrouter.ai/api/v1" },
  { key: "openai", group: "cloud", name: "OpenAI", baseUrl: "https://api.openai.com/v1" },
  { key: "anthropic", group: "cloud", name: "Anthropic", baseUrl: "https://api.anthropic.com/v1" },
  { key: "gemini", group: "cloud", name: "Gemini", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai" },
  { key: "xai", group: "cloud", name: "xAI", baseUrl: "https://api.x.ai/v1" },
  { key: "deepseek", group: "cloud", name: "DeepSeek", baseUrl: "https://api.deepseek.com" },
  { key: "groq", group: "cloud", name: "Groq", baseUrl: "https://api.groq.com/openai/v1" },
  { key: "together", group: "cloud", name: "Together AI", baseUrl: "https://api.together.ai/v1" },
  { key: "fireworks", group: "cloud", name: "Fireworks AI", baseUrl: "https://api.fireworks.ai/inference/v1" },
  { key: "perplexity", group: "cloud", name: "Perplexity", baseUrl: "https://api.perplexity.ai", models: ["sonar", "sonar-pro", "sonar-reasoning-pro", "sonar-deep-research"] },
  { key: "custom", group: "custom", name: "", baseUrl: "" },
];

/** 직접 넣는 context length 의 범위(토큰). */
export const CONTEXT_LIMITS = { min: 1, max: 100_000_000, models: 200 } as const;

export const SERVICE_LIMITS = {
  maxServices: 20,
  nameChars: 40,
  maxPricePerM: 100_000,
  /** 서버가 이보다 많은 모델을 돌려주면 처음에는 모두 숨기고 고른 것만 보인다. */
  pickModelsOver: 30,
} as const;

/** 모델 목록이 이보다 길면 검색 칸을 보인다(설정의 모델 목록, 채팅의 모델 고르기). */
export const MODEL_SEARCH_OVER = 12;

/** 모델 이름·ID 에 찾는 글이 들어 있는지(대소문자 무시). 빈 글이면 모두 맞는다. */
export function matchesModelQuery(model: { id: string; label: string }, query: string): boolean {
  const q = query.trim().toLowerCase();
  return !q || model.id.toLowerCase().includes(q) || model.label.toLowerCase().includes(q);
}

/**
 * 한 번의 전송에서 고른 대상.
 * model·effort 를 비우면 그 도구에 설정된 기본값으로 실행한다(인자를 붙이지 않는다).
 * 값은 targets 응답의 models[].id / models[].efforts 에 있는 것만 받는다 — 없는 값은 400.
 */
export interface ChatTargetSelection {
  id: ChatTargetId;
  model?: string;
  /** 추론 강도. 고른 모델의 efforts 에 있는 값만. */
  effort?: string;
}

/**
 * 모델의 context length(토큰)와 그 값의 출처. 근거가 있는 값만 싣는다 — 모르면 항목 자체가 없다.
 * - run: 그 모델로 돈 마지막 실행에서 도구가 알려 준 값(Claude Code 결과의 contextWindow, Codex 세션 기록의 model_context_window)
 * - list: 도구·서비스의 모델 목록에 적혀 있는 값(Codex 모델 목록, 서비스 `/models` 응답의 항목)
 * - manual: 설정 화면에서 직접 넣은 값
 */
export type ChatContextSource = "run" | "list" | "manual";

export interface ChatModelContext {
  tokens: number;
  source: ChatContextSource;
}

export interface ChatTargetModel {
  id: string;
  /** 화면에 보여 줄 짧은 이름(예: "GPT-6.1 Terra"). */
  label: string;
  /** 이 모델에서 고를 수 있는 추론 강도. 없거나 비면 강도를 고를 수 없다. */
  efforts?: string[];
  /** 강도를 비웠을 때 도구가 쓰는 값을 알면 적는다(표시용). */
  defaultEffort?: string;
  /** 이 모델의 context length. 근거가 있을 때만. */
  context?: ChatModelContext;
  /** 서비스 목록이 무료라고 알려 준 모델(OpenRouter 의 `:free`·단가 0). */
  free?: boolean;
}

export interface ChatTargetInfo {
  id: ChatTargetId;
  label: string;
  /** false 면 고를 수 없다. 다른 대상으로 대신 보내지 않는다. */
  available: boolean;
  /** available=false 인 이유. 화면에 그대로 보여준다. */
  reason?: string;
  /** 고를 수 있는 모델. 목록을 얻지 못하면 비어 있고, 그때는 기본값으로만 실행한다. */
  models?: ChatTargetModel[];
  /** 모델을 비웠을 때 도구가 쓰는 모델 id 를 알면 적는다(표시용). */
  defaultModel?: string;
  /** models 를 얻지 못한 이유(있으면 화면에 작게 보여 준다). */
  modelsNote?: string;
  /** true 면 "기본" 없이 늘 모델 하나를 골라 보낸다(비우면 defaultModel). */
  requiresModel?: boolean;
  /** 설정에서 정한 기본 생각 수준. 생각 수준을 비우면, 보낼 모델이 이 값을 받을 때 이 값으로 보낸다. */
  defaultEffort?: string;
  /** 모델을 비우고 보낼 때(도구가 정하는 모델)의 context length. 근거가 있을 때만. */
  defaultContext?: ChatModelContext;
}

/** 설정 화면에 보이는 모델 한 줄. */
export interface ChatSettingsModel {
  id: string;
  label: string;
  efforts?: string[];
  /** 생각 수준을 정하지 않았을 때 도구가 쓰는 값(알 때만, 표시용). */
  defaultEffort?: string;
  /** tool: 도구가 알려 준 모델 / added: 직접 넣은 모델 */
  source: "tool" | "added";
  /** true 면 고르는 곳에 보이지 않는다. */
  hidden: boolean;
  /** 이 모델의 context length. 근거가 있을 때만. source 가 manual 이면 설정에서 직접 넣은 값이다. */
  context?: ChatModelContext;
  /** 서비스 목록이 무료라고 알려 준 모델. */
  free?: boolean;
}

export interface ChatToolSettingsView {
  id: ChatToolId;
  label: string;
  enabled: boolean;
  /** 켰을 때 쓸 수 있는지(설치 상태). enabled 와는 따로다. */
  available: boolean;
  reason?: string;
  modelsNote?: string;
  models: ChatSettingsModel[];
  /** 저장한 기본 모델. 없으면 도구가 정한다. */
  defaultModel?: string;
  /** 도구가 알려 준 기본 모델(표시용). */
  toolDefaultModel?: string;
  /** 기본 모델을 정하지 않았을 때(도구가 정하는 모델)의 context length. 근거가 있을 때만. */
  toolDefaultContext?: ChatModelContext;
  defaultEffort?: string;
}

/** 설정 화면에 보이는 서비스 하나. API 키는 값이 아니라 저장 여부만 싣는다. */
export interface ChatServiceSettingsView {
  id: ChatServiceId;
  name: string;
  enabled: boolean;
  /** 지금 쓰는 서버 주소. */
  baseUrl: string;
  /** env: 주소가 환경변수(MMC_OPENAI_BASE_URL)의 값이다 — 화면에서 주소를 고치거나 서비스를 지울 수 없다. */
  source: "settings" | "env";
  apiKeySaved: boolean;
  apiKeyFromEnv: boolean;
  /** 켰을 때 쓸 수 있는지(보낼 모델을 정할 수 있는지). */
  available: boolean;
  reason?: string;
  modelsNote?: string;
  /** source "tool" 은 서버가 알려 준 모델, "added" 는 직접 넣은 모델. */
  models: ChatSettingsModel[];
  /** true 면 서버가 알려 준 모델은 고른 것만 보인다(모델이 아주 많은 서비스). false 면 숨긴 것만 빠진다. */
  pickModels: boolean;
  /** 기본 모델을 정하지 않았을 때 쓰이는 서버 목록의 기본(첫 모델). 숨길 수 없다. */
  listDefaultModel?: string;
  /** 저장한 기본 모델. 없으면 목록의 첫 모델. */
  defaultModel?: string;
  /** 단가(100만 토큰당 달러). 둘 다 있을 때만 금액을 추정한다. */
  priceInputPerM?: number;
  priceOutputPerM?: number;
}

/** GET/PUT /api/chat/settings 응답. */
export interface ChatSettingsView {
  tools: ChatToolSettingsView[];
  services: ChatServiceSettingsView[];
  defaultTargets: ChatTargetId[];
  /** 지금 쓰는 언어(설정에 정한 것, 없으면 브라우저의 언어). */
  language: "ko" | "en";
  /** 화면 색: white(기본 — 밝은 화면) 또는 dark(어두운 화면). */
  theme: ChatTheme;
  /** 새 버전 확인(하루 한 번 GitHub 의 최신 릴리스를 묻는다). 기본은 켬. */
  updateCheck: boolean;
  /** 이 앱의 버전(package.json). */
  appVersion: string;
}

/** GET /api/chat/update 응답. latest 는 이 앱보다 높은 릴리스가 있을 때만 있다. */
export interface ChatUpdateInfo {
  enabled: boolean;
  current: string;
  latest?: string;
  /** 그 릴리스의 GitHub 페이지. */
  url?: string;
}

export type ChatTheme = "white" | "dark";
export const CHAT_THEMES: readonly ChatTheme[] = ["white", "dark"];

/** 구독 도구의 로그인 상태. in 로그인됨 / out 로그인 필요 / missing 설치 안 됨 / unknown 확인하지 못함. */
export type ChatLoginState = "in" | "out" | "missing" | "unknown";

/** 남은 구독 한도 한 칸. 도구가 알려 준 값만 싣는다. */
export interface ChatQuotaWindow {
  /** 한도가 모델 묶음별로 따로일 때(Agy) 그 묶음의 이름. */
  group?: string;
  /** "5h": 5시간 창, "7d": 주간 창. 그 밖의 길이는 "<분>m". */
  window: string;
  /** 남은 양(0~100). */
  remainingPct: number;
  /** 창이 초기화되는 시각(ISO). */
  resetsAt?: string;
}

/** 도구(계정) 하나의 남은 한도. at 은 그 값을 읽은 가장 늦은 시각이다. 초기화 시각이 지난 창은 싣지 않는다. */
export interface ChatQuota {
  at: string;
  windows: ChatQuotaWindow[];
}

/** 계정 하나의 로그인 상태. 계정 정보(이메일 등)는 싣지 않는다. */
export interface ChatAccountLoginView {
  /** 추가한 계정의 id. 이 컴퓨터의 로그인(터미널에서 쓰는 그 로그인)은 "". */
  id: string;
  /** 추가한 계정의 이름(쓰는 사람이 적은 이름). 이 컴퓨터의 로그인에는 없다. */
  name?: string;
  /** 지금 쓰는 계정인지. 도구마다 하나다. */
  selected: boolean;
  state: ChatLoginState;
  /** 남은 구독 한도(로그인돼 있고 근거가 있을 때만). */
  quota?: ChatQuota;
  /** 남은 한도를 도구에 묻는 중이다 — 곧 다시 물으면 새 값이 온다. */
  quotaPending?: boolean;
  /** 로그인 명령이 돌고 있을 때: 시작한 때(ms)와, 명령이 알려 준 주소(브라우저가 열리지 않았을 때 직접 여는 곳). */
  waiting?: { since: number; url?: string };
  /** 마지막 로그인·로그아웃이 실패한 이유(도구가 준 글). */
  error?: string;
}

/** 도구 하나의 로그인 상태. state·quota·waiting·error 는 지금 쓰는 계정의 것이다. */
export interface ChatToolLoginView extends Omit<ChatAccountLoginView, "id" | "name" | "selected"> {
  id: ChatToolId;
  /** 지금 쓰는 계정이 추가한 계정이면 그 이름. */
  accountName?: string;
  /** 첫 줄은 이 컴퓨터의 로그인, 그 아래는 추가한 계정들. */
  accounts: ChatAccountLoginView[];
  /** 이 도구에 계정을 추가할 수 있는지(설정 폴더를 따로 받는 도구만). */
  canAddAccount: boolean;
}

/** GET/POST /api/chat/login 응답. */
export interface ChatLoginView {
  tools: ChatToolLoginView[];
  /** 이 화면에서 로그인을 시작할 수 있는지(앱이 실행 중인 컴퓨터에서 연 화면인지). */
  canLogin: boolean;
}

export interface ChatToolSettingsPatch {
  enabled?: boolean;
  defaultModel?: string | null;
  defaultEffort?: string | null;
  addedModels?: string[];
  hiddenModels?: string[];
  /** 모델 ID → 직접 넣는 context length(토큰). null 이면 그 모델의 값을 지운다. 적지 않은 모델은 그대로 둔다. */
  modelContext?: Record<string, number | null>;
}

export interface ChatServiceSettingsPatch {
  name?: string;
  baseUrl?: string;
  apiKey?: string;
  clearApiKey?: boolean;
  enabled?: boolean;
  defaultModel?: string | null;
  addedModels?: string[];
  hiddenModels?: string[];
  /** picked: 서버가 알려 준 모델 가운데 shownModels 만 보인다. all: hiddenModels 만 뺀다. */
  modelMode?: "all" | "picked";
  shownModels?: string[];
  /** 단가는 입력·출력을 함께 넣거나 함께 지운다(null). */
  priceInputPerM?: number | null;
  priceOutputPerM?: number | null;
  /** 모델 ID → 직접 넣는 context length(토큰). null 이면 그 모델의 값을 지운다. 적지 않은 모델은 그대로 둔다. */
  modelContext?: Record<string, number | null>;
}

/** PUT /api/chat/settings 요청. 바꿀 항목만 싣는다. null 은 "지움". */
export interface ChatSettingsPatch {
  tools?: Partial<Record<ChatToolId, ChatToolSettingsPatch>>;
  /** 서비스 id → 바꿀 항목. null 이면 그 서비스를 지운다. */
  services?: Record<string, ChatServiceSettingsPatch | null>;
  /** 새 서비스. id 는 서버가 붙이고 응답의 createdServiceId 로 알려 준다. */
  addService?: { name: string; baseUrl: string; apiKey?: string; addedModels?: string[] };
  defaultTargets?: ChatTargetId[] | null;
  /** 화면 언어. null 이면 정한 것을 지운다(브라우저의 언어를 따른다). */
  language?: "ko" | "en" | null;
  /** 화면 색. null 이면 기본(white). */
  theme?: ChatTheme | null;
  /** 새 버전 확인을 켜고 끈다. */
  updateCheck?: boolean;
}

/** POST /api/chat/settings/check 응답. 저장된 서비스 설정으로 모델 목록을 읽어 본 결과. */
export type ChatServiceCheckResult =
  | { ok: true; modelCount: number; models: string[] }
  /** noModelList: 서버는 답했지만 모델 목록(`/models`)을 주지 않는다 — 모델 ID 를 직접 넣으면 쓸 수 있다. */
  | { ok: false; error: string; noModelList?: boolean };

/** 질문에 붙인 사진·파일. 서버가 저장하고, 각 도구에는 저장된 파일 경로로 넘긴다. */
export interface ChatAttachment {
  id: string;
  kind: "image" | "file";
  name: string;
  mime: string;
  size: number;
  /** 화면에서 보여 주거나 내려받는 주소(같은 출처). */
  url: string;
}

/** chat: 보통 대화 / meeting: 회의실(모델들이 차례로 발언한다). */
export type ChatConversationKind = "chat" | "meeting";

export interface ChatConversationSummary {
  id: string;
  /** 없으면 "chat" 으로 본다(옛 응답). */
  kind?: ChatConversationKind;
  title: string;
  createdAt: string;
  updatedAt: string;
  archived: boolean;
  /** 즐겨찾기 — 목록 맨 위에 고정한다. */
  pinned?: boolean;
  /** 진행 중인 실행이 하나라도 있는지. 회의가 진행 상태(다음 발언을 곧 시작)여도 true. */
  running: boolean;
  /** 이 대화에서 답(종합 포함)을 한 대상. 처음 참여한 순서. */
  participants: ChatTargetId[];
  /** participants 가운데 서비스의 이름(그때 기록에 남긴 글). 서비스를 지운 뒤에도 이 이름으로 보인다. */
  participantLabels?: Record<string, string>;
  /** 자동 회의가 결론을 내고 끝났다(목록에서 알아보게). 그 뒤 글을 보내 다시 도는 동안에는 running 이 함께 온다. */
  concluded?: boolean;
}

export interface ChatTurn {
  id: string;
  conversationId: string;
  /** 대화 안에서 1부터 늘어나는 순번. */
  seq: number;
  text: string;
  targets: ChatTargetSelection[];
  attachments: ChatAttachment[];
  createdAt: string;
}

// ── 회의실 ───────────────────────────────────────────────────────────

/** 회의의 한 자리. 같은 대상(모델)이 역할을 달리해 여러 자리에 앉을 수 있다. */
export interface MeetingSeat {
  /** 회의 안에서의 자리 id. 참석자는 "s1","s2"…, 모델 간사는 "f", 참석하지 않고 작성만 맡은 모델은 "w"(ChatMeeting.writer). */
  id: string;
  target: ChatTargetId;
  /** target 이 서비스일 때 그 서비스의 이름(자리를 만들 때의 글). */
  targetLabel?: string;
  model?: string;
  effort?: string;
  /** 발언록과 화면에 쓰는 이름. 비워 보내면 서버가 채운다("Codex", 같은 대상이 둘이면 "Codex 2"). */
  name: string;
  /** 맡은 역할·관점(자유 글). 없을 수 있다. */
  role?: string;
  /** 쉬는 자리. true 면 차례를 건너뛴다(자리와 지난 발언은 남는다). 방 안에서 "seat" 조작으로 켜고 끈다. */
  off?: boolean;
}

/** 보낼 때의 자리. id 는 서버가 붙인다. */
/** Relay draft when a meeting is handed off (relayPlan.ts). It fills the relay setup screen; the user edits it and starts. */
export interface RelayPlanResponse {
  steps: { target: ChatTargetId; role: string }[];
  /** Draft first message (task) — task + meeting conclusion for reference. */
  lead: string;
  /** model: a configured service drafted it. rule: split from the meeting text by rule. */
  by: "model" | "rule";
  model?: string;
  /** One line saying how it was made, shown as is. */
  note: string;
  sourceConversationId: string;
}

export interface MeetingSeatInput {
  target: ChatTargetId;
  model?: string;
  effort?: string;
  name?: string;
  role?: string;
}

/**
 * 간사.
 * none: 없음 — 정한 바퀴를 끝까지 돈다.
 * user: 사용자 — 바퀴가 끝날 때마다 멈추고 기다린다(발언을 보내거나 "다음 바퀴").
 * seat: 모델 — 바퀴가 끝날 때마다 정리와 다음 쟁점을 말하고, 마지막 바퀴 뒤에 결론을 쓴다.
 */
export type MeetingFacilitator = { type: "none" } | { type: "user" } | { type: "seat"; seat: MeetingSeat };
export type MeetingFacilitatorInput = { type: "none" } | { type: "user" } | { type: "seat"; seat: MeetingSeatInput };

/** speak: 참석자 발언 / facilitate: 간사의 바퀴 정리 / conclude: 결론 / open: 자동 회의에서 간사가 회의를 여는 말(쟁점과 첫 바퀴의 방식). */
export type MeetingPart = "speak" | "facilitate" | "conclude" | "open";

/** 한 차례(바퀴)의 발언 방식. sequential: 앉은 순서대로 앞 발언을 읽고 말한다 / parallel: 켜진 자리가 한꺼번에 답한다(서로의 이번 답은 못 본다). */
export type MeetingSpeak = "parallel" | "sequential";

/** 자동 회의: 모델 간사가 목표와 규칙에 따라 바퀴마다 다음을 정하고(계속·결론) 끝까지 이끈다. */
export interface MeetingAuto {
  workers?: MeetingSeat[];
  changes?: string[];
  execute?: boolean;
  /** 이 회의가 내야 할 결론(한두 줄). */
  goal: string;
  /** 회의 규칙(자유 글). */
  rules?: string;
  /** 참석자 바퀴의 상한(1 ~ MEETING_LIMITS.autoMaxRounds). 닿으면 간사가 결론을 쓴다. 서버가 지킨다. */
  maxRounds: number;
  /** 이전 지시까지 사용한 바퀴 수. 발언의 고유 번호를 유지하면서 새 지시마다 상한을 다시 센다. */
  offset?: number;
  /** 단독 지시를 받을 자리. 진행 중 다른 자리를 켜도 같은 일을 넘기지 않는다. */
  direct?: string;
  /** 간사가 자동으로 진행 중인지. */
  on: boolean;
  /** 결론이 났을 때: 참석자가 돈 바퀴 수. */
  ended?: { rounds: number };
  /** 간사가 정한 이번(다음) 바퀴. speakers 는 자리 id(말할 순서), 없으면 켜진 자리 전부. */
  next?: { mode: MeetingSpeak; speakers?: string[]; issue?: string };
}

/** 회의를 만들 때의 자동 회의 설정. 간사가 모델 자리(facilitator.type "seat")일 때만 받는다. */
export interface MeetingAutoInput {
  workers?: MeetingSeatInput[];
  execute?: boolean;
  goal: string;
  rules?: string;
  /** 없으면 MEETING_LIMITS.autoDefaultRounds. */
  maxRounds?: number;
}

/**
 * running: 진행 중(발언 중이거나 다음 발언을 곧 시작) / waiting: 사용자(간사)를 기다림 /
 * done: 정한 바퀴를 다 돌았음 / stopped: 멈춤 / error: 발언 하나가 실패해 멈춤 /
 * ready: 방은 열렸고 주제(과제)를 아직 받지 않았다. 발언이 없고 next 도 없다. 첫 remark 가 주제가 되며 그때 시작한다.
 */
export type MeetingState = "ready" | "running" | "waiting" | "done" | "stopped" | "error";

/**
 * meeting: 회의(의견을 나눈다, 바퀴를 돈다).
 * pipeline: 단계 진행(자리 순서가 곧 단계다. 각 단계의 결과를 서버가 다음 단계 요청문에 그대로 넣는다. 간사 없음, 한 번 돈다).
 */
export type MeetingMode = "meeting" | "pipeline";

/** 작성 맡기기에서 만들 것. minutes: 화면에 쓰는 회의록(결론 정리) / docx·xlsx·pptx: 작업 폴더에 만드는 파일(명령줄 도구만 만든다 — 모델 서비스에는 회의록만 맡긴다). */
export type MeetingOutput = "minutes" | "docx" | "xlsx" | "pptx";
export const MEETING_OUTPUTS: readonly MeetingOutput[] = ["minutes", "docx", "xlsx", "pptx"];

/**
 * 이 회의의 작성자. 마지막으로 고른 값이 남아 다음에 기본으로 선택되고, 자동 회의에서는 결론도 이 작성자가 쓴다(없으면 간사).
 * 회의에 없는 모델을 고르면 자리를 늘리지 않고 seat(id "w")에만 둔다. 다른 자리로 바꿔도 seat 은 남는다 — 지난 발언의 이름·토큰을 잇기 위해.
 */
export interface MeetingWriter {
  seatId: string;
  seat?: MeetingSeat;
}

export interface TeamRelay {
  phase: "plan" | "work" | "review" | "done" | "reassign";
  recovery?: { from: string; reason: string; partial?: string; files: string[] };
  correction?: string;
  decision: string;
  steps: { seatId: string; name: string; task: string; produce: boolean; runId?: string; written?: string[] }[];
  index: number;
  feedback?: string;
  evidence?: string;
  files?: string[];
}

export interface ChatMeeting {
  team?: TeamRelay;
  revisionTurns?: number[];
  replacing?: boolean;
  waitingTurns?: number[];
  /** 없으면 meeting. */
  mode?: MeetingMode;
  /** pipeline 에서 단계들이 함께 쓰는 작업 폴더(절대 경로). */
  workDir?: string;
  topic: string;
  seats: MeetingSeat[];
  /** 단계 번호를 저장하지 않았던 기존 실행의 번호. 단계 삽입 전에 기록한다. */
  stepNumbers?: Record<string, number>;
  facilitator: MeetingFacilitator;
  /**
   * 열린 회의(채팅처럼 쓴다): 사용자 글 한 번에 켜진 참석자가 한 번씩 답하고 사용자 차례(done)로 돌아온다.
   * 바퀴 수를 미리 정하지 않으며 한도도 없다. rounds·round 는 "몇 번째 차례인지"일 뿐이다.
   * 만들 때 rounds 와 facilitator 를 모두 비우면 열린 회의다(화면은 항상 그렇게 만든다).
   */
  open?: boolean;
  /** 계획한 바퀴 수. "more"·발언으로 늘어날 수 있다. */
  rounds: number;
  /** 지금 돌고 있는(또는 마지막으로 돈) 바퀴. 1부터. */
  round: number;
  state: MeetingState;
  /** 다음 차례(진행 중이면 지금 말하는 자리). done 이면 없다. */
  next?: { round: number; seatId: string; part: MeetingPart; /** 맡긴 작성이면 만들고 있는 것. */ outputs?: MeetingOutput[] };
  /** 다음에 시작하는 차례의 발언 방식. 없으면 sequential(차례로). "speak" 조작이나 글을 보낼 때의 speak 로 바꾼다. */
  speak?: MeetingSpeak;
  /**
   * 동시 차례가 도는 중일 때만: 지금 답하고 있는 자리 id(자리 순서). 이때 next 는 그 가운데 맨 앞 자리다.
   * spoken 은 이번 차례에 답을 마친 자리, failed 는 이번 차례에 실패하거나 끊긴 자리다(나머지가 끝나면 회의가 멈춘다).
   */
  speaking?: string[];
  spoken?: string[];
  failed?: string[];
  /** 자동 회의일 때만. */
  auto?: MeetingAuto;
  /** 작성자를 고른 적이 있을 때만. */
  writer?: MeetingWriter;
  /** stopped·error 의 사유 등 화면에 그대로 보여 줄 한 줄. */
  note?: string;
}

/** 회의 발언인 실행에만 붙는다. */
export interface ChatRunMeta {
  phase?: TeamRelay["phase"];
  seatId: string;
  seatName: string;
  /** 릴레이 실행을 시작한 당시의 단계 번호. */
  stepNumber?: number;
  role?: string;
  round: number;
  part: MeetingPart;
  /** 동시 차례의 발언이면 true. 같은 차례의 다른 발언을 보지 못하고 답했다. */
  parallel?: boolean;
  /** 동시 차례에서 이 발언이 놓이는 자리 순서(0부터). 발언록은 끝난 순서가 아니라 이 순서로 적는다. */
  slot?: number;
  /** 자동 회의에서 간사가 답 끝에 결정 덩어리를 붙이는 발언(열기·정리). 화면은 덩어리 대신 한 줄("다음: …")을 보인다. */
  auto?: boolean;
  /** 작성을 맡긴 발언(part "conclude")에서 만들 것과 추가 지시. outputs 가 없으면 회의록이다(옛 결론 정리). */
  outputs?: MeetingOutput[];
  note?: string;
  /** 이 발언 동안 작업 폴더에 새로 생기거나 바뀐 자료. 끝난 뒤에 붙는다(없으면 칸도 없다). 동시 차례의 규칙은 workFiles.ts filesOfRun. */
  files?: ChatWorkFile[];
}

/** 작업 폴더의 자료 하나. */
export interface ChatWorkFile {
  /** 작업 폴더에서 본 상대 경로(내려받기의 path). */
  path: string;
  name: string;
  size: number;
  /** 바뀐 때(밀리초). */
  mtime: number;
  /** 동시 차례에서 어느 답도 이름을 적지 않아 마지막에 끝난 답에 붙인 파일. 그 답이 만들었다는 뜻이 아니다. */
  shared?: boolean;
}

/** GET /api/chat/conversations/{id}/files 의 응답(path 를 주면 그 파일을 내려받는다). 회의가 아닌 대화는 빈 목록. */
export interface ConversationFilesResponse {
  files: ChatWorkFile[];
  /** 한도를 넘어 다 싣지 못했다. */
  more: boolean;
  /** 대화를 지워도 자료가 남는지. 회의는 남고 단계 진행은 함께 지워진다. */
  keptOnDelete: boolean;
}

export const MEETING_LIMITS = {
  minSeats: 2,
  maxSeats: 10,
  maxRounds: 10,
  maxNameChars: 20,
  maxRoleChars: 300,
  /** 자동 회의: 참석자 바퀴 상한의 범위와 기본값, 목표·규칙 글자 수. */
  autoMaxRounds: 12,
  autoDefaultRounds: 5,
  maxGoalChars: 300,
  maxRulesChars: 2000,
  /** 작성 맡기기의 추가 지시 글자 수. */
  maxWriteNoteChars: 1000,
} as const;

export interface CreateMeetingRequest {
  /** 없으면 meeting. pipeline 이면 seats 가 단계 순서이고 자리마다 role(맡을 일)이 있어야 한다. rounds·facilitator 는 무시한다(1바퀴, 간사 없음). */
  mode?: MeetingMode;
  /**
   * 주제. 회의실 대화의 첫 질문이 된다. pipeline 에서는 맡길 과제.
   * 비우면 방만 연다(state "ready", turn 없음) — 방에 들어가 채팅하듯 첫 글을 보내면(remark) 그 글이 주제가 되어 시작한다.
   */
  topic?: string;
  seats: MeetingSeatInput[];
  /** 비우면 없음. */
  facilitator?: MeetingFacilitatorInput;
  /** 1 ~ MEETING_LIMITS.maxRounds. facilitator 와 함께 비우면 열린 회의(ChatMeeting.open)다. */
  rounds?: number;
  /**
   * 자동 회의. facilitator 가 모델 자리일 때만 된다(아니면 400). rounds 는 무시한다 — auto.maxRounds 가 상한이다.
   * 주제(첫 글)를 받으면 간사가 먼저 열고, 바퀴마다 간사가 다음(계속·결론)을 정해 결론까지 혼자 돈다.
   */
  auto?: MeetingAutoInput;
  /** 처음 차례의 발언 방식. 없으면 sequential. pipeline 은 무시한다. */
  speak?: MeetingSpeak;
  clientRequestId: string;
  attachmentIds?: string[];
}

export interface CreateMeetingResponse {
  conversation: ChatConversationSummary;
  /** 주제 없이 방만 열었으면 없다. */
  turn?: ChatTurn;
  meeting: ChatMeeting;
  lastEventId: number;
}

/**
 * 회의 조작. POST /api/chat/conversations/{id}/meeting
 * stop: 지금 발언을 중단하고 멈춘다(받은 부분 답은 남는다).
 * resume: stopped·error 에서 멈춘 차례부터 다시.
 * next: waiting(사용자 간사)에서 발언 없이 다음 바퀴.
 * more: rounds(기본 1)만큼 바퀴를 더하고 이어 간다(done·waiting·stopped·error). 열린 회의·단계 진행은 합계 한도가 없다.
 * remark: 사용자 발언. 발언록에 질문으로 남고 그 뒤 발언자들이 읽는다.
 *   에이전트 회의가 진행 중이 아니면 새 지시의 바퀴를 처음부터 센다. facilitatorOnly는 그 지시 한 건에만 적용한다.
 *   running 이면 진행은 그대로, waiting 이면 다음 바퀴 시작, stopped·error 면 이어 가기,
 *   done 이면 rounds(기본 1)만큼 바퀴를 더해 이어 간다.
 * conclude: 작성을 맡긴다(진행 중이면 409). 누가: seatId(참석자·쉬는 자리·간사 "f"·앞서 고른 회의 밖 모델 "w") 또는 writer(회의에 없는 도구·모델).
 *   무엇을: outputs(비우면 회의록). note 는 추가 지시. 고른 작성자는 meeting.writer 로 남는다. 쉬는 자리를 골라도 쉼은 그대로다.
 *   워드·엑셀·PPT 는 명령줄 도구인 작성자만 만든다 — 모델 서비스를 고르고 파일을 고르면 400.
 * writer: 작성자만 정해 둔다(시작하지 않는다). 어느 상태에서나 되고, 자동 회의의 결론은 이 작성자가 쓴다. 단계 진행은 400.
 * seat: 자리를 켜고 끈다(active false = 쉼). 어느 상태에서나 되고, 지금 말하는 발언은 끝까지 간다. 다음 차례부터 건너뛴다.
 *   에이전트 회의에서는 간사(f)까지 모두 쉴 수 있다. 전원 쉼 상태에서는 새 지시를 받지 않는다.
 *   그 밖의 방에서는 한 자리 이상 켜 두어야 한다.
 * reorder: 참석자가 앉은 순서를 바꾼다. seatIds 는 참석자 자리 전부(간사 자리 제외)를 새 순서로 적는다 — 지금 자리와 다르면 400.
 *   어느 상태에서나 된다. 진행 중이면 지금 발언은 끝까지 가고, 이번 바퀴에 아직 말하지 않은 켜진 자리가 새 순서로 이어진다.
 *   이미 말한 자리는 이번 바퀴에 다시 말하지 않는다. 지난 발언록은 그대로다. 단계 진행에서는 400(단계 순서는 바꾸지 않는다).
 * seatModel: seatId 자리의 대상·모델·강도를 바꾼다(간사 자리 "f", 단계 자리도). target 을 비우면 지금 대상 그대로,
 *   model·effort 를 비우면 그 대상의 기본값. 회의를 만들 때와 같은 확인을 거친다(꺼 둔 도구·지운 서비스·없는 모델은 400).
 *   어느 상태에서나 된다. 지금 발언은 시작할 때의 설정으로 끝나고, 그 자리의 다음 발언부터 새 설정을 쓴다.
 *   실패해 멈춘(error) 자리를 바꾸고 resume 하면 그 차례를 새 설정으로 다시 한다. 지난 발언의 도구·모델 표시는 그대로다.
 *   대상이 바뀌면 자동으로 붙은 자리 이름("Codex", "Codex 2")만 새 대상 이름으로 바뀐다(겹치면 번호). 직접 적은 이름·역할은 그대로다.
 * speak: 발언 방식을 바꾼다(parallel 동시에 / sequential 차례로). 어느 상태에서나 되고, 다음에 시작하는 차례부터 적용한다 — 지금 도는 차례는 그대로 끝난다.
 *   단계 진행(pipeline)은 400. 자동 회의가 도는 중에는 간사가 바퀴마다 방식을 정하므로 409(more 도 409). remark 에 speak 를 함께 실으면 그 글로 시작하는 차례가 그 방식으로 돈다(보낼 때 화면에 보이던 방식).
 * 동시 차례: 시작할 때 켜진 자리가 한꺼번에 답한다(그때 쉬던 자리는 그 차례를 건너뛴다). stop 은 도는 답을 모두 멈춘다.
 *   일부 자리만 실패하면 나머지는 끝까지 가고 차례가 끝난 뒤 error 로 멈춘다 — resume 은 실패하거나 멈춘 자리만 다시 돌린다.
 */
export type MeetingWriterInput = { seatId: string; writer?: undefined } | { writer: { target: ChatTargetId; model?: string; effort?: string }; seatId?: undefined };

export type MeetingActionRequest =
  | { action: "stop" }
  | { action: "resume" }
  | { action: "next" }
  | { action: "more"; rounds?: number }
  | { action: "remark"; interrupt?: boolean; facilitatorOnly?: boolean; text: string; clientRequestId: string; rounds?: number; attachmentIds?: string[]; speak?: MeetingSpeak }
  | { action: "speak"; mode: MeetingSpeak }
  | ({ action: "conclude"; outputs?: MeetingOutput[]; note?: string } & MeetingWriterInput)
  | ({ action: "writer" } & MeetingWriterInput)
  | { action: "seat"; seatId: string; active: boolean }
  | { action: "reorder"; seatIds: string[] }
  | { action: "seatModel"; seatId: string; target?: ChatTargetId; model?: string; effort?: string }
  | { action: "removeSeat"; seatId: string }
  | { action: "addStep"; target: ChatTargetId; model?: string; effort?: string; role: string; index: number }
  | { action: "addSeat"; target: ChatTargetId; model?: string; effort?: string };

export interface MeetingActionResponse {
  meeting: ChatMeeting;
  /** remark 일 때 만들어진 질문. */
  turn?: ChatTurn;
  lastEventId: number;
}

export type ChatRunKind = "answer" | "synthesis";
export type ChatRunStatus = "running" | "done" | "error" | "interrupted";

/** 이 실행에 앞 대화를 어떻게 붙여 보냈는지. 화면에 사실대로 표시한다. */
export interface ChatCarryInfo {
  /** none: 붙인 것 없음 / verbatim: 원문 그대로 / summarized: 로컬 모델 요약 / truncated: 앞부분만 남김 */
  mode: "none" | "verbatim" | "summarized" | "truncated";
  /** 붙인 앞 질문 수. */
  turns: number;
  /** 붙인 글자 수. */
  chars: number;
}

/** 서비스(글만 받는 서버)에 자료를 전한 결과. 이름은 화면에 그대로 보인다. */
export interface ChatRunDelivery {
  /** 내용을 전하지 못한 자료(사진, 글로 읽히지 않는 파일, 분량 한도로 빠진 파일). */
  undelivered?: string[];
  /** 앞부분만 잘라 전한 자료. */
  truncated?: string[];
}

export interface ChatRunStep {
  at: string;
  text: string;
}

/**
 * 구독 한도 사용률 한 칸. 도구가 알려 준 값 그대로다(Claude Code: rate_limit_event, Codex: 세션 기록의 rate_limits,
 * Agy: 실행 뒤에 물은 `agy usage --json`). 같은 계정을 다른 곳에서도 쓰므로 변화량이 이 실행만의 몫은 아니다.
 * 저장은 "쓴 양"으로 하고 화면에는 모두 "남은 양"(100 − usedPct)으로 보인다.
 */
export interface ChatUsageLimit {
  /** 한도가 모델 묶음별로 따로일 때(Agy: "Gemini", "Claude · GPT") 그 묶음의 이름. */
  group?: string;
  /** "5h": 5시간 창, "7d": 주간 창. 그 밖의 길이는 "<분>m". */
  window: string;
  /** 이 실행에서 마지막으로 본 사용률(0~100). */
  usedPct: number;
  /** 이 실행에서 처음 본 사용률. 한 번만 봤으면 없다. */
  startPct?: number;
  /** 창이 초기화되는 시각(ISO). */
  resetsAt?: string;
}

/** 도구가 실제로 알려 준 값만 채운다. 모르는 값은 비운다(0 으로 쓰지 않는다). */
export interface ChatRunUsage {
  inputTokens?: number;
  outputTokens?: number;
  /** 도구가 따로 알려 준 생각(추론) 토큰. 출력 토큰의 내역으로 오는 값이라 출력에 더하지 않는다. */
  thinkingTokens?: number;
  /**
   * 도구가 알려 준 비용(달러). Claude Code 는 구독으로 써도 API 정가로 셈한 값을 준다 —
   * limits 가 함께 있으면 실제 청구액이 아니라 정가 환산이다.
   */
  costUsd?: number;
  /** true 면 costUsd 는 도구가 준 값이 아니라 서버가 토큰 수에 공개 단가를 곱해 셈한 값이다(단가를 모르는 모델은 셈하지 않는다). */
  costEstimated?: boolean;
  /** "service": costUsd 는 설정 화면에 넣은 그 서비스의 단가로 셈한 추정값이다(costEstimated 도 true). */
  costBasis?: "service";
  /** 입력 토큰 가운데 캐시에서 읽은 몫(도구가 알려 줄 때만). inputTokens 에 이미 들어 있다. */
  cachedInputTokens?: number;
  /** 구독 한도 사용률. 있으면 이 도구는 구독으로 돈 것이다. */
  limits?: ChatUsageLimit[];
  /** 도구가 알려 준 구독 요금제 이름(예: Codex "prolite"). */
  plan?: string;
  /** 이 실행에서 도구가 알려 준, 답한 모델의 context length(토큰). Claude Code 와 Codex 만 알려 준다. */
  contextWindow?: number;
  /** 보이는 답 글이 처음 나온 시각(생각이 끝난 뒤다). */
  firstOutputAt?: string;
  /** true 면 서비스가 생각 조각을 흘려 줬지만 생각 토큰 수는 알려 주지 않았다 — 답 글의 토큰 수를 알 수 없어 속도를 셈하지 않는다. */
  thinkingUncounted?: boolean;
  /**
   * 답 글의 속도: (출력 토큰 − 생각 토큰) ÷ (끝난 시각 − 첫 글이 나온 시각). 분자와 분모 모두 보이는 글이 나온 구간이다.
   * 하나라도 모르면 비운다.
   */
  tokensPerSec?: number;
}

export interface ChatRun {
  id: string;
  conversationId: string;
  turnId: string;
  target: ChatTargetId;
  /** target 이 서비스일 때 그 서비스의 이름(보낼 때의 글). 서비스를 지운 뒤에도 이 이름으로 보인다. */
  targetLabel?: string;
  /** 고른 모델. 비어 있으면 도구 기본값으로 실행한 것. */
  model?: string;
  effort?: string;
  /** 도구가 응답에서 알려 준 실제 모델 이름(있을 때만). */
  servedModel?: string;
  kind: ChatRunKind;
  status: ChatRunStatus;
  /** 지금까지 받은 답. 진행 중이면 부분, 끝났으면 최종. */
  text: string;
  /** 진행 중 한 줄 상태(예: "웹 검색 중"). 끝나면 비운다. */
  statusText?: string;
  /** 접어 두는 작업 상세(도구 사용 등). 최근 것만 bounded. */
  steps: ChatRunStep[];
  errorText?: string;
  carry: ChatCarryInfo;
  /** 서비스로 보낸 실행에서, 이 질문에 붙인 자료를 어떻게 전했는지. 모두 그대로 전했으면 없다. */
  delivery?: ChatRunDelivery;
  usage?: ChatRunUsage;
  /** 회의 발언이면 자리·바퀴 정보. */
  meta?: ChatRunMeta;
  /** 추가한 구독 계정으로 보낸 실행이면 그 계정의 이름(쓰는 사람이 적은 이름). 이 컴퓨터의 로그인이면 없다. */
  accountName?: string;
  startedAt: string;
  finishedAt?: string;
}

/**
 * 순번이 붙은 기록. id 는 대화와 무관하게 단조 증가한다.
 * 화면은 마지막으로 반영한 id 보다 큰 것만 반영한다 — 끊겨도 빠지거나 겹치지 않는 근거.
 */
export type ChatEvent =
  | { id: number; at: string; type: "turn.created"; turn: ChatTurn; runs: ChatRun[] }
  | { id: number; at: string; type: "run.started"; run: ChatRun }
  | { id: number; at: string; type: "run.status"; runId: string; text: string; step?: boolean }
  /** 답 뒤에 이어 붙인다. */
  | { id: number; at: string; type: "run.delta"; runId: string; text: string }
  /** 지금까지의 답을 통째로 바꾼다(부분 답을 통으로 받는 대상). */
  | { id: number; at: string; type: "run.replace"; runId: string; text: string }
  | { id: number; at: string; type: "run.finished"; run: ChatRun }
  /** 회의 상태가 바뀌었다(바퀴·차례·멈춤·끝). */
  | { id: number; at: string; type: "meeting.updated"; meeting: ChatMeeting };

export interface ChatSnapshot {
  conversation: ChatConversationSummary;
  turns: ChatTurn[];
  runs: ChatRun[];
  /** 회의실 대화일 때만. */
  meeting?: ChatMeeting;
  /** 이 스냅샷에 이미 반영된 마지막 기록 id. 이후 기록은 events?after= 로 읽는다. */
  lastEventId: number;
}

export interface ChatEventsResponse {
  events: ChatEvent[];
  lastEventId: number;
  running: boolean;
}

export interface SendTurnRequest {
  text: string;
  targets: ChatTargetSelection[];
  /** 같은 값으로 다시 보내면 새로 만들지 않고 처음 결과를 돌려준다(재전송 중복 방지). */
  clientRequestId: string;
  /** uploads 로 먼저 올린 첨부의 id. */
  attachmentIds?: string[];
  /**
   * 중간 개입. true 면 고른 대상 가운데 이 대화에서 실행 중인 것을 먼저 중단(부분 답 보존)하고 이 질문을 보낸다.
   * false·생략이면 실행 중인 대상이 있을 때 409(busyTargets)로 거절한다.
   */
  interrupt?: boolean;
}

export interface UploadResponse {
  attachment: ChatAttachment;
}

export interface SendTurnResponse {
  turn: ChatTurn;
  runs: ChatRun[];
  lastEventId: number;
}

export interface SynthesizeRequest {
  target: ChatTargetSelection;
  clientRequestId: string;
}

export const CHAT_LIMITS = {
  /** 사용자 입력 한 건의 최대 글자 수. */
  maxTextChars: 20_000,
  /** 질문 하나에 함께 답할 수 있는 자리 수(서비스는 모델마다 한 자리). */
  maxTurnTargets: 12,
  /** 앞 대화를 원문 그대로 붙이는 한도. 넘으면 요약하거나 앞부분만 남긴다. */
  carryVerbatimChars: 12_000,
  /** 한 실행에 보내는 전체 프롬프트 상한. */
  maxPromptChars: 60_000,
  /** 실행 하나에 보관하는 작업 상세 줄 수. */
  maxSteps: 40,
  /** 질문 하나에 붙일 수 있는 첨부 수. */
  maxAttachments: 5,
  maxImageBytes: 10 * 1024 * 1024,
  maxFileBytes: 20 * 1024 * 1024,
  /** 서비스에 글 파일의 내용을 붙여 보낼 때 파일 하나에서 넣는 글자 수. 넘으면 앞부분만 넣고 잘랐다고 적는다. */
  serviceFileChars: 20_000,
  /** 한 요청에 붙여 보내는 글 파일 내용의 합계 글자 수. */
  serviceFilesTotalChars: 40_000,
} as const;

export const CHAT_IMAGE_MIMES: readonly string[] = ["image/png", "image/jpeg", "image/webp", "image/gif"];
/** 글로 읽히는 파일. 서비스에는 이 파일들의 내용을 요청문에 붙여 보낸다. */
export const CHAT_TEXT_EXTENSIONS: readonly string[] = [
  ".txt", ".md", ".csv", ".tsv", ".json", ".jsonl", ".log", ".yaml", ".yml", ".toml", ".ini", ".xml", ".html", ".css",
  ".js", ".jsx", ".mjs", ".ts", ".tsx", ".py", ".rb", ".go", ".rs", ".java", ".kt", ".swift", ".c", ".h", ".cpp", ".cs", ".php", ".sql",
];
export const CHAT_FILE_EXTENSIONS: readonly string[] = [".pdf", ".doc", ".docx", ".xls", ".xlsx", ".ppt", ".pptx", ...CHAT_TEXT_EXTENSIONS];
/** 올릴 수 있는 파일을 한 줄로 알릴 때 쓰는 글(확장자를 다 늘어놓지 않는다). */

/** 실행 중인 답 하나가 지금 하는 일. 정리 중(compacting)은 도구가 그렇게 알린 때만이다. */
export type ChatRunPhase = "thinking" | "working" | "compacting";

/** GET /api/chat/status 의 한 줄: 앱 전체에서 실행 중인 답 하나. */
export interface ChatAppStatusRun {
  runId: string;
  conversationId: string;
  /** 대화 제목. */
  title: string;
  target: ChatTargetId;
  /** 답하는 쪽의 이름(회의면 자리 이름). */
  label: string;
  /** target 이 서비스일 때 그 서비스의 이름(보낼 때의 글). 배지는 이 이름으로 그린다. */
  targetLabel?: string;
  phase: ChatRunPhase;
  startedAt: string;
}

/** GET /api/chat/status 응답. */
export interface ChatAppStatus {
  running: ChatAppStatusRun[];
}
