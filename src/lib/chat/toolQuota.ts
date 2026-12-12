import { execFile, spawn } from "node:child_process";
import os from "node:os";
import { listToolQuota, readTx, saveToolQuota, tx } from "./db.ts";
import type { ChatQuota, ChatQuotaWindow, ChatUsageLimit } from "./types.ts";
import { parseAgyUsage, quotaStillValid, type AgyQuotaGroup } from "./usageLimits.ts";
import { toolLaunch } from "./platform.ts";

/**
 * 도구(계정)마다 마지막으로 알게 된 남은 구독 한도.
 *
 * - Claude Code: 실행 중의 rate_limit_event. Codex: 실행이 끝난 뒤 세션 기록. 둘 다 실행 없이 물을 공식 명령이 없다
 *   (2026-12-11 `claude --help`·`codex --help` 확인) — 마지막 실행이 알려 준 값과 그 시각을 남겨 둔다.
 * - Agy: `agy usage --json`. 모델을 부르지 않는 명령이라 설정 화면을 열 때와 실행이 끝난 뒤에 묻는다.
 * 인증 파일이나 토큰을 읽어 비공개 주소를 부르지 않는다. 초기화 시각이 지난 값은 남은 양으로 보이지 않는다.
 */

export const QUOTA_LIMITS = {
  /** `agy usage` 를 기다리는 시간. */
  agyMs: 15_000,
  /** 읽은 값을 다시 묻지 않고 쓰는 시간. */
  agyCacheMs: 60_000,
  /** 실패한 뒤 다시 묻기까지. */
  agyFailMs: 15_000,
} as const;

export type AgyUsageRunner = () => Promise<string>;

/** `agy usage --json` 을 실행해 출력을 돌려준다. stdin 은 닫고 stderr 는 읽지 않는다. */
export function runAgyUsageCommand(bin: string, env: NodeJS.ProcessEnv, timeoutMs: number = QUOTA_LIMITS.agyMs): Promise<string> {
  return new Promise((resolve, reject) => {
    let launch: [string, string[]];
    try { launch = toolLaunch(bin, ["usage", "--json"]); } catch { reject(new Error("agy usage")); return; }
    const child = execFile(...launch, { cwd: os.homedir(), env, timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 256 * 1024, windowsHide: true }, (error, stdout) => {
      if (error) reject(new Error("agy usage"));
      else resolve(String(stdout));
    });
    child.stdin?.end();
    child.unref();
  });
}

export interface AgyQuota {
  limits: ChatUsageLimit[];
  groups: AgyQuotaGroup[];
}

interface AgyState {
  at: number;
  value: AgyQuota | null;
  inflight: Promise<AgyQuota | null> | null;
}

declare global {
  var __mmcAgyQuota: AgyState | undefined;
}

/** 시험용: 기억한 값을 지운다. */
export function resetQuotaCache() {
  globalThis.__mmcAgyQuota = undefined;
  globalThis.__mmcLiveQuota = undefined;
}

/**
 * Agy 의 남은 한도를 묻고 저장한다. fresh 가 아니면 조금 전에 읽은 값을 쓴다. 같은 때의 요청은 한 번만 실행한다.
 * 읽지 못하면 null — 저장해 둔 옛 값은 그대로 둔다.
 */
export function readAgyQuota(run: AgyUsageRunner, options: { fresh?: boolean } = {}): Promise<AgyQuota | null> {
  const state = (globalThis.__mmcAgyQuota ??= { at: 0, value: null, inflight: null });
  if (state.inflight) return state.inflight;
  const age = Date.now() - state.at;
  if (!options.fresh && state.at && age < (state.value ? QUOTA_LIMITS.agyCacheMs : QUOTA_LIMITS.agyFailMs)) return Promise.resolve(state.value);
  const inflight = (async (): Promise<AgyQuota | null> => {
    let value: AgyQuota | null = null;
    try {
      value = parseAgyUsage(await run());
      if (value) {
        const { limits } = value;
        tx((db) => saveToolQuota(db, "agy", "", limits, new Date().toISOString(), true));
      }
    } catch {
      value = null;
    }
    if (globalThis.__mmcAgyQuota === state) Object.assign(state, { at: Date.now(), value, inflight: null });
    return value;
  })();
  state.inflight = inflight;
  return inflight;
}

