import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { CarrySummarizer } from "./carryOver.ts";
import { buildCliCommand, stdinPromptArgs, parseCliLine, parseOpenclawOutput, type CliRunOptions, type CliTarget, type StreamRecord } from "./cliStream.ts";
import {
  appendEvent,
  closeChatDb,
  getMeetingPlan,
  getRun,
  listRunningMeetingIds,
  listRunningRuns,
  listRuns,
  nowIso,
  patchRun,
  publicRun,
  saveModelContext,
  saveTargetSession,
  saveToolQuota,
  touchConversation,
  tx,
  type RunPatch,
  type RunRow,
} from "./db.ts";
import { runDir, workRoot } from "./paths.ts";
import { CHAT_LIMITS, CHAT_TOOL_LABEL, isServiceId, type ChatRunStep, type ChatRunUsage } from "./types.ts";
import { agyLimitsForModel, codexSessionsDir, mergeLimits, readCodexLimits } from "./usageLimits.ts";
import { accountDir, withAccountEnv } from "./accounts.ts";
import { readAgyQuota, resetQuotaCache, runAgyUsageCommand } from "./toolQuota.ts";
import { withEstimatedCost, withServiceCost, type ServicePrice } from "./pricing.ts";
import { LocalRequestError, scrub, streamChatCompletion, type LocalConfig, type LocalMessage } from "./openaiCompat.ts";
import { findService } from "./settings.ts";
import { MESSAGES, t } from "./i18n/index.ts";
import { filesOfRun, listWorkFiles } from "./workFiles.ts";
import { UnsupportedLauncherError, WINDOWS_COMMAND_LINE_LIMIT, WINDOWS_RUN_WRAPPER, commandLineLength, extraBinDirs, findBin, isRunnableFile, isWindows, killTree, launchSpec, readPath, storeAppBin, systemBinDirs, type Platform, writePath } from "./platform.ts";

/**
 * 실행기. 서버가 끊겨도 기록이 빠지거나 겹치지 않게 한다.
 *
 * CLI 를 서버와 분리해 실행하고(detached + unref, 종료 코드는 .exit 파일), 출력 파일을
 * chat_runs.out_offset 부터 이어 읽는다. 한 번 읽은 분량의 기록 추가와 offset 갱신은 한 트랜잭션이다 —
 * 재시작 뒤에도 같은 줄을 두 번 기록하지 않는다.
 *
 * 시간 제한으로 끊지 않는다. 중단은 stopRun 뿐이다.
 * 진행 타이머는 프로세스에 하나(globalThis), 실행 중인 run 이 있을 때만 돈다.
 */

const TICK_MS = 500;
/** 준비(앞 대화 정리·spawn) 중 서버가 죽어 pid 가 없는 채 남은 run 을 정리하는 기준. */
const STALE_PREPARE_MS = 120_000;

interface RuntimeGlobals {
  emitter: EventEmitter;
  timer: NodeJS.Timeout | null;
  ticking: boolean;
  preparing: Set<string>;
  summarizer: CarrySummarizer | null | undefined;
  /** local 도구의 진행 중인 요청. 서버 프로세스 안에만 있다 — 재시작하면 사라진다. */
  local: Map<string, LocalHandle>;
}

interface LocalHandle {
  abort: AbortController;
  /** 받았지만 아직 DB 에 쓰지 않은 답 조각. */
  pending: string;
}

declare global {
   
  var __mmcChatRuntime: RuntimeGlobals | undefined;
  // 모듈이 처음 읽힐 때 한 번 등록된다 — 런타임 싱글턴을 버려도(시험의 재시작 흉내) 남아 있어야 한다.
   
  var __mmcChatTickHooks: Map<string, () => void | Promise<void>> | undefined;
}

function rt(): RuntimeGlobals {
  if (!globalThis.__mmcChatRuntime) {
    const emitter = new EventEmitter();
    emitter.setMaxListeners(0);
    globalThis.__mmcChatRuntime = {
      emitter,
      timer: null,
      ticking: false,
      preparing: new Set(),
      summarizer: undefined,
      local: new Map(),
    };
  }
  return globalThis.__mmcChatRuntime;
}

/** 시험용: 싱글턴(타이머·알림·준비 목록·DB 연결)을 버린다 — 서버 재시작 흉내. */
export function resetChatRuntimeForTests() {
  const current = globalThis.__mmcChatRuntime;
  if (current?.timer) clearInterval(current.timer);
  for (const handle of current?.local.values() ?? []) handle.abort.abort();
  current?.emitter.removeAllListeners();
  globalThis.__mmcChatRuntime = undefined;
  resetQuotaCache();
  closeChatDb();
}

/** 요약기 주입(시험은 가짜를 쓴다). 넣지 않으면 요약기 없이 돈다 — 넘치는 앞 대화는 요약하지 않고 줄여서 붙인다. */
export function configureChat(deps: { summarizer?: CarrySummarizer | null }) {
  const r = rt();
  if ("summarizer" in deps) r.summarizer = deps.summarizer;
}

export function getSummarizer(): CarrySummarizer | null {
  return rt().summarizer ?? null;
}

export function markPreparing(runId: string, on: boolean) {
  if (on) rt().preparing.add(runId);
  else rt().preparing.delete(runId);
}

// ── 알림 ─────────────────────────────────────────────────────────────

export function notifyConversation(conversationId: string) {
  rt().emitter.emit(`conv:${conversationId}`);
}

export function onConversationEvent(conversationId: string, listener: () => void): () => void {
  const emitter = rt().emitter;
  const key = `conv:${conversationId}`;
  emitter.on(key, listener);
  return () => emitter.off(key, listener);
}

