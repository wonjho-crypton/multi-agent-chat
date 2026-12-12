import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * node 로 띄울 것(npm 의 .cmd 가 "node" 를 부르는 경우, .js 스크립트)은 이 서버를 돌리는 node 로 띄운다.
 * PATH 에서 node 를 찾지 않는다 — 압축만 풀어 쓰는 node 처럼 PATH 에 없을 수 있다(Windows 실기기에서 확인).
 */
const NODE = process.execPath;

/**
 * 운영체제마다 다른 부분(도구 찾기·띄우기·끄기)을 한곳에 모은다.
 * Windows 에서 npm 으로 설치한 도구는 .cmd 파일이라 그대로 띄울 수 없고(셸을 거치면 질문 글의 특수문자·줄바꿈이 깨진다),
 * 프로세스 묶음을 음수 pid 로 끌 수도 없다. 여기서는 셸을 거치지 않는 길만 쓴다.
 */

export type Platform = NodeJS.Platform;

export const isWindows = (platform: Platform = process.platform) => platform === "win32";

/** Windows 의 명령줄 길이 한도(CreateProcess 32767자)보다 넉넉히 낮춘 값. 넘으면 질문을 표준 입력으로 넘기거나 멈춘다. */
export const WINDOWS_COMMAND_LINE_LIMIT = 30_000;

/** 도구 이름으로 찾아볼 파일 이름들. Windows 는 확장자를 붙여 본다(.exe 를 먼저). */
export function binNames(name: string, platform: Platform = process.platform): string[] {
  if (!isWindows(platform) || path.extname(name)) return [name];
  return [".exe", ".cmd", ".bat", ".com"].map((ext) => name + ext);
}

