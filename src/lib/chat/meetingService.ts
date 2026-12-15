import { canMake, finishTeam } from "./teamRelay.ts";
import { inventory, recoveredOutputs } from "./workFiles.ts";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { resolveAttachmentIds } from "./attachments.ts";
import { appendEvent, getConversation, getMeetingPlan, getRun, getTurn, lastEventId, listRunningRuns, listRuns, listTurns, nowIso, readTx, rowToTurn, touchConversation, tx, type Row } from "./db.ts";
import { FACILITATOR_SEAT_ID, WRITER_SEAT_ID, beginAgentCycle, autoSeatName, isAutoSeatName, nameSeats, passedSeatIds, publicMeeting, reorderSeats, seatOf, seatTargetLabel, type StoredMeeting } from "./meetingPlan.ts";
import { ensureTicker, notifyConversation, stopRun } from "./runner.ts";
import {
  ChatError,
  advanceMeeting,
  applyFinishedStep,
  checkTeamRun,
  findCreatingEventId,
  firstLineTitle,
  meetingWorkDir,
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
  MEETING_OUTPUTS,
  isServiceId,
  type ChatTargetId,
  type ChatTargetInfo,
  type ChatTurn,
  type CreateMeetingResponse,
  type MeetingActionResponse,
  type MeetingAuto,
  type MeetingFacilitator,
  type MeetingOutput,
  type MeetingSeat,
  type MeetingSpeak,
  type MeetingWriter,
} from "./types.ts";
import { t } from "./i18n/index.ts";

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
  if (typeof value !== "string") throw new ChatError(400, t("error.fieldFormat", { what }));
  const one = value.replace(/\s+/g, " ").trim();
  if (one.length > max) throw new ChatError(400, t("error.fieldMax", { what, max }));
  return one || undefined;
}

function parseRounds(value: unknown, what = t("field.rounds")): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > MEETING_LIMITS.maxRounds) {
    throw new ChatError(400, t("error.roundsRange", { what, max: MEETING_LIMITS.maxRounds }));
  }
  return value;
}

/** 발언 방식. 없으면 undefined, 모르는 값은 400. */
function parseSpeak(value: unknown): MeetingSpeak | undefined {
  if (value === undefined || value === null) return undefined;
  if (value !== "parallel" && value !== "sequential") throw new ChatError(400, t("error.speakMode"));
  return value;
}

/** 여러 줄 글(목표·규칙). 줄바꿈은 두고 앞뒤 공백만 뗀다. */
function cleanText(value: unknown, max: number, what: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new ChatError(400, t("error.fieldFormat", { what }));
  const text = value.replace(/\r\n?/g, "\n").trim();
  if (text.length > max) throw new ChatError(400, t("error.fieldMax", { what, max }));
  return text || undefined;
}

/** 자동 회의 설정. 목표는 있어야 하고, 최대 바퀴는 1 ~ MEETING_LIMITS.autoMaxRounds(없으면 기본값). */
function parseAuto(value: unknown): MeetingAuto | null {
  if (value === undefined || value === null) return null;
  const raw = asObject(value);
  if (!raw) throw new ChatError(400, t("error.autoFormat"));
  const goal = cleanText(raw.goal, MEETING_LIMITS.maxGoalChars, t("field.goal"));
  if (!goal && raw.execute !== true) throw new ChatError(400, t("error.autoGoal"));
  const rules = cleanText(raw.rules, MEETING_LIMITS.maxRulesChars, t("field.rules"));
  const maxRounds = raw.maxRounds === undefined || raw.maxRounds === null ? MEETING_LIMITS.autoDefaultRounds : raw.maxRounds;
  if (typeof maxRounds !== "number" || !Number.isInteger(maxRounds) || maxRounds < 1 || maxRounds > MEETING_LIMITS.autoMaxRounds) {
    throw new ChatError(400, t("error.autoMaxRounds", { max: MEETING_LIMITS.autoMaxRounds }));
  }
  return { goal: goal ?? "", ...(raw.execute === true ? { execute: true } : {}), ...(rules ? { rules } : {}), maxRounds, on: true };
}

