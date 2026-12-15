import { isServiceId } from "./types.ts";
import { t } from "./i18n/index.ts";
import type { StoredMeeting } from "./meetingPlan.ts";
import type { ChatRun, ChatWorkFile, TeamRelay, MeetingSeat } from "./types.ts";

type Run = Pick<ChatRun, "id" | "text" | "meta" | "status">;

export function canMake(seat: MeetingSeat) {
  return !isServiceId(seat.target);
}

export function teamSeat(team: TeamRelay) {
  return team.phase === "work" ? team.steps[team.index]?.seatId : "f";
}

function roster(plan: StoredMeeting) {
  return [...(plan.auto?.workers ?? []), ...plan.seats, ...(plan.facilitator.type === "seat" ? [plan.facilitator.seat] : [])]
    .filter(s => !s.off).map(s => ({ seatId: s.id, name: s.name, tool: s.target, model: s.model, role: s.role, preferred: s.id.startsWith("r"), files: canMake(s) }));
}

function readDecision(text: string): Record<string, unknown> {
  const block = text.trim().match(/^(?:\x60{3}(?:json)?\s*)?(\{[\s\S]*\})(?:\s*\x60{3})?$/i);
  if (block) {
    try { return JSON.parse(block[1]); } catch { /* Stop at this step. */ }
  }
  return {};
}

export function teamPrompt(plan: StoredMeeting, runs: Run[], inputs: string, files: ChatWorkFile[]) {
  const team = plan.team!;
  const seatId = teamSeat(team);
  const participants = roster(plan);
  const current = team.steps[team.index];
  const results = team.steps.map(s => {
    const r = runs.find(x => x.id === s.runId);
    return { ...s, result: r?.text.slice(-3000), files: r?.meta?.files?.map(f => f.path) };
  });
  return [
    t("team.bounds"),
    JSON.stringify({ topic: plan.topic, goal: plan.auto?.goal, rules: plan.auto?.rules, decision: team.decision,
      participants, seatId, steps: results, current, feedback: team.feedback, recovery: team.recovery, changes: plan.auto?.changes?.slice(-6),
      folder: participants.find(p => p.seatId === seatId)?.files ? plan.workDir : undefined,
      files: files.filter(f => f.size > 0).slice(0, 100).map(f => f.path) }),
    inputs,
    team.correction ? t("team.checkAgain") + " " + team.correction : "",
    team.recovery ? t("team.partial") : "",
    team.phase === "reassign" ? t("team.handoff")
      : team.phase === "plan" ? t("team.workChoice") + "\n" + t("team.planPrompt") + '\n{"steps":[{"seatId":"s1","task":"...","produce":true},{"seatId":"s2","task":"...","produce":false}]}'
      : team.phase === "review" ? t("team.reviewPrompt") + '\n{"approved":true,"evidence":"...","files":["..."]}\n{"approved":false,"evidence":"...","fixFile":"..."}'
      : t("team.workPrompt") + "\n" + JSON.stringify(current),
  ].join("\n\n");
}

export function beginTeam(plan: StoredMeeting, decision: string): StoredMeeting {
  return { ...plan, state: "running", team: { phase: "plan", steps: [], index: 0, decision: decision.slice(-8000) } };
}

