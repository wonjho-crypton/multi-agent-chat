import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { resolveAttachmentIds } from "./attachments.ts";
import { appendEvent, getConversation, getMeetingPlan, getRun, getTurn, lastEventId, listRunningRuns, nowIso, readTx, rowToTurn, touchConversation, tx, type Row } from "./db.ts";
import { workRoot } from "./paths.ts";
import { FACILITATOR_SEAT_ID, autoSeatName, isAutoSeatName, nameSeats, publicMeeting, reorderSeats, seatOf, seatTargetLabel, type StoredMeeting } from "./meetingPlan.ts";
import { ensureTicker, notifyConversation, stopRun } from "./runner.ts";
import {
  ChatError,
  advanceMeeting,
  applyFinishedStep,
  findCreatingEventId,
  firstLineTitle,
  parseClientRequestId,
  parseSelection,
  settleMeeting,
  targetInfo,
  validateSelection,
  withFinishedSpeeches,
  writeMeeting,
} from "./service.ts";
import {
  CHAT_LIMITS,
  MEETING_LIMITS,
  isServiceId,
  type ChatTargetId,
  type ChatTargetInfo,
  type ChatTurn,
  type CreateMeetingResponse,
  type MeetingActionResponse,
  type MeetingAuto,
  type MeetingFacilitator,
  type MeetingSeat,
  type MeetingSpeak,
} from "./types.ts";

/**
 * 회의실 — 회의를 열고(주제·참석자·바퀴 수·간사) 조작하는 함수. 차례 계산은 meetingPlan.ts, 발언 시작은 service.ts 의 advanceMeeting.
 * 회의는 대화 하나(kind=meeting)다. 주제가 첫 질문이고, 사용자 발언은 그 뒤의 질문으로 남는다.
 */

type RawObject = Record<string, unknown>;

function asObject(value: unknown): RawObject | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as RawObject) : null;
}

function cleanLine(value: unknown, max: number, what: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new ChatError(400, `${what} 형식이 올바르지 않습니다.`);
  const one = value.replace(/\s+/g, " ").trim();
  if (one.length > max) throw new ChatError(400, `${what}은(는) ${max}자까지 쓸 수 있습니다.`);
  return one || undefined;
}

function parseRounds(value: unknown, what = "바퀴 수"): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > MEETING_LIMITS.maxRounds) {
    throw new ChatError(400, `${what}는 1~${MEETING_LIMITS.maxRounds} 사이여야 합니다.`);
  }
  return value;
}

/** 발언 방식. 없으면 undefined, 모르는 값은 400. */
function parseSpeak(value: unknown): MeetingSpeak | undefined {
  if (value === undefined || value === null) return undefined;
  if (value !== "parallel" && value !== "sequential") throw new ChatError(400, "발언 방식을 다시 골라 주세요.");
  return value;
}

/** 여러 줄 글(목표·규칙). 줄바꿈은 두고 앞뒤 공백만 뗀다. */
function cleanText(value: unknown, max: number, what: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new ChatError(400, `${what} 형식이 올바르지 않습니다.`);
  const text = value.replace(/\r\n?/g, "\n").trim();
  if (text.length > max) throw new ChatError(400, `${what}은(는) ${max}자까지 쓸 수 있습니다.`);
  return text || undefined;
}

/** 자동 회의 설정. 목표는 있어야 하고, 최대 바퀴는 1 ~ MEETING_LIMITS.autoMaxRounds(없으면 기본값). */
function parseAuto(value: unknown): MeetingAuto | null {
  if (value === undefined || value === null) return null;
  const raw = asObject(value);
  if (!raw) throw new ChatError(400, "자동 회의 형식이 올바르지 않습니다.");
  const goal = cleanText(raw.goal, MEETING_LIMITS.maxGoalChars, "목표");
  if (!goal) throw new ChatError(400, "자동 회의의 목표를 적어 주세요.");
  const rules = cleanText(raw.rules, MEETING_LIMITS.maxRulesChars, "규칙");
  const maxRounds = raw.maxRounds === undefined || raw.maxRounds === null ? MEETING_LIMITS.autoDefaultRounds : raw.maxRounds;
  if (typeof maxRounds !== "number" || !Number.isInteger(maxRounds) || maxRounds < 1 || maxRounds > MEETING_LIMITS.autoMaxRounds) {
    throw new ChatError(400, `최대 바퀴는 1~${MEETING_LIMITS.autoMaxRounds} 사이여야 합니다.`);
  }
  return { goal, ...(rules ? { rules } : {}), maxRounds, on: true };
}

