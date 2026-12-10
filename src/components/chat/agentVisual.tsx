"use client";

import { createContext, useContext, useMemo } from "react";
import {
  CHAT_TOOL_IDS,
  isServiceId,
  isToolId,
  serviceColorSlot,
  targetLabel,
  type ChatRun,
  type ChatTargetId,
  type ChatTargetInfo,
  type ChatToolId,
} from "@/lib/chat/types";

/**
 * 대상 표시. 로고 그림을 쓰지 않고 둥근 사각 안에 글자 하나를 토큰 색으로 그린다.
 * 도구는 정해진 글자(C / X / A), 서비스는 이름의 첫 글자와 서비스마다 다른 색이다.
 * 진행 상태는 그 위에 입힌다: 생각 중은 테두리가 돌고, 답하는 중은 테두리가 깜빡이고, 끝나면 모서리 점(완료·오류·중단).
 */
const TOOL_BADGE: Record<ChatToolId, { letter: string; color: string }> = {
  claude: { letter: "C", color: "var(--chat-tool-claude)" },
  codex: { letter: "X", color: "var(--chat-tool-codex)" },
  agy: { letter: "A", color: "var(--chat-tool-agy)" },
};

/** 서비스 배지 색. 기존 토큰과 그 혼합만 쓴다. 자리 번호는 서비스 id 에서 나온다(serviceColorSlot). */
const SERVICE_COLORS: readonly string[] = [
  "var(--chat-tool-local)",
  "var(--chat-ok)",
  "color-mix(in srgb, var(--chat-tool-local) 50%, var(--chat-warn))",
  "var(--chat-text-secondary)",
  "color-mix(in srgb, var(--chat-ok) 50%, var(--chat-tool-claude))",
  "color-mix(in srgb, var(--chat-tool-agy) 50%, var(--chat-tool-codex))",
];

/** 칩처럼 좁은 자리에 쓰는 도구의 짧은 이름(전체 이름은 title·aria-label 로). 서비스는 이름을 그대로 쓴다. */
const TOOL_SHORT_LABEL: Record<ChatToolId, string> = {
  claude: "Claude",
  codex: "Codex",
  agy: "Agy",
};

/** 배지의 글자와 색. 서비스는 이름의 첫 글자(영문은 대문자). */
export function targetBadge(id: ChatTargetId, name: string): { letter: string; color: string } {
  if (isToolId(id)) return TOOL_BADGE[id];
  const first = Array.from(name.trim())[0] ?? "?";
  return { letter: first.toUpperCase(), color: SERVICE_COLORS[serviceColorSlot(id)] ?? SERVICE_COLORS[0] };
}

/**
 * 서비스 이름과 순서. 이름은 지금 설정의 이름과 기록에 남은 이름(지운 서비스의 옛 답)을 합친 것이고,
 * order 는 지금 고를 수 있는 서비스의 순서다. ChatApp 이 넣는다.
 */
export interface TargetNames {
  names: Readonly<Record<string, string | undefined>>;
  order: readonly string[];
}

const TargetNamesContext = createContext<TargetNames>({ names: {}, order: [] });

export const TargetNamesProvider = TargetNamesContext.Provider;

export interface TargetNaming {
  /** 전체 이름. */
  label: (id: ChatTargetId) => string;
  /** 좁은 자리에 쓰는 이름. */
  short: (id: ChatTargetId) => string;
  /** 놓는 순서: 도구 셋, 그 뒤에 서비스(설정의 순서), 지금 목록에 없는 서비스는 맨 뒤. */
  rank: (id: ChatTargetId) => number;
}

export function useTargetNames(): TargetNaming {
  const { names, order } = useContext(TargetNamesContext);
  return useMemo(
    () => ({
      label: (id) => targetLabel(id, names),
      short: (id) => (isToolId(id) ? TOOL_SHORT_LABEL[id] : targetLabel(id, names)),
      rank: (id) => {
        if (isToolId(id)) return CHAT_TOOL_IDS.indexOf(id);
        const at = order.indexOf(id);
        return CHAT_TOOL_IDS.length + (at < 0 ? order.length + 1 : at);
      },
    }),
    [names, order]
  );
}

