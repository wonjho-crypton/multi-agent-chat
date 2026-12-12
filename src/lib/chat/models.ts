import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ChatTargetModel } from "./types.ts";
import { t } from "./i18n/index.ts";
import { toolLaunch } from "./platform.ts";

/**
 * CLI 대상(Claude Code·Codex·Agy)의 모델·추론 강도 목록 (2차, 2026-12-09 실측).
 *
 * - claude: `--model <별칭>`, `--effort <low|medium|high|xhigh|max>`. 별칭 목록은 CLI 가 받는 값(실측: haiku·sonnet 로
 *   새 세션·이어가기 모두 실행, init 의 model 이 바뀜). 기본 모델은 ~/.claude/settings.json 의 model 만 읽는다.
 * - codex: `-m <slug>`, `-c model_reasoning_effort="<level>"`. 목록은 ~/.codex/models_cache.json(visibility=list),
 *   기본값은 ~/.codex/config.toml 의 model·model_reasoning_effort 두 키만 읽는다(다른 값은 읽지도 출력하지도 않는다).
 *   context length 는 같은 목록의 context_window × effective_context_window_percent ÷ 100 이다(둘 다 있을 때만).
 *   2026-12-10 실제 목록과 실제 세션 기록으로 확인: 500000 × 95% = 475000, 272000 × 95% = 258400 — 실행이 알려 준
 *   model_context_window 와 같다.
 * - agy: `agy models` 의 `id<TAB>이름` 줄. id 끝의 강도(-low 등)를 떼어 "계열 + 강도"로 보여 주고
 *   실행 때 `--model <계열>-<강도>` 로 합친다. 서버 메모리에 10분 캐시, 실패하면 models: [] + 이유.
 * 지어낸 목록을 넣지 않는다 — 읽지 못하면 비우고 이유를 적는다.
 */

export interface ModelList {
  models: ChatTargetModel[];
  defaultModel?: string;
  modelsNote?: string;
}

export const CLAUDE_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
const CLAUDE_ALIASES: { id: string; label: string }[] = [
  { id: "fable", label: "Fable" },
  { id: "opus", label: "Opus" },
  { id: "sonnet", label: "Sonnet" },
  { id: "haiku", label: "Haiku" },
];

function homeDir() {
  return process.env.MMC_TOOL_HOME || os.homedir();
}

/** configDir: 추가한 계정의 설정 폴더. 없으면 이 컴퓨터의 로그인이 쓰는 폴더(~/.claude)에서 읽는다. */
export function claudeModels(configDir?: string): ModelList {
  const models = CLAUDE_ALIASES.map((m) => ({ ...m, efforts: [...CLAUDE_EFFORTS] }));
  let defaultModel: string | undefined;
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(configDir ?? path.join(homeDir(), ".claude"), "settings.json"), "utf8")) as { model?: unknown };
    if (typeof raw.model === "string" && models.some((m) => m.id === raw.model)) defaultModel = raw.model;
  } catch {
    /* 설정이 없으면 기본 모델을 모른다 */
  }
  return { models, ...(defaultModel ? { defaultModel } : {}) };
}

