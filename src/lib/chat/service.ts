import { beginTeam, finishTeam, recoverAgent, teamPrompt } from "./teamRelay.ts";
import os from "node:os";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { AttachmentError, getStoredAttachment, resolveAttachmentIds, saveUpload, uploadDir, type StoredAttachment } from "./attachments.ts";
import { prepareCarry, type CarryRun } from "./carryOver.ts";
import {
  appendEvent,
  chatDb,
  getConversation,
  getMeetingPlan,
  getRun,
  getTargetSession,
  getTurn,
  lastEventId,
  listConversationRows,
  listRunningMeetingIds,
  listRunningRuns,
  listRuns,
  listTurns,
  nowIso,
  patchRun,
  publicRun,
  readEventsAfter,
  readTx,
  rowToRun,
  rowToTurn,
  saveMeetingPlan,
  saveTargetSession,
  touchConversation,
  tx,
  type Row,
  type RunRow,
} from "./db.ts";
import {
  FACILITATOR_SEAT_ID,
  afterAutoConclude,
  afterFacilitatorStep,
  afterStep,
  buildMeetingPrompt,
  buildPipelinePrompt,
  decisionLine,
  orderParallel,
  parseFacilitatorDecision,
  passedSeatIds,
  publicMeeting,
  seatOf,
  settleSteps,
  type MeetingStep,
  type StoredMeeting,
  type TranscriptEntry,
} from "./meetingPlan.ts";
import { reportedContexts, withModelContext } from "./modelContext.ts";
import { agyModels, claudeModels, codexModels, copilotProbe, grokModels, hermesModels, openclawModels, runAgyModelsCommand, type ModelList } from "./models.ts";
import { accountDir, accountName, selectedAccount } from "./accounts.ts";
import {
  catchUp,
  cliBinPath,
  cliEnv,
  defaultChatCwd,
  ensureTicker,
  getSummarizer,
  markPreparing,
  notifyConversation,
  registerTickHook,
  runFiles,
  spawnCli,
  spawnCwdFor,
  startLocalRun,
  stopRun,
  waitForConversationEvent,
} from "./runner.ts";
import type { CliTarget } from "./cliStream.ts";
import { inventory, verifiedStepOutputs, MAX_RUN_FILES, listWorkFiles, openWorkFile, workFileBaseline, workFileMime } from "./workFiles.ts";
import { buildLocalMessages, localModels } from "./localTool.ts";
import { workRoot } from "./paths.ts";
import type { LocalModelList } from "./openaiCompat.ts";
import { buildServiceMaterials, type ServiceMaterial } from "./serviceFiles.ts";
import { applyToolSettings, findService, readSettings, resolveServices, serviceConfig, serviceDisabled, missingServiceReason, settleModelMode, SettingsError, toolDisabled, type ResolvedService } from "./settings.ts";
import {
  CHAT_LIMITS,
  CHAT_TOOL_IDS,
  CHAT_TOOL_LABEL,
  isServiceId,
  isTargetId,
  isToolId,
  selectionKey,
  shortModelName,
  targetLabel,
  type ChatAttachment,
  type ChatConversationSummary,
  type ChatEventsResponse,
  type ChatRun,
  type ChatRunMeta,
  type ChatSnapshot,
  type ChatTargetId,
  type ChatTargetInfo,
  type ChatTargetSelection,
  type ChatToolId,
  type ChatTurn,
  type ConversationFilesResponse,
  type SendTurnResponse,
} from "./types.ts";
import { isMessage, t } from "./i18n/index.ts";

/**
 * 라우트가 부르는 함수들.
 * 오류는 ChatError(status, body) 로 던지고 라우트가 그대로 응답한다.
 */

export class ChatError extends Error {
  status: number;
  body: Record<string, unknown>;
  constructor(status: number, message: string, extra: Record<string, unknown> = {}) {
    super(message);
    this.status = status;
    this.body = { error: message, ...extra };
  }
}

export function toHttpError(error: unknown): { status: number; body: Record<string, unknown> } {
  if (error instanceof ChatError) return { status: error.status, body: error.body };
  if (error instanceof AttachmentError) return { status: error.status, body: { error: error.message } };
  if (error instanceof SettingsError) return { status: error.status, body: { error: error.message } };
  return { status: 500, body: { error: error instanceof Error ? error.message : String(error) } };
}

const MAX_EVENT_WAIT_SEC = 20;

export function validId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 200 && !/[\r\n\0/\\]/.test(value);
}

// ── 대상 ─────────────────────────────────────────────────────────────

/** 목록 화면이 `agy models`(수 초, 네트워크)를 기다리다 칩이 늦게 뜨지 않게 하는 한도. 전송 검증은 끝까지 기다린다. */
const AGY_MODELS_LIST_WAIT_MS = 1200;
export const agyModelsLoadingNote = () => t("models.agyLoading");
/** 실행 파일을 찾지 못한 도구에 붙는 이유. 화면에 그대로 보인다. */
export const notInstalled = () => t("tool.notInstalled");

/** 목록 화면이 서비스의 모델 목록을 기다리는 한도. 늦으면 기본 모델만 먼저 보인다. */
const LOCAL_MODELS_LIST_WAIT_MS = 1500;
export const localModelsLoadingNote = () => t("models.loading");

/** 서비스 하나를 서버에서 읽은 그대로의 정보(숨김·직접 넣은 모델을 얹기 전). */
export async function detectService(service: ResolvedService, opts: { quick?: boolean } = {}): Promise<ChatTargetInfo> {
  const { id, name: label } = service;
  const config = serviceConfig(service);
  const pending = localModels(id, config);
  let list: LocalModelList;
  if (opts.quick) {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<LocalModelList>((resolve) => {
      timer = setTimeout(() => resolve({ models: config.model ? [{ id: config.model, label: config.model }] : [], ...(config.model ? { defaultModel: config.model } : {}), modelsNote: localModelsLoadingNote() }), LOCAL_MODELS_LIST_WAIT_MS);
    });
    list = await Promise.race([pending, late]);
    clearTimeout(timer);
  } else list = await pending;
  // 새로 추가한 서비스: 목록을 처음 제대로 읽었을 때 모델을 보이는 방식을 정해 저장한다.
  if (service.modelMode === "auto" && !list.modelsNote) {
    try {
      settleModelMode(id, list.models.length);
    } catch (error) {
      console.error("[chat] 모델 보이는 방식을 저장하지 못했습니다", id, error);
    }
  }
  // 목록도 못 읽고 기본 모델·직접 넣은 모델도 없으면 보낼 모델을 정할 수 없다.
  if (list.models.length === 0 && service.addedModels.length === 0 && list.modelsNote && !isMessage(list.modelsNote, "models.loading")) {
    // 목록을 주지 않는 서버는 모델 ID 를 직접 넣으면 쓸 수 있다 — 그 한 줄만 보인다.
    return { id, label, available: false, reason: isMessage(list.modelsNote, "service.noModelList") ? t("service.noModelList") : isMessage(list.modelsNote, "service.needKey") ? t("service.needKey") : t("service.noDefaultModel", { note: list.modelsNote }) };
  }
  return {
    id,
    label,
    available: true,
    requiresModel: true,
    models: list.models,
    ...(list.defaultModel ? { defaultModel: list.defaultModel } : {}),
    ...(list.modelsNote ? { modelsNote: list.modelsNote } : {}),
  };
}

/** 도구에서 읽은 그대로의 정보(설정을 얹기 전). 설정 화면이 설치 상태를 보일 때 쓴다. */
export async function detectTarget(id: ChatToolId, opts: { quick?: boolean } = {}): Promise<ChatTargetInfo> {
  const label = CHAT_TOOL_LABEL[id];
  const bin = cliBinPath(id);
  if (!bin) return { id, label, available: false, reason: notInstalled() };
  let list: ModelList;
  // 모델 목록과 기본 모델은 쓰는 계정의 설정 폴더에서 읽는다.
  const account = selectedAccount(id);
  const configDir = account ? accountDir(id, account) : undefined;
  if (id === "claude") list = claudeModels(configDir);
  else if (id === "codex") list = codexModels(configDir);
  else if (id === "grok") list = await grokModels(bin, spawnCwdFor("grok", defaultChatCwd()), cliEnv());
  // Copilot CLI 는 모델 목록을 명령으로 주지 않는다 — ACP 세션을 열어 받은 목록을 쓴다(로그인돼 있을 때만 온다). 설정에서 모델 ID 를 더 넣을 수 있다.
  else if (id === "copilot") list = (await copilotProbe(bin, os.tmpdir(), cliEnv())).list;
  else if (id === "hermes") list = await hermesModels(bin, spawnCwdFor("hermes", defaultChatCwd()), cliEnv());
  // OpenClaw: `openclaw models list --json` 에 나온 모델(OpenClaw 에 연결해 둔 것)을 고를 수 있다. 읽지 못하면 기본 모델로 보내고, 설정에서 "provider/model" ID 를 넣을 수 있다.
  else if (id === "openclaw") list = await openclawModels(bin, spawnCwdFor("openclaw", defaultChatCwd()), cliEnv());
  else {
    const pending = agyModels(() => runAgyModelsCommand(bin, spawnCwdFor("agy", defaultChatCwd()), cliEnv()));
    if (opts.quick) {
      let timer: NodeJS.Timeout | undefined;
      const late = new Promise<ModelList>((resolve) => { timer = setTimeout(() => resolve({ models: [], modelsNote: agyModelsLoadingNote() }), AGY_MODELS_LIST_WAIT_MS); });
      list = await Promise.race([pending, late]);
      clearTimeout(timer);
    } else list = await pending;
  }
  return {
    id,
    label,
    available: true,
    models: list.models,
    ...(list.defaultModel ? { defaultModel: list.defaultModel } : {}),
    ...(list.modelsNote ? { modelsNote: list.modelsNote } : {}),
  };
}