export type AgentState = "idle" | "thinking" | "writing" | "done" | "error" | "interrupted";

export const AGENT_STATE_LABEL: Record<AgentState, string> = {
  idle: "대기",
  thinking: "생각 중",
  writing: "답하는 중",
  done: "완료",
  error: "오류",
  interrupted: "중단됨",
};

export const AGENT_STATE_COLOR: Record<AgentState, string> = {
  idle: "var(--chat-text-muted)",
  thinking: "var(--chat-accent)",
  writing: "var(--chat-accent)",
  done: "var(--chat-ok)",
  error: "var(--chat-warn)",
  interrupted: "var(--chat-idle)",
};

export function runAgentState(run: ChatRun | undefined): AgentState {
  if (!run) return "idle";
  if (run.status === "running") return run.text ? "writing" : "thinking";
  if (run.status === "done") return "done";
  if (run.status === "error") return "error";
  return "interrupted";
}

/** 글자 배지의 안쪽(둥근 사각 + 글자). 접근성 이름은 바깥에서 붙인다. */
function BadgeFace({ target, name, size }: { target: ChatTargetId; name: string; size: number }) {
  const badge = targetBadge(target, name);
  return (
    <span
      aria-hidden="true"
      className="inline-flex shrink-0 select-none items-center justify-center rounded-[28%] font-bold leading-none"
      style={{
        width: size,
        height: size,
        fontSize: Math.max(8, Math.round(size * 0.58)),
        color: badge.color,
        background: `color-mix(in srgb, ${badge.color} 16%, var(--chat-surface))`,
        boxShadow: `inset 0 0 0 1px color-mix(in srgb, ${badge.color} 45%, transparent)`,
      }}
    >
      {badge.letter}
    </span>
  );
}

export function AgentAvatar({ target, state, size = 28, className = "", name }: { target: ChatTargetId; state: AgentState; size?: number; className?: string; name?: string }) {
  const naming = useTargetNames();
  const label = name ?? naming.label(target);
  const color = AGENT_STATE_COLOR[state];
  const active = state === "thinking" || state === "writing";
  const ring = Math.max(1.5, Math.round(size / 14));
  const dot = Math.max(6, Math.round(size * 0.32));
  return (
    <span
      role="img"
      aria-label={`${label} · ${AGENT_STATE_LABEL[state]}`}
      className={`relative inline-flex shrink-0 items-center justify-center ${className}`}
      style={{ width: size, height: size, color }}
    >
      <span className="inline-flex transition-transform duration-150" style={{ transform: active ? "scale(0.82)" : undefined }}>
        <BadgeFace target={target} name={label} size={Math.round(size * 0.78)} />
      </span>
      {state === "thinking" && (
        <span
          className="absolute inset-0 rounded-full motion-safe:animate-spin"
          style={{ border: `${ring}px solid color-mix(in srgb, currentColor 18%, transparent)`, borderTopColor: "currentColor" }}
          aria-hidden="true"
        />
      )}
      {state === "writing" && (
        <span className="absolute inset-0 rounded-full motion-safe:animate-pulse" style={{ border: `${ring}px solid currentColor` }} aria-hidden="true" />
      )}
      {(state === "done" || state === "error" || state === "interrupted") && (
        <span
          className="absolute -bottom-px -right-px rounded-full bg-current"
          style={{ width: dot, height: dot, border: "1.5px solid var(--chat-surface)" }}
          aria-hidden="true"
        />
      )}
    </span>
  );
}

