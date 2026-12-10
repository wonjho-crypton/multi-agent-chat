import { execFile } from "node:child_process";
import os from "node:os";
import { listToolQuota, readTx, saveToolQuota, tx } from "./db.ts";
import type { ChatQuota, ChatQuotaWindow, ChatUsageLimit } from "./types.ts";
import { parseAgyUsage, quotaStillValid, type AgyQuotaGroup } from "./usageLimits.ts";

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
    const child = execFile(bin, ["usage", "--json"], { cwd: os.homedir(), env, timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 256 * 1024 }, (error, stdout) => {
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
