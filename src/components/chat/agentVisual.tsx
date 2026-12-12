"use client";

import { createContext, useContext, useMemo, type CSSProperties } from "react";
import {
  CHAT_TOOL_IDS,
  isServiceId,
  isToolId,
  serviceBadgeHue,
  serviceBadgeLetter,
  targetLabel,
  type ChatRun,
  type ChatTargetId,
  type ChatTargetInfo,
  type ChatToolId,
} from "@/lib/chat/types";
import { contextSourceText, contextText, pickMeta, runContext } from "@/lib/chat/modelMeta";
import { messageMap, t } from "@/lib/chat/i18n";

/**
 * 대상 표시. 도구 셋은 그 도구의 로고 그림(public/brands/, 출처는 그 폴더의 SOURCES.md)을 원래 색·비율 그대로 쓴다.
 * 서비스는 로고 파일이 없어 이름으로 만든 배지를 쓴다: 이름의 첫 글자 + 이름에서 정해지는 색(같은 이름이면 늘 같은 색).
 * 진행 상태는 그 위에 입힌다: 생각 중은 테두리가 돌고, 답하는 중은 테두리가 깜빡이고, 끝나면 모서리 점(완료·오류·중단).
 */
export interface ToolLogo {
  src: string;
  /** 그림 안에서 표시가 차지하는 몫에 맞춘 확대(앱 아이콘 PNG 는 둘레에 그림자 여백이 있다). */
  scale: number;
  /** true 면 옅은 바탕판 위에 놓는다(바탕이 투명한 그림 — 어두운 화면과 밝은 화면 모두에서 묻히지 않게). */
  plate: boolean;
}

export const TOOL_LOGO: Record<ChatToolId, ToolLogo> = {
  claude: { src: "/brands/claude.png", scale: 1.25, plate: false },
  codex: { src: "/brands/chatgpt.png", scale: 1.25, plate: false },
  agy: { src: "/brands/antigravity.svg", scale: 1, plate: true },
  grok: { src: "/brands/grok.svg", scale: 1, plate: false },
  copilot: { src: "/brands/copilot.svg", scale: 1, plate: false },
  hermes: { src: "/brands/hermes.svg", scale: 1, plate: false },
  openclaw: { src: "/brands/openclaw.svg", scale: 1, plate: false },
};

/** 서비스 배지의 글자와 색(이름에서 정해진다). 색은 globals.css 의 .chat-svc-badge 가 --svc-hue 로 만든다. */
export function serviceBadge(name: string): { letter: string; hue: number } {
  return { letter: serviceBadgeLetter(name), hue: serviceBadgeHue(name) };
}

/** 칩처럼 좁은 자리에 쓰는 도구의 짧은 이름(전체 이름은 title·aria-label 로). 서비스는 이름을 그대로 쓴다. */
const TOOL_SHORT_LABEL: Record<ChatToolId, string> = {
  claude: "Claude",
  codex: "Codex",
  agy: "Agy",
  grok: "Grok",
  copilot: "Copilot",
  hermes: "Hermes",
  openclaw: "OpenClaw",
};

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

export const AGENT_STATE_LABEL: Readonly<Record<AgentState, string>> = messageMap({
  idle: "state.idle",
  thinking: "state.thinking",
  writing: "state.writing",
  done: "state.done",
  error: "state.error",
  interrupted: "state.interrupted",
});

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

const LOGO_RING = "0 0 0 1px color-mix(in srgb, var(--chat-text-muted) 32%, transparent)";

