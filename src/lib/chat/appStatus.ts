import { messageMap } from "./i18n/index.ts";
import type { ChatAppStatusRun, ChatRunPhase } from "./types.ts";

/**
 * 왼쪽 위 마스코트가 보여 줄 상태를 정한다. 순수 함수만 둔다(화면·서버가 함께 쓴다).
 * 열린 대화의 실행 상태와 다른 대화의 실행 수를 구분한다.
 */

export type MascotState = "rest" | "thinking" | "working" | "compacting" | "busy" | "tired";

/** 동시에 실행 중인 답이 이 수 이상이면 "일이 많음". */
export const BUSY_RUN_COUNT = 3;
/** 동시에 실행 중인 답이 이 수 이상이면 "일이 너무 많음". */
export const TIRED_RUN_COUNT = 5;

export const MASCOT_STATE_LABEL: Readonly<Record<MascotState, string>> = messageMap({
  rest: "mascot.rest",
  thinking: "phase.thinking",
  working: "phase.working",
  compacting: "phase.compacting",
  busy: "mascot.busy",
  tired: "mascot.tired",
});

export const RUN_PHASE_LABEL: Readonly<Record<ChatRunPhase, string>> = messageMap({
  thinking: "phase.thinking",
  working: "phase.working",
  compacting: "phase.compacting",
});

/**
 * 실행 중인 답 하나가 지금 하는 일.
 * 도구가 대화를 정리하는 중이라고 알렸으면 정리 중, 답 글이 나오고 있거나 도구가 단계 작업(명령 실행·파일 읽기 등)을 하면 작업 중,
 * 아직 아무것도 나오지 않았으면 생각 중.
 */
export function runPhase(run: { text: string; phase?: ChatRunPhase }): ChatRunPhase {
  if (run.phase === "compacting") return "compacting";
  if (run.phase === "working" || run.text.trim()) return "working";
  return "thinking";
}

/** 우선순위: 일이 너무 많음 > 일이 많음 > 대화 정리 중 > 작업 중 > 생각 중 > 쉼. */
export function mascotState(phases: readonly ChatRunPhase[], busyAt: number = BUSY_RUN_COUNT, tiredAt: number = TIRED_RUN_COUNT): MascotState {
  if (phases.length === 0) return "rest";
  if (phases.length >= tiredAt) return "tired";
  if (phases.length >= busyAt) return "busy";
  if (phases.includes("compacting")) return "compacting";
  if (phases.includes("working")) return "working";
  return "thinking";
}

export function conversationMascot(runs: readonly ChatAppStatusRun[], conversationId: string | null): { state: MascotState; otherCount: number } {
  const current = runs.filter((run) => run.conversationId === conversationId);
  return { state: mascotState(current.map((run) => run.phase)), otherCount: runs.length - current.length };
}

/**
 * 상태를 다시 물어볼 간격(ms). 실행 중인 답이 있으면 짧게, 없으면 길게 — 쉬는 동안 서버를 자주 부르지 않는다.
 * 쉬는 간격은 다른 탭·기기에서 보낸 답이 여기 나타나기까지 걸리는 가장 긴 시간이기도 하다.
 */
export const STATUS_POLL_MS = { running: 1200, idle: 6000 } as const;

export function statusPollMs(runningCount: number, localRunning: boolean): number {
  return runningCount > 0 || localRunning ? STATUS_POLL_MS.running : STATUS_POLL_MS.idle;
}
