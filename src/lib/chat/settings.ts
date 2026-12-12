import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { normalizeBaseUrl, type LocalConfig } from "./openaiCompat.ts";
import { browserLanguage, isLang, setLanguageSource, t, type Lang } from "./i18n/index.ts";
import { mmcHome } from "./paths.ts";
import {
  CHAT_TOOL_IDS,
  CHAT_TOOL_LABEL,
  CONTEXT_LIMITS,
  LOCAL_SERVICE_ID,
  SERVICE_COLOR_SLOTS,
  SERVICE_LIMITS,
  isServiceId,
  isTargetId,
  isToolId,
  serviceColorSlot,
  type ChatServiceId,
  type ChatTheme,
  type ChatTargetId,
  type ChatTargetInfo,
  type ChatTargetModel,
  type ChatToolId,
} from "./types.ts";

/**
 * 설정 화면에서 저장하는 값. `<MMC_HOME>/settings.json`(권한 0600) 한 파일에 둔다.
 * 환경변수는 기본값이고, 이 파일에 저장한 값이 우선한다.
 * API 키는 이 파일에만 있다 — 화면·API 응답·로그에는 값으로 내보내지 않는다.
 *
 * 파일 형식 2: 도구 셋(tools) + 모델 서비스 목록(services). 형식 1(서버 한 칸: tools.local + local)은 읽을 때 서비스 한 개로 옮긴다.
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
  /** 모델 ID → 직접 넣은 context length(토큰). 비었으면 항목을 두지 않는다. */
  modelContext?: Record<string, number>;
  /** 추가한 구독 계정(설정 폴더를 따로 쓰는 로그인). 이름은 쓰는 사람이 적은 것이다. 계정 정보(이메일 등)는 두지 않는다. */
  accounts?: ToolAccount[];
  /** 쓰는 계정의 id. 없으면 이 컴퓨터의 로그인(터미널에서 쓰는 그 로그인). */
  account?: string;
}

/** 추가한 구독 계정 하나. 설정 폴더는 <MMC_HOME>/accounts/<도구>/<id>. */
export interface ToolAccount {
  id: string;
  name: string;
}

export const ACCOUNT_LIMITS = { perTool: 8, nameChars: 40 } as const;

export function validAccountId(value: unknown): value is string {
  return typeof value === "string" && /^[a-z0-9]{8,24}$/.test(value);
}

/** 계정 이름: 앞뒤 공백을 떼고 1~40자. 줄바꿈 같은 제어 문자는 받지 않는다. */
export function accountNameValue(value: unknown): string {
  const name = typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
  if (!name || name.length > ACCOUNT_LIMITS.nameChars || CONTROL.test(name)) throw new SettingsError(400, t("account.error.name", { max: ACCOUNT_LIMITS.nameChars }));
  return name;
}

/** 저장된 계정 목록을 읽는다. 모양이 틀리면 던진다(조용히 버리지 않는다). */
function storedAccounts(raw: unknown, where: string): ToolAccount[] {
  if (!Array.isArray(raw) || raw.length > ACCOUNT_LIMITS.perTool) throw new SettingsError(400, t("settings.error.format", { where }));
  const out: ToolAccount[] = [];
  for (const entry of raw) {
    if (!isObject(entry) || !validAccountId(entry.id) || out.some((item) => item.id === entry.id)) throw new SettingsError(400, t("settings.error.format", { where }));
    out.push({ id: entry.id, name: accountNameValue(entry.name) });
  }
  return out;
}

/** 모델 서비스(OpenAI 호환 서버) 하나. */
export interface ServiceSettings {
  id: ChatServiceId;
  /** 화면에 보일 이름. */
  name: string;
  /** 서버 주소. id 가 "local" 인 항목만 비울 수 있다 — 그때는 환경변수(MMC_OPENAI_BASE_URL)의 주소를 쓴다. */
  baseUrl?: string;
  apiKey?: string;
  enabled: boolean;
  /** 모델을 고르지 않았을 때 보낼 모델. 없으면 서버 목록의 첫 모델. */
  defaultModel?: string;
  addedModels: string[];
  hiddenModels: string[];
  /**
   * 서버가 알려 준 모델을 보이는 방식. 없으면 hiddenModels 만 뺀다.
   * picked: shownModels 에 든 것만 보인다(모델이 아주 많은 서비스).
   * auto: 새로 추가한 서비스 — 모델 목록을 처음 읽을 때 개수를 보고 정한다(SERVICE_LIMITS.pickModelsOver 를 넘으면 picked).
   */
  modelMode?: "picked" | "auto";
  /** picked 방식에서 보일 모델. 비었으면 항목을 두지 않는다. */
  shownModels?: string[];
  /** 단가(100만 토큰당 달러). 둘 다 있을 때만 금액을 추정한다. */
  priceInputPerM?: number;
  priceOutputPerM?: number;
  /** 모델 ID → 직접 넣은 context length(토큰). 비었으면 항목을 두지 않는다. */
  modelContext?: Record<string, number>;
}

