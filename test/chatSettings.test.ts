import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { POSIX_MODES, removeTemp, writeFakeCli } from "./fakeCli.ts";
import { DatabaseSync } from "node:sqlite";
import type { AddressInfo } from "node:net";
import { MODEL_SEARCH_OVER, SERVICE_LIMITS, SERVICE_PRESET_GROUPS, SERVICE_PRESETS, matchesModelQuery, serviceBadgeHue, serviceBadgeLetter, serviceColorSlot, SERVICE_BADGE_HUES, targetLabel, type ChatMeeting, type ChatSnapshot, type ChatTargetInfo, type MeetingState } from "../src/lib/chat/types.ts";
import { applySettingsPatch, applyToolSettings, emptySettings, hiddenModelTest, parseSettingsFile, picksModels, resolveServices, serviceConfig, SettingsError, type Settings } from "../src/lib/chat/settings.ts";
import { MODEL_CONTEXT_FIELDS, NO_MODEL_LIST_NOTE, normalizeBaseUrl } from "../src/lib/chat/openaiCompat.ts";
import { estimateServiceCostUsd, withServiceCost } from "../src/lib/chat/pricing.ts";
import { meetingCost, usageCostLabel } from "../src/lib/chat/clientState.ts";
import { parsePipelineText } from "../src/lib/chat/pipelineParse.ts";

/**
 * 설정(settings.json): 도구 셋과 모델 서비스 목록. 서버는 node:http 로 띄운 가짜만 부른다.
 */

const patch = (raw: unknown, base: Settings = emptySettings(), env: Record<string, string | undefined> = {}) => applySettingsPatch(base, raw, env);
const rejects = (raw: unknown, pattern: RegExp, base?: Settings) => assert.throws(() => patch(raw, base), (e: unknown) => e instanceof SettingsError && e.status === 400 && pattern.test(e.message));
const add = (name: string, baseUrl = "http://a.test/v1", base?: Settings, apiKey?: string) => patch({ addService: { name, baseUrl, ...(apiKey ? { apiKey } : {}) } }, base);

