import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { computeUnseen, type CarryRun } from "../src/lib/chat/carryOver.ts";

/**
 * 구독 계정 추가·고르기·로그인·로그아웃·빼기. 실제 도구는 부르지 않는다 — 셸 스크립트로 만든 가짜 도구만 쓴다.
 * 가짜 도구는 설정 폴더를 가리키는 환경변수(CLAUDE_CONFIG_DIR / CODEX_HOME)가 있으면 그 폴더에, 없으면 "이 컴퓨터의 로그인" 자리에
 * 로그인 상태를 둔다. 출력에는 지어낸 계정 정보가 들어 있다(응답에 새지 않는지 보려고).
 */
const FAKE_TOOL = `#!/bin/sh
dir=$(dirname "$0"); tool=$(basename "$0")
case $tool in claude) conf="$CLAUDE_CONFIG_DIR";; codex) conf="$CODEX_HOME";; *) conf="";; esac
if [ -n "$conf" ]; then statefile="$conf/fake-state"; else statefile="$dir/state-$tool"; fi
state=$(cat "$statefile" 2>/dev/null || echo out)
mode=$(cat "$dir/mode-$tool" 2>/dev/null || echo ok)
echo "$tool|$*|$conf" >> "$dir/calls"
case "$tool $*" in
  "claude auth status"|"codex login status"|"agy login --status")
    if [ "$state" = in ]; then
      [ "$tool" = claude ] && echo '{"loggedIn":true,"email":"someone@example.invalid","orgName":"Example Org"}'
      [ "$tool" = agy ] && echo "Signed in as someone@example.invalid"
      exit 0
    fi
    [ "$tool" = claude ] && echo '{"loggedIn":false}'
    exit 1;;
  "claude auth login"|"codex login"|"agy login")
    echo "Opening the browser. If it does not open, visit https://login.example.invalid/start?tool=$tool"
    while [ ! -f "$dir/go-$tool" ]; do sleep 0.05; done
    rm -f "$dir/go-$tool"; echo in > "$statefile"; echo "Logged in as someone@example.invalid"; exit 0;;
  "claude auth logout"|"codex logout"|"agy logout")
    [ "$mode" = logout-fail ] && { echo "Could not sign out someone@example.invalid" >&2; exit 4; }
    echo out > "$statefile"; echo "Logged out someone@example.invalid"; exit 0;;
esac
exit 64
`;

const TOOLS = ["claude", "codex", "agy"] as const;
type Tool = (typeof TOOLS)[number];

