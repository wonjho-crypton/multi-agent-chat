import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { removeTemp } from "./fakeCli.ts";
import { binNames, commandLineLength, launchSpec, parseCmdShim, readPath, resetStoreBinCache, storeAppBin, UnsupportedLauncherError, WINDOWS_RUN_WRAPPER, writePath } from "../src/lib/chat/platform.ts";
import { stdinPromptArgs } from "../src/lib/chat/cliStream.ts";

/**
 * Windows 경로는 이 맥에서 돌릴 수 있는 부분만 시험한다(.cmd 읽기·PATH 이름·표준 입력 전환·실행 프로그램).
 * 실제 Windows 에서 도구를 띄우는 것은 여기서 확인하지 못한다.
 */

// npm(cmd-shim)이 만드는 .cmd 의 실제 모양. 스크립트를 node 로 돌리는 것과 exe 를 바로 돌리는 것.
const NODE_SHIM = [
  "@ECHO off",
  "GOTO start",
  ":find_dp0",
  "SET dp0=%~dp0",
  "EXIT /b",
  ":start",
  "SETLOCAL",
  "CALL :find_dp0",
  "",
  'IF EXIST "%dp0%\\node.exe" (',
  '  SET "_prog=%dp0%\\node.exe"',
  ") ELSE (",
  '  SET "_prog=node"',
  "  SET PATHEXT=%PATHEXT:;.JS;=;%",
  ")",
  "",
  'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\openclaw\\openclaw.mjs" %*',
  "",
].join("\r\n");
const EXE_SHIM = '@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n"%dp0%\\node_modules\\@openai\\codex\\bin\\codex.exe"   %*\r\n';

describe("Windows: npm .cmd 읽기", () => {
  const dir = "C:\\Users\\me\\AppData\\Roaming\\npm";
  it("node 스크립트를 가리키는 .cmd → node + 스크립트 경로", () => {
    assert.deepEqual(parseCmdShim(NODE_SHIM, dir), { program: process.execPath, preArgs: [`${dir}\\node_modules\\openclaw\\openclaw.mjs`] });
  });
  it("exe 를 가리키는 .cmd → 그 exe", () => {
    assert.deepEqual(parseCmdShim(EXE_SHIM, dir), { program: `${dir}\\node_modules\\@openai\\codex\\bin\\codex.exe`, preArgs: [] });
  });
  it("모르는 모양(다른 변수·실행 줄 없음)은 null — 셸로 대신 띄우지 않는다", () => {
    assert.equal(parseCmdShim("@echo off\r\ncall %MYTOOL% %*\r\n", dir), null);
    assert.equal(parseCmdShim("@echo off\r\necho hi\r\n", dir), null);
  });
  it("launchSpec: .cmd 를 읽어 바꾸고, 모르는 .cmd 는 오류, .js 는 node 로", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mmc-shim-"));
    try {
      const good = path.join(tmp, "openclaw.cmd");
      fs.writeFileSync(good, NODE_SHIM);
      const spec = launchSpec(good, ["agent", "exec", "--", "줄1\n줄2 & echo x"], "win32");
      assert.equal(spec.command, process.execPath);
      assert.match(spec.args[0], /openclaw\.mjs$/);
      assert.deepEqual(spec.args.slice(1), ["agent", "exec", "--", "줄1\n줄2 & echo x"], "질문 글은 그대로 인자 하나");
      const bad = path.join(tmp, "weird.cmd");
      fs.writeFileSync(bad, "@echo off\r\n%WEIRD% %*\r\n");
      assert.throws(() => launchSpec(bad, [], "win32"), UnsupportedLauncherError);
      assert.deepEqual(launchSpec("/x/tool.js", ["a"], "darwin"), { command: process.execPath, args: ["/x/tool.js", "a"] });
      assert.deepEqual(launchSpec("/x/claude", ["a"], "darwin"), { command: "/x/claude", args: ["a"] });
    } finally {
      removeTemp(tmp);
    }
  });
});