export interface Settings {
  tools: Record<ChatToolId, ToolSettings>;
  services: ServiceSettings[];
  /** 새 대화에서 처음 골라져 있을 대상. 비면 마지막으로 고른 대상을 쓴다. */
  defaultTargets: ChatTargetId[];
  /** 화면과 서버가 만드는 글의 언어. 정하지 않았으면 항목이 없다(브라우저의 언어를 따른다). */
  language?: Lang;
  /** 화면 색. 정하지 않았으면 항목이 없다(white). */
  theme?: ChatTheme;
  /** 새 버전 확인을 껐으면 false. 켜 둔 것(기본)은 항목이 없다. */
  updateCheck?: false;
}

function updateCheckValue(value: unknown): false | undefined {
  if (typeof value !== "boolean") throw new SettingsError(400, t("settings.error.updateCheck"));
  return value ? undefined : false;
}

function themeValue(value: unknown): ChatTheme | undefined {
  // "light", "jhj" 는 예전 값(밝은 화면) — 지금은 그것이 기본(white)이다.
  if (value === null || value === "white" || value === "jhj" || value === "light") return undefined;
  if (value === "dark") return value;
  throw new SettingsError(400, t("settings.error.theme"));
}

/** 언어 값. null 은 "정하지 않음"(브라우저의 언어를 따른다). */
function languageValue(value: unknown): Lang | undefined {
  if (value === null) return undefined;
  if (!isLang(value)) throw new SettingsError(400, t("settings.error.language"));
  return value;
}

export const SETTINGS_LIMITS = { modelIdChars: 200, addedModels: 50, hiddenModels: 200, shownModels: 200, urlChars: 500, keyChars: 500 } as const;

const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/@+\-[\]]*$/;
const EFFORT = /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/;
const KEY = /^[\x21-\x7e]+$/;
const CONTROL = /[\u0000-\u001f\u007f]/;

export const LOCAL_SERVICE_NAME = "Local";
export const serviceNotFound = () => t("settings.error.serviceNotFound");

type Env = Record<string, string | undefined>;

export function settingsPath(): string {
  return path.join(mmcHome(), "settings.json");
}

function emptyTool(): ToolSettings {
  return { enabled: true, addedModels: [], hiddenModels: [] };
}

export function emptySettings(): Settings {
  return {
    tools: Object.fromEntries(CHAT_TOOL_IDS.map((id) => [id, emptyTool()])) as Record<ChatToolId, ToolSettings>,
    services: [],
    defaultTargets: [],
  };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function onlyKeys(value: Record<string, unknown>, allowed: readonly string[], where: string) {
  const unknown = Object.keys(value).find((key) => !allowed.includes(key));
  if (unknown) throw new SettingsError(400, t("settings.error.unknownKey", { where, key: unknown.slice(0, 40) }));
}

export function validModelId(value: unknown): value is string {
  return typeof value === "string" && value.length <= SETTINGS_LIMITS.modelIdChars && MODEL_ID.test(value);
}

function modelId(value: unknown, where: string): string {
  if (!validModelId(value)) {
    throw new SettingsError(400, t("settings.error.modelId", { where, max: SETTINGS_LIMITS.modelIdChars }));
  }
  return value;
}

function modelList(value: unknown, max: number, where: string): string[] {
  if (!Array.isArray(value)) throw new SettingsError(400, t("settings.error.list", { where }));
  const ids = [...new Set(value.map((item) => modelId(item, where)))];
  if (ids.length > max) throw new SettingsError(400, t("settings.error.listMax", { where, max }));
  return ids;
}

/** 값이 null·빈 글이면 "지움"(undefined), 아니면 검증한 값. */
function optional<T>(value: unknown, check: (value: unknown) => T): T | undefined {
  return value === null || value === "" ? undefined : check(value);
}

function effortValue(value: unknown, where: string): string {
  if (typeof value !== "string" || !EFFORT.test(value)) throw new SettingsError(400, t("settings.error.effort", { where }));
  return value;
}

function baseUrlValue(value: unknown): string {
  const url = typeof value === "string" && value.length <= SETTINGS_LIMITS.urlChars ? normalizeBaseUrl(value) : null;
  if (!url) throw new SettingsError(400, t("settings.error.url"));
  return url;
}

function apiKeyValue(value: unknown): string {
  if (typeof value !== "string" || value.length > SETTINGS_LIMITS.keyChars || !KEY.test(value)) {
    throw new SettingsError(400, t("settings.error.apiKey", { max: SETTINGS_LIMITS.keyChars }));
  }
  return value;
}

function booleanValue(value: unknown, where: string): boolean {
  if (typeof value !== "boolean") throw new SettingsError(400, t("settings.error.enabledBool", { where }));
  return value;
}

function serviceNameValue(value: unknown): string {
  const name = typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
  if (!name || name.length > SERVICE_LIMITS.nameChars || CONTROL.test(name)) {
    throw new SettingsError(400, t("settings.error.serviceName", { max: SERVICE_LIMITS.nameChars }));
  }
  return name;
}

function priceValue(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > SERVICE_LIMITS.maxPricePerM) {
    throw new SettingsError(400, t("settings.error.price", { max: SERVICE_LIMITS.maxPricePerM.toLocaleString("en-US") }));
  }
  return value;
}