/** config.toml 최상위(첫 [표] 앞)의 문자열 키 하나만 읽는다. */
function readTopLevelTomlString(raw: string, key: string): string | undefined {
  for (const line of raw.split(/\r?\n/)) {
    if (/^\s*\[/.test(line)) break;
    const m = line.match(new RegExp(`^\\s*${key}\\s*=\\s*"([^"]*)"\\s*(#.*)?$`));
    if (m) return m[1];
  }
  return undefined;
}

function positiveNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

/** configDir: 추가한 계정의 설정 폴더. 없으면 이 컴퓨터의 로그인이 쓰는 폴더(~/.codex)에서 읽는다. */
export function codexModels(configDir?: string): ModelList {
  const dir = configDir ?? path.join(homeDir(), ".codex");
  let cache: { models?: unknown };
  try {
    cache = JSON.parse(fs.readFileSync(path.join(dir, "models_cache.json"), "utf8")) as { models?: unknown };
  } catch (error) {
    return { models: [], modelsNote: t("models.codexRead", { reason: (error as NodeJS.ErrnoException).code ?? t("models.formatError") }) };
  }
  let configModel: string | undefined;
  let configEffort: string | undefined;
  try {
    const raw = fs.readFileSync(path.join(dir, "config.toml"), "utf8");
    configModel = readTopLevelTomlString(raw, "model");
    configEffort = readTopLevelTomlString(raw, "model_reasoning_effort");
  } catch {
    /* 설정이 없으면 기본값을 모른다 */
  }
  const list = Array.isArray(cache.models) ? cache.models : [];
  const models: ChatTargetModel[] = [];
  for (const entry of list) {
    const m = entry && typeof entry === "object" ? (entry as Record<string, unknown>) : null;
    if (!m || m.visibility !== "list" || typeof m.slug !== "string" || !m.slug) continue;
    const efforts = Array.isArray(m.supported_reasoning_levels)
      ? m.supported_reasoning_levels
          .map((l) => (l && typeof l === "object" ? (l as Record<string, unknown>).effort : undefined))
          .filter((e): e is string => typeof e === "string" && e.length > 0)
      : [];
    // 강도를 비우면 codex 는 config 의 model_reasoning_effort(있으면)를, 없으면 모델 기본값을 쓴다.
    const modelDefault = typeof m.default_reasoning_level === "string" ? m.default_reasoning_level : undefined;
    const defaultEffort = configEffort && efforts.includes(configEffort) ? configEffort : modelDefault;
    const window = positiveNumber(m.context_window);
    const percent = positiveNumber(m.effective_context_window_percent);
    const tokens = window && percent && percent <= 100 ? Math.round((window * percent) / 100) : undefined;
    models.push({
      id: m.slug,
      label: typeof m.display_name === "string" && m.display_name ? m.display_name : m.slug,
      ...(efforts.length ? { efforts } : {}),
      ...(defaultEffort ? { defaultEffort } : {}),
      ...(tokens ? { context: { tokens, source: "list" as const } } : {}),
    });
  }
  if (!models.length) return { models: [], modelsNote: t("models.codexEmpty") };
  return { models, ...(configModel && models.some((m) => m.id === configModel) ? { defaultModel: configModel } : {}) };
}

// ── agy ─────────────────────────────────────────────────────────────

const AGY_EFFORT_ORDER = ["low", "medium", "high", "xhigh", "max"];
const AGY_CACHE_MS = 10 * 60_000;
const AGY_FAIL_CACHE_MS = 60_000;

/** `agy models` 출력 → 계열 + 강도. 강도 접미와 이름의 "(강도)"가 함께 있을 때만 나눈다. */
export function parseAgyModels(stdout: string): ChatTargetModel[] {
  const families = new Map<string, { label: string; efforts: Set<string>; plain: boolean }>();
  const order: string[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const tab = line.indexOf("\t");
    if (tab <= 0) continue;
    const id = line.slice(0, tab).trim();
    const name = line.slice(tab + 1).trim();
    if (!/^[A-Za-z0-9][\w.-]*$/.test(id)) continue;
    const m = id.match(/^(.+)-(low|medium|high|xhigh|max)$/);
    const nameMatch = name.match(/^(.*?)\s*\((low|medium|high|xhigh|max)\)\s*$/i);
    if (m && nameMatch && nameMatch[2].toLowerCase() === m[2]) {
      const fam = m[1];
      if (!families.has(fam)) {
        families.set(fam, { label: nameMatch[1].trim() || fam, efforts: new Set(), plain: false });
        order.push(fam);
      }
      families.get(fam)!.efforts.add(m[2]);
    } else {
      if (!families.has(id)) {
        families.set(id, { label: name || id, efforts: new Set(), plain: true });
        order.push(id);
      } else {
        families.get(id)!.plain = true;
      }
    }
  }
  return order.map((id) => {
    const f = families.get(id)!;
    const efforts = AGY_EFFORT_ORDER.filter((e) => f.efforts.has(e));
    if (!efforts.length) return { id, label: f.label };
    // 계열 이름 자체로는 실행할 수 없다(실측 목록에 없다). 강도를 비우면 서버가 이 값을 붙인다 — 화면에 보인다.
    const defaultEffort = efforts.includes("medium") ? "medium" : efforts[0];
    return { id, label: f.label, efforts, defaultEffort };
  });
}

/** 실행할 agy --model 값. 강도가 있으면 계열-강도, 없으면 계열 그대로. */
export function agyModelArg(model: string, effort?: string): string {
  return effort ? `${model}-${effort}` : model;
}

interface AgyCache {
  at: number;
  ok: boolean;
  list: ModelList;
  inflight: Promise<ModelList> | null;
}

declare global {
   
  var __mmcChatAgyModels: AgyCache | undefined;
}

export type AgyModelsRunner = () => Promise<string>;

/** 시험용: 캐시를 비우고 실행기를 바꾼다. */
export function resetAgyModelsCache(runner?: AgyModelsRunner) {
  globalThis.__mmcChatAgyModels = undefined;
  agyRunnerOverride = runner;
}

let agyRunnerOverride: AgyModelsRunner | undefined;

export function runAgyModelsCommand(bin: string, cwd: string, env: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolve, reject) => {
    let launch: [string, string[]];
    try { launch = toolLaunch(bin, ["models"]); } catch { reject(new Error(t("run.error.windowsLauncher", { target: "agy", bin }))); return; }
    const child = execFile(...launch, { cwd, env, timeout: 20_000, maxBuffer: 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
      if (error) {
        const tail = String(stderr || "").trim().split(/\r?\n/).slice(-1)[0] ?? "";
        reject(new Error(`${error.message.split("\n")[0]}${tail ? ` (${tail.slice(0, 200)})` : ""}`));
        return;
      }
      resolve(String(stdout));
    });
    child.stdin?.end(); // stdin 을 닫는다(입력 대기 방지)
  });
}