/** 표시의 안쪽: 도구는 로고 그림, 서비스는 이름 배지. 접근성 이름은 바깥에서 붙인다. */
function BadgeFace({ target, name, size }: { target: ChatTargetId; name: string; size: number }) {
  if (isToolId(target)) {
    const logo = TOOL_LOGO[target];
    return (
      <span
        aria-hidden="true"
        data-logo={target}
        className="relative inline-flex shrink-0 select-none items-center justify-center rounded-[22%]"
        style={{
          width: size,
          height: size,
          // 밝은 바탕의 로고가 밝은 화면에, 투명한 로고가 어두운 화면에 묻히지 않게 가는 테두리와(필요하면) 옅은 바탕판을 둔다.
          boxShadow: LOGO_RING,
          ...(logo.plate ? { background: "color-mix(in srgb, var(--chat-text) 8%, var(--chat-surface))" } : {}),
        }}
      >
        {/* eslint-disable-next-line @next/next/no-img-element -- 작은 고정 그림이라 최적화 경로를 거치지 않는다 */}
        <img
          src={logo.src}
          alt=""
          draggable={false}
          width={size}
          height={size}
          className="pointer-events-none block max-w-none object-contain"
          style={{ width: Math.round(size * logo.scale), height: Math.round(size * logo.scale) }}
        />
      </span>
    );
  }
  const badge = serviceBadge(name);
  return (
    <span
      aria-hidden="true"
      data-badge-hue={badge.hue}
      className="chat-svc-badge inline-flex shrink-0 select-none items-center justify-center rounded-[28%] font-bold leading-none"
      style={{ width: size, height: size, fontSize: Math.max(8, Math.round(size * 0.58)), "--svc-hue": badge.hue } as CSSProperties}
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

/**
 * 상태 없이 대상만 가리키는 작은 표시(목록·칩·버튼 안). name 은 서비스의 이름이다 — 주면 그 이름으로, 없으면 알려진 이름으로 그린다.
 * label 은 접근성 이름만 바꾼다(회의 자리 이름처럼 서비스 이름과 다른 글을 읽어 줄 때).
 */
export function TargetLogo({ target, size = 16, className = "", name, label }: { target: ChatTargetId; size?: number; className?: string; name?: string; label?: string }) {
  const naming = useTargetNames();
  const known = name ?? naming.label(target);
  return (
    <span role="img" aria-label={label ?? known} className={`inline-flex shrink-0 ${className}`}>
      <BadgeFace target={target} name={known} size={size} />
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
  if (seconds < 60) return t("time.seconds", { s: seconds });
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  if (minutes < 60) return rest ? t("time.minutesSeconds", { m: minutes, s: rest }) : t("time.minutes", { m: minutes });
  return t("time.hoursMinutes", { h: Math.floor(minutes / 60), m: minutes % 60 });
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
  const label = target?.models?.find((option) => option.id === modelId)?.label ?? modelId;
  // Gemini 의 모델 ID 는 "models/" 로 시작한다 — 보일 때만 뗀다(보내는 ID 는 그대로).
  return label.startsWith("models/") ? label.slice("models/".length) : label;
}

/**
 * 답 머리에 보일 "모델 · 강도 · context length". 모델을 비웠으면 도구가 알려 준 실제 모델, 그것도 없으면 t("model.default").
 * 강도는 그 실행에 실제로 보낸 값만, context length 는 근거가 있을 때만 붙는다(그 실행이 알려 준 값이 먼저).
 */
export function describeRunModel(target: ChatTargetInfo | undefined, run: ChatRun): string {
  const context = contextText(runContext(target, run));
  // 서비스: 고른 이름과 서버가 답했다고 알려 준 이름이 다르면 둘 다 보인다(조용히 바뀌지 않게).
  if (isServiceId(run.target) && run.model && run.servedModel && run.servedModel !== run.model) return [t("model.servedRequested", { served: run.servedModel, requested: run.model }), context].filter(Boolean).join(" · ");
  const model = modelLabel(target, run.model) ?? run.servedModel ?? t("model.default");
  // 추가한 구독 계정으로 보낸 답이면 그 계정의 이름도 적는다.
  return [model, run.effort, context, run.accountName ? t("account.runLabel", { name: run.accountName }) : null].filter(Boolean).join(" · ");
}

/** 답 머리의 모델 글에 붙이는 풀이(title): 실제 모델 이름과 context length 의 출처. */
export function describeRunModelTitle(target: ChatTargetInfo | undefined, run: ChatRun): string | undefined {
  const context = runContext(target, run);
  const served = run.servedModel && run.servedModel !== modelLabel(target, run.model) ? t("model.actual", { model: run.servedModel }) : null;
  return [served, context ? contextSourceText(context) : null].filter(Boolean).join(" · ") || undefined;
}

export interface PickDetail {
  /** "모델 · 생각 수준". 모델을 비웠고 기본 모델을 모르면 t("model.default"). */
  main: string;
  /** context length("1M"). 근거가 없으면 null. */
  context: string | null;
  /** 둘을 이은 한 줄(title·aria 용). */
  text: string;
  /** context length 의 출처를 풀어 쓴 글. */
  contextTitle?: string;
}

/** 자리·칩처럼 고른 값을 보이는 곳의 "모델 · 생각 수준 · context length". */
export function pickDetail(target: ChatTargetInfo | undefined, pick: { model?: string; effort?: string }): PickDetail {
  const meta = pickMeta(target, pick);
  const main = [meta.model ?? t("model.default"), meta.effort].filter(Boolean).join(" · ");
  const context = contextText(meta.context);
  return { main, context, text: context ? `${main} · ${context}` : main, ...(meta.context ? { contextTitle: contextSourceText(meta.context) } : {}) };
}

export function relativeTime(iso: string, now: number): string {
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return "";
  const minutes = Math.floor((now - at) / 60_000);
  if (minutes < 1) return t("time.now");
  if (minutes < 60) return t("time.minutes", { m: minutes });
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return t("time.hours", { h: hours });
  const days = Math.floor(hours / 24);
  if (days < 7) return t("time.days", { d: days });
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
