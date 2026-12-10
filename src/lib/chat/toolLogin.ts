import { spawn, type ChildProcess } from "node:child_process";
import os from "node:os";
import type { CliTarget } from "./cliStream.ts";
import { t } from "./i18n/index.ts";
import { cliBinPath, cliEnv } from "./runner.ts";
import { quotaOf, readAgyQuota, resetQuotaCache, runAgyUsageCommand } from "./toolQuota.ts";
import { CHAT_TOOL_IDS, CHAT_TOOL_LABEL, isToolId, type ChatLoginState, type ChatLoginView, type ChatToolLoginView } from "./types.ts";

/**
 * 구독 도구의 로그인 상태 읽기와 로그인 시작.
 *
 * 이 앱은 각 도구의 자체 명령을 그대로 실행할 뿐이다. 토큰·인증 파일을 읽거나 저장하거나 전하지 않고,
 * 로그인은 그 도구를 만든 회사의 화면에서 끝난다. 상태 명령의 출력에는 계정 정보(이메일 등)가 있으므로
 * 출력에서 "로그인했는지"만 읽고 나머지는 버린다 — 화면·응답·로그에 남기지 않는다.
 */

/** 로그인 상태를 묻는 명령. */
export const STATUS_ARGS: Record<CliTarget, string[]> = {
  claude: ["auth", "status"],
  codex: ["login", "status"],
  agy: ["login", "--status"],
};

/** 로그인을 시작하는 명령(도구의 기본 방식 그대로). */
export const LOGIN_ARGS: Record<CliTarget, string[]> = {
  claude: ["auth", "login"],
  codex: ["login"],
  agy: ["login"],
};

export const LOGIN_LIMITS = {
  /** 상태 명령을 기다리는 시간. */
  statusMs: 10_000,
  /** 로그인 명령을 기다리는 시간(브라우저에서 로그인하는 동안). */
  loginMs: 5 * 60_000,
  /** 끝내라고 한 뒤 강제로 끝내기까지. */
  killGraceMs: 2_000,
  /** 읽은 상태를 다시 묻지 않고 쓰는 시간. */
  cacheMs: 30_000,
  /** 로그인 명령의 출력에서 기억하는 글자 수(주소와 실패 이유를 찾는 데만 쓴다). */
  outputChars: 16_000,
  /** 상태를 돌려줄 때 남은 한도 읽기를 기다려 주는 시간. */
  quotaWaitMs: 300,
} as const;

export interface StatusResult {
  /** 종료 코드. 신호로 끝났으면 null. */
  code: number | null;
  stdout: string;
  timedOut?: boolean;
}

/**
 * 상태 명령의 결과 → 상태. 출력에서 읽는 것은 Claude Code 의 loggedIn 하나뿐이다.
 * - Claude Code: JSON 의 loggedIn(true/false). JSON 이 아니면 알 수 없음.
 * - Codex·Agy: 종료 코드 0 이면 로그인됨, 1 이면 로그인 필요. 그 밖은 알 수 없음.
 */
export function parseLoginStatus(tool: CliTarget, result: StatusResult): ChatLoginState {
  if (result.timedOut) return "unknown";
  if (tool === "claude") {
    try {
      const data = JSON.parse(result.stdout) as { loggedIn?: unknown };
      if (data && typeof data === "object" && typeof data.loggedIn === "boolean") return data.loggedIn ? "in" : "out";
    } catch { /* JSON 이 아니다 */ }
    return "unknown";
  }
  if (result.code === 0) return "in";
  if (result.code === 1) return "out";
  return "unknown";
}