export async function agyModels(defaultRunner: AgyModelsRunner): Promise<ModelList> {
  const now = Date.now();
  const cached = globalThis.__mmcChatAgyModels;
  if (cached && !cached.inflight && now - cached.at < (cached.ok ? AGY_CACHE_MS : AGY_FAIL_CACHE_MS)) return cached.list;
  if (cached?.inflight) return cached.inflight;
  const run = agyRunnerOverride ?? defaultRunner;
  const inflight = (async (): Promise<ModelList> => {
    try {
      const models = parseAgyModels(await run());
      const list: ModelList = models.length ? { models } : { models: [], modelsNote: t("models.agyEmpty") };
      globalThis.__mmcChatAgyModels = { at: Date.now(), ok: models.length > 0, list, inflight: null };
      return list;
    } catch (error) {
      const list: ModelList = { models: [], modelsNote: t("models.agyFailed", { reason: error instanceof Error ? error.message : String(error) }) };
      globalThis.__mmcChatAgyModels = { at: Date.now(), ok: false, list, inflight: null };
      return list;
    }
  })();
  globalThis.__mmcChatAgyModels = { at: cached?.at ?? 0, ok: cached?.ok ?? false, list: cached?.list ?? { models: [] }, inflight };
  return inflight;
}

/* ---------- Grok: `grok models` ---------- */

/**
 * `grok models` 출력 → 목록(2026-12-12 실측 grok 1.0.106):
 *   "You are logged in with grok.com.\n\nDefault model: grok-4.7\n\nAvailable models:\n  * grok-4.7 (default)"
 * "Available models:" 아래의 `* <id>` 줄만 모델로 읽는다. 읽지 못하면 빈 목록(지어내지 않는다).
 */