/** 서비스 정보에 그 서비스의 설정(숨김·직접 넣은 모델·기본 모델)을 얹는다. 직접 넣은 모델만 있어도 보낼 수 있다. */
export async function serviceTargetInfo(service: ResolvedService, opts: { quick?: boolean } = {}): Promise<ChatTargetInfo> {
  const settled = applyToolSettings(await detectService(service, opts), service);
  const info = settled.available && !settled.defaultModel && settled.models?.[0] ? { ...settled, defaultModel: settled.models[0].id } : settled;
  return withModelContext(info, service.modelContext, reportedContexts(service.id));
}

/** 대상의 화면 이름. 서비스는 지금 설정의 이름, 지워졌으면 기본 글. */
export function currentTargetLabel(id: ChatTargetId): string {
  if (isToolId(id)) return CHAT_TOOL_LABEL[id];
  let name: string | undefined;
  try {
    name = findService(id)?.name;
  } catch {
    /* 설정을 읽지 못하면 기본 글 */
  }
  return targetLabel(id, name ? { [id]: name } : undefined);
}

/** 설정을 얹은 정보. 설정에서 끈 도구·서비스, 지운 서비스는 쓸 수 없는 것으로 돌려준다. */
export async function targetInfo(id: ChatTargetId, opts: { quick?: boolean } = {}): Promise<ChatTargetInfo> {
  if (isToolId(id)) {
    const tool = readSettings().tools[id];
    if (!tool.enabled) return { id, label: CHAT_TOOL_LABEL[id], available: false, reason: toolDisabled() };
    return withModelContext(applyToolSettings(await detectTarget(id, opts), tool), tool.modelContext, reportedContexts(id));
  }
  const service = findService(id);
  if (!service) return { id, label: targetLabel(id), available: false, reason: missingServiceReason(id) };
  if (!service.enabled) return { id, label: service.name, available: false, reason: serviceDisabled() };
  return serviceTargetInfo(service, opts);
}

/** 고르는 곳에 보일 대상: 켜 둔 도구 가운데 이 컴퓨터에 설치된 것, 그 뒤에 켜 둔 서비스(설정의 순서). */
export async function listTargets(): Promise<ChatTargetInfo[]> {
  const settings = readSettings();
  // 설치되지 않은 도구는 고르는 곳에 "설치 안 됨" 칩으로 늘어놓지 않는다 — 설정 화면에만 남는다.
  // 설치돼 있지만 지금 쓸 수 없는 도구(로그인 풀림 등)는 흐린 칩으로 남아 이유를 칩에 보인다.
  const tools = CHAT_TOOL_IDS.filter((id) => settings.tools[id].enabled && cliBinPath(id) !== null).map((id) => targetInfo(id, { quick: true }));
  const services = resolveServices(settings).filter((service) => service.enabled).map((service) => serviceTargetInfo(service, { quick: true }));
  return Promise.all([...tools, ...services]);
}

/** 새 대화에서 처음 골라져 있을 대상(설정). 끈 도구·서비스, 지운 서비스는 뺀다. */
export function defaultTargets(): ChatTargetId[] {
  const settings = readSettings();
  const services = new Set(resolveServices(settings).filter((service) => service.enabled).map((service) => service.id as string));
  return settings.defaultTargets.filter((id) => (isToolId(id) ? settings.tools[id].enabled : services.has(id)));
}

// ── 대화 ─────────────────────────────────────────────────────────────

export function listConversations(limit = 50): ChatConversationSummary[] {
  const n = Number.isFinite(limit) ? Math.min(200, Math.max(1, Math.floor(limit))) : 50;
  return listConversationRows(chatDb(), n);
}

function cleanTitle(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const one = value.replace(/\s+/g, " ").trim();
  return one ? one.slice(0, 120) : null;
}

export function createConversation(input: { title?: unknown } = {}): ChatConversationSummary {
  if (input.title !== undefined && input.title !== null && typeof input.title !== "string") throw new ChatError(400, t("error.titleFormat"));
  const id = randomUUID();
  const now = nowIso();
  return tx((db) => {
    db.prepare(`INSERT INTO chat_conversations (id, title, created_at, updated_at, archived) VALUES (?, ?, ?, ?, 0)`).run(id, cleanTitle(input.title) ?? t("conversation.new"), now, now);
    return getConversation(db, id)!;
  });
}

export function updateConversation(id: string, input: { title?: unknown; archived?: unknown; pinned?: unknown }): ChatConversationSummary {
  if (input.title !== undefined && !cleanTitle(input.title)) throw new ChatError(400, t("error.titleMissing"));
  if (input.archived !== undefined && typeof input.archived !== "boolean") throw new ChatError(400, t("error.archivedBool"));
  if (input.pinned !== undefined && typeof input.pinned !== "boolean") throw new ChatError(400, t("error.pinnedBool"));
  return tx((db) => {
    if (!getConversation(db, id)) throw new ChatError(404, t("error.conversationMissing"));
    if (input.title !== undefined) db.prepare(`UPDATE chat_conversations SET title = ? WHERE id = ?`).run(cleanTitle(input.title)!, id);
    if (input.archived !== undefined) db.prepare(`UPDATE chat_conversations SET archived = ? WHERE id = ?`).run(input.archived ? 1 : 0, id);
    if (input.pinned !== undefined) db.prepare(`UPDATE chat_conversations SET pinned = ? WHERE id = ?`).run(input.pinned ? 1 : 0, id);
    // 즐겨찾기만 바꿨으면 "마지막으로 바뀐 때"를 건드리지 않는다(목록 순서가 흔들리지 않게).
    if (input.title !== undefined || input.archived !== undefined) touchConversation(db, id);
    return getConversation(db, id)!;
  });
}

/** 회의·단계 진행 대화 하나의 작업 폴더. 회의를 만들 때와 지울 때, 자료를 내려받을 때 같은 규칙으로 셈한다. */
export function meetingWorkDir(conversationId: string): string {
  return path.join(workRoot(), conversationId.slice(0, 8));
}

/**
 * 대화(회의 포함)를 지운다. 진행 중이면 거절한다 — 먼저 멈춰야 한다.
 * 지우는 것: 이 대화의 DB 행 전부(질문·답·이벤트·도구별 세션 기록), 이 대화의 질문에만 붙은 올린 파일, 답마다 남긴 출력 파일, 단계 진행의 작업 폴더.
 * 지우지 않는 것: 다른 대화의 질문에도 붙은 파일, 각 명령줄 도구가 자기 쪽에 따로 남긴 세션 기록,
 *   회의의 작업 폴더에 있는 자료(대화를 정리하다가 만든 엑셀·PPT 가 함께 사라지지 않게 — 비어 있으면 폴더만 치운다).
 */
export async function deleteConversation(id: string): Promise<{ deleted: true }> {
  await catchUp(id);
  const removed = tx((db) => {
    if (!getConversation(db, id)) throw new ChatError(404, t("error.conversationMissing"));
    const plan = getMeetingPlan(db, id);
    if (listRunningRuns(db, id).length || plan?.state === "running") throw new ChatError(409, t("error.deleteRunning"));
    const runIds = (db.prepare(`SELECT id FROM chat_runs WHERE conversation_id = ?`).all(id) as Row[]).map((row) => String(row.id));
    const attachedIds = (sql: string) =>
      (db.prepare(sql).all(id) as Row[]).map((row) => row.id).filter((value): value is string => typeof value === "string");
    const mine = attachedIds(`SELECT DISTINCT json_extract(j.value, '$.id') AS id FROM chat_turns t, json_each(t.attachments_json) j WHERE t.conversation_id = ?`);
    const others = new Set(attachedIds(`SELECT DISTINCT json_extract(j.value, '$.id') AS id FROM chat_turns t, json_each(t.attachments_json) j WHERE t.conversation_id <> ?`));
    const files: string[] = [];
    for (const attachmentId of mine) {
      if (others.has(attachmentId)) continue;
      const stored = getStoredAttachment(db, attachmentId);
      if (stored) files.push(stored.path);
      db.prepare(`DELETE FROM chat_attachments WHERE id = ?`).run(attachmentId);
    }
    // 작업 폴더는 이 대화만 쓰는 폴더일 때만 손댄다(앞 8자가 같은 다른 대화가 있으면 둔다).
    const ownWorkDir = meetingWorkDir(id);
    const shared = db.prepare(`SELECT 1 FROM chat_conversations WHERE id <> ? AND substr(id, 1, 8) = ? LIMIT 1`).get(id, id.slice(0, 8));
    const workDir = plan?.workDir && path.resolve(plan.workDir) === path.resolve(ownWorkDir) && !shared ? ownWorkDir : null;
    for (const table of ["chat_events", "chat_runs", "chat_target_sessions", "chat_turns"]) db.prepare(`DELETE FROM ${table} WHERE conversation_id = ?`).run(id);
    db.prepare(`DELETE FROM chat_conversations WHERE id = ?`).run(id);
    return { runIds, files, workDir, pipeline: plan?.mode === "pipeline" };
  });
  // 파일은 DB 가 정리된 뒤에 지운다. 지우지 못한 파일이 남아도 대화는 이미 지워진 것이다.
  const drop = (file: string, recursive = false) => {
    try { fs.rmSync(file, { force: true, recursive }); } catch { /* 남은 파일은 데이터 폴더에서 직접 지울 수 있다 */ }
  };
  for (const file of removed.files) drop(file);
  for (const runId of removed.runIds) for (const file of Object.values(runFiles(runId))) drop(file);
  if (removed.workDir) {
    if (removed.pipeline) drop(removed.workDir, true);
    else try { fs.rmdirSync(removed.workDir); } catch { /* 자료가 있거나 폴더가 없다 */ }
  }
  notifyConversation(id);
  return { deleted: true };
}

