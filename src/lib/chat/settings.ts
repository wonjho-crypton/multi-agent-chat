import fs from "node:fs";
import path from "node:path";
import { normalizeBaseUrl, type LocalConfig } from "./openaiCompat.ts";
import { mmcHome } from "./paths.ts";
import { CHAT_TARGET_IDS, type ChatTargetId, type ChatTargetInfo, type ChatTargetModel } from "./types.ts";

/**
 * 설정 화면에서 저장하는 값. `<MMC_HOME>/settings.json`(권한 0600) 한 파일에 둔다.
 * 환경변수는 기본값이고, 이 파일에 저장한 값이 우선한다.
 * API 키는 이 파일에만 있다 — 화면·API 응답·로그에는 값으로 내보내지 않는다.
 */

export class SettingsError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export interface ToolSettings {
  /** false 면 고르는 곳에 나오지 않고 보낼 수도 없다. */
  enabled: boolean;
  /** 모델을 고르지 않았을 때 보낼 모델. 없으면 도구가 정한다. */
  defaultModel?: string;
  /** 생각 수준을 고르지 않았을 때 보낼 값. 그 모델에서 쓸 수 있을 때만 적용한다. */
  defaultEffort?: string;
  /** 직접 넣은 모델 ID. 고르는 곳에 함께 보인다. */
  addedModels: string[];
  /** 도구가 알려 준 목록에서 숨길 모델 ID. */
  hiddenModels: string[];
}

export interface Settings {
  tools: Record<ChatTargetId, ToolSettings>;
  local: { baseUrl?: string; apiKey?: string };
  /** 새 대화에서 처음 골라져 있을 도구. 비면 마지막으로 고른 도구를 쓴다. */
  defaultTargets: ChatTargetId[];
}

export const SETTINGS_LIMITS = { modelIdChars: 200, addedModels: 50, hiddenModels: 200, urlChars: 500, keyChars: 500 } as const;

const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/@+\-[\]]*$/;
const EFFORT = /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/;
const KEY = /^[\x21-\x7e]+$/;

export function settingsPath(): string {
  return path.join(mmcHome(), "settings.json");
}

function emptyTool(): ToolSettings {
  return { enabled: true, addedModels: [], hiddenModels: [] };
}