/** 자리 하나를 확인하고, 실제로 실행할 모델·강도를 채운다(모델을 꼭 골라야 하는 도구는 기본 모델을 적어 둔다 — 회의 도중 기본값이 바뀌어도 같은 모델로 돈다). */
async function resolveSeat(raw: unknown, infos: Map<ChatTargetId, ChatTargetInfo>): Promise<Omit<MeetingSeat, "id" | "name"> & { name?: string }> {
  const obj = asObject(raw);
  if (!obj) throw new ChatError(400, "참석자 형식이 올바르지 않습니다.");
  const selection = parseSelection({ id: obj.target, model: obj.model, effort: obj.effort });
  let info = infos.get(selection.id);
  if (!info) {
    info = await targetInfo(selection.id);
    infos.set(selection.id, info);
  }
  if (!info.available) throw new ChatError(400, `${info.label}: ${info.reason ?? "지금 쓸 수 없습니다"}`, { target: selection.id });
  const { effort } = validateSelection(selection, info);
  const model = selection.model ?? (info.requiresModel ? info.defaultModel : undefined);
  const name = cleanLine(obj.name, MEETING_LIMITS.maxNameChars, "이름");
  const role = cleanLine(obj.role, MEETING_LIMITS.maxRoleChars, "역할");
  // 서비스 자리에는 지금의 서비스 이름을 적어 둔다 — 서비스를 지운 뒤에도 회의록에 이 이름으로 남는다.
  const targetLabel = isServiceId(selection.id) ? info.label : undefined;
  return { target: selection.id, ...(targetLabel ? { targetLabel } : {}), ...(model ? { model } : {}), ...(effort ? { effort } : {}), ...(name ? { name } : {}), ...(role ? { role } : {}) };
}

/** 단계 진행의 작업 폴더 뿌리. */
export function pipelineWorkRoot(): string {
  return workRoot();
}