export function finishTeam(input: StoredMeeting, run: Run, files: ChatWorkFile[],
  lookup?: (step: TeamRelay["steps"][number], number: number, missing: ChatWorkFile[]) => ChatWorkFile[]): StoredMeeting {
  const team = { ...input.team! };
  delete team.correction;
  const plan = { ...input };
  delete plan.pending;
  delete plan.note;
  const stop = (note: string): StoredMeeting => ({ ...plan, state: "error", note });
  if (team.phase === "reassign") {
    const decision = readDecision(run.text);
    const step = team.steps[team.index];
    const retired = [...plan.seats, ...(plan.auto?.workers ?? [])].find(s => s.id === step.seatId && s.off);
    const needsFiles = team.steps.slice(team.index).some(s => s.produce && !roster(plan).some(a => a.seatId === s.seatId));
    const assigned = roster(plan).find(s => s.seatId === decision.seatId && (!(step.produce || needsFiles) || s.files) &&
      !(retired && s.tool === retired.target && s.model === retired.model));
    if (!assigned) return stop(t("team.badPlan"));
    const steps = team.steps.map((s, i) => i >= team.index && (s.seatId === step.seatId || !roster(plan).some(a => a.seatId === s.seatId)) && (!s.produce || assigned.files)
      ? { ...s, seatId: assigned.seatId, name: assigned.name } : s);
    const reason = typeof decision.reason === "string" ? decision.reason.slice(0, 180) : step.task;
    if (plan.auto) plan.auto = { ...plan.auto, changes: [...(plan.auto.changes ?? []), t("team.swap", { from: step.name, name: assigned.name, reason })] };
    return { ...plan, state: "running", team: { ...team, phase: "work", steps } };
  }
  if (team.phase === "plan") {
    const { steps: rows, blocked } = readDecision(run.text);
    if (typeof blocked === "string" && blocked.trim()) return stop(blocked.trim().slice(0, 600));
    const allowed = roster(plan);
    if (!Array.isArray(rows) || rows.length < 2 || rows.length > 8) return stop(t("team.badPlan"));
    const steps: TeamRelay["steps"] = [];
    for (const s of rows) {
      const seat = allowed.find(a => a.seatId === s?.seatId);
      if (!seat || typeof s.task !== "string" || !s.task.trim() || s.task.length > 400 ||
          typeof s.produce !== "boolean" || (s.produce && !seat.files)) return stop(t("team.badPlan"));
      steps.push({ seatId: seat.seatId, name: seat.name, task: s.task.trim(), produce: s.produce });
    }
    if (!steps.some(s => s.produce)) return stop(t("team.badPlan"));
    return { ...plan, team: { ...team, steps, phase: "work" } };
  }
  if (team.phase === "work") {
    const current = team.steps[team.index];
    const written = run.meta?.files?.filter(f => f.size > 0 && files.some(now => now.path === f.path && now.size === f.size))
      .map(f => f.path) ?? [];
    if (current.produce && !written.length) return stop(t("team.missing"));
    delete team.recovery;
    const steps = team.steps.map((s, i) => i === team.index ? { ...s, runId: run.id, written } : s);
    const index = team.index + 1;
    return { ...plan, team: { ...team, index, steps, phase: index === steps.length ? "review" : "work" } };
  }
  const review = readDecision(run.text);
  if (typeof review.approved !== "boolean" || typeof review.evidence !== "string" || !review.evidence.trim()) return stop(t("team.badReview"));
  const evidence = review.evidence.trim().slice(0, 2000);
  if (lookup) {
    // Look up only the requested paths and only in completed production runs for this team.
    const requested = new Set(review.approved && Array.isArray(review.files) ? review.files : [review.fixFile]);
    const candidates = files.filter(f => requested.has(f.path));
    team.steps = team.steps.map((step, i) => {
      if (!step.produce || !step.runId) return step;
      const missing = candidates.filter(f => !step.written?.includes(f.path));
      if (!missing.length) return step;
      const extra = lookup(step, i + 1, missing).map(f => f.path);
      return extra.length ? { ...step, written: [...(step.written ?? []), ...extra] } : step;
    });
  }
  if (!review.approved) {
    if (team.feedback) return stop(t("team.rejected") + " " + evidence);
    // The last writer may have prepared only a QA report. Send the actual artifact back to its producer.
    const path = review.fixFile;
    if (path != null && typeof path !== "string") return stop(t("team.badReview"));
    const fix = team.steps.findLast(s => s.produce && (!path || s.written?.includes(path)));
    if (!fix) return stop(t("team.badReview"));
    const fixer = roster(plan).find(s => s.seatId === fix.seatId) ?? roster(plan).find(s => s.files);
    if (!fixer) return stop(t("team.noStaff"));
    const task = [t("team.fix"), path, evidence].filter(Boolean).join(" ");
    const steps = [...team.steps, { seatId: fixer.seatId, name: fixer.name, produce: true, task }];
    return { ...plan, team: { ...team, steps, feedback: evidence, phase: "work", index: steps.length - 1 } };
  }
  const created = new Set(team.steps.filter(s => s.produce).flatMap(s => s.written ?? []));
  if (!Array.isArray(review.files) || !review.files.length || !review.files.every(p =>
    typeof p === "string" && created.has(p) && files.some(f => f.path === p && f.size > 0))) return stop(t("team.missing"));
  return { ...plan, state: "done", team: { ...team, phase: "done", evidence, files: [...new Set<string>(review.files)] } };
}

// Rest only for a recorded failure. A user stop or a one-off directed request is never reassigned.
export function recoverAgent(input: StoredMeeting, seat: MeetingSeat, message: string, run: Run): StoredMeeting {
  if (!input.auto || input.facilitator.type !== "seat") return input;
  const reason = message.slice(0, 200);
  const changes = [...(input.auto.changes ?? []), t("team.recovery", { name: seat.name, reason })].slice(-32);
  const same = (s: MeetingSeat) => s.target === seat.target && (s.model ?? "") === (seat.model ?? "");
  const rest = (s: MeetingSeat) => same(s) ? { ...s, off: true } : s;
  const plan: StoredMeeting = { ...input, seats: input.seats.map(rest),
    auto: { ...input.auto, workers: input.auto.workers?.map(rest), changes } };
  delete plan.pending;
  const exhausted = (): StoredMeeting => ({ ...plan, state: "error", note: t("team.noStaff") });
  const team = input.team;
  // One model can hold both roles. A quota failure affects the chair even when it was working under another seat.
  if (same(input.facilitator.seat)) {
    const candidates = [...plan.seats, ...(team ? plan.auto?.workers ?? [] : [])].filter(s => !s.off);
    const chair = candidates.find(canMake) ?? candidates[0];
    if (!chair) {
      plan.facilitator = { type: "seat", seat: { ...input.facilitator.seat, off: true } };
      return exhausted();
    }
    plan.facilitator = { type: "seat", seat: { ...chair, id: "f" } };
    changes.push(t("team.leadSwap", { name: chair.name }));
  }
  if (!team) {
    if (plan.conclude === seat.id || plan.seats.some(s => s.id === plan.conclude && s.off)) plan.conclude = "f";
    return plan;
  }
  const active = roster(plan);
  if (team.phase !== "work") {
    plan.team = { ...team, correction: undefined };
    return plan;
  }
  const step = team.steps[team.index];
  if (!active.some(a => (!step.produce || a.files) && !(a.tool === seat.target && a.model === seat.model))) return exhausted();
  plan.team = { ...team, phase: "reassign", correction: undefined, recovery: {
    from: seat.name, reason, partial: run.text.slice(-1400), files: run.meta?.files?.map(f => f.path) ?? [],
  } };
  return plan;
}
