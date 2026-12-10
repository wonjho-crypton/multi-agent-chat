import { runPhase } from "./appStatus.ts";
import { listRunningRuns, readTx } from "./db.ts";
import { catchUp } from "./runner.ts";
import { CHAT_TOOL_LABEL, isToolId, type ChatAppStatus } from "./types.ts";

/** 한 번에 돌려줄 실행 중인 답의 수. */
const MAX_STATUS_RUNS = 50;

/**
 * 앱 전체에서 실행 중인 답과 각각이 지금 하는 일. 왼쪽 위 상태 표시가 읽는다.
 * 실행 중인 답이 없으면 조회 한 번으로 끝난다.
 */
export async function getAppStatus(): Promise<ChatAppStatus> {
  await catchUp();
  return readTx((db) => {
    const runs = listRunningRuns(db).slice(0, MAX_STATUS_RUNS);
    const titleOf = db.prepare(`SELECT title FROM chat_conversations WHERE id = ?`);
    const titles = new Map<string, string>();
    return {
      running: runs.map((run) => {
        if (!titles.has(run.conversationId)) {
          const row = titleOf.get(run.conversationId) as { title?: unknown } | undefined;
          titles.set(run.conversationId, typeof row?.title === "string" ? row.title : "");
        }
        return {
          runId: run.id,
          conversationId: run.conversationId,
          title: titles.get(run.conversationId) ?? "",
          target: run.target,
          label: run.meta?.seatName ?? run.targetLabel ?? (isToolId(run.target) ? CHAT_TOOL_LABEL[run.target] : run.target),
          ...(run.targetLabel ? { targetLabel: run.targetLabel } : {}),
          phase: runPhase({ text: run.text, phase: run.runtime.phase }),
          startedAt: run.startedAt,
        };
      }),
    };
  });
}