describe("구독 계정 — 가짜 도구로", () => {
  const saved = { ...process.env };
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mmc-accounts-")));
  const bin = path.join(root, "bin");
  let caseNo = 0;
  let home = "";
  let accounts: typeof import("../src/lib/chat/accounts.ts");
  let login: typeof import("../src/lib/chat/toolLogin.ts");
  let settings: typeof import("../src/lib/chat/settings.ts");
  let db: typeof import("../src/lib/chat/db.ts");
  let runner: typeof import("../src/lib/chat/runner.ts");

  const set = (name: string, tool: Tool, value: string) => fs.writeFileSync(path.join(bin, `${name}-${tool}`), value);
  const calls = () => (fs.existsSync(path.join(bin, "calls")) ? fs.readFileSync(path.join(bin, "calls"), "utf8").trim().split("\n").map((line) => line.split("|")) : []);
  const until = async (test: () => boolean | Promise<boolean>) => {
    for (let i = 0; i < 200; i += 1) {
      if (await test()) return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.fail("기다리던 일이 일어나지 않았다");
  };
  const toolView = async (tool: Tool, local = true) => (await login.loginView({ local, fresh: true })).tools.find((item) => item.id === tool)!;
  const act = (body: Record<string, unknown>, local = true) => login.loginAction(body, local);
  const rejects = (promise: Promise<unknown>, status: number) => assert.rejects(promise, (error: unknown) => (error as { status?: number }).status === status);
  const insertRun = (id: string, target: string, runtime: object, pid: number | null = 1) =>
    db.tx((d) => d.prepare(`INSERT INTO chat_runs (id, conversation_id, turn_id, target, kind, status, started_at, pid, runtime_json) VALUES (?, 'c', 't', ?, 'answer', 'running', ?, ?, ?)`).run(id, target, new Date().toISOString(), pid, JSON.stringify(runtime)));

  before(async () => {
    fs.mkdirSync(bin, { recursive: true });
    for (const tool of TOOLS) {
      fs.writeFileSync(path.join(bin, tool), FAKE_TOOL, { mode: 0o755 });
      process.env[`MMC_${tool.toUpperCase()}_BIN`] = path.join(bin, tool);
    }
    delete process.env.CLAUDE_CONFIG_DIR;
    delete process.env.CODEX_HOME;
    process.env.MMC_HOME = path.join(root, "home-0");
    accounts = await import("../src/lib/chat/accounts.ts");
    login = await import("../src/lib/chat/toolLogin.ts");
    settings = await import("../src/lib/chat/settings.ts");
    db = await import("../src/lib/chat/db.ts");
    runner = await import("../src/lib/chat/runner.ts");
  });

  beforeEach(async () => {
    await login.resetLoginState();
    db.closeChatDb();
    caseNo += 1;
    home = path.join(root, `home-${caseNo}`);
    process.env.MMC_HOME = home;
    delete process.env.MMC_DB;
    delete process.env.CLAUDE_CONFIG_DIR;
    delete process.env.CODEX_HOME;
    settings.resetSettingsCache();
    for (const name of fs.readdirSync(bin)) if (!(TOOLS as readonly string[]).includes(name)) fs.rmSync(path.join(bin, name));
  });

  after(async () => {
    await login.resetLoginState();
    db.closeChatDb();
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("추가: 이름을 적으면 <앱 폴더>/accounts/<도구>/<id>(0700)가 생기고 설정에 남는다. Agy 는 추가할 수 없다", () => {
    const personal = accounts.addAccount("claude", "  개인  ");
    assert.match(personal.id, /^[a-z0-9]{8,24}$/);
    assert.equal(personal.name, "개인");
    const dir = accounts.accountDir("claude", personal.id);
    assert.equal(dir, path.join(home, "accounts", "claude", personal.id));
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
    assert.deepEqual(fs.readdirSync(dir), [], "빈 폴더다 — 인증 파일은 도구가 만든다");
    const work = accounts.addAccount("codex", "회사");
    assert.deepEqual(accounts.listAccounts("claude"), [personal]);
    assert.deepEqual(accounts.listAccounts("codex"), [work]);
    // 저장된 파일: 계정은 id 와 이름뿐이다.
    const stored = JSON.parse(fs.readFileSync(path.join(home, "settings.json"), "utf8"));
    assert.deepEqual(stored.tools.claude.accounts, [{ id: personal.id, name: "개인" }]);
    assert.equal(stored.tools.claude.account, undefined, "추가만으로 쓰는 계정이 바뀌지 않는다");
    assert.equal(accounts.selectedAccount("claude"), "");

    // 이름: 비었거나 너무 길거나 줄바꿈이 있으면 거절. 같은 이름(대소문자 무시)도 거절.
    for (const bad of ["", "   ", "x".repeat(41), "a\u0000b", 3, null]) assert.throws(() => accounts.addAccount("claude", bad), (e: unknown) => (e as { status?: number }).status === 400, String(bad));
    accounts.addAccount("claude", "Work");
    assert.throws(() => accounts.addAccount("claude", "work"), /Work|work/);
    // Agy 는 설정 폴더를 따로 받는 공식 방법이 없다.
    assert.equal(accounts.supportsAccounts("agy"), false);
    assert.throws(() => accounts.addAccount("agy", "개인"), (e: unknown) => (e as { status?: number }).status === 400);
    assert.equal(fs.existsSync(path.join(home, "accounts", "agy")), false);
    // 도구마다 8개까지.
    for (let i = 0; i < 7; i += 1) accounts.addAccount("codex", `계정 ${i}`);
    assert.throws(() => accounts.addAccount("codex", "아홉째"), (e: unknown) => (e as { status?: number }).status === 400);
  });

  it("설정 저장 요청으로는 계정을 바꾸지 못하고, 다른 설정을 저장해도 계정은 그대로다", () => {
    const personal = accounts.addAccount("claude", "개인");
    accounts.selectAccount("claude", personal.id);
    const current = settings.readSettings();
    assert.throws(() => settings.applySettingsPatch(current, { tools: { claude: { account: personal.id } } }), (e: unknown) => (e as { status?: number }).status === 400);
    assert.throws(() => settings.applySettingsPatch(current, { tools: { claude: { accounts: [] } } }), (e: unknown) => (e as { status?: number }).status === 400);
    settings.writeSettings(settings.applySettingsPatch(current, { tools: { claude: { enabled: false, defaultModel: "opus" } } }));
    assert.equal(accounts.selectedAccount("claude"), personal.id);
    assert.deepEqual(accounts.listAccounts("claude"), [personal]);
    // 파일에 적힌 계정이 틀린 모양이면 조용히 버리지 않고 오류를 낸다. 목록에 없는 계정을 고른 파일도 같다.
    for (const tools of [{ claude: { accounts: [{ id: "../x", name: "a" }] } }, { claude: { accounts: [{ id: personal.id, name: "" }] } }, { claude: { account: "aaaaaaaaaaaa" } }, { claude: { accounts: "x" } }]) {
      assert.throws(() => settings.parseSettingsFile({ version: 2, tools, services: [] }), String(JSON.stringify(tools)));
    }
    // 고르기: 목록에 없는 계정은 거절, "" 는 이 컴퓨터의 로그인.
    assert.throws(() => accounts.selectAccount("claude", "aaaaaaaaaaaa"), (e: unknown) => (e as { status?: number }).status === 400);
    accounts.selectAccount("claude", "");
    assert.equal(accounts.selectedAccount("claude"), "");
  });

  it("도구에 넘기는 환경: 추가한 계정이면 그 폴더를 가리키는 값을 넣는다(CODEX_* 를 지운 뒤에). 이 컴퓨터의 로그인에는 넣지 않는다", () => {
    const personal = accounts.addAccount("claude", "개인");
    const work = accounts.addAccount("codex", "회사");
    process.env.CODEX_HOME = "/somewhere/else";
    process.env.CODEX_SANDBOX = "1";
    try {
      assert.equal(runner.toolEnv("codex").CODEX_HOME, undefined, "서버가 물려받은 CODEX_* 는 지운다");
      const codex = runner.toolEnv("codex", work.id);
      assert.equal(codex.CODEX_HOME, accounts.accountDir("codex", work.id));
      assert.equal(codex.CODEX_SANDBOX, undefined);
      assert.equal(codex.CLAUDE_CONFIG_DIR, undefined);
      const claude = runner.toolEnv("claude", personal.id);
      assert.equal(claude.CLAUDE_CONFIG_DIR, accounts.accountDir("claude", personal.id));
      assert.equal(claude.CODEX_HOME, undefined);
      assert.equal(runner.toolEnv("claude").CLAUDE_CONFIG_DIR, undefined);
      assert.equal(runner.toolEnv("agy", "").HOME, process.env.HOME, "HOME 은 바꾸지 않는다");
      assert.throws(() => runner.toolEnv("claude", "../../etc"), (e: unknown) => (e as { status?: number }).status === 400);
    } finally {
      delete process.env.CODEX_HOME;
      delete process.env.CODEX_SANDBOX;
    }
  });

  it("상태와 로그인은 계정마다 그 폴더로 한다. 응답에는 적은 이름과 상태만 있고 계정 정보가 없다", async () => {
    set("state", "claude", "in");
    const personal = accounts.addAccount("claude", "개인");
    const dir = accounts.accountDir("claude", personal.id);
    let view = await toolView("claude");
    assert.deepEqual(view, {
      id: "claude", state: "in", canAddAccount: true,
      accounts: [{ id: "", selected: true, state: "in" }, { id: personal.id, name: "개인", selected: false, state: "out" }],
    });
    assert.deepEqual(calls().filter((call) => call[1] === "auth status").map((call) => call[2]).sort(), ["", dir], "상태 명령을 계정마다 그 폴더로 실행한다");

    // 추가한 계정의 로그인: 그 폴더로 로그인 명령을 실행한다. 이 컴퓨터의 로그인은 그대로다.
    await act({ tool: "claude", action: "start", account: personal.id });
    await until(async () => (await toolView("claude")).accounts[1].waiting?.url !== undefined);
    view = await toolView("claude");
    assert.equal(view.waiting, undefined, "도구 줄은 지금 쓰는 계정(이 컴퓨터의 로그인)의 상태다");
    assert.equal(view.accounts[1].waiting?.url, "https://login.example.invalid/start?tool=claude");
    assert.deepEqual(calls().filter((call) => call[1] === "auth login").map((call) => call[2]), [dir]);
    set("go", "claude", "");
    await login.loginSettled("claude", personal.id);
    view = await toolView("claude");
    assert.deepEqual(view.accounts.map((item) => item.state), ["in", "in"]);
    assert.deepEqual(fs.readdirSync(dir), ["fake-state"], "폴더 안의 것은 도구가 만든 것뿐이다");

    // 고르면 도구 줄이 그 계정의 상태와 이름을 보인다.
    view = (await act({ tool: "claude", action: "selectAccount", account: personal.id })).tools[0];
    assert.equal(view.accountName, "개인");
    assert.deepEqual(view.accounts.map((item) => item.selected), [false, true]);
    assert.equal(accounts.selectedAccount("claude"), personal.id);
    // 계정 정보는 어디에도 없다.
    assert.equal(/@|someone|example\.invalid|Example Org/.test(JSON.stringify(await login.loginView({ local: true, fresh: true })).replace(/https:\/\/login\.example\.invalid[^"]*/g, "")), false);
    // 없는 계정으로는 아무것도 하지 않는다.
    await rejects(act({ tool: "claude", action: "start", account: "aaaaaaaaaaaa" }), 400);
    await rejects(act({ tool: "agy", action: "start", account: personal.id }), 400);
  });

  it("로그아웃: 확인을 거치고, 그 계정의 폴더로 로그아웃 명령을 실행한다. 다른 계정은 그대로다", async () => {
    for (const tool of TOOLS) set("state", tool, "in");
    const personal = accounts.addAccount("claude", "개인");
    const dir = accounts.accountDir("claude", personal.id);
    fs.writeFileSync(path.join(dir, "fake-state"), "in");
    // 확인 없이는 하지 않는다. 다른 이름으로 연 화면에서도 하지 않는다.
    await rejects(act({ tool: "claude", action: "logout", account: personal.id }), 400);
    await rejects(act({ tool: "claude", action: "logout", account: personal.id, confirm: "yes" }), 400);
    await rejects(act({ tool: "claude", action: "logout", account: personal.id, confirm: true }, false), 403);
    await rejects(act({ tool: "claude", action: "addAccount", name: "회사" }, false), 403);
    await rejects(act({ tool: "claude", action: "removeAccount", account: personal.id, confirm: true }, false), 403);
    await rejects(act({ tool: "claude", action: "start", account: personal.id }, false), 403);
    assert.equal(calls().some((call) => /logout|auth login$/.test(call[1])), false);

    // 추가한 계정만 로그아웃된다.
    let view = (await act({ tool: "claude", action: "logout", account: personal.id, confirm: true })).tools[0];
    assert.deepEqual(view.accounts.map((item) => item.state), ["in", "out"]);
    assert.deepEqual(calls().filter((call) => call[1] === "auth logout").map((call) => call[2]), [dir]);
    // 이 컴퓨터의 로그인: 도구가 원래 쓰는 자리로 실행한다(폴더 값을 넣지 않는다).
    view = (await act({ tool: "claude", action: "logout", confirm: true })).tools[0];
    assert.deepEqual(view.accounts.map((item) => item.state), ["out", "out"]);
    assert.deepEqual(calls().filter((call) => call[1] === "auth logout").map((call) => call[2]), [dir, ""]);
    // Codex · Agy 의 명령.
    await act({ tool: "codex", action: "logout", confirm: true });
    await act({ tool: "agy", action: "logout", confirm: true });
    assert.deepEqual(calls().filter((call) => call[1] === "logout").map((call) => call[0]), ["codex", "agy"]);
    // Grok·Copilot 은 이 시험에서 깔려 있지 않다(test/setup.ts).
    assert.deepEqual((await login.loginView({ local: true, fresh: true })).tools.map((tool) => tool.state), ["out", "out", "out", "missing", "missing", "missing", "missing"]);
  });

  it("로그아웃: 답하는 중이면 거절하고, 명령이 실패해 아직 로그인돼 있으면 그 이유를 보인다", async () => {
    set("state", "claude", "in");
    const personal = accounts.addAccount("claude", "개인");
    fs.writeFileSync(path.join(accounts.accountDir("claude", personal.id), "fake-state"), "in");
    // 이 컴퓨터의 로그인으로 답하는 중: 그 로그인은 로그아웃하지 못하고, 다른 계정은 할 수 있다.
    insertRun("r1", "claude", {});
    await rejects(act({ tool: "claude", action: "logout", confirm: true }), 409);
    assert.equal(calls().some((call) => call[1] === "auth logout"), false);
    assert.equal((await toolView("claude")).state, "in");
    // 그 계정으로 답하는 중이면 그 계정의 로그아웃과 빼기를 거절한다.
    insertRun("r2", "claude", { account: { id: personal.id, name: "개인" } });
    await rejects(act({ tool: "claude", action: "logout", account: personal.id, confirm: true }), 409);
    await rejects(act({ tool: "claude", action: "removeAccount", account: personal.id, confirm: true }), 409);
    assert.equal(fs.existsSync(accounts.accountDir("claude", personal.id)), true);
    // 아직 도구를 띄우기 전인 실행은 어느 계정으로 갈지 모른다 — 그 도구의 모든 계정에서 거절한다.
    db.tx((d) => d.prepare(`DELETE FROM chat_runs`).run());
    insertRun("r3", "claude", {}, null);
    await rejects(act({ tool: "claude", action: "logout", account: personal.id, confirm: true }), 409);
    // 다른 도구의 실행은 상관없다.
    db.tx((d) => d.prepare(`DELETE FROM chat_runs`).run());
    insertRun("r4", "codex", {});
    set("mode", "claude", "logout-fail");
    const failed = (await act({ tool: "claude", action: "logout", confirm: true })).tools[0];
    assert.equal(failed.state, "in");
    assert.match(failed.error ?? "", /4/);
    assert.match(failed.error ?? "", /Could not sign out …/);
    assert.equal(/@|someone/.test(JSON.stringify(failed)), false);
    // 로그아웃하지 못한 계정은 빼지 않는다(폴더를 지우지 않는다).
    await rejects(act({ tool: "claude", action: "removeAccount", account: personal.id, confirm: true }), 502);
    assert.equal(fs.existsSync(accounts.accountDir("claude", personal.id)), true);
    assert.deepEqual(accounts.listAccounts("claude"), [personal]);
  });

  it("계정 빼기: 로그아웃한 뒤 그 계정의 폴더만 지운다. 쓰던 계정이면 이 컴퓨터의 로그인으로 돌아간다", async () => {
    set("state", "codex", "in");
    const one = accounts.addAccount("codex", "개인");
    const two = accounts.addAccount("codex", "회사");
    const dirOne = accounts.accountDir("codex", one.id);
    const dirTwo = accounts.accountDir("codex", two.id);
    for (const dir of [dirOne, dirTwo]) {
      fs.writeFileSync(path.join(dir, "fake-state"), "in");
      fs.mkdirSync(path.join(dir, "sessions"));
      fs.writeFileSync(path.join(dir, "sessions", "x.jsonl"), "{}");
    }
    accounts.selectAccount("codex", one.id);
    db.tx((d) => { db.saveToolQuota(d, "codex", one.id, [{ window: "7d", usedPct: 10 }], new Date().toISOString()); db.saveTargetSession(d, "c1", "codex", { sessionId: "s-one" }, one.id); db.saveTargetSession(d, "c1", "codex", { sessionId: "s-two" }, two.id); });
    await rejects(act({ tool: "codex", action: "removeAccount", account: one.id }), 400);
    const view = (await act({ tool: "codex", action: "removeAccount", account: one.id, confirm: true })).tools[1];
    assert.deepEqual(view.accounts.map((item) => [item.id, item.selected, item.state]), [["", true, "in"], [two.id, false, "in"]]);
    assert.deepEqual(calls().filter((call) => call[1] === "logout").map((call) => call[2]), [dirOne], "빼기 전에 그 폴더로 로그아웃한다");
    assert.equal(fs.existsSync(dirOne), false);
    assert.equal(fs.existsSync(path.join(dirTwo, "sessions", "x.jsonl")), true, "다른 계정의 폴더는 그대로다");
    assert.equal(fs.readFileSync(path.join(bin, "state-codex"), "utf8"), "in", "이 컴퓨터의 로그인은 그대로다");
    assert.equal(accounts.selectedAccount("codex"), "");
    assert.deepEqual(db.readTx((d) => db.listToolQuota(d, "codex", one.id)), []);
    assert.equal(db.readTx((d) => db.getTargetSession(d, "c1", "codex", one.id))?.sessionId ?? null, null);
    assert.equal(db.readTx((d) => db.getTargetSession(d, "c1", "codex", two.id))?.sessionId, "s-two");
    // 이미 로그아웃된 계정은 로그아웃 명령 없이 뺀다.
    fs.writeFileSync(path.join(dirTwo, "fake-state"), "out");
    await act({ tool: "codex", action: "removeAccount", account: two.id, confirm: true });
    assert.equal(calls().filter((call) => call[1] === "logout").length, 1);
    assert.deepEqual(fs.readdirSync(path.join(home, "accounts", "codex")), []);
    assert.deepEqual(accounts.listAccounts("codex"), []);
  });

  it("이 컴퓨터의 로그인 폴더는 어떤 경우에도 지우지 않는다", async () => {
    // "이 컴퓨터의 로그인"이 쓰는 폴더(서버에 주어진 설정 폴더)와 그 안의 파일.
    const system = path.join(root, `system-${caseNo}`);
    fs.mkdirSync(path.join(system, "projects"), { recursive: true });
    fs.writeFileSync(path.join(system, "keep.json"), "{}");
    const intact = () => fs.existsSync(path.join(system, "keep.json")) && fs.existsSync(path.join(system, "projects"));
    process.env.CLAUDE_CONFIG_DIR = system;
    set("state", "claude", "in");
    const refused = (fn: () => unknown) => assert.throws(fn, (e: unknown) => (e as { status?: number }).status === 400);

    // 1) 빈 id(= 이 컴퓨터의 로그인)와 계정 id 모양이 아닌 값은 지우기를 시작하지도 않는다.
    for (const id of ["", ".", "..", "../..", "../../system", system, "a/b", "ABCDEFGH", "abc"]) refused(() => accounts.removeAccountDir("claude", id));
    refused(() => accounts.removeAccountDir("agy", "aaaaaaaaaaaa"));
    await rejects(act({ tool: "claude", action: "removeAccount", account: "", confirm: true }), 400);
    await rejects(act({ tool: "claude", action: "removeAccount", confirm: true }), 400);
    await rejects(act({ tool: "claude", action: "removeAccount", account: "../..", confirm: true }), 400);
    assert.equal(intact(), true);

    // 2) 계정 자리가 이 컴퓨터의 로그인 폴더를 가리키는 링크로 바뀌어 있어도 지우지 않는다.
    const linked = accounts.addAccount("claude", "링크");
    const linkedDir = accounts.accountDir("claude", linked.id);
    fs.rmdirSync(linkedDir);
    fs.symlinkSync(system, linkedDir);
    refused(() => accounts.removeAccountDir("claude", linked.id));
    await rejects(act({ tool: "claude", action: "removeAccount", account: linked.id, confirm: true }), 400);
    assert.equal(intact(), true);
    assert.equal(fs.lstatSync(linkedDir).isSymbolicLink(), true, "링크도 그대로 둔다");
    fs.unlinkSync(linkedDir);

    // 3) 계정 폴더들이 놓이는 자리(accounts/claude)가 다른 곳을 가리키는 링크여도 지우지 않는다.
    const elsewhere = path.join(root, `elsewhere-${caseNo}`);
    fs.mkdirSync(path.join(elsewhere, linked.id), { recursive: true });
    fs.writeFileSync(path.join(elsewhere, linked.id, "keep.json"), "{}");
    fs.rmSync(path.join(home, "accounts", "claude"), { recursive: true });
    fs.symlinkSync(elsewhere, path.join(home, "accounts", "claude"));
    refused(() => accounts.removeAccountDir("claude", linked.id));
    assert.equal(fs.existsSync(path.join(elsewhere, linked.id, "keep.json")), true);
    fs.unlinkSync(path.join(home, "accounts", "claude"));

    // 4) 서버가 계정 폴더 자리를 자기 설정 폴더로 받아 돌고 있으면(그 폴더가 곧 이 컴퓨터의 로그인) 지우지 않는다.
    const own = accounts.addAccount("claude", "서버의 폴더");
    const ownDir = accounts.accountDir("claude", own.id);
    fs.writeFileSync(path.join(ownDir, "keep.json"), "{}");
    process.env.CLAUDE_CONFIG_DIR = ownDir;
    refused(() => accounts.removeAccountDir("claude", own.id));
    assert.equal(fs.existsSync(path.join(ownDir, "keep.json")), true);
    // 그 폴더 안쪽을 가리켜도 같다.
    process.env.CLAUDE_CONFIG_DIR = path.join(ownDir, "inner");
    fs.mkdirSync(path.join(ownDir, "inner"));
    refused(() => accounts.removeAccountDir("claude", own.id));
    assert.equal(fs.existsSync(path.join(ownDir, "keep.json")), true);

    // 5) 제자리에 있는 진짜 계정 폴더는 지워지고, 이 컴퓨터의 로그인 폴더는 끝까지 그대로다.
    process.env.CLAUDE_CONFIG_DIR = system;
    accounts.removeAccountDir("claude", own.id);
    assert.equal(fs.existsSync(ownDir), false);
    accounts.removeAccountDir("claude", own.id); // 없는 폴더는 아무 일도 없다
    assert.equal(intact(), true);
    // 로그아웃 뒤에도 폴더는 남는다(로그아웃은 도구가 한다 — 앱은 이 폴더를 지우지 않는다).
    await act({ tool: "claude", action: "logout", confirm: true });
    assert.equal(intact(), true);
  });

  it("세션과 남은 한도는 계정마다 따로 둔다", () => {
    db.tx((d) => {
      db.saveTargetSession(d, "c1", "claude", { cwd: "/work" });
      db.saveTargetSession(d, "c1", "claude", { sessionId: "s-system" });
      db.saveTargetSession(d, "c1", "claude", { sessionId: "s-a" }, "aaaaaaaaaaaa");
    });
    const get = (account?: string) => db.readTx((d) => db.getTargetSession(d, "c1", "claude", account));
    assert.deepEqual(get(), { sessionId: "s-system", cwd: "/work" });
    assert.deepEqual(get("aaaaaaaaaaaa"), { sessionId: "s-a", cwd: "/work" }, "작업 폴더는 계정과 상관없이 하나다");
    assert.deepEqual(get("bbbbbbbbbbbb"), { sessionId: null, cwd: "/work" }, "그 계정으로 보낸 적이 없으면 이어갈 세션이 없다");
    db.tx((d) => db.saveTargetSession(d, "c1", "claude", { sessionId: "s-a2" }, "aaaaaaaaaaaa"));
    assert.equal(get("aaaaaaaaaaaa")?.sessionId, "s-a2");
    assert.equal(get()?.sessionId, "s-system");
    assert.equal(db.readTx((d) => db.getTargetSession(d, "c2", "claude", "aaaaaaaaaaaa")), null);
  });
});

describe("구독 계정 — 앞 대화 붙이기(순수 함수)", () => {
  const run = (id: string, turnId: string, patch: Partial<CarryRun> = {}): CarryRun => ({ id, turnId, target: "claude", kind: "answer", status: "done", text: `답 ${id}`, startedAt: `2026-12-11T00:00:0${id.slice(1)}.000Z`, carriedTurnIds: [], carriedRunIds: [], ...patch });
  const turns = [1, 2, 3, 4].map((seq) => ({ id: `t${seq}`, seq, text: `질문 ${seq}` }));
  const ids = (items: ReturnType<typeof computeUnseen>) => items.map((item) => item.id);

  it("다른 계정으로 주고받은 것은 이 계정의 세션이 본 적이 없다 — 질문과 답을 앞에 붙인다", () => {
    const runs = [run("r1", "t1"), run("r2", "t2")];
    // 같은 계정(이 컴퓨터의 로그인)으로 이어가면 붙일 것이 없다.
    assert.deepEqual(ids(computeUnseen({ turns, runs, target: "claude", currentTurnId: "t3", synthesis: false })), []);
    // 계정 A 로 바꾸면 앞의 질문과 답을 모두 붙인다.
    assert.deepEqual(ids(computeUnseen({ turns, runs, target: "claude", currentTurnId: "t3", synthesis: false, account: "a" })), ["t1", "r1", "t2", "r2"]);
    // A 로 한 번 보낸 뒤에는(그때 붙여 보낸 것을 기억한다) 다시 붙이지 않는다.
    const afterA = [...runs, run("r3", "t3", { account: "a", carriedTurnIds: ["t1", "t2"], carriedRunIds: ["r1", "r2"] })];
    assert.deepEqual(ids(computeUnseen({ turns, runs: afterA, target: "claude", currentTurnId: "t4", synthesis: false, account: "a" })), []);
    // 이 컴퓨터의 로그인으로 돌아오면: 그 세션이 못 본 것(A 로 한 질문과 답)만 붙인다.
    assert.deepEqual(ids(computeUnseen({ turns, runs: afterA, target: "claude", currentTurnId: "t4", synthesis: false })), ["t3", "r3"]);
    // 또 다른 계정 B: 전부 처음 본다.
    assert.deepEqual(ids(computeUnseen({ turns, runs: afterA, target: "claude", currentTurnId: "t4", synthesis: false, account: "b" })), ["t1", "r1", "t2", "r2", "t3", "r3"]);
  });

  it("중단된 답을 다시 붙이는 것은 같은 계정의 것만이다", () => {
    const runs = [run("r1", "t1", { status: "interrupted", account: "a" })];
    assert.deepEqual(ids(computeUnseen({ turns, runs, target: "claude", currentTurnId: "t2", synthesis: false, account: "a" })), ["r1"]);
    // 다른 계정에서는 그 질문도 처음이고, 중단된 답은 끝난 답이 아니므로 붙이지 않는다.
    assert.deepEqual(ids(computeUnseen({ turns, runs, target: "claude", currentTurnId: "t2", synthesis: false })), ["t1"]);
  });
});
