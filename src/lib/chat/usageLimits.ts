import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ChatUsageLimit } from "./types.ts";

type Obj = Record<string, unknown>;

function asObj(value: unknown): Obj | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Obj) : null;
}

function pct(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined;
  return Math.round(Math.min(value, 1000) * 10) / 10;
}

function isoFromEpochSec(value: unknown): string | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return undefined;
  return new Date(value * 1000).toISOString();
}

/** 창 길이(분) → "5h" / "7d" / "<분>m". */
export function windowFromMinutes(minutes: number): string {
  if (minutes === 300) return "5h";
  if (minutes === 10080) return "7d";
  return `${minutes}m`;
}

const CLAUDE_WINDOW: Record<string, string> = { five_hour: "5h", seven_day: "7d" };

/**
 * Claude Code `rate_limit_event` 한 줄에서 구독 한도 사용률을 읽는다.
 * 형식 근거: 2026-12-09 실제 출력 — rate_limit_info.unifiedWindows.{five_hour,seven_day}.{utilization(0~1), resetsAt(초)}.
 * utilization 이 없으면 그 창은 넣지 않는다(지어내지 않는다).
 */
export function claudeLimitsFromEvent(event: Obj): ChatUsageLimit[] {
  const info = asObj(event.rate_limit_info);
  if (!info) return [];
  const out: ChatUsageLimit[] = [];
  const windows = asObj(info.unifiedWindows);
  if (windows) {
    for (const [name, raw] of Object.entries(windows)) {
      const w = asObj(raw);
      const used = typeof w?.utilization === "number" ? pct(w.utilization * 100) : undefined;
      if (used === undefined) continue;
      const resetsAt = isoFromEpochSec(w?.resetsAt);
      out.push({ window: CLAUDE_WINDOW[name] ?? name, usedPct: used, ...(resetsAt ? { resetsAt } : {}) });
    }
    return out;
  }
  const name = typeof info.rateLimitType === "string" ? info.rateLimitType : "";
  const used = typeof info.utilization === "number" ? pct(info.utilization * 100) : undefined;
  if (name && used !== undefined) {
    const resetsAt = isoFromEpochSec(info.resetsAt);
    out.push({ window: CLAUDE_WINDOW[name] ?? name, usedPct: used, ...(resetsAt ? { resetsAt } : {}) });
  }
  return out;
}

/** 같은 실행 안에서 다시 본 값을 합친다 — 처음 본 값은 startPct 로 남기고 usedPct 는 마지막 값으로 바꾼다. */
export function mergeLimits(prev: ChatUsageLimit[] | undefined, next: ChatUsageLimit[]): ChatUsageLimit[] {
  const out = (prev ?? []).map((l) => ({ ...l }));
  for (const item of next) {
    const at = out.findIndex((l) => l.window === item.window);
    if (at < 0) {
      out.push({ ...item });
      continue;
    }
    const old = out[at];
    out[at] = { window: item.window, usedPct: item.usedPct, startPct: old.startPct ?? old.usedPct, ...(item.resetsAt ?? old.resetsAt ? { resetsAt: item.resetsAt ?? old.resetsAt } : {}) };
  }
  return out;
}

export function codexSessionsDir(): string {
  return process.env.MMC_CODEX_SESSIONS_DIR || path.join(os.homedir(), ".codex/sessions");
}

function dayDir(root: string, date: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return path.join(root, String(date.getFullYear()), p(date.getMonth() + 1), p(date.getDate()));
}