/** 새 기록 알림이나 시간 만료·요청 중단까지 기다린다. 연결마다 타이머로 DB 를 돌지 않는다. */
export function waitForConversationEvent(conversationId: string, ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      off();
      signal?.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    const off = onConversationEvent(conversationId, finish);
    signal?.addEventListener("abort", finish, { once: true });
  });
}

// ── 경로·실행 ─────────────────────────────────────────────────────────

export function chatLogDir(): string {
  return runDir();
}

export function runFiles(runId: string) {
  const dir = chatLogDir();
  return {
    out: path.join(dir, `${runId}.out`),
    err: path.join(dir, `${runId}.err`),
    exit: path.join(dir, `${runId}.exit`),
    last: path.join(dir, `${runId}.last.txt`),
    // Windows 전용: 실행 명세(띄우는 프로그램이 읽고 지운다)와 표준 입력으로 넘기는 질문.
    spec: path.join(dir, `${runId}.spec.json`),
    stdin: path.join(dir, `${runId}.stdin.txt`),
  };
}

const BIN_ENV: Record<CliTarget, string> = {
  claude: "MMC_CLAUDE_BIN",
  codex: "MMC_CODEX_BIN",
  agy: "MMC_AGY_BIN",
  grok: "MMC_GROK_BIN",
  copilot: "MMC_COPILOT_BIN",
  hermes: "MMC_HERMES_BIN",
  openclaw: "MMC_OPENCLAW_BIN",
};

/** PATH 와, PATH 에 없을 때 더 찾아보는 흔한 설치 폴더(서버를 띄운 셸의 PATH 가 짧을 수 있다). */
function searchDirs(): string[] {
  const fromPath = readPath(process.env).split(path.delimiter).filter(Boolean);
  return [...new Set([...fromPath, ...extraBinDirs()])];
}

/**
 * 도구 실행 파일의 경로. MMC_<도구>_BIN 이 있으면 그 값, 없으면 PATH(와 흔한 설치 폴더)에서 도구 이름으로 찾는다.
 * 찾지 못하면 null — 그 도구는 "설치 안 됨"으로 보이고 고를 수 없다.
 */
export function cliBinPath(target: CliTarget): string | null {
  const fixed = process.env[BIN_ENV[target]];
  if (fixed) return isRunnableFile(fixed) ? fixed : null;
  return findBin(target, searchDirs()) ?? storeAppBin(target);
}

export function cliExecutable(target: CliTarget): boolean {
  return cliBinPath(target) !== null;
}

/**
 * 일반 채팅에서 도구가 일하는 폴더. 도구는 이 폴더의 파일을 읽고 쓸 수 있는 권한으로 돈다.
 * 정하지 않으면 홈 전체가 아니라 데이터 폴더 아래의 전용 폴더를 쓴다. 다른 폴더에서 일하게 하려면 MMC_CWD 에 적는다.
 */
export function defaultChatCwd(): string {
  if (process.env.MMC_CWD) return process.env.MMC_CWD;
  const dir = path.join(workRoot(), "chat");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

/**
 * 프로세스를 띄울 폴더. agy 는 홈처럼 큰 폴더에서 시작하면 init 뒤 오래 응답이 없을 수 있다.
 * 그래서 agy 만 전용 빈 폴더에서 띄우고, 작업 폴더는 --add-dir 로 넘긴다.
 */
export function spawnCwdFor(target: CliTarget, cwd: string): string {
  if (target !== "agy") return cwd;
  const dir = path.join(chatLogDir(), "agy-workspace");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

/**
 * 도구에 넘기는 환경. 다른 에이전트 세션·Next 서버의 흔적과 이 앱의 설정값(MMC_*, 키 포함)을 지운다.
 * PATH 는 서버의 것을 그대로 쓰고 흔한 설치 폴더를 뒤에 더한다.
 */
export function cliEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(CLAUDECODE|CLAUDE_CODE_|CLAUDE_AGENT_SDK|ANTHROPIC_|CODEX_|ORCA_|__NEXT|NEXT_|MMC_|NODE_OPTIONS$|PORT$)/.test(key)) delete env[key];
  }
  return writePath(env, [...new Set([...searchDirs(), ...systemBinDirs()])].join(path.delimiter));
}

/**
 * 그 계정으로 도구를 실행할 때의 환경. 추가한 계정이면 설정 폴더를 가리키는 값을 넣는다 —
 * cliEnv 가 CODEX_* 를 지우므로 지운 뒤에 넣는다. account "" 는 이 컴퓨터의 로그인(아무것도 넣지 않는다).
 */
export function toolEnv(target: CliTarget, account = ""): NodeJS.ProcessEnv {
  return withAccountEnv(cliEnv(), target, account);
}

/**
 * CLI 를 분리 실행하고 pid 를 돌려준다. stdin 은 반드시 닫는다(codex 가 입력을 기다리며 멈춘다 — 실측). account: 추가한 계정의 id.
 * platform 은 시험에서만 바꾼다(macOS 에서 Windows 경로의 실행 프로그램을 돌려 보려고).
 */
