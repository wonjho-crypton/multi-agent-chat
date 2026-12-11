import { getConversation, getMeetingPlan, listRuns, listTurns, readTx } from "./db.ts";
import { t } from "./i18n/index.ts";
import { streamChatCompletion } from "./openaiCompat.ts";
import { parsePipelineText, type ParsedPipelineStep } from "./pipelineParse.ts";
import { ChatError, listTargets } from "./service.ts";
import { findService, resolveServices, serviceConfig } from "./settings.ts";
import { CHAT_LIMITS, MEETING_LIMITS, isServiceId, isToolId, type ChatTargetId, type ChatTargetInfo, type RelayPlanResponse } from "./types.ts";

/**
 * Hand a meeting (or agent meeting) off to a relay.
 * Reads the meeting record and drafts "what to make" (task) and "which model does which step" (steps).
 * - Planner: a model service the user configured. A service seat of this meeting first, else the first enabled
 *   service with a saved default model. No service → the rule parser below.
 * - If the planner's answer is not usable JSON, the meeting conclusion is split by rule ("Claude does …, Codex does …").
 *   The response always says which way it was made (by · model · note) — nothing is swapped silently.
 * The result only fills the relay setup screen. The user edits it and starts it.
 */

export type RelayPlanner = (input: { system: string; user: string; target: ChatTargetId; model: string }) => Promise<{ model: string; text: string } | null>;

const TRANSCRIPT_CHARS = 10_000;
const CONTEXT_CHARS = 4_000;

const TOOL_STRENGTH: Record<string, string> = {
  claude: "design, writing and editing code and documents, review (uses tools, can create files)",
  codex: "writing, running and testing code, scripts, file outputs (uses tools)",
  agy: "visual outputs such as screens, design and video, exploring alternatives (uses tools)",
};
const SERVICE_STRENGTH = "text-only model service: ideas, drafting, review, summaries (cannot create files)";

function strengthOf(info: ChatTargetInfo): string {
  return isToolId(info.id) ? TOOL_STRENGTH[info.id] ?? "" : SERVICE_STRENGTH;
}

let plannerOverride: RelayPlanner | null = null;
/** Test hook. null → call the configured service. */
export function configureRelayPlanner(planner: RelayPlanner | null) {
  plannerOverride = planner;
}

const defaultPlanner: RelayPlanner = async ({ system, user, target, model }) => {
  const service = findService(target);
  if (!service) return null;
  let text = "";
  const result = await streamChatCompletion(
    { config: serviceConfig(service), model, messages: [{ role: "user", content: `${system}\n\n${user}` }], signal: AbortSignal.timeout(90_000) },
    { onDelta: (piece) => { text += piece; } },
  );
  return { model: result.model || model, text };
};

/** Picks the planner: a service seat of the meeting with a model, else the first enabled service with a default model. */
function pickPlanner(seats: readonly { target: ChatTargetId; model?: string }[], available: readonly ChatTargetId[]): { target: ChatTargetId; model: string } | null {
  for (const seat of seats) {
    if (isServiceId(seat.target) && seat.model && available.includes(seat.target)) return { target: seat.target, model: seat.model };
  }
  for (const service of resolveServices()) {
    if (service.enabled && service.defaultModel && available.includes(service.id)) return { target: service.id, model: service.defaultModel };
  }
  return null;
}

/** Pulls the JSON block out of the planner's answer. null when it cannot be used. */
export function parsePlannerJson(text: string, allowed: readonly ChatTargetId[]): { task: string; steps: ParsedPipelineStep[] } | null {
  const body = text.replace(/<think>[\s\S]*?<\/think>/g, "");
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  let parsed: unknown;
  try { parsed = JSON.parse(body.slice(start, end + 1)); } catch { return null; }
  if (!parsed || typeof parsed !== "object") return null;
  const raw = parsed as { task?: unknown; steps?: unknown };
  if (!Array.isArray(raw.steps)) return null;
  const steps: ParsedPipelineStep[] = [];
  for (const entry of raw.steps) {
    if (!entry || typeof entry !== "object") continue;
    const { target, role } = entry as { target?: unknown; role?: unknown };
    const id = typeof target === "string" ? target.trim() : "";
    if (!allowed.includes(id as ChatTargetId)) continue;
    const roleText = typeof role === "string" ? role.replace(/\s+/g, " ").trim().slice(0, MEETING_LIMITS.maxRoleChars) : "";
    if (!roleText) continue;
    steps.push({ target: id as ChatTargetId, role: roleText });
  }
  if (steps.length < MEETING_LIMITS.minSeats) return null;
  return { task: typeof raw.task === "string" ? raw.task.trim() : "", steps: steps.slice(0, MEETING_LIMITS.maxSeats) };
}

function tail(text: string, limit: number): string {
  return text.length <= limit ? text : `(…)\n${text.slice(text.length - limit)}`;
}

