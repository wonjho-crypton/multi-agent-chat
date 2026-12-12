import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setLanguageSource } from "../src/lib/chat/i18n/index.ts";
import { isLocalRequest, requestGuard } from "../src/lib/chat/requestGuard.ts";
import { failureDetail, loginUrlIn, parseLoginStatus, scrubOutput } from "../src/lib/chat/toolLogin.ts";

/**
 * 구독 도구의 로그인 상태와 로그인 시작. 실제 도구는 부르지 않는다 — 셸 스크립트로 만든 가짜 도구만 쓴다.
 * 가짜 도구의 상태 출력에는 지어낸 계정 정보가 들어 있다(응답에 새지 않는지 보려고).
 */

const FAKE_TOOL = `#!/bin/sh
dir=$(dirname "$0"); tool=$(basename "$0")
state=$(cat "$dir/state-$tool" 2>/dev/null || echo out)
mode=$(cat "$dir/mode-$tool" 2>/dev/null || echo ok)
case "$tool $*" in
  "claude auth status"|"codex login status"|"agy login --status")
    [ "$mode" = status-hang ] && sleep 30
    if [ "$state" = in ]; then
      case $tool in
        claude) echo '{"loggedIn":true,"email":"someone@example.invalid","orgName":"Example Org","subscriptionType":"max"}';;
        codex) echo "Logged in using ChatGPT" >&2;;
        agy) echo "Signed in as someone@example.invalid (Google OAuth).";;
      esac
      exit 0
    fi
    [ "$tool" = claude ] && echo '{"loggedIn":false,"authMethod":"none"}'
    [ "$tool" = codex ] && echo "Not logged in" >&2
    exit 1;;
  "claude auth login"|"codex login"|"agy login")
    echo start >> "$dir/logins-$tool"; echo $$ > "$dir/pid-$tool"
    echo "Opening the browser. If it does not open, visit https://login.example.invalid/start?tool=$tool"
    case "$mode" in
      fail) echo "Sign-in was denied for someone@example.invalid" >&2; exit 3;;
      login-hang) sleep 30; exit 0;;
    esac
    while [ ! -f "$dir/go-$tool" ]; do sleep 0.05; done
    echo in > "$dir/state-$tool"; echo "Logged in as someone@example.invalid"; exit 0;;
esac
exit 64
`;

const TOOLS = ["claude", "codex", "agy"] as const;
type Tool = (typeof TOOLS)[number];

