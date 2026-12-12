import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  ChatRunPhase,
  ChatAttachment,
  ChatCarryInfo,
  ChatConversationKind,
  ChatConversationSummary,
  ChatEvent,
  ChatRun,
  ChatRunKind,
  ChatRunMeta,
  ChatRunStatus,
  ChatRunDelivery,
  ChatRunStep,
  ChatRunUsage,
  ChatTargetId,
  ChatTargetSelection,
  ChatTurn,
} from "./types.ts";
import type { StoredMeeting } from "./meetingPlan.ts";
import { chatDbPath } from "./paths.ts";

/**
 * 채팅 DB. 파일 하나(node:sqlite DatabaseSync + WAL + busy_timeout).
 *
 * chat_runs 의 runtime_json 은 출력 파서가 끝까지 기억해야 하는 값(최종 결과 줄, codex 의 마지막 답 등)을
 * 서버를 다시 띄운 뒤에도 잃지 않으려고 둔다.
 */

export { chatDbPath };

interface DbCache {
  path: string;
  db: DatabaseSync;
}

declare global {
   
  var __mmcChatDb: DbCache | undefined;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS chat_conversations (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  archived INTEGER NOT NULL DEFAULT 0,
  kind TEXT NOT NULL DEFAULT 'chat',
  plan_json TEXT
);
CREATE TABLE IF NOT EXISTS chat_turns (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  text TEXT NOT NULL,
  targets_json TEXT NOT NULL,
  attachments_json TEXT NOT NULL DEFAULT '[]',
  client_request_id TEXT UNIQUE,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS chat_turns_conv ON chat_turns(conversation_id, seq);
CREATE TABLE IF NOT EXISTS chat_runs (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  target TEXT NOT NULL,
  model TEXT,
  effort TEXT,
  served_model TEXT,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  text TEXT NOT NULL DEFAULT '',
  status_text TEXT,
  steps_json TEXT NOT NULL DEFAULT '[]',
  error_text TEXT,
  carry_json TEXT NOT NULL DEFAULT '{"mode":"none","turns":0,"chars":0}',
  carried_turn_ids_json TEXT NOT NULL DEFAULT '[]',
  carried_run_ids_json TEXT NOT NULL DEFAULT '[]',
  usage_json TEXT,
  session_id TEXT,
  cwd TEXT,
  pid INTEGER,
  out_offset INTEGER NOT NULL DEFAULT 0,
  client_request_id TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  runtime_json TEXT NOT NULL DEFAULT '{}',
  meta_json TEXT,
  target_label TEXT
);
CREATE INDEX IF NOT EXISTS chat_runs_conv ON chat_runs(conversation_id, started_at);
CREATE INDEX IF NOT EXISTS chat_runs_status ON chat_runs(status);
CREATE UNIQUE INDEX IF NOT EXISTS chat_runs_client_request ON chat_runs(client_request_id) WHERE client_request_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS chat_target_sessions (
  conversation_id TEXT NOT NULL,
  target TEXT NOT NULL,
  session_id TEXT,
  cwd TEXT,
  PRIMARY KEY (conversation_id, target)
);
CREATE TABLE IF NOT EXISTS chat_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_id TEXT NOT NULL,
  run_id TEXT,
  type TEXT NOT NULL,
  data_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS chat_events_conv ON chat_events(conversation_id, id);
CREATE TABLE IF NOT EXISTS chat_model_context (
  target TEXT NOT NULL,
  model TEXT NOT NULL,
  tokens INTEGER NOT NULL,
  at TEXT NOT NULL,
  served TEXT,
  PRIMARY KEY (target, model)
);
CREATE TABLE IF NOT EXISTS chat_account_sessions (
  conversation_id TEXT NOT NULL,
  target TEXT NOT NULL,
  account TEXT NOT NULL,
  session_id TEXT,
  PRIMARY KEY (conversation_id, target, account)
);
CREATE TABLE IF NOT EXISTS chat_tool_quota (
  target TEXT NOT NULL,
  account TEXT NOT NULL DEFAULT '',
  grp TEXT NOT NULL DEFAULT '',
  window TEXT NOT NULL,
  used_pct REAL NOT NULL,
  resets_at TEXT,
  at TEXT NOT NULL,
  PRIMARY KEY (target, account, grp, window)
);
CREATE TABLE IF NOT EXISTS chat_attachments (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  mime TEXT NOT NULL,
  size INTEGER NOT NULL,
  stored_name TEXT NOT NULL,
  created_at TEXT NOT NULL
);
`;

export function chatDb(): DatabaseSync {
  const file = chatDbPath();
  const cached = globalThis.__mmcChatDb;
  if (cached && cached.path === file) return cached.db;
  if (cached) {
    try { cached.db.close(); } catch { /* 이미 닫힘 */ }
  }
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode=WAL;");
  db.exec("PRAGMA busy_timeout=5000;");
  db.exec(SCHEMA);
  migrate(db);
  globalThis.__mmcChatDb = { path: file, db };
  return db;
}

/** 앞 판이 만든 DB 에 없는 칸을 더한다. 있던 기록은 그대로 둔다. */
function migrate(db: DatabaseSync) {
  const columns = (db.prepare(`PRAGMA table_info(chat_runs)`).all() as Row[]).map((row) => String(row.name));
  // target_label: 서비스로 보낸 실행에 그때의 서비스 이름을 남긴다(서비스를 지운 뒤에도 읽히게). 옛 기록은 비어 있다.
  if (!columns.includes("target_label")) db.exec(`ALTER TABLE chat_runs ADD COLUMN target_label TEXT`);
  // served: 그 값을 알려 준 실행이 실제로 쓴 모델 이름.
  const contextColumns = (db.prepare(`PRAGMA table_info(chat_model_context)`).all() as Row[]).map((row) => String(row.name));
  if (!contextColumns.includes("served")) db.exec(`ALTER TABLE chat_model_context ADD COLUMN served TEXT`);
  // pinned: 목록 위에 고정한 대화(즐겨찾기).
  const conversationColumns = (db.prepare(`PRAGMA table_info(chat_conversations)`).all() as Row[]).map((row) => String(row.name));
  if (!conversationColumns.includes("pinned")) db.exec(`ALTER TABLE chat_conversations ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0`);
}

/** 시험용: 연결을 닫아 다음 호출이 새로 연다(재시작 흉내). */
export function closeChatDb() {
  const cached = globalThis.__mmcChatDb;
  if (cached) {
    try { cached.db.close(); } catch { /* 무시 */ }
  }
  globalThis.__mmcChatDb = undefined;
}

/** 쓰기 트랜잭션. fn 은 동기여야 한다(중간에 await 하면 다른 요청이 끼어든다). */
export function tx<T>(fn: (db: DatabaseSync) => T): T {
  const db = chatDb();
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn(db);
    db.exec("COMMIT");
    return result;
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* 무시 */ }
    throw error;
  }
}

/** 읽기 스냅샷. 안의 여러 SELECT 가 같은 시점을 본다. */
export function readTx<T>(fn: (db: DatabaseSync) => T): T {
  const db = chatDb();
  db.exec("BEGIN");
  try {
    const result = fn(db);
    db.exec("COMMIT");
    return result;
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* 무시 */ }
    throw error;
  }
}

export const nowIso = () => new Date().toISOString();

function parseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== "string" || !raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export type Row = Record<string, unknown>;

export interface RunRuntimeState {
  /** CLI 결과 줄(claude result / agy result). */
  final?: { text: string | null; isError: boolean; errorText: string | null };
  /** CLI 가 낸 오류 줄들(codex error/turn.failed 등). */
  errors?: string[];
  /** codex agent_message 개수(이어 붙일 때 빈 줄 구분용). */
  answers?: number;
  /** agy: 단계별 사용량 합(result 의 usage 는 대화 누적이라 이어가기에서 쓸 수 없다). */
  stepUsage?: { inputTokens: number; outputTokens: number; thinkingTokens?: number };
  /** local: 서버에 실제로 보낸 글. 다음 질문에서 messages 로 다시 싣는다. 있으면 보내기 시작한 실행이다. */
  local?: { prompt: string };
  /** local: 붙인 자료 가운데 그대로 전하지 못한 것. 화면에는 ChatRun.delivery 로 나간다. */
  delivery?: ChatRunDelivery;
  /** 추가한 구독 계정으로 보낸 실행: 시작할 때의 계정. 이 컴퓨터의 로그인으로 보냈으면 없다. 이름은 그때 적혀 있던 이름이다. */
  account?: { id: string; name: string };
  /** 도구가 마지막으로 알린 일(생각·단계 작업·대화 정리). 앱 상태 표시가 읽는다. */
  phase?: ChatRunPhase;
  /** 회의·단계 진행: 시작할 때의 작업 폴더 모습. 끝날 때 견주어 이 발언이 만든 자료를 meta.files 에 적는다(workFiles.ts). */
  workFiles?: Record<string, string>;
}

export interface RunRow extends ChatRun {
  sessionId: string | null;
  cwd: string | null;
  pid: number | null;
  outOffset: number;
  clientRequestId: string | null;
  carriedTurnIds: string[];
  carriedRunIds: string[];
  runtime: RunRuntimeState;
}

export function rowToRun(row: Row): RunRow {
  const usage = parseJson<ChatRunUsage | null>(row.usage_json, null);
  const run: RunRow = {
    id: String(row.id),
    conversationId: String(row.conversation_id),
    turnId: String(row.turn_id),
    target: row.target as ChatTargetId,
    kind: row.kind as ChatRunKind,
    status: row.status as ChatRunStatus,
    text: String(row.text ?? ""),
    steps: parseJson<ChatRunStep[]>(row.steps_json, []),
    carry: parseJson<ChatCarryInfo>(row.carry_json, { mode: "none", turns: 0, chars: 0 }),
    startedAt: String(row.started_at),
    sessionId: (row.session_id as string | null) ?? null,
    cwd: (row.cwd as string | null) ?? null,
    pid: row.pid === null || row.pid === undefined ? null : Number(row.pid),
    outOffset: Number(row.out_offset ?? 0),
    clientRequestId: (row.client_request_id as string | null) ?? null,
    carriedTurnIds: parseJson<string[]>(row.carried_turn_ids_json, []),
    carriedRunIds: parseJson<string[]>(row.carried_run_ids_json, []),
    runtime: parseJson<RunRuntimeState>(row.runtime_json, {}),
  };
  const meta = parseJson<ChatRunMeta | null>(row.meta_json, null);
  if (meta) run.meta = meta;
  if (row.target_label) run.targetLabel = String(row.target_label);
  if (row.model) run.model = String(row.model);
  if (row.effort) run.effort = String(row.effort);
  if (row.served_model) run.servedModel = String(row.served_model);
  if (row.status_text) run.statusText = String(row.status_text);
  if (row.error_text) run.errorText = String(row.error_text);
  if (usage) run.usage = usage;
  if (row.finished_at) run.finishedAt = String(row.finished_at);
  if (run.runtime.delivery) run.delivery = run.runtime.delivery;
  if (run.runtime.account?.name) run.accountName = run.runtime.account.name;
  return run;
}

/** 화면에 보내는 모양. 서버 전용 필드를 뺀다. */
export function publicRun(run: RunRow | ChatRun): ChatRun {
  const out: ChatRun = {
    id: run.id,
    conversationId: run.conversationId,
    turnId: run.turnId,
    target: run.target,
    kind: run.kind,
    status: run.status,
    text: run.text,
    steps: run.steps,
    carry: run.carry,
    startedAt: run.startedAt,
  };
  if (run.targetLabel) out.targetLabel = run.targetLabel;
  if (run.model) out.model = run.model;
  if (run.effort) out.effort = run.effort;
  if (run.servedModel) out.servedModel = run.servedModel;
  if (run.statusText) out.statusText = run.statusText;
  if (run.errorText) out.errorText = run.errorText;
  if (run.usage) out.usage = run.usage;
  if (run.finishedAt) out.finishedAt = run.finishedAt;
  if (run.meta) out.meta = run.meta;
  if (run.delivery) out.delivery = run.delivery;
  if (run.accountName) out.accountName = run.accountName;
  return out;
}

export function rowToTurn(row: Row): ChatTurn {
  return {
    id: String(row.id),
    conversationId: String(row.conversation_id),
    seq: Number(row.seq),
    text: String(row.text),
    targets: parseJson<ChatTargetSelection[]>(row.targets_json, []),
    attachments: parseJson<ChatAttachment[]>(row.attachments_json, []),
    createdAt: String(row.created_at),
  };
}

export function rowToConversation(row: Row, joined: Participants = { ids: [], labels: {} }): ChatConversationSummary {
  const kind: ChatConversationKind = row.kind === "meeting" ? "meeting" : "chat";
  // 회의는 발언과 발언 사이에 실행 중인 것이 없는 순간이 있다 — 진행 상태면 계속 "진행 중"으로 본다.
  const meeting = kind === "meeting" ? parseJson<StoredMeeting | null>(row.plan_json, null) : null;
  const meetingRunning = meeting?.state === "running";
  // 자동 회의가 결론을 내고 끝난 상태(목록에서 알아보게).
  const concluded = meeting?.state === "done" && meeting.auto !== undefined && !meeting.auto.on;
  return {
    id: String(row.id),
    kind,
    title: String(row.title),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    archived: Number(row.archived) === 1,
    ...(Number(row.pinned ?? 0) === 1 ? { pinned: true } : {}),
    running: Number(row.running ?? 0) > 0 || meetingRunning,
    participants: joined.ids,
    ...(Object.keys(joined.labels).length ? { participantLabels: joined.labels } : {}),
    ...(concluded ? { concluded: true } : {}),
  };
}

export function getMeetingPlan(db: DatabaseSync, conversationId: string): StoredMeeting | null {
  const row = db.prepare(`SELECT kind, plan_json FROM chat_conversations WHERE id = ?`).get(conversationId) as Row | undefined;
  if (!row || row.kind !== "meeting") return null;
  return parseJson<StoredMeeting | null>(row.plan_json, null);
}

export function saveMeetingPlan(db: DatabaseSync, conversationId: string, plan: StoredMeeting) {
  db.prepare(`UPDATE chat_conversations SET plan_json = ? WHERE id = ?`).run(JSON.stringify(plan), conversationId);
}

/** 진행 상태인 회의의 대화 id. 진행 타이머가 다음 발언을 시작할 대상이다. */
export function listRunningMeetingIds(db: DatabaseSync): string[] {
  const rows = db.prepare(`SELECT id, plan_json FROM chat_conversations WHERE kind = 'meeting' AND plan_json IS NOT NULL AND archived = 0`).all() as Row[];
  return rows.filter((r) => parseJson<StoredMeeting | null>(r.plan_json, null)?.state === "running").map((r) => String(r.id));
}

export interface Participants {
  ids: ChatTargetId[];
  /** 서비스로 보낸 실행에 남은 이름(대상 id → 가장 늦게 남긴 이름). */
  labels: Record<string, string>;
}

/** 이 대화에서 실행(답·종합)이 있는 대상, 처음 참여한 순서. */
export function listParticipants(db: DatabaseSync, conversationId: string): Participants {
  const rows = db
    .prepare(
      `SELECT target, MIN(rowid) AS first,
              (SELECT r2.target_label FROM chat_runs r2 WHERE r2.conversation_id = r.conversation_id AND r2.target = r.target AND r2.target_label IS NOT NULL ORDER BY r2.rowid DESC LIMIT 1) AS label
       FROM chat_runs r WHERE conversation_id = ? GROUP BY target ORDER BY first`
    )
    .all(conversationId) as Row[];
  const labels: Record<string, string> = {};
  for (const row of rows) if (row.label) labels[String(row.target)] = String(row.label);
  return { ids: rows.map((r) => r.target as ChatTargetId), labels };
}

const CONVERSATION_SELECT = `SELECT c.*, (SELECT COUNT(*) FROM chat_runs r WHERE r.conversation_id = c.id AND r.status = 'running') AS running FROM chat_conversations c`;

export function getConversation(db: DatabaseSync, id: string): ChatConversationSummary | null {
  const row = db.prepare(`${CONVERSATION_SELECT} WHERE c.id = ?`).get(id) as Row | undefined;
  return row ? rowToConversation(row, listParticipants(db, id)) : null;
}

export function listConversationRows(db: DatabaseSync, limit: number): ChatConversationSummary[] {
  const rows = db.prepare(`${CONVERSATION_SELECT} ORDER BY c.pinned DESC, c.updated_at DESC LIMIT ?`).all(limit) as Row[];
  return rows.map((row) => rowToConversation(row, listParticipants(db, String(row.id))));
}

export function getRun(db: DatabaseSync, id: string): RunRow | null {
  const row = db.prepare(`SELECT * FROM chat_runs WHERE id = ?`).get(id) as Row | undefined;
  return row ? rowToRun(row) : null;
}

export function getTurn(db: DatabaseSync, id: string): ChatTurn | null {
  const row = db.prepare(`SELECT * FROM chat_turns WHERE id = ?`).get(id) as Row | undefined;
  return row ? rowToTurn(row) : null;
}

export function listTurns(db: DatabaseSync, conversationId: string): ChatTurn[] {
  return (db.prepare(`SELECT * FROM chat_turns WHERE conversation_id = ? ORDER BY seq`).all(conversationId) as Row[]).map(rowToTurn);
}

export function listRuns(db: DatabaseSync, conversationId: string): RunRow[] {
  return (db.prepare(`SELECT * FROM chat_runs WHERE conversation_id = ? ORDER BY started_at, rowid`).all(conversationId) as Row[]).map(rowToRun);
}

export function listRunningRuns(db: DatabaseSync, conversationId?: string): RunRow[] {
  const rows = conversationId
    ? db.prepare(`SELECT * FROM chat_runs WHERE status = 'running' AND conversation_id = ? ORDER BY rowid`).all(conversationId)
    : db.prepare(`SELECT * FROM chat_runs WHERE status = 'running' ORDER BY rowid`).all();
  return (rows as Row[]).map(rowToRun);
}

export function lastEventId(db: DatabaseSync, conversationId: string): number {
  const row = db.prepare(`SELECT MAX(id) AS id FROM chat_events WHERE conversation_id = ?`).get(conversationId) as Row | undefined;
  return Number(row?.id ?? 0) || 0;
}

/** 분포 없는 이벤트 본문(id·at 는 DB 가 붙인다). */
export type ChatEventPayload = ChatEvent extends infer E ? (E extends ChatEvent ? Omit<E, "id" | "at"> : never) : never;

export function appendEvent(db: DatabaseSync, conversationId: string, runId: string | null, payload: ChatEventPayload): number {
  const { type, ...rest } = payload as { type: string } & Record<string, unknown>;
  const result = db
    .prepare(`INSERT INTO chat_events (conversation_id, run_id, type, data_json, created_at) VALUES (?, ?, ?, ?, ?)`)
    .run(conversationId, runId, type, JSON.stringify(rest), nowIso());
  return Number((result as { lastInsertRowid?: number | bigint }).lastInsertRowid);
}

export function readEventsAfter(db: DatabaseSync, conversationId: string, after: number, limit = 500): ChatEvent[] {
  const rows = db
    .prepare(`SELECT * FROM chat_events WHERE conversation_id = ? AND id > ? ORDER BY id LIMIT ?`)
    .all(conversationId, after, limit) as Row[];
  return rows.map((row) => ({ id: Number(row.id), at: String(row.created_at), type: String(row.type), ...parseJson<Record<string, unknown>>(row.data_json, {}) }) as unknown as ChatEvent);
}

export function touchConversation(db: DatabaseSync, conversationId: string) {
  db.prepare(`UPDATE chat_conversations SET updated_at = ? WHERE id = ?`).run(nowIso(), conversationId);
}

export interface RunPatch {
  status?: ChatRunStatus;
  servedModel?: string | null;
  text?: string;
  statusText?: string | null;
  steps?: ChatRunStep[];
  errorText?: string | null;
  carry?: ChatCarryInfo;
  carriedTurnIds?: string[];
  carriedRunIds?: string[];
  usage?: ChatRunUsage | null;
  sessionId?: string | null;
  cwd?: string | null;
  pid?: number | null;
  outOffset?: number;
  finishedAt?: string | null;
  runtime?: RunRuntimeState;
  meta?: ChatRunMeta;
}

const PATCH_COLUMNS: Record<keyof RunPatch, [string, (v: unknown) => unknown]> = {
  status: ["status", (v) => v],
  servedModel: ["served_model", (v) => v ?? null],
  text: ["text", (v) => v],
  statusText: ["status_text", (v) => v ?? null],
  steps: ["steps_json", (v) => JSON.stringify(v)],
  errorText: ["error_text", (v) => v ?? null],
  carry: ["carry_json", (v) => JSON.stringify(v)],
  carriedTurnIds: ["carried_turn_ids_json", (v) => JSON.stringify(v)],
  carriedRunIds: ["carried_run_ids_json", (v) => JSON.stringify(v)],
  usage: ["usage_json", (v) => (v ? JSON.stringify(v) : null)],
  sessionId: ["session_id", (v) => v ?? null],
  cwd: ["cwd", (v) => v ?? null],
  pid: ["pid", (v) => v ?? null],
  outOffset: ["out_offset", (v) => v],
  finishedAt: ["finished_at", (v) => v ?? null],
  runtime: ["runtime_json", (v) => JSON.stringify(v ?? {})],
  meta: ["meta_json", (v) => (v ? JSON.stringify(v) : null)],
};

export function patchRun(db: DatabaseSync, runId: string, patch: RunPatch) {
  const sets: string[] = [];
  const values: (string | number | null)[] = [];
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    const [column, encode] = PATCH_COLUMNS[key as keyof RunPatch];
    sets.push(`${column} = ?`);
    values.push(encode(value) as string | number | null);
  }
  if (!sets.length) return;
  db.prepare(`UPDATE chat_runs SET ${sets.join(", ")} WHERE id = ?`).run(...values, runId);
}

/**
 * 이 대화에서 그 도구와 이어 온 세션과 작업 폴더. 도구의 세션은 그 도구의 설정 폴더에 묶이므로 계정마다 따로 둔다 —
 * account 는 추가한 계정의 id, 이 컴퓨터의 로그인은 "". 작업 폴더는 계정과 상관없이 하나다.
 */
export function getTargetSession(db: DatabaseSync, conversationId: string, target: ChatTargetId, account = ""): { sessionId: string | null; cwd: string | null } | null {
  const row = db.prepare(`SELECT * FROM chat_target_sessions WHERE conversation_id = ? AND target = ?`).get(conversationId, target) as Row | undefined;
  if (!account) return row ? { sessionId: (row.session_id as string | null) ?? null, cwd: (row.cwd as string | null) ?? null } : null;
  const own = db.prepare(`SELECT session_id FROM chat_account_sessions WHERE conversation_id = ? AND target = ? AND account = ?`).get(conversationId, target, account) as Row | undefined;
  if (!row && !own) return null;
  return { sessionId: (own?.session_id as string | null | undefined) ?? null, cwd: (row?.cwd as string | null | undefined) ?? null };
}

export function saveTargetSession(db: DatabaseSync, conversationId: string, target: ChatTargetId, patch: { sessionId?: string | null; cwd?: string | null }, account = "") {
  const row = db.prepare(`SELECT * FROM chat_target_sessions WHERE conversation_id = ? AND target = ?`).get(conversationId, target) as Row | undefined;
  const baseSession = !account && patch.sessionId !== undefined ? patch.sessionId : (row?.session_id as string | null | undefined) ?? null;
  const cwd = patch.cwd !== undefined ? patch.cwd : (row?.cwd as string | null | undefined) ?? null;
  if (!account || patch.cwd !== undefined) {
    db.prepare(
      `INSERT INTO chat_target_sessions (conversation_id, target, session_id, cwd) VALUES (?, ?, ?, ?)
       ON CONFLICT(conversation_id, target) DO UPDATE SET session_id = excluded.session_id, cwd = excluded.cwd`
    ).run(conversationId, target, baseSession, cwd);
  }
  if (account && patch.sessionId !== undefined) {
    db.prepare(
      `INSERT INTO chat_account_sessions (conversation_id, target, account, session_id) VALUES (?, ?, ?, ?)
       ON CONFLICT(conversation_id, target, account) DO UPDATE SET session_id = excluded.session_id`
    ).run(conversationId, target, account, patch.sessionId);
  }
}

/** 뺀 계정에 남은 것(세션, 마지막 한도)을 지운다. */
export function deleteAccountData(db: DatabaseSync, target: string, account: string) {
  if (!account) return;
  db.prepare(`DELETE FROM chat_account_sessions WHERE target = ? AND account = ?`).run(target, account);
  db.prepare(`DELETE FROM chat_tool_quota WHERE target = ? AND account = ?`).run(target, account);
}

/** 도구가 실행에서 알려 준 context length 한 칸. at 은 그 실행이 끝난 시각. */
export interface ReportedContext {
  tokens: number;
  at: string;
  /** 그 실행이 실제로 쓴 모델 이름(도구가 알려 줬을 때). */
  served?: string;
}

/**
 * 끝난 실행이 알려 준 context length 를 모델별로 남긴다(같은 모델은 마지막 값으로 바뀐다).
 * 요청한 모델(비우고 보냈으면 "")과 실제로 쓴 모델, 두 이름 아래에 남긴다 — 다음에 어느 이름으로 골라도 찾을 수 있게.
 */
export function saveModelContext(db: DatabaseSync, target: string, requested: string, served: string | undefined, tokens: number, at: string) {
  if (!Number.isFinite(tokens) || tokens <= 0) return;
  const statement = db.prepare(
    `INSERT INTO chat_model_context (target, model, tokens, at, served) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(target, model) DO UPDATE SET tokens = excluded.tokens, at = excluded.at, served = excluded.served`
  );
  for (const model of new Set([requested, ...(served ? [served] : [])])) statement.run(target, model, Math.round(tokens), at, served ?? null);
}

/** 대상 하나의, 실행이 알려 준 context length. 키는 모델 ID("" 는 모델을 비우고 보낸 실행). */
export function listModelContext(db: DatabaseSync, target: string): Record<string, ReportedContext> {
  const out: Record<string, ReportedContext> = {};
  for (const row of db.prepare(`SELECT model, tokens, at, served FROM chat_model_context WHERE target = ?`).all(target) as Row[]) {
    out[String(row.model)] = { tokens: Number(row.tokens), at: String(row.at), ...(row.served ? { served: String(row.served) } : {}) };
  }
  return out;
}

/** 도구(계정)의 구독 한도에서 마지막으로 읽은 값 한 칸. */
export interface StoredQuota {
  group: string;
  window: string;
  usedPct: number;
  resetsAt?: string;
  at: string;
}

/**
 * 도구가 알려 준 구독 한도를 남긴다(창마다 마지막 값 하나). account 는 추가한 계정의 id, 이 컴퓨터의 로그인은 "".
 * replace 면 그 도구(계정)의 옛 값을 모두 지우고 새로 쓴다 — 한 번에 전부를 알려 주는 도구(Agy)에 쓴다.
 */
export function saveToolQuota(db: DatabaseSync, target: string, account: string, limits: readonly { group?: string; window: string; usedPct: number; resetsAt?: string }[], at: string, replace = false) {
  if (replace) db.prepare(`DELETE FROM chat_tool_quota WHERE target = ? AND account = ?`).run(target, account);
  const statement = db.prepare(
    `INSERT INTO chat_tool_quota (target, account, grp, window, used_pct, resets_at, at) VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(target, account, grp, window) DO UPDATE SET used_pct = excluded.used_pct, resets_at = excluded.resets_at, at = excluded.at`
  );
  for (const limit of limits) {
    if (!limit.window || !Number.isFinite(limit.usedPct) || limit.usedPct < 0) continue;
    statement.run(target, account, limit.group ?? "", limit.window, limit.usedPct, limit.resetsAt ?? null, at);
  }
}

export function listToolQuota(db: DatabaseSync, target: string, account: string): StoredQuota[] {
  return (db.prepare(`SELECT grp, window, used_pct, resets_at, at FROM chat_tool_quota WHERE target = ? AND account = ? ORDER BY rowid`).all(target, account) as Row[]).map((row) => ({
    group: String(row.grp),
    window: String(row.window),
    usedPct: Number(row.used_pct),
    ...(row.resets_at ? { resetsAt: String(row.resets_at) } : {}),
    at: String(row.at),
  }));
}

export function deleteToolQuota(db: DatabaseSync, target: string, account: string) {
  db.prepare(`DELETE FROM chat_tool_quota WHERE target = ? AND account = ?`).run(target, account);
}