export function parseGrokModels(text: string): ModelList {
  const lines = text.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "").split(/\r?\n/);
  const start = lines.findIndex((line) => /^\s*available models\s*:/i.test(line));
  const models: ChatTargetModel[] = [];
  let defaultModel: string | undefined;
  if (start >= 0) {
    for (const line of lines.slice(start + 1)) {
      const m = /^\s*[*-]\s+([A-Za-z0-9._:/-]+)(\s*\(default\))?/.exec(line);
      if (!m) {
        if (line.trim()) break;
        continue;
      }
      if (!models.some((model) => model.id === m[1])) models.push({ id: m[1], label: m[1] });
      if (m[2]) defaultModel = m[1];
    }
  }
  const named = /^\s*default model\s*:\s*(\S+)/im.exec(lines.join("\n"))?.[1];
  if (!defaultModel && named && models.some((model) => model.id === named)) defaultModel = named;
  return { models, ...(defaultModel ? { defaultModel } : {}) };
}

declare global {
  var __mmcGrokModels: { at: number; ok: boolean; list: ModelList; inflight: Promise<ModelList> | null } | undefined;
}

export function grokModels(bin: string, cwd: string, env: NodeJS.ProcessEnv): Promise<ModelList> {
  const now = Date.now();
  const cached = globalThis.__mmcGrokModels;
  if (cached?.inflight) return cached.inflight;
  if (cached && now - cached.at < (cached.ok ? AGY_CACHE_MS : AGY_FAIL_CACHE_MS)) return Promise.resolve(cached.list);
  const inflight = runAgyModelsCommand(bin, cwd, env)
    .then((text) => {
      const list = parseGrokModels(text);
      const ok = list.models.length > 0;
      const result = ok ? list : { models: [], modelsNote: t("models.grokNoList") };
      globalThis.__mmcGrokModels = { at: Date.now(), ok, list: result, inflight: null };
      return result;
    })
    .catch(() => {
      const result = { models: [], modelsNote: t("models.grokNoList") };
      globalThis.__mmcGrokModels = { at: Date.now(), ok: false, list: result, inflight: null };
      return result;
    });
  globalThis.__mmcGrokModels = { at: now, ok: false, list: cached?.list ?? { models: [] }, inflight };
  return inflight;
}

/* ---------- Hermes Agent: `hermes status` ---------- */

/**
 * `hermes status` 출력에서 지금 쓰는 모델 한 줄("  Model:        <id>")만 읽는다(2026-12-12 실측). 다른 줄(연결된 서비스·작업 수)은 버린다.
 * Hermes 는 고를 수 있는 모델 목록을 명령으로 주지 않는다 — 설정에서 모델 ID 를 직접 넣으면 `-m` 으로 보낸다.
 */
export function parseHermesStatus(text: string): ModelList {
  const model = /^\s*Model:\s+(\S+)\s*$/im.exec(text.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, ""))?.[1];
  return model ? { models: [{ id: model, label: model }], defaultModel: model } : { models: [], modelsNote: t("models.hermesNoList") };
}

declare global {
  var __mmcHermesModels: { at: number; ok: boolean; list: ModelList; inflight: Promise<ModelList> | null } | undefined;
}

export function hermesModels(bin: string, cwd: string, env: NodeJS.ProcessEnv): Promise<ModelList> {
  const now = Date.now();
  const cached = globalThis.__mmcHermesModels;
  if (cached?.inflight) return cached.inflight;
  if (cached && now - cached.at < (cached.ok ? AGY_CACHE_MS : AGY_FAIL_CACHE_MS)) return Promise.resolve(cached.list);
  const inflight = new Promise<string>((resolve) => {
    let launch: [string, string[]];
    try { launch = toolLaunch(bin, ["status"]); } catch { resolve(""); return; }
    const child = execFile(...launch, { cwd, env, timeout: 20_000, maxBuffer: 1024 * 1024, windowsHide: true }, (error, stdout) => resolve(error ? "" : String(stdout)));
    child.stdin?.end();
  }).then((text) => {
    const list = parseHermesStatus(text);
    globalThis.__mmcHermesModels = { at: Date.now(), ok: list.models.length > 0, list, inflight: null };
    return list;
  });
  globalThis.__mmcHermesModels = { at: now, ok: false, list: cached?.list ?? { models: [] }, inflight };
  return inflight;
}