/**
 * 직접 넣는 context length 를 얹는다: 숫자는 넣고 null 은 지운다. 적지 않은 모델은 그대로 둔다.
 * 값은 토큰 수(정수)만 받는다. 남은 것이 없으면 undefined(항목을 두지 않는다).
 */
function mergeModelContext(current: Record<string, number> | undefined, raw: unknown, where: string): Record<string, number> | undefined {
  if (!isObject(raw)) throw new SettingsError(400, t("settings.error.contextFormat", { where }));
  const next: Record<string, number> = { ...(current ?? {}) };
  for (const [id, value] of Object.entries(raw)) {
    modelId(id, where);
    if (value === null) {
      delete next[id];
      continue;
    }
    if (typeof value !== "number" || !Number.isInteger(value) || value < CONTEXT_LIMITS.min || value > CONTEXT_LIMITS.max) {
      throw new SettingsError(400, t("settings.error.contextRange", { where, min: CONTEXT_LIMITS.min, max: CONTEXT_LIMITS.max.toLocaleString("en-US") }));
    }
    next[id] = value;
  }
  const count = Object.keys(next).length;
  if (count > CONTEXT_LIMITS.models) throw new SettingsError(400, t("settings.error.contextModels", { where, max: CONTEXT_LIMITS.models }));
  return count ? next : undefined;
}

function targetList(value: unknown): ChatTargetId[] {
  if (value === null) return [];
  if (!Array.isArray(value) || !value.every(isTargetId)) throw new SettingsError(400, t("settings.error.defaultTargets"));
  return [...new Set(value)];
}

const TOOL_PATCH_KEYS = ["enabled", "defaultModel", "defaultEffort", "addedModels", "hiddenModels", "modelContext"] as const;

/**
 * 도구 하나에 바꿀 항목을 얹는다. stored: 저장된 파일을 읽는 중이다 — 계정 목록과 고른 계정은 이때만 받는다.
 * 화면의 설정 저장 요청으로는 계정을 바꾸지 못한다(계정은 로그인과 같은 제한을 거치는 요청으로만 바꾼다).
 */
function applyTool(current: ToolSettings, raw: unknown, where: string, stored = false): ToolSettings {
  if (!isObject(raw)) throw new SettingsError(400, t("settings.error.format", { where }));
  onlyKeys(raw, stored ? [...TOOL_PATCH_KEYS, "accounts", "account"] : TOOL_PATCH_KEYS, where);
  const next: ToolSettings = { ...current };
  if (stored) {
    const accounts = raw.accounts === undefined ? [] : storedAccounts(raw.accounts, where);
    if (accounts.length) next.accounts = accounts;
    // 목록에 없는 계정을 고른 채로 두지 않는다.
    if (raw.account !== undefined && raw.account !== null) {
      if (!validAccountId(raw.account) || !accounts.some((item) => item.id === raw.account)) throw new SettingsError(400, t("settings.error.format", { where }));
      next.account = raw.account;
    }
  }
  if (raw.enabled !== undefined) next.enabled = booleanValue(raw.enabled, where);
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
  if (raw.modelContext !== undefined) {
    const merged = mergeModelContext(current.modelContext, raw.modelContext, where);
    if (merged) next.modelContext = merged;
    else delete next.modelContext;
  }
  return next;
}

/** 같은 이름의 서비스나 도구가 있으면 거절한다(대소문자 구분 없이). 고르는 곳에서 둘을 가릴 수 없게 된다. */
function assertNameFree(services: readonly ServiceSettings[], name: string, selfId: string | null) {
  const key = name.toLowerCase();
  const taken = Object.values(CHAT_TOOL_LABEL).some((label) => label.toLowerCase() === key) || services.some((service) => service.id !== selfId && service.name.toLowerCase() === key);
  if (taken) throw new SettingsError(400, t("settings.error.nameTaken", { name }));
}

const SERVICE_PATCH_KEYS = ["name", "baseUrl", "apiKey", "clearApiKey", "enabled", "defaultModel", "addedModels", "hiddenModels", "modelMode", "shownModels", "priceInputPerM", "priceOutputPerM", "modelContext"] as const;