const WINDOW_ORDER = ["5h", "7d"];

/** 도구(계정)의 남은 한도. 근거가 없거나 모두 초기화 시각이 지났으면 undefined. */
export function quotaOf(target: string, account = "", now = Date.now()): ChatQuota | undefined {
  let rows;
  try {
    rows = readTx((db) => listToolQuota(db, target, account));
  } catch {
    return undefined;
  }
  const live = rows.filter((row) => quotaStillValid(row, now));
  if (!live.length) return undefined;
  const rank = (window: string) => { const at = WINDOW_ORDER.indexOf(window); return at < 0 ? WINDOW_ORDER.length : at; };
  const groups = [...new Set(live.map((row) => row.group))];
  const windows: ChatQuotaWindow[] = live
    .sort((a, b) => groups.indexOf(a.group) - groups.indexOf(b.group) || rank(a.window) - rank(b.window))
    .map((row) => ({
      ...(row.group ? { group: row.group } : {}),
      window: row.window,
      remainingPct: Math.round(Math.min(100, Math.max(0, 100 - row.usedPct)) * 10) / 10,
      ...(row.resetsAt ? { resetsAt: row.resetsAt } : {}),
    }));
  return { at: live.reduce((latest, row) => (row.at > latest ? row.at : latest), ""), windows };
}

/* ---------- Claude Code · Codex: 모델을 부르지 않고 남은 한도를 묻는다 ---------- */

/**
 * - Claude Code: `claude -p /usage --output-format json`. 화면의 /usage 와 같은 글을 돌려주고 모델을 부르지 않는다
 *   (2026-12-12 실측: total_cost_usd 0, duration_api_ms 0). 세션 기록은 남기지 않는다(--no-session-persistence).
 * - Codex: `codex app-server` 의 `account/rateLimits/read`(Codex 가 공식으로 여는 JSON-RPC). 모델을 부르지 않는다.
 * 두 도구 모두 자기 명령으로 묻는다 — 인증 파일이나 토큰을 직접 읽지 않는다.
 */
export const LIVE_QUOTA_LIMITS = { ms: 20_000, cacheMs: 60_000, failMs: 30_000 } as const;

export type QuotaCommand = (bin: string, env: NodeJS.ProcessEnv, timeoutMs: number) => Promise<string>;

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** 그 시간대의 벽시계 시각 → UTC 밀리초. 시간대를 모르면 null. */
function zonedToUtc(year: number, month: number, day: number, hour: number, minute: number, zone: string): number | null {
  let guess = Date.UTC(year, month, day, hour, minute);
  try {
    const format = new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric" });
    for (let i = 0; i < 2; i += 1) {
      const parts = Object.fromEntries(format.formatToParts(new Date(guess)).map((p) => [p.type, p.value]));
      const shown = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour), Number(parts.minute));
      guess += Date.UTC(year, month, day, hour, minute) - shown;
    }
    return guess;
  } catch {
    return null;
  }
}