/* ---------- OpenClaw: `openclaw models list --json` ---------- */

/**
 * `openclaw models list --json` 의 출력(2026-12-12 실측, openclaw 2026.12.9): { count, models: [{ key: "provider/model", name, contextWindow, contextTokens?, available, tags: ["default"]? }] }.
 * key 를 그대로 `--model` 로 보낸다. available 이 false 인 모델은 뺀다. tags 에 default 가 있으면 기본 모델이다.
 */
export function parseOpenclawModels(text: string): ModelList {
  let raw: unknown;
  try { raw = JSON.parse(text.slice(Math.max(0, text.indexOf("{")))); } catch { raw = null; }
  const items = raw && typeof raw === "object" && Array.isArray((raw as { models?: unknown }).models) ? (raw as { models: unknown[] }).models : [];
  const models: ChatTargetModel[] = [];
  let defaultModel: string | undefined;
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const row = item as { key?: unknown; name?: unknown; contextWindow?: unknown; contextTokens?: unknown; available?: unknown; tags?: unknown };
    if (typeof row.key !== "string" || !row.key || row.available === false || models.some((m) => m.id === row.key)) continue;
    const tokens = [row.contextTokens, row.contextWindow].find((v): v is number => typeof v === "number" && Number.isFinite(v) && v > 0);
    models.push({ id: row.key, label: typeof row.name === "string" && row.name ? row.name : row.key, ...(tokens ? { context: { tokens, source: "list" as const } } : {}) });
    if (!defaultModel && Array.isArray(row.tags) && row.tags.includes("default")) defaultModel = row.key;
  }
  return models.length ? { models, ...(defaultModel ? { defaultModel } : {}) } : { models: [], modelsNote: t("models.openclawNoList") };
}

declare global {
  var __mmcOpenclawModels: { at: number; ok: boolean; list: ModelList; inflight: Promise<ModelList> | null } | undefined;
}

export function openclawModels(bin: string, cwd: string, env: NodeJS.ProcessEnv): Promise<ModelList> {
  const now = Date.now();
  const cached = globalThis.__mmcOpenclawModels;
  if (cached?.inflight) return cached.inflight;
  if (cached && now - cached.at < (cached.ok ? AGY_CACHE_MS : AGY_FAIL_CACHE_MS)) return Promise.resolve(cached.list);
  const inflight = new Promise<string>((resolve) => {
    let launch: [string, string[]];
    try { launch = toolLaunch(bin, ["models", "list", "--json"]); } catch { resolve(""); return; }
    const child = execFile(...launch, { cwd, env, timeout: 30_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true }, (error, stdout) => resolve(error ? "" : String(stdout)));
    child.stdin?.end();
  }).then((text) => {
    const list = parseOpenclawModels(text);
    globalThis.__mmcOpenclawModels = { at: Date.now(), ok: list.models.length > 0, list, inflight: null };
    return list;
  });
  globalThis.__mmcOpenclawModels = { at: now, ok: false, list: cached?.list ?? { models: [] }, inflight };
  return inflight;
}

/* ---------- Copilot CLI: ACP(`copilot --acp`) 로 로그인 여부와 모델 목록 ---------- */

/**
 * Copilot CLI 에는 로그인 상태나 모델 목록만 묻는 명령이 없다. 대신 Agent Client Protocol 모드로 띄워 initialize → session/new 를 보내면
 * 로그인돼 있을 때만 응답에 models(availableModels)가 온다(2026-12-12 실측 1.0.125: 로그인 전에는 models 가 없고, 로그인 뒤에는 auto).
 * 모델을 부르지 않는다(질문을 보내지 않는다). 연 세션은 바로 닫고 프로세스를 끝낸다.
 */
export interface CopilotProbe {
  /** in: 모델 목록이 왔다, out: 세션은 열렸는데 모델이 없다(로그인 안 됨), unknown: 응답을 받지 못했다. */
  state: "in" | "out" | "unknown";
  list: ModelList;
}