export async function createMeeting(body: unknown): Promise<CreateMeetingResponse> {
  const raw = asObject(body) ?? {};
  const clientRequestId = parseClientRequestId(raw.clientRequestId);
  const replay = () =>
    readTx((db) => {
      const row = db.prepare(`SELECT * FROM chat_turns WHERE client_request_id = ?`).get(clientRequestId) as Row | undefined;
      if (!row) return null;
      const turn = rowToTurn(row);
      const plan = getMeetingPlan(db, turn.conversationId);
      const conversation = getConversation(db, turn.conversationId);
      if (!plan || !conversation) throw new ChatError(409, "다른 대화에서 이미 쓴 접수 번호입니다.");
      return { conversation, turn, meeting: publicMeeting(plan), lastEventId: findCreatingEventId(db, turn.id, "turn.created") };
    });
  /** 주제 없이 연 방은 질문이 없어 접수 번호를 계획에 적어 둔다. */
  const replayRoom = () =>
    readTx((db) => {
      const row = db.prepare(`SELECT id FROM chat_conversations WHERE kind = 'meeting' AND json_extract(plan_json, '$.createRequestId') = ?`).get(clientRequestId) as Row | undefined;
      if (!row) return null;
      const id = String(row.id);
      return { conversation: getConversation(db, id)!, meeting: publicMeeting(getMeetingPlan(db, id)!), lastEventId: lastEventId(db, id) };
    });
  const existing = replay() ?? replayRoom();
  if (existing) return existing;

  if (raw.topic !== undefined && raw.topic !== null && typeof raw.topic !== "string") throw new ChatError(400, "주제 형식이 올바르지 않습니다.");
  const topic = typeof raw.topic === "string" ? raw.topic.trim() : "";
  if (topic.length > CHAT_LIMITS.maxTextChars) throw new ChatError(400, `주제는 ${CHAT_LIMITS.maxTextChars.toLocaleString()}자까지 쓸 수 있습니다.`);
  if (raw.mode !== undefined && raw.mode !== "meeting" && raw.mode !== "pipeline") throw new ChatError(400, "방식 형식이 올바르지 않습니다.");
  const pipeline = raw.mode === "pipeline";
  // 바퀴 수와 간사를 모두 비우면 열린 회의다 — 채팅처럼 사용자 글마다 한 번씩 돈다.
  const open = !pipeline && (raw.rounds === undefined || raw.rounds === null) && (raw.facilitator === undefined || raw.facilitator === null);
  const auto = parseAuto(raw.auto);
  if (auto && pipeline) throw new ChatError(400, "단계 진행에는 자동 회의가 없습니다.");
  if (auto && asObject(raw.facilitator)?.type !== "seat") throw new ChatError(400, "자동 회의는 간사가 모델일 때만 열 수 있습니다.");
  const speak = parseSpeak(raw.speak);
  // 자동 회의는 바퀴 수를 따로 받지 않는다 — 최대 바퀴가 곧 상한이다.
  const rounds = auto ? auto.maxRounds : pipeline || open ? 1 : parseRounds(raw.rounds ?? 1);
  if (!Array.isArray(raw.seats) || raw.seats.length < MEETING_LIMITS.minSeats || raw.seats.length > MEETING_LIMITS.maxSeats) {
    throw new ChatError(400, `참석자는 ${MEETING_LIMITS.minSeats}~${MEETING_LIMITS.maxSeats}명이어야 합니다.`);
  }
  const attachments = readTx((db) => resolveAttachmentIds(db, raw.attachmentIds));
  const infos = new Map<ChatTargetId, ChatTargetInfo>();
  const resolved = [];
  for (const entry of raw.seats) resolved.push(await resolveSeat(entry, infos));
  const names = nameSeats(resolved);
  const seats: MeetingSeat[] = resolved.map((seat, i) => ({ ...seat, id: `s${i + 1}`, name: names[i] }));
  if (pipeline) {
    const blank = seats.findIndex((s) => !s.role);
    if (blank >= 0) throw new ChatError(400, `${blank + 1}단계(${seats[blank].name})가 맡을 일을 적어 주세요.`);
  }

  const facRaw = asObject(raw.facilitator);
  let facilitator: MeetingFacilitator;
  if (pipeline || !facRaw || facRaw.type === "none") facilitator = { type: "none" };
  else if (facRaw.type === "user") facilitator = { type: "user" };
  else if (facRaw.type === "seat") {
    const seat = await resolveSeat(facRaw.seat, infos);
    const { role: _role, ...rest } = seat;
    void _role;
    facilitator = { type: "seat", seat: { ...rest, id: FACILITATOR_SEAT_ID, name: nameSeats([rest])[0] } };
  } else throw new ChatError(400, "간사 형식이 올바르지 않습니다.");

  const conversationId = randomUUID();
  const base = { ...(pipeline ? { mode: "pipeline" as const, workDir: path.join(pipelineWorkRoot(), conversationId.slice(0, 8)) } : {}), ...(open ? { open: true } : {}), seats, facilitator, rounds, cursor: { round: 1, index: 0 }, ...(speak === "parallel" && !pipeline ? { speak } : {}), ...(auto ? { auto } : {}) };
  const makeWorkDir = (dir: string | undefined) => {
    // 단계들이 함께 쓰는 작업 폴더. 만들지 못해도 진행은 한다 — 폴더가 필요한 단계가 스스로 만들거나 실패를 적는다.
    if (!dir) return;
    try { fs.mkdirSync(dir, { recursive: true }); } catch { /* 아래 단계가 사실대로 보고한다 */ }
  };

  if (!topic) {
    // 방만 연다. 주제는 방에 들어가 채팅하듯 보내는 첫 글(remark)이 된다. 붙임은 그 글에 붙인다.
    if (attachments.length) throw new ChatError(400, "붙임은 주제와 함께 보내 주세요.");
    const plan: StoredMeeting = { ...base, createRequestId: clientRequestId, topic: "", state: "ready" };
    const opened = tx((db) => {
      if (db.prepare(`SELECT id FROM chat_conversations WHERE kind = 'meeting' AND json_extract(plan_json, '$.createRequestId') = ?`).get(clientRequestId)) return null;
      const now = nowIso();
      const title = `${pipeline ? "단계 진행" : "회의"} · ${seats.map((s) => s.name).join(", ")}`.slice(0, 40);
      db.prepare(`INSERT INTO chat_conversations (id, title, created_at, updated_at, archived, kind, plan_json) VALUES (?, ?, ?, ?, 0, 'meeting', ?)`).run(conversationId, title, now, now, JSON.stringify(plan));
      return { conversation: getConversation(db, conversationId)!, meeting: publicMeeting(plan), lastEventId: lastEventId(db, conversationId) };
    });
    if (!opened) return replayRoom()!;
    makeWorkDir(plan.workDir);
    return opened;
  }

  const plan: StoredMeeting = { ...base, topic, state: "running" };
  const created = tx((db) => {
    if (db.prepare(`SELECT id FROM chat_turns WHERE client_request_id = ?`).get(clientRequestId)) return null;
    const turnId = randomUUID();
    const now = nowIso();
    db.prepare(`INSERT INTO chat_conversations (id, title, created_at, updated_at, archived, kind, plan_json) VALUES (?, ?, ?, ?, 0, 'meeting', ?)`).run(
      conversationId, firstLineTitle(topic, attachments), now, now, JSON.stringify(plan)
    );
    db.prepare(`INSERT INTO chat_turns (id, conversation_id, seq, text, targets_json, attachments_json, client_request_id, created_at) VALUES (?, ?, 1, ?, '[]', ?, ?, ?)`).run(
      turnId, conversationId, topic, JSON.stringify(attachments), clientRequestId, now
    );
    const turn = getTurn(db, turnId)!;
    const eventId = appendEvent(db, conversationId, turnId, { type: "turn.created", turn, runs: [] });
    return { conversation: getConversation(db, conversationId)!, turn, meeting: publicMeeting(plan), lastEventId: eventId };
  });
  if (!created) return replay()!;
  makeWorkDir(plan.workDir);
  advanceMeeting(created.conversation.id);
  return created;
}