const EMAIL = /[A-Za-z0-9._%+-]+(?:@|%40)[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

/** 도구가 낸 글에서 계정 정보(이메일)와 터미널 색 표시를 지운다. */
export function scrubOutput(text: string): string {
  return text.replace(ANSI, "").replace(EMAIL, "…");
}

/** 로그인 명령의 출력에서 찾은 주소(브라우저가 열리지 않았을 때 직접 열 주소). 계정 정보가 든 주소는 쓰지 않는다. */
export function loginUrlIn(output: string): string | undefined {
  for (const match of output.replace(ANSI, "").matchAll(/https:\/\/[^\s"'<>)\]]+/g)) {
    const url = match[0].replace(/[.,;]+$/, "");
    if (url.length > 2_000 || /@|%40/i.test(url)) continue;
    try {
      new URL(url);
      return url;
    } catch { /* 주소가 아니다 */ }
  }
  return undefined;
}

/** 실패한 로그인 명령이 마지막에 낸 글(짧게). 주소 줄과 계정 정보는 뺀다. */
export function failureDetail(output: string): string {
  const lines = scrubOutput(output)
    .split(/\r?\n|\r/)
    .map((line) => line.trim())
    .filter((line) => line && !/https?:\/\//.test(line));
  return lines.slice(-2).join(" ").slice(0, 300);
}

type Failure = { kind: "timeout" } | { kind: "failed"; code: number | null; detail: string } | { kind: "start"; detail: string };

interface Session {
  child: ChildProcess;
  since: number;
  output: string;
  url?: string;
  cancelled: boolean;
  timedOut: boolean;
  timer: NodeJS.Timeout;
  done: Promise<void>;
}

interface Store {
  sessions: Map<CliTarget, Session>;
  failures: Map<CliTarget, Failure>;
  states: Map<CliTarget, { at: number; state: ChatLoginState }>;
  reading: Map<CliTarget, Promise<ChatLoginState>>;
  exitHook: boolean;
}

declare global {
  var __mmcToolLogin: Store | undefined;
}

function store(): Store {
  globalThis.__mmcToolLogin ??= { sessions: new Map(), failures: new Map(), states: new Map(), reading: new Map(), exitHook: false };
  return globalThis.__mmcToolLogin;
}

/** 프로세스 묶음에 신호를 보낸다(로그인 명령이 띄운 것까지). 이미 끝났으면 아무 일도 없다. */
function signal(child: ChildProcess, name: NodeJS.Signals): void {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  try {
    process.kill(-child.pid, name);
  } catch {
    try { child.kill(name); } catch { /* 이미 끝났다 */ }
  }
}

function stop(child: ChildProcess, graceMs: number): void {
  signal(child, "SIGTERM");
  const timer = setTimeout(() => signal(child, "SIGKILL"), graceMs);
  timer.unref();
  child.once("close", () => clearTimeout(timer));
}

function runStatus(bin: string, tool: CliTarget, timeoutMs: number): Promise<StatusResult> {
  return new Promise((resolve) => {
    let stdout = "";
    let timedOut = false;
    let child: ChildProcess;
    try {
      // stdin 은 닫는다 — 입력을 기다리며 멈추는 도구가 있다. stderr 는 읽지 않는다.
      child = spawn(bin, STATUS_ARGS[tool], { cwd: os.homedir(), env: cliEnv(), detached: true, stdio: ["ignore", "pipe", "ignore"] });
    } catch {
      resolve({ code: null, stdout: "" });
      return;
    }
    const timer = setTimeout(() => {
      timedOut = true;
      signal(child, "SIGKILL");
    }, timeoutMs);
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => { if (stdout.length < 64_000) stdout += chunk; });
    child.on("error", () => { clearTimeout(timer); resolve({ code: null, stdout: "" }); });
    child.on("close", (code) => { clearTimeout(timer); resolve({ code, stdout, timedOut }); });
  });
}

/** 도구의 로그인 상태. 실행 파일이 없으면 missing. fresh 가 아니면 조금 전에 읽은 값을 쓴다. */
export async function readLoginState(tool: CliTarget, options: { fresh?: boolean; timeoutMs?: number } = {}): Promise<ChatLoginState> {
  const s = store();
  const bin = cliBinPath(tool);
  if (!bin) {
    s.states.delete(tool);
    return "missing";
  }
  const cached = s.states.get(tool);
  if (!options.fresh && cached && Date.now() - cached.at < LOGIN_LIMITS.cacheMs) return cached.state;
  const running = s.reading.get(tool);
  if (running) return running;
  const reading = runStatus(bin, tool, options.timeoutMs ?? LOGIN_LIMITS.statusMs)
    .then((result) => {
      const state = parseLoginStatus(tool, result);
      // 알 수 없음은 기억하지 않는다 — 다음에 다시 묻는다.
      if (state === "unknown") s.states.delete(tool);
      else s.states.set(tool, { at: Date.now(), state });
      return state;
    })
    .finally(() => { s.reading.delete(tool); });
  s.reading.set(tool, reading);
  return reading;
}

function failureText(tool: CliTarget, failure: Failure): string {
  const name = CHAT_TOOL_LABEL[tool];
  if (failure.kind === "timeout") return t("login.error.timeout", { name });
  if (failure.kind === "start") return t("login.error.start", { name, reason: failure.detail });
  const head = failure.code === null ? t("login.error.stopped", { name }) : t("login.error.exit", { name, code: failure.code });
  return failure.detail ? `${head} ${failure.detail}` : head;
}

/** 화면에 보일 것: 도구마다 상태, 기다리는 중이면 시작한 때와 주소, 마지막 로그인이 실패했으면 이유. 계정 정보는 없다. */
export async function loginView(options: { local: boolean; fresh?: boolean }): Promise<ChatLoginView> {
  const s = store();
  const tools = await Promise.all(
    CHAT_TOOL_IDS.map(async (id): Promise<ChatToolLoginView> => {
      const state = await readLoginState(id, { fresh: options.fresh });
      const session = s.sessions.get(id);
      const failure = s.failures.get(id);
      // 남은 한도는 로그인돼 있을 때만 보인다. Agy 는 여기서 묻고(조금 전에 물었으면 그 값), 다른 도구는 마지막 실행이 알려 준 값이다.
      // 그 명령은 몇 초 걸린다 — 잠깐만 기다리고, 아직이면 지금 아는 값과 "읽는 중"을 돌려준다(화면이 곧 다시 묻는다).
      let quotaPending = false;
      if (id === "agy" && state === "in") {
        const bin = cliBinPath("agy");
        if (bin) {
          const reading = readAgyQuota(() => runAgyUsageCommand(bin, cliEnv()), { fresh: options.fresh }).then(() => false);
          quotaPending = await Promise.race([reading, new Promise<boolean>((resolve) => setTimeout(() => resolve(true), LOGIN_LIMITS.quotaWaitMs).unref())]);
        }
      }
      const quota = state === "in" ? quotaOf(id) : undefined;
      return {
        id,
        state,
        ...(quota ? { quota } : {}),
        ...(quotaPending ? { quotaPending } : {}),
        ...(session ? { waiting: { since: session.since, ...(session.url ? { url: session.url } : {}) } } : {}),
        ...(!session && failure && state !== "in" ? { error: failureText(id, failure) } : {}),
      };
    }),
  );
  return { tools, canLogin: options.local };
}

export class LoginError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/**
 * 도구의 로그인 명령을 실행한다. 같은 도구의 로그인이 이미 돌고 있거나 이미 로그인돼 있으면 새로 띄우지 않는다.
 * 돌려주는 값은 새로 띄웠는지 여부.
 */
export async function startLogin(tool: CliTarget, options: { timeoutMs?: number; statusTimeoutMs?: number } = {}): Promise<boolean> {
  const s = store();
  if (s.sessions.has(tool)) return false;
  const bin = cliBinPath(tool);
  if (!bin) throw new LoginError(400, t("login.error.missing", { name: CHAT_TOOL_LABEL[tool] }));
  // 이미 로그인돼 있으면 로그인 명령을 실행하지 않는다 — 지금의 로그인을 바꾸지 않는다.
  if ((await readLoginState(tool, { fresh: true, timeoutMs: options.statusTimeoutMs })) === "in") {
    s.failures.delete(tool);
    return false;
  }
  if (s.sessions.has(tool)) return false;
  s.failures.delete(tool);

  let child: ChildProcess;
  try {
    child = spawn(bin, LOGIN_ARGS[tool], { cwd: os.homedir(), env: cliEnv(), detached: true, stdio: ["ignore", "pipe", "pipe"] });
  } catch (error) {
    s.failures.set(tool, { kind: "start", detail: scrubOutput(error instanceof Error ? error.message : String(error)).slice(0, 300) });
    return false;
  }
  let finish: () => void = () => undefined;
  const session: Session = {
    child,
    since: Date.now(),
    output: "",
    cancelled: false,
    timedOut: false,
    timer: setTimeout(() => {
      session.timedOut = true;
      stop(child, LOGIN_LIMITS.killGraceMs);
    }, options.timeoutMs ?? LOGIN_LIMITS.loginMs),
    done: new Promise<void>((resolve) => { finish = resolve; }),
  };
  s.sessions.set(tool, session);
  if (!s.exitHook) {
    s.exitHook = true;
    // 서버가 끝날 때 기다리던 로그인 명령을 남기지 않는다.
    process.once("exit", () => { for (const item of store().sessions.values()) signal(item.child, "SIGKILL"); });
  }

  const onData = (chunk: string) => {
    if (session.output.length < LOGIN_LIMITS.outputChars) session.output += chunk;
    session.url ??= loginUrlIn(session.output);
  };
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", onData);
  child.stderr?.on("data", onData);

  let settled = false;
  const settle = async (code: number | null, startError?: string) => {
    if (settled) return;
    settled = true;
    clearTimeout(session.timer);
    try {
      const state = await readLoginState(tool, { fresh: true, timeoutMs: options.statusTimeoutMs });
      if (state === "in" || session.cancelled) s.failures.delete(tool);
      else if (session.timedOut) s.failures.set(tool, { kind: "timeout" });
      else if (startError !== undefined) s.failures.set(tool, { kind: "start", detail: startError });
      else s.failures.set(tool, { kind: "failed", code, detail: failureDetail(session.output) });
    } finally {
      // 출력은 여기서 버린다.
      session.output = "";
      if (s.sessions.get(tool) === session) s.sessions.delete(tool);
      finish();
    }
  };
  child.on("error", (error) => void settle(null, scrubOutput(error.message).slice(0, 300)));
  child.on("close", (code) => void settle(code));
  return true;
}

/** 기다리던 로그인을 그만둔다. 프로세스가 끝나고 상태를 다시 읽을 때까지 기다린다. */
export async function cancelLogin(tool: CliTarget): Promise<boolean> {
  const session = store().sessions.get(tool);
  if (!session) return false;
  session.cancelled = true;
  stop(session.child, LOGIN_LIMITS.killGraceMs);
  await session.done;
  return true;
}

/**
 * 화면의 로그인 요청({ tool, action: "start" | "cancel" })을 처리하고 새 상태를 돌려준다.
 * 시작은 이 컴퓨터에서 연 화면(local)에서만 받는다 — 로그인 명령은 이 컴퓨터의 브라우저를 연다.
 */
export async function loginAction(body: unknown, local: boolean): Promise<ChatLoginView> {
  const input = body && typeof body === "object" && !Array.isArray(body) ? (body as { tool?: unknown; action?: unknown }) : {};
  if (!isToolId(input.tool) || (input.action !== "start" && input.action !== "cancel")) throw new LoginError(400, t("login.error.request"));
  if (input.action === "start") {
    if (!local) throw new LoginError(403, t("login.onThisComputer"));
    await startLogin(input.tool);
  } else {
    await cancelLogin(input.tool);
  }
  return loginView({ local });
}

/** 로그인이 끝날 때까지 기다린다(시험용). */
export async function loginSettled(tool: CliTarget): Promise<void> {
  await store().sessions.get(tool)?.done;
}

/** 기억한 상태·실패 이유를 지운다(시험용). 돌고 있는 로그인은 끝낸다. */
export async function resetLoginState(): Promise<void> {
  const s = store();
  await Promise.all([...s.sessions.keys()].map((tool) => cancelLogin(tool)));
  s.failures.clear();
  s.states.clear();
  resetQuotaCache();
}