/**
 * 서비스 하나에 바꿀 항목을 얹는다.
 * 주소가 바뀌면 저장해 둔 키는 지운다(같은 요청에 새 키가 없을 때) — 앞 서버의 키를 새 주소로 보내지 않기 위해서다.
 * envUrl: 이 서비스가 지금 환경변수의 주소를 쓰고 있을 때 그 주소. 그 상태에서 키를 저장하면 주소도 함께 저장해 키가 그 주소에만 가게 한다.
 */
function applyService(current: ServiceSettings, raw: unknown, others: readonly ServiceSettings[], envUrl: string | null): ServiceSettings {
  const where = current.name;
  if (!isObject(raw)) throw new SettingsError(400, t("settings.error.format", { where }));
  onlyKeys(raw, SERVICE_PATCH_KEYS, where);
  const next: ServiceSettings = { ...current };
  if (raw.name !== undefined) {
    next.name = serviceNameValue(raw.name);
    assertNameFree(others, next.name, current.id);
  }
  if (raw.baseUrl !== undefined) {
    const url = baseUrlValue(raw.baseUrl);
    if (url !== (current.baseUrl ?? envUrl)) delete next.apiKey;
    next.baseUrl = url;
  }
  if (raw.clearApiKey !== undefined) {
    if (typeof raw.clearApiKey !== "boolean") throw new SettingsError(400, t("settings.error.clearApiKeyBool"));
    if (raw.clearApiKey) delete next.apiKey;
  }
  if (raw.apiKey !== undefined) {
    next.apiKey = apiKeyValue(raw.apiKey);
    if (!next.baseUrl && envUrl) next.baseUrl = envUrl;
  }
  if (raw.enabled !== undefined) next.enabled = booleanValue(raw.enabled, where);
  if (raw.defaultModel !== undefined) {
    const value = optional(raw.defaultModel, (v) => modelId(v, where));
    if (value) next.defaultModel = value;
    else delete next.defaultModel;
  }
  if (raw.addedModels !== undefined) next.addedModels = modelList(raw.addedModels, SETTINGS_LIMITS.addedModels, where);
  if (raw.hiddenModels !== undefined) next.hiddenModels = modelList(raw.hiddenModels, SETTINGS_LIMITS.hiddenModels, where);
  if (raw.modelMode !== undefined) {
    if (raw.modelMode === "picked" || raw.modelMode === "auto") next.modelMode = raw.modelMode;
    else if (raw.modelMode === "all" || raw.modelMode === null) delete next.modelMode;
    else throw new SettingsError(400, t("settings.error.modelMode", { where }));
  }
  if (raw.shownModels !== undefined) {
    const shown = modelList(raw.shownModels, SETTINGS_LIMITS.shownModels, where);
    if (shown.length) next.shownModels = shown;
    else delete next.shownModels;
  }
  for (const key of ["priceInputPerM", "priceOutputPerM"] as const) {
    if (raw[key] === undefined) continue;
    const value = optional(raw[key], priceValue);
    if (value === undefined) delete next[key];
    else next[key] = value;
  }
  if ((next.priceInputPerM === undefined) !== (next.priceOutputPerM === undefined)) {
    throw new SettingsError(400, t("settings.error.pricePair", { where }));
  }
  if (raw.modelContext !== undefined) {
    const merged = mergeModelContext(current.modelContext, raw.modelContext, where);
    if (merged) next.modelContext = merged;
    else delete next.modelContext;
  }
  return next;
}

function emptyService(id: ChatServiceId, name: string): ServiceSettings {
  return { id, name, enabled: true, addedModels: [], hiddenModels: [] };
}

/** 새 서비스의 id. 아직 쓰지 않은 색 자리를 고르고(모자라면 가장 덜 쓴 자리) 그 숫자를 id 앞에 둔다. */
function newServiceId(services: readonly ServiceSettings[], localTaken: boolean): ChatServiceId {
  const counts = Array.from({ length: SERVICE_COLOR_SLOTS }, () => 0);
  for (const service of services) counts[serviceColorSlot(service.id)] += 1;
  if (localTaken && !services.some((service) => service.id === LOCAL_SERVICE_ID)) counts[0] += 1;
  const slot = counts.indexOf(Math.min(...counts));
  for (;;) {
    const id: ChatServiceId = `svc:${slot}${randomBytes(4).toString("hex")}`;
    if (!services.some((service) => service.id === id)) return id;
  }
}

function envBaseUrl(env: Env): string | null {
  return normalizeBaseUrl(env.MMC_OPENAI_BASE_URL);
}