/** 실행할 수 있는 파일인가. Windows 에는 실행 권한 비트가 없어 보통 파일인지만 본다. */
export function isRunnableFile(file: string, platform: Platform = process.platform): boolean {
  try {
    if (isWindows(platform)) return fs.statSync(file).isFile();
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/** PATH 에 없을 때 더 찾아보는 흔한 설치 폴더. */
export function extraBinDirs(platform: Platform = process.platform, env: NodeJS.ProcessEnv = process.env): string[] {
  const home = os.homedir();
  if (isWindows(platform)) {
    return [
      path.join(home, ".local", "bin"),
      env.APPDATA ? path.join(env.APPDATA, "npm") : "",
      env.LOCALAPPDATA ? path.join(env.LOCALAPPDATA, "Microsoft", "WinGet", "Links") : "",
      env.LOCALAPPDATA ? path.join(env.LOCALAPPDATA, "Programs") : "",
    ].filter(Boolean);
  }
  return [path.join(home, ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin"];
}

/** 시스템 기본 폴더(PATH 가 짧은 서버에서도 기본 명령을 찾게). */
export function systemBinDirs(platform: Platform = process.platform, env: NodeJS.ProcessEnv = process.env): string[] {
  if (isWindows(platform)) {
    const root = env.SystemRoot || env.SYSTEMROOT || "C:\\Windows";
    return [path.join(root, "System32"), root];
  }
  return ["/usr/bin", "/bin", "/usr/sbin", "/sbin"];
}

/** 환경의 PATH 값. Windows 는 이름의 대소문자가 섞여 있을 수 있다("Path"). */
export function readPath(env: NodeJS.ProcessEnv, platform: Platform = process.platform): string {
  if (!isWindows(platform)) return env.PATH ?? "";
  const key = Object.keys(env).find((k) => k.toUpperCase() === "PATH");
  return key ? env[key] ?? "" : "";
}

/** PATH 를 바꾼 환경. Windows 는 같은 이름이 두 개 생기지 않게 기존 키를 지우고 넣는다. */
export function writePath(env: NodeJS.ProcessEnv, value: string, platform: Platform = process.platform): NodeJS.ProcessEnv {
  if (isWindows(platform)) {
    for (const key of Object.keys(env)) if (key.toUpperCase() === "PATH") delete env[key];
    env.Path = value;
  } else {
    env.PATH = value;
  }
  return env;
}

/** dirs 에서 name 을 찾는다. */
export function findBin(name: string, dirs: readonly string[], platform: Platform = process.platform): string | null {
  for (const dir of dirs) {
    for (const file of binNames(name, platform)) {
      const candidate = path.join(dir, file);
      if (isRunnableFile(candidate, platform)) return candidate;
    }
  }
  return null;
}

/**
 * Windows 스토어(Microsoft Store)로 설치한 앱 안에 들어 있는 명령줄 도구. 이 경로는 PATH 에 없다.
 * Codex 데스크톱 앱은 app\resources\codex.exe 에 명령줄 도구를 함께 넣는다(Windows 실기기에서 확인: codex-cli 0.171).
 * 앱이 업데이트되면 폴더 이름(버전)이 바뀌므로 경로를 저장하지 않고 그때그때 묻는다.
 */
const STORE_BINS: Record<string, { pkg: string; rel: string }> = {
  codex: { pkg: "OpenAI.Codex", rel: "app\\resources\\codex.exe" },
};
const STORE_MISS_MS = 10 * 60_000;
const storeCache = new Map<string, { at: number; file: string | null }>();

/** 스토어 패키지의 설치 폴더. 없거나 못 읽으면 null. */
function storePackageDir(pkg: string): string | null {
  try {
    const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `(Get-AppxPackage -Name '${pkg}' | Select-Object -First 1).InstallLocation`], { encoding: "utf8", windowsHide: true, timeout: 10_000 });
    const dir = (r.stdout ?? "").trim();
    return r.status === 0 && dir ? dir : null;
  } catch {
    return null;
  }
}

/** 스토어 앱 안의 도구. 찾은 경로는 기억하고, 그 파일이 사라지면(앱 업데이트) 다시 묻는다. 없으면 10분 동안 다시 묻지 않는다. */
export function storeAppBin(name: string, platform: Platform = process.platform, query: (pkg: string) => string | null = storePackageDir, now: number = Date.now()): string | null {
  if (!isWindows(platform)) return null;
  const spec = STORE_BINS[name];
  if (!spec) return null;
  const cached = storeCache.get(name);
  if (cached?.file && isRunnableFile(cached.file, platform)) return cached.file;
  if (cached && !cached.file && now - cached.at < STORE_MISS_MS) return null;
  const dir = query(spec.pkg);
  const file = dir ? path.win32.join(dir, spec.rel) : null;
  const found = file && isRunnableFile(file, platform) ? file : null;
  storeCache.set(name, { at: now, file: found });
  return found;
}

/** 시험에서만. */
export function resetStoreBinCache(): void {
  storeCache.clear();
}

const SCRIPT_EXT = new Set([".js", ".mjs", ".cjs"]);

/**
 * npm(cmd-shim)이 만든 .cmd 파일에서 실제로 실행되는 프로그램과 앞 인자를 읽는다.
 * 예: `"%_prog%"  "%dp0%\node_modules\openclaw\openclaw.mjs" %*` → node + 그 스크립트.
 *     `"%dp0%\node_modules\@openai\codex\bin\codex.exe"   %*` → 그 exe.
 * 이 모양이 아니면 null — 셸로 대신 띄우지 않는다(질문 글이 명령으로 읽힐 수 있다).
 */
export function parseCmdShim(text: string, shimDir: string): { program: string; preArgs: string[] } | null {
  const line = text.split(/\r?\n/).reverse().find((l) => /%\*\s*$/.test(l));
  if (!line) return null;
  let body = line.replace(/%\*\s*$/, "");
  const prog = body.indexOf('"%_prog%"');
  const viaNode = prog >= 0;
  if (viaNode) body = body.slice(prog + '"%_prog%"'.length);
  else body = body.replace(/^\s*@/, "");
  const tokens: string[] = [];
  const re = /"([^"]*)"|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(body)) !== null) tokens.push(m[1] ?? m[2]);
  const resolved: string[] = [];
  for (const token of tokens) {
    const value = token.replace(/^%~?dp0%?\\?/i, () => shimDir + path.win32.sep);
    if (value.includes("%")) return null;
    resolved.push(value);
  }
  if (viaNode) {
    if (!resolved.length) return null;
    const localNode = path.win32.join(shimDir, "node.exe");
    return { program: fs.existsSync(localNode) ? localNode : NODE, preArgs: resolved };
  }
  if (!resolved.length) return null;
  const [program, ...preArgs] = resolved;
  if (SCRIPT_EXT.has(path.extname(program).toLowerCase())) return { program: NODE, preArgs: [program, ...preArgs] };
  return { program, preArgs };
}