describe("Windows: 찾기·환경", () => {
  it("도구 이름에 확장자를 붙여 찾는다(.exe 먼저). macOS 는 이름 그대로", () => {
    assert.deepEqual(binNames("claude", "win32"), ["claude.exe", "claude.cmd", "claude.bat", "claude.com"]);
    assert.deepEqual(binNames("claude", "darwin"), ["claude"]);
    assert.deepEqual(binNames("claude.exe", "win32"), ["claude.exe"]);
  });
  it("PATH 이름의 대소문자가 섞여도 하나만 남긴다", () => {
    const env = { Path: "C:\\a", OTHER: "1" } as unknown as NodeJS.ProcessEnv;
    assert.equal(readPath(env, "win32"), "C:\\a");
    writePath(env, "C:\\a;C:\\b", "win32");
    assert.deepEqual(Object.keys(env).filter((k) => k.toUpperCase() === "PATH"), ["Path"]);
    assert.equal(env.Path, "C:\\a;C:\\b");
  });
});

describe("Windows: 긴 질문은 표준 입력으로", () => {
  const prompt = "질문\n".repeat(10);
  it("Claude Code: -p 뒤의 글만 뺀다", () => {
    const args = ["-p", prompt, "--output-format", "stream-json", "--resume", "s1"];
    assert.deepEqual(stdinPromptArgs("claude", args, prompt), ["-p", "--output-format", "stream-json", "--resume", "s1"]);
  });
  it("Codex: 마지막 글 자리에 - (새 실행·이어가기 모두)", () => {
    assert.deepEqual(stdinPromptArgs("codex", ["exec", "--json", "--", prompt], prompt), ["exec", "--json", "--", "-"]);
    assert.deepEqual(stdinPromptArgs("codex", ["exec", "resume", "--", "sid", prompt], prompt), ["exec", "resume", "--", "sid", "-"]);
  });
  it("확인하지 않은 도구는 null", () => {
    assert.equal(stdinPromptArgs("grok", ["-p", prompt], prompt), null);
    assert.equal(stdinPromptArgs("openclaw", ["agent", "exec", "--", prompt], prompt), null);
  });
  it("명령줄 길이는 글 길이보다 길게 센다(따옴표·이스케이프)", () => {
    assert.ok(commandLineLength("node", ["a\"b", "c d"]) > "node a\"b c d".length);
  });
});

describe("Windows 실행 프로그램(이 맥의 node 로 돌려 봄)", () => {
  it("명세 파일대로 띄우고, 표준 입력을 넘기고, 종료 코드를 남기고, 명세·입력 파일을 지운다", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mmc-wrap-"));
    try {
      const script = path.join(tmp, "tool.js");
      fs.writeFileSync(script, 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{process.stdout.write(JSON.stringify({argv:process.argv.slice(2),stdin:s}));process.exit(7);});');
      const spec = path.join(tmp, "spec.json");
      const exitFile = path.join(tmp, "exit");
      const stdinFile = path.join(tmp, "stdin.txt");
      fs.writeFileSync(stdinFile, "긴 질문\n둘째 줄");
      fs.writeFileSync(spec, JSON.stringify({ command: process.execPath, args: [script, "-p", "따옴표\"와 & 기호"], exitFile, stdinFile }));
      const r = spawnSync(process.execPath, ["-e", WINDOWS_RUN_WRAPPER, spec], { encoding: "utf8" });
      assert.equal(r.status, 7);
      assert.deepEqual(JSON.parse(r.stdout), { argv: ["-p", "따옴표\"와 & 기호"], stdin: "긴 질문\n둘째 줄" });
      assert.equal(fs.readFileSync(exitFile, "utf8"), "7");
      assert.equal(fs.existsSync(spec), false, "명세 파일은 읽은 뒤 지운다(질문이 남지 않게)");
      assert.equal(fs.existsSync(stdinFile), false);
    } finally {
      removeTemp(tmp);
    }
  });
  it("프로그램을 못 띄우면 종료 코드 127", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mmc-wrap-"));
    try {
      const spec = path.join(tmp, "spec.json");
      const exitFile = path.join(tmp, "exit");
      fs.writeFileSync(spec, JSON.stringify({ command: path.join(tmp, "missing"), args: [], exitFile }));
      const r = spawnSync(process.execPath, ["-e", WINDOWS_RUN_WRAPPER, spec], { encoding: "utf8" });
      assert.equal(r.status, 127);
      assert.equal(fs.readFileSync(exitFile, "utf8"), "127");
    } finally {
      removeTemp(tmp);
    }
  });
});