/** "Dec 12 at 9:09am (Asia/Seoul)" · "5pm (Asia/Seoul)" → ISO. 읽지 못하면 undefined. */
export function parseClaudeReset(text: string, now = Date.now()): string | undefined {
  const m = /(?:([A-Za-z]{3})[a-z]*\s+(\d{1,2})\s+at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\s*\(([^)]+)\)/i.exec(text);
  if (!m) return undefined;
  const zone = m[6].trim();
  let hour = Number(m[3]) % 12;
  if (m[5].toLowerCase() === "pm") hour += 12;
  const minute = Number(m[4] ?? 0);
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "numeric", day: "numeric" }).formatToParts(new Date(now));
  const part = (type: string) => Number(today.find((p) => p.type === type)?.value);
  let year = part("year");
  let month = m[1] ? MONTHS.indexOf(m[1].toLowerCase()) : part("month") - 1;
  let day = m[2] ? Number(m[2]) : part("day");
  if (month < 0 || !Number.isFinite(year)) return undefined;
  let at = zonedToUtc(year, month, day, hour, minute, zone);
  if (at === null) return undefined;
  // 날짜 없이 시각만 적혔으면 다음에 오는 그 시각, 연도가 없으니 지난 날짜면 다음 해.
  if (at < now - 60_000) {
    if (m[1]) year += 1;
    else { const next = new Date(Date.UTC(year, month, day) + 86_400_000); year = next.getUTCFullYear(); month = next.getUTCMonth(); day = next.getUTCDate(); }
    at = zonedToUtc(year, month, day, hour, minute, zone);
  }
  return at === null ? undefined : new Date(at).toISOString();
}

/** `claude -p /usage` 의 글 → 한도. "Current session"(5시간 창), "Current week (all models)"(주간), "Current week (<모델>)"(그 모델의 주간). */
export function parseClaudeUsage(text: string, now = Date.now()): ChatUsageLimit[] {
  const out: ChatUsageLimit[] = [];
  for (const line of text.split("\n")) {
    const m = /^\s*Current (session|week(?:\s*\(([^)]+)\))?)\s*:\s*(\d+(?:\.\d+)?)%\s*used(?:\s*·\s*resets\s+(.+))?\s*$/i.exec(line);
    if (!m) continue;
    const session = m[1].toLowerCase() === "session";
    const scope = m[2]?.trim();
    const group = !session && scope && !/^all models$/i.test(scope) ? scope : undefined;
    const resetsAt = m[4] ? parseClaudeReset(m[4], now) : undefined;
    out.push({ ...(group ? { group } : {}), window: session ? "5h" : "7d", usedPct: Number(m[3]), ...(resetsAt ? { resetsAt } : {}) });
  }
  return out;
}

export function runClaudeUsageCommand(bin: string, env: NodeJS.ProcessEnv, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    let launch: [string, string[]];
    try { launch = toolLaunch(bin, ["-p", "/usage", "--output-format", "json", "--no-session-persistence"]); } catch { reject(new Error("claude usage")); return; }
    const child = execFile(...launch, { cwd: os.homedir(), env, timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 512 * 1024, windowsHide: true }, (error, stdout) => {
      if (error) { reject(new Error("claude usage")); return; }
      try {
        const data = JSON.parse(String(stdout)) as { result?: unknown; is_error?: unknown };
        if (data.is_error === true || typeof data.result !== "string") reject(new Error("claude usage"));
        else resolve(data.result);
      } catch {
        reject(new Error("claude usage"));
      }
    });
    child.stdin?.end();
    child.unref();
  });
}

function windowName(minutes: unknown): string | null {
  if (typeof minutes !== "number" || !Number.isFinite(minutes) || minutes <= 0) return null;
  if (minutes === 300) return "5h";
  if (minutes === 10080) return "7d";
  return `${Math.round(minutes)}m`;
}

/** `account/rateLimits/read` 의 result → 한도. primary·secondary 창마다 하나. */
export function parseCodexRateLimits(raw: string): ChatUsageLimit[] {
  let data: { rateLimits?: Record<string, unknown> };
  try {
    data = JSON.parse(raw) as typeof data;
  } catch {
    return [];
  }
  const out: ChatUsageLimit[] = [];
  for (const key of ["primary", "secondary"]) {
    const slot = data?.rateLimits?.[key] as { usedPercent?: unknown; windowDurationMins?: unknown; resetsAt?: unknown } | null | undefined;
    if (!slot || typeof slot.usedPercent !== "number") continue;
    const window = windowName(slot.windowDurationMins);
    if (!window) continue;
    const resetsAt = typeof slot.resetsAt === "number" && slot.resetsAt > 0 ? new Date(slot.resetsAt * 1000).toISOString() : undefined;
    out.push({ window, usedPct: slot.usedPercent, ...(resetsAt ? { resetsAt } : {}) });
  }
  return out;
}