export function spawnCli(input: { runId: string; target: CliTarget; prompt: string; cwd: string; resumeSessionId: string | null; options?: CliRunOptions; account?: string; platform?: Platform }): number {
  const bin = cliBinPath(input.target);
  if (!bin) throw new Error(t("run.error.noBinary", { target: input.target }));
  const f = runFiles(input.runId);
  fs.mkdirSync(chatLogDir(), { recursive: true, mode: 0o700 });
  const { cmd, args } = buildCliCommand(input.target, bin, input.prompt, input.cwd, input.resumeSessionId, f.last, input.options);
  const launcher = isWindows(input.platform) ? windowsLauncher(input.target, cmd, args, input.prompt, f) : null;
  const out = fs.openSync(f.out, "w", 0o600);
  const err = fs.openSync(f.err, "w", 0o600);
  let pid: number | undefined;
  try {
    const [program, programArgs] = launcher ?? ["/bin/sh", ["-c", 'exit_file="$1"; shift; "$@"; echo $? > "$exit_file"', "mmc-run", f.exit, cmd, ...args]];
    const child = spawn(program, programArgs, {
      cwd: spawnCwdFor(input.target, input.cwd),
      env: toolEnv(input.target, input.account ?? ""),
      detached: true,
      windowsHide: true,
      stdio: ["ignore", out, err],
    });
    pid = child.pid;
    const runId = input.runId;
    child.on("exit", () => {
      setImmediate(() => {
        try {
          syncCliRun(runId);
        } catch {
          /* 타이머가 다시 시도한다 */
        }
      });
    });
    child.on("error", () => undefined);
    child.unref();
  } finally {
    fs.closeSync(out);
    fs.closeSync(err);
  }
  if (!pid) throw new Error(t("run.error.spawn", { target: input.target }));
  return pid;
}

/**
 * Windows 에서 띄울 프로그램과 인자. 셸(/bin/sh·cmd.exe)을 거치지 않고, 이 서버의 node 로 작은 실행 프로그램을 돌린다.
 * 명령이 명령줄 한도를 넘으면 질문을 표준 입력으로 넘기고(Claude Code·Codex — 실측 확인), 그럴 수 없는 도구는 멈춘다.
 */
function windowsLauncher(target: CliTarget, cmd: string, args: string[], prompt: string, f: ReturnType<typeof runFiles>): [string, string[]] {
  let launch: { command: string; args: string[] };
  try {
    launch = launchSpec(cmd, args, "win32");
  } catch (error) {
    if (error instanceof UnsupportedLauncherError) throw new Error(t("run.error.windowsLauncher", { target, bin: cmd }));
    throw error;
  }
  let stdinFile: string | undefined;
  if (commandLineLength(launch.command, launch.args) > WINDOWS_COMMAND_LINE_LIMIT) {
    const piped = stdinPromptArgs(target, args, prompt);
    if (!piped) throw new Error(t("run.error.windowsTooLong", { target, chars: prompt.length }));
    launch = launchSpec(cmd, piped, "win32");
    if (commandLineLength(launch.command, launch.args) > WINDOWS_COMMAND_LINE_LIMIT) throw new Error(t("run.error.windowsTooLong", { target, chars: prompt.length }));
    fs.writeFileSync(f.stdin, prompt, { mode: 0o600 });
    stdinFile = f.stdin;
  }
  fs.writeFileSync(f.spec, JSON.stringify({ command: launch.command, args: launch.args, exitFile: f.exit, stdinFile }), { mode: 0o600 });
  return [process.execPath, ["-e", WINDOWS_RUN_WRAPPER, f.spec]];
}

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function readExitCode(file: string): number | null {
  try {
    const raw = fs.readFileSync(file, "utf8");
    const m = raw.match(/^\s*(-?\d+)\s*$/);
    return m ? Number(m[1]) : null;
  } catch {
    return null;
  }
}

function readTail(file: string, chars: number): string {
  try {
    const raw = fs.readFileSync(file, "utf8").trim();
    return raw.length > chars ? raw.slice(raw.length - chars) : raw;
  } catch {
    return "";
  }
}

/** offset 부터 읽어 완성된 줄과 소비한 바이트 수를 돌려준다. untilEnd 면 개행 없는 마지막 조각도 줄로 친다. */
export function readCompleteLines(file: string, offset: number, untilEnd: boolean): { lines: string[]; consumed: number } {
  let fd: number;
  try {
    fd = fs.openSync(file, "r");
  } catch {
    return { lines: [], consumed: 0 };
  }
  try {
    const size = fs.fstatSync(fd).size;
    if (size <= offset) return { lines: [], consumed: 0 };
    const buf = Buffer.alloc(size - offset);
    let read = 0;
    while (read < buf.length) {
      const n = fs.readSync(fd, buf, read, buf.length - read, offset + read);
      if (n <= 0) break;
      read += n;
    }
    const chunk = buf.subarray(0, read);
    // 0x0A 는 UTF-8 멀티바이트 안에 나오지 않는다 — 마지막 개행에서 자르면 글자가 깨지지 않는다.
    const lastNl = chunk.lastIndexOf(0x0a);
    const end = untilEnd ? chunk.length : lastNl + 1;
    if (end <= 0) return { lines: [], consumed: 0 };
    const text = chunk.subarray(0, end).toString("utf8");
    const lines = text.split("\n").filter((line) => line.length > 0);
    return { lines, consumed: end };
  } finally {
    fs.closeSync(fd);
  }
}

// ── 기록 적용 ─────────────────────────────────────────────────────────

function pushStep(steps: ChatRunStep[], text: string): ChatRunStep[] {
  const next = [...steps, { at: nowIso(), text }];
  return next.length > CHAT_LIMITS.maxSteps ? next.slice(next.length - CHAT_LIMITS.maxSteps) : next;
}