export async function getSnapshot(id: string): Promise<ChatSnapshot> {
  await catchUp(id);
  const snap = readTx((db) => {
    const conversation = getConversation(db, id);
    if (!conversation) return null;
    const plan = getMeetingPlan(db, id);
    return {
      conversation,
      turns: listTurns(db, id),
      runs: listRuns(db, id).map(publicRun),
      ...(plan ? { meeting: publicMeeting(plan) } : {}),
      lastEventId: lastEventId(db, id),
    };
  });
  if (!snap) throw new ChatError(404, t("error.conversationMissing"));
  if (snap.conversation.running) ensureTicker();
  return snap;
}

// ── 전송 ─────────────────────────────────────────────────────────────

export function findCreatingEventId(db: ReturnType<typeof chatDb>, relatedId: string, type: string): number {
  const row = db.prepare(`SELECT id FROM chat_events WHERE run_id = ? AND type = ? ORDER BY id LIMIT 1`).get(relatedId, type) as Row | undefined;
  return Number(row?.id ?? 0) || 0;
}

/** 모양만 본다. 목록에 있는 값인지는 assertAvailable 이 대상 정보로 확인한다. */
export function parseSelection(value: unknown): ChatTargetSelection {
  const raw = value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  if (!raw || !isTargetId(raw.id)) throw new ChatError(400, t("error.targetAgain"));
  const out: ChatTargetSelection = { id: raw.id };
  for (const key of ["model", "effort"] as const) {
    const v = raw[key];
    if (v === undefined || v === null || v === "") continue;
    if (typeof v !== "string" || v.length > 200) throw new ChatError(400, t("error.keyFormat", { key }), { target: raw.id });
    out[key] = v;
  }
  return out;
}

/**
 * 고른 모델·강도가 대상 정보의 목록에 있는지 확인하고, 실제로 실행할 강도를 돌려준다.
 * agy 는 계열 id 만으로 실행할 수 없어(실측 목록에 없다) 강도를 비우면 그 계열의 defaultEffort 를 쓴다 — 화면 목록에 보이는 값이다.
 */
export function validateSelection(sel: ChatTargetSelection, info: ChatTargetInfo): { effort?: string } {
  const label = info.label;
  const models = info.models ?? [];
  // 모델을 비우면 기본 모델로 보내는 도구는 그 모델을 기준으로 강도를 확인한다.
  const pickedId = sel.model ?? (info.requiresModel ? info.defaultModel : undefined);
  const model = pickedId ? models.find((m) => m.id === pickedId) : undefined;
  if (sel.model && !model) {
    const why = models.length ? t("error.modelNotListed") : `${t("error.modelListUnknown")}${info.modelsNote ? ` (${info.modelsNote})` : ""}`;
    throw new ChatError(400, `${label}: ${why}.`, { target: sel.id });
  }
  if (!sel.effort && info.defaultEffort) {
    // 설정의 기본 생각 수준. 보낼 모델이 받는 값일 때만 쓴다.
    const base = model ?? models.find((m) => m.id === info.defaultModel);
    if (base?.efforts?.includes(info.defaultEffort) && (sel.id !== "agy" || model)) sel = { ...sel, effort: info.defaultEffort };
  }
  if (sel.id === "agy") {
    if (sel.effort && !model) throw new ChatError(400, t("error.agyEffortNeedsModel"), { target: sel.id });
    if (model?.efforts?.length) {
      const effort = sel.effort ?? model.defaultEffort;
      if (!effort || !model.efforts.includes(effort)) throw new ChatError(400, t("error.effortNotForModel", { label, model: model.label }), { target: sel.id });
      return { effort };
    }
    if (sel.effort) throw new ChatError(400, t("error.modelNoEffort", { label, model: model?.label ?? sel.model ?? "" }), { target: sel.id });
    return {};
  }
  if (!sel.effort) return {};
  const base = model ?? models.find((m) => m.id === info.defaultModel);
  const allowed = base ? base.efforts ?? [] : [...new Set(models.flatMap((m) => m.efforts ?? []))];
  if (!allowed.includes(sel.effort)) throw new ChatError(400, t("error.effortInvalid", { label }), { target: sel.id });
  return { effort: sel.effort };
}

export function parseClientRequestId(value: unknown): string {
  if (!validId(value)) throw new ChatError(400, t("error.requestIdNeeded"));
  return value;
}

/** 고른 자리마다(서비스는 모델마다) 쓸 수 있는지 확인한 정보. 열쇠는 selectionKey. */
async function assertAvailable(targets: ChatTargetSelection[]): Promise<Map<string, ChatTargetInfo & { effort?: string }>> {
  const infos = new Map<string, ChatTargetInfo & { effort?: string }>();
  for (const target of targets) {
    const info = await targetInfo(target.id);
    if (!info.available) throw new ChatError(400, `${info.label}: ${info.reason ?? t("target.unavailableNow")}`, { target: target.id });
    infos.set(selectionKey(target), { ...info, ...validateSelection(target, info) });
  }
  return infos;
}

/**
 * 실행이 그 자리의 것인지. 서비스는 모델까지 같아야 같은 자리다(모델을 비워 보낸 선택은 그 서비스의 기본 모델로 도는 실행과 같다).
 * defaultModel: 그 서비스가 모델을 비웠을 때 쓰는 모델.
 */
function runMatches(run: { target: ChatTargetId; model?: string | null }, selection: ChatTargetSelection, defaultModel?: string): boolean {
  if (run.target !== selection.id) return false;
  if (!isServiceId(selection.id)) return true;
  return (run.model ?? "") === (selection.model ?? defaultModel ?? "");
}

function busyTargets(db: ReturnType<typeof chatDb>, conversationId: string, selections: ChatTargetSelection[], infos?: Map<string, ChatTargetInfo>): ChatTargetId[] {
  const running = listRunningRuns(db, conversationId);
  const busy = new Set(running.filter((r) => selections.some((sel) => runMatches(r, sel, infos?.get(selectionKey(sel))?.defaultModel))).map((r) => r.target));
  return [...busy];
}

/** 앞 대화 머리말의 이름: 같은 서비스의 여러 모델과 주고받았으면 모델의 짧은 이름을 붙여 가른다. */
function runCarryLabel(label: string, run: { target: ChatTargetId; model?: string | null }, several: boolean): string {
  return several && isServiceId(run.target) && run.model ? `${label} · ${shortModelName(run.model)}` : label;
}

function hasUnseen(db: ReturnType<typeof chatDb>, conversationId: string, turnSeq: number, target: ChatTargetId, synthesis: boolean): boolean {
  // 빠른 판단용(상태 글 t("status.carrying")). 실제 계산은 launch 에서 carryOver 가 한다.
  const maxSeq = synthesis ? turnSeq : turnSeq - 1;
  if (maxSeq < 1) return false;
  const runs = listRuns(db, conversationId);
  const seenTurns = new Set(runs.filter((r) => r.target === target).flatMap((r) => [r.turnId, ...r.carriedTurnIds]));
  const seenRuns = new Set(runs.filter((r) => r.target === target).flatMap((r) => [r.id, ...r.carriedRunIds]));
  const turns = listTurns(db, conversationId).filter((t) => t.seq <= maxSeq);
  if (turns.some((t) => !seenTurns.has(t.id))) return true;
  const turnIds = new Set(turns.map((t) => t.id));
  return runs.some((r) => turnIds.has(r.turnId) && r.target !== target && r.status === "done" && !seenRuns.has(r.id));
}

export function insertRun(
  db: ReturnType<typeof chatDb>,
  input: { conversationId: string; turnId: string; turnSeq: number; selection: ChatTargetSelection; defaultModel?: string; effort?: string; kind: "answer" | "synthesis"; clientRequestId: string | null; meta?: ChatRunMeta; targetLabel?: string }
): RunRow {
  const id = randomUUID();
  // 고른 값만 적는다(비어 있으면 도구 기본값으로 실행한 것). 모델을 꼭 골라야 하는 도구는 실제로 보낼 모델을 적는다.
  const model = input.selection.model ?? input.defaultModel ?? null;
  const effort = input.effort ?? null;
  // 회의 발언은 앞 대화를 붙이지 않고 발언록을 요청문에 직접 넣는다.
  const statusText = !input.meta && hasUnseen(db, input.conversationId, input.turnSeq, input.selection.id, input.kind === "synthesis") ? t("status.carrying") : t("status.starting");
  db.prepare(
    `INSERT INTO chat_runs (id, conversation_id, turn_id, target, model, effort, kind, status, text, status_text, client_request_id, started_at, meta_json, target_label)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'running', '', ?, ?, ?, ?, ?)`
  ).run(
    id, input.conversationId, input.turnId, input.selection.id, model, effort, input.kind, statusText, input.clientRequestId, nowIso(), input.meta ? JSON.stringify(input.meta) : null,
    // 서비스로 보내는 실행에는 그때의 서비스 이름을 남긴다 — 서비스를 지운 뒤에도 이 이름으로 읽힌다.
    isServiceId(input.selection.id) ? input.targetLabel ?? null : null
  );
  return getRun(db, id)!;
}

