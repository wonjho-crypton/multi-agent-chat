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
    const at = out.findIndex((l) => l.window === item.window && l.group === item.group);
    if (at < 0) {
      out.push({ ...item });
      continue;
    }
    const old = out[at];
    out[at] = { ...(item.group ? { group: item.group } : {}), window: item.window, usedPct: item.usedPct, startPct: old.startPct ?? old.usedPct, ...(item.resetsAt ?? old.resetsAt ? { resetsAt: item.resetsAt ?? old.resetsAt } : {}) };
  }
  return out;
}

/** Codex 세션 기록 폴더. configDir: 추가한 계정의 설정 폴더(CODEX_HOME) — 그 계정으로 돈 실행의 기록은 그 안에 있다. */
export function codexSessionsDir(configDir?: string): string {
  if (configDir) return path.join(configDir, "sessions");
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

// ── Agy ─────────────────────────────────────────────────────────────

const AGY_WINDOW: Record<string, string> = { weekly: "7d", "5h": "5h" };

/** `agy usage --json` 의 묶음 하나: 화면에 보일 이름과, 그 묶음에 든다고 적힌 모델 이름들. */
export interface AgyQuotaGroup {
  group: string;
  models: string[];
}

/** 묶음 이름을 짧게: "Gemini Models" → "Gemini", "Claude and GPT models" → "Claude · GPT". */
export function agyGroupLabel(name: string): string {
  return name.replace(/\s+models?\s*$/i, "").replace(/\s+and\s+/gi, " · ").trim().slice(0, 40);
}

/**
 * `agy usage --json` 의 출력에서 남은 한도를 읽는다. 모델을 부르지 않는 명령이다.
 * 형식 근거: 2026-12-11 실제 출력 — command.data.groups[] { name, description("Models within this group: A, B"),
 * buckets[] { id, window("weekly" | "5h"), remaining_fraction(0~1), reset_time?(ISO) } }.
 * 읽는 것은 이 값들뿐이다. remaining_fraction 이 없는 칸은 넣지 않는다(지어내지 않는다). 형식이 다르면 null.
 */
export function parseAgyUsage(stdout: string): { limits: ChatUsageLimit[]; groups: AgyQuotaGroup[] } | null {
  let root: Obj | null;
  try { root = asObj(JSON.parse(stdout)); } catch { return null; }
  const data = asObj(asObj(root?.command)?.data);
  if (!data || !Array.isArray(data.groups)) return null;
  const limits: ChatUsageLimit[] = [];
  const groups: AgyQuotaGroup[] = [];
  for (const raw of data.groups) {
    const g = asObj(raw);
    const name = typeof g?.name === "string" ? agyGroupLabel(g.name) : "";
    // 묶음 이름은 화면에 그대로 나간다 — 계정 정보처럼 보이는 이름("@")은 쓰지 않는다.
    if (!g || !name || name.includes("@") || !Array.isArray(g.buckets)) continue;
    const listed = typeof g.description === "string" ? /:\s*(.+)$/.exec(g.description)?.[1] ?? "" : "";
    groups.push({ group: name, models: listed.split(",").map((item) => item.trim()).filter(Boolean) });
    for (const item of g.buckets) {
      const b = asObj(item);
      const left = b?.remaining_fraction;
      if (typeof left !== "number" || !Number.isFinite(left) || left < 0 || left > 1) continue;
      const window = typeof b?.window === "string" ? AGY_WINDOW[b.window] ?? b.window.slice(0, 20) : "";
      if (!window) continue;
      const reset = typeof b?.reset_time === "string" ? Date.parse(b.reset_time) : NaN;
      limits.push({ group: name, window, usedPct: Math.round((1 - left) * 1000) / 10, ...(Number.isFinite(reset) ? { resetsAt: new Date(reset).toISOString() } : {}) });
    }
  }
  return limits.length ? { limits, groups } : null;
}

const plain = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, "");

/**
 * 실행한 모델이 드는 묶음의 한도만 고른다(모델 id "gemini-4-neon-high" ↔ 묶음에 적힌 이름 "Gemini 4 Neon").
 * 모델을 모르거나 어느 묶음에도 없으면 전부 돌려준다.
 */
export function agyLimitsForModel(limits: readonly ChatUsageLimit[], groups: readonly AgyQuotaGroup[], model: string | null | undefined): ChatUsageLimit[] {
  const id = model ? plain(model) : "";
  const mine = id ? groups.filter((g) => g.models.some((name) => plain(name) && id.startsWith(plain(name)))).map((g) => g.group) : [];
  return mine.length ? limits.filter((limit) => mine.includes(limit.group ?? "")) : [...limits];
}

/** 창의 길이(ms). "5h"·"7d"·"<분>m". 모르는 이름은 null. */
export function windowMs(window: string): number | null {
  if (window === "5h") return 5 * 3_600_000;
  if (window === "7d") return 7 * 86_400_000;
  const m = /^(\d+)m$/.exec(window);
  return m ? Number(m[1]) * 60_000 : null;
}

/**
 * 저장해 둔 값이 지금도 "남은 양"으로 읽히는가: 초기화 시각이 지났으면 아니다.
 * 초기화 시각을 모르는 값은 읽은 지 그 창의 길이가 지나면 아니다(길이도 모르면 하루).
 */
export function quotaStillValid(entry: { window: string; resetsAt?: string; at: string }, now: number): boolean {
  if (entry.resetsAt) {
    const reset = Date.parse(entry.resetsAt);
    if (Number.isFinite(reset)) return reset > now;
  }
  const at = Date.parse(entry.at);
  if (!Number.isFinite(at)) return false;
  return now - at < (windowMs(entry.window) ?? 86_400_000);
}