/** 파싱한 기록을 run 에 반영하고 이벤트를 남긴다. 트랜잭션 안에서 부른다. 이벤트를 남겼으면 true. */
function applyRecords(db: DatabaseSync, run: RunRow, records: StreamRecord[], patch: RunPatch): boolean {
  let text = patch.text ?? run.text;
  let steps = patch.steps ?? run.steps;
  let statusText: string | null | undefined = patch.statusText !== undefined ? patch.statusText : run.statusText ?? null;
  const runtime = { ...(patch.runtime ?? run.runtime) };
  let usage: ChatRunUsage | null = patch.usage !== undefined ? patch.usage : run.usage ?? null;
  let sessionId = patch.sessionId !== undefined ? patch.sessionId : run.sessionId;
  let servedModel = patch.servedModel !== undefined ? patch.servedModel : run.servedModel ?? null;
  let pendingDelta = "";
  let wrote = false;
  const flushDelta = () => {
    if (!pendingDelta) return;
    appendEvent(db, run.conversationId, run.id, { type: "run.delta", runId: run.id, text: pendingDelta });
    pendingDelta = "";
    wrote = true;
  };
  for (const rec of records) {
    if (rec.kind === "delta" || rec.kind === "answer") {
      const piece = rec.kind === "answer" && (runtime.answers ?? 0) > 0 ? `\n\n${rec.text}` : rec.text;
      if (rec.kind === "answer") runtime.answers = (runtime.answers ?? 0) + 1;
      text += piece;
      pendingDelta += piece;
      // 첫 답 조각을 기록한 시각(출력 파일을 읽은 시각 — 타이머 간격 0.5초 안팎의 오차가 있다).
      if (piece.trim() && !usage?.firstOutputAt) usage = { ...(usage ?? {}), firstOutputAt: nowIso() };
      continue;
    }
    flushDelta();
    if (rec.kind === "session") {
      if (rec.sessionId !== sessionId) {
        sessionId = rec.sessionId;
        // 보이는 즉시 저장한다 — 중단된 실행도 이어갈 수 있게. 회의 발언은 매번 새 세션이라 저장하지 않는다.
        if (!run.meta) saveTargetSession(db, run.conversationId, run.target, { sessionId: rec.sessionId }, run.runtime.account?.id ?? "");
      }
    } else if (rec.kind === "status") {
      statusText = rec.text;
      if (rec.phase) runtime.phase = rec.phase;
      if (rec.step) steps = pushStep(steps, rec.text);
      appendEvent(db, run.conversationId, run.id, { type: "run.status", runId: run.id, text: rec.text, ...(rec.step ? { step: true } : {}) });
      wrote = true;
    } else if (rec.kind === "final") {
      runtime.final = { text: rec.text, isError: rec.isError, errorText: rec.errorText };
    } else if (rec.kind === "usage") {
      if (rec.mode === "add") {
        const sum = runtime.stepUsage ?? { inputTokens: 0, outputTokens: 0 };
        const thinking = (sum.thinkingTokens ?? 0) + (rec.usage.thinkingTokens ?? 0);
        runtime.stepUsage = {
          inputTokens: sum.inputTokens + (rec.usage.inputTokens ?? 0),
          outputTokens: sum.outputTokens + (rec.usage.outputTokens ?? 0),
          ...(rec.usage.thinkingTokens !== undefined || sum.thinkingTokens !== undefined ? { thinkingTokens: thinking } : {}),
        };
        const next: ChatRunUsage = { ...(usage ?? {}) };
        if (runtime.stepUsage.thinkingTokens !== undefined) next.thinkingTokens = runtime.stepUsage.thinkingTokens;
        if (rec.usage.inputTokens !== undefined || next.inputTokens !== undefined) next.inputTokens = runtime.stepUsage.inputTokens;
        if (rec.usage.outputTokens !== undefined || next.outputTokens !== undefined) next.outputTokens = runtime.stepUsage.outputTokens;
        usage = next;
      } else if (rec.mode === "fallback") {
        if (!runtime.stepUsage) usage = { ...(usage ?? {}), ...rec.usage };
      } else {
        usage = { ...(usage ?? {}), ...rec.usage };
      }
    } else if (rec.kind === "limits") {
      usage = { ...(usage ?? {}), limits: mergeLimits(usage?.limits, rec.limits) };
    } else if (rec.kind === "model") {
      servedModel = rec.model;
    } else if (rec.kind === "context") {
      // 답한 모델의 값만 쓴다. 이름이 맞는 칸이 없으면 칸이 하나뿐일 때만 그 값을 쓴다(여럿이면 어느 것인지 알 수 없다).
      const sizes = Object.values(rec.windows);
      const named = servedModel && Object.hasOwn(rec.windows, servedModel) ? rec.windows[servedModel] : undefined;
      const size = named ?? (sizes.length === 1 ? sizes[0] : undefined);
      if (size) usage = { ...(usage ?? {}), contextWindow: size };
    } else if (rec.kind === "error") {
      runtime.errors = [...(runtime.errors ?? []), rec.text].slice(-10);
      const line = t("run.error.line", { text: rec.text.slice(0, 300) });
      steps = pushStep(steps, line);
      appendEvent(db, run.conversationId, run.id, { type: "run.status", runId: run.id, text: line, step: true });
      wrote = true;
    }
  }
  flushDelta();
  Object.assign(patch, { text, steps, statusText, runtime, usage, sessionId });
  if (servedModel !== (run.servedModel ?? null)) patch.servedModel = servedModel;
  return wrote;
}

/**
 * 답 글의 속도: (출력 토큰 − 생각 토큰) ÷ (끝난 시각 − 첫 글이 나온 시각).
 * 출력 토큰에는 생각 토큰이 들어 있고(내역으로 온다) 첫 글은 생각이 끝난 뒤에 나온다. 그래서 전체 출력을 글이 나온 시간으로
 * 나누면 구간이 맞지 않는다(생각 14k·글 0.4k 토큰인 답이 5382.6 tok/s 로 나온 적이 있다). 글이 나온 구간끼리 나눈다.
 * 비우는 경우(0 으로 쓰지 않는다): 값을 하나라도 모를 때, 구간이 1초 미만일 때, 생각 조각은 왔는데 생각 토큰 수를 모를 때
 * (thinkingUncounted — 글의 토큰 수를 알 수 없다), 생각 토큰이 출력 토큰 이상일 때.
 * streaming=false(codex·agy)면 항상 비운다 — 답이 덩어리로 한꺼번에 와서 구간이 생성 시간을 뜻하지 않는다
 * (agy 224토큰이 419 tok/s 로 계산된 적이 있다).
 */
