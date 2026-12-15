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
  return [...plan.seats, ...(plan.facilitator.type === "seat" ? [plan.facilitator.seat] : [])]
    .filter(s => !s.off).map(s => ({ seatId: s.id, name: s.name, tool: s.target, role: s.role, files: canMake(s) }));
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
      participants, seatId, steps: results, current, feedback: team.feedback,
      folder: participants.find(p => p.seatId === seatId)?.files ? plan.workDir : undefined,
      files: files.filter(f => f.size > 0).slice(0, 100).map(f => f.path) }),
    inputs,
    team.phase === "plan" ? t("team.planPrompt") + '\n{"steps":[{"seatId":"s1","task":"...","produce":true},{"seatId":"s2","task":"...","produce":false}]}'
      : team.phase === "review" ? t("team.reviewPrompt") + '\n{"approved":true,"evidence":"...","files":["..."]}'
      : t("team.workPrompt") + "\n" + JSON.stringify(current),
  ].join("\n\n");
}

export function beginTeam(plan: StoredMeeting, decision: string): StoredMeeting {
  return { ...plan, state: "running", team: { phase: "plan", steps: [], index: 0, decision: decision.slice(-8000) } };
}

export function finishTeam(input: StoredMeeting, run: Run, files: ChatWorkFile[]): StoredMeeting {
  const team = input.team!;
  const plan = { ...input };
  delete plan.pending;
  delete plan.note;
  const stop = (note: string): StoredMeeting => ({ ...plan, state: "error", note });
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
    const steps = team.steps.map((s, i) => i === team.index ? { ...s, runId: run.id, written } : s);
    const index = team.index + 1;
    return { ...plan, team: { ...team, index, steps, phase: index === steps.length ? "review" : "work" } };
  }
  const review = readDecision(run.text);
  if (typeof review.approved !== "boolean" || typeof review.evidence !== "string" || !review.evidence.trim()) return stop(t("team.badReview"));
  const evidence = review.evidence.trim().slice(0, 2000);
  if (!review.approved) {
    const fix = team.steps.findLast(s => s.produce);
    if (!fix || team.feedback) return stop(t("team.rejected") + " " + evidence);
    const steps = [...team.steps, { seatId: fix.seatId, name: fix.name, produce: true, task: t("team.fix") + " " + evidence }];
    return { ...plan, team: { ...team, steps, feedback: evidence, phase: "work", index: steps.length - 1 } };
  }
  const created = new Set(team.steps.filter(s => s.produce).flatMap(s => s.written ?? []));
  if (!Array.isArray(review.files) || !review.files.length || !review.files.every(p =>
    typeof p === "string" && created.has(p) && files.some(f => f.path === p && f.size > 0))) return stop(t("team.missing"));
  return { ...plan, state: "done", team: { ...team, phase: "done", evidence, files: [...new Set<string>(review.files)] } };
}
