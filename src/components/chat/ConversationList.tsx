"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Check, ChevronsRight, Flag, MessageCircle, Plus, Search, Star, Trash2, Users, X } from "lucide-react";
import type { ChatConversationSummary, ConversationFilesResponse } from "@/lib/chat/types";
import { loadWorkFiles, workFileCount } from "./WorkFiles";
import { ICON_BUTTON, TargetLogo, relativeTime, useTargetNames } from "./agentVisual";
import { t } from "@/lib/chat/i18n";

const MAX_LOGOS = 4;
/** 줄 단추(즐겨찾기·지우기): 마우스로는 줄에 올리거나 초점이 있을 때만 또렷하게, 터치 화면·지금 연 줄에서는 늘 또렷하게. */
const ROW_ACTION_FADE = "opacity-40 group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100";
/**
 * 지울지 묻는 줄에서, 회의·단계 진행이 만든 자료가 몇 개이고 지운 뒤에 남는지 적는다: "자료 3개는 남습니다"(회의) / "자료 3개도 지워집니다"(단계 진행).
 * 개수를 읽는 동안에는 onReady(false) 로 지우기 단추를 잠근다 — 무엇이 지워지는지 알기 전에 지우지 않게 한다. 자료가 없으면 아무것도 그리지 않는다.
 */
function DeleteFilesNote({ conversationId, onReady }: { conversationId: string; onReady: (ready: boolean) => void }) {
  const [files, setFiles] = useState<ConversationFilesResponse | "loading" | "failed">("loading");
  useEffect(() => {
    const control = new AbortController();
    onReady(false);
    void loadWorkFiles(conversationId, control.signal).then((next) => {
      if (control.signal.aborted) return;
      setFiles(next ?? "failed");
      onReady(true);
    });
    return () => control.abort();
  }, [conversationId, onReady]);
  if (files === "loading") return null;
  if (files === "failed") return <span role="status" className="break-words pb-1 text-[11px] leading-4" style={{ color: "var(--chat-text-secondary)" }}>{t("files.unknown")}</span>;
  if (!files.files.length) return null;
  const count = workFileCount(files);
  return (
    <span role="status" data-role="delete-files-note" className="break-words pb-1 text-[11px] leading-4" style={{ color: files.keptOnDelete ? "var(--chat-text-secondary)" : "var(--chat-warn)" }}>
      {t(files.keptOnDelete ? "files.kept" : "files.removed", { count })}
    </span>
  );
}

/** 머리의 채팅/회의 바꾸기: 둥근 틀 안 아이콘 두 개, 지금 쪽만 채운다. */
function modeOf(item: ChatConversationSummary): "chat" | "meeting" {
  return item.kind === "meeting" ? "meeting" : "chat";
}

/** 그쪽(채팅/회의)에서 가장 최근에 바뀐 대화(즐겨찾기 순서와 무관하게). */
export function latestOf(conversations: readonly ChatConversationSummary[], mode: "chat" | "meeting"): ChatConversationSummary | null {
  let latest: ChatConversationSummary | null = null;
  for (const item of conversations) if (modeOf(item) === mode && (!latest || item.updatedAt > latest.updatedAt)) latest = item;
  return latest;
}

function ModeSwitch({ mode, onChat, onMeeting }: { mode: "chat" | "meeting"; onChat: () => void; onMeeting: () => void }) {
  const item = (on: boolean) =>
    `inline-flex min-h-10 min-w-10 items-center justify-center rounded-full transition-colors duration-150 active:opacity-70 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[var(--chat-focus)] sm:min-h-7 sm:min-w-8 ${on ? "" : "hover:bg-[var(--chat-surface-muted)]"}`;
  return (
    <div role="radiogroup" aria-label={t("list.mode")} className="inline-flex shrink-0 items-center gap-0.5 rounded-full border p-0.5" style={{ borderColor: "var(--chat-border)", background: "var(--chat-bg)" }}>
      <button type="button" role="radio" aria-checked={mode === "chat"} onClick={onChat} className={item(mode === "chat")} style={mode === "chat" ? { background: "var(--chat-surface-muted)", color: "var(--chat-text)" } : { color: "var(--chat-text-muted)" }} aria-label={t("list.modeChat")} title={t("list.modeChat")} data-role="mode-chat">
        <MessageCircle aria-hidden="true" className="h-4 w-4" />
      </button>
      <button type="button" role="radio" aria-checked={mode === "meeting"} onClick={onMeeting} className={item(mode === "meeting")} style={mode === "meeting" ? { background: "var(--chat-surface-muted)", color: "var(--chat-text)" } : { color: "var(--chat-text-muted)" }} aria-label={t("meeting.room")} title={t("meeting.room")} data-role="mode-meeting">
        <Users aria-hidden="true" className="h-4 w-4" />
      </button>
    </div>
  );
}