export function withSpeed(usage: ChatRunUsage | null | undefined, finishedAt: string, streaming = true): ChatRunUsage | null {
  if (!usage) return null;
  const out: ChatRunUsage = { ...usage };
  delete out.tokensPerSec;
  const first = usage.firstOutputAt ? Date.parse(usage.firstOutputAt) : NaN;
  const end = Date.parse(finishedAt);
  const seconds = (end - first) / 1000;
  const textTokens = usage.outputTokens === undefined || usage.thinkingUncounted ? NaN : usage.outputTokens - (usage.thinkingTokens ?? 0);
  if (streaming && textTokens > 0 && Number.isFinite(seconds) && seconds >= 1) {
    out.tokensPerSec = Math.round((textTokens / seconds) * 10) / 10;
  }
  return Object.keys(out).length ? out : null;
}

/** 설정에 넣어 둔 서비스 단가. 서비스가 지워졌거나 설정을 읽지 못하면 없음(금액을 셈하지 않는다). */
function servicePrice(id: string): ServicePrice | null {
  try {
    const service = findService(id);
    return service ? { inputPerM: service.priceInputPerM, outputPerM: service.priceOutputPerM } : null;
  } catch {
    return null;
  }
}

/**
 * 회의·단계 진행: 이 발언 동안 작업 폴더에 생기거나 바뀐 자료를 실행 기록에 적는다(끝·오류·중단 모두. 트랜잭션 안).
 * 자료를 적지 못해도 답은 남겨야 하므로 실패는 기록만 하고 넘어간다.
 */
function recordWorkFiles(db: DatabaseSync, runId: string): void {
  try {
    const run = getRun(db, runId);
    const dir = run?.meta ? getMeetingPlan(db, run.conversationId)?.workDir : undefined;
    if (!run?.meta || !dir || !run.runtime.workFiles) return;
    const { round, parallel } = run.meta;
    const mates = parallel ? listRuns(db, run.conversationId).filter((r) => r.id !== run.id && r.turnId === run.turnId && r.meta?.parallel && r.meta.round === round) : [];
    // 모델 서비스는 파일을 만들지 못한다 — 그 답에는 동시 차례에서 남은 파일만 붙는다.
    const files = filesOfRun(run, listWorkFiles(dir).files, mates, !isServiceId(run.target));
    if (files.length) patchRun(db, runId, { meta: { ...run.meta, files } });
  } catch (error) {
    console.error("[chat] could not record work files", runId, error);
  }
}

function finishRun(db: DatabaseSync, runId: string, patch: RunPatch): RunRow {
  const finishedAt = nowIso();
  const cur = getRun(db, runId);
  const service = !!cur && isServiceId(cur.target);
  const streaming = cur?.target === "claude" || service;
  const model = (patch.servedModel !== undefined ? patch.servedModel : cur?.servedModel) ?? cur?.model ?? null;
  const timed = withSpeed(patch.usage !== undefined ? patch.usage : cur?.usage ?? null, finishedAt, streaming);
  // 서비스의 금액은 설정에 넣은 그 서비스의 단가로만 셈한다(없으면 토큰만). 도구는 공개 단가표로 환산한다.
  const usage = service ? withServiceCost(timed, servicePrice(cur.target)) : withEstimatedCost(timed, model);
  patchRun(db, runId, { ...patch, usage, statusText: null, finishedAt });
  recordWorkFiles(db, runId);
  const done = getRun(db, runId)!;
  // 도구가 알려 준 context length 는 모델별로 남겨, 그 모델을 고르는 곳에 "마지막 실행이 알려 준 값"으로 보인다.
  if (usage?.contextWindow) saveModelContext(db, done.target, done.model ?? "", done.servedModel, usage.contextWindow, finishedAt);
  // 도구가 알려 준 구독 한도는 마지막 값으로 남겨 설정 화면의 그 도구 줄에 보인다.
  if (!service && usage?.limits?.length) saveToolQuota(db, done.target, done.runtime.account?.id ?? "", usage.limits, finishedAt);
  appendEvent(db, done.conversationId, done.id, { type: "run.finished", run: publicRun(done) });
  touchConversation(db, done.conversationId);
  return done;
}