export async function planRelayFromMeeting(conversationId: string): Promise<RelayPlanResponse> {
  const snapshot = readTx((db) => {
    const conversation = getConversation(db, conversationId);
    if (!conversation) throw new ChatError(404, t("error.conversationNotFound"));
    const plan = getMeetingPlan(db, conversationId);
    if (conversation.kind !== "meeting" || !plan) throw new ChatError(409, t("relay.error.notMeeting"));
    if (plan.mode === "pipeline") throw new ChatError(400, t("relay.error.alreadyRelay"));
    return { conversation, plan, turns: listTurns(db, conversationId), runs: listRuns(db, conversationId) };
  });
  const { conversation, plan, turns, runs } = snapshot;
  if (runs.some((r) => r.status === "running")) throw new ChatError(409, t("relay.error.running"));
  const targets = await listTargets();
  const names = Object.fromEntries(targets.map((info) => [info.id, info.label]));
  const lines: string[] = [];
  let conclusion = "";
  for (const turn of turns) {
    if (turn.text.trim()) lines.push(`(user) ${turn.text.trim()}`);
    for (const run of runs.filter((r) => r.turnId === turn.id && r.status === "done" && r.text.trim())) {
      const who = run.meta ? `${run.meta.part === "conclude" ? "conclusion · " : ""}${run.meta.seatName}` : names[run.target] ?? run.target;
      lines.push(`(${who}) ${run.text.trim()}`);
      if (run.meta?.part === "conclude") conclusion = run.text.trim();
    }
  }
  if (!lines.length) throw new ChatError(400, t("relay.error.empty"));
  const lastSpeech = [...runs].reverse().find((r) => r.status === "done" && r.text.trim());
  const basis = conclusion || lastSpeech?.text.trim() || "";
  const usable = targets.filter((info) => info.available);
  const allowed = usable.map((info) => info.id);
  if (allowed.length === 0) throw new ChatError(409, t("relay.error.noTargets"));
  const topic = plan.auto?.goal ? `${plan.topic}\nGoal: ${plan.auto.goal}` : plan.topic;

  const system = [
    "You split a meeting's outcome into relay steps.",
    "Plan a relay that turns what the meeting decided into real outputs (code, documents, files, material). Each step takes the previous step's result and continues.",
    `Available models and what they do well:\n${usable.map((info) => `- ${info.id} (${info.label}): ${strengthOf(info)}`).join("\n")}`,
    `${MEETING_LIMITS.minSeats}–${Math.min(5, MEETING_LIMITS.maxSeats)} steps. The same model may take several steps. Ending with a review or wrap-up step is good.`,
    "Write each role as one concrete sentence: what it receives and what it hands on. Do not invent work the meeting did not discuss. Write the roles in the meeting's language.",
    'Answer with one JSON object only: {"task":"one or two sentences for the whole relay","steps":[{"target":"<id from the list>","role":"..."}]}',
  ].join("\n\n");
  const user = [`Meeting topic: ${topic || "(none)"}`, conclusion ? `Meeting conclusion:\n${tail(conclusion, CONTEXT_CHARS)}` : null, `Meeting record:\n${tail(lines.join("\n\n"), TRANSCRIPT_CHARS)}`]
    .filter(Boolean)
    .join("\n\n");

  let result: { task: string; steps: ParsedPipelineStep[] } | null = null;
  let by: RelayPlanResponse["by"] = "model";
  let model: string | undefined;
  let note: string;
  const planner = pickPlanner(plan.seats, allowed);
  if (!planner && !plannerOverride) note = t("relay.note.noPlanner");
  else {
    const choice = planner ?? { target: allowed[0], model: "" };
    try {
      const answer = await (plannerOverride ?? defaultPlanner)({ system, user, target: choice.target, model: choice.model });
      if (!answer) note = t("relay.note.noPlanner");
      else {
        model = answer.model;
        result = parsePlannerJson(answer.text, allowed);
        note = result ? t("relay.note.byModel", { model: answer.model }) : t("relay.note.unreadable", { model: answer.model });
      }
    } catch (error) {
      note = t("relay.note.callFailed", { reason: error instanceof Error ? error.message : "?" });
    }
  }
  if (!result) {
    by = "rule";
    // The rule reads the conclusion, else the user's last message ("Claude does …, Codex does …").
    const ruleBasis = conclusion || [...turns].reverse().find((turn) => turn.text.trim())?.text.trim() || "";
    const services = targets.filter((info) => isServiceId(info.id)).map((info) => ({ id: info.id, name: info.label }));
    const parsed = parsePipelineText(ruleBasis, services);
    const steps = parsed.steps.filter((step) => allowed.includes(step.target) && step.role.trim()).slice(0, MEETING_LIMITS.maxSeats);
    if (steps.length < MEETING_LIMITS.minSeats) throw new ChatError(422, `${note} ${t("relay.error.ruleFailed")}`);
    result = { task: "", steps };
  }
  const reference = basis
    ? `\n\n${t(conclusion ? "relay.reference.conclusion" : "relay.reference.last", { title: conversation.title })}\n${tail(basis, CONTEXT_CHARS)}`
    : "";
  const task = (result.task || topic || conversation.title).trim();
  return {
    steps: result.steps,
    lead: `${task}${reference}`.slice(0, CHAT_LIMITS.maxTextChars),
    by,
    ...(model && by === "model" ? { model } : {}),
    note,
    sourceConversationId: conversationId,
  };
}