/** 상태 없이 대상만 가리키는 작은 배지(목록·칩·버튼 안). name 을 주면 그 이름으로, 없으면 알려진 이름으로 그린다. */
export function TargetLogo({ target, size = 16, className = "", name }: { target: ChatTargetId; size?: number; className?: string; name?: string }) {
  const naming = useTargetNames();
  const label = name ?? naming.label(target);
  return (
    <span role="img" aria-label={label} className={`inline-flex shrink-0 ${className}`}>
      <BadgeFace target={target} name={label} size={size} />
    </span>
  );
}

/** 1234 → "1.2k". 모르는 값은 null(0 으로 채우지 않는다). */
export function formatTokens(value: number | undefined): string | null {
  if (value === undefined || value === null || !Number.isFinite(value) || value < 0) return null;
  if (value < 1000) return String(Math.round(value));
  if (value < 1_000_000) return `${(value / 1000).toFixed(value < 10_000 ? 1 : 0)}k`;
  return `${(value / 1_000_000).toFixed(1)}M`;
}

export function formatElapsed(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}초`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  if (minutes < 60) return rest ? `${minutes}분 ${rest}초` : `${minutes}분`;
  return `${Math.floor(minutes / 60)}시간 ${minutes % 60}분`;
}

export function runElapsed(run: ChatRun, now: number): string | null {
  const started = Date.parse(run.startedAt);
  if (!Number.isFinite(started)) return null;
  const ended = run.finishedAt ? Date.parse(run.finishedAt) : now;
  return Number.isFinite(ended) ? formatElapsed(ended - started) : null;
}

/** 모델 id → 화면 이름. 목록에 없으면 id 그대로. 비면 null. */
export function modelLabel(target: ChatTargetInfo | undefined, modelId: string | undefined): string | null {
  if (!modelId) return null;
  return target?.models?.find((option) => option.id === modelId)?.label ?? modelId;
}

/** 답 머리에 보일 "모델 · 강도". 모델을 비웠으면 도구가 알려 준 실제 모델, 그것도 없으면 "기본". */
export function describeRunModel(target: ChatTargetInfo | undefined, run: ChatRun): string {
  // 서비스: 고른 이름과 서버가 답했다고 알려 준 이름이 다르면 둘 다 보인다(조용히 바뀌지 않게).
  if (isServiceId(run.target) && run.model && run.servedModel && run.servedModel !== run.model) return `${run.servedModel} (요청 ${run.model})`;
  const model = modelLabel(target, run.model) ?? run.servedModel ?? "기본";
  return run.effort ? `${model} · ${run.effort}` : model;
}

export function relativeTime(iso: string, now: number): string {
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return "";
  const minutes = Math.floor((now - at) / 60_000);
  if (minutes < 1) return "방금";
  if (minutes < 60) return `${minutes}분`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}시간`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}일`;
  const date = new Date(at);
  return `${date.getMonth() + 1}/${date.getDate()}`;
}

export function formatBytes(size: number): string {
  if (!Number.isFinite(size) || size < 0) return "";
  if (size < 1024) return `${size}B`;
  if (size < 1024 * 1024) return `${Math.round(size / 1024)}KB`;
  return `${(size / 1024 / 1024).toFixed(1)}MB`;
}

/** 작은 아이콘 버튼 공통 모양. 모바일은 44px 터치 영역. */
export const ICON_BUTTON =
  "inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-md transition-colors duration-150 hover:bg-[var(--chat-surface-muted)] active:opacity-70 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[var(--chat-focus)] disabled:opacity-40 sm:min-h-7 sm:min-w-7";

/** 서버의 한 줄 상태가 상태 라벨과 같은 말("생각 중" 등)이면 겹쳐 보이지 않게 뺀다. */
export function extraStatusText(run: ChatRun | undefined): string | null {
  const text = run?.status === "running" ? run.statusText?.trim() : "";
  if (!text) return null;
  return (Object.values(AGENT_STATE_LABEL) as string[]).includes(text) ? null : text;
}