/** CLI 종료 코드와 쌓인 결과로 최종 상태를 정한다. 답이 없으면 지어내지 않고 오류로 둔다. */
function cliOutcome(run: RunRow, code: number, files: ReturnType<typeof runFiles>, patch: RunPatch): RunPatch {
  const runtime = patch.runtime ?? run.runtime;
  const text = patch.text ?? run.text;
  const stderrTail = () => readTail(files.err, 800);
  const final = runtime.final;
  const errors = runtime.errors ?? [];
  const target = run.target as CliTarget;
  let answer: string | null = null;
  let errorText: string | null = null;
  if (target === "codex") {
    let last = "";
    try {
      last = fs.readFileSync(files.last, "utf8");
    } catch {
      /* 없을 수 있다 */
    }
    answer = last.trim() ? last : text.trim() ? text : null;
    if (errors.length) errorText = errors[errors.length - 1];
  } else if (target === "openclaw") {
    // 봉투가 여러 줄로 찍혀 줄 단위로 읽지 못했으면 출력 파일 전체에서 다시 찾는다.
    let env = final;
    if (!env) {
      let raw = "";
      try {
        raw = fs.readFileSync(files.out, "utf8");
      } catch {
        /* 없을 수 있다 */
      }
      const records = parseOpenclawOutput(raw);
      for (const rec of records) {
        if (rec.kind === "final") env = { text: rec.text, isError: rec.isError, errorText: rec.errorText };
        else if (rec.kind === "model" && patch.servedModel === undefined && !run.servedModel) patch = { ...patch, servedModel: rec.model };
        // 줄 단위 읽기(applyRecords)가 사용량을 null 로 채워 두므로 "없음"으로 보고 봉투의 값을 얹는다(2026-12-12 실측 출력에서 사용량이 빠졌던 원인).
        else if (rec.kind === "usage") patch = { ...patch, usage: { ...(patch.usage ?? run.usage ?? {}), ...rec.usage } };
      }
    }
    answer = env && !env.isError && env.text ? env.text : null;
    if (env?.isError) errorText = env.errorText;
    else if (!env && errors.length) errorText = errors[errors.length - 1];
  } else if (target === "hermes") {
    // 글 조각(text)을 이어 받은 것이 답이다. result.text 는 같은 글의 완성본 — 조각이 없을 때만 쓴다.
    answer = final && !final.isError ? (text.trim() ? text : final.text) : null;
    if (final?.isError) errorText = final.errorText;
    else if (!final && errors.length) errorText = errors[errors.length - 1];
  } else if (target === "grok") {
    // result.result 는 도구 앞뒤 덩어리를 빈칸 없이 붙인 글이다 — 빈 줄로 이어 받은 덩어리를 답으로 쓴다.
    answer = final && !final.isError ? (text.trim() ? text : final.text) : null;
    if (final?.isError) errorText = final.errorText;
    else if (!final && errors.length) errorText = errors[errors.length - 1];
  } else {
    answer = final && !final.isError && final.text ? final.text : null;
    if (final?.isError) errorText = final.errorText;
    else if (!final && errors.length) errorText = errors[errors.length - 1];
  }
  if (code === 0 && answer && !errorText) return { ...patch, status: "done", text: answer, errorText: null };
  const label = CHAT_TOOL_LABEL[target];
  const fallback = code !== 0 ? t("run.error.exitCode", { label, code }) : t("run.error.noAnswer", { label });
  return { ...patch, status: "error", errorText: errorText || stderrTail() || fallback };
}

/**
 * CLI run 하나를 따라잡는다(동기). 종료됐으면 마무리까지 한다.
 * 종료 판정을 먼저 읽고 출력을 읽는다 — exit 파일이 있으면 출력은 이미 다 쓰였다.
 */
export function syncCliRun(runId: string): void {
  const first = tx((db) => getRun(db, runId));
  if (!first || first.status !== "running") return;
  const conversationId = first.conversationId;
  if (isServiceId(first.target)) {
    syncLocalRun(first);
    return;
  }
  let changed = false;
  if (first.pid === null) {
    if (!rt().preparing.has(runId) && Date.now() - Date.parse(first.startedAt) > STALE_PREPARE_MS) {
      tx((db) => {
        const run = getRun(db, runId);
        if (!run || run.status !== "running" || run.pid !== null) return;
        finishRun(db, runId, { status: "interrupted", errorText: t("run.error.restartBeforeRun") });
        changed = true;
      });
    }
    if (changed) notifyConversation(conversationId);
    return;
  }
  const files = runFiles(runId);
  let code = readExitCode(files.exit);
  let dead = false;
  if (code === null && !pidAlive(first.pid)) {
    code = readExitCode(files.exit); // 경합: 그 사이 종료 코드를 썼을 수 있다
    dead = code === null;
  }
  const ended = code !== null || dead;
  tx((db) => {
    const run = getRun(db, runId);
    if (!run || run.status !== "running") return;
    const { lines, consumed } = readCompleteLines(files.out, run.outOffset, ended);
    const patch: RunPatch = {};
    if (consumed > 0) {
      const records = lines.flatMap((line) => parseCliLine(run.target as CliTarget, line));
      if (applyRecords(db, run, records, patch)) changed = true;
      patch.outOffset = run.outOffset + consumed;
    }
    if (!ended) {
      if (consumed > 0) patchRun(db, runId, patch);
      return;
    }
    if (code !== null) {
      const outcome = cliOutcome(run, code, files, patch);
      // Codex 는 구독 한도와 context length 를 출력이 아니라 세션 기록에 남긴다. 읽지 못해도 결과는 그대로다.
      const threadId = run.target === "codex" ? outcome.sessionId ?? patch.sessionId ?? run.sessionId : null;
      // 추가한 계정으로 돈 실행의 기록은 그 계정의 설정 폴더 안에 있다.
      const codexAccount = run.runtime.account?.id;
      const seen = threadId ? readCodexLimits(threadId, run.startedAt, codexSessionsDir(codexAccount ? accountDir("codex", codexAccount) : undefined)) : null;
      if (seen && (seen.limits.length || seen.contextWindow)) {
        const base = outcome.usage !== undefined ? outcome.usage : patch.usage ?? run.usage;
        outcome.usage = {
          ...(base ?? {}),
          ...(seen.limits.length ? { limits: seen.limits, ...(seen.plan ? { plan: seen.plan } : {}) } : {}),
          ...(seen.contextWindow ? { contextWindow: seen.contextWindow } : {}),
        };
      }
      if (seen?.model && !outcome.servedModel && !run.servedModel) outcome.servedModel = seen.model;
      finishRun(db, runId, outcome);
    } else {
      // 사용자가 멈춘 실행은 오류가 아니다 — 죽인 프로세스를 수거가 먼저 발견해도 오류 문구를 남기지 않는다.
      const byUser = stoppingRuns.has(runId);
      finishRun(db, runId, { ...patch, status: "interrupted", errorText: byUser ? null : readTail(files.err, 800) || t("run.error.noExitRecord") });
    }
    changed = true;
  });
  if (changed) notifyConversation(conversationId);
  if (changed && code !== null && first.target === "agy") void attachAgyQuota(runId, conversationId);
}