describe("설정 — 입력 검증(순수 함수)", () => {
  it("White는 이전 밝은 테마 선택을 유지하고 Dark만 별도로 저장한다", () => {
    const dark = patch({ theme: "dark" });
    assert.equal(dark.theme, "dark");
    for (const theme of ["white", "jhj", "light", null]) {
      assert.equal(patch({ theme }, dark).theme, undefined);
      assert.equal(parseSettingsFile({ version: 2, theme, tools: {}, services: [] }).theme, undefined);
    }
    rejects({ theme: "invalid" }, /White.*Dark/);
  });

  it("적은 항목만 바꾸고 나머지는 그대로 둔다", () => {
    const a = patch({ tools: { codex: { enabled: false } }, defaultTargets: ["claude", "local", "claude"] });
    assert.equal(a.tools.codex.enabled, false);
    assert.equal(a.tools.claude.enabled, true);
    assert.deepEqual(a.defaultTargets, ["claude", "local"]);
    const b = patch({ tools: { codex: { defaultModel: "gpt-x", defaultEffort: "high", addedModels: ["m1", "m1", "org/m2:q4"] } } }, a);
    assert.deepEqual(b.tools.codex, { enabled: false, defaultModel: "gpt-x", defaultEffort: "high", addedModels: ["m1", "org/m2:q4"], hiddenModels: [] });
    assert.deepEqual(b.defaultTargets, ["claude", "local"]);
    const c = patch({ tools: { codex: { defaultModel: null, defaultEffort: "" } }, defaultTargets: null }, b);
    assert.equal(c.tools.codex.defaultModel, undefined);
    assert.equal(c.tools.codex.defaultEffort, undefined);
    assert.deepEqual(c.defaultTargets, []);
  });

  it("서비스 추가: id 를 붙이고, 이름은 꼭 있어야 하며 도구·다른 서비스와 겹치지 않는다", () => {
    const one = add("  My   Ollama ", "http://localhost:11434/v1/");
    assert.equal(one.services.length, 1);
    assert.match(one.services[0].id, /^svc:[a-z0-9]{2,24}$/);
    assert.deepEqual({ ...one.services[0], id: "" }, { id: "", name: "My Ollama", baseUrl: "http://localhost:11434/v1", enabled: true, addedModels: [], hiddenModels: [], modelMode: "auto" });
    const two = add("OpenRouter", "https://openrouter.ai/api/v1", one, "sk-or-1");
    assert.deepEqual(two.services.map((s) => s.name), ["My Ollama", "OpenRouter"]);
    assert.equal(two.services[1].apiKey, "sk-or-1");
    assert.notEqual(two.services[0].id, two.services[1].id);
    assert.equal(add("줄\n바꿈").services[0].name, "줄 바꿈", "줄바꿈·겹친 공백은 한 칸으로");
    for (const bad of ["", "   ", "a".repeat(41), 5, null, "벨\u0007"]) rejects({ addService: { name: bad, baseUrl: "http://a.test/v1" } }, /서비스 이름/);
    rejects({ addService: { name: "my ollama", baseUrl: "http://b.test/v1" } }, /같은 이름/, one);
    rejects({ addService: { name: "codex", baseUrl: "http://b.test/v1" } }, /같은 이름/);
    rejects({ addService: { name: "Claude Code", baseUrl: "http://b.test/v1" } }, /같은 이름/);
    rejects({ addService: { name: "x", baseUrl: "http://b.test/v1", price: 1 } }, /모르는 항목/);
    let many = emptySettings();
    for (let i = 0; i < 20; i += 1) many = add(`s${i}`, "http://a.test/v1", many);
    rejects({ addService: { name: "하나 더", baseUrl: "http://a.test/v1" } }, /20개까지/, many);
    // 여섯 개까지는 id 앞 숫자가 서로 다르다(예전의 배지 색 자리 — 지금 배지 색은 이름에서 정한다).
    assert.equal(new Set(many.services.slice(0, 6).map((s) => serviceColorSlot(s.id))).size, 6);
    assert.equal(serviceColorSlot("local"), 0);
    // 환경변수의 Local 이 첫 색 자리를 쓰고 있으면 새 서비스는 다른 자리부터 받는다.
    assert.notEqual(serviceColorSlot(applySettingsPatch(emptySettings(), { addService: { name: "x", baseUrl: "http://a.test/v1" } }, { MMC_OPENAI_BASE_URL: "http://env.test/v1" }).services[0].id), 0);
  });

  it("서비스 배지: 글자와 색은 이름에서 정해지고, 같은 이름이면 늘 같다", () => {
    assert.equal(serviceBadgeLetter("  ollama "), "O");
    assert.equal(serviceBadgeLetter("로컬 서버"), "로");
    assert.equal(serviceBadgeLetter(""), "?");
    // 대소문자·앞뒤 공백이 달라도 같은 색. 서비스를 지웠다 다시 넣어 id 가 달라져도 이름이 같으면 같다.
    assert.equal(serviceBadgeHue("OpenRouter"), serviceBadgeHue("  openrouter "));
    for (const name of ["Ollama", "LM Studio", "OpenRouter", "로컬 서버", "A", ""]) {
      const hue = serviceBadgeHue(name);
      assert.equal(hue, serviceBadgeHue(name));
      assert.ok(Number.isInteger(hue) && hue >= 0 && hue < 360 && hue % (360 / SERVICE_BADGE_HUES) === 0, `${name}: ${hue}`);
    }
    // 이름이 다르면 대개 색이 다르다(가짓수 안에서). 흔한 이름 넷은 서로 다른 색이다.
    assert.equal(new Set(["Ollama", "LM Studio", "OpenRouter", "OpenAI"].map(serviceBadgeHue)).size, 4);
  });

  it("서버 주소는 http/https 만 받는다", () => {
    assert.equal(add("a", "https://example.test/v1").services[0].baseUrl, "https://example.test/v1");
    for (const bad of ["file:///etc/passwd", "javascript:alert(1)", "ftp://host/v1", "localhost:11434", "http://user:pw@host/v1", 123, "", null, `http://h/${"a".repeat(600)}`]) {
      rejects({ addService: { name: "a", baseUrl: bad } }, /http:\/\/ 또는 https:\/\//);
    }
    const one = add("a");
    const id = one.services[0].id;
    rejects({ services: { [id]: { baseUrl: "ftp://host/v1" } } }, /http:\/\/ 또는 https:\/\//, one);
    rejects({ services: { [id]: { baseUrl: null } } }, /http:\/\/ 또는 https:\/\//, one);
  });

  it("서비스 고치기·지우기: 적은 항목만 바꾸고, 지우면 처음 고를 도구에서도 빠진다", () => {
    const base = patch({ defaultTargets: ["codex"] }, add("B", "http://b.test/v1", add("A")));
    const [a, b] = base.services.map((s) => s.id);
    const withDefault = patch({ defaultTargets: ["codex", a, b] }, base);
    const renamed = patch({ services: { [a]: { name: "A2", enabled: false, defaultModel: "m1", addedModels: ["m1", "m2"], hiddenModels: ["x"] } } }, withDefault);
    assert.deepEqual(renamed.services[0], { id: a, name: "A2", baseUrl: "http://a.test/v1", enabled: false, defaultModel: "m1", addedModels: ["m1", "m2"], hiddenModels: ["x"], modelMode: "auto" });
    assert.deepEqual(renamed.services[1], withDefault.services[1], "다른 서비스는 그대로");
    assert.equal(patch({ services: { [a]: { name: "a2" } } }, renamed).services[0].name, "a2", "자기 이름의 대소문자는 바꿀 수 있다");
    rejects({ services: { [a]: { name: "b" } } }, /같은 이름/, renamed);
    rejects({ services: { [a]: { name: "" } } }, /서비스 이름/, renamed);
    rejects({ services: { [a]: { id: "svc:zz" } } }, /모르는 항목/, renamed);
    const removed = patch({ services: { [a]: null } }, renamed);
    assert.deepEqual(removed.services.map((s) => s.id), [b]);
    assert.deepEqual(removed.defaultTargets, ["codex", b]);
    // 없는 서비스, 서비스 id 가 아닌 것
    assert.throws(() => patch({ services: { "svc:nope1": { enabled: false } } }, removed), (e: unknown) => e instanceof SettingsError && e.status === 404);
    assert.throws(() => patch({ services: { [a]: null } }, removed), (e: unknown) => e instanceof SettingsError && e.status === 404);
    assert.throws(() => patch({ services: { local: { enabled: false } } }, removed), (e: unknown) => e instanceof SettingsError && e.status === 404, "환경변수도 저장한 값도 없는 local");
    rejects({ services: { claude: { enabled: false } } }, /없는 서비스/, removed);
    rejects({ services: { "../x": null } }, /없는 서비스/, removed);
  });

  it("모델 ID 는 길이와 문자를 제한한다", () => {
    const one = add("a");
    const id = one.services[0].id;
    for (const ok of ["llama3.1:8b", "org/model-name_v2", "hf.co/user/model:Q4_K_M", "claude-x[1m]", "a@b+c"]) {
      assert.deepEqual(patch({ services: { [id]: { addedModels: [ok] } } }, one).services[0].addedModels, [ok]);
    }
    for (const bad of ["-rf", "--model", "a b", "a;rm", "a$(x)", "a\"b", "a'b", "a\nb", "", "한글", "a".repeat(201), 5, null]) {
      rejects({ services: { [id]: { addedModels: [bad] } } }, /모델 ID/, one);
    }
    rejects({ services: { [id]: { defaultModel: "bad id" } } }, /모델 ID/, one);
    rejects({ tools: { claude: { defaultModel: "bad id" } } }, /모델 ID/);
    rejects({ tools: { claude: { addedModels: Array.from({ length: 51 }, (_, i) => `m${i}`) } } }, /50개까지/);
    rejects({ tools: { claude: { addedModels: "m1" } } }, /목록이어야/);
    rejects({ tools: { claude: { defaultEffort: "very high" } } }, /생각 수준/);
  });

  it("모르는 항목·도구, 틀린 형은 거절한다", () => {
    const one = add("a");
    const id = one.services[0].id;
    rejects({ tools: { gpt: { enabled: false } } }, /모르는 도구/);
    rejects({ tools: { local: { enabled: false } } }, /모르는 도구/);
    rejects({ tools: { claude: { enabled: "no" } } }, /true\/false/);
    rejects({ tools: { claude: { bin: "/bin/sh" } } }, /모르는 항목/);
    rejects({ local: { baseUrl: "http://a.test/v1" } }, /모르는 항목/);
    rejects({ services: { [id]: { headers: {} } } }, /모르는 항목/, one);
    rejects({ services: { [id]: { enabled: "no" } } }, /true\/false/, one);
    rejects({ services: [] }, /서비스 설정 형식/);
    rejects({ admin: true }, /모르는 항목/);
    rejects({ defaultTargets: ["claude", "gpt"] }, /처음 고를 도구/);
    rejects({ services: { [id]: { apiKey: "has space" } } }, /API 키/, one);
    rejects({ services: { [id]: { apiKey: "" } } }, /API 키/, one);
    rejects({ services: { [id]: { apiKey: "x".repeat(501) } } }, /API 키/, one);
    rejects([], /형식/);
    rejects("x", /형식/);
  });

  it("키: 저장·지우기, 주소가 바뀌면 그 서비스의 키만 지운다", () => {
    const base = add("B", "http://b.test/v1", add("A", "http://a.test/v1", undefined, "sk-aaa"), "sk-bbb");
    const [a, b] = base.services.map((s) => s.id);
    assert.equal(base.services[0].apiKey, "sk-aaa");
    assert.equal(patch({ services: { [a]: { baseUrl: "http://a.test/v1/" } } }, base).services[0].apiKey, "sk-aaa", "같은 주소면 그대로");
    assert.equal(patch({ services: { [a]: { defaultModel: "m" } } }, base).services[0].apiKey, "sk-aaa");
    const moved = patch({ services: { [a]: { baseUrl: "http://c.test/v1" } } }, base);
    assert.equal(moved.services[0].apiKey, undefined, "주소가 바뀌면 지운다");
    assert.equal(moved.services[1].apiKey, "sk-bbb", "다른 서비스의 키는 그대로");
    assert.equal(patch({ services: { [a]: { baseUrl: "http://c.test/v1", apiKey: "sk-ccc" } } }, base).services[0].apiKey, "sk-ccc");
    const cleared = patch({ services: { [b]: { clearApiKey: true } } }, base);
    assert.equal(cleared.services[1].apiKey, undefined);
    assert.equal(cleared.services[1].baseUrl, "http://b.test/v1");
    assert.equal(cleared.services[0].apiKey, "sk-aaa");
  });

  it("단가: 입력·출력을 함께 넣거나 함께 비운다", () => {
    const one = add("a");
    const id = one.services[0].id;
    const priced = patch({ services: { [id]: { priceInputPerM: 0.5, priceOutputPerM: 1.5 } } }, one);
    assert.deepEqual([priced.services[0].priceInputPerM, priced.services[0].priceOutputPerM], [0.5, 1.5]);
    assert.equal(patch({ services: { [id]: { priceOutputPerM: 3 } } }, priced).services[0].priceOutputPerM, 3);
    assert.equal(patch({ services: { [id]: { priceInputPerM: 0, priceOutputPerM: 0 } } }, one).services[0].priceInputPerM, 0, "0 은 값이다");
    const cleared = patch({ services: { [id]: { priceInputPerM: null, priceOutputPerM: null } } }, priced);
    assert.deepEqual([cleared.services[0].priceInputPerM, cleared.services[0].priceOutputPerM], [undefined, undefined]);
    rejects({ services: { [id]: { priceInputPerM: 1 } } }, /함께 넣거나 함께 비워/, one);
    rejects({ services: { [id]: { priceInputPerM: null } } }, /함께 넣거나 함께 비워/, priced);
    for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY, "1.5", 100_001, true]) {
      rejects({ services: { [id]: { priceInputPerM: bad, priceOutputPerM: 1 } } }, /단가는 0 이상/, one);
    }
  });

  it("단가 환산: 단가가 둘 다 있을 때만 셈하고, 서비스 단가로 셈한 값은 '추정'으로 부른다", () => {
    const usage = { inputTokens: 1000, outputTokens: 200, thinkingTokens: 50 };
    assert.equal(estimateServiceCostUsd({ inputPerM: 2, outputPerM: 10 }, usage), 0.004);
    assert.equal(estimateServiceCostUsd({ inputPerM: 0, outputPerM: 0 }, usage), 0);
    assert.equal(estimateServiceCostUsd({ inputPerM: 2 }, usage), undefined);
    assert.equal(estimateServiceCostUsd({}, usage), undefined);
    assert.equal(estimateServiceCostUsd(null, usage), undefined);
    assert.equal(estimateServiceCostUsd({ inputPerM: 2, outputPerM: 10 }, {}), undefined, "토큰 수를 모르면 0 으로 채우지 않는다");
    assert.equal(estimateServiceCostUsd({ inputPerM: 2, outputPerM: 10 }, { outputTokens: 500 }), 0.005);
    assert.deepEqual(withServiceCost(usage, { inputPerM: 2, outputPerM: 10 }), { ...usage, costUsd: 0.004, costEstimated: true, costBasis: "service" });
    assert.deepEqual(withServiceCost(usage, {}), usage, "단가가 없으면 금액 없이 토큰만");
    assert.deepEqual(withServiceCost({ ...usage, costUsd: 9, costEstimated: true }, null), usage, "다른 셈으로 붙은 금액은 남기지 않는다");
    assert.equal(withServiceCost(null, { inputPerM: 2, outputPerM: 10 }), null);
    assert.deepEqual(withServiceCost({ ...usage, costUsd: 0.0012 }, { inputPerM: 2, outputPerM: 10 }), { ...usage, costUsd: 0.0012 }, "서비스가 알려 준 실제 청구액은 그대로");

    assert.equal(usageCostLabel({ costUsd: 0.004, costEstimated: true, costBasis: "service" }), "추정");
    assert.equal(usageCostLabel({ costUsd: 0.004, costEstimated: true }), "환산");
    assert.equal(usageCostLabel({ costUsd: 0.004 }), "비용");
    assert.equal(usageCostLabel({ inputTokens: 5 }), null);
    const run = (target: string, usageOf: object) => ({ id: `${target}-${Math.random()}`, conversationId: "c", turnId: "t", target, kind: "answer", status: "done", text: "x", startedAt: "2026-01-01T00:00:00Z", carry: { mode: "none", turns: 0, chars: 0 }, usage: usageOf }) as never;
    const cost = meetingCost([run("svc:1aa", { inputTokens: 10, costUsd: 0.01, costEstimated: true, costBasis: "service" }), run("svc:2bb", { inputTokens: 10 })]);
    assert.deepEqual(cost.targets.map((t) => [t.target, t.costLabel]), [["svc:1aa", "추정"], ["svc:2bb", undefined]]);
    assert.equal(cost.costLabel, "추정");
    assert.equal(cost.costPartial, true, "단가를 비운 서비스가 섞이면 합계는 일부만이다");
    const mixed = meetingCost([run("svc:1aa", { costUsd: 0.01, costEstimated: true, costBasis: "service" }), run("codex", { costUsd: 0.02, costEstimated: true })]);
    assert.equal(mixed.costLabel, "환산");
  });

  it("환경변수는 기본값, 저장한 값이 우선. 환경변수의 키는 환경변수의 주소에만 싣는다", () => {
    const env = { MMC_OPENAI_BASE_URL: "http://env.test/v1/", MMC_OPENAI_API_KEY: "sk-env", MMC_OPENAI_MODEL: "env-model" };
    assert.deepEqual(resolveServices(emptySettings(), {}), []);
    const [fromEnv] = resolveServices(emptySettings(), env);
    assert.deepEqual(fromEnv, { id: "local", name: "Local", enabled: true, baseUrl: "http://env.test/v1", source: "env", apiKey: "sk-env", apiKeySaved: false, apiKeyFromEnv: true, model: "env-model", addedModels: [], hiddenModels: [] });
    assert.deepEqual(serviceConfig(fromEnv), { baseUrl: "http://env.test/v1", apiKey: "sk-env", model: "env-model" });

    // 환경변수의 Local 은 지울 수 없고, 끄거나 기본 모델을 정하면 그 값만 저장한다(주소는 계속 환경변수).
    assert.throws(() => patch({ services: { local: null } }, emptySettings(), env), (e: unknown) => e instanceof SettingsError && e.status === 400 && /환경변수/.test(e.message));
    const tuned = patch({ services: { local: { enabled: false, defaultModel: "my-model" } } }, emptySettings(), env);
    assert.deepEqual(tuned.services, [{ id: "local", name: "Local", enabled: false, defaultModel: "my-model", addedModels: [], hiddenModels: [] }]);
    const [resolved] = resolveServices(tuned, env);
    assert.deepEqual([resolved.source, resolved.baseUrl, resolved.enabled, resolved.model, resolved.apiKey], ["env", "http://env.test/v1", false, "my-model", "sk-env"]);
    assert.deepEqual(resolveServices(tuned, {}), [], "환경변수가 없어지면 주소가 없는 항목은 목록에 나오지 않는다");

    // 다른 주소를 저장하면 그 주소를 쓰고, 환경변수의 키는 싣지 않는다.
    const moved = patch({ services: { local: { baseUrl: "http://mine.test/v1" } } }, emptySettings(), env);
    const [mine] = resolveServices(moved, env);
    assert.deepEqual([mine.source, mine.baseUrl, mine.apiKey, mine.apiKeyFromEnv, mine.model], ["settings", "http://mine.test/v1", undefined, false, "env-model"]);
    // 환경변수의 주소를 쓰는 중에 키를 저장하면 주소도 함께 저장한다 — 환경변수가 바뀌어도 그 키가 다른 주소로 가지 않는다.
    const keyed = patch({ services: { local: { apiKey: "sk-mine" } } }, emptySettings(), env);
    assert.deepEqual([keyed.services[0].baseUrl, keyed.services[0].apiKey], ["http://env.test/v1", "sk-mine"]);
    const [later] = resolveServices(keyed, { ...env, MMC_OPENAI_BASE_URL: "http://other.test/v1" });
    assert.deepEqual([later.baseUrl, later.apiKey], ["http://env.test/v1", "sk-mine"]);

    // 추가한 서비스는 환경변수의 Local 뒤에 온다. 환경변수의 키·모델은 다른 서비스에 쓰지 않는다.
    const both = resolveServices(add("OpenRouter", "https://openrouter.ai/api/v1"), env);
    assert.deepEqual(both.map((s) => s.name), ["Local", "OpenRouter"]);
    assert.deepEqual([both[1].apiKey, both[1].model, both[1].source], [undefined, undefined, "settings"]);
  });

  it("이전 형식(서버 한 칸)의 파일을 읽으면 첫 서비스 'Local' 이 된다", () => {
    const old = {
      version: 1,
      tools: { claude: { enabled: false }, local: { enabled: true, defaultModel: "llama3.1:8b", addedModels: ["mine:1"], hiddenModels: ["big"] } },
      local: { baseUrl: "http://localhost:11434/v1", apiKey: "sk-old" },
      defaultTargets: ["codex", "local"],
    };
    const read = parseSettingsFile(old);
    assert.equal(read.tools.claude.enabled, false);
    assert.deepEqual(Object.keys(read.tools), ["claude", "codex", "agy", "grok", "copilot", "hermes", "openclaw"]);
    assert.deepEqual(read.services, [{ id: "local", name: "Local", baseUrl: "http://localhost:11434/v1", apiKey: "sk-old", enabled: true, defaultModel: "llama3.1:8b", addedModels: ["mine:1"], hiddenModels: ["big"] }]);
    assert.deepEqual(read.defaultTargets, ["codex", "local"]);
    // version 이 없는 옛 파일도 같다. 서버 칸을 건드린 적이 없으면 서비스를 만들지 않는다.
    assert.deepEqual(parseSettingsFile({ tools: { codex: { enabled: false } }, local: {} }).services, []);
    assert.deepEqual(parseSettingsFile({}), emptySettings());
    // 주소 없이 끄기만 한 칸은 남긴다 — 환경변수의 Local 이 조용히 다시 켜지지 않게.
    const offOnly = parseSettingsFile({ version: 1, tools: { local: { enabled: false } } });
    assert.deepEqual(offOnly.services, [{ id: "local", name: "Local", enabled: false, addedModels: [], hiddenModels: [] }]);
    assert.equal(resolveServices(offOnly, { MMC_OPENAI_BASE_URL: "http://env.test/v1" })[0].enabled, false);
    // 새 형식은 그대로 읽고, 틀린 값은 던진다.
    const now = add("B", "http://b.test/v1", read);
    assert.deepEqual(parseSettingsFile(JSON.parse(JSON.stringify({ version: 2, ...now }))), now);
    assert.throws(() => parseSettingsFile({ version: 2, services: [{ id: "svc:1aa", name: "x" }] }), /서버 주소가 없습니다/);
    assert.throws(() => parseSettingsFile({ version: 2, services: [{ id: "bad", name: "x", baseUrl: "http://a.test/v1" }] }), /서비스 id/);
    assert.throws(() => parseSettingsFile({ version: 2, services: [{ id: "svc:1aa", name: "x", baseUrl: "http://a.test/v1" }, { id: "svc:1aa", name: "y", baseUrl: "http://a.test/v1" }] }), /서비스 id/);
    assert.throws(() => parseSettingsFile({ version: 2, local: { baseUrl: "http://a.test/v1" } }), /모르는 항목/);
    assert.throws(() => parseSettingsFile({ version: 1, tools: { gpt: {} } }), /모르는 도구/);
  });

  it("이름: 서비스는 지금 이름이나 기록에 남은 이름, 모르면 기본 글", () => {
    assert.equal(targetLabel("claude"), "Claude Code");
    assert.equal(targetLabel("claude", { claude: "다른 이름" }), "Claude Code");
    assert.equal(targetLabel("svc:1aa", { "svc:1aa": "My Ollama" }), "My Ollama");
    assert.equal(targetLabel("svc:1aa"), "서비스");
    assert.equal(targetLabel("local"), "Local");
    assert.equal(targetLabel("local", { local: "집 서버" }), "집 서버");
  });

  it("단계를 글로 적기: 서비스는 이름으로 찾고, '로컬' 같은 일반 이름은 맞는 서비스로 돌린다", () => {
    const services = [{ id: "svc:1aa" as const, name: "My Ollama" }, { id: "svc:2bb" as const, name: "Open Router" }];
    assert.deepEqual(parsePipelineText("클로드는 조사, open router는 초안, My Ollama: 검토", services).steps, [
      { target: "claude", role: "조사" }, { target: "svc:2bb", role: "초안" }, { target: "svc:1aa", role: "검토" },
    ]);
    assert.deepEqual(parsePipelineText("올라마는 요약, 로컬은 검토", services).steps, [{ target: "svc:1aa", role: "요약" }, { target: "svc:1aa", role: "검토" }], "이름이 맞는 서비스, 없으면 첫 서비스");
    assert.deepEqual(parsePipelineText("로컬은 검토", [{ id: "svc:2bb", name: "Open Router" }, { id: "local", name: "집 서버" }]).steps, [{ target: "local", role: "검토" }], "옛 한 칸(local)이 있으면 그쪽");
    assert.deepEqual(parsePipelineText("로컬은 검토").steps, [{ target: "local", role: "검토" }], "서비스 목록을 주지 않으면 예전처럼 local");
  });

  it("도구 정보에 얹기: 숨김·추가·기본 모델·기본 생각 수준", () => {
    const info: ChatTargetInfo = {
      id: "codex", label: "Codex", available: true, defaultModel: "a",
      models: [{ id: "a", label: "A", efforts: ["low", "high"], defaultEffort: "low" }, { id: "b", label: "B", efforts: ["low"] }, { id: "c", label: "C" }],
    };
    const tool = (over: object) => ({ enabled: true, addedModels: [], hiddenModels: [], ...over });
    assert.deepEqual(applyToolSettings(info, tool({})), info);
    const hidden = applyToolSettings(info, tool({ hiddenModels: ["b", "zzz"], addedModels: ["custom-1", "a"] }));
    assert.deepEqual(hidden.models?.map((m) => m.id), ["a", "c", "custom-1"]);
    assert.deepEqual(hidden.models?.at(-1), { id: "custom-1", label: "custom-1" });
    assert.equal(hidden.requiresModel, undefined);
    const pinned = applyToolSettings(info, tool({ defaultModel: "b", hiddenModels: ["b"], defaultEffort: "high" }));
    assert.equal(pinned.defaultModel, "b");
    assert.equal(pinned.requiresModel, true, "기본 모델을 정하면 늘 모델을 적어 보낸다");
    assert.ok(pinned.models?.some((m) => m.id === "b"), "기본 모델은 숨기지 않는다");
    assert.equal(pinned.defaultEffort, "high");
    assert.equal(pinned.models?.find((m) => m.id === "a")?.defaultEffort, "high");
    assert.equal(pinned.models?.find((m) => m.id === "b")?.defaultEffort, undefined, "받지 않는 모델에는 적지 않는다");
    const custom = applyToolSettings(info, tool({ defaultModel: "not-listed" }));
    assert.deepEqual(custom.models?.at(-1), { id: "not-listed", label: "not-listed" });
    const off: ChatTargetInfo = { id: "agy", label: "Agy", available: false, reason: "설치 안 됨" };
    assert.deepEqual(applyToolSettings(off, tool({ addedModels: ["x"] })), off);
  });

  it("context length 직접 넣기: 모델마다 토큰 수(정수)를 넣고, null 로 지운다. 틀린 값은 거절한다", () => {
    const one = patch({ tools: { claude: { modelContext: { opus: 1_000_000, "org/m2:q4": 32_768 } } } });
    assert.deepEqual(one.tools.claude.modelContext, { opus: 1_000_000, "org/m2:q4": 32_768 });
    assert.equal(one.tools.codex.modelContext, undefined);
    // 적은 모델만 바꾸고 나머지는 그대로.
    const two = patch({ tools: { claude: { modelContext: { opus: 200_000 } } } }, one);
    assert.deepEqual(two.tools.claude.modelContext, { opus: 200_000, "org/m2:q4": 32_768 });
    const three = patch({ tools: { claude: { modelContext: { opus: null, "never-there": null } } } }, two);
    assert.deepEqual(three.tools.claude.modelContext, { "org/m2:q4": 32_768 });
    // 남은 것이 없으면 항목을 두지 않는다.
    assert.equal("modelContext" in patch({ tools: { claude: { modelContext: { "org/m2:q4": null } } } }, three).tools.claude, false);
    for (const bad of [0, -1, 1.5, "200000", true, Number.NaN, 100_000_001, [1]]) rejects({ tools: { claude: { modelContext: { opus: bad } } } }, /context length/);
    for (const bad of ["200000", 5, [], null]) rejects({ tools: { claude: { modelContext: bad } } }, /context length/);
    rejects({ tools: { claude: { modelContext: { "띄어 쓴 이름": 1000 } } } }, /모델/);
    rejects({ tools: { claude: { modelContext: Object.fromEntries(Array.from({ length: 201 }, (_, i) => [`m-${i}`, 1000])) } } }, /200개까지/);

    // 서비스도 같다. 파일에 적고 다시 읽어도 남는다.
    const base = add("A");
    const id = base.services[0].id;
    const svc = patch({ services: { [id]: { modelContext: { "fake-small": 8192 } } } }, base);
    assert.deepEqual(svc.services[0].modelContext, { "fake-small": 8192 });
    assert.deepEqual(resolveServices(svc, {})[0].modelContext, { "fake-small": 8192 });
    assert.deepEqual(parseSettingsFile(JSON.parse(JSON.stringify({ version: 2, ...svc }))).services[0].modelContext, { "fake-small": 8192 });
    assert.equal("modelContext" in patch({ services: { [id]: { modelContext: { "fake-small": null } } } }, svc).services[0], false);
    rejects({ services: { [id]: { modelContext: { "fake-small": "8K" } } } }, /context length/, base);
    assert.throws(() => parseSettingsFile({ version: 2, tools: { claude: { modelContext: { opus: "많음" } } } }), /context length/);
  });

  it("출발점: 묶음 셋으로 나뉘고, 주소는 다듬지 않아도 되는 http(s) 주소다. docs/SERVICES.md 의 표와 같은 주소다", () => {
    assert.deepEqual(SERVICE_PRESET_GROUPS.map((g) => g.key), ["local", "cloud", "custom"]);
    assert.equal(new Set(SERVICE_PRESETS.map((p) => p.key)).size, SERVICE_PRESETS.length);
    for (const preset of SERVICE_PRESETS) {
      assert.ok(SERVICE_PRESET_GROUPS.some((g) => g.key === preset.group), preset.key);
      if (preset.group === "custom") {
        assert.deepEqual([preset.name, preset.baseUrl], ["", ""]);
        continue;
      }
      assert.ok(preset.name && preset.name.length <= SERVICE_LIMITS.nameChars, preset.key);
      assert.equal(normalizeBaseUrl(preset.baseUrl), preset.baseUrl, preset.key);
      assert.equal(preset.baseUrl.startsWith(preset.group === "local" ? "http://localhost:" : "https://"), true, preset.key);
      // 그 이름·주소 그대로 추가할 수 있다(도구 이름과 겹치지 않는다).
      assert.equal(add(preset.name, preset.baseUrl).services[0].baseUrl, preset.baseUrl);
    }
    assert.deepEqual(SERVICE_PRESETS.filter((p) => p.group === "custom").length, 1);
    const doc = fs.readFileSync(path.join(import.meta.dirname, "../docs/SERVICES.md"), "utf8");
    for (const preset of SERVICE_PRESETS) if (preset.baseUrl) assert.ok(doc.includes(`\`${preset.baseUrl}\``), `docs/SERVICES.md 에 ${preset.key} 의 주소가 있어야 한다`);
  });

  it("모델이 아주 많은 서비스: 고른 것만 보이는 방식. 기본 모델은 늘 보이고, 직접 넣은 모델도 보인다", () => {
    assert.deepEqual([picksModels(undefined, 500), picksModels("picked", 1), picksModels("auto", SERVICE_LIMITS.pickModelsOver), picksModels("auto", SERVICE_LIMITS.pickModelsOver + 1)], [false, true, false, true]);
    const ids = Array.from({ length: 40 }, (_, i) => `m${i + 1}`);
    const info: ChatTargetInfo = { id: "svc:1aaaaaaaa", label: "많은 서버", available: true, requiresModel: true, defaultModel: "m1", models: ids.map((id) => ({ id, label: id })) };
    const base = { addedModels: [], hiddenModels: [] };
    // 새로 추가한 서비스(auto)가 30개 넘게 돌려주면 처음에는 기본 모델만 보인다.
    assert.deepEqual(applyToolSettings(info, { ...base, modelMode: "auto" }).models?.map((m) => m.id), ["m1"]);
    const picked = applyToolSettings(info, { ...base, modelMode: "picked", shownModels: ["m7", "m30", "없는-모델"], addedModels: ["extra"] });
    assert.deepEqual(picked.models?.map((m) => m.id), ["m1", "m7", "m30", "extra"]);
    assert.equal(picked.defaultModel, "m1");
    // 기본 모델을 정해 두면 그 모델이 늘 보인다(서버 목록의 첫 모델은 고르지 않았으면 빠진다).
    const withDefault = applyToolSettings(info, { ...base, modelMode: "picked", defaultModel: "m9", shownModels: ["m7"] });
    assert.deepEqual([withDefault.models?.map((m) => m.id), withDefault.defaultModel], [["m7", "m9"], "m9"]);
    const hide = hiddenModelTest(info, { ...base, modelMode: "picked", shownModels: ["m7"] });
    assert.deepEqual([hide("m1"), hide("m7"), hide("m8")], [false, false, true]);
    // 방식이 없으면(예전 서비스) 숨긴 것만 빠진다 — 개수가 많아도 그대로다.
    assert.equal(applyToolSettings(info, { ...base, hiddenModels: ["m2"] }).models?.length, 39);
    // 저장: picked 와 shownModels 는 서비스 항목에 남고, all 로 돌리면 항목이 사라진다.
    const one = add("a");
    const id = one.services[0].id;
    const saved = patch({ services: { [id]: { modelMode: "picked", shownModels: ["m7", "m7", "m8"] } } }, one);
    assert.deepEqual([saved.services[0].modelMode, saved.services[0].shownModels], ["picked", ["m7", "m8"]]);
    assert.deepEqual(parseSettingsFile(JSON.parse(JSON.stringify({ version: 2, services: saved.services }))).services, saved.services);
    const back = patch({ services: { [id]: { modelMode: "all", shownModels: [] } } }, saved);
    assert.deepEqual(["modelMode" in back.services[0], "shownModels" in back.services[0]], [false, false]);
    rejects({ services: { [id]: { modelMode: "some" } } }, /보이는 방식/, one);
    rejects({ services: { [id]: { shownModels: Array.from({ length: 201 }, (_, i) => `m${i}`) } } }, /200개까지/, one);
    // 찾기: 이름·ID 어디에 있어도, 대소문자 없이.
    assert.equal(MODEL_SEARCH_OVER, 12);
    assert.deepEqual(["GPT", "luna", " ", "없음"].map((q) => matchesModelQuery({ id: "openai/gpt-6-luna", label: "GPT-6 Luna" }, q)), [true, true, true, false]);
  });
});

// ── 파일·서비스 ────────────────────────────────────────────────────────

const KEY = "sk-settings-secret-98765";
const KEY_B = "sk-second-secret-43210";
let delayMs = 15;
let requests: { method: string; url: string; auth: string | undefined; model?: string; messages?: number; last?: string }[] = [];
/** /many/v1/models 가 돌려줄 모델 수. */
let manyCount = 300;
const manyIds = () => Array.from({ length: manyCount }, (_, i) => `vendor-${String.fromCharCode(97 + (i % 26))}/model-${String(i + 1).padStart(3, "0")}`);

/**
 * 가짜 서버 하나가 주소 여럿을 서로 다른 서비스처럼 받는다: /v1, /b/v1(모델 한 개), /many/v1(모델 manyCount 개),
 * /nolist/v1(`/models` 가 404 — 답은 한다). /locked 는 키를 되돌려 적은 401.
 */
function startFakeServer(): Promise<http.Server> {
  const server = http.createServer((req, res) => {
    // 조각 경계에서 한글이 깨지지 않게 바이트로 모아 한 번에 읽는다.
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => { chunks.push(chunk); });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const body = raw ? (JSON.parse(raw) as { model?: string; messages?: { content?: string }[] }) : null;
      requests.push({ method: req.method ?? "", url: req.url ?? "", auth: req.headers.authorization, ...(body?.model ? { model: body.model } : {}), ...(body?.messages ? { messages: body.messages.length, last: body.messages.at(-1)?.content ?? "" } : {}) });
      if (req.url === "/many/v1/models") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ data: manyIds().map((id) => ({ id })) }));
        return;
      }
      if (req.url === "/nolist/v1/models") {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ detail: "Not Found" }));
        return;
      }
      if (req.url === "/ctx/v1/models") {
        // context length 를 싣는 이름들(docs/SERVICES.md). 없는 항목, 숫자가 아닌 값, 0 은 값이 없는 것으로 읽는다.
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ data: [
          { id: "ctx-a", context_length: 131072 },
          { id: "ctx-b", max_context_length: 32768 },
          { id: "ctx-c", context_window: 8192 },
          { id: "ctx-d", max_model_len: 65536 },
          { id: "ctx-e" },
          { id: "ctx-f", context_length: "큰 값" },
          { id: "ctx-g", context_length: 0, n_ctx: 4096 },
          { id: "ctx-h", context_length: 200000, max_model_len: 1 },
        ] }));
        return;
      }
      if (req.url === "/v1/models" || req.url === "/b/v1/models") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ data: req.url.startsWith("/b/") ? [{ id: "b-one" }] : [{ id: "fake-small" }, { id: "fake-large" }] }));
        return;
      }
      if (req.url === "/locked/models") {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: `invalid api key ${req.headers.authorization ?? ""}` } }));
        return;
      }
      if (req.url === "/locked/chat/completions") {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: `bad key ${req.headers.authorization ?? ""}` } }));
        return;
      }
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const send = (obj: unknown) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
      const side = req.url?.startsWith("/b/") ? "B " : "";
      setTimeout(() => {
        send({ model: body?.model, choices: [{ delta: { content: `${side}첫 조각 ` } }] });
        setTimeout(() => {
          if (res.destroyed) return;
          send({ model: body?.model, choices: [{ delta: { content: "끝" } }] });
          send({ model: body?.model, choices: [], usage: { prompt_tokens: 1000, completion_tokens: 200 } });
          res.write("data: [DONE]\n\n");
          res.end();
        }, delayMs);
      }, 10);
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