/** 자리 하나를 확인하고, 실제로 실행할 모델·강도를 채운다(모델을 꼭 골라야 하는 도구는 기본 모델을 적어 둔다 — 회의 도중 기본값이 바뀌어도 같은 모델로 돈다). */
async function resolveSeat(raw: unknown, infos: Map<ChatTargetId, ChatTargetInfo>): Promise<Omit<MeetingSeat, "id" | "name"> & { name?: string }> {
  const obj = asObject(raw);
  if (!obj) throw new ChatError(400, t("error.seatFormat"));
  const selection = parseSelection({ id: obj.target, model: obj.model, effort: obj.effort });
  let info = infos.get(selection.id);
  if (!info) {
    info = await targetInfo(selection.id);
    infos.set(selection.id, info);
  }
  if (!info.available) throw new ChatError(400, `${info.label}: ${info.reason ?? t("target.unavailableNow")}`, { target: selection.id });
  const { effort } = validateSelection(selection, info);
  const model = selection.model ?? (info.requiresModel ? info.defaultModel : undefined);
  const name = cleanLine(obj.name, MEETING_LIMITS.maxNameChars, t("field.name"));
  const role = cleanLine(obj.role, MEETING_LIMITS.maxRoleChars, t("field.role"));
  // 서비스 자리에는 지금의 서비스 이름을 적어 둔다 — 서비스를 지운 뒤에도 회의록에 이 이름으로 남는다.
  const targetLabel = isServiceId(selection.id) ? info.label : undefined;
  return { target: selection.id, ...(targetLabel ? { targetLabel } : {}), ...(model ? { model } : {}), ...(effort ? { effort } : {}), ...(name ? { name } : {}), ...(role ? { role } : {}) };
}

/** 만들 것. 비우면 undefined(회의록), 모르는 값은 400. 정해진 순서로 겹치지 않게 돌려준다. */
function parseOutputs(value: unknown): MeetingOutput[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || !value.length || value.some((v) => !MEETING_OUTPUTS.includes(v as MeetingOutput))) throw new ChatError(400, t("error.outputsAgain"));
  return MEETING_OUTPUTS.filter((o) => value.includes(o));
}

/**
 * 고른 작성자를 읽는다. writer(회의에 없는 도구·모델)는 회의를 만들 때와 같은 규칙으로 확인한다.
 * 돌려주는 함수는 저장할 때(트랜잭션 안) 지금 계획에 맞춰 작성자를 만든다 — 이름은 다른 자리와 겹치지 않게 붙인다.
 */