/**
 * Agy 는 구독 한도를 실행 출력에 싣지 않는다. 실행이 끝난 뒤 `agy usage --json`(모델을 부르지 않는다)으로 묻고,
 * 그 실행의 모델이 드는 묶음의 값을 실행 기록에 붙인다. 몇 초 걸리므로 답을 끝낸 뒤에 따로 한다 —
 * 붙이면 같은 실행의 run.finished 를 한 번 더 보낸다(화면은 그 실행을 통째로 바꿔 넣는다). 읽지 못하면 아무것도 하지 않는다.
 */
async function attachAgyQuota(runId: string, conversationId: string): Promise<void> {
  try {
    const bin = cliBinPath("agy");
    if (!bin) return;
    const quota = await readAgyQuota(() => runAgyUsageCommand(bin, cliEnv()), { fresh: true });
    if (!quota) return;
    let changed = false;
    tx((db) => {
      const run = getRun(db, runId);
      if (!run || run.status === "running" || run.target !== "agy") return;
      const limits = agyLimitsForModel(quota.limits, quota.groups, run.servedModel ?? run.model);
      if (!limits.length) return;
      patchRun(db, runId, { usage: { ...(run.usage ?? {}), limits } });
      appendEvent(db, run.conversationId, run.id, { type: "run.finished", run: publicRun(getRun(db, runId)!) });
      changed = true;
    });
    if (changed) notifyConversation(conversationId);
  } catch {
    /* 한도를 읽지 못해도 실행 결과는 그대로다 */
  }
}

// ── 모델 서비스(OpenAI 호환 서버) ──────────────────────────────────────

const LOCAL_FLUSH_MS = 80;
/** 서버가 다시 시작돼 끊긴 답의 글(한국어). 기록에는 지금 언어의 글(run.error.lost)을 남긴다. */
export const LOCAL_LOST_NOTE = MESSAGES.ko["run.error.lost"];

/**
 * 서비스로 보내는 run 을 시작한다. label 은 오류 글에 쓰는 서비스 이름이다. 요청은 이 서버 프로세스 안에서 돌고, 받은 조각을 짧은 간격으로 모아 DB 와 기록에 쓴다.
 * 끝나면 완료, 서버가 오류를 주거나 연결이 끊기면 그 이유와 함께 오류로 끝낸다. 받은 데까지의 답은 남긴다.
 * 중단(stopRun)하면 요청을 끊고 아무것도 더 쓰지 않는다 — 마무리는 stopRun 이 한다.
 */
export function startLocalRun(input: { runId: string; conversationId: string; config: LocalConfig; model: string; messages: LocalMessage[]; label?: string }): void {
  const { runId, conversationId } = input;
  const label = input.label ?? "Local";
  const runtime = rt();
  const handle: LocalHandle = { abort: new AbortController(), pending: "" };
  runtime.local.set(runId, handle);
  const live = () => !handle.abort.signal.aborted && runtime.local.get(runId) === handle;
  let timer: NodeJS.Timeout | null = null;
  let firstOutputAt: string | null = null;
  let sawThinking = false;
  let statusNote: string | null = null;
  let shownNote: string | null = null;

  const flush = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    if (!live() || (!handle.pending && statusNote === shownNote)) return;
    let wrote = false;
    tx((db) => {
      const cur = getRun(db, runId);
      if (!cur || cur.status !== "running") {
        handle.abort.abort();
        return;
      }
      const patch: RunPatch = {};
      if (statusNote !== shownNote && statusNote) {
        patch.statusText = statusNote;
        appendEvent(db, conversationId, runId, { type: "run.status", runId, text: statusNote });
        shownNote = statusNote;
      }
      if (handle.pending) {
        patch.text = cur.text + handle.pending;
        if (firstOutputAt && !cur.usage?.firstOutputAt) patch.usage = { ...(cur.usage ?? {}), firstOutputAt };
        appendEvent(db, conversationId, runId, { type: "run.delta", runId, text: handle.pending });
        handle.pending = "";
      }
      patchRun(db, runId, patch);
      wrote = true;
    });
    if (wrote) notifyConversation(conversationId);
  };
  const schedule = () => {
    if (!timer) timer = setTimeout(flush, LOCAL_FLUSH_MS);
  };
  const finish = (patchOf: (cur: RunRow) => RunPatch) => {
    flush();
    if (!live()) return;
    tx((db) => {
      const cur = getRun(db, runId);
      if (!cur || cur.status !== "running") return;
      finishRun(db, runId, patchOf(cur));
    });
  };

  void (async () => {
    try {
      const result = await streamChatCompletion(
        { config: input.config, model: input.model, messages: input.messages, signal: handle.abort.signal },
        {
          onDelta: (text) => {
            handle.pending += text;
            if (!firstOutputAt && text.trim()) firstOutputAt = nowIso();
            statusNote = t("state.writing");
            schedule();
          },
          onThinking: () => {
            sawThinking = true;
            if (statusNote) return;
            statusNote = t("state.thinking");
            schedule();
          },
        }
      );
      finish((cur) => {
        // 답이 없으면 지어내지 않고 오류로 둔다.
        if (!cur.text.trim()) return { status: "error", errorText: t("run.error.noAnswerOf", { label }) };
        const usage: ChatRunUsage = { ...(result.usage ?? {}), ...(firstOutputAt ? { firstOutputAt } : {}) };
        // 생각 조각은 왔는데 생각 토큰 수가 없으면 출력 토큰 가운데 답 글의 몫을 알 수 없다 — 속도를 셈하지 않게 표시한다.
        if (sawThinking && usage.outputTokens !== undefined && usage.thinkingTokens === undefined) usage.thinkingUncounted = true;
        return { status: "done", errorText: null, usage: Object.keys(usage).length ? usage : null, ...(result.model ? { servedModel: result.model } : {}) };
      });
    } catch (error) {
      if (handle.abort.signal.aborted) return;
      const message = error instanceof LocalRequestError ? error.message : scrub(t("run.error.requestFailed", { label, reason: error instanceof Error ? error.message : String(error) }), input.config);
      finish(() => ({ status: "error", errorText: message }));
    } finally {
      if (timer) clearTimeout(timer);
      if (runtime.local.get(runId) === handle) runtime.local.delete(runId);
      if (!handle.abort.signal.aborted) {
        notifyConversation(conversationId);
      }
    }
  })();
}