/**
 * 바꿀 항목만 담은 요청을 지금 설정에 얹는다. 적지 않은 항목은 그대로 둔다.
 * services 의 값이 null 이면 그 서비스를 지운다. addService 는 새 서비스를 목록 끝에 더한다.
 */
export function applySettingsPatch(current: Settings, raw: unknown, env: Env = process.env): Settings {
  if (!isObject(raw)) throw new SettingsError(400, t("settings.error.settingsFormat"));
  onlyKeys(raw, ["tools", "services", "addService", "defaultTargets", "language", "theme", "updateCheck"], t("settings.where.settings"));
  const next: Settings = { tools: { ...current.tools }, services: [...current.services], defaultTargets: [...current.defaultTargets], ...(current.language ? { language: current.language } : {}), ...(current.theme ? { theme: current.theme } : {}), ...(current.updateCheck === false ? { updateCheck: false as const } : {}) };
  if (raw.updateCheck !== undefined) {
    if (updateCheckValue(raw.updateCheck) === false) next.updateCheck = false;
    else delete next.updateCheck;
  }
  if (raw.theme !== undefined) {
    const theme = themeValue(raw.theme);
    if (theme) next.theme = theme;
    else delete next.theme;
  }
  if (raw.language !== undefined) {
    const language = languageValue(raw.language);
    if (language) next.language = language;
    else delete next.language;
  }
  const envUrl = envBaseUrl(env);
  if (raw.tools !== undefined) {
    if (!isObject(raw.tools)) throw new SettingsError(400, t("settings.error.toolsFormat"));
    for (const [id, value] of Object.entries(raw.tools)) {
      if (!isToolId(id)) throw new SettingsError(400, t("settings.error.unknownTool", { id: id.slice(0, 40) }));
      next.tools[id] = applyTool(current.tools[id], value, id);
    }
  }
  const removed: string[] = [];
  if (raw.services !== undefined) {
    if (!isObject(raw.services)) throw new SettingsError(400, t("settings.error.servicesFormat"));
    for (const [id, value] of Object.entries(raw.services)) {
      if (!isServiceId(id)) throw new SettingsError(400, `${serviceNotFound()} (${id.slice(0, 40)}).`);
      const at = next.services.findIndex((service) => service.id === id);
      // 환경변수로 정한 "local" 은 저장된 항목이 없을 수 있다 — 처음 바꿀 때 덮어쓸 항목을 만든다.
      const envOnly = id === LOCAL_SERVICE_ID && !!envUrl && (at < 0 || !next.services[at].baseUrl);
      if (value === null) {
        if (envOnly) throw new SettingsError(400, t("settings.error.envService"));
        if (at < 0) throw new SettingsError(404, `${serviceNotFound()}.`);
        next.services.splice(at, 1);
        removed.push(id);
        continue;
      }
      if (at < 0 && !envOnly) throw new SettingsError(404, `${serviceNotFound()}.`);
      const base = at >= 0 ? next.services[at] : emptyService(LOCAL_SERVICE_ID, LOCAL_SERVICE_NAME);
      const changed = applyService(base, value, next.services, base.baseUrl ? null : envUrl);
      if (at >= 0) next.services[at] = changed;
      else next.services.unshift(changed);
    }
  }
  if (raw.addService !== undefined) {
    if (!isObject(raw.addService)) throw new SettingsError(400, t("settings.error.serviceFormat"));
    onlyKeys(raw.addService, ["name", "baseUrl", "apiKey", "addedModels"], t("settings.where.addService"));
    if (next.services.length >= SERVICE_LIMITS.maxServices) throw new SettingsError(400, t("settings.error.serviceMax", { max: SERVICE_LIMITS.maxServices }));
    const name = serviceNameValue(raw.addService.name);
    assertNameFree(next.services, name, null);
    const service = emptyService(newServiceId(next.services, !!envUrl), name);
    service.baseUrl = baseUrlValue(raw.addService.baseUrl);
    if (raw.addService.apiKey !== undefined && raw.addService.apiKey !== "") service.apiKey = apiKeyValue(raw.addService.apiKey);
    if (raw.addService.addedModels !== undefined) service.addedModels = modelList(raw.addService.addedModels, SETTINGS_LIMITS.addedModels, t("settings.where.addService"));
    // 모델이 몇 개인지는 목록을 처음 읽을 때 안다 — 그때 보이는 방식을 정한다.
    service.modelMode = "auto";
    next.services.push(service);
  }
  if (raw.defaultTargets !== undefined) next.defaultTargets = targetList(raw.defaultTargets);
  if (removed.length) next.defaultTargets = next.defaultTargets.filter((id) => !removed.includes(id));
  return next;
}

// ── 파일 ─────────────────────────────────────────────────────────────

const STORED_SERVICE_KEYS = ["id", "name", "baseUrl", "apiKey", "enabled", "defaultModel", "addedModels", "hiddenModels", "modelMode", "shownModels", "priceInputPerM", "priceOutputPerM", "modelContext"] as const;