/** 아무도 듣지 않는 포트의 주소. 잠깐 열었다 닫은 포트를 쓴다. */
async function closedBase(): Promise<string> {
  const probe = http.createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", () => resolve()));
  const port = (probe.address() as AddressInfo).port;
  await new Promise((resolve) => probe.close(resolve));
  return `http://127.0.0.1:${port}/v1`;
}

type Service = typeof import("../src/lib/chat/service.ts");
type SettingsService = typeof import("../src/lib/chat/settingsService.ts");
type SettingsModule = typeof import("../src/lib/chat/settings.ts");
type Meetings = typeof import("../src/lib/chat/meetingService.ts");
type Runner = typeof import("../src/lib/chat/runner.ts");
type Db = typeof import("../src/lib/chat/db.ts");
type LocalTool = typeof import("../src/lib/chat/localTool.ts");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "chat-settings-test-"));
let service: Service;
let settingsService: SettingsService;
let settings: SettingsModule;
let meetings: Meetings;
let runner: Runner;
let db: Db;
let localTool: LocalTool;
let server: http.Server;
let base = "";
let baseB = "";
let caseNo = 0;
let reqNo = 0;
const rid = () => `settings-${Date.now()}-${++reqNo}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitRunsDone(conversationId: string, timeoutMs = 15_000): Promise<ChatSnapshot> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const snap = await service.getSnapshot(conversationId);
    if (snap.runs.length && snap.runs.every((r) => r.status !== "running")) return snap;
    await sleep(30);
  }
  throw new Error("timeout waiting for runs");
}

async function waitMeeting(conversationId: string, want: MeetingState | ((m: ChatMeeting, snap: ChatSnapshot) => boolean), timeoutMs = 15_000): Promise<ChatSnapshot> {
  const start = Date.now();
  let last: ChatSnapshot | null = null;
  while (Date.now() - start < timeoutMs) {
    const snap = await service.getSnapshot(conversationId);
    last = snap;
    const ok = typeof want === "function" ? want(snap.meeting!, snap) : snap.meeting!.state === want && snap.runs.every((r) => r.status !== "running");
    if (ok) return snap;
    await sleep(30);
  }
  throw new Error(`timeout: ${JSON.stringify(last?.meeting)} runs=${last?.runs.map((r) => r.status).join(",")}`);
}

/** 서비스를 하나 추가하고 그 id 를 돌려준다. */
async function addService(name: string, baseUrl: string, apiKey?: string): Promise<`svc:${string}`> {
  const saved = await settingsService.updateSettings({ addService: { name, baseUrl, ...(apiKey ? { apiKey } : {}) } });
  assert.match(saved.createdServiceId ?? "", /^svc:/);
  return saved.createdServiceId as `svc:${string}`;
}

const posts = () => requests.filter((r) => r.method === "POST");

describe("설정 — 파일과 적용(가짜 HTTP 서버)", () => {
  const saved = { ...process.env };

  before(async () => {
    server = await startFakeServer();
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    base = `${origin}/v1`;
    baseB = `${origin}/b/v1`;
    const binDir = path.join(root, "bin");
    fs.mkdirSync(binDir, { recursive: true });
    process.env.MMC_CODEX_BIN = writeFakeCli(binDir, "codex", "process.exit(0);");
    process.env.MMC_CLAUDE_BIN = path.join(binDir, "없는-claude");
    process.env.MMC_AGY_BIN = path.join(binDir, "없는-agy");
    process.env.PATH = "/usr/bin:/bin";
    process.env.MMC_CWD = root;
    process.env.MMC_TOOL_HOME = path.join(root, "home");
    process.env.MMC_UPLOAD_DIR = path.join(root, "uploads");
    process.env.MMC_WORK_DIR = path.join(root, "work");
    process.env.MMC_CODEX_SESSIONS_DIR = path.join(root, "codex-sessions");
    delete process.env.MMC_OPENAI_BASE_URL;
    delete process.env.MMC_OPENAI_API_KEY;
    delete process.env.MMC_OPENAI_MODEL;
    service = await import("../src/lib/chat/service.ts");
    settingsService = await import("../src/lib/chat/settingsService.ts");
    settings = await import("../src/lib/chat/settings.ts");
    meetings = await import("../src/lib/chat/meetingService.ts");
    runner = await import("../src/lib/chat/runner.ts");
    db = await import("../src/lib/chat/db.ts");
    localTool = await import("../src/lib/chat/localTool.ts");
  });

  beforeEach(() => {
    caseNo += 1;
    runner.resetChatRuntimeForTests();
    localTool.resetLocalModelsCache();
    settings.resetSettingsCache();
    process.env.MMC_HOME = path.join(root, `home-${caseNo}`);
    process.env.MMC_DB = path.join(root, `case-${caseNo}.sqlite3`);
    process.env.MMC_RUN_DIR = path.join(root, `logs-${caseNo}`);
    delete process.env.MMC_OPENAI_BASE_URL;
    delete process.env.MMC_OPENAI_API_KEY;
    delete process.env.MMC_OPENAI_MODEL;
    runner.configureChat({ summarizer: null });
    delayMs = 15;
    manyCount = 300;
    requests = [];
  });

  after(async () => {
    runner.resetChatRuntimeForTests();
    await new Promise((resolve) => server.close(resolve));
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    removeTemp(root);
  });

  it("파일이 없으면 빈 설정, 저장하면 0600 파일(형식 2), 깨진 파일은 오류", async () => {
    assert.deepEqual(settings.readSettings(), emptySettings());
    assert.equal(fs.existsSync(settings.settingsPath()), false);
    await settingsService.updateSettings({ tools: { agy: { enabled: false } }, defaultTargets: ["codex"] });
    const file = settings.settingsPath();
    assert.equal(file, path.join(process.env.MMC_HOME!, "settings.json"));
    if (POSIX_MODES) assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(fs.readdirSync(path.dirname(file)).filter((f) => f.includes("tmp")), [], "임시 파일을 남기지 않는다");
    // 넓게 열린 권한의 옛 파일을 덮어써도 0600 이 된다.
    if (POSIX_MODES) fs.chmodSync(file, 0o644);
    const id = await addService("A", base, KEY);
    if (POSIX_MODES) assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    const stored = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.equal(stored.version, 2);
    assert.deepEqual(Object.keys(stored).sort(), ["defaultTargets", "services", "tools", "version"]);
    assert.deepEqual(Object.keys(stored.tools), ["claude", "codex", "agy", "grok", "copilot", "hermes", "openclaw"]);
    assert.deepEqual(stored.services, [{ id, name: "A", enabled: true, addedModels: [], hiddenModels: [], baseUrl: base, apiKey: KEY }]);
    assert.deepEqual(stored.defaultTargets, ["codex"]);
    // 다시 읽어도 같다(파일 → 설정 → 파일).
    settings.resetSettingsCache();
    assert.deepEqual(settings.readSettings().services, stored.services);
    assert.equal(settings.readSettings().tools.agy.enabled, false);

    fs.writeFileSync(file, "{ 깨진 글");
    settings.resetSettingsCache();
    assert.throws(() => settings.readSettings(), (e: unknown) => e instanceof SettingsError && e.status === 500 && /설정 파일을 읽지 못했습니다/.test(e.message));
    await assert.rejects(service.listTargets(), /설정 파일을 읽지 못했습니다/);
    fs.writeFileSync(file, JSON.stringify({ version: 2, tools: { claude: { enabled: "예" } } }));
    settings.resetSettingsCache();
    assert.throws(() => settings.readSettings(), /설정 파일을 읽지 못했습니다/);
    fs.writeFileSync(file, JSON.stringify({ version: 2, services: [{ id: "svc:1aa", name: "주소 없음" }] }));
    settings.resetSettingsCache();
    assert.throws(() => settings.readSettings(), /설정 파일을 읽지 못했습니다/);
  });

  it("잘못된 요청은 저장하지 않는다", async () => {
    await settingsService.updateSettings({ tools: { codex: { addedModels: ["keep-me"] } } });
    const id = await addService("A", base);
    const before = fs.readFileSync(settings.settingsPath(), "utf8");
    const bad = [
      { tools: { codex: { addedModels: ["ok", "bad id"] } }, addService: { name: "B", baseUrl: "http://fine.test/v1" } },
      { addService: { name: "B", baseUrl: "file:///etc/passwd" } },
      { addService: { name: "a", baseUrl: "http://fine.test/v1" } },
      { services: { [id]: { name: "B", priceInputPerM: 1 } } },
      { local: { baseUrl: "http://fine.test/v1" } },
    ];
    for (const body of bad) await assert.rejects(settingsService.updateSettings(body), (e: unknown) => service.toHttpError(e).status === 400);
    await assert.rejects(settingsService.updateSettings({ services: { "svc:nope1": { enabled: false } } }), (e: unknown) => service.toHttpError(e).status === 404);
    assert.equal(fs.readFileSync(settings.settingsPath(), "utf8"), before);
  });

  it("도구 끄기: 고르는 곳에서 빠지고 보낼 수 없다. 설정 화면에는 상태가 남는다", async () => {
    // 등록한 서비스가 없으면 고르는 곳에는 설치된 도구만 나온다(이 시험에서 설치된 것은 Codex 뿐이다).
    assert.deepEqual((await service.listTargets()).map((t) => `${t.id}:${t.available}`), ["codex:true"]);
    assert.deepEqual(await service.targetInfo("local"), { id: "local", label: "Local", available: false, reason: "설정 안 됨" });
    const { settings: view } = await settingsService.updateSettings({ tools: { codex: { enabled: false }, claude: { enabled: false } }, defaultTargets: ["codex", "agy"] });
    assert.deepEqual((await service.listTargets()).map((t) => t.id), []);
    assert.deepEqual(service.defaultTargets(), ["agy"], "끈 도구는 처음 고를 도구에서도 빠진다");
    assert.deepEqual(view.tools.map((t) => t.id), ["claude", "codex", "agy", "grok", "copilot", "hermes", "openclaw"]);
    assert.deepEqual(view.services, []);
    const byId = Object.fromEntries(view.tools.map((t) => [t.id, t]));
    assert.deepEqual([byId.codex.enabled, byId.codex.available], [false, true]);
    assert.deepEqual([byId.claude.enabled, byId.claude.available, byId.claude.reason], [false, false, "설치 안 됨"]);
    const conv = service.createConversation();
    await assert.rejects(service.sendTurn(conv.id, { text: "q", targets: [{ id: "codex" }], clientRequestId: rid() }), (e: unknown) => {
      const err = service.toHttpError(e);
      return err.status === 400 && /설정에서 꺼 둔 도구/.test(String(err.body.error));
    });
    await assert.rejects(service.sendTurn(conv.id, { text: "q", targets: [{ id: "local" }], clientRequestId: rid() }), (e: unknown) => {
      const err = service.toHttpError(e);
      return err.status === 400 && /Local: 설정 안 됨/.test(String(err.body.error));
    });
    await settingsService.updateSettings({ tools: { codex: { enabled: true } } });
    assert.deepEqual((await service.listTargets()).map((t) => t.id), ["codex"]);
  });

  it("이전 형식의 settings.json 을 그대로 읽어 쓴다: Local 이 첫 서비스가 되고, 다음 저장부터 새 형식", async () => {
    const file = settings.settingsPath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ version: 1, tools: { agy: { enabled: false }, local: { enabled: true, defaultModel: "fake-large", addedModels: ["mine:1"], hiddenModels: [] } }, local: { baseUrl: base, apiKey: KEY }, defaultTargets: ["local"] }), { mode: 0o600 });
    settings.resetSettingsCache();
    const targets = await service.listTargets();
    assert.deepEqual(targets.map((t) => `${t.id}:${t.label}:${t.available}`), ["codex:Codex:true", "local:Local:true"]);
    assert.deepEqual(targets[1].models?.map((m) => m.id), ["fake-small", "fake-large", "mine:1"]);
    assert.equal(targets[1].defaultModel, "fake-large");
    assert.deepEqual(service.defaultTargets(), ["local"]);
    const view = await settingsService.getSettingsView();
    assert.deepEqual(view.services.map((s) => [s.id, s.name, s.baseUrl, s.source, s.apiKeySaved]), [["local", "Local", base, "settings", true]]);
    assert.ok(!JSON.stringify(view).includes(KEY));
    // 읽기만 해서는 파일을 바꾸지 않는다.
    assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).version, 1);

    const conv = service.createConversation();
    const sent = await service.sendTurn(conv.id, { text: "q", targets: [{ id: "local" }], clientRequestId: rid() });
    assert.equal(sent.runs[0].model, "fake-large");
    assert.equal(sent.runs[0].targetLabel, "Local");
    const run = (await waitRunsDone(conv.id)).runs[0];
    assert.equal(run.status, "done");
    assert.deepEqual(posts().map((r) => [r.url, r.auth, r.model]), [["/v1/chat/completions", `Bearer ${KEY}`, "fake-large"]]);

    // 서비스를 하나 더하면 Local 뒤에 붙고, 파일은 새 형식으로 바뀐다(옛 값은 그대로 옮겨진다).
    const added = await addService("B", baseB);
    const stored = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.equal(stored.version, 2);
    assert.equal(stored.local, undefined);
    assert.equal(stored.tools.local, undefined);
    assert.deepEqual(stored.services.map((s: { id: string }) => s.id), ["local", added]);
    assert.deepEqual(stored.services[0], { id: "local", name: "Local", enabled: true, addedModels: ["mine:1"], hiddenModels: [], baseUrl: base, apiKey: KEY, defaultModel: "fake-large" });
    assert.equal(stored.tools.agy.enabled, false);
    // 옮겨 온 Local 도 다른 서비스처럼 이름을 바꾸고 지울 수 있다. 지워도 옛 답은 남은 이름으로 읽힌다.
    await settingsService.updateSettings({ services: { local: { name: "집 서버" } } });
    assert.equal((await service.targetInfo("local")).label, "집 서버");
    await settingsService.updateSettings({ services: { local: null } });
    assert.deepEqual((await service.listTargets()).map((t) => t.id), ["codex", added]);
    assert.equal((await service.getSnapshot(conv.id)).runs[0].targetLabel, "Local");
  });

  it("옛 대화 DB(target_label 칸이 없던 때)의 Local 답도 열린다", async () => {
    // 앞 판의 chat_runs 표를 그대로 만든다(칸 하나가 없다). 그 위에 지금 코드가 열어 칸을 더한다.
    const file = process.env.MMC_DB!;
    const conv = service.createConversation();
    const a = await addService("A", base);
    const made = await service.sendTurn(conv.id, { text: "옛 질문", targets: [{ id: a }], clientRequestId: rid() });
    await waitRunsDone(conv.id);
    db.closeChatDb();
    const raw = new DatabaseSync(file);
    raw.exec(`UPDATE chat_runs SET target = 'local'`);
    raw.exec(`ALTER TABLE chat_runs DROP COLUMN target_label`);
    assert.ok(!(raw.prepare(`PRAGMA table_info(chat_runs)`).all() as { name: string }[]).some((c) => c.name === "target_label"));
    raw.close();

    const snap = await service.getSnapshot(conv.id);
    assert.deepEqual(snap.runs.map((r) => [r.id, r.target, r.targetLabel, r.status, r.text]), [[made.runs[0].id, "local", undefined, "done", "첫 조각 끝"]]);
    assert.deepEqual(snap.conversation.participants, ["local"]);
    assert.equal(snap.conversation.participantLabels, undefined);
    assert.equal(targetLabel(snap.runs[0].target, snap.conversation.participantLabels), "Local", "이름이 남지 않은 옛 답은 Local 로 보인다");
    assert.ok((db.chatDb().prepare(`PRAGMA table_info(chat_runs)`).all() as { name: string }[]).some((c) => c.name === "target_label"));
    // 지금은 local 서비스가 없다 — 옛 대화는 열리고, 그 대상으로 새로 보내는 것만 막힌다.
    await assert.rejects(service.sendTurn(conv.id, { text: "새 질문", targets: [{ id: "local" }], clientRequestId: rid() }), /Local: 설정 안 됨/);
  });

  it("서비스 둘: 고르는 곳에 둘 다 나오고, 요청과 키는 각자의 주소로만 간다. 이어 묻기는 그 서비스와 주고받은 것만 싣는다", async () => {
    const a = await addService("가 서버", `${base}/`, KEY);
    const b = await addService("나 서버", baseB);
    requests = [];
    localTool.resetLocalModelsCache();
    const targets = await service.listTargets();
    assert.deepEqual(targets.map((t) => `${t.id}:${t.label}`), ["codex:Codex", `${a}:가 서버`, `${b}:나 서버`]);
    const byId = Object.fromEntries(targets.map((t) => [t.id, t]));
    assert.deepEqual([byId[a].available, byId[a].requiresModel, byId[a].defaultModel, byId[a].models?.map((m) => m.id)], [true, true, "fake-small", ["fake-small", "fake-large"]]);
    assert.deepEqual([byId[b].available, byId[b].defaultModel, byId[b].models?.map((m) => m.id)], [true, "b-one", ["b-one"]]);
    assert.deepEqual(requests.map((r) => [r.url, r.auth]).sort(), [["/b/v1/models", undefined], ["/v1/models", `Bearer ${KEY}`]]);
    await settingsService.updateSettings({ defaultTargets: [b, "codex", a] });
    requests = [];
    assert.deepEqual(service.defaultTargets(), [b, "codex", a]);

    const conv = service.createConversation();
    const sent = await service.sendTurn(conv.id, { text: "첫 질문", targets: [{ id: a }, { id: b }], clientRequestId: rid() });
    assert.deepEqual(sent.runs.map((r) => [r.target, r.targetLabel, r.model]), [[a, "가 서버", "fake-small"], [b, "나 서버", "b-one"]]);
    const first = await waitRunsDone(conv.id);
    assert.deepEqual(first.runs.map((r) => [r.status, r.text]), [["done", "첫 조각 끝"], ["done", "B 첫 조각 끝"]]);
    assert.deepEqual(posts().map((r) => [r.url, r.auth, r.model, r.messages]).sort(), [["/b/v1/chat/completions", undefined, "b-one", 1], ["/v1/chat/completions", `Bearer ${KEY}`, "fake-small", 1]]);
    assert.deepEqual(first.conversation.participants, [a, b]);
    assert.deepEqual(first.conversation.participantLabels, { [a]: "가 서버", [b]: "나 서버" });

    // 한 서비스에만 이어 묻는다: 그 서비스의 앞 질문·답 + 새 질문(다른 서비스의 답은 새 질문 앞에 붙는다).
    requests = [];
    await service.sendTurn(conv.id, { text: "이어서", targets: [{ id: b, model: "b-one" }], clientRequestId: rid() });
    const second = await waitRunsDone(conv.id);
    assert.deepEqual(posts().map((r) => [r.url, r.auth, r.messages]), [["/b/v1/chat/completions", undefined, 3]]);
    assert.equal(second.runs.at(-1)!.carry.mode, "verbatim");
    const carried = db.chatDb().prepare(`SELECT runtime_json FROM chat_runs WHERE id = ?`).get(second.runs.at(-1)!.id) as { runtime_json: string };
    assert.match(JSON.parse(carried.runtime_json).local.prompt, /\(가 서버 답\) 첫 조각 끝/, "다른 서비스의 답은 그 서비스 이름으로 붙는다");
  });

  it("모델을 300개 돌려주는 서비스: 처음에는 기본 모델만 보이고, 고른 모델만 고르는 곳에 나온다", async () => {
    const origin = base.replace(/\/v1$/, "");
    const id = await addService("많은 서버", `${origin}/many/v1`);
    assert.equal(settings.readSettings().services[0].modelMode, "picked", "목록을 처음 읽을 때 방식이 정해져 저장된다");
    const ids = manyIds();
    let view = (await settingsService.getSettingsView()).services[0];
    assert.deepEqual([view.pickModels, view.models.length, view.models.filter((m) => !m.hidden).map((m) => m.id), view.listDefaultModel], [true, 300, [ids[0]], ids[0]]);
    assert.deepEqual((await service.targetInfo(id)).models?.map((m) => m.id), [ids[0]]);
    // 두 개를 골라 보이게 하고, 그중 하나를 기본으로.
    await settingsService.updateSettings({ services: { [id]: { shownModels: [ids[41], ids[299]] } } });
    assert.deepEqual((await service.targetInfo(id)).models?.map((m) => m.id), [ids[0], ids[41], ids[299]]);
    await settingsService.updateSettings({ services: { [id]: { defaultModel: ids[299] } } });
    const info = await service.targetInfo(id);
    assert.deepEqual([info.models?.map((m) => m.id), info.defaultModel], [[ids[41], ids[299]], ids[299]]);
    const conv = service.createConversation();
    const sent = await service.sendTurn(conv.id, { text: "q", targets: [{ id }], clientRequestId: rid() });
    assert.equal(sent.runs[0].model, ids[299]);
    await assert.rejects(service.sendTurn(conv.id, { text: "q", targets: [{ id, model: ids[5] }], clientRequestId: rid() }), (e: unknown) => service.toHttpError(e).status === 400, "보이지 않는 모델로는 보내지 않는다");
    await waitRunsDone(conv.id);
    // 모두 보이기로 돌리면 300개가 다 나온다. 방식은 그 뒤로 개수와 상관없이 그대로다.
    await settingsService.updateSettings({ services: { [id]: { modelMode: "all", hiddenModels: [] } } });
    view = (await settingsService.getSettingsView()).services[0];
    assert.deepEqual([view.pickModels, view.models.filter((m) => !m.hidden).length], [false, 300]);

    // 30개 이하를 돌려주는 새 서비스는 모두 보인다(방식 항목이 지워진다).
    manyCount = 30;
    localTool.resetLocalModelsCache();
    const small = await addService("작은 서버", `${origin}/many/v1`);
    assert.equal(settings.readSettings().services.find((s) => s.id === small)!.modelMode, undefined);
    assert.equal((await service.targetInfo(small)).models?.length, 30);
  });

  it("모델 목록을 주지 않는 서버: 연결 확인이 그 사실을 한 줄로 알리고, 모델 ID 를 직접 넣으면 답을 받는다", async () => {
    const id = await addService("목록 없는 서버", `${base.replace(/\/v1$/, "")}/nolist/v1`);
    assert.deepEqual(await settingsService.checkServiceConnection(id), { ok: false, noModelList: true, error: NO_MODEL_LIST_NOTE });
    let info = await service.targetInfo(id);
    assert.deepEqual([info.available, info.reason], [false, NO_MODEL_LIST_NOTE]);
    let view = (await settingsService.getSettingsView()).services[0];
    assert.deepEqual([view.available, view.reason, view.models.length], [false, NO_MODEL_LIST_NOTE, 0]);
    assert.equal(settings.readSettings().services[0].modelMode, "auto", "목록을 읽은 적이 없으니 방식은 아직 정하지 않는다");
    // 모델 ID 를 직접 넣으면 보낼 수 있다.
    await settingsService.updateSettings({ services: { [id]: { addedModels: ["my-model"] } } });
    info = await service.targetInfo(id);
    assert.deepEqual([info.available, info.models?.map((m) => m.id), info.defaultModel, info.modelsNote], [true, ["my-model"], "my-model", NO_MODEL_LIST_NOTE]);
    view = (await settingsService.getSettingsView()).services[0];
    assert.deepEqual([view.available, view.models.map((m) => `${m.id}:${m.source}`)], [true, ["my-model:added"]]);
    assert.deepEqual(await settingsService.checkServiceConnection(id), { ok: false, noModelList: true, error: "모델 목록을 주지 않는 서버입니다 — 직접 넣은 모델 1개를 씁니다" });
    assert.ok((await service.listTargets()).some((t) => t.id === id && t.available));
    requests = [];
    const conv = service.createConversation();
    const sent = await service.sendTurn(conv.id, { text: "안녕", targets: [{ id }], clientRequestId: rid() });
    assert.equal(sent.runs[0].model, "my-model");
    const snap = await waitRunsDone(conv.id);
    assert.deepEqual([snap.runs[0].status, snap.runs[0].text], ["done", "첫 조각 끝"]);
    assert.deepEqual(posts().map((r) => [r.url, r.model, r.last]), [["/nolist/v1/chat/completions", "my-model", "안녕"]]);
  });

  it("주소·키 저장 → 연결 확인. 응답과 오류 글에 키 값이 없다", async () => {
    await assert.rejects(settingsService.checkServiceConnection("local"), (e: unknown) => service.toHttpError(e).status === 404);
    await assert.rejects(settingsService.checkServiceConnection("claude"), (e: unknown) => service.toHttpError(e).status === 400);
    await assert.rejects(settingsService.checkServiceConnection(undefined), (e: unknown) => service.toHttpError(e).status === 400);
    const id = await addService("A", `${base}/`, KEY);
    const other = await addService("B", baseB, KEY_B);
    const view = await settingsService.getSettingsView();
    const [a, b] = view.services;
    assert.deepEqual([a.id, a.name, a.baseUrl, a.source, a.apiKeySaved, a.apiKeyFromEnv, a.enabled, a.available], [id, "A", base, "settings", true, false, true, true]);
    assert.deepEqual(a.models.map((m) => `${m.id}:${m.source}`), ["fake-small:tool", "fake-large:tool"]);
    assert.deepEqual([b.id, b.apiKeySaved], [other, true]);
    const leaks = (value: unknown) => JSON.stringify(value).includes(KEY) || JSON.stringify(value).includes(KEY_B);
    assert.ok(!leaks(view));
    assert.ok(!leaks(await service.listTargets()));
    assert.ok(fs.readFileSync(settings.settingsPath(), "utf8").includes(KEY), "키는 설정 파일에만 있다");
    requests = [];
    assert.deepEqual(await settingsService.checkServiceConnection(id), { ok: true, modelCount: 2, models: ["fake-small", "fake-large"] });
    assert.deepEqual(await settingsService.checkServiceConnection(other), { ok: true, modelCount: 1, models: ["b-one"] });
    assert.deepEqual(requests.map((r) => [r.url, r.auth]), [["/v1/models", `Bearer ${KEY}`], ["/b/v1/models", `Bearer ${KEY_B}`]], "키는 그 서비스의 주소로만 간다");

    // 서버가 키를 되돌려 적은 오류를 줘도 키는 가린다(연결 확인, 대상 정보, 답의 오류 글).
    const locked = await settingsService.updateSettings({ services: { [id]: { baseUrl: base.replace(/\/v1$/, "/locked"), apiKey: KEY, addedModels: ["m1"] } } });
    assert.equal(locked.settings.services[0].apiKeySaved, true);
    assert.ok(!leaks(locked));
    const refused = await settingsService.checkServiceConnection(id);
    assert.equal(refused.ok, false);
    assert.match(refused.ok ? "" : refused.error, /HTTP 401: invalid api key/);
    assert.ok(!leaks(refused));
    assert.ok(!leaks(await service.targetInfo(id)));
    const conv = service.createConversation();
    await service.sendTurn(conv.id, { text: "q", targets: [{ id, model: "m1" }], clientRequestId: rid() });
    const failed = await waitRunsDone(conv.id);
    assert.equal(failed.runs[0].status, "error");
    assert.match(failed.runs[0].errorText ?? "", /HTTP 401/);
    assert.ok(!leaks(failed));
    assert.ok(!leaks(db.readEventsAfter(db.chatDb(), conv.id, 0, 10_000)));

    // 주소를 바꾸면 그 서비스의 저장한 키만 지워지고, 꺼진 주소는 연결 실패 이유를 돌려준다.
    const moved = await settingsService.updateSettings({ services: { [id]: { baseUrl: await closedBase() } } });
    assert.deepEqual(moved.settings.services.map((s) => s.apiKeySaved), [false, true]);
    const down = await settingsService.checkServiceConnection(id);
    assert.equal(down.ok, false);
    assert.match(down.ok ? "" : down.error, /연결이 거절됐습니다/);
    await settingsService.updateSettings({ services: { [id]: { baseUrl: "http://127.0.0.1:9/v1" } } });
    assert.deepEqual(await settingsService.checkServiceConnection(id), { ok: false, error: "이 포트로는 요청을 보낼 수 없습니다(bad port)" });

    const cleared = await settingsService.updateSettings({ services: { [id]: { baseUrl: base, apiKey: KEY } } }).then(() => settingsService.updateSettings({ services: { [id]: { clearApiKey: true } } }));
    assert.equal(cleared.settings.services[0].apiKeySaved, false);
    assert.ok(!fs.readFileSync(settings.settingsPath(), "utf8").includes(KEY));
    requests = [];
    await settingsService.checkServiceConnection(id);
    assert.equal(requests[0].auth, undefined);
  });

  it("환경변수로 정한 Local: 첫 서비스로 나오고, 저장한 값이 환경변수보다 우선한다", async () => {
    const envBase = await closedBase();
    process.env.MMC_OPENAI_BASE_URL = envBase;
    process.env.MMC_OPENAI_API_KEY = "sk-env-key";
    process.env.MMC_OPENAI_MODEL = "env-model";
    const added = await addService("B", baseB);
    const fromEnv = await settingsService.getSettingsView();
    assert.deepEqual(fromEnv.services.map((s) => [s.id, s.name, s.baseUrl, s.source, s.apiKeySaved, s.apiKeyFromEnv]), [["local", "Local", envBase, "env", false, true], [added, "B", baseB, "settings", false, false]]);
    assert.ok(!JSON.stringify(fromEnv).includes("sk-env-key"));
    assert.deepEqual((await service.listTargets()).map((t) => t.id).slice(-2), ["local", added]);
    await assert.rejects(settingsService.updateSettings({ services: { local: null } }), (e: unknown) => service.toHttpError(e).status === 400);
    // 끄면 고르는 곳에서 빠진다(환경변수는 그대로).
    await settingsService.updateSettings({ services: { local: { enabled: false } } });
    assert.deepEqual((await service.listTargets()).map((t) => t.id).slice(-1), [added]);
    await settingsService.updateSettings({ services: { local: { enabled: true } } });

    const { settings: view } = await settingsService.updateSettings({ services: { local: { baseUrl: base } } });
    assert.deepEqual([view.services[0].baseUrl, view.services[0].source, view.services[0].apiKeyFromEnv], [base, "settings", false]);
    requests = [];
    await settingsService.checkServiceConnection("local");
    assert.deepEqual(requests.map((r) => [r.url, r.auth]), [["/v1/models", undefined]], "환경변수의 키는 저장한 다른 주소로 보내지 않는다");
    const info = await service.targetInfo("local");
    assert.deepEqual(info.models?.map((m) => m.id), ["env-model", "fake-small", "fake-large"]);
    assert.equal(info.defaultModel, "env-model");
    await settingsService.updateSettings({ services: { local: { defaultModel: "fake-large" } } });
    assert.equal((await service.targetInfo("local")).defaultModel, "fake-large");
    // 환경변수의 모델은 다른 서비스의 기본 모델이 되지 않는다.
    assert.equal((await service.targetInfo(added)).defaultModel, "b-one");
  });

  it("기본 모델·직접 넣은 모델·숨긴 모델이 고르는 곳과 실행에 적용된다", async () => {
    const id = await addService("A", base);
    await settingsService.updateSettings({ services: { [id]: { defaultModel: "fake-large", addedModels: ["my-custom:1"], hiddenModels: ["fake-small"] } } });
    const info = await service.targetInfo(id);
    assert.deepEqual(info.models?.map((m) => m.id), ["fake-large", "my-custom:1"]);
    assert.equal(info.defaultModel, "fake-large");
    const view = await settingsService.getSettingsView();
    assert.deepEqual(view.services[0].models.map((m) => `${m.id}:${m.source}:${m.hidden}`), ["fake-small:tool:true", "fake-large:tool:false", "my-custom:1:added:false"]);
    assert.equal(view.services[0].defaultModel, "fake-large");

    const conv = service.createConversation();
    const sent = await service.sendTurn(conv.id, { text: "q", targets: [{ id }], clientRequestId: rid() });
    assert.equal(sent.runs[0].model, "fake-large");
    await waitRunsDone(conv.id);
    await service.sendTurn(conv.id, { text: "q2", targets: [{ id, model: "my-custom:1" }], clientRequestId: rid() });
    await waitRunsDone(conv.id);
    assert.deepEqual(posts().map((r) => r.model), ["fake-large", "my-custom:1"]);
    await assert.rejects(service.sendTurn(conv.id, { text: "q3", targets: [{ id, model: "fake-small" }], clientRequestId: rid() }), (e: unknown) => {
      const err = service.toHttpError(e);
      return err.status === 400 && /목록에 없는 모델/.test(String(err.body.error));
    });

    // 서버가 꺼져 있어도 직접 넣은 모델이 있으면 보낼 수 있다. 아무 모델도 없으면 쓸 수 없다.
    const down = await addService("꺼진 서버", await closedBase());
    const none = await service.targetInfo(down);
    assert.equal(none.available, false);
    assert.match(none.reason ?? "", /모델 목록을 읽지 못했습니다/);
    await settingsService.updateSettings({ services: { [down]: { addedModels: ["hand:1"] } } });
    const hand = await service.targetInfo(down);
    assert.deepEqual([hand.available, hand.defaultModel, hand.models?.map((m) => m.id)], [true, "hand:1", ["hand:1"]]);
  });

  it("context length: 서비스 목록에 있는 값만 읽고, 직접 넣은 값이 먼저다. 없으면 비어 있다", async () => {
    const id = await addService("값 있는 서버", `${base.replace(/\/v1$/, "")}/ctx/v1`);
    const tag = (m: { id: string; context?: { tokens: number; source: string } }) => `${m.id}:${m.context ? `${m.context.tokens}/${m.context.source}` : "-"}`;
    const info = await service.targetInfo(id);
    assert.deepEqual(info.models?.map(tag), ["ctx-a:131072/list", "ctx-b:32768/list", "ctx-c:8192/list", "ctx-d:65536/list", "ctx-e:-", "ctx-f:-", "ctx-g:-", "ctx-h:200000/list"]);
    assert.deepEqual(info.defaultContext, { tokens: 131072, source: "list" }, "늘 기본 모델을 적어 보내므로 그 모델의 값");
    // 목록에 값이 없는 서버(/v1)는 비어 있다.
    // 읽는 이름은 근거와 함께 docs/SERVICES.md 에 적혀 있다.
    const doc = fs.readFileSync(path.join(import.meta.dirname, "../docs/SERVICES.md"), "utf8");
    for (const field of MODEL_CONTEXT_FIELDS) assert.ok(doc.includes(`| \`${field}\` |`), `docs/SERVICES.md 에 ${field} 가 있어야 한다`);
    const plain = await addService("값 없는 서버", base);
    const none = await service.targetInfo(plain);
    assert.equal(none.models?.some((m) => m.context), false);
    assert.equal(none.defaultContext, undefined);

    // 직접 넣은 값: 목록의 값보다 먼저고, 값이 없던 모델에도 붙는다. 설정 화면의 줄에도 같은 값이 온다.
    await settingsService.updateSettings({ services: { [id]: { modelContext: { "ctx-a": 64_000, "ctx-e": 16_000 } }, [plain]: { modelContext: { "fake-small": 8192 } } } });
    localTool.resetLocalModelsCache();
    const typed = await service.targetInfo(id);
    assert.deepEqual(typed.models?.slice(0, 5).map(tag), ["ctx-a:64000/manual", "ctx-b:32768/list", "ctx-c:8192/list", "ctx-d:65536/list", "ctx-e:16000/manual"]);
    assert.deepEqual(typed.defaultContext, { tokens: 64_000, source: "manual" });
    assert.deepEqual((await service.targetInfo(plain)).models?.map(tag), ["fake-small:8192/manual", "fake-large:-"]);
    const view = await settingsService.getSettingsView();
    assert.deepEqual(view.services.find((s) => s.id === id)?.models.slice(0, 5).map(tag), ["ctx-a:64000/manual", "ctx-b:32768/list", "ctx-c:8192/list", "ctx-d:65536/list", "ctx-e:16000/manual"]);
    assert.deepEqual(JSON.parse(fs.readFileSync(settings.settingsPath(), "utf8")).services.map((s: { modelContext?: unknown }) => s.modelContext), [{ "ctx-a": 64_000, "ctx-e": 16_000 }, { "fake-small": 8192 }]);
    // 지우면 목록의 값(없으면 빈 칸)으로 돌아간다.
    await settingsService.updateSettings({ services: { [id]: { modelContext: { "ctx-a": null, "ctx-e": null } } } });
    assert.deepEqual((await service.targetInfo(id)).models?.slice(0, 5).map(tag), ["ctx-a:131072/list", "ctx-b:32768/list", "ctx-c:8192/list", "ctx-d:65536/list", "ctx-e:-"]);

    // 도구: 직접 넣은 값은 설정 화면과 고르는 곳에 함께 보인다(Codex 만 설치된 것으로 꾸민 환경).
    await settingsService.updateSettings({ tools: { codex: { addedModels: ["hand-model"], modelContext: { "hand-model": 400_000 } } } });
    const codex = await service.targetInfo("codex");
    assert.deepEqual(codex.models?.find((m) => m.id === "hand-model")?.context, { tokens: 400_000, source: "manual" });
    const tools = (await settingsService.getSettingsView()).tools.find((t) => t.id === "codex");
    assert.deepEqual(tools?.models.find((m) => m.id === "hand-model")?.context, { tokens: 400_000, source: "manual" });
    await assert.rejects(settingsService.updateSettings({ tools: { codex: { modelContext: { "hand-model": 0 } } } }), /context length/);
  });

  it("단가: 넣어 둔 서비스의 답에만 추정 금액이 붙고, 비운 서비스는 토큰만 남는다", async () => {
    const a = await addService("단가 있음", base);
    const b = await addService("단가 없음", baseB);
    const { settings: view } = await settingsService.updateSettings({ services: { [a]: { priceInputPerM: 2, priceOutputPerM: 10 } } });
    assert.deepEqual(view.services.map((s) => [s.priceInputPerM, s.priceOutputPerM]), [[2, 10], [undefined, undefined]]);
    const conv = service.createConversation();
    await service.sendTurn(conv.id, { text: "q", targets: [{ id: a }, { id: b }], clientRequestId: rid() });
    const [ra, rb] = (await waitRunsDone(conv.id)).runs;
    // (1,000×2 + 200×10) / 100만
    assert.deepEqual([ra.usage?.inputTokens, ra.usage?.outputTokens, ra.usage?.costUsd, ra.usage?.costEstimated, ra.usage?.costBasis], [1000, 200, 0.004, true, "service"]);
    assert.equal(usageCostLabel(ra.usage), "추정");
    assert.deepEqual([rb.usage?.inputTokens, rb.usage?.outputTokens, rb.usage?.costUsd, rb.usage?.costEstimated, rb.usage?.costBasis], [1000, 200, undefined, undefined, undefined]);
    assert.equal(usageCostLabel(rb.usage), null);
    // 단가를 지우면 다음 답부터 금액이 붙지 않는다. 이미 끝난 답의 값은 그대로다.
    await settingsService.updateSettings({ services: { [a]: { priceInputPerM: null, priceOutputPerM: null } } });
    await service.sendTurn(conv.id, { text: "q2", targets: [{ id: a }], clientRequestId: rid() });
    const after = (await waitRunsDone(conv.id)).runs;
    assert.equal(after.at(-1)!.usage?.costUsd, undefined);
    assert.equal(after[0].usage?.costUsd, 0.004);
  });

  it("서비스를 끄거나 지운 뒤: 옛 답은 남은 이름으로 읽히고, 새로 보낼 대상에서는 빠진다", async () => {
    const a = await addService("가 서버", base);
    const b = await addService("나 서버", baseB);
    await settingsService.updateSettings({ defaultTargets: [a, b] });
    const conv = service.createConversation();
    await service.sendTurn(conv.id, { text: "첫 질문", targets: [{ id: a }, { id: b }], clientRequestId: rid() });
    await waitRunsDone(conv.id);

    // 끄기: 고르는 곳과 처음 고를 도구에서 빠지고, 보내면 이유와 함께 거절한다. 설정 화면에는 남는다.
    await settingsService.updateSettings({ services: { [a]: { enabled: false } } });
    assert.deepEqual((await service.listTargets()).map((t) => t.id).slice(1), [b]);
    assert.deepEqual(service.defaultTargets(), [b]);
    assert.deepEqual(await service.targetInfo(a), { id: a, label: "가 서버", available: false, reason: "설정에서 꺼 둔 서비스입니다" });
    await assert.rejects(service.sendTurn(conv.id, { text: "q", targets: [{ id: a }], clientRequestId: rid() }), (e: unknown) => {
      const err = service.toHttpError(e);
      return err.status === 400 && /가 서버: 설정에서 꺼 둔 서비스입니다/.test(String(err.body.error));
    });
    assert.deepEqual((await settingsService.getSettingsView()).services.map((s) => [s.name, s.enabled]), [["가 서버", false], ["나 서버", true]]);

    // 지우기: 설정에서 사라지고, 옛 대화는 그대로 열린다 — 답의 글과 서비스 이름이 기록에 남아 있다.
    const { settings: view } = await settingsService.updateSettings({ services: { [a]: null } });
    assert.deepEqual(view.services.map((s) => s.id), [b]);
    assert.deepEqual(view.defaultTargets, [b]);
    assert.deepEqual((await service.listTargets()).map((t) => t.id).slice(1), [b]);
    assert.deepEqual(await service.targetInfo(a), { id: a, label: "서비스", available: false, reason: "설정에서 지운 서비스입니다" });
    const snap = await service.getSnapshot(conv.id);
    assert.deepEqual(snap.runs.map((r) => [r.target, r.targetLabel, r.status, r.text]), [[a, "가 서버", "done", "첫 조각 끝"], [b, "나 서버", "done", "B 첫 조각 끝"]]);
    assert.deepEqual(snap.conversation.participants, [a, b]);
    assert.deepEqual(snap.conversation.participantLabels, { [a]: "가 서버", [b]: "나 서버" });
    assert.deepEqual(service.listConversations().find((c) => c.id === conv.id)?.participantLabels, { [a]: "가 서버", [b]: "나 서버" });
    assert.equal(targetLabel(a, snap.conversation.participantLabels), "가 서버");
    await assert.rejects(service.sendTurn(conv.id, { text: "q", targets: [{ id: a }], clientRequestId: rid() }), /설정에서 지운 서비스입니다/);
    await assert.rejects(service.synthesizeTurn(conv.id, snap.turns[0].id, { target: { id: a }, clientRequestId: rid() }), /설정에서 지운 서비스입니다/);
    // 남은 서비스로 이어 물으면 지운 서비스의 옛 답이 그 이름으로 함께 붙는다.
    await service.sendTurn(conv.id, { text: "이어서", targets: [{ id: b }], clientRequestId: rid() });
    const next = await waitRunsDone(conv.id);
    const stored = db.chatDb().prepare(`SELECT runtime_json FROM chat_runs WHERE id = ?`).get(next.runs.at(-1)!.id) as { runtime_json: string };
    assert.match(JSON.parse(stored.runtime_json).local.prompt, /\(가 서버 답\) 첫 조각 끝/);
    // 같은 이름으로 다시 추가하면 다른 서비스다(옛 답의 대상 id 와 이어지지 않는다).
    assert.notEqual(await addService("가 서버", base), a);
  });

  it("열려 있던 회의의 자리: 끈 서비스는 계속 돌고, 지운 서비스의 자리는 이유 한 줄을 남기고 회의는 이어진다", async () => {
    const a = await addService("가 서버", base);
    const b = await addService("나 서버", baseB);
    const opened = await meetings.createMeeting({ seats: [{ target: a, name: "첫 자리" }, { target: b }], clientRequestId: rid() });
    const id = opened.conversation.id;
    assert.deepEqual(opened.meeting.seats.map((s) => [s.target, s.targetLabel, s.name, s.model]), [[a, "가 서버", "첫 자리", "fake-small"], [b, "나 서버", "나 서버", "b-one"]]);
    await meetings.meetingAction(id, { action: "remark", text: "주제", clientRequestId: rid() });
    let snap = await waitMeeting(id, "done");
    assert.deepEqual(snap.runs.map((r) => [r.meta?.seatId, r.targetLabel, r.status]), [["s1", "가 서버", "done"], ["s2", "나 서버", "done"]]);

    // 끈 서비스의 자리는 그대로 돈다 — 도구를 껐을 때와 같다.
    await settingsService.updateSettings({ services: { [a]: { enabled: false } } });
    await meetings.meetingAction(id, { action: "remark", text: "둘째", clientRequestId: rid() });
    snap = await waitMeeting(id, "done");
    assert.deepEqual(snap.runs.slice(2).map((r) => [r.meta?.seatId, r.status]), [["s1", "done"], ["s2", "done"]]);

    // 지운 서비스의 자리: 그 발언만 이유와 함께 오류로 남고, 다음 자리가 이어서 말하고, 회의는 멈추지 않는다.
    await settingsService.updateSettings({ services: { [a]: null } });
    requests = [];
    await meetings.meetingAction(id, { action: "remark", text: "셋째", clientRequestId: rid() });
    snap = await waitMeeting(id, "done");
    assert.deepEqual(snap.runs.slice(4).map((r) => [r.meta?.seatId, r.targetLabel, r.status, r.errorText ?? null]), [["s1", "가 서버", "error", "가 서버: 설정에서 지운 서비스입니다."], ["s2", "나 서버", "done", null]]);
    assert.equal(snap.meeting!.note, undefined);
    assert.deepEqual(posts().map((r) => r.url), ["/b/v1/chat/completions"], "지운 서비스의 주소로는 요청하지 않는다");
    assert.deepEqual(snap.meeting!.seats.map((s) => [s.targetLabel, s.off === true]), [["가 서버", false], ["나 서버", false]], "자리는 그대로 남는다(끄는 것은 사용자가 한다)");
    // 한 번 더 보내도 같은 식으로 이어진다.
    await meetings.meetingAction(id, { action: "remark", text: "넷째", clientRequestId: rid() });
    snap = await waitMeeting(id, "done");
    assert.deepEqual(snap.runs.slice(6).map((r) => r.status), ["error", "done"]);
    // 지운 서비스로는 새 회의 자리를 만들 수 없다.
    await assert.rejects(meetings.createMeeting({ seats: [{ target: a }, { target: b }], clientRequestId: rid() }), /설정에서 지운 서비스입니다/);

    // 단계 진행은 넘기지 않고 멈춘다 — 빠진 단계의 결과 없이 다음 단계를 돌리지 않는다.
    const c = await addService("다 서버", base);
    const pipe = await meetings.createMeeting({ mode: "pipeline", seats: [{ target: c, role: "초안" }, { target: b, role: "검토" }], clientRequestId: rid() });
    await settingsService.updateSettings({ services: { [c]: null } });
    await meetings.meetingAction(pipe.conversation.id, { action: "remark", text: "과제", clientRequestId: rid() });
    const stopped = await waitMeeting(pipe.conversation.id, "error");
    assert.deepEqual(stopped.runs.map((r) => [r.meta?.seatId, r.status]), [["s1", "error"]]);
    assert.match(stopped.meeting!.note ?? "", /다 서버: 설정에서 지운 서비스입니다/);
  });

  it("기본 생각 수준: 보낼 모델이 받는 값일 때만 쓴다", () => {
    const tool = (over: object) => ({ enabled: true, addedModels: [], hiddenModels: [], ...over });
    const codex: ChatTargetInfo = { id: "codex", label: "Codex", available: true, defaultModel: "a", models: [{ id: "a", label: "A", efforts: ["low", "high"] }, { id: "b", label: "B", efforts: ["low"] }] };
    const withEffort = applyToolSettings(codex, tool({ defaultEffort: "high" }));
    assert.deepEqual(service.validateSelection({ id: "codex" }, withEffort), { effort: "high" });
    assert.deepEqual(service.validateSelection({ id: "codex", model: "a" }, withEffort), { effort: "high" });
    assert.deepEqual(service.validateSelection({ id: "codex", model: "b" }, withEffort), {}, "받지 않는 모델에는 보내지 않는다");
    assert.deepEqual(service.validateSelection({ id: "codex", model: "a", effort: "low" }, withEffort), { effort: "low" }, "직접 고른 값이 우선");
    assert.deepEqual(service.validateSelection({ id: "codex" }, applyToolSettings(codex, tool({}))), {});

    const agy: ChatTargetInfo = { id: "agy", label: "Agy", available: true, models: [{ id: "neon", label: "Neon", efforts: ["low", "high"], defaultEffort: "low" }, { id: "plain", label: "Plain" }] };
    assert.deepEqual(service.validateSelection({ id: "agy" }, applyToolSettings(agy, tool({ defaultEffort: "high" }))), {}, "모델을 정하지 않으면 도구에 맡긴다");
    const pinned = applyToolSettings(agy, tool({ defaultModel: "neon", defaultEffort: "high" }));
    assert.deepEqual(service.validateSelection({ id: "agy" }, pinned), { effort: "high" });
    assert.deepEqual(service.validateSelection({ id: "agy", model: "plain" }, pinned), {});
    assert.deepEqual(service.validateSelection({ id: "agy" }, applyToolSettings(agy, tool({ defaultModel: "neon" }))), { effort: "low" });
  });

  it("실행 중인 답은 설정을 바꿔도 그대로 끝나고, 다음 실행부터 새 값을 쓴다", async () => {
    const id = await addService("A", base);
    await settingsService.updateSettings({ services: { [id]: { defaultModel: "fake-small" } } });
    delayMs = 500;
    const conv = service.createConversation();
    const sent = await service.sendTurn(conv.id, { text: "q", targets: [{ id }], clientRequestId: rid() });
    const start = Date.now();
    while (!(await service.getSnapshot(conv.id)).runs[0].text && Date.now() - start < 5000) await sleep(20);
    // 답이 오는 도중에 주소를 꺼진 곳으로 바꾸고 서비스를 끈다.
    await settingsService.updateSettings({ services: { [id]: { baseUrl: await closedBase(), enabled: false } } });
    const done = (await waitRunsDone(conv.id)).runs.find((r) => r.id === sent.runs[0].id)!;
    assert.equal(done.status, "done");
    assert.equal(done.text, "첫 조각 끝");
    await assert.rejects(service.sendTurn(conv.id, { text: "q2", targets: [{ id }], clientRequestId: rid() }), /설정에서 꺼 둔 서비스/);
    await settingsService.updateSettings({ services: { [id]: { enabled: true } } });
    await service.sendTurn(conv.id, { text: "q3", targets: [{ id }], clientRequestId: rid() });
    const next = (await waitRunsDone(conv.id)).runs.at(-1)!;
    assert.equal(next.status, "error");
    assert.match(next.errorText ?? "", /서버에 연결하지 못했습니다: 연결이 거절됐습니다/);
  });
});

it("패키지·잠금 파일·변경 기록의 버전이 일치한다", async () => {
  const { execFileSync } = await import("node:child_process");
  execFileSync(process.execPath, ["scripts/check-release.mjs"]);
});