/**
 * 오른쪽 대화 목록. 머리: 채팅/회의 바꾸기 · 새로 만들기 · 검색 · 접기(또는 닫기). 목록은 지금 쪽(채팅 또는 회의)의 대화만 보인다.
 * 줄은 두 줄: 첫 줄에 답한 도구 배지(최대 4) · 진행/결론 표시 · 상대시간 · 즐겨찾기 · 지우기, 둘째 줄에 제목.
 * 즐겨찾기한 대화는 맨 위에 모인다. 지우기는 누르면 그 줄 안에서 한 번 더 묻는다.
 */
export function ConversationList({
  conversations,
  activeId,
  onSelect,
  onNew,
  onMeeting,
  onDelete,
  onPin,
  mode,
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
  /** 대화를 지운다. 지우지 못하면 보여 줄 글을 돌려준다. */
  onDelete: (id: string) => Promise<string | null>;
  /** 즐겨찾기를 켜고 끈다. 바꾸지 못하면 보여 줄 글을 돌려준다. */
  onPin: (id: string, pinned: boolean) => Promise<string | null>;
  /** 지금 보고 있는 쪽. 목록은 이 쪽의 대화만 보인다. */
  mode: "chat" | "meeting";
  loadError: string | null;
  now: number;
  /** 데스크톱: 목록 접기. */
  onCollapse?: () => void;
  /** 모바일 시트: 닫기. */
  onClose?: () => void;
}) {
  const switchTo = (next: "chat" | "meeting") => {
    if (next === mode) return;
    const latest = latestOf(conversations, next);
    if (latest) onSelect(latest.id);
    else if (next === "meeting") onMeeting();
    else onNew();
  };
  const naming = useTargetNames();
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState("");
  // 지울지 묻는 중인 줄, 지우는 요청이 가는 중인 줄, 지우지 못한 이유(한 줄).
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  // 묻는 줄이 회의·단계 진행이면 만든 자료의 개수를 읽은 뒤에 지울 수 있다.
  const [filesReady, setFilesReady] = useState(true);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const returnFocusRef = useRef<string | null>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const confirmRowRef = useRef<HTMLLIElement>(null);
  useEffect(() => {
    if (!confirmId) return;
    cancelRef.current?.focus();
    // 묻는 줄 밖을 누르거나 Esc 를 누르면 묻기를 거둔다.
    const cancel = () => {
      setConfirmId(null);
      returnFocusRef.current = confirmId;
    };
    const onPointer = (event: PointerEvent) => {
      if (confirmRowRef.current && !confirmRowRef.current.contains(event.target as Node)) setConfirmId(null);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      cancel();
    };
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [confirmId]);
  const closeConfirm = () => {
    const id = confirmId;
    setConfirmId(null);
    // 묻는 줄을 닫으면 그 줄의 지우기 단추로 초점을 돌려놓는다.
    if (id) returnFocusRef.current = id;
  };
  useEffect(() => {
    const id = returnFocusRef.current;
    if (confirmId || !id) return;
    returnFocusRef.current = null;
    listRef.current?.querySelector<HTMLButtonElement>(`[data-delete-for="${CSS.escape(id)}"]`)?.focus();
  }, [confirmId]);
  const confirmDelete = async (id: string) => {
    if (deletingId) return;
    setDeletingId(id);
    setDeleteError(null);
    const error = await onDelete(id);
    setDeletingId(null);
    setConfirmId(null);
    if (error) {
      setDeleteError(error);
      returnFocusRef.current = id;
    }
  };
  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const sameMode = conversations.filter((item) => modeOf(item) === mode);
    return needle ? sameMode.filter((item) => (item.title || t("conversation.new")).toLowerCase().includes(needle)) : sameMode;
  }, [conversations, query, mode]);
  const togglePin = async (id: string, pinned: boolean) => {
    setDeleteError(null);
    const error = await onPin(id, pinned);
    if (error) setDeleteError(error);
  };

  return (
    <nav className="flex h-full min-h-0 min-w-0 flex-col" aria-label={t("list.title")} style={{ background: "var(--chat-surface)", color: "var(--chat-text)" }}>
      <div className="@container flex min-w-0 items-center gap-1 border-b px-2.5 py-2" style={{ borderColor: "var(--chat-border)" }}>
        {searchOpen ? (
          <>
            <label className="relative flex min-w-0 flex-1 items-center">
              <span className="sr-only">{t("list.search")}</span>
              <Search aria-hidden="true" className="pointer-events-none absolute left-2.5 h-3.5 w-3.5" style={{ color: "var(--chat-text-muted)" }} />
              <input
                autoFocus
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                onKeyDown={(event) => { if (event.key === "Escape") { event.stopPropagation(); setQuery(""); setSearchOpen(false); } }}
                placeholder={t("list.search")}
                className="min-h-11 w-full min-w-0 rounded-md border pl-8 pr-2 text-[16px] transition-colors duration-150 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--chat-focus)] sm:min-h-8 sm:text-xs"
                style={{ borderColor: "var(--chat-accent)", background: "var(--chat-surface-muted)", color: "var(--chat-text)" }}
              />
            </label>
            <button type="button" onClick={() => { setQuery(""); setSearchOpen(false); }} className={ICON_BUTTON} style={{ color: "var(--chat-text-secondary)" }} aria-label={t("list.searchClose")} title={t("list.searchClose")}>
              <X aria-hidden="true" className="h-3.5 w-3.5" />
            </button>
          </>
        ) : (
          <>
            {/* 바꾸면 그쪽의 가장 최근 대화를 연다(없으면 새로 만들기·회의 준비). 새로 만드는 것은 옆의 + 가 한다. */}
            <ModeSwitch mode={mode} onChat={() => switchTo("chat")} onMeeting={() => switchTo("meeting")} />
            <button
              type="button"
              onClick={mode === "meeting" ? onMeeting : onNew}
              className={ICON_BUTTON}
              style={{ color: "var(--chat-accent)" }}
              aria-label={mode === "meeting" ? t("list.newMeeting") : t("list.newTitle")}
              title={mode === "meeting" ? t("list.newMeeting") : t("list.newTitle")}
              data-role="new"
            >
              <Plus aria-hidden="true" className="h-4 w-4" />
            </button>
            <span className="min-w-0 flex-1" />
            <button type="button" onClick={() => setSearchOpen(true)} className={ICON_BUTTON} style={{ color: "var(--chat-text-secondary)" }} aria-label={t("list.searchOpen")} title={t("list.searchShort")}>
              <Search aria-hidden="true" className="h-3.5 w-3.5" />
            </button>
            {onCollapse && (
              <button type="button" onClick={onCollapse} className={ICON_BUTTON} style={{ color: "var(--chat-text-muted)" }} aria-label={t("list.collapse")} title={t("list.collapseShort")}>
                <ChevronsRight aria-hidden="true" className="session-chevron h-3.5 w-3.5" />
              </button>
            )}
            {onClose && (
              <button type="button" onClick={onClose} className={ICON_BUTTON} style={{ color: "var(--chat-text-secondary)" }} aria-label={t("list.close")} title={t("common.close")}>
                <X aria-hidden="true" className="h-4 w-4" />
              </button>
            )}
          </>
        )}
      </div>
      {loadError && <p className="px-3 pt-2 text-xs" style={{ color: "var(--chat-text-secondary)" }}>{loadError}</p>}
      {deleteError && <p role="alert" className="truncate px-3 pt-2 text-xs" style={{ color: "var(--chat-warn)" }} title={deleteError}>{deleteError}</p>}
      <ul ref={listRef} className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden px-2 py-1">
        {filtered.map((conversation) => {
          const active = conversation.id === activeId;
          const participants = (conversation.participants ?? []).slice(0, MAX_LOGOS);
          const extra = (conversation.participants?.length ?? 0) - participants.length;
          const title = conversation.title || t("conversation.new");
          if (confirmId === conversation.id) {
            const busy = deletingId === conversation.id;
            return (
              <li
                key={conversation.id}
                ref={confirmRowRef}
                className="flex min-h-11 min-w-0 items-center gap-1 rounded-md pl-2 md:min-h-9"
                style={{ background: "var(--chat-surface-muted)" }}
              >
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="min-w-0 truncate text-[13px]" style={{ color: "var(--chat-text-muted)" }} title={title}>{title}</span>
                  {conversation.kind === "meeting" && <DeleteFilesNote conversationId={conversation.id} onReady={setFilesReady} />}
                </span>
                <span className="shrink-0 text-xs font-semibold" style={{ color: "var(--chat-text)" }}>{t("list.deleteAsk")}</span>
                <button type="button" onClick={() => void confirmDelete(conversation.id)} disabled={busy || (conversation.kind === "meeting" && !filesReady)} className={ICON_BUTTON} style={{ color: "var(--chat-warn)" }} aria-label={t("list.deleteConfirm", { title })} title={t("common.delete")}>
                  <Check aria-hidden="true" className="h-4 w-4" />
                </button>
                <button ref={cancelRef} type="button" onClick={closeConfirm} disabled={busy} className={ICON_BUTTON} style={{ color: "var(--chat-text-secondary)" }} aria-label={t("list.deleteCancel")} title={t("common.cancel")}>
                  <X aria-hidden="true" className="h-4 w-4" />
                </button>
              </li>
            );
          }
          const pinned = conversation.pinned === true;
          return (
            <li
              key={conversation.id}
              className="group relative my-0.5 min-w-0 rounded-lg transition-colors duration-150 hover:bg-[var(--chat-surface-muted)]"
              style={{ background: active ? "var(--chat-accent-soft)" : undefined }}
            >
              <button
                type="button"
                onClick={() => onSelect(conversation.id)}
                aria-current={active ? "true" : undefined}
                title={title}
                className="flex w-full min-w-0 flex-col gap-0.5 rounded-lg px-2.5 py-2 text-left transition-opacity duration-150 active:opacity-70 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[var(--chat-focus)]"
              >
                {/* 첫 줄: 오른쪽 끝은 즐겨찾기·지우기 단추 자리(단추는 버튼 밖에 겹쳐 놓인다). */}
                <span className="flex min-h-7 min-w-0 items-center gap-1.5 pr-[92px] sm:pr-16">
                  {participants.length > 0 && (
                    <span className="flex shrink-0 items-center gap-0.5" aria-label={t("list.answeredBy", { names: (conversation.participants ?? []).map((id) => naming.label(id)).join(", ") })}>
                      {participants.map((id) => <TargetLogo key={id} target={id} size={14} />)}
                      {extra > 0 && <span className="text-[9px] tabular-nums" style={{ color: "var(--chat-text-muted)" }}>+{extra}</span>}
                    </span>
                  )}
                  {conversation.running && (
                    <span title={t("state.writing")} aria-label={t("state.writing")} className="inline-flex h-1.5 w-1.5 shrink-0 rounded-full bg-current motion-safe:animate-pulse" style={{ color: "var(--chat-ok)" }} />
                  )}
                  {/* 결론이 난 자동 회의: 진행 표시 자리에 결론 표시를 둔다(다시 돌면 진행 표시로 바뀐다). */}
                  {conversation.concluded && !conversation.running && (
                    <span role="img" title={t("list.concluded")} aria-label={t("list.concluded")} data-concluded className="inline-flex shrink-0" style={{ color: "var(--chat-accent)" }}>
                      <Flag aria-hidden="true" className="h-3 w-3" />
                    </span>
                  )}
                  <span className="min-w-0 flex-1" />
                  <span className="shrink-0 text-[11px] tabular-nums" style={{ color: "var(--chat-text-muted)" }}>{relativeTime(conversation.updatedAt, now)}</span>
                </span>
                <span className={`block min-w-0 truncate text-[13px] leading-5 ${active ? "font-semibold" : "font-medium"}`} style={{ color: active ? "var(--chat-accent)" : "var(--chat-text)" }}>{title}</span>
              </button>
              <span className="absolute right-1 top-1 flex items-center">
                <button
                  type="button"
                  onClick={() => void togglePin(conversation.id, !pinned)}
                  className={`${ICON_BUTTON} ${pinned || active ? "" : ROW_ACTION_FADE}`}
                  style={{ color: pinned ? "var(--chat-idle)" : "var(--chat-text-muted)" }}
                  aria-pressed={pinned}
                  aria-label={pinned ? t("list.unpinOf", { title }) : t("list.pinOf", { title })}
                  title={t("list.pin")}
                  data-pin-for={conversation.id}
                >
                  <Star aria-hidden="true" className="h-3.5 w-3.5" fill={pinned ? "currentColor" : "none"} />
                </button>
                <button
                  type="button"
                  data-delete-for={conversation.id}
                  onClick={() => { setDeleteError(null); setConfirmId(conversation.id); }}
                  className={`${ICON_BUTTON} ${active ? "" : ROW_ACTION_FADE}`}
                  style={{ color: "var(--chat-text-muted)" }}
                  aria-label={t("list.deleteOne", { title })}
                  title={t("common.delete")}
                >
                  <Trash2 aria-hidden="true" className="h-3.5 w-3.5" />
                </button>
              </span>
            </li>
          );
        })}
        {filtered.length === 0 && !loadError && (
          <li className="px-3 py-8 text-center text-xs" style={{ color: "var(--chat-text-muted)" }}>{query.trim() ? t("list.noMatch") : t("list.empty")}</li>
        )}
      </ul>
    </nav>
  );
}