export class UnsupportedLauncherError extends Error {}

/**
 * bin 을 셸 없이 띄울 명령으로 바꾼다. macOS·Linux 는 그대로.
 * Windows: .exe·.com 은 그대로, .cmd·.bat 은 npm 형식이면 안의 프로그램으로, .js 는 node 로. 그 밖은 오류.
 */
export function launchSpec(bin: string, args: readonly string[], platform: Platform = process.platform): { command: string; args: string[] } {
  const ext = path.extname(bin).toLowerCase();
  if (SCRIPT_EXT.has(ext)) return { command: NODE, args: [bin, ...args] };
  if (!isWindows(platform)) return { command: bin, args: [...args] };
  if (ext === ".cmd" || ext === ".bat") {
    let text = "";
    try {
      text = fs.readFileSync(bin, "utf8");
    } catch {
      /* 아래에서 오류 */
    }
    const shim = parseCmdShim(text, path.win32.dirname(bin));
    if (!shim) throw new UnsupportedLauncherError(bin);
    return { command: shim.program, args: [...shim.preArgs, ...args] };
  }
  return { command: bin, args: [...args] };
}

/**
 * 도구의 짧은 명령(상태·목록·한도·로그인)을 띄울 [프로그램, 인자]. 띄울 수 없으면(Windows 의 모르는 .cmd) 예외 —
 * 부르는 쪽은 그 명령이 실패한 것으로 다룬다.
 */
export function toolLaunch(bin: string, args: readonly string[]): [string, string[]] {
  const spec = launchSpec(bin, args);
  return [spec.command, spec.args];
}

/** Windows 가 프로그램에 넘길 명령줄의 대략 길이(따옴표·띄어쓰기 포함). */
export function commandLineLength(command: string, args: readonly string[]): number {
  return [command, ...args].reduce((sum, arg) => sum + arg.length + 3 + (arg.match(/["\\]/g)?.length ?? 0), 0);
}

/**
 * 프로세스와 그것이 띄운 것까지 끈다. macOS·Linux 는 프로세스 묶음(음수 pid)에 신호를,
 * Windows 는 taskkill /T /F(콘솔 프로그램은 부드러운 종료 요청을 받지 않아 바로 끈다).
 */
export function killTree(pid: number, signal: NodeJS.Signals, platform: Platform = process.platform): void {
  if (isWindows(platform)) {
    spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      /* 이미 끝났다 */
    }
  }
}

/**
 * Windows 에서 도구를 띄우고 끝나면 종료 코드를 파일에 남기는 작은 node 프로그램.
 * 명령과 인자는 명령줄이 아니라 파일(spec)로 받는다 — 긴 질문이 이 프로그램의 명령줄 한도에 걸리지 않게. 읽은 뒤 지운다.
 * spec: { command, args, exitFile, stdinFile? }
 */
export const WINDOWS_RUN_WRAPPER = `
const fs = require("fs");
const { spawn } = require("child_process");
const specFile = process.argv[1];
const spec = JSON.parse(fs.readFileSync(specFile, "utf8"));
try { fs.unlinkSync(specFile); } catch {}
let stdin = "ignore";
if (spec.stdinFile) { stdin = fs.openSync(spec.stdinFile, "r"); }
const done = (code) => {
  try { fs.writeFileSync(spec.exitFile, String(code)); } catch {}
  if (spec.stdinFile) { try { fs.closeSync(stdin); fs.unlinkSync(spec.stdinFile); } catch {} }
  process.exit(code);
};
const child = spawn(spec.command, spec.args, { stdio: [stdin, "inherit", "inherit"], windowsHide: true });
child.on("error", (e) => { process.stderr.write(String(e && e.message || e) + "\\n"); done(127); });
child.on("exit", (code, signal) => done(code ?? (signal ? 1 : 0)));
`;
