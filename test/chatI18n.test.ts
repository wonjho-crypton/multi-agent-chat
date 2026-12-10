import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";

import { LANGS, MESSAGES, currentLanguage, languageFromHeader, noteBrowserLanguage, setLanguageSource, t, tIn, translator, withLanguage, type MessageKey } from "../src/lib/chat/i18n/index.ts";
import { en } from "../src/lib/chat/i18n/en.ts";
import { ko } from "../src/lib/chat/i18n/ko.ts";

const slots = (text: string) => [...new Set(text.match(/\{\w+\}/g) ?? [])].sort();

describe("언어 — 사전", () => {
  it("두 사전의 키가 같다: 한쪽에만 있는 키가 없다", () => {
    const koKeys = Object.keys(ko).sort();
    const enKeys = Object.keys(en).sort();
    assert.deepEqual(enKeys.filter((key) => !(key in ko)), [], "en 에만 있는 키");
    assert.deepEqual(koKeys.filter((key) => !(key in en)), [], "ko 에만 있는 키");
    assert.ok(koKeys.length > 0);
  });

  it("같은 키의 글은 같은 {자리}를 쓰고, 빈 글이 없다", () => {
    for (const key of Object.keys(ko) as MessageKey[]) {
      assert.deepEqual(slots(en[key]), slots(ko[key]), `${key} 의 자리`);
      for (const lang of LANGS) assert.ok(MESSAGES[lang][key].trim().length > 0, `${lang}:${key} 가 비었다`);
    }
  });

  it("영어 사전에 한글이 없다", () => {
    const mixed = (Object.keys(en) as MessageKey[]).filter((key) => /[가-힣]/.test(en[key]));
    assert.deepEqual(mixed, []);
  });

  it("글 읽기: 정한 곳이 없으면 한국어, 자리는 준 값으로 채우고 주지 않은 자리는 그대로 둔다", () => {
    setLanguageSource(undefined);
    assert.equal(currentLanguage(), "ko");
    assert.equal(t("settings.language"), "언어");
    assert.equal(tIn("en", "settings.language"), "Language");
    assert.equal(withLanguage("en", () => t("settings.language")), "Language");
    assert.equal(currentLanguage(), "ko", "withLanguage 뒤에는 되돌아온다");
    // 한 번 읽어 둔 번역기는 도중에 언어가 바뀌어도 같은 언어로 쓴다.
    const fixed = withLanguage("en", () => translator());
    assert.equal(fixed.lang, "en");
    assert.equal(fixed.t("settings.language"), "Language");
    // 알려 주는 곳이 틀린 값을 주거나 던져도 한국어로 읽는다.
    setLanguageSource(() => "fr" as never);
    assert.equal(currentLanguage(), "ko");
    setLanguageSource(() => { throw new Error("x"); });
    assert.equal(currentLanguage(), "ko");
    setLanguageSource(undefined);
  });

  it("브라우저의 언어: 첫 언어가 ko 로 시작하면 한국어, 아니면 English, 머리가 없으면 모른다", () => {
    assert.equal(languageFromHeader("ko-KR,ko;q=0.9,en-US;q=0.8"), "ko");
    assert.equal(languageFromHeader("ko"), "ko");
    assert.equal(languageFromHeader("KO-kr"), "ko");
    assert.equal(languageFromHeader("en-US,en;q=0.9,ko;q=0.8"), "en");
    assert.equal(languageFromHeader("ja,ko;q=0.9"), "en");
    assert.equal(languageFromHeader("kok-IN"), "en", "ko 로 시작하는 다른 언어 이름은 한국어가 아니다");
    for (const none of [null, undefined, "", "  ", "*"]) assert.equal(languageFromHeader(none), null);
  });
});

