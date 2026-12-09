import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import type { ChatSnapshot, ChatTargetInfo } from "../src/lib/chat/types.ts";
import { applySettingsPatch, applyToolSettings, emptySettings, resolveLocalConfig, SettingsError, type Settings } from "../src/lib/chat/settings.ts";

/**
 * 설정(settings.json). 서버는 node:http 로 띄운 가짜만 부른다.
 */

const patch = (raw: unknown, base: Settings = emptySettings()) => applySettingsPatch(base, raw);
const rejects = (raw: unknown, pattern: RegExp) => assert.throws(() => patch(raw), (e: unknown) => e instanceof SettingsError && e.status === 400 && pattern.test(e.message));

describe("설정 — 입력 검증(순수 함수)", () => {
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

  it("서버 주소는 http/https 만 받는다", () => {
    assert.equal(patch({ local: { baseUrl: "http://localhost:11434/v1/" } }).local.baseUrl, "http://localhost:11434/v1");
    assert.equal(patch({ local: { baseUrl: "https://example.test/v1" } }).local.baseUrl, "https://example.test/v1");
    for (const bad of ["file:///etc/passwd", "javascript:alert(1)", "ftp://host/v1", "localhost:11434", "http://user:pw@host/v1", 123, `http://h/${"a".repeat(600)}`]) {
      rejects({ local: { baseUrl: bad } }, /http:\/\/ 또는 https:\/\//);
    }
    assert.equal(patch({ local: { baseUrl: null } }, patch({ local: { baseUrl: "http://h/v1" } })).local.baseUrl, undefined);
  });

  it("모델 ID 는 길이와 문자를 제한한다", () => {
    for (const ok of ["llama3.1:8b", "org/model-name_v2", "hf.co/user/model:Q4_K_M", "claude-x[1m]", "a@b+c"]) {
      assert.deepEqual(patch({ tools: { local: { addedModels: [ok] } } }).tools.local.addedModels, [ok]);
    }
    for (const bad of ["-rf", "--model", "a b", "a;rm", "a$(x)", "a\"b", "a'b", "a\nb", "", "한글", "a".repeat(201), 5, null]) {
      rejects({ tools: { local: { addedModels: [bad] } } }, /모델 ID/);
    }
    rejects({ tools: { claude: { defaultModel: "bad id" } } }, /모델 ID/);
    rejects({ tools: { claude: { addedModels: Array.from({ length: 51 }, (_, i) => `m${i}`) } } }, /50개까지/);
    rejects({ tools: { claude: { addedModels: "m1" } } }, /목록이어야/);
    rejects({ tools: { claude: { defaultEffort: "very high" } } }, /생각 수준/);
  });

  it("모르는 항목·도구, 틀린 형은 거절한다", () => {
    rejects({ tools: { gpt: { enabled: false } } }, /모르는 도구/);
    rejects({ tools: { claude: { enabled: "no" } } }, /true\/false/);
    rejects({ tools: { claude: { bin: "/bin/sh" } } }, /모르는 항목/);
    rejects({ local: { headers: {} } }, /모르는 항목/);
    rejects({ admin: true }, /모르는 항목/);
    rejects({ defaultTargets: ["claude", "gpt"] }, /처음 고를 도구/);
    rejects({ local: { apiKey: "has space" } }, /API 키/);
    rejects({ local: { apiKey: "" } }, /API 키/);
    rejects({ local: { apiKey: "x".repeat(501) } }, /API 키/);
    rejects([], /형식/);
    rejects("x", /형식/);
  });

  it("키: 저장·지우기, 주소가 바뀌면 저장한 키를 지운다", () => {
    const a = patch({ local: { baseUrl: "http://a.test/v1", apiKey: "sk-aaa" } });
    assert.equal(a.local.apiKey, "sk-aaa");
    assert.equal(patch({ local: { baseUrl: "http://a.test/v1/" } }, a).local.apiKey, "sk-aaa", "같은 주소면 그대로");
    assert.equal(patch({ tools: { local: { defaultModel: "m" } } }, a).local.apiKey, "sk-aaa");
    assert.equal(patch({ local: { baseUrl: "http://b.test/v1" } }, a).local.apiKey, undefined, "주소가 바뀌면 지운다");
    assert.equal(patch({ local: { baseUrl: "http://b.test/v1", apiKey: "sk-bbb" } }, a).local.apiKey, "sk-bbb");
    assert.equal(patch({ local: { clearApiKey: true } }, a).local.apiKey, undefined);
    assert.equal(patch({ local: { clearApiKey: true } }, a).local.baseUrl, "http://a.test/v1");
  });

  it("환경변수는 기본값, 저장한 값이 우선. 환경변수의 키는 환경변수의 주소에만 싣는다", () => {
    const env = { MMC_OPENAI_BASE_URL: "http://env.test/v1", MMC_OPENAI_API_KEY: "sk-env", MMC_OPENAI_MODEL: "env-model" };
    assert.deepEqual(resolveLocalConfig(emptySettings(), {}), { config: null, baseUrlSource: "none", apiKeySaved: false, apiKeyFromEnv: false });
    assert.deepEqual(resolveLocalConfig(emptySettings(), env), {
      config: { baseUrl: "http://env.test/v1", apiKey: "sk-env", model: "env-model" }, baseUrlSource: "env", apiKeySaved: false, apiKeyFromEnv: true,
    });
    const saved = patch({ local: { baseUrl: "http://mine.test/v1" }, tools: { local: { defaultModel: "my-model" } } });
    assert.deepEqual(resolveLocalConfig(saved, env), {
      config: { baseUrl: "http://mine.test/v1", model: "my-model" }, baseUrlSource: "settings", apiKeySaved: false, apiKeyFromEnv: false,
    });
    const withKey = patch({ local: { apiKey: "sk-mine" } }, saved);
    assert.equal(resolveLocalConfig(withKey, env).config?.apiKey, "sk-mine");
    assert.equal(resolveLocalConfig(patch({ local: { apiKey: "sk-mine" } }), env).config?.apiKey, "sk-mine", "주소는 환경변수, 키는 저장한 것");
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
});

// ── 파일·서비스 ────────────────────────────────────────────────────────

const KEY = "sk-settings-secret-98765";
let delayMs = 15;
let requests: { method: string; url: string; auth: string | undefined; model?: string }[] = [];

function startFakeServer(): Promise<http.Server> {
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", () => {
      const body = raw ? (JSON.parse(raw) as { model?: string }) : null;
      requests.push({ method: req.method ?? "", url: req.url ?? "", auth: req.headers.authorization, ...(body?.model ? { model: body.model } : {}) });
      if (req.url === "/v1/models") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "fake-small" }, { id: "fake-large" }] }));
        return;
      }
      if (req.url === "/locked/models") {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: `invalid api key ${req.headers.authorization ?? ""}` } }));
        return;
      }
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const send = (obj: unknown) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
      setTimeout(() => {
        send({ model: body?.model, choices: [{ delta: { content: "첫 조각 " } }] });
        setTimeout(() => {
          if (res.destroyed) return;
          send({ model: body?.model, choices: [{ delta: { content: "끝" } }] });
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
type Runner = typeof import("../src/lib/chat/runner.ts");
type LocalTool = typeof import("../src/lib/chat/localTool.ts");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "chat-settings-test-"));
let service: Service;
let settingsService: SettingsService;
let settings: SettingsModule;
let runner: Runner;
let localTool: LocalTool;
let server: http.Server;
let base = "";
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

describe("설정 — 파일과 적용(가짜 HTTP 서버)", () => {
  const saved = { ...process.env };

  before(async () => {
    server = await startFakeServer();
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    const binDir = path.join(root, "bin");
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(path.join(binDir, "codex"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    process.env.MMC_CODEX_BIN = path.join(binDir, "codex");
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
    runner = await import("../src/lib/chat/runner.ts");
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
    requests = [];
  });

  after(async () => {
    runner.resetChatRuntimeForTests();
    await new Promise((resolve) => server.close(resolve));
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("파일이 없으면 빈 설정, 저장하면 0600 파일, 깨진 파일은 오류", async () => {
    assert.deepEqual(settings.readSettings(), emptySettings());
    assert.equal(fs.existsSync(settings.settingsPath()), false);
    await settingsService.updateSettings({ tools: { agy: { enabled: false } }, defaultTargets: ["codex"] });
    const file = settings.settingsPath();
    assert.equal(file, path.join(process.env.MMC_HOME!, "settings.json"));
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(fs.readdirSync(path.dirname(file)).filter((f) => f.includes("tmp")), [], "임시 파일을 남기지 않는다");
    // 넓게 열린 권한의 옛 파일을 덮어써도 0600 이 된다.
    fs.chmodSync(file, 0o644);
    await settingsService.updateSettings({ tools: { agy: { enabled: true } } });
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    const stored = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.equal(stored.version, 1);
    assert.deepEqual(stored.defaultTargets, ["codex"]);
    assert.equal(settings.readSettings().tools.agy.enabled, true);

    fs.writeFileSync(file, "{ 깨진 글");
    settings.resetSettingsCache();
    assert.throws(() => settings.readSettings(), (e: unknown) => e instanceof SettingsError && e.status === 500 && /설정 파일을 읽지 못했습니다/.test(e.message));
    await assert.rejects(service.listTargets(), /설정 파일을 읽지 못했습니다/);
    fs.writeFileSync(file, JSON.stringify({ version: 1, tools: { claude: { enabled: "예" } } }));
    settings.resetSettingsCache();
    assert.throws(() => settings.readSettings(), /설정 파일을 읽지 못했습니다/);
  });

  it("잘못된 요청은 저장하지 않는다", async () => {
    await settingsService.updateSettings({ tools: { codex: { addedModels: ["keep-me"] } } });
    const before = fs.readFileSync(settings.settingsPath(), "utf8");
    await assert.rejects(settingsService.updateSettings({ tools: { codex: { addedModels: ["ok", "bad id"] } }, local: { baseUrl: "http://fine.test/v1" } }), (e: unknown) => service.toHttpError(e).status === 400);
    await assert.rejects(settingsService.updateSettings({ local: { baseUrl: "file:///etc/passwd" } }), (e: unknown) => service.toHttpError(e).status === 400);
    assert.equal(fs.readFileSync(settings.settingsPath(), "utf8"), before);
  });

  it("도구 끄기: 고르는 곳에서 빠지고 보낼 수 없다. 설정 화면에는 상태가 남는다", async () => {
    assert.deepEqual((await service.listTargets()).map((t) => `${t.id}:${t.available}`), ["claude:false", "codex:true", "agy:false", "local:false"]);
    const view = await settingsService.updateSettings({ tools: { codex: { enabled: false }, claude: { enabled: false } }, defaultTargets: ["codex", "agy"] });
    assert.deepEqual((await service.listTargets()).map((t) => t.id), ["agy", "local"]);
    assert.deepEqual(service.defaultTargets(), ["agy"], "끈 도구는 처음 고를 도구에서도 빠진다");
    const byId = Object.fromEntries(view.tools.map((t) => [t.id, t]));
    assert.deepEqual([byId.codex.enabled, byId.codex.available], [false, true]);
    assert.deepEqual([byId.claude.enabled, byId.claude.available, byId.claude.reason], [false, false, "설치 안 됨"]);
    assert.deepEqual([byId.local.enabled, byId.local.available, byId.local.reason], [true, false, "설정 안 됨"]);
    const conv = service.createConversation();
    await assert.rejects(service.sendTurn(conv.id, { text: "q", targets: [{ id: "codex" }], clientRequestId: rid() }), (e: unknown) => {
      const err = service.toHttpError(e);
      return err.status === 400 && /설정에서 꺼 둔 도구/.test(String(err.body.error));
    });
    await settingsService.updateSettings({ tools: { codex: { enabled: true } } });
    assert.deepEqual((await service.listTargets()).map((t) => t.id), ["codex", "agy", "local"]);
  });

  it("Local 주소·키 저장 → 연결 확인. 응답과 오류 글에 키 값이 없다", async () => {
    assert.deepEqual(await settingsService.checkLocalConnection(), { ok: false, error: "설정 안 됨" });
    const view = await settingsService.updateSettings({ local: { baseUrl: `${base}/`, apiKey: KEY } });
    assert.deepEqual(view.local, { baseUrl: base, baseUrlSource: "settings", apiKeySaved: true, apiKeyFromEnv: false });
    assert.ok(!JSON.stringify(view).includes(KEY));
    assert.ok(!JSON.stringify(await settingsService.getSettingsView()).includes(KEY));
    assert.ok(fs.readFileSync(settings.settingsPath(), "utf8").includes(KEY), "키는 설정 파일에만 있다");
    assert.deepEqual(await settingsService.checkLocalConnection(), { ok: true, modelCount: 2, models: ["fake-small", "fake-large"] });
    assert.equal(requests.at(-1)?.auth, `Bearer ${KEY}`);
    const local = (await settingsService.getSettingsView()).tools.find((t) => t.id === "local")!;
    assert.equal(local.available, true);
    assert.deepEqual(local.models.map((m) => `${m.id}:${m.source}`), ["fake-small:tool", "fake-large:tool"]);

    // 서버가 키를 되돌려 적은 오류를 줘도 키는 가린다.
    const locked = await settingsService.updateSettings({ local: { baseUrl: base.replace(/\/v1$/, "/locked"), apiKey: KEY } });
    assert.equal(locked.local.apiKeySaved, true);
    const refused = await settingsService.checkLocalConnection();
    assert.equal(refused.ok, false);
    assert.match(refused.ok ? "" : refused.error, /HTTP 401: invalid api key/);
    assert.ok(!JSON.stringify(refused).includes(KEY));

    // 주소를 바꾸면 저장한 키가 지워지고, 꺼진 주소는 연결 실패 이유를 돌려준다.
    const moved = await settingsService.updateSettings({ local: { baseUrl: await closedBase() } });
    assert.equal(moved.local.apiKeySaved, false);
    const down = await settingsService.checkLocalConnection();
    assert.equal(down.ok, false);
    assert.match(down.ok ? "" : down.error, /연결이 거절됐습니다/);
    await settingsService.updateSettings({ local: { baseUrl: "http://127.0.0.1:9/v1" } });
    assert.deepEqual(await settingsService.checkLocalConnection(), { ok: false, error: "이 포트로는 요청을 보낼 수 없습니다(bad port)" });

    const cleared = await settingsService.updateSettings({ local: { baseUrl: base, apiKey: KEY } }).then(() => settingsService.updateSettings({ local: { clearApiKey: true } }));
    assert.equal(cleared.local.apiKeySaved, false);
    assert.ok(!fs.readFileSync(settings.settingsPath(), "utf8").includes(KEY));
    requests = [];
    await settingsService.checkLocalConnection();
    assert.equal(requests[0].auth, undefined);
  });

  it("저장한 값이 환경변수보다 우선한다", async () => {
    const envBase = await closedBase();
    process.env.MMC_OPENAI_BASE_URL = envBase;
    process.env.MMC_OPENAI_API_KEY = "sk-env-key";
    process.env.MMC_OPENAI_MODEL = "env-model";
    const fromEnv = await settingsService.getSettingsView();
    assert.deepEqual(fromEnv.local, { baseUrl: envBase, baseUrlSource: "env", apiKeySaved: false, apiKeyFromEnv: true });
    assert.ok(!JSON.stringify(fromEnv).includes("sk-env-key"));
    const view = await settingsService.updateSettings({ local: { baseUrl: base } });
    assert.deepEqual(view.local, { baseUrl: base, baseUrlSource: "settings", apiKeySaved: false, apiKeyFromEnv: false });
    await settingsService.checkLocalConnection();
    assert.equal(requests.at(-1)?.auth, undefined, "환경변수의 키는 저장한 다른 주소로 보내지 않는다");
    const info = await service.targetInfo("local");
    assert.deepEqual(info.models?.map((m) => m.id), ["env-model", "fake-small", "fake-large"]);
    assert.equal(info.defaultModel, "env-model");
    await settingsService.updateSettings({ tools: { local: { defaultModel: "fake-large" } } });
    assert.equal((await service.targetInfo("local")).defaultModel, "fake-large");
  });

  it("기본 모델·직접 넣은 모델·숨긴 모델이 고르는 곳과 실행에 적용된다", async () => {
    await settingsService.updateSettings({ local: { baseUrl: base }, tools: { local: { defaultModel: "fake-large", addedModels: ["my-custom:1"], hiddenModels: ["fake-small"] } } });
    const info = await service.targetInfo("local");
    assert.deepEqual(info.models?.map((m) => m.id), ["fake-large", "my-custom:1"]);
    assert.equal(info.defaultModel, "fake-large");
    const view = await settingsService.getSettingsView();
    assert.deepEqual(view.tools.find((t) => t.id === "local")!.models.map((m) => `${m.id}:${m.source}:${m.hidden}`), ["fake-small:tool:true", "fake-large:tool:false", "my-custom:1:added:false"]);

    const conv = service.createConversation();
    const sent = await service.sendTurn(conv.id, { text: "q", targets: [{ id: "local" }], clientRequestId: rid() });
    assert.equal(sent.runs[0].model, "fake-large");
    await waitRunsDone(conv.id);
    await service.sendTurn(conv.id, { text: "q2", targets: [{ id: "local", model: "my-custom:1" }], clientRequestId: rid() });
    await waitRunsDone(conv.id);
    assert.deepEqual(requests.filter((r) => r.method === "POST").map((r) => r.model), ["fake-large", "my-custom:1"]);
    await assert.rejects(service.sendTurn(conv.id, { text: "q3", targets: [{ id: "local", model: "fake-small" }], clientRequestId: rid() }), (e: unknown) => {
      const err = service.toHttpError(e);
      return err.status === 400 && /목록에 없는 모델/.test(String(err.body.error));
    });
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
    await settingsService.updateSettings({ local: { baseUrl: base }, tools: { local: { defaultModel: "fake-small" } } });
    delayMs = 500;
    const conv = service.createConversation();
    const sent = await service.sendTurn(conv.id, { text: "q", targets: [{ id: "local" }], clientRequestId: rid() });
    const start = Date.now();
    while (!(await service.getSnapshot(conv.id)).runs[0].text && Date.now() - start < 5000) await sleep(20);
    // 답이 오는 도중에 주소를 꺼진 곳으로 바꾸고 도구를 끈다.
    await settingsService.updateSettings({ local: { baseUrl: await closedBase() }, tools: { local: { enabled: false } } });
    const done = (await waitRunsDone(conv.id)).runs.find((r) => r.id === sent.runs[0].id)!;
    assert.equal(done.status, "done");
    assert.equal(done.text, "첫 조각 끝");
    await assert.rejects(service.sendTurn(conv.id, { text: "q2", targets: [{ id: "local" }], clientRequestId: rid() }), /설정에서 꺼 둔 도구/);
    await settingsService.updateSettings({ tools: { local: { enabled: true } } });
    await service.sendTurn(conv.id, { text: "q3", targets: [{ id: "local" }], clientRequestId: rid() });
    const next = (await waitRunsDone(conv.id)).runs.at(-1)!;
    assert.equal(next.status, "error");
    assert.match(next.errorText ?? "", /서버에 연결하지 못했습니다: 연결이 거절됐습니다/);
  });
});
