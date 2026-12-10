"use client";

import type { ChatRun, ChatTargetId } from "@/lib/chat/types";
import { AGENT_STATE_COLOR, AGENT_STATE_LABEL, AgentAvatar, extraStatusText, runAgentState, runElapsed, useTargetNames } from "./agentVisual";
import { t } from "@/lib/chat/i18n";

/**
 * 헤더 왼쪽 위의 로고 줄. 이 대화에 참여했거나 지금 고른 대상마다
 * 로고(상태에 따라 테두리 움직임·점 색) + 이름 + 상태(실행 중이면 statusText·경과 시간).
 * 좁은 화면(sm 미만)에서는 로고와 상태 표시만 남긴다.
 */
export function AgentStrip({
  ids,
  latest,
  now,
}: {
  ids: ChatTargetId[];
  latest: Partial<Record<ChatTargetId, ChatRun>>;
  now: number;
}) {
  const naming = useTargetNames();
  if (ids.length === 0) return null;
  const compact = ids.length >= 3;
  return (
    <ul className="flex min-w-0 shrink items-center gap-1.5 sm:gap-3" aria-label={t("strip.label")}>
      {ids.map((id) => {
        const run = latest[id];
        const state = runAgentState(run);
        const running = run?.status === "running";
        const elapsed = run && running ? runElapsed(run, now) : null;
        const detail = [AGENT_STATE_LABEL[state], extraStatusText(run), elapsed].filter(Boolean).join(" · ");
        const name = naming.label(id);
        return (
          <li key={id} className="flex min-w-0 items-center gap-1.5" title={`${name} · ${detail}`}>
            <AgentAvatar target={id} state={state} size={28} />
            <span className={`min-w-0 flex-col leading-tight ${compact ? "hidden lg:flex" : "hidden sm:flex"}`}>
              <span className="max-w-[16ch] truncate text-[11px] font-semibold" style={{ color: "var(--chat-text)" }}>{name}</span>
              <span className={`truncate text-[10px] tabular-nums ${ids.length <= 2 ? "max-w-[28ch]" : "max-w-[16ch]"}`} style={{ color: AGENT_STATE_COLOR[state] }}>{detail}</span>
            </span>
            <span className="sr-only">{`${name}: ${detail}`}</span>
          </li>
        );
      })}
    </ul>
  );
}
