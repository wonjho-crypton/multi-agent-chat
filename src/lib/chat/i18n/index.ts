import { en } from "./en.ts";
import { ko, type MessageKey } from "./ko.ts";

/**
 * 화면과 서버가 쓰는 글의 사전. 글은 모두 ko.ts · en.ts 에 있고, 코드는 키로 읽는다.
 * 두 사전의 키와 {이름} 자리는 같아야 한다(시험이 확인한다).
 *
 * 지금 언어는 한 곳에서 정한다: 서버는 설정 파일의 언어(없으면 마지막으로 본 브라우저의 언어), 브라우저는 화면이 받은 언어.
 * 정해 준 곳이 없으면 한국어다.
 */

export type Lang = "ko" | "en";
export const LANGS: readonly Lang[] = ["ko", "en"];
export type { MessageKey };

/** 설정 화면의 언어 이름. 언어 이름은 그 언어로 적는다(번역하지 않는다). */
export const LANG_NAMES: Record<Lang, string> = { ko: "한국어", en: "English" };

export const MESSAGES: Record<Lang, Record<MessageKey, string>> = { ko, en };

export function isLang(value: unknown): value is Lang {
  return value === "ko" || value === "en";
}

declare global {
  var __mmcLanguageSource: (() => Lang) | undefined;
  var __mmcBrowserLanguage: Lang | undefined;
}

/** 지금 언어를 알려 줄 곳을 정한다(서버: 설정, 브라우저: 화면). */
export function setLanguageSource(source: (() => Lang) | undefined) {
  globalThis.__mmcLanguageSource = source;
}

export function currentLanguage(): Lang {
  try {
    const lang = globalThis.__mmcLanguageSource?.();
    return isLang(lang) ? lang : "ko";
  } catch {
    return "ko";
  }
}

/**
 * 브라우저가 알려 준 언어(Accept-Language 의 첫 언어): ko 로 시작하면 한국어, 아니면 English. 머리가 없으면 null.
 */
export function languageFromHeader(header: string | null | undefined): Lang | null {
  const first = (header ?? "").split(",")[0]?.split(";")[0]?.trim().toLowerCase();
  if (!first || first === "*") return null;
  return first === "ko" || first.startsWith("ko-") ? "ko" : "en";
}

/** 요청의 Accept-Language 를 기억한다 — 설정에 언어를 정하지 않았을 때 서버가 만드는 글이 화면의 언어를 따르게. */
export function noteBrowserLanguage(header: string | null | undefined) {
  const lang = languageFromHeader(header);
  if (lang) globalThis.__mmcBrowserLanguage = lang;
}

export function browserLanguage(): Lang | undefined {
  return globalThis.__mmcBrowserLanguage;
}

export type MessageParams = Record<string, string | number>;

function fill(text: string, params: MessageParams | undefined): string {
  if (!params) return text;
  return text.replace(/\{(\w+)\}/g, (whole, name: string) => (Object.hasOwn(params, name) ? String(params[name]) : whole));
}

/** 정한 언어의 글. */
export function tIn(lang: Lang, key: MessageKey, params?: MessageParams): string {
  return fill(MESSAGES[lang][key], params);
}

/** 지금 언어의 글. */
export function t(key: MessageKey, params?: MessageParams): string {
  return tIn(currentLanguage(), key, params);
}

/**
 * 지금 언어를 한 번 읽어 둔 번역기. 모델에게 보낼 요청문처럼 한 덩어리의 글을 만들 때 쓴다 — 한 글에 두 언어가 섞이지 않는다.
 */
export function translator(lang: Lang = currentLanguage()): { lang: Lang; t: (key: MessageKey, params?: MessageParams) => string } {
  return { lang, t: (key, params) => tIn(lang, key, params) };
}

/** 시험용: 그 언어로 바꿔 놓고 fn 을 돌린 뒤 되돌린다. */
export function withLanguage<T>(lang: Lang, fn: () => T): T {
  const before = globalThis.__mmcLanguageSource;
  globalThis.__mmcLanguageSource = () => lang;
  try {
    return fn();
  } finally {
    globalThis.__mmcLanguageSource = before;
  }
}

/**
 * 이름 → 글의 표. 값은 읽을 때마다 지금 언어로 찾는다 — 모듈에 둔 표가 언어를 바꾼 뒤에도 옛 글을 들고 있지 않는다.
 */
export function messageMap<K extends string>(keys: Record<K, MessageKey>): Readonly<Record<K, string>> {
  const out = {} as Record<K, string>;
  for (const name of Object.keys(keys) as K[]) Object.defineProperty(out, name, { enumerable: true, get: () => t(keys[name]) });
  return out;
}