describe("언어 — 설정", () => {
  const saved = { ...process.env };
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "chat-i18n-test-"));
  let settings: typeof import("../src/lib/chat/settings.ts");
  let settingsService: typeof import("../src/lib/chat/settingsService.ts");
  let guard: typeof import("../src/lib/chat/requestGuard.ts");
  let caseNo = 0;

  before(async () => {
    const binDir = path.join(root, "bin");
    fs.mkdirSync(binDir, { recursive: true });
    for (const name of ["claude", "codex", "agy"]) process.env[`MMC_${name.toUpperCase()}_BIN`] = path.join(binDir, `없는-${name}`);
    process.env.PATH = "/usr/bin:/bin";
    process.env.MMC_TOOL_HOME = path.join(root, "home");
    delete process.env.MMC_OPENAI_BASE_URL;
    settings = await import("../src/lib/chat/settings.ts");
    settingsService = await import("../src/lib/chat/settingsService.ts");
    guard = await import("../src/lib/chat/requestGuard.ts");
  });

  beforeEach(() => {
    caseNo += 1;
    process.env.MMC_HOME = path.join(root, `home-${caseNo}`);
    process.env.MMC_DB = path.join(root, `case-${caseNo}.sqlite3`);
    settings.resetSettingsCache();
    globalThis.__mmcBrowserLanguage = undefined;
    setLanguageSource(settings.serverLanguage);
  });

  after(() => {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("언어 값: ko·en 만 받고, null 은 정한 것을 지운다. 정하지 않았으면 파일에 항목이 없다", () => {
    const base = settings.emptySettings();
    assert.equal("language" in base, false);
    const english = settings.applySettingsPatch(base, { language: "en" });
    assert.equal(english.language, "en");
    assert.equal(settings.applySettingsPatch(english, { tools: { codex: { enabled: false } } }).language, "en", "다른 항목을 바꿔도 남는다");
    assert.equal("language" in settings.applySettingsPatch(english, { language: null }), false);
    for (const bad of ["fr", "", "EN", 1, true, [], {}]) {
      assert.throws(() => settings.applySettingsPatch(base, { language: bad }), (e: unknown) => e instanceof settings.SettingsError && e.status === 400, JSON.stringify(bad));
    }
    assert.equal(settings.parseSettingsFile({ version: 2, language: "en" }).language, "en");
    assert.equal(settings.parseSettingsFile({ version: 2 }).language, undefined);
    assert.throws(() => settings.parseSettingsFile({ version: 2, language: "jp" }));
  });

  it("저장: 설정 파일에 남고, 서버가 만드는 글이 그 언어로 바뀐다. 정하지 않았으면 마지막으로 본 브라우저의 언어, 그것도 없으면 한국어", async () => {
    assert.equal(settings.serverLanguage(), "ko");
    assert.equal((await settingsService.getSettingsView()).language, "ko");
    assert.equal(t("settings.language"), "언어");

    // 브라우저의 언어: 받은 요청의 Accept-Language 만 기억한다(거절한 요청의 것은 쓰지 않는다).
    const req = (headers: Record<string, string>) => ({ method: "GET", headers: { get: (name: string) => headers[name] ?? null } });
    assert.notEqual(guard.requestGuard(req({ host: "evil.example", "accept-language": "en-US" })), null);
    assert.equal(settings.serverLanguage(), "ko");
    assert.equal(guard.requestGuard(req({ host: "127.0.0.1:3000", "accept-language": "en-US,en;q=0.9" })), null);
    assert.equal(settings.serverLanguage(), "en");
    assert.equal((await settingsService.getSettingsView()).language, "en");
    assert.equal(t("settings.language"), "Language");
    // Accept-Language 가 없는 요청은 기억한 값을 바꾸지 않는다.
    assert.equal(guard.requestGuard(req({ host: "127.0.0.1:3000" })), null);
    assert.equal(settings.serverLanguage(), "en");

    // 설정에 정하면 브라우저의 언어보다 먼저다.
    const saved = await settingsService.updateSettings({ language: "ko" });
    assert.equal(saved.settings.language, "ko");
    assert.equal(JSON.parse(fs.readFileSync(settings.settingsPath(), "utf8")).language, "ko");
    assert.equal(settings.serverLanguage(), "ko");
    assert.equal(t("settings.language"), "언어");
    assert.equal((await settingsService.updateSettings({ language: "en" })).settings.language, "en");
    settings.resetSettingsCache();
    assert.equal(settings.readSettings().language, "en", "다시 읽어도 같다");
    assert.equal(t("settings.language"), "Language");
    await assert.rejects(settingsService.updateSettings({ language: "fr" }), /ko or en/);

    // 지우면 다시 브라우저의 언어를 따른다. 파일에서 항목이 빠진다.
    assert.equal((await settingsService.updateSettings({ language: null })).settings.language, "en");
    assert.equal("language" in JSON.parse(fs.readFileSync(settings.settingsPath(), "utf8")), false);
    globalThis.__mmcBrowserLanguage = "ko";
    assert.equal(settings.serverLanguage(), "ko");

    // 설정 파일이 깨져 있어도 언어를 묻는 것으로 멈추지 않는다.
    fs.writeFileSync(settings.settingsPath(), "{ 깨진 글");
    settings.resetSettingsCache();
    assert.equal(settings.serverLanguage(), "ko");
  });
});