/** 다음에 시작하는 차례의 발언 방식을 적은 계획. 차례로(기본)는 칸을 두지 않는다. */
function withSpeak(plan: StoredMeeting, mode: MeetingSpeak): StoredMeeting {
  const { speak: _speak, ...rest } = plan;
  void _speak;
  return mode === "parallel" ? { ...rest, speak: mode } : rest;
}

function insertRemark(db: Parameters<Parameters<typeof tx>[0]>[0], conversationId: string, text: string, clientRequestId: string, attachments: ChatTurn["attachments"]): ChatTurn {
  const seqRow = db.prepare(`SELECT COALESCE(MAX(seq), 0) AS seq FROM chat_turns WHERE conversation_id = ?`).get(conversationId) as Row;
  const turnId = randomUUID();
  db.prepare(`INSERT INTO chat_turns (id, conversation_id, seq, text, targets_json, attachments_json, client_request_id, created_at) VALUES (?, ?, ?, ?, '[]', ?, ?, ?)`).run(
    turnId, conversationId, Number(seqRow.seq) + 1, text, JSON.stringify(attachments), clientRequestId, nowIso()
  );
  const turn = getTurn(db, turnId)!;
  appendEvent(db, conversationId, turnId, { type: "turn.created", turn, runs: [] });
  return turn;
}