describe("도구 로그인 — 상태 출력 해석(순수 함수)", () => {
  it("Claude Code 는 JSON 의 loggedIn 만 읽는다", () => {
    assert.equal(parseLoginStatus("claude", { code: 0, stdout: '{"loggedIn":true,"email":"someone@example.invalid"}' }), "in");
    assert.equal(parseLoginStatus("claude", { code: 1, stdout: '{"loggedIn":false}' }), "out");
    // 종료 코드보다 loggedIn 이 먼저다. JSON 이 아니거나 loggedIn 이 없으면 알 수 없음.
    assert.equal(parseLoginStatus("claude", { code: 0, stdout: '{"loggedIn":false}' }), "out");
    assert.equal(parseLoginStatus("claude", { code: 0, stdout: "Logged in" }), "unknown");
    assert.equal(parseLoginStatus("claude", { code: 0, stdout: '{"loggedIn":"yes"}' }), "unknown");
    assert.equal(parseLoginStatus("claude", { code: 0, stdout: "" }), "unknown");
  });

  it("Codex·Agy 는 종료 코드로 읽는다. 시간 초과는 어느 도구든 알 수 없음", () => {
    for (const tool of ["codex", "agy"] as const) {
      assert.equal(parseLoginStatus(tool, { code: 0, stdout: "Signed in as someone@example.invalid" }), "in");
      assert.equal(parseLoginStatus(tool, { code: 1, stdout: "" }), "out");
      assert.equal(parseLoginStatus(tool, { code: 2, stdout: "" }), "unknown");
      assert.equal(parseLoginStatus(tool, { code: null, stdout: "" }), "unknown");
    }
    for (const tool of TOOLS) assert.equal(parseLoginStatus(tool, { code: 0, stdout: '{"loggedIn":true}', timedOut: true }), "unknown");
  });

  it("도구가 낸 글에서 계정 정보를 지우고, 주소와 실패 이유만 고른다", () => {
    assert.equal(scrubOutput("\u001b[31mdenied\u001b[0m for someone@example.invalid"), "denied for …");
    assert.equal(loginUrlIn("Opening…\nvisit https://login.example.invalid/start?x=1."), "https://login.example.invalid/start?x=1");
    // 계정 정보가 든 주소와 https 가 아닌 주소는 쓰지 않는다.
    assert.equal(loginUrlIn("visit https://login.example.invalid/?login_hint=someone%40example.invalid"), undefined);
    assert.equal(loginUrlIn("visit http://localhost:1455/callback"), undefined);
    assert.equal(loginUrlIn("no address here"), undefined);
    assert.equal(failureDetail("visit https://login.example.invalid/start\n\nSign-in was denied for someone@example.invalid\n"), "Sign-in was denied for …");
    assert.equal(failureDetail(""), "");
  });

  it("이 컴퓨터에서 연 화면만 로그인을 시작할 수 있다", () => {
    const req = (host: string) => ({ method: "POST", headers: { get: (name: string) => (name === "host" ? host : name === "origin" ? `http://${host}` : null) } });
    for (const host of ["localhost:3210", "127.0.0.1:3210", "[::1]:3210", "LOCALHOST"]) assert.equal(isLocalRequest(req(host)), true, host);
    const saved = process.env.MMC_ALLOWED_HOSTS;
    process.env.MMC_ALLOWED_HOSTS = "mybox.test";
    try {
      // 받게 해 둔 다른 이름은 요청은 받지만 로그인은 시작하지 못한다.
      assert.equal(requestGuard(req("mybox.test:3210")), null);
      for (const host of ["mybox.test:3210", "192.168.0.5:3210", "localhost.example.com", ""]) assert.equal(isLocalRequest(req(host)), false, host);
    } finally {
      if (saved === undefined) delete process.env.MMC_ALLOWED_HOSTS;
      else process.env.MMC_ALLOWED_HOSTS = saved;
    }
  });
});