/** 요청을 들고 있던 서버 프로세스가 사라진 서비스 run 은 받은 데까지 남기고 끊긴 것으로 끝낸다. */
function syncLocalRun(run: RunRow): void {
  const r = rt();
  if (r.local.has(run.id) || r.preparing.has(run.id)) return;
  if (!run.runtime.local && Date.now() - Date.parse(run.startedAt) <= STALE_PREPARE_MS) return;
  tx((db) => {
    const cur = getRun(db, run.id);
    if (cur && cur.status === "running") finishRun(db, run.id, { status: "interrupted", errorText: cur.runtime.local ? t("run.error.lost") : t("run.error.restartStopped") });
  });
  notifyConversation(run.conversationId);
}

/** 실행 중인 run 을 따라잡는다(대화 지정 시 그 대화만). 조회 요청과 타이머가 함께 쓴다. */
export async function catchUp(conversationId?: string): Promise<void> {
  const running = tx((db) => listRunningRuns(db, conversationId));
  for (const run of running) {
    try {
      syncCliRun(run.id);
    } catch (error) {
      console.error("[chat] 따라잡기 실패", run.id, error);
    }
  }
}

export function hasRunningRuns(): boolean {
  // 진행 상태인 회의는 발언 사이에도 타이머가 살아 있어야 다음 발언이 시작된다.
  return tx((db) => listRunningRuns(db).length > 0 || listRunningMeetingIds(db).length > 0);
}

/** 진행 타이머가 돌 때마다 부를 함수(회의의 다음 발언 시작 등). 이름으로 덮어써 HMR 에서 겹치지 않게 한다. */
export function registerTickHook(name: string, hook: () => void | Promise<void>) {
  globalThis.__mmcChatTickHooks ??= new Map();
  globalThis.__mmcChatTickHooks.set(name, hook);
}

/** 실행 중인 run 이 있으면 진행 타이머를 켠다. 없으면 다음 틱에서 스스로 멈춘다. */
export function ensureTicker() {
  const r = rt();
  if (r.timer) return;
  if (!hasRunningRuns()) return;
  r.timer = setInterval(() => void tick(), TICK_MS);
  r.timer.unref();
}

async function tick() {
  const r = rt();
  if (r.ticking) return;
  r.ticking = true;
  try {
    await catchUp();
    for (const [name, hook] of globalThis.__mmcChatTickHooks ?? []) {
      try {
        await hook();
      } catch (error) {
        console.error("[chat] 타이머 훅 오류", name, error);
      }
    }
    if (!hasRunningRuns() && r.timer && r.preparing.size === 0) {
      clearInterval(r.timer);
      r.timer = null;
    }
  } catch (error) {
    console.error("[chat] 진행 타이머 오류", error);
  } finally {
    r.ticking = false;
  }
}

/** 프로세스 그룹이 끝날 때까지 기다린다. 시간 안에 안 끝나면 SIGKILL. */
async function waitGroupGone(pid: number, ms: number): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (!pidAlive(pid)) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  killTree(pid, "SIGKILL");
  const after = Date.now();
  while (Date.now() - after < 1000 && pidAlive(pid)) await new Promise((r) => setTimeout(r, 50));
}

/**
 * 중단. 받은 부분 답은 보존한다. 이미 끝난 run 이면 그대로 돌려준다.
 * waitExit: 중간 개입처럼 바로 같은 세션을 이어갈 때, 죽인 프로세스가 끝난 뒤에 돌아온다(세션 파일 경합 방지).
 */
/** 사용자가 중단을 요청한 run. 같은 프로세스 안에서만 의미가 있다(재시작 뒤에는 원래 문구가 남는다). */
const stoppingRuns = new Set<string>();

export async function stopRun(runId: string, options: { waitExit?: boolean } = {}): Promise<RunRow | null> {
  const run = tx((db) => getRun(db, runId));
  if (!run) return null;
  if (run.status !== "running") return run;
  stoppingRuns.add(runId);
  setTimeout(() => stoppingRuns.delete(runId), 60_000).unref?.();
  const local = isServiceId(run.target) ? rt().local.get(runId) : undefined;
  local?.abort.abort();
  if (run.pid) {
    killTree(run.pid, "SIGTERM");
    if (options.waitExit) await waitGroupGone(run.pid, 5000);
  }
  const done = tx((db) => {
    const cur = getRun(db, runId);
    if (!cur || cur.status !== "running") return cur;
    const patch: RunPatch = {};
    if (local?.pending) {
      // 받아 두고 아직 쓰지 않은 조각까지 남긴다(부분 답 보존).
      appendEvent(db, cur.conversationId, cur.id, { type: "run.delta", runId: cur.id, text: local.pending });
      patch.text = cur.text + local.pending;
      local.pending = "";
    }
    if (cur.pid) {
      // 이미 파일에 쓰인 완성된 줄까지는 반영한다(부분 답 보존).
      const { lines, consumed } = readCompleteLines(runFiles(runId).out, cur.outOffset, false);
      if (consumed > 0) {
        applyRecords(db, cur, lines.flatMap((line) => parseCliLine(cur.target as CliTarget, line)), patch);
        patch.outOffset = cur.outOffset + consumed;
      }
    }
    return finishRun(db, runId, { ...patch, status: "interrupted", errorText: null });
  });
  if (done) notifyConversation(done.conversationId);
  return done;
}