describe("Windows: 스토어 앱 안의 도구(Codex 데스크톱 앱)", () => {
  it("앱 설치 폴더의 app\\resources\\codex.exe 를 찾고, 기억했다가 앱이 업데이트돼 파일이 사라지면 다시 묻는다", () => {
    resetStoreBinCache();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mmc-store-"));
    try {
      const v1 = path.join(root, "OpenAI.Codex_1");
      const v2 = path.join(root, "OpenAI.Codex_2");
      for (const dir of [v1, v2]) {
        fs.mkdirSync(path.join(dir, "app", "resources"), { recursive: true });
        fs.writeFileSync(path.join(dir, "app", "resources", "codex.exe"), "");
      }
      // 시험은 macOS 에서도 돌므로 win32 경로 이음(\\)으로 만든 이름을 이 컴퓨터의 경로로 바꿔 읽게 한다.
      const local = (dir: string) => dir.split(path.sep).join(path.win32.sep);
      let installed = v1;
      let asked = 0;
      const query = (pkg: string) => { asked += 1; assert.equal(pkg, "OpenAI.Codex"); return installed ? local(installed) : null; };
      const found = (now = 0) => storeAppBin("codex", "win32", query, now);
      if (process.platform === "win32") {
        assert.equal(found(), path.join(v1, "app", "resources", "codex.exe"));
        assert.equal(found(), path.join(v1, "app", "resources", "codex.exe"));
        assert.equal(asked, 1, "찾은 경로는 기억한다");
        fs.rmSync(v1, { recursive: true });
        installed = v2;
        assert.equal(found(), path.join(v2, "app", "resources", "codex.exe"), "업데이트로 폴더가 바뀌면 다시 묻는다");
        assert.equal(asked, 2);
      }
      resetStoreBinCache();
      installed = "";
      asked = 0;
      assert.equal(found(0), null);
      assert.equal(found(60_000), null);
      assert.equal(asked, 1, "없으면 한동안 다시 묻지 않는다");
      assert.equal(storeAppBin("claude", "win32", query), null, "목록에 없는 도구는 묻지 않는다");
      assert.equal(storeAppBin("codex", "darwin", query), null, "Windows 가 아니면 묻지 않는다");
      assert.equal(asked, 1);
    } finally {
      resetStoreBinCache();
      removeTemp(root);
    }
  });
});

describe("데이터 폴더: 새 이름과 옛 이름", () => {
  it("새 폴더가 기본이고, 옛 이름(~/.multi-model-chat) 폴더만 있으면 그 폴더를 그대로 쓴다", async () => {
    const { defaultHome } = await import("../src/lib/chat/paths.ts");
    const home = path.join(path.sep, "h");
    const has = (...dirs: string[]) => (dir: string) => dirs.map((d) => path.join(home, d)).includes(dir);
    assert.equal(defaultHome(home, has()), path.join(home, ".multi-agent-chat"));
    assert.equal(defaultHome(home, has(".multi-model-chat")), path.join(home, ".multi-model-chat"));
    assert.equal(defaultHome(home, has(".multi-model-chat", ".multi-agent-chat")), path.join(home, ".multi-agent-chat"));
  });
});