function parseStoredService(raw: unknown, seen: readonly ServiceSettings[]): ServiceSettings {
  if (!isObject(raw)) throw new SettingsError(400, t("settings.error.serviceFormat"));
  onlyKeys(raw, STORED_SERVICE_KEYS, t("settings.where.service"));
  if (!isServiceId(raw.id) || seen.some((service) => service.id === raw.id)) throw new SettingsError(400, t("settings.error.serviceId"));
  const { id, name, ...rest } = raw;
  const service = applyService(emptyService(id, serviceNameValue(name)), rest, seen, null);
  if (!service.baseUrl && id !== LOCAL_SERVICE_ID) throw new SettingsError(400, t("settings.error.noUrl", { name: service.name }));
  return service;
}

/** 형식 1: 도구 넷(local 포함) + 서버 한 칸. 그 한 칸을 서비스 "local" 로 옮긴다. */
function migrateV1(raw: Record<string, unknown>): Settings {
  onlyKeys(raw, ["tools", "local", "defaultTargets"], t("settings.where.settings"));
  const next = emptySettings();
  let localTool = emptyTool();
  if (raw.tools !== undefined) {
    if (!isObject(raw.tools)) throw new SettingsError(400, t("settings.error.toolsFormat"));
    for (const [id, value] of Object.entries(raw.tools)) {
      if (id === LOCAL_SERVICE_ID) localTool = applyTool(localTool, value, id);
      else if (isToolId(id)) next.tools[id] = applyTool(next.tools[id], value, id);
      else throw new SettingsError(400, t("settings.error.unknownTool", { id: id.slice(0, 40) }));
    }
  }
  const service = emptyService(LOCAL_SERVICE_ID, LOCAL_SERVICE_NAME);
  if (raw.local !== undefined) {
    if (!isObject(raw.local)) throw new SettingsError(400, t("settings.error.localFormat"));
    onlyKeys(raw.local, ["baseUrl", "apiKey"], "local");
    const url = raw.local.baseUrl === undefined ? undefined : optional(raw.local.baseUrl, baseUrlValue);
    if (url) service.baseUrl = url;
    if (raw.local.apiKey !== undefined) service.apiKey = apiKeyValue(raw.local.apiKey);
  }
  service.enabled = localTool.enabled;
  if (localTool.defaultModel) service.defaultModel = localTool.defaultModel;
  service.addedModels = localTool.addedModels;
  service.hiddenModels = localTool.hiddenModels;
  // 아무것도 정하지 않은 빈 칸은 옮기지 않는다.
  const touched = !!service.baseUrl || !!service.apiKey || !service.enabled || !!service.defaultModel || service.addedModels.length > 0 || service.hiddenModels.length > 0;
  if (touched) next.services.push(service);
  if (raw.defaultTargets !== undefined) next.defaultTargets = targetList(raw.defaultTargets);
  return next;
}

/** settings.json 의 내용 → 설정. 형식 1 도 읽는다. 틀린 값이 있으면 던진다. */
export function parseSettingsFile(raw: unknown): Settings {
  if (!isObject(raw)) throw new Error(t("settings.error.fileFormat"));
  const { version, ...rest } = raw;
  const legacy = version === 1 || (version === undefined && rest.services === undefined);
  if (legacy) return migrateV1(rest);
  onlyKeys(rest, ["tools", "services", "defaultTargets", "language", "theme", "updateCheck"], t("settings.where.settings"));
  const next = emptySettings();
  if (rest.updateCheck !== undefined && updateCheckValue(rest.updateCheck) === false) next.updateCheck = false;
  if (rest.theme !== undefined) {
    const theme = themeValue(rest.theme);
    if (theme) next.theme = theme;
  }
  if (rest.language !== undefined) {
    const language = languageValue(rest.language);
    if (language) next.language = language;
  }
  if (rest.tools !== undefined) {
    if (!isObject(rest.tools)) throw new SettingsError(400, t("settings.error.toolsFormat"));
    for (const [id, value] of Object.entries(rest.tools)) {
      if (!isToolId(id)) throw new SettingsError(400, t("settings.error.unknownTool", { id: id.slice(0, 40) }));
      next.tools[id] = applyTool(next.tools[id], value, id, true);
    }
  }
  if (rest.services !== undefined) {
    if (!Array.isArray(rest.services)) throw new SettingsError(400, t("settings.error.servicesFormat"));
    for (const entry of rest.services) next.services.push(parseStoredService(entry, next.services));
  }
  if (rest.defaultTargets !== undefined) next.defaultTargets = targetList(rest.defaultTargets);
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
    settings = parseSettingsFile(JSON.parse(fs.readFileSync(file, "utf8")));
  } catch (error) {
    throw new SettingsError(500, t("settings.error.fileRead", { file, reason: error instanceof Error ? error.message : String(error) }));
  }
  globalThis.__mmcChatSettings = { file, stamp, settings };
  return settings;
}

