import { spawn, type ChildProcess } from "node:child_process";
import os from "node:os";
import type { CliTarget } from "./cliStream.ts";
import { t } from "./i18n/index.ts";
import { AccountError, addAccount, forgetAccount, knownAccount, listAccounts, selectAccount, selectedAccount, supportsAccounts } from "./accounts.ts";
import { deleteAccountData, deleteToolQuota, listRunningRuns, readTx, tx } from "./db.ts";
import { cliBinPath, cliEnv, toolEnv } from "./runner.ts";
import { SettingsError } from "./settings.ts";
import { copilotProbe } from "./models.ts";
import { killTree, toolLaunch } from "./platform.ts";
import { quotaOf, readAgyQuota, readLiveQuota, resetQuotaCache, runAgyUsageCommand } from "./toolQuota.ts";
import { CHAT_TOOL_IDS, CHAT_TOOL_LABEL, isToolId, type ChatAccountLoginView, type ChatLoginState, type ChatLoginView, type ChatToolLoginView } from "./types.ts";

/**
 * 구독 도구의 로그인 상태 읽기, 로그인 시작, 로그아웃, 계정 추가·고르기·빼기.
 *
 * 계정은 그 도구의 설정 폴더 하나다(accounts.ts). 아래 함수들의 account 는 추가한 계정의 id 이고,
 * "" 는 이 컴퓨터의 로그인(터미널에서 쓰는 그 로그인)이다. 명령은 그 계정의 폴더를 가리키는 환경으로 실행한다.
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
  // Grok: 모델 목록 명령이 첫 줄에 로그인 여부를 적는다(모델을 부르지 않는다, 2026-12-12 실측).
  grok: ["models"],
  // Copilot 에는 로그인 상태만 묻는 명령이 없다(/usage 도 모델을 부른다 — 실측). 상태는 ACP 세션 열기로 읽는다(models.ts copilotProbe) — 이 값은 쓰지 않는다.
  copilot: ["version"],
  // Hermes: 상태 화면에 지금 쓰는 모델이 있으면 쓸 준비가 된 것이다.
  hermes: ["status"],
  // OpenClaw: 로그인 여부만 묻는 명령을 확인하지 못했다 — 설치 여부만 본다(상태는 "확인 못 함").
  openclaw: ["--version"],
};

/** 로그인을 시작하는 명령(도구의 기본 방식 그대로). */
export const LOGIN_ARGS: Record<CliTarget, string[] | null> = {
  claude: ["auth", "login"],
  codex: ["login"],
  agy: ["login"],
  grok: ["login"],
  copilot: ["login"],
  // Hermes 의 설정(`hermes setup`)은 터미널에서 묻고 답하는 화면이라 이 앱에서 띄우지 않는다.
  hermes: null,
  // OpenClaw 의 설정(`openclaw onboard`)은 터미널에서 묻고 답하는 화면이다.
  openclaw: null,
};

/** 로그아웃하는 명령. Copilot CLI 에는 로그아웃 명령이 없다(null). */
export const LOGOUT_ARGS: Record<CliTarget, string[] | null> = {
  claude: ["auth", "logout"],
  codex: ["logout"],
  agy: ["logout"],
  grok: ["logout"],
  copilot: null,
  hermes: null,
  openclaw: null,
};