/** `codex app-server` 를 띄워 초기화 → 한도 읽기 한 번만 하고 닫는다. 답(result)의 JSON 글을 돌려준다. */
export function runCodexRateLimitsCommand(bin: string, env: NodeJS.ProcessEnv, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    let launch: [string, string[]];
    try { launch = toolLaunch(bin, ["app-server"]); } catch { reject(new Error("codex rate limits")); return; }
    const child = spawn(...launch, { cwd: os.homedir(), env, stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
    let buffer = "";
    let done = false;
    const finish = (error: Error | null, value?: string) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.kill("SIGKILL");
      if (error) reject(error);
      else resolve(value!);
    };
    const timer = setTimeout(() => finish(new Error("codex rate limits")), timeoutMs);
    timer.unref();
    child.on("error", () => finish(new Error("codex rate limits")));
    child.on("exit", () => finish(new Error("codex rate limits")));
    child.stdout.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      let at: number;
      while ((at = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, at);
        buffer = buffer.slice(at + 1);
        try {
          const message = JSON.parse(line) as { id?: unknown; result?: unknown; error?: unknown };
          if (message.id === 1 && message.result) {
            child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "initialized" })}\n`);
            child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "account/rateLimits/read" })}\n`);
          } else if (message.id === 2) {
            finish(message.result ? null : new Error("codex rate limits"), JSON.stringify(message.result ?? null));
          } else if (message.id === 1 && message.error) finish(new Error("codex rate limits"));
        } catch {
          /* JSON 이 아닌 줄은 건너뛴다 */
        }
      }
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { clientInfo: { name: "multi-agent-chat", version: "0.1" } } })}\n`);
  });
}

interface LiveState { at: number; ok: boolean; inflight: Promise<boolean> | null }
declare global {
  var __mmcLiveQuota: Map<string, LiveState> | undefined;
}

/**
 * Claude Code·Codex 의 남은 한도를 그 도구의 명령으로 묻고 저장한다(계정마다). 조금 전에 물었으면 다시 묻지 않는다.
 * 읽었으면 true. 읽지 못하면 저장해 둔 값(마지막 실행이 알려 준 값)을 그대로 둔다.
 */
export function readLiveQuota(tool: "claude" | "codex", account: string, bin: string, env: NodeJS.ProcessEnv, options: { fresh?: boolean; run?: QuotaCommand } = {}): Promise<boolean> {
  const states = (globalThis.__mmcLiveQuota ??= new Map());
  const key = `${tool}\u0000${account}`;
  const state = states.get(key) ?? { at: 0, ok: false, inflight: null };
  states.set(key, state);
  if (state.inflight) return state.inflight;
  if (!options.fresh && state.at && Date.now() - state.at < (state.ok ? LIVE_QUOTA_LIMITS.cacheMs : LIVE_QUOTA_LIMITS.failMs)) return Promise.resolve(state.ok);
  const run = options.run ?? (tool === "claude" ? runClaudeUsageCommand : runCodexRateLimitsCommand);
  const inflight = (async () => {
    let ok = false;
    try {
      const raw = await run(bin, env, LIVE_QUOTA_LIMITS.ms);
      const limits = tool === "claude" ? parseClaudeUsage(raw) : parseCodexRateLimits(raw);
      if (limits.length) {
        tx((db) => saveToolQuota(db, tool, account, limits, new Date().toISOString(), true));
        ok = true;
      }
    } catch {
      ok = false;
    }
    Object.assign(state, { at: Date.now(), ok, inflight: null });
    return ok;
  })();
  state.inflight = inflight;
  return inflight;
}