export function emptySettings(): Settings {
  return {
    tools: Object.fromEntries(CHAT_TARGET_IDS.map((id) => [id, emptyTool()])) as Record<ChatTargetId, ToolSettings>,
    local: {},
    defaultTargets: [],
  };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function isTargetId(value: unknown): value is ChatTargetId {
  return typeof value === "string" && (CHAT_TARGET_IDS as readonly string[]).includes(value);
}

function onlyKeys(value: Record<string, unknown>, allowed: readonly string[], where: string) {
  const unknown = Object.keys(value).find((key) => !allowed.includes(key));
  if (unknown) throw new SettingsError(400, `${where}: 모르는 항목입니다 (${unknown.slice(0, 40)}).`);
}

export function validModelId(value: unknown): value is string {
  return typeof value === "string" && value.length <= SETTINGS_LIMITS.modelIdChars && MODEL_ID.test(value);
}

function modelId(value: unknown, where: string): string {
  if (!validModelId(value)) {
    throw new SettingsError(400, `${where}: 모델 ID 는 영문·숫자로 시작하고 영문, 숫자, . _ : / @ + - [ ] 만 쓸 수 있습니다(${SETTINGS_LIMITS.modelIdChars}자 이내).`);
  }
  return value;
}

function modelList(value: unknown, max: number, where: string): string[] {
  if (!Array.isArray(value)) throw new SettingsError(400, `${where}: 목록이어야 합니다.`);
  const ids = [...new Set(value.map((item) => modelId(item, where)))];
  if (ids.length > max) throw new SettingsError(400, `${where}: ${max}개까지 넣을 수 있습니다.`);
  return ids;
}

/** 값이 null·빈 글이면 "지움"(undefined), 아니면 검증한 값. */
function optional<T>(value: unknown, check: (value: unknown) => T): T | undefined {
  return value === null || value === "" ? undefined : check(value);
}

function effortValue(value: unknown, where: string): string {
  if (typeof value !== "string" || !EFFORT.test(value)) throw new SettingsError(400, `${where}: 생각 수준 형식이 올바르지 않습니다.`);
  return value;
}

function baseUrlValue(value: unknown): string {
  const url = typeof value === "string" && value.length <= SETTINGS_LIMITS.urlChars ? normalizeBaseUrl(value) : null;
  if (!url) throw new SettingsError(400, "서버 주소는 http:// 또는 https:// 로 시작하는 주소여야 합니다(아이디·비밀번호는 넣지 않습니다).");
  return url;
}

function apiKeyValue(value: unknown): string {
  if (typeof value !== "string" || value.length > SETTINGS_LIMITS.keyChars || !KEY.test(value)) {
    throw new SettingsError(400, `API 키는 공백 없는 영문·숫자·기호 ${SETTINGS_LIMITS.keyChars}자 이내여야 합니다.`);
  }
  return value;
}

function targetList(value: unknown): ChatTargetId[] {
  if (value === null) return [];
  if (!Array.isArray(value) || !value.every(isTargetId)) throw new SettingsError(400, "처음 고를 도구 목록이 올바르지 않습니다.");
  return [...new Set(value)];
}

function applyTool(current: ToolSettings, raw: unknown, where: string): ToolSettings {
  if (!isObject(raw)) throw new SettingsError(400, `${where}: 형식이 올바르지 않습니다.`);
  onlyKeys(raw, ["enabled", "defaultModel", "defaultEffort", "addedModels", "hiddenModels"], where);
  const next: ToolSettings = { ...current };
  if (raw.enabled !== undefined) {
    if (typeof raw.enabled !== "boolean") throw new SettingsError(400, `${where}: 사용 여부는 true/false 여야 합니다.`);
    next.enabled = raw.enabled;
  }
  if (raw.defaultModel !== undefined) {
    const value = optional(raw.defaultModel, (v) => modelId(v, where));
    if (value) next.defaultModel = value;
    else delete next.defaultModel;
  }
  if (raw.defaultEffort !== undefined) {
    const value = optional(raw.defaultEffort, (v) => effortValue(v, where));
    if (value) next.defaultEffort = value;
    else delete next.defaultEffort;
  }
  if (raw.addedModels !== undefined) next.addedModels = modelList(raw.addedModels, SETTINGS_LIMITS.addedModels, where);
  if (raw.hiddenModels !== undefined) next.hiddenModels = modelList(raw.hiddenModels, SETTINGS_LIMITS.hiddenModels, where);
  return next;
}

/**
 * 바꿀 항목만 담은 요청을 지금 설정에 얹는다. 적지 않은 항목은 그대로 둔다.
 * 서버 주소가 바뀌면 저장해 둔 키는 지운다(같은 요청에 새 키가 없을 때) — 앞 서버의 키를 새 주소로 보내지 않기 위해서다.
 */
export function applySettingsPatch(current: Settings, raw: unknown): Settings {
  if (!isObject(raw)) throw new SettingsError(400, "설정 형식이 올바르지 않습니다.");
  onlyKeys(raw, ["tools", "local", "defaultTargets"], "설정");
  const next: Settings = { tools: { ...current.tools }, local: { ...current.local }, defaultTargets: [...current.defaultTargets] };
  if (raw.tools !== undefined) {
    if (!isObject(raw.tools)) throw new SettingsError(400, "도구 설정 형식이 올바르지 않습니다.");
    for (const [id, value] of Object.entries(raw.tools)) {
      if (!isTargetId(id)) throw new SettingsError(400, `모르는 도구입니다 (${id.slice(0, 40)}).`);
      next.tools[id] = applyTool(current.tools[id], value, id);
    }
  }
  if (raw.local !== undefined) {
    if (!isObject(raw.local)) throw new SettingsError(400, "Local 설정 형식이 올바르지 않습니다.");
    onlyKeys(raw.local, ["baseUrl", "apiKey", "clearApiKey"], "local");
    if (raw.local.baseUrl !== undefined) {
      const url = optional(raw.local.baseUrl, baseUrlValue);
      if (url !== current.local.baseUrl) delete next.local.apiKey;
      if (url) next.local.baseUrl = url;
      else delete next.local.baseUrl;
    }
    if (raw.local.clearApiKey !== undefined) {
      if (typeof raw.local.clearApiKey !== "boolean") throw new SettingsError(400, "clearApiKey 는 true/false 여야 합니다.");
      if (raw.local.clearApiKey) delete next.local.apiKey;
    }
    if (raw.local.apiKey !== undefined) next.local.apiKey = apiKeyValue(raw.local.apiKey);
  }
  if (raw.defaultTargets !== undefined) next.defaultTargets = targetList(raw.defaultTargets);
  return next;
}

interface Cache {
  file: string;
  stamp: string;
  settings: Settings;
}

declare global {
  var __mmcChatSettings: Cache | undefined;
}

/** 저장된 설정. 파일이 없으면 빈 설정. 파일이 깨졌으면 조용히 기본값으로 돌리지 않고 오류를 낸다. */
export function readSettings(): Settings {
  const file = settingsPath();
  let stat: fs.Stats;
  try {
    stat = fs.statSync(file);
  } catch {
    return emptySettings();
  }
  const stamp = `${stat.mtimeMs}:${stat.size}:${stat.ino}`;
  const cached = globalThis.__mmcChatSettings;
  if (cached && cached.file === file && cached.stamp === stamp) return cached.settings;
  let settings: Settings;
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!isObject(raw)) throw new Error("형식이 올바르지 않습니다");
    const { version: _version, ...rest } = raw;
    void _version;
    settings = applySettingsPatch(emptySettings(), rest);
  } catch (error) {
    throw new SettingsError(500, `설정 파일을 읽지 못했습니다(${file}): ${error instanceof Error ? error.message : String(error)}`);
  }
  globalThis.__mmcChatSettings = { file, stamp, settings };
  return settings;
}

