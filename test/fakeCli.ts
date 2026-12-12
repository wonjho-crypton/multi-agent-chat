import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * 시험용 가짜 도구. 몸통은 node 스크립트(name.cjs) 하나이고, 띄우는 껍데기만 운영체제마다 다르다.
 *  - macOS·Linux: `name` — exec 로 node 를 부르는 셸 한 줄(pid 가 그대로 이어진다).
 *  - Windows: `name.cmd` — npm(cmd-shim)이 만드는 것과 같은 모양. 앱의 .cmd 읽기 경로를 그대로 탄다.
 * 돌려주는 값이 MMC_<도구>_BIN 에 넣을 경로다.
 *
 * 몸통에서 쓸 수 있는 것(PRELUDE): tool(파일 이름), args, dir(이 파일의 폴더), read(f, 기본값), write(f, 글), append(f, 글),
 * exists(f), sleep(ms), waitFile(f), out(글), err(글), lastArgAfter(옵션).
 */
export const PRELUDE = `
const fs = require("fs");
const path = require("path");
const tool = path.basename(__filename, ".cjs");
const args = process.argv.slice(2);
const dir = __dirname;
const read = (f, fallback = "") => { try { return fs.readFileSync(f, "utf8"); } catch { return fallback; } };
const write = (f, text) => fs.writeFileSync(f, text);
const append = (f, text) => fs.appendFileSync(f, text);
const exists = (f) => fs.existsSync(f);
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const waitFile = (f) => { while (!fs.existsSync(f)) sleep(30); };
const out = (text) => fs.writeSync(1, text);
const err = (text) => fs.writeSync(2, text);
const lastArgAfter = (flag) => { let v = ""; for (let i = 0; i < args.length - 1; i++) if (args[i] === flag) v = args[i + 1]; return v; };
`;

export function writeFakeCli(binDir: string, name: string, body: string): string {
  fs.mkdirSync(binDir, { recursive: true });
  const script = path.join(binDir, `${name}.cjs`);
  fs.writeFileSync(script, `${PRELUDE}\n${body}\n`);
  if (process.platform === "win32") {
    const shim = path.join(binDir, `${name}.cmd`);
    fs.writeFileSync(
      shim,
      [
        "@ECHO off",
        "GOTO start",
        ":find_dp0",
        "SET dp0=%~dp0",
        "EXIT /b",
        ":start",
        "SETLOCAL",
        "CALL :find_dp0",
        'SET "_prog=node"',
        `endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\${name}.cjs" %*`,
        "",
      ].join("\r\n")
    );
    return shim;
  }
  const launcher = path.join(binDir, name);
  fs.writeFileSync(launcher, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 });
  return launcher;
}

/** 실행 파일 경로 → 가짜 도구 이름이 같은 경로(Windows 는 .cmd 가 붙는다). */
export function fakeBinPath(binDir: string, name: string): string {
  return path.join(binDir, process.platform === "win32" ? `${name}.cmd` : name);
}

/** Windows 는 파일 권한 비트(0o600 등)가 없다. 권한 검사는 macOS·Linux 에서만 한다. */
export const POSIX_MODES = process.platform !== "win32";

/**
 * 링크를 만들 수 있는가. Windows 는 관리자이거나 개발자 모드일 때만 된다.
 * 못 만들면 그 이유를 돌려주고, 링크가 필요한 시험은 그 이유로 건너뛴다.
 */
export const NO_SYMLINK: string | false = (() => {
  if (process.platform !== "win32") return false;
  const probe = fs.mkdtempSync(path.join(os.tmpdir(), "mmc-link-"));
  try {
    fs.writeFileSync(path.join(probe, "a"), "");
    fs.symlinkSync(path.join(probe, "a"), path.join(probe, "b"));
    return false;
  } catch {
    return "이 Windows 계정은 링크를 만들 수 없습니다(관리자 또는 개발자 모드 필요)";
  } finally {
    fs.rmSync(probe, { recursive: true, force: true });
  }
})();

/**
 * 시험이 쓴 임시 폴더를 지운다. Windows 는 열려 있는 파일(끝나 가는 도구, DB)을 지우지 못하므로 잠시 다시 해 보고,
 * 그래도 안 되면 남겨 둔다(임시 폴더라 Windows 가 나중에 치운다). macOS·Linux 는 실패하면 그대로 알린다.
 */
export function removeTemp(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  } catch (error) {
    if (process.platform !== "win32") throw error;
  }
}
