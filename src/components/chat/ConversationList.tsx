"use client";

import { useMemo, useState } from "react";
import { ChevronsRight, Plus, Search, Users, X } from "lucide-react";
import type { ChatConversationSummary } from "@/lib/chat/types";
import { ICON_BUTTON, TargetLogo, relativeTime, useTargetNames } from "./agentVisual";

const MAX_LOGOS = 4;

/**
 * 오른쪽 대화 목록. 머리: 새 대화 · 회의실 · 검색 · 접기(또는 닫기).
 * 줄: 답한 도구 배지(최대 4) · (회의실이면 작은 아이콘) · 제목 · 실행 중 점 · 상대시간.
 */
export function ConversationList({
  conversations,
  activeId,
  onSelect,
  onNew,
  onMeeting,
  loadError,
  now,
  onCollapse,
  onClose,
}: {
  conversations: ChatConversationSummary[];
  activeId: string | null;
  onSelect: (id: string) => void;
  onNew: () => void;
  /** 회의 준비 화면 열기. */
  onMeeting: () => void;
  loadError: string | null;
  now: number;
  /** 데스크톱: 목록 접기. */
  onCollapse?: () => void;
  /** 모바일 시트: 닫기. */
  onClose?: () => void;
}) {
  const naming = useTargetNames();
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState("");
  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return needle ? conversations.filter((item) => (item.title || "새 대화").toLowerCase().includes(needle)) : conversations;
  }, [conversations, query]);

  return (
    <nav className="flex h-full min-h-0 min-w-0 flex-col" aria-label="대화 목록" style={{ background: "var(--chat-surface)", color: "var(--chat-text)" }}>
      <div className="@container flex min-w-0 items-center gap-1 border-b px-2.5 py-2" style={{ borderColor: "var(--chat-border)" }}>
        {searchOpen ? (
          <>
            <label className="relative flex min-w-0 flex-1 items-center">
              <span className="sr-only">대화 제목 검색</span>
              <Search aria-hidden="true" className="pointer-events-none absolute left-2.5 h-3.5 w-3.5" style={{ color: "var(--chat-text-muted)" }} />
              <input
                autoFocus
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                onKeyDown={(event) => { if (event.key === "Escape") { event.stopPropagation(); setQuery(""); setSearchOpen(false); } }}
                placeholder="대화 제목 검색"
                className="min-h-11 w-full min-w-0 rounded-md border pl-8 pr-2 text-[16px] transition-colors duration-150 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--chat-focus)] sm:min-h-8 sm:text-xs"
                style={{ borderColor: "var(--chat-accent)", background: "var(--chat-surface-muted)", color: "var(--chat-text)" }}
              />
            </label>
            <button type="button" onClick={() => { setQuery(""); setSearchOpen(false); }} className={ICON_BUTTON} style={{ color: "var(--chat-text-secondary)" }} aria-label="검색 닫기" title="검색 닫기">
              <X aria-hidden="true" className="h-3.5 w-3.5" />
            </button>
          </>
        ) : (
          <>
            <button
              type="button"
              onClick={onNew}
              className="inline-flex min-h-11 shrink-0 items-center gap-1 rounded-md px-2.5 text-xs font-semibold transition-[filter,opacity] duration-150 hover:brightness-110 active:opacity-70 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--chat-focus)] sm:min-h-8"
              style={{ background: "var(--chat-accent)", color: "var(--chat-bg)" }}
              title="새 대화 — 모든 모델의 세션을 새로 시작합니다"
            >
              <Plus aria-hidden="true" className="h-3.5 w-3.5" />
              새 대화
            </button>
            {/* 목록 폭이 좁을 때(768px 화면의 15rem 목록)는 아이콘만 — 글자까지 넣으면 머리줄이 넘친다. 폭은 화면이 아니라 이 줄의 실제 폭으로 본다.
                터치 화면(sm 미만)은 버튼이 44px 씩이라 글자를 넣을 수 있는 폭이 더 크다. */}
            <button
              type="button"
              onClick={onMeeting}
              className="inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center gap-1 rounded-md border px-1 text-xs font-semibold transition-colors duration-150 hover:bg-[var(--chat-surface-muted)] active:opacity-70 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--chat-focus)] @[19.5rem]:px-2 sm:min-h-8 sm:min-w-7 sm:@[16rem]:px-2"
              style={{ borderColor: "var(--chat-border)", color: "var(--chat-accent)" }}
              aria-label="회의실"
              title="회의실"
            >
              <Users aria-hidden="true" className="h-3.5 w-3.5" />
              <span className="hidden @[19.5rem]:inline sm:@[16rem]:inline" aria-hidden="true">회의실</span>
            </button>
            <span className="min-w-0 flex-1" />
            <button type="button" onClick={() => setSearchOpen(true)} className={ICON_BUTTON} style={{ color: "var(--chat-text-secondary)" }} aria-label="대화 검색 열기" title="대화 검색">
              <Search aria-hidden="true" className="h-3.5 w-3.5" />
            </button>
            {onCollapse && (
              <button type="button" onClick={onCollapse} className={ICON_BUTTON} style={{ color: "var(--chat-text-muted)" }} aria-label="대화 목록 접기" title="목록 접기">
                <ChevronsRight aria-hidden="true" className="h-3.5 w-3.5" />
              </button>
            )}
            {onClose && (
              <button type="button" onClick={onClose} className={ICON_BUTTON} style={{ color: "var(--chat-text-secondary)" }} aria-label="대화 목록 닫기" title="닫기">
                <X aria-hidden="true" className="h-4 w-4" />
              </button>
            )}
          </>
        )}
      </div>
      {loadError && <p className="px-3 pt-2 text-xs" style={{ color: "var(--chat-text-secondary)" }}>{loadError}</p>}
      <ul className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden px-2 py-1">
        {filtered.map((conversation) => {
          const active = conversation.id === activeId;
          const participants = (conversation.participants ?? []).slice(0, MAX_LOGOS);
          const extra = (conversation.participants?.length ?? 0) - participants.length;
          const title = conversation.title || "새 대화";
          return (
            <li key={conversation.id}>
              <button
                type="button"
                onClick={() => onSelect(conversation.id)}
                aria-current={active ? "true" : undefined}
                title={title}
                className="flex min-h-11 w-full min-w-0 items-center gap-1.5 rounded-md px-2 text-left transition-colors duration-150 hover:bg-[var(--chat-surface-muted)] active:opacity-70 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[var(--chat-focus)] md:min-h-9"
                style={{ background: active ? "var(--chat-accent-soft)" : undefined }}
              >
                {participants.length > 0 && (
                  <span className="flex shrink-0 items-center gap-0.5" aria-label={`답한 모델: ${(conversation.participants ?? []).map((id) => naming.label(id)).join(", ")}`}>
                    {participants.map((id) => <TargetLogo key={id} target={id} size={14} />)}
                    {extra > 0 && <span className="text-[9px] tabular-nums" style={{ color: "var(--chat-text-muted)" }}>+{extra}</span>}
                  </span>
                )}
                {conversation.kind === "meeting" && (
                  <span role="img" aria-label="회의실" title="회의실" className="inline-flex shrink-0" style={{ color: "var(--chat-text-muted)" }}>
                    <Users aria-hidden="true" className="h-3 w-3" />
                  </span>
                )}
                <span className={`min-w-0 flex-1 truncate text-[13px] ${active ? "font-semibold" : "font-medium"}`} style={{ color: active ? "var(--chat-accent)" : "var(--chat-text)" }}>{title}</span>
                {conversation.running && (
                  <span title="답하는 중" aria-label="답하는 중" className="inline-flex h-1.5 w-1.5 shrink-0 rounded-full bg-current motion-safe:animate-pulse" style={{ color: "var(--chat-ok)" }} />
                )}
                <span className="shrink-0 text-[10px] tabular-nums" style={{ color: "var(--chat-text-muted)" }}>{relativeTime(conversation.updatedAt, now)}</span>
              </button>
            </li>
          );
        })}
        {filtered.length === 0 && !loadError && (
          <li className="px-3 py-8 text-center text-xs" style={{ color: "var(--chat-text-muted)" }}>{query.trim() ? "맞는 대화가 없습니다." : "아직 대화가 없습니다."}</li>
        )}
      </ul>
    </nav>
  );
}