export function firstLineTitle(text: string, attachments: ChatAttachment[] = []): string {
  const line = text.split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? "";
  return line.slice(0, 40) || attachments[0]?.name.slice(0, 40) || t("conversation.new");
}

export async function sendTurn(conversationId: string, body: unknown): Promise<SendTurnResponse> {
  const raw = body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
  const clientRequestId = parseClientRequestId(raw.clientRequestId);

  const replay = () =>
    readTx((db) => {
      const row = db.prepare(`SELECT * FROM chat_turns WHERE client_request_id = ?`).get(clientRequestId) as Row | undefined;
      if (!row) return null;
      const turn = rowToTurn(row);
      if (turn.conversationId !== conversationId) throw new ChatError(409, t("error.requestIdOther"));
      const runs = (db.prepare(`SELECT * FROM chat_runs WHERE turn_id = ? AND kind = 'answer' ORDER BY rowid`).all(turn.id) as Row[]).map(rowToRun).map(publicRun);
      return { turn, runs, lastEventId: findCreatingEventId(db, turn.id, "turn.created") };
    });
  const existing = replay();
  if (existing) return existing;

  const text = typeof raw.text === "string" ? raw.text.trim() : "";
  if (raw.interrupt !== undefined && raw.interrupt !== null && typeof raw.interrupt !== "boolean") throw new ChatError(400, t("error.interruptBool"));
  const interrupt = raw.interrupt === true;
  const attachments = readTx((db) => resolveAttachmentIds(db, raw.attachmentIds));
  if (!text && !attachments.length) throw new ChatError(400, t("error.textMissing"));
  if (text.length > CHAT_LIMITS.maxTextChars) throw new ChatError(400, t("error.textMax", { max: CHAT_LIMITS.maxTextChars.toLocaleString() }));
  if (!Array.isArray(raw.targets) || raw.targets.length === 0) throw new ChatError(400, t("error.targetsMissing"));
  const selections: ChatTargetSelection[] = [];
  for (const entry of raw.targets) {
    const sel = parseSelection(entry);
    // 서비스는 모델마다 한 자리, 도구는 대상마다 한 자리.
    if (!selections.some((s) => selectionKey(s) === selectionKey(sel))) selections.push(sel);
  }
  if (selections.length > CHAT_LIMITS.maxTurnTargets) throw new ChatError(400, t("error.tooManyTargets", { max: CHAT_LIMITS.maxTurnTargets }));
  const conversation = readTx((db) => getConversation(db, conversationId));
  if (!conversation) throw new ChatError(404, t("error.conversationMissing"));
  if (conversation.kind === "meeting") throw new ChatError(400, t("error.meetingUseRemark"));
  // 서비스에는 글만 보낸다: 글 파일은 내용을 붙이고, 그 밖의 자료는 전하지 못했다고 답 옆에 적는다(launch).
  const infos = await assertAvailable(selections);

  if (interrupt) {
    // 중간 개입: 고른 대상 가운데 이 대화에서 실행 중인 것을 먼저 중단(부분 답 보존)하고, 그 기록이 남은 뒤 접수한다.
    // 같은 접수 번호의 재전송은 위 replay 에서 이미 돌아갔으므로 두 번 멈추지 않는다.
    const running = readTx((db) => listRunningRuns(db, conversationId)).filter((r) => selections.some((sel) => runMatches(r, sel, infos.get(selectionKey(sel))?.defaultModel)));
    for (const run of running) await stopRun(run.id, { waitExit: true });
  }

  const created = tx((db) => {
    // 가용성 확인(await) 사이에 같은 요청이 접수됐을 수 있다.
    const again = db.prepare(`SELECT id FROM chat_turns WHERE client_request_id = ?`).get(clientRequestId) as Row | undefined;
    if (again) return null;
    const conversation = getConversation(db, conversationId);
    if (!conversation) throw new ChatError(404, t("error.conversationMissing"));
    const busy = busyTargets(db, conversationId, selections, infos);
    if (busy.length) throw new ChatError(409, t("error.busyTargets", { names: busy.map(currentTargetLabel).join(", ") }), { busyTargets: busy });
    const seqRow = db.prepare(`SELECT COALESCE(MAX(seq), 0) AS seq FROM chat_turns WHERE conversation_id = ?`).get(conversationId) as Row;
    const seq = Number(seqRow.seq) + 1;
    const turnId = randomUUID();
    const createdAt = nowIso();
    db.prepare(`INSERT INTO chat_turns (id, conversation_id, seq, text, targets_json, attachments_json, client_request_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
      turnId, conversationId, seq, text, JSON.stringify(selections), JSON.stringify(attachments), clientRequestId, createdAt
    );
    const runs = selections.map((selection) => {
      const info = infos.get(selectionKey(selection));
      return insertRun(db, { conversationId, turnId, turnSeq: seq, selection, defaultModel: info?.requiresModel ? info.defaultModel : undefined, effort: info?.effort, kind: "answer", clientRequestId: null, targetLabel: info?.label });
    });
    if (seq === 1 && (isMessage(conversation.title, "conversation.new") || !conversation.title.trim())) {
      db.prepare(`UPDATE chat_conversations SET title = ? WHERE id = ?`).run(firstLineTitle(text, attachments), conversationId);
    }
    const turn = getTurn(db, turnId)!;
    const publicRuns = runs.map(publicRun);
    // turn.created 의 run_id 칸에는 turn id 를 넣는다(재전송 때 처음 기록 id 를 찾으려는 것).
    const eventId = appendEvent(db, conversationId, turnId, { type: "turn.created", turn, runs: publicRuns });
    touchConversation(db, conversationId);
    return { turn, runs: publicRuns, lastEventId: eventId };
  });
  if (!created) return replay()!;
  for (const run of created.runs) markPreparing(run.id, true);
  notifyConversation(conversationId);
  ensureTicker();
  for (const run of created.runs) void launch(run.id);
  return created;
}

export async function synthesizeTurn(conversationId: string, turnId: string, body: unknown): Promise<{ run: ChatRun; lastEventId: number }> {
  const raw = body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
  const clientRequestId = parseClientRequestId(raw.clientRequestId);
  const replay = () =>
    readTx((db) => {
      const row = db.prepare(`SELECT * FROM chat_runs WHERE client_request_id = ?`).get(clientRequestId) as Row | undefined;
      if (!row) return null;
      const run = rowToRun(row);
      if (run.conversationId !== conversationId || run.turnId !== turnId) throw new ChatError(409, t("error.requestIdOtherTurn"));
      return { run: publicRun(run), lastEventId: findCreatingEventId(db, run.id, "run.started") };
    });
  const existing = replay();
  if (existing) return existing;

  const selection = parseSelection(raw.target);
  const check = readTx((db) => {
    const turn = getTurn(db, turnId);
    if (!turn || turn.conversationId !== conversationId) return { error: new ChatError(404, t("error.turnMissing")) };
    if (getMeetingPlan(db, conversationId)) return { error: new ChatError(400, t("error.meetingUseConclude")) };
    const done = listRuns(db, conversationId).filter((r) => r.turnId === turnId && r.kind === "answer" && r.status === "done");
    if (done.length < 2) return { error: new ChatError(400, t("error.synthesisNeedsTwo")) };
    return { turn };
  });
  if ("error" in check) throw check.error;
  const infos = await assertAvailable([selection]);

  const created = tx((db) => {
    if (db.prepare(`SELECT id FROM chat_runs WHERE client_request_id = ?`).get(clientRequestId)) return null;
    const busy = busyTargets(db, conversationId, [selection], infos);
    if (busy.length) throw new ChatError(409, t("error.busyTargets", { names: busy.map(currentTargetLabel).join(", ") }), { busyTargets: busy });
    const info = infos.get(selectionKey(selection));
    const run = insertRun(db, { conversationId, turnId, turnSeq: check.turn.seq, selection, defaultModel: info?.requiresModel ? info.defaultModel : undefined, effort: info?.effort, kind: "synthesis", clientRequestId, targetLabel: info?.label });
    const eventId = appendEvent(db, conversationId, run.id, { type: "run.started", run: publicRun(run) });
    touchConversation(db, conversationId);
    return { run: publicRun(run), lastEventId: eventId };
  });
  if (!created) return replay()!;
  markPreparing(created.run.id, true);
  notifyConversation(conversationId);
  ensureTicker();
  void launch(created.run.id);
  return created;
}

/** 앞 대화를 준비하고 실행을 시작한다. 전송 응답(202) 뒤에 비동기로 돈다. */
function isDirectory(dir: string): boolean {
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

async function launch(runId: string): Promise<void> {
  markPreparing(runId, true);
  let conversationId: string | null = null;
  try {
    const ctx = readTx((db) => {
      const run = getRun(db, runId);
      if (!run || run.status !== "running") return null;
      const turn = getTurn(db, run.turnId)!;
      const conversation = getConversation(db, run.conversationId)!;
      const plan = getMeetingPlan(db, run.conversationId);
      const waiting = new Set(plan?.followUps?.map(q => q.seq));
      const turns = listTurns(db, run.conversationId).filter(t => !run.meta || !waiting.has(t.seq));
      // A correction may overtake a queued question. Put the active question last
      // in the prompt, without changing the order of the stored conversation.
      if (run.meta && turns.at(-1)?.id !== turn.id) {
        const index = turns.findIndex(t => t.id === turn.id);
        if (index > 0) turns.push(...turns.splice(index, 1));
      }
      const stored = new Map<string, StoredAttachment | null>();
      for (const t of turns) for (const a of t.attachments) if (!stored.has(a.id)) stored.set(a.id, getStoredAttachment(db, a.id));
      return { run, turn, conversation, turns, runs: listRuns(db, run.conversationId), stored, plan };
    });
    if (!ctx) return;
    conversationId = ctx.run.conversationId;
    const pathOf = (a: ChatAttachment) => {
      const found = ctx.stored.get(a.id);
      if (!found) throw new Error(t("error.attachmentFileMissing", { name: a.name }));
      return found.path;
    };
    // 서비스로 보낸 실행은 기록에 남은 이름으로 부른다(같은 서비스의 다른 실행에 남은 이름도 쓴다).
    const labels = new Map<ChatTargetId, string>();
    for (const r of ctx.runs) if (r.targetLabel) labels.set(r.target, r.targetLabel);
    const isLocal = isServiceId(ctx.run.target);
    // 앞 대화 붙이기에서 질문의 첨부는 "(첨부: 이름, 경로)" 한 줄씩. 서비스는 경로를 열지 못하니 이름만 적는다.
    const carryText = (turn: ChatTurn) => [turn.text, ...turn.attachments.map((a) => (isLocal ? t("prompt.attach.nameOnly", { name: a.name }) : t("prompt.attach.namePath", { name: a.name, path: pathOf(a) })))].filter(Boolean).join("\n");
    // 이 대화에서 두 모델 이상과 주고받은 서비스만 앞 대화 머리말에 모델 이름을 붙인다.
    const modelsOf = new Map<string, Set<string>>();
    for (const r of ctx.runs) if (isServiceId(r.target) && r.model) modelsOf.set(r.target, (modelsOf.get(r.target) ?? new Set()).add(r.model));
    const carryRuns: CarryRun[] = ctx.runs.map((r) => ({
      id: r.id, turnId: r.turnId, target: r.target, kind: r.kind, status: r.status, text: r.text, startedAt: r.startedAt, carriedTurnIds: r.carriedTurnIds, carriedRunIds: r.carriedRunIds,
      delivered: isServiceId(r.target) ? r.runtime.local !== undefined : r.pid !== null,
      label: runCarryLabel(r.targetLabel ?? labels.get(r.target) ?? currentTargetLabel(r.target), r, (modelsOf.get(r.target)?.size ?? 0) > 1),
      ...(r.runtime.account ? { account: r.runtime.account.id } : {}),
      ...(isServiceId(r.target) && r.model ? { model: r.model } : {}),
    }));
    // 구독 도구: 이 실행을 보낼 계정은 여기서 정해 끝까지 쓴다(도는 중에 설정을 바꿔도 이 실행은 그대로다).
    const account = isLocal ? "" : selectedAccount(ctx.run.target as CliTarget);
    const accountRecord = account ? { id: account, name: accountName(ctx.run.target as CliTarget, account) ?? account } : null;
    // 꺼 둔 서비스도 이미 접수한 실행(열려 있던 회의의 자리)은 보낸다 — 도구를 껐을 때와 같다. 지운 서비스는 보낼 곳이 없다.
    const service = isLocal ? findService(ctx.run.target) : null;
    const serviceLabel = ctx.run.targetLabel ?? service?.name ?? targetLabel(ctx.run.target);
    if (isLocal && !service) throw new Error(`${serviceLabel}: ${missingServiceReason(ctx.run.target)}.`);
    // 회의 발언: 앞 대화를 붙이는 대신 주제·참석자·발언록을 요청문에 직접 넣고, 매번 새 세션으로 보낸다.
    const meeting = ctx.run.meta && ctx.plan ? { meta: ctx.run.meta, plan: ctx.plan } : null;
    // 서비스는 파일을 열지 못한다. 글 파일은 내용을 요청문에 붙이고, 그 밖의 자료는 전하지 못했다고 적는다.
    // 일반 채팅은 이번 질문의 자료만 싣는다(앞 질문의 자료는 그때 보낸 글에 들어 있다). 회의는 매번 새 요청이라 방의 자료를 모두 싣는다(이번 글의 자료부터).
    const materialTurns = !isLocal ? [] : meeting ? [ctx.turn, ...ctx.turns.filter((t) => t.id !== ctx.turn.id).reverse()] : [ctx.turn];
    const materials = buildServiceMaterials(materialTurns.flatMap((t) => t.attachments.map((a): ServiceMaterial => ({ attachment: a, path: ctx.stored.get(a.id)?.path ?? null }))));
    const attachLine = (a: ChatAttachment) => (isLocal ? materials.lineOf(a) : t("prompt.attach.path", { path: pathOf(a) }));
    // 이번 질문의 첨부: codex 의 이미지는 --image 로, 그 외는 프롬프트 끝에 "첨부 파일: <절대경로>" 줄.
    const imagesAsArgs = ctx.run.target === "codex";
    const images = imagesAsArgs && !ctx.run.meta ? ctx.turn.attachments.filter((a) => a.kind === "image").map(pathOf) : [];
    const lines = ctx.turn.attachments.filter((a) => !(imagesAsArgs && a.kind === "image")).map(attachLine);
    const userText = [ctx.turn.text, lines.join("\n")].filter(Boolean).join("\n\n");
    let carry: { prompt: string; carry: ChatRun["carry"]; carriedTurnIds: string[]; carriedRunIds: string[] };
    if (meeting) {
      const seat = seatOf(meeting.plan, meeting.meta.seatId);
      if (!seat) throw new Error(t("error.seatMissing"));
      if (meeting.plan.workDir) {
        const workDir = meeting.plan.workDir;
        // 만들지 못해도 발언은 한다 — 폴더가 필요한 참석자가 스스로 만들거나 실패를 적는다.
        try { fs.mkdirSync(workDir, { recursive: true }); } catch { /* 위 설명 */ }
        // 지금의 폴더 모습을 적어 둔다 — 끝날 때 견주어 이 발언이 만든 자료를 가려낸다(runner.ts recordWorkFiles).
        tx((db) => {
          const cur = getRun(db, runId);
          if (cur?.status === "running") patchRun(db, runId, { runtime: { ...cur.runtime, workFiles: workFileBaseline(workDir) } });
        });
      }
      const attachLines = (t: ChatTurn) => t.attachments.map(attachLine).join("\n");
      const first = ctx.turns[0];
      const transcript: TranscriptEntry[] = [];
      const mine = meeting.meta;
      for (const t of ctx.turns) {
        if (t.id !== first.id) transcript.push({ kind: "user", text: [t.text, attachLines(t)].filter(Boolean).join("\n") });
        // 동시 차례의 발언은 끝난 순서가 아니라 자리 순서로 적는다.
        for (const r of orderParallel(ctx.runs.filter((run) => run.turnId === t.id))) {
          if (r.id === runId || r.status !== "done" || !r.meta || !r.text.trim()) continue;
          // 동시 차례: 같은 차례의 다른 답은 보지 못한다(실패 뒤 다시 도는 자리도 같다).
          if (mine.parallel && r.meta.parallel && r.meta.part === "speak" && r.meta.round === mine.round) continue;
          // 자동 회의의 간사 발언: 결정 덩어리 대신 읽을 수 있는 한 줄을 적는다.
          let text = r.text;
          if (r.meta.auto) {
            const parsed = parseFacilitatorDecision(r.text);
            text = [parsed.body, `(${decisionLine(parsed.decision)})`].filter(Boolean).join("\n");
          }
          const stepNumber = r.meta.stepNumber ?? meeting.plan.stepNumbers?.[r.id];
          transcript.push({ kind: "speech", name: r.meta.seatName, round: r.meta.round, part: r.meta.part, text, seatId: r.meta.seatId, ...(stepNumber ? { stepNumber } : {}), ...(r.meta.role ? { role: r.meta.role } : {}) });
        }
      }
      const asked = {
        plan: meeting.plan,
        seat,
        step: { seatId: mine.seatId, part: mine.part, round: mine.round, ...(mine.parallel ? { parallel: true } : {}) },
        transcript,
        topicExtra: attachLines(first),
        ...(materials.block ? { materials: materials.block } : {}),
      };
      const built = meeting.plan.mode === "pipeline"
        ? buildPipelinePrompt(asked)
        // 맡긴 작성: 만들 것과 추가 지시는 실행에 적어 둔 것을 쓴다.
        : buildMeetingPrompt({ ...asked, ...(mine.outputs || mine.note ? { write: { outputs: mine.outputs, note: mine.note } } : {}) });
      if (meeting.plan.team) {
        const inputs = ctx.turns.map(t => [t.text, attachLines(t)].filter(Boolean).join("\n")).join("\n").slice(-8000);
        built.prompt = teamPrompt(meeting.plan, ctx.runs, inputs,
          meeting.plan.workDir ? listWorkFiles(meeting.plan.workDir).files : []);
      }
      const revision = meeting.plan.revisionTurns?.includes(ctx.turn.seq);
      const previous = revision && ctx.runs.findLast(r => r.status === "interrupted" &&
        r.meta?.seatId === mine.seatId && r.meta.round === mine.round && r.meta.part === mine.part && r.meta.phase === mine.phase && r.meta.stepNumber === mine.stepNumber);
      const instruction = revision ? [
        t("prompt.revise"),
        previous && previous.text ? previous.text.slice(-1200) : "",
        ctx.turn.text,
      ].filter(Boolean).join("\n") : "";
      carry = { prompt: instruction ? built.prompt + "\n\n" + instruction : built.prompt, carry: built.carry, carriedTurnIds: [], carriedRunIds: [] };
    } else {
      carry = await prepareCarry({
        turns: ctx.turns.map((t) => ({ id: t.id, seq: t.seq, text: carryText(t) })),
        runs: carryRuns,
        target: ctx.run.target,
        currentTurnId: ctx.turn.id,
        synthesis: ctx.run.kind === "synthesis",
        excludeRunId: runId,
        account,
        ...(isLocal && ctx.run.model ? { model: ctx.run.model } : {}),
        userText,
        summarizer: getSummarizer(),
      });
      // 붙인 글 파일의 내용은 질문 뒤에 싣는다(앞 대화를 줄이는 한도와 따로 센다).
      if (materials.block) carry = { ...carry, prompt: `${carry.prompt}\n\n${materials.block}` };
    }
    const hasAttachments = ctx.turns.some((t) => t.attachments.length > 0);
    const carryPatch = { carry: carry.carry, carriedTurnIds: carry.carriedTurnIds, carriedRunIds: carry.carriedRunIds };

    if (service) {
      const label = serviceLabel;
      const config = serviceConfig(service);
      const model = ctx.run.model;
      if (!model) throw new Error(t("error.noModelToSend", { label }));
      // 회의·단계 진행은 요청문 한 건만 보낸다. 일반 채팅은 이 대화에서 이 서비스와 주고받은 것을 앞에 다시 싣는다.
      const prior = ctx.runs
        // 모델마다 따로 주고받는다 — 같은 질문에 두 모델이 답했으면 서로의 답을 자기 답으로 싣지 않는다(다른 모델의 답은 앞 대화 붙이기가 넘긴다).
        .filter((r) => r.target === ctx.run.target && (r.model ?? "") === model && r.id !== runId && !r.meta)
        .sort((a, b) => a.startedAt.localeCompare(b.startedAt))
        .map((r) => ({ status: r.status, text: r.text, prompt: r.runtime.local?.prompt }));
      const messages = meeting ? [{ role: "user" as const, content: carry.prompt }] : buildLocalMessages(prior, carry.prompt);
      const started = tx((db) => {
        const cur = getRun(db, runId);
        if (!cur || cur.status !== "running") return false;
        patchRun(db, runId, { ...carryPatch, runtime: { ...cur.runtime, local: { prompt: carry.prompt }, ...(materials.delivery ? { delivery: materials.delivery } : {}) }, statusText: t("status.waiting") });
        appendEvent(db, cur.conversationId, runId, { type: "run.started", run: publicRun(getRun(db, runId)!) });
        return true;
      });
      if (started) startLocalRun({ runId, conversationId: ctx.run.conversationId, config, model, messages, label });
      return;
    }
    const cliTarget = ctx.run.target as CliTarget; // 서비스는 위에서 끝났다

    tx((db) => {
      const cur = getRun(db, runId);
      if (!cur || cur.status !== "running") return;
      // 세션은 계정마다 따로 둔다 — 다른 계정의 세션을 이어가려 하면 도구가 그 세션을 찾지 못한다.
      const session = getTargetSession(db, cur.conversationId, cur.target, account);
      // 회의·단계 진행의 자리는 그 회의의 작업 폴더에서 돈다 — 도구가 쓸 수 있는 범위(codex 의 쓰기 샌드박스, agy 의 --add-dir)가 그 폴더가 된다.
      // 폴더가 없으면(만들지 못했으면) 보통 대화의 폴더에서 돈다.
      const roomDir = meeting?.plan.workDir && isDirectory(meeting.plan.workDir) ? meeting.plan.workDir : null;
      if (meeting?.plan.team && !roomDir) throw new Error(t("team.missing"));
      const cwd = roomDir ?? (session?.cwd || defaultChatCwd());
      if (!session?.cwd && !roomDir) saveTargetSession(db, cur.conversationId, cur.target, { cwd });
      const resume = cur.meta ? null : session?.sessionId ?? null;
      // spawn 은 동기다 — 트랜잭션 안에서 pid 를 바로 기록해, 중간에 죽어도 pid 없는 실행 중 프로세스가 남지 않게 한다.
      const pid = spawnCli({
        runId,
        target: cliTarget,
        prompt: carry.prompt,
        cwd,
        resumeSessionId: resume,
        options: {
          ...(cur.model ? { model: cur.model } : {}),
          ...(cur.effort ? { effort: cur.effort } : {}),
          ...(images.length ? { images } : {}),
          ...(hasAttachments && cur.target !== "codex" ? { addDirs: [uploadDir()] } : {}),
          ...(cur.meta ? { network: true } : {}),
        },
        account,
      });
      patchRun(db, runId, { ...carryPatch, pid, cwd, sessionId: resume, outOffset: 0, statusText: t("status.waiting"), ...(accountRecord ? { runtime: { ...cur.runtime, account: accountRecord } } : {}) });
      appendEvent(db, cur.conversationId, runId, { type: "run.started", run: publicRun(getRun(db, runId)!) });
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    tx((db) => {
      const cur = getRun(db, runId);
      if (!cur || cur.status !== "running") return;
      conversationId = cur.conversationId;
      patchRun(db, runId, { status: "error", statusText: null, errorText: message, finishedAt: nowIso() });
      appendEvent(db, cur.conversationId, runId, { type: "run.finished", run: publicRun(getRun(db, runId)!) });
      touchConversation(db, cur.conversationId);
    });
  } finally {
    markPreparing(runId, false);
    if (conversationId) notifyConversation(conversationId);
    ensureTicker();
  }
}

// ── 회의 진행 ─────────────────────────────────────────────────────────

/** 회의 상태를 저장하고 화면에 알린다(트랜잭션 안). */
export function writeMeeting(db: ReturnType<typeof chatDb>, conversationId: string, plan: StoredMeeting): number {
  saveMeetingPlan(db, conversationId, plan);
  const eventId = appendEvent(db, conversationId, null, { type: "meeting.updated", meeting: publicMeeting(plan) });
  touchConversation(db, conversationId);
  return eventId;
}

/** 끝난 실행에 진행 기록 한 줄을 더하고 화면에 알린다(트랜잭션 안). 간사의 결정을 읽지 못했을 때처럼, 그 발언을 어떻게 처리했는지 남긴다. */
function recordOnRun(db: ReturnType<typeof chatDb>, run: RunRow, text: string): void {
  const steps = [...run.steps, { at: nowIso(), text }].slice(-CHAT_LIMITS.maxSteps);
  patchRun(db, run.id, { steps });
  appendEvent(db, run.conversationId, run.id, { type: "run.finished", run: publicRun(getRun(db, run.id)!) });
}

/** Recheck a stored review without dispatching a model or writing another run. */
export function checkTeamRun(db: ReturnType<typeof chatDb>, conversationId: string, plan: StoredMeeting, run: RunRow) {
  return finishTeam(plan, run, plan.workDir ? inventory(plan.workDir) : [], (step, number, missing) => {
    if (!step.runId || (step.written?.length ?? 0) < MAX_RUN_FILES) return [];
    const source = getRun(db, step.runId);
    return source?.conversationId === conversationId ? verifiedStepOutputs(source, step, number, missing) : [];
  });
}

/**
 * 끝난(done, 답 있음) 발언 하나를 계획에 반영한다(트랜잭션 안). 진행 타이머와 "멈춤"이 같은 길로 쓴다.
 * 자동 회의의 간사 발언은 결정을 읽어 다음을 정하고, 그 밖의 발언은 차례를 넘긴다.
 */
export function applyFinishedStep(db: ReturnType<typeof chatDb>, conversationId: string, plan: StoredMeeting, step: MeetingStep, run: RunRow): StoredMeeting {
  // 그 발언을 쓰는 동안 새 글이 왔는지는 발언이 붙은 질문으로 안다(시작할 때의 마지막 질문).
  if (plan.team && plan.team.phase !== "done") {
    const next = checkTeamRun(db, conversationId, plan, run);
    if (next.state !== "error" || !next.note || ![t("team.badPlan"), t("team.missing"), t("team.badReview")].includes(next.note)) return next;
    // One correction for malformed output. A repeated failure goes to a different model.
    recordOnRun(db, run, next.note);
    if (!plan.team.correction) return { ...next, state: "running", team: { ...plan.team, correction: next.note } };
    const seat = seatOf(plan, step.seatId);
    return seat ? recoverAgent(plan, seat, next.note, run) : next;
  }
  const turns = listTurns(db, conversationId);
  const fresh = turns[turns.length - 1]?.id === run.turnId;
  if (plan.auto?.on && step.seatId === FACILITATOR_SEAT_ID && (step.part === "open" || step.part === "facilitate")) {
    const result = afterFacilitatorStep(plan, step, run.text, fresh);
    if (result.record) recordOnRun(db, run, result.record);
    return result.plan;
  }
  if (plan.auto?.on && step.part === "conclude") {
    const result = afterAutoConclude(plan, step, fresh);
    if (result.redo) recordOnRun(db, run, t("meeting.note.concludeRedo"));
    if (plan.auto.execute && !result.redo) return beginTeam(result.plan, run.text);
    return result.plan;
  }
  return afterStep(plan, step);
}

/**
 * 방어: 이번 바퀴에 끝난(done, 답 있음) 발언이 있는 자리는 계획에 "지나간 자리"로 적혀 있어야 한다 — 빠져 있으면 적는다(트랜잭션 안).
 * 계획이 끝난 발언을 놓쳤더라도(끝난 직후에 들어온 조작, 옛 버전이 남긴 계획) 같은 바퀴에 같은 자리를 다시 돌리지 않는다.
 * 바퀴 번호는 회의 안에서 다시 쓰이지 않으므로 지금 바퀴 번호의 발언만 본다. 지금 도는 발언(pending)이 없을 때 부른다.
 */
export function withFinishedSpeeches(db: ReturnType<typeof chatDb>, conversationId: string, plan: StoredMeeting): StoredMeeting {
  if (plan.team) return plan;
  let next = plan;
  for (const run of listRuns(db, conversationId)) {
    const meta = run.meta;
    if (!meta?.seatId || meta.part !== "speak" || meta.round !== plan.cursor.round) continue;
    if (run.status !== "done" || !run.text.trim()) continue;
    if (!plan.seats.some((s) => s.id === meta.seatId) || passedSeatIds(next).includes(meta.seatId)) continue;
    next = afterStep(next, { seatId: meta.seatId, part: "speak", round: meta.round });
  }
  return next;
}

/**
 * 진행 상태인 회의에서, 끝난 발언을 반영하고 다음 발언을 시작한다. 발언 중이면 아무것도 하지 않는다.
 * 진행 타이머와 회의 조작(시작·다음 바퀴·이어서)이 부른다. 여러 번 불러도 발언이 겹치지 않는다(트랜잭션 안에서 확인).
 * launch: false 면 끝난 발언을 반영하기만 하고 새 발언은 시작하지 않는다(회의 조작이 계획을 읽기 전에 쓴다 — settleMeeting).
 *
 * 차례로 도는 바퀴는 발언 하나(pending)씩, 동시에 도는 바퀴는 아직 차례가 지나지 않은 자리를 한꺼번에(pendings) 시작한다 —
 * 실행 자체는 보통 대화와 같은 경로(insertRun → launch)다. 같은 서비스에 요청이 여럿 동시에 갈 수 있다.
 * 동시 차례에서 끝난 자리는 바로 지나간 자리로 옮긴다. 실패·중단된 자리가 있으면 나머지가 끝난 뒤에 멈춘다 — "이어서"는 지나가지 않은 자리만 다시 돌린다.
 */
export function advanceMeeting(conversationId: string, options: { launch?: boolean } = {}): void {
  const launching = options.launch !== false;
  let changed = false;
  const started = tx((db): RunRow[] => {
    let plan = getMeetingPlan(db, conversationId);
    if (!plan || plan.state !== "running") return [];
    // 옛 회의에는 작업 폴더가 없다 — 다음 발언을 시작할 때 채운다(그때 함께 저장된다).
    if (!plan.workDir) plan = { ...plan, workDir: meetingWorkDir(conversationId) };
    const running = listRunningRuns(db, conversationId);
    const live = new Set(running.map((r) => r.id));
    const pipeline = plan.mode === "pipeline";
    /** 저장할 계획을 다듬는다: 빈 목록은 두지 않는다. */
    const tidy = (next: StoredMeeting): StoredMeeting => {
      if (!next.pendings?.length) delete next.pendings;
      if (!next.failed?.length) delete next.failed;
      return next;
    };
    const save = (next: StoredMeeting) => {
      writeMeeting(db, conversationId, tidy(next));
      changed = true;
    };
    // 지운 서비스의 자리: 다시 해도 보낼 곳이 없다. 실패 이유는 그 발언 칸에 남기고 회의는 다음 차례로 넘어간다.
    // 단계 진행은 넘기지 않고 멈춘다 — 빠진 단계의 결과 없이 다음 단계를 돌리지 않는다.
    const gone = (run: RunRow | null | undefined) => run?.status === "error" && !pipeline && isServiceId(run.target) && !findService(run.target);
    let dirty = false;
    if (plan.replacing?.length) {
      if (plan.replacing.some(id => live.has(id))) return [];
      const uncertain = plan.replacing.some(id => {
        const run = getRun(db, id);
        return !run || run.status !== "interrupted" || !!run.errorText;
      });
      delete plan.replacing;
      if (uncertain) {
        save({ ...plan, state: "stopped", note: t("send.checkStop") });
        return [];
      }
      dirty = true;
    }

    function recover(before: StoredMeeting, step: MeetingStep, run: RunRow | null | undefined) {
      if (!run || (!before.auto?.on && !before.team) || before.auto?.direct || before.mode === "pipeline" ||
          run.status === "running" || run.status === "interrupted") return null;
      const seat = seatOf(before, step.seatId);
      if (!seat) return null;
      const next = recoverAgent(before, seat, run.errorText || t("meeting.note.noAnswer"), run);
      recordOnRun(db, run, next.note ?? next.auto?.changes?.at(-1) ?? t("team.reassign"));
      return next;
    }
    if (plan.pending) {
      if (live.has(plan.pending.runId)) return [];
      const last = getRun(db, plan.pending.runId);
      const step = plan.pending.step;
      if (last?.status === "done" && last.text.trim()) {
        plan = applyFinishedStep(db, conversationId, plan, step, last);
        dirty = true;
      } else if (last && (plan.auto?.on || plan.team) && !plan.auto?.direct && last.status !== "interrupted") {
        const recovered = recover(plan, step, last);
        if (!recovered) { save({ ...plan, state: "error", note: t("error.seatMissing") }); return []; }
        plan = recovered;
        dirty = true;
      } else if (gone(last)) {
        plan = afterStep(plan, step);
        dirty = true;
      } else {
        // 실패·중단: 차례를 넘기지 않고 멈춘다. "이어서"는 같은 자리부터 다시 한다.
        const who = last?.meta?.seatName ?? t("meeting.seatFallback");
        const failed = last?.status !== "interrupted";
        const next: StoredMeeting = { ...plan, state: failed ? "error" : "stopped", note: failed ? `${who}: ${last?.errorText || t("meeting.note.noAnswer")}` : t(pipeline ? "meeting.note.stoppedAtStep" : "meeting.note.stoppedAtRemark", { who }) };
        delete next.pending;
        save(next);
        return [];
      }
    }

    // 동시 차례: 끝난 답을 하나씩 반영한다. 실패·중단은 적어 두고 나머지를 기다린다.
    if (plan.pendings?.length) {
      const keep: NonNullable<StoredMeeting["pendings"]> = [];
      const failed = [...(plan.failed ?? [])];
      for (const pending of plan.pendings) {
        if (live.has(pending.runId)) {
          keep.push(pending);
          continue;
        }
        const run = getRun(db, pending.runId);
        if (run?.status === "done" && run.text.trim()) plan = applyFinishedStep(db, conversationId, plan, pending.step, run);
        else if (run && plan.auto?.on && run.status !== "interrupted") plan = recover(plan, pending.step, run) ?? plan;
        else if (gone(run)) plan = afterStep(plan, pending.step);
        else failed.push({ seatId: pending.step.seatId, name: run?.meta?.seatName ?? t("meeting.seatFallback"), text: run?.errorText || t("meeting.note.noAnswer"), interrupted: run?.status === "interrupted" });
        dirty = true;
      }
      plan = { ...plan, pendings: keep, failed };
    }
    if ((plan.team || plan.state === "error") && plan.state !== "running") {
      save(plan);
      return [];
    }
    const flying = plan.pendings ?? [];
    const failed = plan.failed ?? [];
    // 동시 차례의 답이 아직 돈다(또는 이 회의가 모르는 실행이 돌고 있다): 끝날 때까지 기다린다.
    if (flying.length || running.length) {
      if (dirty) save(plan);
      return [];
    }
    if (failed.length) {
      // 차례의 답이 모두 끝났고 실패·중단된 자리가 있다: 멈춘다. 끝난 자리는 지나간 자리로 남아 "이어서" 때 다시 말하지 않는다.
      const hard = failed.filter((f) => !f.interrupted);
      const names = (hard.length ? hard : failed).map((f) => f.name).join(", ");
      const next: StoredMeeting = { ...plan, state: hard.length ? "error" : "stopped", note: hard.length ? `${names}: ${hard[0].text}` : t("meeting.note.stoppedAtRemark", { who: names }) };
      delete next.pendings;
      delete next.failed;
      save(next);
      return [];
    }

    // 방어: 이번 바퀴에 끝난 발언이 있는데 계획이 모르는 자리는 지나간 자리로 적는다 — 같은 발언을 두 번 돌리지 않는다.
    const known = withFinishedSpeeches(db, conversationId, plan);
    if (known !== plan) {
      plan = known;
      dirty = true;
    }
    let reflected = plan;
    let settled = settleSteps(plan);
    if (settled.plan.state === "done" && plan.followUps?.length) {
      const [next, ...rest] = plan.followUps;
      if (!plan.seats.some(seat => !seat.off)) {
        save({ ...plan, state: "stopped", note: t("error.noAgent") });
        return [];
      }
      reflected = {
        ...settled.plan, state: "running", rounds: plan.rounds + 1,
        cursor: { round: plan.rounds + 1, index: 0 }, passed: [],
        activeSeq: next.seq, speak: next.speak, followUps: rest.length ? rest : undefined,
      };
      delete reflected.roundPlan;
      dirty = true;
      settled = settleSteps(reflected);
    }
    plan = settled.plan;
    const steps = settled.steps;
    if (!steps.length) {
      if (plan.state !== "error") delete plan.note;
      save(plan);
      return [];
    }
    if (!launching) {
      // 반영만 한다: 다음 발언은 시작하지 않고, 그 바퀴의 방식·순서(roundPlan)도 아직 굳히지 않는다.
      if (dirty) save(reflected);
      return [];
    }
    if (steps.some((step) => !seatOf(plan!, step.seatId))) {
      save({ ...plan, state: "error", note: t("error.seatMissing") });
      return [];
    }
    const turns = listTurns(db, conversationId);
    const activeSeq = plan.activeSeq;
    const waiting = new Set(plan.followUps?.map(q => q.seq));
    const turn = activeSeq ? turns.find(t => t.seq === activeSeq) : turns.findLast(t => !waiting.has(t.seq));
    if (!turn) return [];
    const runs: RunRow[] = [];
    const pendings: NonNullable<StoredMeeting["pendings"]> = [];
    let single: StoredMeeting["pending"];
    for (const step of steps) {
      const seat = seatOf(plan, step.seatId)!;
      const meta: ChatRunMeta = {
        seatId: seat.id,
        seatName: seat.name,
        ...(plan.mode === "pipeline" ? { stepNumber: plan.seats.findIndex((entry) => entry.id === seat.id) + 1 } : {}),
        ...(seat.role ? { role: seat.role } : {}),
        ...(plan.team ? { phase: plan.team.phase,
          ...(plan.team.phase === "work" ? { stepNumber: plan.team.index + 1, role: plan.team.steps[plan.team.index].task } : {}) } : {}),
        round: step.round,
        part: step.part,
        ...(step.parallel ? { parallel: true, slot: step.slot ?? 0 } : {}),
        ...(plan.auto?.on && step.seatId === FACILITATOR_SEAT_ID && (step.part === "open" || step.part === "facilitate") ? { auto: true } : {}),
        // 맡긴 작성: 만들 것과 추가 지시를 실행에 적어 둔다(요청문과 화면이 이것을 쓴다).
        ...(step.part === "conclude" && plan.write ? { outputs: plan.write.outputs, ...(plan.write.note ? { note: plan.write.note } : {}) } : {}),
      };
      const run = insertRun(db, {
        conversationId,
        turnId: turn.id,
        turnSeq: turn.seq,
        selection: { id: seat.target, ...(seat.model ? { model: seat.model } : {}) },
        effort: seat.effort,
        kind: "answer",
        clientRequestId: null,
        meta,
        targetLabel: seat.targetLabel ?? currentTargetLabel(seat.target),
      });
      appendEvent(db, conversationId, run.id, { type: "run.started", run: publicRun(run) });
      if (step.parallel) pendings.push({ runId: run.id, step });
      else single = { runId: run.id, step };
      runs.push(run);
    }
    const next: StoredMeeting = { ...plan, ...(single ? { pending: single } : { pendings }) };
    delete next.note;
    save(next);
    return runs;
  });
  for (const run of started) markPreparing(run.id, true);
  for (const run of started) void launch(run.id);
  if (changed) notifyConversation(conversationId);
  ensureTicker();
}

/**
 * 회의 조작이 계획을 읽기 전에: 프로세스가 이미 끝난 발언을 실행 기록에 옮기고(catchUp), 그것을 계획에 반영한다. 새 발언은 시작하지 않는다.
 * 발언이 끝난 직후·진행 타이머가 돌기 전에 들어온 조작(멈춤 등)이 끝난 발언을 모른 채 계획을 고쳐 쓰지 않게 한다.
 */
export async function settleMeeting(conversationId: string): Promise<void> {
  await catchUp(conversationId);
  advanceMeeting(conversationId, { launch: false });
}

/** 진행 타이머에서: 진행 상태인 회의를 모두 살핀다. */
export function advanceMeetings(): void {
  for (const id of readTx((db) => listRunningMeetingIds(db))) {
    try {
      advanceMeeting(id);
    } catch (error) {
      console.error("[chat] 회의 진행 실패", id, error);
    }
  }
}

registerTickHook("meeting", advanceMeetings);

// ── 만든 자료 ─────────────────────────────────────────────────────────

/** 이 대화의 작업 폴더. 계획에 적힌 경로가 규칙대로 셈한 경로와 같을 때만(deleteConversation 과 같은 규칙) — 손댄 값으로 다른 폴더를 열지 않는다. */
function conversationWorkDir(id: string): { dir: string | null; plan: StoredMeeting | null } {
  const plan = readTx((db) => {
    if (!getConversation(db, id)) throw new ChatError(404, t("error.conversationMissing"));
    return getMeetingPlan(db, id);
  });
  const dir = plan?.workDir && path.resolve(plan.workDir) === path.resolve(meetingWorkDir(id)) ? path.resolve(plan.workDir) : null;
  return { dir, plan };
}

export function listConversationFiles(id: string): ConversationFilesResponse {
  const { dir, plan } = conversationWorkDir(id);
  return { ...(dir ? listWorkFiles(dir) : { files: [], more: false }), keptOnDelete: plan !== null && plan.mode !== "pipeline" };
}

/** 작업 폴더의 파일 하나를 흘려보낼 수 있게 연다. 폴더 밖이거나 없거나 숨기는 파일이면 404. 받는 쪽이 끊으면 파일도 닫힌다. */
export function openConversationFile(id: string, relative: string): { body: ReadableStream<Uint8Array>; size: number; name: string; mime: string } {
  const { dir } = conversationWorkDir(id);
  const found = dir ? openWorkFile(dir, relative) : null;
  if (!found) throw new ChatError(404, t("error.fileMissing"));
  const { fd, size, name } = found;
  const mime = workFileMime(name);
  if (size === 0) {
    fs.closeSync(fd);
    return { body: new Blob([]).stream(), size, name, mime };
  }
  // 알린 크기(Content-Length)만큼만 보낸다 — 읽는 사이에 파일이 길어져도 응답이 어긋나지 않게.
  const stream = fs.createReadStream("", { fd, start: 0, end: size - 1 });
  return { body: Readable.toWeb(stream) as ReadableStream<Uint8Array>, size, name, mime };
}

// ── 기록 읽기·중단 ────────────────────────────────────────────────────

export async function readEvents(conversationId: string, afterRaw: unknown, waitRaw: unknown, signal?: AbortSignal): Promise<ChatEventsResponse> {
  const after = afterRaw === null || afterRaw === undefined || afterRaw === "" ? 0 : Number(afterRaw);
  if (!Number.isSafeInteger(after) || after < 0) throw new ChatError(400, t("error.afterInvalid"));
  const waitNum = waitRaw === null || waitRaw === undefined || waitRaw === "" ? 0 : Number(waitRaw);
  if (!Number.isFinite(waitNum) || waitNum < 0) throw new ChatError(400, t("error.waitInvalid"));
  const waitMs = Math.min(MAX_EVENT_WAIT_SEC, waitNum) * 1000;

  const read = () =>
    readTx((db) => {
      if (!getConversation(db, conversationId)) return null;
      return { events: readEventsAfter(db, conversationId, after), running: listRunningRuns(db, conversationId).length > 0 || getMeetingPlan(db, conversationId)?.state === "running" };
    });
  await catchUp(conversationId);
  let result = read();
  if (!result) throw new ChatError(404, t("error.conversationMissing"));
  if (!result.events.length && waitMs > 0 && result.running && !signal?.aborted) {
    ensureTicker();
    await waitForConversationEvent(conversationId, waitMs, signal);
    result = read() ?? result;
  }
  if (result.running) ensureTicker();
  const last = result.events.length ? result.events[result.events.length - 1].id : after;
  return { events: result.events, lastEventId: last, running: result.running };
}

export async function stopChatRun(runId: string): Promise<{ run: ChatRun }> {
  const run = await stopRun(runId);
  if (!run) throw new ChatError(404, t("error.runMissing"));
  return { run: publicRun(run) };
}

// ── 첨부 ─────────────────────────────────────────────────────────────

export function uploadAttachment(input: { name: string; mime: string; bytes: Uint8Array }): { attachment: ChatAttachment } {
  return { attachment: tx((db) => saveUpload(db, input)) };
}

export function readAttachment(id: string): StoredAttachment {
  const found = readTx((db) => getStoredAttachment(db, id));
  if (!found) throw new ChatError(404, t("error.attachmentMissing"));
  return found;
}