describe("도구 로그인 — 가짜 도구로 실행", () => {
  const saved = { ...process.env };
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mmc-login-"));
  const bin = path.join(root, "bin");
  let login: typeof import("../src/lib/chat/toolLogin.ts");

  const file = (name: string, tool: Tool) => path.join(bin, `${name}-${tool}`);
  const set = (name: string, tool: Tool, value: string) => fs.writeFileSync(file(name, tool), value);
  const starts = (tool: Tool) => (fs.existsSync(file("logins", tool)) ? fs.readFileSync(file("logins", tool), "utf8").trim().split("\n").length : 0);
  const alive = (tool: Tool) => {
    try {
      process.kill(Number(fs.readFileSync(file("pid", tool), "utf8")), 0);
      return true;
    } catch {
      return false;
    }
  };
  /** 도구 줄에 보이는 것(지금 쓰는 계정의 상태). 계정 목록은 아래의 계정 시험에서 따로 본다. */
  const head = <T extends { accounts: unknown; canAddAccount: unknown }>(tool: T) => {
    const { accounts: _accounts, canAddAccount: _canAdd, ...rest } = tool;
    void _accounts; void _canAdd;
    return rest;
  };
  const view = async (tool: Tool, local = true) => head((await login.loginView({ local, fresh: true })).tools.find((item) => item.id === tool)!);
  const until = async (test: () => boolean | Promise<boolean>) => {
    for (let i = 0; i < 200; i += 1) {
      if (await test()) return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.fail("기다리던 일이 일어나지 않았다");
  };

  before(async () => {
    fs.mkdirSync(bin, { recursive: true });
    for (const tool of TOOLS) {
      fs.writeFileSync(path.join(bin, tool), FAKE_TOOL, { mode: 0o755 });
      process.env[`MMC_${tool.toUpperCase()}_BIN`] = path.join(bin, tool);
    }
    process.env.MMC_HOME = path.join(root, "home");
    login = await import("../src/lib/chat/toolLogin.ts");
  });

  beforeEach(async () => {
    await login.resetLoginState();
    for (const name of fs.readdirSync(bin)) if (name.includes("-")) fs.rmSync(path.join(bin, name));
    for (const tool of TOOLS) process.env[`MMC_${tool.toUpperCase()}_BIN`] = path.join(bin, tool);
  });

  after(async () => {
    await login.resetLoginState();
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("상태: 세 도구의 로그인됨·로그인 필요·설치 안 됨·시간 초과", async () => {
    for (const tool of TOOLS) {
      assert.equal(await login.readLoginState(tool, { fresh: true }), "out", tool);
      set("state", tool, "in");
      // 조금 전에 읽은 값은 다시 묻지 않고 쓴다. fresh 면 다시 묻는다.
      assert.equal(await login.readLoginState(tool), "out", tool);
      assert.equal(await login.readLoginState(tool, { fresh: true }), "in", tool);
      set("mode", tool, "status-hang");
      const started = Date.now();
      assert.equal(await login.readLoginState(tool, { fresh: true, timeoutMs: 300 }), "unknown", tool);
      assert.ok(Date.now() - started < 5_000);
      process.env[`MMC_${tool.toUpperCase()}_BIN`] = path.join(bin, `no-${tool}`);
      assert.equal(await login.readLoginState(tool, { fresh: true }), "missing", tool);
    }
  });

  it("응답에는 상태만 있고 계정 정보가 없다", async () => {
    for (const tool of TOOLS) set("state", tool, "in");
    const result = await login.loginView({ local: true, fresh: true });
    const missing = (id: string) => ({ id, state: "missing", accounts: [{ id: "", selected: true, state: "missing" }], canAddAccount: false });
    assert.deepEqual(result, { tools: [...TOOLS.map((id) => ({ id, state: "in", accounts: [{ id: "", selected: true, state: "in" }], canAddAccount: id !== "agy" })), missing("grok"), missing("copilot"), missing("hermes"), missing("openclaw")], canLogin: true });
    assert.equal(/@|example|Example Org|Google|ChatGPT|max/.test(JSON.stringify(result)), false);
    assert.equal((await login.loginView({ local: false })).canLogin, false);
  });

  it("로그인 시작: 기다리는 동안 주소를 보이고, 같은 도구를 두 번 띄우지 않으며, 끝나면 상태를 다시 읽는다", async () => {
    for (const tool of TOOLS) {
      assert.equal(await login.startLogin(tool), true, tool);
      assert.equal(await login.startLogin(tool), false, tool);
      await until(async () => (await view(tool)).waiting?.url !== undefined);
      const waiting = await view(tool);
      assert.equal(waiting.state, "out");
      assert.equal(waiting.waiting?.url, `https://login.example.invalid/start?tool=${tool}`);
      assert.ok(typeof waiting.waiting?.since === "number");
      assert.equal(starts(tool), 1, tool);
      // 브라우저에서 로그인을 마친 것으로 친다.
      set("go", tool, "");
      await login.loginSettled(tool);
      assert.deepEqual(await view(tool), { id: tool, state: "in" });
      assert.equal(alive(tool), false);
      // 이미 로그인돼 있으면 로그인 명령을 실행하지 않는다.
      assert.equal(await login.startLogin(tool), false);
      assert.equal(starts(tool), 1, tool);
    }
  });

  it("취소: 로그인 명령을 끝내고 기다리는 표시를 지운다", async () => {
    set("mode", "codex", "login-hang");
    assert.equal(await login.startLogin("codex"), true);
    await until(() => fs.existsSync(file("pid", "codex")));
    assert.equal(alive("codex"), true);
    assert.equal(await login.cancelLogin("codex"), true);
    assert.equal(alive("codex"), false);
    assert.deepEqual(await view("codex"), { id: "codex", state: "out" });
    assert.equal(await login.cancelLogin("codex"), false);
  });

  it("시간 초과: 로그인 명령을 끝내고 이유를 보인다", async () => {
    set("mode", "agy", "login-hang");
    assert.equal(await login.startLogin("agy", { timeoutMs: 300 }), true);
    await login.loginSettled("agy");
    assert.equal(alive("agy"), false);
    const result = await view("agy");
    assert.equal(result.state, "out");
    assert.equal(result.waiting, undefined);
    assert.equal(result.error, "Agy: 로그인을 기다리는 시간이 지났습니다.");
    // 이유는 보는 때의 언어로 쓴다.
    setLanguageSource(() => "en");
    try {
      assert.equal((await view("agy")).error, "Agy: the login timed out.");
    } finally {
      setLanguageSource(undefined);
    }
    // 다시 시작하면 앞의 실패 이유는 지워진다.
    assert.equal(await login.startLogin("agy"), true);
    assert.equal((await view("agy")).error, undefined);
  });

  it("실패: 도구가 준 이유를 계정 정보 없이 보인다", async () => {
    set("mode", "claude", "fail");
    assert.equal(await login.startLogin("claude"), true);
    await login.loginSettled("claude");
    const result = await view("claude");
    assert.equal(result.state, "out");
    assert.equal(result.error, "Claude Code: 로그인 명령이 종료 코드 3 로 끝났습니다. Sign-in was denied for …");
    assert.equal(JSON.stringify(result).includes("@"), false);
  });

  it("요청 처리: 다른 이름으로 연 화면의 시작은 거절하고, 설치되지 않은 도구는 시작하지 못한다", async () => {
    await assert.rejects(login.loginAction({ tool: "claude", action: "start" }, false), (error: unknown) => error instanceof login.LoginError && error.status === 403 && error.message === "이 앱이 실행 중인 컴퓨터에서 로그인");
    assert.equal(starts("claude"), 0);
    for (const body of [null, {}, { tool: "claude" }, { tool: "local", action: "start" }, { tool: "claude", action: "logout" }]) {
      await assert.rejects(login.loginAction(body, true), (error: unknown) => error instanceof login.LoginError && error.status === 400);
    }
    process.env.MMC_CODEX_BIN = path.join(bin, "no-codex");
    await assert.rejects(login.loginAction({ tool: "codex", action: "start" }, true), (error: unknown) => error instanceof login.LoginError && error.status === 400 && /설치 안 됨/.test(error.message));
    // 취소는 어디서든 받는다(기다리던 것이 없으면 아무 일도 없다).
    const cancelled = await login.loginAction({ tool: "claude", action: "cancel" }, false);
    assert.equal(cancelled.canLogin, false);
    // 이 컴퓨터에서 연 화면의 시작.
    set("mode", "claude", "login-hang");
    const started = await login.loginAction({ tool: "claude", action: "start" }, true);
    assert.ok(started.tools.find((item) => item.id === "claude")?.waiting);
    await until(() => starts("claude") === 1);
  });
});

describe("첫 실행 판단", () => {
  const saved = { ...process.env };
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mmc-first-"));

  after(() => {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("저장한 설정도 대화도 없을 때만 첫 실행이다", async () => {
    process.env.MMC_HOME = path.join(root, "home");
    for (const key of ["MMC_DB", "MMC_OPENAI_BASE_URL", "MMC_OPENAI_API_KEY", "MMC_OPENAI_MODEL"]) delete process.env[key];
    const settingsService = await import("../src/lib/chat/settingsService.ts");
    const { settingsPath } = await import("../src/lib/chat/settings.ts");
    const db = await import("../src/lib/chat/db.ts");
    assert.equal(settingsService.firstRunOf({ settingsSaved: false, conversations: 0 }), true);
    assert.equal(settingsService.firstRunOf({ settingsSaved: true, conversations: 0 }), false);
    assert.equal(settingsService.firstRunOf({ settingsSaved: false, conversations: 2 }), false);

    assert.equal(settingsService.isFirstRun(), true);
    // 대화가 하나라도 있으면 첫 실행이 아니다.
    const now = new Date().toISOString();
    db.tx((handle) => handle.prepare("INSERT INTO chat_conversations (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)").run("c1", "t", now, now));
    assert.equal(settingsService.isFirstRun(), false);
    db.tx((handle) => handle.prepare("DELETE FROM chat_conversations").run());
    assert.equal(settingsService.isFirstRun(), true);
    // "시작"은 설정을 저장한다 — 그 뒤로는 첫 실행이 아니다.
    await settingsService.updateSettings({ language: "ko" });
    assert.equal(fs.existsSync(settingsPath()), true);
    assert.equal(settingsService.isFirstRun(), false);
    db.closeChatDb();
  });
});