export function parseCopilotSession(result: unknown): CopilotProbe {
  const obj = result && typeof result === "object" ? (result as Record<string, unknown>) : null;
  if (!obj) return { state: "unknown", list: { models: [], modelsNote: t("models.copilotNoList") } };
  const models = obj.models && typeof obj.models === "object" ? (obj.models as { availableModels?: unknown; currentModelId?: unknown }) : null;
  if (!models || !Array.isArray(models.availableModels)) return { state: "out", list: { models: [], modelsNote: t("models.copilotLogin") } };
  const list: ChatTargetModel[] = [];
  for (const item of models.availableModels) {
    const id = item && typeof item === "object" ? (item as { modelId?: unknown }).modelId : undefined;
    const name = item && typeof item === "object" ? (item as { name?: unknown }).name : undefined;
    if (typeof id === "string" && id && !list.some((model) => model.id === id)) list.push({ id, label: typeof name === "string" && name ? name : id });
  }
  const current = typeof models.currentModelId === "string" && list.some((model) => model.id === models.currentModelId) ? models.currentModelId : undefined;
  return { state: "in", list: { models: list, ...(current ? { defaultModel: current } : {}) } };
}

export function runCopilotAcp(bin: string, cwd: string, env: NodeJS.ProcessEnv, timeoutMs = 20_000): Promise<unknown> {
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(...toolLaunch(bin, ["--acp", "--no-auto-update"]), { cwd, env, stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
    } catch {
      resolve(null);
      return;
    }
    let buf = "";
    let settled = false;
    const finish = (value: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child.kill("SIGTERM"); } catch { /* 이미 끝났다 */ }
      resolve(value);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    const send = (id: number, method: string, params: unknown) => child.stdin?.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    child.on("error", () => finish(null));
    child.on("close", () => finish(null));
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      buf += chunk;
      if (buf.length > 1_000_000) return finish(null);
      let at: number;
      while ((at = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, at);
        buf = buf.slice(at + 1);
        let message: { id?: unknown; result?: unknown; error?: unknown };
        try { message = JSON.parse(line); } catch { continue; }
        if (message.id === 1) {
          if (message.error) return finish(null);
          send(2, "session/new", { cwd, mcpServers: [] });
        } else if (message.id === 2) {
          const result = message.error ? null : message.result;
          const sessionId = result && typeof result === "object" ? (result as { sessionId?: unknown }).sessionId : undefined;
          if (typeof sessionId === "string") send(3, "session/close", { sessionId });
          // 닫기 응답을 잠깐 기다렸다가 끝낸다(세션 기록이 열린 채로 남지 않게).
          setTimeout(() => finish(result), 300);
        }
      }
    });
    send(1, "initialize", { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } } });
  });
}

declare global {
  var __mmcCopilotProbe: { at: number; probe: CopilotProbe; inflight: Promise<CopilotProbe> | null } | undefined;
}

/** 로그인 여부·모델 목록. 5분(실패·로그인 안 됨은 30초) 동안 다시 묻지 않는다. fresh 면 새로 묻는다. */
export function copilotProbe(bin: string, cwd: string, env: NodeJS.ProcessEnv, fresh = false): Promise<CopilotProbe> {
  const now = Date.now();
  const cached = globalThis.__mmcCopilotProbe;
  if (cached?.inflight) return cached.inflight;
  if (!fresh && cached && now - cached.at < (cached.probe.state === "in" ? 5 * 60_000 : 30_000)) return Promise.resolve(cached.probe);
  const inflight = runCopilotAcp(bin, cwd, env).then((result) => {
    const probe = result === null ? { state: "unknown" as const, list: { models: [], modelsNote: t("models.copilotNoList") } } : parseCopilotSession(result);
    globalThis.__mmcCopilotProbe = { at: Date.now(), probe, inflight: null };
    return probe;
  });
  globalThis.__mmcCopilotProbe = { at: now, probe: cached?.probe ?? { state: "unknown", list: { models: [] } }, inflight };
  return inflight;
}