export const LOGIN_LIMITS = {
  /** 상태 명령을 기다리는 시간. */
  statusMs: 10_000,
  /** 로그인 명령을 기다리는 시간(브라우저에서 로그인하는 동안). */
  loginMs: 5 * 60_000,
  /** 로그아웃 명령을 기다리는 시간. */
  logoutMs: 30_000,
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
  if (tool === "copilot" || tool === "openclaw") return "unknown";
  if (tool === "hermes") {
    if (/^\s*Model:\s+\S/im.test(result.stdout.replace(ANSI, ""))) return "in";
    return result.code === 0 ? "unknown" : "out";
  }
  if (tool === "grok") {
    const text = result.stdout.replace(ANSI, "");
    if (/not (?:logged|signed) in|log ?in required|please (?:log|sign) in/i.test(text)) return "out";
    if (/you are (?:logged|signed) in/i.test(text)) return "in";
    return result.code === 0 ? "unknown" : "out";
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

type Failure =
  | { kind: "timeout" }
  | { kind: "failed"; code: number | null; detail: string }
  | { kind: "start"; detail: string }
  /** 로그아웃 명령을 실행했는데도 로그인돼 있다. */
  | { kind: "logout"; code: number | null; detail: string };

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

/** 도구와 계정으로 만든 열쇠. 이 컴퓨터의 로그인은 도구 id 그대로다. */
function keyOf(tool: CliTarget, account = ""): string {
  return account ? `${tool}:${account}` : tool;
}

interface Store {
  sessions: Map<string, Session>;
  failures: Map<string, Failure>;
  states: Map<string, { at: number; state: ChatLoginState }>;
  reading: Map<string, Promise<ChatLoginState>>;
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
  killTree(child.pid, name);
}

function stop(child: ChildProcess, graceMs: number): void {
  signal(child, "SIGTERM");
  const timer = setTimeout(() => signal(child, "SIGKILL"), graceMs);
  timer.unref();
  child.once("close", () => clearTimeout(timer));
}

/** 도구의 명령 하나를 끝까지 실행한다. withStderr 면 stderr 도 stdout 에 모은다(실패 이유를 찾을 때). */
function runCommand(bin: string, args: string[], env: NodeJS.ProcessEnv, timeoutMs: number, withStderr = false): Promise<StatusResult> {
  return new Promise((resolve) => {
    let stdout = "";
    let timedOut = false;
    let child: ChildProcess;
    try {
      // stdin 은 닫는다 — 입력을 기다리며 멈추는 도구가 있다.
      child = spawn(...toolLaunch(bin, args), { cwd: os.homedir(), env, detached: true, windowsHide: true, stdio: ["ignore", "pipe", withStderr ? "pipe" : "ignore"] });
    } catch {
      resolve({ code: null, stdout: "" });
      return;
    }
    const timer = setTimeout(() => {
      timedOut = true;
      signal(child, "SIGKILL");
    }, timeoutMs);
    const onData = (chunk: string) => { if (stdout.length < 64_000) stdout += chunk; };
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", onData);
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", onData);
    child.on("error", () => { clearTimeout(timer); resolve({ code: null, stdout: "" }); });
    child.on("close", (code) => { clearTimeout(timer); resolve({ code, stdout, timedOut }); });
  });
}

/** 도구(계정)의 로그인 상태. 실행 파일이 없으면 missing. fresh 가 아니면 조금 전에 읽은 값을 쓴다. */
export async function readLoginState(tool: CliTarget, options: { fresh?: boolean; timeoutMs?: number; account?: string } = {}): Promise<ChatLoginState> {
  const s = store();
  const key = keyOf(tool, options.account);
  const bin = cliBinPath(tool);
  if (!bin) {
    s.states.delete(key);
    return "missing";
  }
  const cached = s.states.get(key);
  if (!options.fresh && cached && Date.now() - cached.at < LOGIN_LIMITS.cacheMs) return cached.state;
  const running = s.reading.get(key);
  if (running) return running;
  const reading = (tool === "copilot"
    ? copilotProbe(bin, os.tmpdir(), toolEnv(tool, options.account), options.fresh).then((probe) => probe.state)
    : runCommand(bin, STATUS_ARGS[tool], toolEnv(tool, options.account), options.timeoutMs ?? LOGIN_LIMITS.statusMs).then((result) => parseLoginStatus(tool, result)))
    .then((state) => {
      // 알 수 없음은 기억하지 않는다 — 다음에 다시 묻는다.
      if (state === "unknown") s.states.delete(key);
      else s.states.set(key, { at: Date.now(), state });
      return state;
    })
    .finally(() => { s.reading.delete(key); });
  s.reading.set(key, reading);
  return reading;
}

function failureText(tool: CliTarget, failure: Failure): string {
  const name = CHAT_TOOL_LABEL[tool];
  if (failure.kind === "timeout") return t("login.error.timeout", { name });
  if (failure.kind === "start") return t("login.error.start", { name, reason: failure.detail });
  if (failure.kind === "logout") {
    const head = failure.code === null || failure.code === 0 ? t("login.error.logoutStill", { name }) : t("login.error.logout", { name, code: failure.code });
    return failure.detail ? `${head} ${failure.detail}` : head;
  }
  const head = failure.code === null ? t("login.error.stopped", { name }) : t("login.error.exit", { name, code: failure.code });
  return failure.detail ? `${head} ${failure.detail}` : head;
}

/** 계정 하나의 상태. 남은 한도는 로그인돼 있을 때만 싣는다. */
async function accountView(tool: CliTarget, account: string, name: string | undefined, selected: boolean, fresh: boolean | undefined): Promise<ChatAccountLoginView> {
  const s = store();
  const key = keyOf(tool, account);
  const state = await readLoginState(tool, { fresh, account });
  const session = s.sessions.get(key);
  const failure = s.failures.get(key);
  // 도구마다 자기 명령으로 남은 한도를 묻는다(조금 전에 물었으면 그 값). 읽지 못하면 마지막 실행이 알려 준 값을 보인다.
  // 그 명령은 몇 초 걸린다 — 잠깐만 기다리고, 아직이면 지금 아는 값과 "읽는 중"을 돌려준다(화면이 곧 다시 묻는다).
  let quotaPending = false;
  if (state === "in") {
    const bin = cliBinPath(tool);
    // Claude Code 는 `claude -p /usage`, Codex 는 app-server 의 한도 읽기 — 모두 모델을 부르지 않는다(toolQuota.ts).
    const reading = !bin ? null
      : tool === "agy" ? readAgyQuota(() => runAgyUsageCommand(bin, cliEnv()), { fresh }).then(() => false)
      : tool === "claude" || tool === "codex" ? readLiveQuota(tool, account, bin, toolEnv(tool, account), { fresh }).then(() => false)
      : null;
    if (reading) quotaPending = await Promise.race([reading, new Promise<boolean>((resolve) => setTimeout(() => resolve(true), quotaWaitMs).unref())]);
  }
  const quota = state === "in" ? quotaOf(tool, account) : undefined;
  return {
    id: account,
    ...(name ? { name } : {}),
    selected,
    state,
    ...(quota ? { quota } : {}),
    ...(quotaPending ? { quotaPending } : {}),
    ...(session ? { waiting: { since: session.since, ...(session.url ? { url: session.url } : {}) } } : {}),
    ...(!session && failure && (state !== "in" || failure.kind === "logout") ? { error: failureText(tool, failure) } : {}),
  };
}

/**
 * 화면에 보일 것: 도구마다 계정들의 상태(첫 줄은 이 컴퓨터의 로그인), 기다리는 중이면 시작한 때와 주소, 마지막 로그인·로그아웃이 실패했으면 이유.
 * 도구의 state·quota·waiting·error 는 지금 쓰는 계정의 것이다. 계정 정보(이메일 등)는 없다 — 이름은 쓰는 사람이 적은 것이다.
 */
export async function loginView(options: { local: boolean; fresh?: boolean }): Promise<ChatLoginView> {
  const tools = await Promise.all(
    CHAT_TOOL_IDS.map(async (id): Promise<ChatToolLoginView> => {
      const added = listAccounts(id);
      let chosen = "";
      try {
        chosen = selectedAccount(id);
      } catch { /* 설정을 읽지 못하면 이 컴퓨터의 로그인으로 보인다(실행은 따로 실패한다) */ }
      const accounts = await Promise.all([
        accountView(id, "", undefined, chosen === "", options.fresh),
        ...added.map((item) => accountView(id, item.id, item.name, chosen === item.id, options.fresh)),
      ]);
      const current = accounts.find((item) => item.selected) ?? accounts[0];
      const { id: _id, name, selected: _selected, ...rest } = current;
      void _id; void _selected;
      return { id, ...rest, ...(name ? { accountName: name } : {}), accounts, canAddAccount: supportsAccounts(id) };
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
export async function startLogin(tool: CliTarget, options: { timeoutMs?: number; statusTimeoutMs?: number; account?: string } = {}): Promise<boolean> {
  const s = store();
  const account = options.account ?? "";
  const key = keyOf(tool, account);
  if (s.sessions.has(key)) return false;
  const bin = cliBinPath(tool);
  if (!bin) throw new LoginError(400, t("login.error.missing", { name: CHAT_TOOL_LABEL[tool] }));
  // 이미 로그인돼 있으면 로그인 명령을 실행하지 않는다 — 지금의 로그인을 바꾸지 않는다.
  if ((await readLoginState(tool, { fresh: true, timeoutMs: options.statusTimeoutMs, account })) === "in") {
    s.failures.delete(key);
    return false;
  }
  if (s.sessions.has(key)) return false;
  s.failures.delete(key);
  const loginArgs = LOGIN_ARGS[tool];
  if (!loginArgs) throw new LoginError(400, t("login.error.noLogin", { name: CHAT_TOOL_LABEL[tool] }));

  let child: ChildProcess;
  try {
    // 추가한 계정이면 그 계정의 설정 폴더로 도구의 로그인 명령을 그대로 실행한다.
    child = spawn(...toolLaunch(bin, loginArgs), { cwd: os.homedir(), env: toolEnv(tool, account), detached: true, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  } catch (error) {
    s.failures.set(key, { kind: "start", detail: scrubOutput(error instanceof Error ? error.message : String(error)).slice(0, 300) });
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
  s.sessions.set(key, session);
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
      const state = await readLoginState(tool, { fresh: true, timeoutMs: options.statusTimeoutMs, account });
      if (state === "in" || session.cancelled) s.failures.delete(key);
      else if (session.timedOut) s.failures.set(key, { kind: "timeout" });
      else if (startError !== undefined) s.failures.set(key, { kind: "start", detail: startError });
      else s.failures.set(key, { kind: "failed", code, detail: failureDetail(session.output) });
      // 새로 로그인했으면 앞 로그인의 남은 한도는 이 로그인의 것이 아닐 수 있다 — 지운다.
      if (state === "in") forgetQuota(tool, account);
    } finally {
      // 출력은 여기서 버린다.
      session.output = "";
      if (s.sessions.get(key) === session) s.sessions.delete(key);
      finish();
    }
  };
  child.on("error", (error) => void settle(null, scrubOutput(error.message).slice(0, 300)));
  child.on("close", (code) => void settle(code));
  return true;
}

/** 기다리던 로그인을 그만둔다. 프로세스가 끝나고 상태를 다시 읽을 때까지 기다린다. */
export async function cancelLogin(tool: CliTarget, account = ""): Promise<boolean> {
  const session = store().sessions.get(keyOf(tool, account));
  if (!session) return false;
  session.cancelled = true;
  stop(session.child, LOGIN_LIMITS.killGraceMs);
  await session.done;
  return true;
}

function forgetQuota(tool: CliTarget, account: string) {
  try {
    tx((db) => deleteToolQuota(db, tool, account));
  } catch { /* 지우지 못해도 로그인·로그아웃은 그대로다 — 값은 초기화 시각이 지나면 사라진다 */ }
  if (tool === "agy") resetQuotaCache();
}

/** 그 도구(계정)로 답하는 중인 실행이 있는가. 아직 도구를 띄우기 전인 실행은 어느 계정으로 갈지 모르므로 그 도구의 것이면 센다. */
function answering(tool: CliTarget, account: string): boolean {
  const running = readTx((db) => listRunningRuns(db));
  return running.some((run) => run.target === tool && (run.pid === null || (run.runtime.account?.id ?? "") === account));
}

/**
 * 도구의 로그아웃 명령을 그 계정의 폴더로 실행한다. 답하는 중이면 거절한다(409).
 * 돌려주는 값은 로그아웃됐는지 — 명령을 실행했는데도 로그인돼 있으면 false 이고 이유를 남긴다.
 * account "" 는 이 컴퓨터의 로그인이다: 터미널과 그 로그인을 쓰는 다른 프로그램도 함께 로그아웃된다.
 */
export async function logoutTool(tool: CliTarget, account = "", options: { timeoutMs?: number; statusTimeoutMs?: number } = {}): Promise<boolean> {
  const s = store();
  const key = keyOf(tool, account);
  const name = CHAT_TOOL_LABEL[tool];
  const bin = cliBinPath(tool);
  if (!bin) throw new LoginError(400, t("login.error.missing", { name }));
  if (answering(tool, account)) throw new LoginError(409, t("login.error.busy", { name }));
  await cancelLogin(tool, account);
  const logoutArgs = LOGOUT_ARGS[tool];
  if (!logoutArgs) throw new LoginError(400, t("login.error.noLogout", { name }));
  const result = await runCommand(bin, logoutArgs, toolEnv(tool, account), options.timeoutMs ?? LOGIN_LIMITS.logoutMs, true);
  const state = await readLoginState(tool, { fresh: true, timeoutMs: options.statusTimeoutMs, account });
  forgetQuota(tool, account);
  if (state === "in") {
    s.failures.set(key, { kind: "logout", code: result.timedOut ? null : result.code, detail: failureDetail(result.stdout) });
    return false;
  }
  s.failures.delete(key);
  return true;
}

/**
 * 추가한 계정을 뺀다: 로그아웃한 뒤 그 계정의 설정 폴더만 지우고 목록에서 뺀다.
 * 답하는 중이면 거절하고(409), 로그아웃하지 못했으면 폴더를 지우지 않는다(502). 이 컴퓨터의 로그인은 뺄 수 없다.
 */
export async function removeAccount(tool: CliTarget, account: string, options: { timeoutMs?: number; statusTimeoutMs?: number } = {}): Promise<void> {
  const s = store();
  const id = knownAccount(tool, account);
  if (!id) throw new LoginError(400, t("account.error.folder"));
  const key = keyOf(tool, id);
  const name = CHAT_TOOL_LABEL[tool];
  if (answering(tool, id)) throw new LoginError(409, t("login.error.busy", { name }));
  await cancelLogin(tool, id);
  // 로그인돼 있으면(또는 알 수 없으면) 먼저 로그아웃한다. 도구가 없으면 명령을 실행할 수 없다 — 폴더를 지우는 것으로 이 컴퓨터의 로그인 정보는 사라진다.
  if (cliBinPath(tool) && (await readLoginState(tool, { fresh: true, timeoutMs: options.statusTimeoutMs, account: id })) !== "out") {
    if (!(await logoutTool(tool, id, options))) throw new LoginError(502, failureText(tool, s.failures.get(key) ?? { kind: "logout", code: null, detail: "" }));
  }
  forgetAccount(tool, id);
  try {
    tx((db) => deleteAccountData(db, tool, id));
  } catch { /* 남은 기록은 쓰이지 않는다 */ }
  s.failures.delete(key);
  s.states.delete(key);
}

const ACTIONS = ["start", "cancel", "logout", "addAccount", "selectAccount", "removeAccount"] as const;
type Action = (typeof ACTIONS)[number];

/**
 * 화면의 요청({ tool, action, account?, name?, confirm? })을 처리하고 새 상태를 돌려준다.
 * - start · cancel: 로그인 시작 · 그만두기. account 가 있으면 그 계정으로.
 * - logout: 로그아웃. confirm: true 가 있어야 한다.
 * - addAccount(name) · selectAccount · removeAccount(confirm: true): 계정 추가 · 고르기 · 빼기.
 * 고르기와 그만두기 말고는 이 컴퓨터에서 연 화면(local)에서만 받는다 — 이 컴퓨터의 브라우저를 열고, 이 컴퓨터의 로그인을 바꾸는 일이다.
 */
export async function loginAction(body: unknown, local: boolean): Promise<ChatLoginView> {
  const input = body && typeof body === "object" && !Array.isArray(body) ? (body as { tool?: unknown; action?: unknown; account?: unknown; name?: unknown; confirm?: unknown }) : {};
  if (!isToolId(input.tool) || !ACTIONS.includes(input.action as Action)) throw new LoginError(400, t("login.error.request"));
  const tool = input.tool;
  const action = input.action as Action;
  try {
    if (action !== "cancel" && action !== "selectAccount" && !local) throw new LoginError(403, t("login.onThisComputer"));
    if ((action === "logout" || action === "removeAccount") && input.confirm !== true) throw new LoginError(400, t("login.error.confirm"));
    if (action === "addAccount") addAccount(tool, input.name);
    else {
      const account = knownAccount(tool, input.account);
      if (action === "start") await startLogin(tool, { account });
      else if (action === "cancel") await cancelLogin(tool, account);
      else if (action === "logout") await logoutTool(tool, account);
      else if (action === "selectAccount") selectAccount(tool, account);
      else await removeAccount(tool, account);
    }
  } catch (error) {
    if (error instanceof AccountError || error instanceof SettingsError) throw new LoginError(error.status, error.message);
    throw error;
  }
  return loginView({ local });
}

/** 로그인이 끝날 때까지 기다린다(시험용). */
export async function loginSettled(tool: CliTarget, account = ""): Promise<void> {
  await store().sessions.get(keyOf(tool, account))?.done;
}

/** 기억한 상태·실패 이유를 지운다(시험용). 돌고 있는 로그인은 끝낸다. */
let quotaWaitMs: number = LOGIN_LIMITS.quotaWaitMs;

/** 시험에서만: 남은 한도 읽기를 기다려 주는 시간. 도구를 띄우는 데 오래 걸리는 컴퓨터(Windows)에서 느림과 무관한 시험이 흔들리지 않게. */
export function setQuotaWaitForTests(ms: number = LOGIN_LIMITS.quotaWaitMs): void {
  quotaWaitMs = ms;
}

export async function resetLoginState(): Promise<void> {
  const s = store();
  await Promise.all([...s.sessions.values()].map(async (session) => {
    session.cancelled = true;
    stop(session.child, LOGIN_LIMITS.killGraceMs);
    await session.done;
  }));
  s.failures.clear();
  s.states.clear();
  resetQuotaCache();
}