export async function meetingAction(conversationId: string, body: unknown): Promise<MeetingActionResponse> {
  const raw = asObject(body) ?? {};
  const action = raw.action;
  const found = readTx((db) => (getConversation(db, conversationId) ? getMeetingPlan(db, conversationId) : undefined));
  if (found === undefined) throw new ChatError(404, "대화를 찾지 못했습니다.");
  if (!found) throw new ChatError(400, "회의실이 아닙니다.");
  // 어떤 조작이든 계획을 읽기 전에, 이미 끝난 발언을 먼저 계획에 반영한다 — 발언이 끝난 직후·진행 타이머가 돌기 전에 온 조작이
  // 그 발언을 모른 채 계획을 고쳐 쓰면(멈춤이 "말하는 중"을 지우는 등) 같은 자리가 다시 말하게 된다. 새 발언은 여기서 시작하지 않는다.
  await settleMeeting(conversationId);
  const current = readTx((db) => getMeetingPlan(db, conversationId))!;
  const respond = (turn?: ChatTurn): MeetingActionResponse =>
    readTx((db) => ({ meeting: publicMeeting(getMeetingPlan(db, conversationId)!), ...(turn ? { turn } : {}), lastEventId: lastEventId(db, conversationId) }));
  const wrongState = (allowed: string) => new ChatError(409, `지금 상태에서는 할 수 없습니다(${allowed}).`);

  if (action === "stop") {
    // 상태를 먼저 멈춤으로 바꾼다 — 발언을 끊는 사이에 다음 발언이 시작되지 않게.
    // 이미 끝난 발언은 위(settleMeeting)에서 계획에 반영됐다 — 여기서 지우는 "말하는 중"은 아직 도는 발언뿐이다.
    const running = tx((db) => {
      const plan = getMeetingPlan(db, conversationId)!;
      if (plan.state !== "running" && plan.state !== "waiting") return null;
      // 지금 도는 발언(차례로는 하나, 동시에는 여럿). 그 사이에 끝났으면 지나간 것으로 적어 둔다 — "이어서"는 끝나지 않은 자리만 다시 돌린다.
      const flying = [...(plan.pending ? [plan.pending] : []), ...(plan.pendings ?? [])];
      let kept: StoredMeeting = { ...plan };
      delete kept.pending;
      const live: typeof flying = [];
      for (const pending of flying) {
        const run = getRun(db, pending.runId);
        if (run?.status === "done" && run.text.trim()) kept = applyFinishedStep(db, conversationId, kept, pending.step, run);
        else live.push(pending);
      }
      // 반영한 발언으로 회의가 끝났으면(결론) 멈출 것이 없다.
      const next: StoredMeeting = kept.state === "done" ? { ...kept } : { ...kept, state: "stopped", note: "멈췄습니다." };
      if (next.state === "done") delete next.note;
      delete next.pending;
      delete next.pendings;
      delete next.failed;
      writeMeeting(db, conversationId, next);
      return { runs: listRunningRuns(db, conversationId), flying: live };
    });
    if (running) {
      for (const run of running.runs) await stopRun(run.id, { waitExit: true });
      // 멈추는 사이에 끝까지 간 발언도 지나간 것으로 적는다 — 끊으려던 프로세스가 그보다 먼저 답을 다 쓰고 끝났을 수 있다.
      tx((db) => {
        const plan = getMeetingPlan(db, conversationId)!;
        if (plan.state !== "stopped") return;
        let kept = plan;
        for (const pending of running.flying) {
          const run = getRun(db, pending.runId);
          if (pending.step.round !== kept.cursor.round || run?.status !== "done" || !run.text.trim()) continue;
          kept = applyFinishedStep(db, conversationId, kept, pending.step, run);
        }
        // 방어: 그래도 계획이 모르는 끝난 발언이 있으면 지나간 자리로 적는다.
        kept = withFinishedSpeeches(db, conversationId, kept);
        if (kept === plan) return;
        if (kept.state === "done") {
          kept = { ...kept };
          delete kept.note;
        }
        writeMeeting(db, conversationId, kept);
      });
      notifyConversation(conversationId);
    }
    return respond();
  }

  if (action === "speak") {
    // 발언 방식을 바꾼다. 상태는 바꾸지 않는다 — 지금 도는 차례는 그대로 끝나고, 다음에 시작하는 차례부터 새 방식이다.
    if (current.mode === "pipeline") throw new ChatError(400, "단계 진행은 단계 순서대로만 돕니다.");
    const mode = parseSpeak(raw.mode);
    if (!mode) throw new ChatError(400, "발언 방식을 다시 골라 주세요.");
    tx((db) => {
      const plan = getMeetingPlan(db, conversationId)!;
      if (plan.auto?.on) throw new ChatError(409, "자동 회의가 도는 중에는 간사가 바퀴마다 방식을 정합니다.");
      writeMeeting(db, conversationId, withSpeak(plan, mode));
    });
    notifyConversation(conversationId);
    return respond();
  }

  if (action === "seat") {
    // 자리를 켜고 끈다. 상태는 바꾸지 않는다 — 지금 말하는 발언은 끝까지 가고, 다음 차례부터 건너뛴다.
    if (typeof raw.seatId !== "string" || typeof raw.active !== "boolean") throw new ChatError(400, "자리와 켬/끔을 다시 보내 주세요.");
    const seatId = raw.seatId;
    const active = raw.active;
    tx((db) => {
      const plan = getMeetingPlan(db, conversationId)!;
      const at = plan.seats.findIndex((s) => s.id === seatId);
      if (at < 0) throw new ChatError(400, "자리를 다시 골라 주세요.");
      if (!active && plan.seats.every((s, i) => i === at || s.off)) throw new ChatError(400, "한 자리는 켜 두어야 합니다.");
      const seats = plan.seats.map((s, i) => {
        if (i !== at) return s;
        const { off: _off, ...rest } = s;
        void _off;
        return active ? rest : { ...rest, off: true };
      });
      writeMeeting(db, conversationId, { ...plan, seats });
    });
    notifyConversation(conversationId);
    advanceMeeting(conversationId);
    return respond();
  }

  if (action === "reorder") {
    // 참석자가 앉은 순서를 바꾼다. 상태는 바꾸지 않는다 — 지금 발언은 끝까지 가고, 이번 바퀴에 아직 말하지 않은 자리가 새 순서로 이어진다.
    const seatIds = Array.isArray(raw.seatIds) && raw.seatIds.every((id) => typeof id === "string") ? (raw.seatIds as string[]) : null;
    tx((db) => {
      const plan = getMeetingPlan(db, conversationId)!;
      if (plan.mode === "pipeline") throw new ChatError(400, "단계 진행에서는 순서를 바꾸지 않습니다.");
      const next = seatIds ? reorderSeats(plan, seatIds) : null;
      if (!next) throw new ChatError(400, "자리를 다시 골라 주세요.");
      writeMeeting(db, conversationId, next);
    });
    notifyConversation(conversationId);
    advanceMeeting(conversationId);
    return respond();
  }

  if (action === "seatModel") {
    // 자리의 대상·모델·강도를 바꾼다(간사 자리 "f" 와 단계 자리도). 회의를 만들 때와 같은 확인을 거친다.
    // 상태는 바꾸지 않는다 — 지금 발언은 시작할 때의 설정으로 끝까지 가고, 그 자리의 다음 발언부터 새 설정을 쓴다.
    // 실패해 멈춘 자리를 바꾸고 "이어서"를 하면 그 차례를 새 설정으로 다시 한다(차례는 넘어가지 않았다).
    if (typeof raw.seatId !== "string") throw new ChatError(400, "자리를 다시 골라 주세요.");
    const seatId = raw.seatId;
    const before = seatOf(current, seatId);
    if (!before) throw new ChatError(400, "자리를 다시 골라 주세요.");
    // target 을 비우면 지금 대상 그대로. model·effort 를 비우면 그 대상의 기본값이다(회의를 만들 때와 같다).
    const resolved = await resolveSeat({ target: raw.target ?? before.target, model: raw.model, effort: raw.effort }, new Map());
    tx((db) => {
      const plan = getMeetingPlan(db, conversationId)!;
      const seat = seatOf(plan, seatId);
      if (!seat) throw new ChatError(400, "자리를 다시 골라 주세요.");
      const { target: _target, targetLabel: _label, model: _model, effort: _effort, ...kept } = seat;
      void _target; void _label; void _model; void _effort;
      const changed: MeetingSeat = { ...kept, target: resolved.target, ...(resolved.targetLabel ? { targetLabel: resolved.targetLabel } : {}), ...(resolved.model ? { model: resolved.model } : {}), ...(resolved.effort ? { effort: resolved.effort } : {}) };
      // 대상이 바뀌면 자동으로 붙었던 이름("Codex", "Codex 2")만 새 대상 이름으로 바꾼다. 사용자가 적은 이름은 그대로 둔다.
      if (seat.target !== changed.target && isAutoSeatName(seat.name, seatTargetLabel(seat))) {
        const others = seatId === FACILITATOR_SEAT_ID ? [] : plan.seats.filter((s) => s.id !== seatId).map((s) => s.name);
        changed.name = autoSeatName(seatTargetLabel(changed), others);
      }
      const next: StoredMeeting =
        seatId === FACILITATOR_SEAT_ID
          ? { ...plan, facilitator: { type: "seat", seat: changed } }
          : { ...plan, seats: plan.seats.map((s) => (s.id === seatId ? changed : s)) };
      writeMeeting(db, conversationId, next);
    });
    notifyConversation(conversationId);
    advanceMeeting(conversationId);
    return respond();
  }

  if (action === "remark") {
    const clientRequestId = parseClientRequestId(raw.clientRequestId);
    const text = typeof raw.text === "string" ? raw.text.trim() : "";
    const attachments = readTx((db) => resolveAttachmentIds(db, raw.attachmentIds));
    if (!text && !attachments.length) throw new ChatError(400, "보낼 내용을 입력해 주세요.");
    if (text.length > CHAT_LIMITS.maxTextChars) throw new ChatError(400, `한 번에 ${CHAT_LIMITS.maxTextChars.toLocaleString()}자까지 보낼 수 있습니다.`);
    const extra = raw.rounds === undefined || raw.rounds === null ? 1 : parseRounds(raw.rounds, "더할 바퀴 수");
    // 글과 함께 온 발언 방식: 이 글로 시작하는 차례가 그 방식으로 돈다(보낼 때 화면에 보이던 방식). 단계 진행과 자동 회의가 도는 중에는 쓰지 않는다.
    const speak = parseSpeak(raw.speak);
    const turn = tx((db) => {
      const again = db.prepare(`SELECT * FROM chat_turns WHERE client_request_id = ?`).get(clientRequestId) as Row | undefined;
      if (again) {
        const found = rowToTurn(again);
        if (found.conversationId !== conversationId) throw new ChatError(409, "다른 대화에서 이미 쓴 접수 번호입니다.");
        return found;
      }
      const stored = getMeetingPlan(db, conversationId)!;
      const plan = speak && stored.mode !== "pipeline" && !stored.auto?.on ? withSpeak(stored, speak) : stored;
      if (plan.state === "ready") {
        // 방에서 보낸 첫 글이 주제(과제)다. 정해 둔 바퀴 수 그대로 시작한다.
        if (!text) throw new ChatError(400, plan.mode === "pipeline" ? "과제를 입력해 주세요." : "주제를 입력해 주세요.");
        const created = insertRemark(db, conversationId, text, clientRequestId, attachments);
        const next: StoredMeeting = { ...plan, topic: text, state: "running", cursor: { round: 1, index: 0 } };
        delete next.passed;
        delete next.roundPlan;
        delete next.note;
        delete next.pending;
        delete next.pendings;
        delete next.failed;
        writeMeeting(db, conversationId, next);
        db.prepare(`UPDATE chat_conversations SET title = ? WHERE id = ?`).run(firstLineTitle(text, attachments), conversationId);
        return created;
      }
      // 열린 회의·단계 진행은 글을 보낼 때마다 한 번씩 더 돈다 — 합계 한도가 없다.
      // 자동 회의도 한도가 없다 — 끝난 뒤의 글은 한 바퀴 돌고 간사가 결론을 다시 쓴다.
      const capped = !plan.open && plan.mode !== "pipeline" && !plan.auto;
      if (capped && plan.state === "done" && plan.rounds + extra > MEETING_LIMITS.maxRounds) {
        throw new ChatError(400, `바퀴 수는 모두 합쳐 ${MEETING_LIMITS.maxRounds}까지입니다.`);
      }
      const created = insertRemark(db, conversationId, text, clientRequestId, attachments);
      if (plan.state !== "running") {
        const next: StoredMeeting = { ...plan, state: "running", ...(plan.state === "done" ? { rounds: plan.rounds + extra } : {}) };
        delete next.note;
        delete next.pending;
        delete next.pendings;
        delete next.failed;
        writeMeeting(db, conversationId, next);
      } else if (plan !== stored) writeMeeting(db, conversationId, plan);
      else touchConversation(db, conversationId);
      return created;
    });
    notifyConversation(conversationId);
    advanceMeeting(conversationId);
    return respond(turn);
  }

  tx((db) => {
    const plan = getMeetingPlan(db, conversationId)!;
    if (plan.state === "ready") throw new ChatError(409, plan.mode === "pipeline" ? "과제를 먼저 입력해 주세요." : "주제를 먼저 입력해 주세요.");
    const next: StoredMeeting = { ...plan, state: "running" };
    delete next.note;
    delete next.pending;
    delete next.pendings;
    delete next.failed;
    if (action === "resume") {
      if (plan.state !== "stopped" && plan.state !== "error") throw wrongState("멈춘 회의에서만");
    } else if (action === "next") {
      if (plan.state !== "waiting") throw wrongState("내 차례에서만");
    } else if (action === "more") {
      if (plan.state === "running") throw wrongState("진행 중에는 안 됨");
      // 자동 회의가 도는 중에는 간사가 바퀴를 정한다. 상한(최대 바퀴)을 넘겨 늘리지 않는다.
      if (plan.auto?.on) throw new ChatError(409, "자동 회의가 도는 중에는 바퀴를 더하지 않습니다. 이어서를 누르면 간사가 이어 갑니다.");
      const extra = raw.rounds === undefined || raw.rounds === null ? 1 : parseRounds(raw.rounds, "더할 바퀴 수");
      const capped = !plan.open && plan.mode !== "pipeline" && !plan.auto;
      if (capped && plan.rounds + extra > MEETING_LIMITS.maxRounds) throw new ChatError(400, `바퀴 수는 모두 합쳐 ${MEETING_LIMITS.maxRounds}까지입니다.`);
      next.rounds = plan.rounds + extra;
    } else if (action === "conclude") {
      if (plan.mode === "pipeline") throw new ChatError(400, "단계 진행에서는 결론 정리를 쓰지 않습니다. 마지막 단계의 결과가 결론입니다.");
      if (plan.state === "running") throw wrongState("진행 중에는 안 됨");
      if (typeof raw.seatId !== "string" || !seatOf(plan, raw.seatId)) throw new ChatError(400, "결론을 맡길 자리를 다시 골라 주세요.");
      next.conclude = raw.seatId;
    } else {
      throw new ChatError(400, "알 수 없는 조작입니다.");
    }
    writeMeeting(db, conversationId, next);
  });
  notifyConversation(conversationId);
  advanceMeeting(conversationId);
  ensureTicker();
  return respond();
}