/** 파일로 쓴다. 임시 파일에 쓰고 바꿔치기한다. 권한은 0600. */
export function writeSettings(settings: Settings): void {
  const file = settingsPath();
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tools = Object.fromEntries(CHAT_TOOL_IDS.map((id) => [id, settings.tools[id]]));
  const body = JSON.stringify({ version: 2, tools, services: settings.services, defaultTargets: settings.defaultTargets, ...(settings.language ? { language: settings.language } : {}), ...(settings.theme ? { theme: settings.theme } : {}), ...(settings.updateCheck === false ? { updateCheck: false } : {}) }, null, 2);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${body}\n`, { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
  globalThis.__mmcChatSettings = undefined;
}

export function resetSettingsCache() {
  globalThis.__mmcChatSettings = undefined;
}

/** 지금 쓸 수 있는 모양으로 푼 서비스 하나(환경변수의 기본값을 얹은 것). apiKey 는 서버 안에서만 쓴다. */
export interface ResolvedService {
  id: ChatServiceId;
  name: string;
  enabled: boolean;
  baseUrl: string;
  /** env: 주소가 환경변수의 값이다. */
  source: "settings" | "env";
  apiKey?: string;
  apiKeySaved: boolean;
  /** 환경변수의 키를 쓰는 중인지. 저장한 키가 없고 주소도 환경변수의 것일 때만 쓴다. */
  apiKeyFromEnv: boolean;
  /** 저장한 기본 모델. */
  defaultModel?: string;
  /** 실제로 쓸 기본 모델: 저장한 값, 없으면 "local" 은 환경변수(MMC_OPENAI_MODEL). */
  model?: string;
  addedModels: string[];
  hiddenModels: string[];
  modelMode?: "picked" | "auto";
  shownModels?: string[];
  priceInputPerM?: number;
  priceOutputPerM?: number;
  modelContext?: Record<string, number>;
}

/**
 * 서비스 목록. 저장한 값이 환경변수보다 우선한다.
 * 환경변수(MMC_OPENAI_BASE_URL)가 있으면 "local" 서비스가 맨 앞에 생긴다(저장된 "local" 항목이 있으면 그 항목이 그 자리다).
 * 주소를 정할 수 없는 항목(환경변수 없이 남은 "local" 덮어쓰기)은 뺀다.
 */
export function resolveServices(settings: Settings = readSettings(), env: Env = process.env): ResolvedService[] {
  const envUrl = envBaseUrl(env);
  const envKey = env.MMC_OPENAI_API_KEY?.trim() || undefined;
  const envModel = env.MMC_OPENAI_MODEL?.trim() || undefined;
  const stored = settings.services.some((service) => service.id === LOCAL_SERVICE_ID) || !envUrl ? settings.services : [emptyService(LOCAL_SERVICE_ID, LOCAL_SERVICE_NAME), ...settings.services];
  const out: ResolvedService[] = [];
  for (const service of stored) {
    const local = service.id === LOCAL_SERVICE_ID;
    const baseUrl = service.baseUrl ?? (local ? envUrl : null);
    if (!baseUrl) continue;
    // 환경변수의 키는 환경변수의 주소에만 보낸다. 다른 주소를 저장했으면 그 주소에는 싣지 않는다.
    const apiKeyFromEnv = local && !service.apiKey && !!envKey && !!envUrl && baseUrl === envUrl;
    const apiKey = service.apiKey ?? (apiKeyFromEnv ? envKey : undefined);
    const model = service.defaultModel ?? (local ? envModel : undefined);
    out.push({
      id: service.id,
      name: service.name,
      enabled: service.enabled,
      baseUrl,
      source: service.baseUrl ? "settings" : "env",
      ...(apiKey ? { apiKey } : {}),
      apiKeySaved: !!service.apiKey,
      apiKeyFromEnv,
      ...(service.defaultModel ? { defaultModel: service.defaultModel } : {}),
      ...(model ? { model } : {}),
      addedModels: service.addedModels,
      hiddenModels: service.hiddenModels,
      ...(service.modelMode ? { modelMode: service.modelMode } : {}),
      ...(service.shownModels?.length ? { shownModels: service.shownModels } : {}),
      ...(service.priceInputPerM !== undefined ? { priceInputPerM: service.priceInputPerM } : {}),
      ...(service.priceOutputPerM !== undefined ? { priceOutputPerM: service.priceOutputPerM } : {}),
      ...(service.modelContext ? { modelContext: service.modelContext } : {}),
    });
  }
  return out;
}

/** id 로 찾은 서비스. 꺼 둔 서비스도 돌려준다(이미 열린 회의의 자리는 계속 돈다). 지워졌으면 null. */
export function findService(id: string, settings?: Settings, env?: Env): ResolvedService | null {
  return resolveServices(settings, env).find((service) => service.id === id) ?? null;
}

/** 서버에 보낼 때 쓰는 설정. 키는 이 서비스의 주소로만 간다. */
export function serviceConfig(service: ResolvedService): LocalConfig {
  return { baseUrl: service.baseUrl, ...(service.apiKey ? { apiKey: service.apiKey } : {}), ...(service.model ? { model: service.model } : {}) };
}

export const toolDisabled = () => t("target.toolDisabled");
export const serviceDisabled = () => t("target.serviceDisabled");

/** 설정에 없는 서비스로 보내려 할 때의 이유. 옛 한 칸("local")은 주소를 정한 적이 없는 것일 수 있어 "설정 안 됨"이라고 한다. */
export function missingServiceReason(id: string): string {
  return id === LOCAL_SERVICE_ID ? t("target.notConfigured") : t("target.serviceRemoved");
}

/** 서버가 알려 준 모델을 "고른 것만" 보일지. auto 는 지금 읽은 개수로 정한다. */
export function picksModels(mode: "picked" | "auto" | undefined, detectedCount: number): boolean {
  return mode === "picked" || (mode === "auto" && detectedCount > SERVICE_LIMITS.pickModelsOver);
}

/**
 * 모델 목록을 처음 제대로 읽은 서비스의 "auto" 를 확정해 저장한다: 개수가 한도를 넘으면 picked, 아니면 지운다(모두 보임).
 * 그 뒤로는 개수가 달라져도 방식이 바뀌지 않는다.
 */
export function settleModelMode(serviceId: string, detectedCount: number): void {
  const settings = readSettings();
  const at = settings.services.findIndex((service) => service.id === serviceId);
  if (at < 0 || settings.services[at].modelMode !== "auto") return;
  const next: ServiceSettings = { ...settings.services[at] };
  if (detectedCount > SERVICE_LIMITS.pickModelsOver) next.modelMode = "picked";
  else delete next.modelMode;
  const services = [...settings.services];
  services[at] = next;
  writeSettings({ ...settings, services });
}

export type ModelVisibility = Pick<ToolSettings, "defaultModel" | "addedModels" | "hiddenModels"> & { defaultEffort?: string; modelMode?: "picked" | "auto"; shownModels?: string[] };

/**
 * 읽어 온 모델 가운데 고르는 곳에서 빠지는 것을 가린다.
 * 보통은 숨긴 것만 빠지고, picked 방식이면 고른 것만 남는다. 기본 모델(저장한 값, 없으면 서버 목록의 기본)은 늘 보인다.
 */
export function hiddenModelTest(info: Pick<ChatTargetInfo, "models" | "defaultModel">, saved: ModelVisibility): (id: string) => boolean {
  const picked = picksModels(saved.modelMode, info.models?.length ?? 0);
  if (picked) {
    const shown = new Set(saved.shownModels ?? []);
    const keep = saved.defaultModel ?? info.defaultModel;
    return (id) => !shown.has(id) && id !== keep;
  }
  const hidden = new Set(saved.hiddenModels);
  return (id) => hidden.has(id) && id !== saved.defaultModel;
}

/**
 * 도구에서 읽은 정보에 설정을 얹는다: 숨긴 모델을 빼고, 직접 넣은 모델을 더하고, 기본 모델·기본 생각 수준을 적는다.
 * 기본 모델을 정해 두면 "기본"(도구가 정함) 없이 늘 모델 하나를 보내게 된다.
 */
export function applyToolSettings(info: ChatTargetInfo, tool: ModelVisibility): ChatTargetInfo {
  if (!info.available) return info;
  const isHidden = hiddenModelTest(info, tool);
  const detected = info.models ?? [];
  const models: ChatTargetModel[] = detected.filter((model) => !isHidden(model.id));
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

/**
 * 서버가 만드는 글(오류 글, 상태 글, 모델에게 보내는 요청문)의 언어:
 * 설정에 정한 언어 → 없으면 마지막으로 본 브라우저의 언어 → 그것도 없으면 한국어. 설정 파일을 읽지 못해도 멈추지 않는다.
 */
export function serverLanguage(): Lang {
  let saved: Lang | undefined;
  try {
    saved = readSettings().language;
  } catch {
    saved = undefined;
  }
  return saved ?? browserLanguage() ?? "ko";
}

setLanguageSource(serverLanguage);

/** 화면 색. 설정 파일을 읽지 못하면 기본(white). */
export function serverTheme(): ChatTheme {
  try {
    return readSettings().theme ?? "white";
  } catch {
    return "white";
  }
}