/** 파일로 쓴다. 임시 파일에 쓰고 바꿔치기한다. 권한은 0600. */
export function writeSettings(settings: Settings): void {
  const file = settingsPath();
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tools = Object.fromEntries(CHAT_TARGET_IDS.map((id) => [id, settings.tools[id]]));
  const body = JSON.stringify({ version: 1, tools, local: settings.local, defaultTargets: settings.defaultTargets }, null, 2);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${body}\n`, { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
  globalThis.__mmcChatSettings = undefined;
}

export function resetSettingsCache() {
  globalThis.__mmcChatSettings = undefined;
}

export interface LocalConfigSource {
  config: LocalConfig | null;
  baseUrlSource: "settings" | "env" | "none";
  apiKeySaved: boolean;
  /** 환경변수의 키를 쓰는 중인지. 저장한 키가 없고 주소도 환경변수의 것일 때만 쓴다. */
  apiKeyFromEnv: boolean;
}

/** local 도구가 지금 쓸 설정과 그 출처. 저장한 값이 환경변수보다 우선한다. */
export function resolveLocalConfig(settings: Settings = readSettings(), env: Record<string, string | undefined> = process.env): LocalConfigSource {
  const envUrl = normalizeBaseUrl(env.MMC_OPENAI_BASE_URL);
  const envKey = env.MMC_OPENAI_API_KEY?.trim() || undefined;
  const envModel = env.MMC_OPENAI_MODEL?.trim() || undefined;
  const baseUrl = settings.local.baseUrl ?? envUrl;
  const baseUrlSource = settings.local.baseUrl ? "settings" : envUrl ? "env" : "none";
  const apiKeySaved = !!settings.local.apiKey;
  // 환경변수의 키는 환경변수의 주소에만 보낸다. 설정에서 다른 주소를 저장했으면 그 주소에는 싣지 않는다.
  const apiKeyFromEnv = !apiKeySaved && !!envKey && !!envUrl && baseUrl === envUrl;
  if (!baseUrl) return { config: null, baseUrlSource, apiKeySaved, apiKeyFromEnv: false };
  const apiKey = settings.local.apiKey ?? (apiKeyFromEnv ? envKey : undefined);
  const model = settings.tools.local.defaultModel ?? envModel;
  return { config: { baseUrl, ...(apiKey ? { apiKey } : {}), ...(model ? { model } : {}) }, baseUrlSource, apiKeySaved, apiKeyFromEnv };
}

export const TOOL_DISABLED = "설정에서 꺼 둔 도구입니다";

/**
 * 도구에서 읽은 정보에 설정을 얹는다: 숨긴 모델을 빼고, 직접 넣은 모델을 더하고, 기본 모델·기본 생각 수준을 적는다.
 * 기본 모델을 정해 두면 "기본"(도구가 정함) 없이 늘 모델 하나를 보내게 된다.
 */
export function applyToolSettings(info: ChatTargetInfo, tool: ToolSettings): ChatTargetInfo {
  if (!info.available) return info;
  const hidden = new Set(tool.hiddenModels);
  const detected = info.models ?? [];
  const models: ChatTargetModel[] = detected.filter((model) => !hidden.has(model.id) || model.id === tool.defaultModel);
  const known = new Set(models.map((model) => model.id));
  for (const id of [...(tool.defaultModel ? [tool.defaultModel] : []), ...tool.addedModels]) {
    if (known.has(id)) continue;
    known.add(id);
    models.push({ id, label: id });
  }
  const effort = tool.defaultEffort;
  const shown = effort ? models.map((model) => (model.efforts?.includes(effort) ? { ...model, defaultEffort: effort } : model)) : models;
  const next: ChatTargetInfo = { ...info, models: shown };
  if (tool.defaultModel) {
    next.defaultModel = tool.defaultModel;
    next.requiresModel = true;
  } else if (info.requiresModel && info.defaultModel && !known.has(info.defaultModel)) {
    // 도구의 기본 모델을 숨겼으면 남은 목록의 첫 모델이 기본이 된다.
    if (shown[0]) next.defaultModel = shown[0].id;
    else delete next.defaultModel;
  }
  if (effort) next.defaultEffort = effort;
  return next;
}