async function parseWriter(raw: RawObject): Promise<(plan: StoredMeeting) => MeetingWriter> {
  const wrong = () => new ChatError(400, t("error.concludeSeat"));
  if (raw.writer === undefined || raw.writer === null) {
    const seatId = raw.seatId;
    if (typeof seatId !== "string") throw wrong();
    return (plan) => {
      if (!seatOf(plan, seatId)) throw wrong();
      return { ...plan.writer, seatId };
    };
  }
  const picked = asObject(raw.writer);
  if (!picked || (raw.seatId !== undefined && raw.seatId !== null)) throw wrong();
  const { name: _name, role: _role, ...seat } = await resolveSeat({ target: picked.target, model: picked.model, effort: picked.effort }, new Map());
  void _name;
  void _role;
  return (plan) => {
    const taken = [...plan.seats.map((s) => s.name), ...(plan.facilitator.type === "seat" ? [plan.facilitator.seat.name] : [])];
    return { seatId: WRITER_SEAT_ID, seat: { ...seat, id: WRITER_SEAT_ID, name: autoSeatName(seatTargetLabel(seat), taken) } };
  };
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
      if (!plan || !conversation) throw new ChatError(409, t("error.requestIdOther"));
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

  if (raw.topic !== undefined && raw.topic !== null && typeof raw.topic !== "string") throw new ChatError(400, t("error.topicFormat"));
  const topic = typeof raw.topic === "string" ? raw.topic.trim() : "";
  if (topic.length > CHAT_LIMITS.maxTextChars) throw new ChatError(400, t("error.topicMax", { max: CHAT_LIMITS.maxTextChars.toLocaleString() }));
  if (raw.mode !== undefined && raw.mode !== "meeting" && raw.mode !== "pipeline") throw new ChatError(400, t("error.modeFormat"));
  const pipeline = raw.mode === "pipeline";
  // 바퀴 수와 간사를 모두 비우면 열린 회의다 — 채팅처럼 사용자 글마다 한 번씩 돈다.
  const open = !pipeline && (raw.rounds === undefined || raw.rounds === null) && (raw.facilitator === undefined || raw.facilitator === null);
  const auto = parseAuto(raw.auto);
  if (auto?.execute && !auto.goal && topic) auto.goal = topic.slice(0, MEETING_LIMITS.maxGoalChars);
  if (auto && pipeline) throw new ChatError(400, t("error.pipelineNoAuto"));
  if (auto && asObject(raw.facilitator)?.type !== "seat") throw new ChatError(400, t("error.autoNeedsFacilitator"));
  const speak = parseSpeak(raw.speak);
  // 자동 회의는 바퀴 수를 따로 받지 않는다 — 최대 바퀴가 곧 상한이다.
  const rounds = auto ? auto.maxRounds : pipeline || open ? 1 : parseRounds(raw.rounds ?? 1);
  if (!Array.isArray(raw.seats) || raw.seats.length < MEETING_LIMITS.minSeats || raw.seats.length > MEETING_LIMITS.maxSeats) {
    throw new ChatError(400, t("error.seatCount", { min: MEETING_LIMITS.minSeats, max: MEETING_LIMITS.maxSeats }));
  }
  const attachments = readTx((db) => resolveAttachmentIds(db, raw.attachmentIds));
  const infos = new Map<ChatTargetId, ChatTargetInfo>();
  const resolved = [];
  for (const entry of raw.seats) resolved.push(await resolveSeat(entry, infos));
  const names = nameSeats(resolved);
  const seats: MeetingSeat[] = resolved.map((seat, i) => ({ ...seat, id: `s${i + 1}`, name: names[i] }));
  if (pipeline) {
    const blank = seats.findIndex((s) => !s.role);
    if (blank >= 0) throw new ChatError(400, t("error.stepRoleMissing", { step: blank + 1, name: seats[blank].name }));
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
  } else throw new ChatError(400, t("error.facilitatorFormat"));

  const workerInput = asObject(raw.auto)?.workers;
  if (workerInput !== undefined) {
    if (!auto?.execute || !Array.isArray(workerInput) || workerInput.length > MEETING_LIMITS.maxSeats) {
      throw new ChatError(400, t("team.workerFormat"));
    }
    const workers = [];
    for (const row of workerInput) workers.push(await resolveSeat(row, infos));
    const names = nameSeats(workers);
    auto.workers = workers.map((s, i) => ({ ...s, id: "r" + (i + 1), name: names[i] }));
  }
  if (auto?.execute && !auto.workers?.some(canMake) && !seats.some(canMake) && !(facilitator.type === "seat" && canMake(facilitator.seat))) {
    throw new ChatError(400, t("team.needTools"));
  }
  const conversationId = randomUUID();
  const base = { ...(pipeline ? { mode: "pipeline" as const } : {}), workDir: meetingWorkDir(conversationId), ...(open ? { open: true } : {}), seats, facilitator, rounds, cursor: { round: 1, index: 0 }, ...(speak === "parallel" && !pipeline ? { speak } : {}), ...(auto ? { auto } : {}) };
  const makeWorkDir = (dir: string | undefined) => {
    // 참석자(단계)들이 함께 쓰는 작업 폴더. 만들지 못해도 진행은 한다 — 폴더가 필요한 단계가 스스로 만들거나 실패를 적는다.
    if (!dir) return;
    try { fs.mkdirSync(dir, { recursive: true }); } catch { /* 아래 단계가 사실대로 보고한다 */ }
  };

  if (!topic) {
    // 방만 연다. 주제는 방에 들어가 채팅하듯 보내는 첫 글(remark)이 된다. 붙임은 그 글에 붙인다.
    if (attachments.length) throw new ChatError(400, t("error.attachWithTopic"));
    const plan: StoredMeeting = { ...base, createRequestId: clientRequestId, topic: "", state: "ready" };
    const opened = tx((db) => {
      if (db.prepare(`SELECT id FROM chat_conversations WHERE kind = 'meeting' AND json_extract(plan_json, '$.createRequestId') = ?`).get(clientRequestId)) return null;
      const now = nowIso();
      const title = `${pipeline ? t("mode.pipeline") : t("mode.meeting")} · ${seats.map((s) => s.name).join(", ")}`.slice(0, 40);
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

function requireAgent(plan: StoredMeeting) {
  if (plan.auto && seatOf(plan, FACILITATOR_SEAT_ID)?.off && plan.seats.every((s) => s.off)) {
    throw new ChatError(400, t("error.noAgent"));
  }
}

export async function meetingAction(conversationId: string, body: unknown): Promise<MeetingActionResponse> {
  const raw = asObject(body) ?? {};
  const action = raw.action;
  const found = readTx((db) => (getConversation(db, conversationId) ? getMeetingPlan(db, conversationId) : undefined));
  if (found === undefined) throw new ChatError(404, t("error.conversationMissing"));
  if (!found) throw new ChatError(400, t("error.notMeeting"));
  // 어떤 조작이든 계획을 읽기 전에, 이미 끝난 발언을 먼저 계획에 반영한다 — 발언이 끝난 직후·진행 타이머가 돌기 전에 온 조작이
  // 그 발언을 모른 채 계획을 고쳐 쓰면(멈춤이 "말하는 중"을 지우는 등) 같은 자리가 다시 말하게 된다. 새 발언은 여기서 시작하지 않는다.
  await settleMeeting(conversationId);
  const current = readTx((db) => getMeetingPlan(db, conversationId))!;
  const respond = (turn?: ChatTurn): MeetingActionResponse =>
    readTx((db) => ({ meeting: publicMeeting(getMeetingPlan(db, conversationId)!), ...(turn ? { turn } : {}), lastEventId: lastEventId(db, conversationId) }));
  const wrongState = (allowed: string) => new ChatError(409, t("error.wrongState", { allowed }));

  if (current.team && current.team.phase !== "done" &&
      !(current.state !== "running" && (action === "seatModel" || action === "seat")) &&
      action !== "stop" && action !== "resume" && !(action === "remark" && (raw.interrupt === true || current.state !== "running"))) {
    throw new ChatError(409, t("team.locked"));
  }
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
      const next: StoredMeeting = kept.state === "done" ? { ...kept } : { ...kept, state: "stopped", note: t("meeting.note.stopped") };
      delete next.replacing;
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
          if ((!kept.team && pending.step.round !== kept.cursor.round) || run?.status !== "done" || !run.text.trim()) continue;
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
    if (current.mode === "pipeline") throw new ChatError(400, t("error.pipelineOrderOnly"));
    const mode = parseSpeak(raw.mode);
    if (!mode) throw new ChatError(400, t("error.speakMode"));
    tx((db) => {
      const plan = getMeetingPlan(db, conversationId)!;
      if (plan.auto && !seatOf(plan, FACILITATOR_SEAT_ID)?.off) throw new ChatError(409, t("error.autoDecidesMode"));
      writeMeeting(db, conversationId, withSpeak(plan, mode));
    });
    notifyConversation(conversationId);
    return respond();
  }

  if (action === "seat") {
    // 자리를 켜고 끈다. 상태는 바꾸지 않는다 — 지금 말하는 발언은 끝까지 가고, 다음 차례부터 건너뛴다.
    if (typeof raw.seatId !== "string" || typeof raw.active !== "boolean") throw new ChatError(400, t("error.seatToggle"));
    const seatId = raw.seatId;
    const active = raw.active;
    tx((db) => {
      const plan = getMeetingPlan(db, conversationId)!;
      const chair = !!plan.auto && seatId === FACILITATOR_SEAT_ID;
      const seat = chair ? seatOf(plan, seatId) : plan.seats.find((s) => s.id === seatId);
      if (!seat) throw new ChatError(400, t("error.seatAgain"));
      if (!plan.auto && !active && plan.seats.every((s) => s.id === seatId || s.off)) throw new ChatError(400, t("error.oneSeatOn"));
      const changed = { ...seat };
      if (active) delete changed.off;
      else changed.off = true;
      writeMeeting(db, conversationId, chair
        ? { ...plan, facilitator: { type: "seat", seat: changed } }
        : { ...plan, seats: plan.seats.map((s) => s.id === seatId ? changed : s) });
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
      if (plan.mode === "pipeline") throw new ChatError(400, t("error.pipelineNoReorder"));
      const next = seatIds ? reorderSeats(plan, seatIds) : null;
      if (!next) throw new ChatError(400, t("error.seatAgain"));
      writeMeeting(db, conversationId, next);
    });
    notifyConversation(conversationId);
    advanceMeeting(conversationId);
    return respond();
  }

  if (action === "writer") {
    // 작성자만 정해 둔다. 상태는 바꾸지 않는다 — 자동 회의의 결론과 다음 작성 맡기기가 이 값을 쓴다.
    if (current.mode === "pipeline") throw new ChatError(400, t("error.pipelineNoWriter"));
    const writerFor = await parseWriter(raw);
    tx((db) => {
      const plan = getMeetingPlan(db, conversationId)!;
      writeMeeting(db, conversationId, { ...plan, writer: writerFor(plan) });
    });
    notifyConversation(conversationId);
    return respond();
  }

  if (action === "addSeat") {
    // 회의 중에 참석자를 더한다. 맨 뒤에 앉고, 이번 바퀴에서 아직 차례가 오지 않았으면 이번 바퀴부터 말한다.
    // 단계 진행은 순서가 곧 작업이라 더하지 않는다.
    if (current.mode === "pipeline") throw new ChatError(400, t("error.pipelineNoAdd"));
    const resolved = await resolveSeat({ target: raw.target, model: raw.model, effort: raw.effort }, new Map());
    tx((db) => {
      const plan = getMeetingPlan(db, conversationId)!;
      if (plan.seats.length >= MEETING_LIMITS.maxSeats) throw new ChatError(400, t("error.seatCount", { min: MEETING_LIMITS.minSeats, max: MEETING_LIMITS.maxSeats }));
      const taken = [...plan.seats.map((s) => s.name), ...(plan.facilitator.type === "seat" ? [plan.facilitator.seat.name] : []), ...(plan.writer?.seat ? [plan.writer.seat.name] : [])];
      const { name: _name, ...rest } = resolved;
      void _name;
      const seat: MeetingSeat = { ...rest, id: `s-${randomUUID()}`, name: autoSeatName(seatTargetLabel(rest), taken) };
      writeMeeting(db, conversationId, { ...plan, seats: [...plan.seats, seat] });
    });
    notifyConversation(conversationId);
    advanceMeeting(conversationId);
    return respond();
  }

  if (action === "removeSeat") {
    if (typeof raw.seatId !== "string") throw new ChatError(400, t("error.seatAgain"));
    const seatId = raw.seatId;
    tx((db) => {
      const plan = getMeetingPlan(db, conversationId)!;
      if (plan.mode === "pipeline") throw new ChatError(400, t("error.pipelineNoReorder"));
      if (!plan.seats.some((s) => s.id === seatId)) throw new ChatError(400, t("error.seatAgain"));
      if (plan.seats.length <= MEETING_LIMITS.minSeats) throw new ChatError(400, t("error.removeMinimum", { min: MEETING_LIMITS.minSeats }));
      if (plan.writer?.seatId === seatId || plan.conclude === seatId) throw new ChatError(409, t("error.removeWriter"));
      if (plan.pending?.step.seatId === seatId || plan.pendings?.some((p) => p.step.seatId === seatId)) throw new ChatError(409, t("error.removeSpeaking"));
      const seats = plan.seats.filter((s) => s.id !== seatId);
      if (!plan.auto && seats.every((s) => s.off)) throw new ChatError(400, t("error.oneSeatOn"));
      const passed = passedSeatIds(plan).filter((id) => id !== seatId);
      const next: StoredMeeting = { ...plan, seats, cursor: { ...plan.cursor, index: passed.length }, passed };
      if (next.roundPlan) next.roundPlan = { ...next.roundPlan, order: next.roundPlan.order.filter((id) => id !== seatId) };
      if (next.failed) next.failed = next.failed.filter((failure) => failure.seatId !== seatId);
      if (next.auto?.next?.speakers) {
        const speakers = next.auto.next.speakers.filter((id) => id !== seatId);
        next.auto = { ...next.auto, next: { ...next.auto.next, speakers } };
      }
      writeMeeting(db, conversationId, next);
    });
    notifyConversation(conversationId);
    advanceMeeting(conversationId);
    return respond();
  }

  if (action === "addStep") {
    const resolved = await resolveSeat({ target: raw.target, model: raw.model, effort: raw.effort, role: raw.role }, new Map());
    if (!resolved.role) throw new ChatError(400, t("setup.workMissing"));
    if (typeof raw.index !== "number" || !Number.isInteger(raw.index)) throw new ChatError(400, t("error.stepPosition"));
    const index = raw.index;
    tx((db) => {
      const plan = getMeetingPlan(db, conversationId)!;
      if (plan.mode !== "pipeline") throw new ChatError(400, t("error.stepPosition"));
      if (plan.seats.length >= MEETING_LIMITS.maxSeats) throw new ChatError(400, t("error.seatCount", { min: MEETING_LIMITS.minSeats, max: MEETING_LIMITS.maxSeats }));
      const passed = passedSeatIds(plan);
      const flying = [plan.pending, ...(plan.pendings ?? [])].filter((p) => p != null);
      const minimum = Math.max(passed.length, ...flying.map((p) => plan.seats.findIndex((s) => s.id === p.step.seatId) + 1));
      if (plan.state === "done" || index < minimum || index > plan.seats.length) throw new ChatError(409, t("error.stepPosition"));
      const taken = plan.seats.map((s) => s.name);
      const { name: _name, ...rest } = resolved;
      void _name;
      const seat: MeetingSeat = { ...rest, id: `s-${randomUUID()}`, name: autoSeatName(seatTargetLabel(rest), taken) };
      const seats = [...plan.seats];
      seats.splice(index, 0, seat);
      const stepNumbers = { ...plan.stepNumbers };
      for (const run of listRuns(db, conversationId)) {
        if (!run.meta || run.meta.stepNumber || stepNumbers[run.id]) continue;
        const oldIndex = plan.seats.findIndex((entry) => entry.id === run.meta!.seatId);
        if (oldIndex >= 0) stepNumbers[run.id] = oldIndex + 1;
      }
      writeMeeting(db, conversationId, { ...plan, seats, passed, stepNumbers, cursor: { ...plan.cursor, index: passed.length } });
    });
    notifyConversation(conversationId);
    advanceMeeting(conversationId);
    return respond();
  }

  if (action === "seatModel") {
    // 자리의 대상·모델·강도를 바꾼다(간사 자리 "f" 와 단계 자리도). 회의를 만들 때와 같은 확인을 거친다.
    // 상태는 바꾸지 않는다 — 지금 발언은 시작할 때의 설정으로 끝까지 가고, 그 자리의 다음 발언부터 새 설정을 쓴다.
    // 실패해 멈춘 자리를 바꾸고 "이어서"를 하면 그 차례를 새 설정으로 다시 한다(차례는 넘어가지 않았다).
    if (typeof raw.seatId !== "string") throw new ChatError(400, t("error.seatAgain"));
    const seatId = raw.seatId;
    const before = seatOf(current, seatId);
    if (!before) throw new ChatError(400, t("error.seatAgain"));
    // target 을 비우면 지금 대상 그대로. model·effort 를 비우면 그 대상의 기본값이다(회의를 만들 때와 같다).
    const resolved = await resolveSeat({ target: raw.target ?? before.target, model: raw.model, effort: raw.effort }, new Map());
    tx((db) => {
      const plan = getMeetingPlan(db, conversationId)!;
      const seat = seatOf(plan, seatId);
      if (!seat) throw new ChatError(400, t("error.seatAgain"));
      // 파일을 맡겨 둔 작성자(실패해 멈춘 작성)를 모델 서비스로 바꾸지 못한다 — 서비스는 파일을 만들지 못한다.
      if (plan.conclude === seatId && isServiceId(resolved.target) && plan.write?.outputs.some((o) => o !== "minutes")) throw new ChatError(400, t("error.writerNeedsTool"));
      const { target: _target, targetLabel: _label, model: _model, effort: _effort, ...kept } = seat;
      void _target; void _label; void _model; void _effort;
      const changed: MeetingSeat = { ...kept, target: resolved.target, ...(resolved.targetLabel ? { targetLabel: resolved.targetLabel } : {}), ...(resolved.model ? { model: resolved.model } : {}), ...(resolved.effort ? { effort: resolved.effort } : {}) };
      if (plan.auto && plan.state === "error") delete changed.off;
      // 대상이 바뀌면 자동으로 붙었던 이름("Codex", "Codex 2")만 새 대상 이름으로 바꾼다. 사용자가 적은 이름은 그대로 둔다.
      if (seat.target !== changed.target && isAutoSeatName(seat.name, seatTargetLabel(seat))) {
        const others = seatId === FACILITATOR_SEAT_ID ? [] : [...plan.seats.filter((s) => s.id !== seatId).map((s) => s.name), ...(plan.writer?.seat && seatId !== WRITER_SEAT_ID ? [plan.writer.seat.name] : [])];
        changed.name = autoSeatName(seatTargetLabel(changed), others);
      }
      const next: StoredMeeting =
        plan.auto?.workers?.some(s => s.id === seatId)
          ? { ...plan, auto: { ...plan.auto, workers: plan.auto.workers.map(s => s.id === seatId ? changed : s) } }
          : seatId === FACILITATOR_SEAT_ID
          ? { ...plan, facilitator: { type: "seat", seat: changed } }
          : seatId === WRITER_SEAT_ID
            ? { ...plan, writer: { ...plan.writer!, seat: changed } }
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
    if (!text && !attachments.length) throw new ChatError(400, t("error.textMissing"));
    if (text.length > CHAT_LIMITS.maxTextChars) throw new ChatError(400, t("error.textMax", { max: CHAT_LIMITS.maxTextChars.toLocaleString() }));
    const extra = raw.rounds === undefined || raw.rounds === null ? 1 : parseRounds(raw.rounds, t("field.extraRounds"));
    // 글과 함께 온 발언 방식: 이 글로 시작하는 차례가 그 방식으로 돈다(보낼 때 화면에 보이던 방식). 단계 진행과 자동 회의가 도는 중에는 쓰지 않는다.
    const speak = parseSpeak(raw.speak);
    if (raw.interrupt !== undefined && typeof raw.interrupt !== "boolean") throw new ChatError(400, t("error.seatToggle"));
    const replace: string[] = [];
    const turn = tx((db) => {
      const again = db.prepare(`SELECT * FROM chat_turns WHERE client_request_id = ?`).get(clientRequestId) as Row | undefined;
      if (again) {
        const found = rowToTurn(again);
        if (found.conversationId !== conversationId) throw new ChatError(409, t("error.requestIdOther"));
        return found;
      }
      const stored = getMeetingPlan(db, conversationId)!;
      const plan = speak && stored.mode !== "pipeline" && (!stored.auto || seatOf(stored, FACILITATOR_SEAT_ID)?.off) ? withSpeak(stored, speak) : stored;
      if (raw.facilitatorOnly !== undefined && typeof raw.facilitatorOnly !== "boolean") throw new ChatError(400, t("error.seatToggle"));
      const interrupt = raw.interrupt === true && stored.state === "running";
      if (stored.replacing?.length) throw new ChatError(409, t("send.revising"));
      const facilitatorOnly = raw.facilitatorOnly === true;
      if (facilitatorOnly && (!plan.auto || plan.state === "running" || seatOf(plan, FACILITATOR_SEAT_ID)?.off)) {
        throw new ChatError(409, t(plan.state === "running" ? "error.directBusy" : "error.chairAsleep"));
      }
      if (plan.auto) {
        requireAgent(plan);
        if (plan.state === "running" && plan.auto.direct && !interrupt) throw new ChatError(409, t("error.directBusy"));
      }
      if (plan.state === "ready") {
        // 방에서 보낸 첫 글이 주제(과제)다. 정해 둔 바퀴 수 그대로 시작한다.
        if (!text) throw new ChatError(400, plan.mode === "pipeline" ? t("error.taskMissing") : t("error.topicMissing"));
        const created = insertRemark(db, conversationId, text, clientRequestId, attachments);
        const next: StoredMeeting = { ...plan, topic: text, state: "running", cursor: { round: 1, index: 0 } };
        if (next.auto?.execute && !next.auto.goal) next.auto = { ...next.auto, goal: text.slice(0, MEETING_LIMITS.maxGoalChars) };
        delete next.passed;
        delete next.roundPlan;
        delete next.note;
        delete next.pending;
        delete next.pendings;
        delete next.failed;
        writeMeeting(db, conversationId, beginAgentCycle(next, 0, facilitatorOnly));
        db.prepare(`UPDATE chat_conversations SET title = ? WHERE id = ?`).run(firstLineTitle(text, attachments), conversationId);
        return created;
      }
      // 열린 회의·단계 진행은 글을 보낼 때마다 한 번씩 더 돈다 — 합계 한도가 없다.
      // 자동 회의는 매 지시마다 같은 상한으로 새로 연다. 이어서는 기존 차례를 유지한다.
      const capped = !plan.open && plan.mode !== "pipeline" && !plan.auto;
      if (capped && plan.state === "done" && plan.rounds + extra > MEETING_LIMITS.maxRounds) {
        throw new ChatError(400, t("error.roundsTotal", { max: MEETING_LIMITS.maxRounds }));
      }
      const created = insertRemark(db, conversationId, text, clientRequestId, attachments);
      if (plan.state !== "running") delete plan.activeSeq;
      const resumeTeam = stored.team && stored.team.phase !== "done" && stored.state !== "running";
      if (interrupt || resumeTeam) {
        // Commit the correction and freeze dispatch before any asynchronous cancellation.
        // cursor, completed seats, facilitator assignment and queue survive stop/resume.
        replace.push(...listRunningRuns(db, conversationId).map(r => r.id));
        const revised: StoredMeeting = {
          ...stored, state: "running", activeSeq: created.seq,
          revisionTurns: [...(stored.revisionTurns ?? []), created.seq],
          ...(replace.length ? { replacing: replace } : {}),
        };
        delete revised.note;
        delete revised.pending;
        delete revised.pendings;
        writeMeeting(db, conversationId, revised);
      } else if (plan.open && !plan.auto && plan.mode !== "pipeline" && (plan.state === "running" || plan.followUps?.length)) {
        if (plan.state !== "running") throw new ChatError(409, t("send.resumeQueue"));
        writeMeeting(db, conversationId, {
          ...stored, followUps: [...(stored.followUps ?? []), { seq: created.seq, speak: plan.speak }],
        });
      } else if (plan.auto && plan.state !== "running") {
        const offset = plan.state === "done" ? plan.rounds : plan.cursor.round;
        writeMeeting(db, conversationId, beginAgentCycle(plan, offset, facilitatorOnly));
      } else if (plan.state !== "running") {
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
    if (replace.length) await Promise.all(replace.map(id => stopRun(id, { waitExit: true })));
    advanceMeeting(conversationId);
    return respond(turn);
  }

  // 작성 맡기기: 모델 확인은 기다려야 하므로 저장(트랜잭션) 전에 읽는다. 단계 진행·진행 중 거절은 아래에서 한다.
  const writing = action === "conclude" && current.mode !== "pipeline" && current.state !== "running"
    ? { writerFor: await parseWriter(raw), outputs: parseOutputs(raw.outputs), note: cleanText(raw.note, MEETING_LIMITS.maxWriteNoteChars, t("field.writeNote")) }
    : null;
  tx((db) => {
    const plan = getMeetingPlan(db, conversationId)!;
    if (plan.state === "ready") throw new ChatError(409, plan.mode === "pipeline" ? t("error.taskFirst") : t("error.topicFirst"));
    const next: StoredMeeting = { ...plan, state: "running" };
    delete next.note;
    delete next.pending;
    delete next.pendings;
    delete next.failed;
    if (action === "resume") {
      // A legacy review could exhaust all seats because the attachment preview omitted files.
      // Only honor the latest completed review of this turn, against the current work directory.
      if (plan.state === "error" && plan.team?.phase === "review" && plan.workDir) {
        const last = listRuns(db, conversationId).at(-1);
        if (last?.status === "done" && last.meta?.phase === "review" && last.meta.seatId === FACILITATOR_SEAT_ID &&
            last.turnId === listTurns(db, conversationId).at(-1)?.id && !listRunningRuns(db, conversationId).length) {
          const reviewed = checkTeamRun(db, conversationId, next, last);
          if (reviewed.state === "done") {
            writeMeeting(db, conversationId, reviewed);
            return;
          }
        }
      }
      requireAgent(plan);
      if (plan.auto?.direct && seatOf(plan, plan.auto.direct)?.off) throw new ChatError(409, t("error.seatAgain"));
      if (plan.state !== "stopped" && plan.state !== "error") throw wrongState(t("state.only.stopped"));
      // Old builds stopped when the first 500 paths obscured the downloads. Do not replay a completed step.
      if (plan.state === "error" && plan.team?.phase === "work" && plan.workDir) {
        const last = listRuns(db, conversationId).at(-1);
        if (last?.meta?.stepNumber === plan.team.index + 1 && last.meta.seatId === plan.team.steps[plan.team.index]?.seatId) {
          const files = inventory(plan.workDir);
          const recovered = recoveredOutputs(last, files);
          if (recovered.length) {
            const resumed = finishTeam(next, { ...last, meta: { ...last.meta, files: recovered } }, files);
            if (resumed.state === "running") {
              writeMeeting(db, conversationId, resumed);
              return;
            }
          }
        }
      }
    } else if (action === "next") {
      if (plan.state !== "waiting") throw wrongState(t("state.only.myTurn"));
    } else if (action === "more") {
      if (plan.state === "running") throw wrongState(t("state.only.notRunning"));
      // 자동 회의가 도는 중에는 간사가 바퀴를 정한다. 상한(최대 바퀴)을 넘겨 늘리지 않는다.
      if (plan.auto?.on) throw new ChatError(409, t("error.autoNoMore"));
      const extra = raw.rounds === undefined || raw.rounds === null ? 1 : parseRounds(raw.rounds, t("field.extraRounds"));
      const capped = !plan.open && plan.mode !== "pipeline" && !plan.auto;
      if (capped && plan.rounds + extra > MEETING_LIMITS.maxRounds) throw new ChatError(400, t("error.roundsTotal", { max: MEETING_LIMITS.maxRounds }));
      if (plan.auto) {
        requireAgent(plan);
        if (plan.state !== "done") throw wrongState(t("state.only.notRunning"));
        writeMeeting(db, conversationId, beginAgentCycle(plan, plan.rounds));
        return;
      }
      next.rounds = plan.rounds + extra;
    } else if (action === "conclude") {
      if (plan.mode === "pipeline") throw new ChatError(400, t("error.pipelineNoConclude"));
      if (plan.state === "running" || !writing) throw wrongState(t("state.only.notRunning"));
      const writer = writing.writerFor(plan);
      // 워드·엑셀·PPT 는 명령줄 도구만 만든다. 모델 서비스에는 회의록(글)만 맡긴다.
      const seat = seatOf({ ...plan, writer }, writer.seatId)!;
      if (isServiceId(seat.target) && writing.outputs?.some((o) => o !== "minutes")) throw new ChatError(400, t("error.writerNeedsTool"));
      next.writer = writer;
      next.conclude = writer.seatId;
      if (writing.outputs || writing.note) next.write = { outputs: writing.outputs ?? ["minutes"], ...(writing.note ? { note: writing.note } : {}) };
      else delete next.write;
    } else {
      throw new ChatError(400, t("error.unknownAction"));
    }
    writeMeeting(db, conversationId, next);
  });
  notifyConversation(conversationId);
  advanceMeeting(conversationId);
  ensureTicker();
  return respond();
}