/** 세션 기록 파일(rollout-…-<threadId>.jsonl)을 찾는다. 실행한 날 앞뒤 하루를 먼저 보고, 없으면(이어가기로 옛 파일에 붙은 경우) 전체를 훑는다. */
export function findCodexRollout(threadId: string, startedAtIso: string, root = codexSessionsDir()): string | null {
  if (!/^[0-9a-zA-Z][0-9a-zA-Z-]{2,}$/.test(threadId)) return null; // 파일 이름에 넣는 값 — 경로 글자는 받지 않는다
  const suffix = `-${threadId}.jsonl`;
  const pick = (dir: string): string | null => {
    let names: string[];
    try { names = fs.readdirSync(dir); } catch { return null; }
    const hit = names.find((n) => n.startsWith("rollout-") && n.endsWith(suffix));
    return hit ? path.join(dir, hit) : null;
  };
  const started = Date.parse(startedAtIso);
  if (Number.isFinite(started)) {
    for (const offset of [0, -1, 1]) {
      const hit = pick(dayDir(root, new Date(started + offset * 86_400_000)));
      if (hit) return hit;
    }
  }
  const list = (dir: string): string[] => {
    try { return fs.readdirSync(dir).filter((n) => /^\d+$/.test(n)).sort().reverse(); } catch { return []; }
  };
  for (const y of list(root)) for (const m of list(path.join(root, y))) for (const d of list(path.join(root, y, m))) {
    const hit = pick(path.join(root, y, m, d));
    if (hit) return hit;
  }
  return null;
}

/**
 * Codex 세션 기록에서 이 실행 동안의 구독 한도 사용률을 읽는다(`codex exec --json` 출력에는 없다).
 * 형식 근거: 2026-12-09 실제 기록 — event_msg/token_count 의 payload.rate_limits.{primary,secondary}.{used_percent, window_minutes, resets_at(초)}, plan_type.
 * 같은 기록에서 이 실행의 모델(turn_context.model)과 context length 도 읽는다. context length 의 형식 근거: 2026-12-10 실제 기록 —
 * event_msg/task_started 의 payload.model_context_window, event_msg/token_count 의 payload.info.model_context_window(숫자, 토큰).
 * startedAtIso 이후 줄만 본다(이어가기는 같은 파일에 붙는다). 읽지 못하면 null — 실행 결과에는 영향을 주지 않는다.
 */
export function readCodexLimits(threadId: string, startedAtIso: string, root = codexSessionsDir()): { limits: ChatUsageLimit[]; plan?: string; model?: string; contextWindow?: number } | null {
  try {
    const file = findCodexRollout(threadId, startedAtIso, root);
    if (!file) return null;
    const since = Date.parse(startedAtIso) - 2000;
    let limits: ChatUsageLimit[] | undefined;
    let plan: string | undefined;
    let model: string | undefined;
    let contextWindow: number | undefined;
    for (const line of fs.readFileSync(file, "utf8").split("\n")) {
      const isContext = line.includes('"turn_context"');
      if (!isContext && !line.includes('"rate_limits"') && !line.includes('"model_context_window"')) continue;
      let obj: Obj | null;
      try { obj = asObj(JSON.parse(line)); } catch { continue; }
      const at = typeof obj?.timestamp === "string" ? Date.parse(obj.timestamp) : NaN;
      if (Number.isFinite(since) && Number.isFinite(at) && at < since) continue;
      // 이 실행이 실제로 쓴 모델(turn_context.model). exec 출력에는 모델 이름이 없다.
      if (obj?.type === "turn_context") {
        const m = asObj(obj.payload)?.model;
        if (typeof m === "string" && m) model = m;
        continue;
      }
      const payload = asObj(obj?.payload);
      const size = payload?.model_context_window ?? asObj(payload?.info)?.model_context_window;
      if (typeof size === "number" && Number.isFinite(size) && size > 0) contextWindow = size;
      const rate = asObj(payload?.rate_limits);
      if (!rate) continue;
      const seen: ChatUsageLimit[] = [];
      for (const key of ["primary", "secondary"]) {
        const w = asObj(rate[key]);
        const used = pct(w?.used_percent);
        const minutes = typeof w?.window_minutes === "number" && w.window_minutes > 0 ? w.window_minutes : undefined;
        if (used === undefined || minutes === undefined) continue;
        const resetsAt = isoFromEpochSec(w?.resets_at);
        seen.push({ window: windowFromMinutes(minutes), usedPct: used, ...(resetsAt ? { resetsAt } : {}) });
      }
      if (seen.length) limits = mergeLimits(limits, seen);
      if (typeof rate.plan_type === "string" && rate.plan_type) plan = rate.plan_type;
    }
    if (!limits?.length && !model && !contextWindow) return null;
    return { limits: limits ?? [], ...(plan ? { plan } : {}), ...(model ? { model } : {}), ...(contextWindow ? { contextWindow } : {}) };
  } catch {
    return null;
  }
}
