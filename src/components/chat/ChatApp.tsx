"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import { setLanguageSource, t, type Lang } from "@/lib/chat/i18n";
import { Bell, BellOff, Check, ChevronsLeft, CircleArrowUp, List, Pencil, Plus, Settings, Users, X } from "lucide-react";
import { useRunNotify } from "./useRunNotify";
import {
  EMPTY_CHAT_STATE,
  applyEvents,
  applyMeetingResponse,
  applyRunAccepted,
  applySendResponse,
  autoMeetingResult,
  hasRunningRun,
  reportedContextKey,
  isChatLive,
  isMeetingReady,
  isOpenMeeting,
  isPipelineMeeting,
  latestRunBySeat,
  latestRunByTarget,
  meetingCost,
  meetingSpeakToggle,
  meetingTranscript,
  normalizeConversation,
  parseStoredSelection,
  pipelineStepsFromParsed,
  runsOfTurn,
  sanitizePreference,
  seatUsageTotals,
  stateFromMeetingCreated,
  stateFromSnapshot,
  toSelection,
  toSelections,
  withMeetingSpeak,
  withSeatOrder,
  withSeatSelection,
  type ChatClientState,
  type StoredChatSelection,
  type TargetPreference,
} from "@/lib/chat/clientState";
import {
  CHAT_FILE_EXTENSIONS,
  CHAT_IMAGE_MIMES,
  CHAT_LIMITS,
  CHAT_TOOL_IDS,
  isServiceId,
  isToolId,
  type ChatConversationSummary,
  type ChatEventsResponse,
  type ChatMeeting,
  type ChatRun,
  type ChatSnapshot,
  type ChatTargetId,
  type ChatTargetInfo,
  type ChatTurn,
  type CreateMeetingRequest,
  type CreateMeetingResponse,
  type MeetingMode,
  type MeetingActionRequest,
  type MeetingActionResponse,
  type MeetingSpeak,
  type SendTurnRequest,
  type SendTurnResponse,
  type SynthesizeRequest,
  type UploadResponse,
  type RelayPlanResponse,
  targetLabel,
} from "@/lib/chat/types";
import { compressChatImageIfNeeded } from "@/lib/chat/clientFiles";
import { AgentStrip } from "./AgentStrip";
import { Composer, type ComposerAttachment } from "./Composer";
import { ConversationList, latestOf } from "./ConversationList";
import { MeetingSetup, type MeetingStartRequest, type RelayPrefill } from "./MeetingSetup";
import { WorkFilesButton } from "./WorkFiles";
import { MeetingBar, MeetingBody, MeetingCostButton, MeetingSeatStrip, MeetingStatusLine, type MeetingControlRequest } from "./MeetingView";
import { TurnView } from "./TurnView";
import { ICON_BUTTON, TargetNamesProvider, type TargetNames } from "./agentVisual";
import { Mascot } from "./Mascot";
import { SettingsPanel } from "./SettingsPanel";
import { FilePreviewPanel, FilePreviewProvider, type PreviewTarget } from "./FilePreview";
import { useAppStatus } from "./useAppStatus";
import { useUpdateInfo } from "./useUpdateInfo";

const API = "/api/chat";
const STORAGE_KEY = "mmc:selection";
const ASIDE_KEY = "mmc:asideCollapsed";
const NEAR_BOTTOM_PX = 80;
/** 일반 채팅 입력칸의 자료 묶음 이름. 회의실은 대화 id 로 따로 둔다. */
const CHAT_ATTACH_SCOPE = "chat";
const NO_ATTACHMENTS: ComposerAttachment[] = [];

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function readError(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as { error?: unknown };
    if (typeof body.error === "string" && body.error) return body.error;
  } catch { /* 본문 없음 */ }
  return t("error.requestFailed", { status: response.status });
}

async function getJson<T>(url: string, signal?: AbortSignal): Promise<T> {
  const response = await fetch(url, { signal, cache: "no-store" });
  if (!response.ok) throw new HttpError(response.status, await readError(response));
  return (await response.json()) as T;
}

function newId(): string {
  if (typeof crypto !== "undefined" && crypto.randomUUID) return crypto.randomUUID();
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (value) => value.toString(16).padStart(2, "0")).join("");
}

function readStoredSelection(): StoredChatSelection | null {
  try { return parseStoredSelection(localStorage.getItem(STORAGE_KEY)); } catch { return null; }
}

function fileExtension(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot >= 0 ? name.slice(dot).toLowerCase() : "";
}

interface PendingSend {
  sig: string;
  clientRequestId: string;
  /** 이 시도에서 이미 만든 대화. 다시 보낼 때 빈 대화를 또 만들지 않는다. */
  conversationId: string | null;
  conversation: ChatConversationSummary | null;
}

/**
 * 대화 주소 바꾸기. router.replace 는 ?c=… 에서 쿼리 없는 같은 경로로 갈 때 주소가 바뀌지 않는 일이 있어 history API 를 쓴다.
 * history API 는 Next 라우터와 연동되어 useSearchParams 가 따라온다(Next 문서의 Native History API).
 */
function writeChatUrl(url: string, mode: "push" | "replace") {
  if (window.location.pathname + window.location.search === url) return;
  if (mode === "push") window.history.pushState(null, "", url);
  else window.history.replaceState(null, "", url);
}

function writeConversationUrl(id: string | null, mode: "push" | "replace") {
  writeChatUrl(id ? `/?c=${encodeURIComponent(id)}` : "/", mode);
}

/** 회의 준비 화면도 주소에 둔다 — 뒤로 가기·새 대화·대화 고르기로 자연스럽게 빠져나온다. */
const MEETING_SETUP_URL = "/?meeting=new";

/** 자리 켜고 끄기 요청의 키. 자리 id 는 회의마다 같아서 대화 id 와 묶는다. */
function seatPendingKey(conversationId: string, seatId: string): string {
  return JSON.stringify([conversationId, seatId]);
}

/**
 * 화면의 뿌리. 지금 언어를 정하고(브라우저에서는 여기가 정한다 — 서버는 설정에서 읽는다) 그 아래에 채팅을 그린다.
 * 언어가 바뀌면 채팅 전체를 새로 그린다(key) — 글을 담아 둔 값이 옛 언어로 남지 않는다. 설정 화면은 연 채로 돌아온다.
 */
export function ChatApp({ initialLang, initialFirstRun = false }: { initialLang: Lang; initialFirstRun?: boolean }) {
  const [lang, setLang] = useState<Lang>(initialLang);
  // 첫 실행(저장한 설정도 대화도 없음)이면 설정 화면으로 시작한다. "시작"을 누르면 채팅으로 들어간다.
  const [firstRun, setFirstRun] = useState(initialFirstRun);
  const [settingsOnMount, setSettingsOnMount] = useState(initialFirstRun);
  if (typeof window !== "undefined") setLanguageSource(() => lang);
  useEffect(() => {
    document.documentElement.lang = lang;
  }, [lang]);
  const changeLanguage = useCallback((next: Lang) => {
    setLang((current) => {
      if (current !== next) setSettingsOnMount(true);
      return next;
    });
  }, []);
  const started = useCallback(() => setFirstRun(false), []);
  return <ChatScreen key={lang} lang={lang} onLanguage={changeLanguage} settingsOnMount={settingsOnMount} firstRun={firstRun} onStarted={started} />;
}

function ChatScreen({
  lang,
  onLanguage,
  settingsOnMount,
  firstRun,
  onStarted,
}: {
  lang: Lang;
  onLanguage: (lang: Lang) => void;
  settingsOnMount: boolean;
  firstRun: boolean;
  onStarted: () => void;
}) {
  const searchParams = useSearchParams();
  const cid = searchParams.get("c");
  const setupOpen = !cid && searchParams.get("meeting") === "new";
  // ?meeting=new&mode=pipeline 으로 들어오면 준비 화면이 단계 진행을 고른 채로 열린다. 없으면 마지막으로 고른 방식.
  const modeParam = searchParams.get("mode");
  const setupMode: MeetingMode | undefined = modeParam === "pipeline" || modeParam === "meeting" ? modeParam : undefined;

  const [state, setState] = useState<ChatClientState>(EMPTY_CHAT_STATE);
  // Meeting → relay: the server's draft. Fills the setup screen; cleared when the setup screen is opened another way.
  const [relayPrefill, setRelayPrefill] = useState<(RelayPrefill & { id: string }) | null>(null);
  const [relayBusy, setRelayBusy] = useState(false);
  const stateRef = useRef<ChatClientState>(EMPTY_CHAT_STATE);
  const commit = useCallback((next: ChatClientState) => {
    stateRef.current = next;
    setState(next);
  }, []);
  const genRef = useRef(0);
  const cidRef = useRef<string | null>(cid);
  useEffect(() => { cidRef.current = cid; }, [cid]);
  const kickRef = useRef<((snapshot?: boolean) => void) | null>(null);

  const [reconnecting, setReconnecting] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [conversations, setConversations] = useState<ChatConversationSummary[]>([]);
  const [listError, setListError] = useState<string | null>(null);
  const [targets, setTargets] = useState<ChatTargetInfo[]>([]);
  const [targetsError, setTargetsError] = useState<string | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(settingsOnMount);
  // 오른쪽 창에서 미리 보는 자료. 다른 대화로 가면 닫는다.
  const [preview, setPreview] = useState<(PreviewTarget & { id: number }) | null>(null);
  const previewId = useRef(0);
  const openPreview = useCallback((target: PreviewTarget) => {
    // A new version of the same path must never reuse the previous file's share action.
    setPreview({ ...target, id: ++previewId.current });
  }, []);
  const [selected, setSelected] = useState<ChatTargetId[]>([]);
  const [prefs, setPrefs] = useState<Partial<Record<ChatTargetId, TargetPreference>>>({});
  const [input, setInput] = useState("");
  // 붙인 자료는 입력칸마다 따로 둔다: 일반 채팅의 입력칸 하나(CHAT_ATTACH_SCOPE)와 회의실마다 하나(대화 id).
  const [attachmentMap, setAttachmentMap] = useState<Record<string, ComposerAttachment[]>>({});
  const attachmentMapRef = useRef<Record<string, ComposerAttachment[]>>({});
  useEffect(() => { attachmentMapRef.current = attachmentMap; }, [attachmentMap]);
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [retrying, setRetrying] = useState(false);
  const pendingRef = useRef<PendingSend | null>(null);
  // 회의실 입력창의 글은 대화마다 따로 둔다 — 방을 열 때 넘어온 초안("단계를 글로 적기"의 앞머리 글)이 그 방에만 채워진다.
  const [remarkDrafts, setRemarkDrafts] = useState<Record<string, string>>({});
  const remarkText = cid ? remarkDrafts[cid] ?? "" : "";
  const setRemarkDraft = useCallback((id: string, text: string) => {
    setRemarkDrafts((current) => {
      if ((current[id] ?? "") === text) return current;
      const next = { ...current };
      if (text) next[id] = text;
      else delete next[id];
      return next;
    });
  }, []);
  const [remarkSending, setRemarkSending] = useState(false);
  const [remarkRetrying, setRemarkRetrying] = useState(false);
  const remarkPendingRef = useRef<{ sig: string; clientRequestId: string; interrupt: boolean } | null>(null);
  const [directFor, setDirectFor] = useState<string | null>(null);
  const [meetingBusy, setMeetingBusy] = useState<MeetingActionRequest["action"] | null>(null);
  const [meetingStarting, setMeetingStarting] = useState(false);
  const [meetingStartError, setMeetingStartError] = useState<string | null>(null);
  const meetingStartRef = useRef<{ sig: string; clientRequestId: string } | null>(null);
  // 켜고 끄는 요청이 가는 중인 자리(seatPendingKey). 같은 자리를 연달아 눌러도 요청은 하나씩 간다.
  const [seatPending, setSeatPending] = useState<ReadonlySet<string>>(() => new Set());
  const seatPendingRef = useRef<ReadonlySet<string>>(seatPending);
  const [synthChoice, setSynthChoice] = useState<Record<string, ChatTargetId>>({});
  const [synthesizing, setSynthesizing] = useState(false);
  const [stoppingIds, setStoppingIds] = useState<ReadonlySet<string>>(new Set());
  const [stoppingAll, setStoppingAll] = useState(false);
  const [listOpen, setListOpen] = useState(false);
  // 이 화면은 브라우저에서만 그린다(page.tsx) — 저장값을 첫 렌더에 바로 읽는다.
  const [asideCollapsed, setAsideCollapsed] = useState(() => { try { return localStorage.getItem(ASIDE_KEY) === "1"; } catch { return false; } });
  const [now, setNow] = useState(() => Date.now());

  const scrollRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const remarkRef = useRef<HTMLTextAreaElement>(null);
  const stickRef = useRef(true);
  const storedRef = useRef<StoredChatSelection | null>(null);
  const prefsLoadedRef = useRef(false);

  const setCollapsed = (value: boolean) => {
    setAsideCollapsed(value);
    try { localStorage.setItem(ASIDE_KEY, value ? "1" : "0"); } catch { /* 저장소 없음 */ }
  };

  /* ---------- 대화 목록 ---------- */
  const refreshList = useCallback(async () => {
    try {
      const data = await getJson<{ conversations: ChatConversationSummary[] }>(`${API}/conversations?limit=50`);
      setConversations(data.conversations.map(normalizeConversation));
      setListError(null);
    } catch {
      setListError(t("error.listLoad"));
    }
  }, []);

  useEffect(() => {
    const timer = setTimeout(() => void refreshList(), 0);
    return () => clearTimeout(timer);
  }, [refreshList]);

  // 상대 시간·경과 시간 표시용 시계. 실행 중이면 1초, 아니면 30초.
  const anyRunning = hasRunningRun(state);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), anyRunning ? 1000 : 30_000);
    return () => clearInterval(timer);
  }, [anyRunning]);

  /* ---------- 대상 ---------- */
  // 설정에서 정한 "새 대화에서 처음 고를 도구". 비어 있으면 마지막으로 고른 도구를 쓴다.
  const defaultTargetsRef = useRef<ChatTargetId[]>([]);
  const loadTargets = useCallback(async () => {
    try {
      const data = await getJson<{ targets: ChatTargetInfo[]; defaultTargets?: ChatTargetId[] }>(`${API}/targets`);
      defaultTargetsRef.current = data.defaultTargets ?? [];
      setTargets(data.targets);
      setTargetsError(data.targets.length === 0 ? t("error.noTargets") : null);
    } catch (error) {
      setTargetsError(error instanceof HttpError && error.status >= 500 ? error.message : t("error.targetsLoad"));
    }
  }, []);

  useEffect(() => {
    storedRef.current = readStoredSelection();
    const timer = setTimeout(() => void loadTargets(), 0);
    return () => clearTimeout(timer);
  }, [loadTargets]);

  // 서버는 늦는 모델 목록(Agy)을 비운 채 먼저 돌려주고 modelsNote 로 알린다 — 3초 뒤 다시 읽는다(최대 5회).
  const targetRetryRef = useRef(0);
  const modelsPending = targets.some((target) => target.available && (target.models?.length ?? 0) === 0 && !!target.modelsNote);
  useEffect(() => {
    if (!modelsPending || targetRetryRef.current >= 5) return;
    const timer = setTimeout(() => {
      targetRetryRef.current += 1;
      void loadTargets();
    }, 3000);
    return () => clearTimeout(timer);
  }, [modelsPending, targets, loadTargets]);

  // 실행이 context length 를 새로 알려 주면 대상 목록을 다시 읽는다 — 고르는 곳에 "마지막 실행이 알려 준 값"이 바로 보인다.
  const contextKey = useMemo(() => reportedContextKey(state), [state]);
  const contextKeyRef = useRef("");
  useEffect(() => {
    if (!contextKey || contextKey === contextKeyRef.current) return;
    contextKeyRef.current = contextKey;
    const timer = setTimeout(() => void loadTargets(), 0);
    return () => clearTimeout(timer);
  }, [contextKey, loadTargets]);

  const onOpenModels = useCallback((id: ChatTargetId) => {
    const target = targets.find((item) => item.id === id);
    if (target && (target.models?.length ?? 0) === 0) void loadTargets();
  }, [targets, loadTargets]);

  // 대상 목록이 오면 기억해 둔 선택·모델·강도를 맞춘다(쓸 수 없는 대상, 목록에 없는 모델·강도는 뺀다).
  useEffect(() => {
    if (targets.length === 0) return;
    const available = new Set(targets.filter((target) => target.available).map((target) => target.id));
    setSelected((current) => {
      // 새 대화 화면으로 처음 들어왔고 설정에 처음 고를 도구가 있으면 그것부터 쓴다.
      const defaults = cidRef.current ? [] : defaultTargetsRef.current.filter((id) => available.has(id));
      const base = current.length > 0 ? current : defaults.length > 0 ? defaults : storedRef.current?.targets ?? [];
      const kept = base.filter((id) => available.has(id));
      if (kept.length > 0 || current.length > 0 || storedRef.current) return kept;
      const first = targets.find((target) => target.available);
      return first ? [first.id] : [];
    });
    setPrefs((current) => {
      const source = prefsLoadedRef.current ? current : { ...storedRef.current?.prefs, ...current };
      const next: Partial<Record<ChatTargetId, TargetPreference>> = {};
      for (const target of targets) {
        // 쓸 수 없는 대상과 모델 목록이 아직 오지 않은 대상(Agy 는 늦게 온다)은 기억한 값을 그대로 둔다. 보낼 때는 toSelection 이 목록으로 거른다.
        if (!target.available || (target.models?.length ?? 0) === 0) {
          if (source[target.id]) next[target.id] = source[target.id];
          continue;
        }
        const clean = sanitizePreference(target, source[target.id], true);
        // 고르지 않아 기본 모델로 채워진 값은 기억하지 않는다 — 설정에서 기본 모델을 바꾸면 그 값을 따라가게.
        if (clean.model && clean.model !== source[target.id]?.model) delete clean.model;
        next[target.id] = clean;
      }
      prefsLoadedRef.current = true;
      return next;
    });
  }, [targets]);

  useEffect(() => {
    if (targets.length === 0 || !prefsLoadedRef.current) return;
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify({ targets: selected, prefs } satisfies StoredChatSelection)); } catch { /* 저장 불가 */ }
  }, [selected, prefs, targets.length]);

  const targetInfo = useMemo(() => {
    const map: Partial<Record<ChatTargetId, ChatTargetInfo>> = {};
    for (const target of targets) map[target.id] = target;
    return map;
  }, [targets]);

  /* ---------- 읽기 루프 ---------- */
  // 대화가 바뀌면 앞 대화의 연결 상태·오류 표시를 지운다(렌더 중에 맞춘다 — effect 안에서 바로 setState 하지 않는다).
  const [shownCid, setShownCid] = useState(cid);
  if (shownCid !== cid) {
    setShownCid(cid);
    setPreview(null);
    setReconnecting(false);
    setLoadError(null);
  }
  useEffect(() => {
    const gen = ++genRef.current;
    kickRef.current = null;
    stickRef.current = true;
    // 화면 상태는 읽기 루프가 보는 stateRef 와 함께 바뀌어야 한다. 대화를 옮기면 루프를 시작하는 이 자리에서 둘을 같이 비운다.
    /* eslint-disable react-hooks/set-state-in-effect */
    if (!cid) {
      commit(EMPTY_CHAT_STATE);
      return;
    }
    // 방금 전송으로 만든 대화는 이미 상태가 있다. 다른 대화로 옮겼다면 먼저 비운다.
    if (stateRef.current.conversation?.id !== cid) commit(EMPTY_CHAT_STATE);
    /* eslint-enable react-hooks/set-state-in-effect */

    const isAlive = () => genRef.current === gen;
    let looping = false;
    let kicked = false;
    let failures = 0;
    let needSnapshot = stateRef.current.conversation?.id !== cid;
    let lastSnapshotAt = Date.now();
    // 서버가 마지막으로 알려 준 진행 여부. 기록은 한 번에 정해진 수까지만 오므로, 받은 묶음의 끝이
    // "잠깐 멈춘 상태"여도 서버가 진행 중이라면 계속 읽는다(회의는 발언 사이에 실행 중인 것이 없다).
    let serverRunning = !needSnapshot && stateRef.current.conversation?.running === true;
    let poll: AbortController | null = null;
    let wake: (() => void) | null = null;

    const sleep = (ms: number) => new Promise<void>((resolve) => {
      const timer = setTimeout(done, ms);
      function done() { clearTimeout(timer); wake = null; resolve(); }
      wake = done;
    });
    const backoff = () => Math.min(5000, 1000 * Math.max(1, failures));

    const loop = async () => {
      if (looping) return;
      looping = true;
      try {
        while (isAlive()) {
          kicked = false;
          poll = new AbortController();
          if (needSnapshot) {
            try {
              const snapshot = await getJson<ChatSnapshot>(`${API}/conversations/${encodeURIComponent(cid)}`, poll.signal);
              if (!isAlive()) return;
              commit(stateFromSnapshot(snapshot));
              serverRunning = snapshot.conversation.running === true;
              needSnapshot = false;
              failures = 0;
              lastSnapshotAt = Date.now();
              setReconnecting(false);
              setLoadError(null);
            } catch (error) {
              if (!isAlive()) return;
              if (kicked) continue;
              if (error instanceof HttpError && error.status === 404) {
                setLoadError(t("error.conversationNotFound"));
                setReconnecting(false);
                return;
              }
              failures += 1;
              setReconnecting(true);
              await sleep(backoff());
            }
            continue;
          }
          if (!isChatLive(stateRef.current) && !serverRunning) return;
          try {
            const data = await getJson<ChatEventsResponse>(
              `${API}/conversations/${encodeURIComponent(cid)}/events?after=${stateRef.current.lastEventId}&wait=15`,
              poll.signal,
            );
            if (!isAlive()) return;
            commit(applyEvents(stateRef.current, data.events));
            serverRunning = data.running === true;
            failures = 0;
            setReconnecting(false);
            // 서버는 끝났다는데 화면에는 실행 중이 남았고 새 기록도 없다 — 스냅샷으로 맞춘다.
            if (data.events.length === 0 && !data.running && isChatLive(stateRef.current)) needSnapshot = true;
          } catch (error) {
            if (!isAlive()) return;
            if (kicked) continue;
            if (error instanceof HttpError && error.status === 404) {
              setLoadError(t("error.conversationNotFound"));
              setReconnecting(false);
              return;
            }
            failures += 1;
            setReconnecting(true);
            if (failures >= 2) needSnapshot = true;
            await sleep(backoff());
          }
        }
      } finally {
        looping = false;
        poll = null;
      }
    };

    // snapshot=true: 회의 조작 뒤처럼 상태가 기록 밖에서 바뀌었을 때 스냅샷부터 다시 읽는다.
    const kick = (snapshot = false) => {
      if (!isAlive()) return;
      if (snapshot) needSnapshot = true;
      kicked = true;
      poll?.abort();
      wake?.();
      if (!looping) void loop();
    };
    kickRef.current = kick;

    // 화면이 돌아오면 진행 중인 요청을 끊고 마지막 id 부터 바로 다시 읽는다. 실패하면 스냅샷.
    const resume = () => {
      if (document.visibilityState === "hidden") return;
      failures = 0;
      if (!isChatLive(stateRef.current) && Date.now() - lastSnapshotAt > 5000) needSnapshot = true;
      kick();
    };
    const onVisibility = () => { if (document.visibilityState === "visible") resume(); };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("online", resume);
    window.addEventListener("pageshow", resume);
    window.addEventListener("focus", resume);

    void loop();
    return () => {
      genRef.current += 1; // 이 대화의 늦은 응답을 버린다
      poll?.abort();
      wake?.();
      kickRef.current = null;
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("online", resume);
      window.removeEventListener("pageshow", resume);
      window.removeEventListener("focus", resume);
    };
  }, [cid, commit]);

  /* ---------- 파생 값 ---------- */
  // 회의는 발언 사이에 실행 중인 것이 잠깐 없다 — 발언마다 목록을 다시 읽지 않게 회의 상태까지 본다.
  const live = isChatLive(state);
  const prevRunning = useRef(false);
  useEffect(() => {
    if (prevRunning.current && !live) void refreshList();
    prevRunning.current = live;
  }, [live, refreshList]);

  const busyTargets = useMemo(() => {
    const busy = new Set<ChatTargetId>();
    for (const run of Object.values(state.runs)) if (run.status === "running") busy.add(run.target);
    return busy;
  }, [state.runs]);
  const latest = useMemo(() => latestRunByTarget(state), [state]);

  // 회의실 대화인지. 스냅샷이 오기 전에는 목록의 kind 로 먼저 안다(보통 입력칸이 잠깐 보였다 바뀌지 않게).
  const meeting = state.conversation?.id === cid ? state.meeting : null;
  // 왼쪽 위 마스코트: 앱 전체에서 실행 중인 답. 이 대화에서 답이 돌거나 회의가 진행 중이면 자주 묻는다.
  const appStatus = useAppStatus(anyRunning || meeting?.state === "running");
  const update = useUpdateInfo(settingsOpen);
  // 앱에서 돌던 답이 모두 끝나면 목록을 다시 읽는다 — 다른 대화를 보는 동안 끝난 회의의 진행 표시·결론 표시가 목록에 반영된다.
  // 끝난 직후와, 끝남 표시가 꺼질 때(잠시 뒤) 한 번씩 읽는다: 마지막 발언이 끝난 순간에는 회의 상태가 아직 "진행 중"으로 적혀 있을 수 있다.
  const allFinished = appStatus.justFinished;
  const sawFinish = useRef(false);
  useEffect(() => {
    if (!allFinished && !sawFinish.current) return;
    sawFinish.current = allFinished;
    const timer = setTimeout(() => void refreshList(), 0);
    return () => clearTimeout(timer);
  }, [allFinished, refreshList]);
  const listedKind = useMemo(() => conversations.find((item) => item.id === cid)?.kind, [conversations, cid]);
  const isMeeting = !!cid && (!!meeting || state.conversation?.kind === "meeting" || (!state.conversation && listedKind === "meeting"));
  // 단계 진행인지는 회의 상태가 와야 안다(대화 목록에는 방식이 없다).
  const isPipeline = isMeeting && isPipelineMeeting(meeting);
  const transcript = useMemo(() => (isMeeting ? meetingTranscript(state) : []), [isMeeting, state]);
  const [viewDecision, setViewDecision] = useState<string | null>(null);
  const team = meeting?.team;
  const showRelay = !!team && viewDecision !== cid;
  const visibleTranscript = useMemo(() => {
    if (!team) return transcript;
    const first = transcript.findIndex(item => item.type === "run" && item.run.meta?.phase);
    if (first === -1) return showRelay ? [] : transcript;
    return showRelay ? transcript.slice(first) : transcript.slice(0, first);
  }, [team, transcript, showRelay]);
  // 끝난 자동 회의는 결론을 먼저 보이고 발언록을 접어 둔다.
  const autoResult = useMemo(() => (isMeeting ? autoMeetingResult(state) : null), [isMeeting, state]);
  const latestBySeat = useMemo(() => (isMeeting ? latestRunBySeat(state) : {}), [isMeeting, state]);
  const usageBySeat = useMemo(() => (isMeeting ? seatUsageTotals(state) : {}), [isMeeting, state]);
  // 이 회의에 든 토큰·비용·구독 한도. 도구 순서는 자리 순서(간사는 맨 뒤).
  // 초기화 시각이 지난 한도는 남은 양으로 보이지 않는다 — 분 단위로만 다시 셈한다.
  const costNow = Math.floor(now / 60_000) * 60_000;
  const cost = useMemo(
    () => (meeting ? meetingCost(Object.values(state.runs), [...meeting.seats, ...(meeting.facilitator.type === "seat" ? [meeting.facilitator.seat] : []), ...(meeting.writer?.seat ? [meeting.writer.seat] : [])], costNow) : null),
    [meeting, state.runs, costNow],
  );
  // 끝난 발언 수. 늘 때마다 자료 목록을 다시 읽는다(WorkFilesButton).
  const finishedRuns = useMemo(() => Object.values(state.runs).filter((run) => run.status !== "running").length, [state.runs]);
  // 이 대화에서 켜고 끄는 요청이 가는 중인 자리 id.
  const pendingSeats = useMemo(
    () => new Set(meeting && cid ? [...meeting.seats, ...(meeting.facilitator.type === "seat" ? [meeting.facilitator.seat] : [])].filter((seat) => seatPending.has(seatPendingKey(cid, seat.id))).map((seat) => seat.id) : []),
    [seatPending, meeting, cid],
  );
  const availableIds = useMemo(() => new Set(targets.filter((target) => target.available).map((target) => target.id)), [targets]);
  const selectedSet = useMemo(() => new Set(selected), [selected]);
  const sendable = useMemo(() => selected.filter((id) => availableIds.has(id)), [selected, availableIds]);
  const interruptTargets = useMemo(() => sendable.filter((id) => busyTargets.has(id)), [sendable, busyTargets]);
  const attachScope = isMeeting && cid ? cid : CHAT_ATTACH_SCOPE;
  const attachments = attachmentMap[attachScope] ?? NO_ATTACHMENTS;
  const uploading = attachments.some((item) => item.status === "uploading");
  const readyAttachments = attachments.filter((item) => item.status === "ready" && item.attachment);
  const canSend = (input.trim().length > 0 || readyAttachments.length > 0) && sendable.length > 0 && !uploading;

  /**
   * 서비스의 화면 이름과 순서. 기록에 남은 이름(목록의 대화, 이 대화의 답, 회의 자리)을 먼저 넣고 지금 설정의 이름으로 덮는다 —
   * 지운 서비스의 옛 답은 남은 이름으로, 이름을 바꾼 서비스는 새 이름으로 보인다.
   */
  const targetNames = useMemo((): TargetNames => {
    const names: Record<string, string> = {};
    for (const conversation of conversations) Object.assign(names, conversation.participantLabels);
    Object.assign(names, state.conversation?.participantLabels);
    for (const run of Object.values(state.runs)) if (run.targetLabel) names[run.target] = run.targetLabel;
    for (const seat of [...(meeting?.seats ?? []), ...(meeting?.facilitator.type === "seat" ? [meeting.facilitator.seat] : [])]) {
      if (seat.targetLabel) names[seat.target] = seat.targetLabel;
    }
    for (const target of targets) if (isServiceId(target.id)) names[target.id] = target.label;
    return { names, order: targets.filter((target) => isServiceId(target.id)).map((target) => target.id) };
  }, [conversations, state.conversation?.participantLabels, state.runs, meeting, targets]);

  // 헤더 로고: 이 대화에 참여한 대상 + 기록에 있는 대상 + 지금 고른 대상(도구 셋, 그 뒤에 서비스 — 지금 목록에 없는 서비스는 맨 뒤).
  const stripIds = useMemo(() => {
    const ids = new Set<ChatTargetId>(state.conversation?.participants ?? []);
    for (const run of Object.values(state.runs)) ids.add(run.target);
    for (const id of selected) ids.add(id);
    const services = [...ids].filter((id) => !isToolId(id));
    const listed = targetNames.order.filter((id): id is ChatTargetId => ids.has(id as ChatTargetId));
    return [...CHAT_TOOL_IDS.filter((id) => ids.has(id)), ...listed, ...services.filter((id) => !listed.includes(id))];
  }, [state.conversation?.participants, state.runs, selected, targetNames.order]);

  // 사용자가 맨 아래 근처에 있을 때만 새 글을 따라 내려간다.
  useEffect(() => {
    const el = scrollRef.current;
    if (el && stickRef.current && (showRelay || !autoResult)) el.scrollTop = el.scrollHeight;
  }, [state, reconnecting, autoResult, showRelay]);

  // 긴 결론도 논의 단추와 첫 문장부터 읽는다. 다시 그릴 때 읽던 위치를 바꾸지 않는다.
  useEffect(() => {
    if (!scrollRef.current) return;
    if (showRelay) scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    else if (autoResult?.run.id) scrollRef.current.scrollTop = 0;
  }, [autoResult?.run.id, showRelay]);

  const onScroll = () => {
    const el = scrollRef.current;
    if (el) stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM_PX;
  };

  /* ---------- 동작 ---------- */
  const goToConversation = useCallback((id: string | null, mode: "push" | "replace" = "push") => {
    writeConversationUrl(id, mode);
  }, []);

  const startNewConversation = () => {
    goToConversation(null, "push");
    setListOpen(false);
    setSendError(null);
    pendingRef.current = null;
    setRetrying(false);
    const defaults = defaultTargetsRef.current.filter((id) => availableIds.has(id));
    if (defaults.length > 0) setSelected(defaults);
    // 시트가 닫히고 나서 포커스한다(모바일에서 키보드가 바로 올라오게).
    requestAnimationFrame(() => textareaRef.current?.focus());
  };

  // 대화를 지운다. 지우지 못하면 목록에 보일 한 줄을 돌려준다. 열어 둔 대화를 지웠으면 새 대화 화면으로 간다.
  const deleteConversation = async (id: string): Promise<string | null> => {
    try {
      const response = await fetch(`${API}/conversations/${encodeURIComponent(id)}`, { method: "DELETE" });
      // 404 는 이미 지워진 대화다 — 목록에서만 빼면 된다.
      if (!response.ok && response.status !== 404) return await readError(response);
    } catch {
      return t("error.deleteUnknown");
    }
    if (cidRef.current === id) {
      goToConversation(null, "replace");
      setSendError(null);
      pendingRef.current = null;
      setRetrying(false);
    }
    setConversations((current) => current.filter((item) => item.id !== id));
    setRemarkDraft(id, "");
    void refreshList();
    return null;
  };

  // 즐겨찾기를 켜고 끈다. 목록에서 바로 바꾸고, 실패하면 되돌리고 한 줄을 돌려준다.
  const pinConversation = async (id: string, pinned: boolean): Promise<string | null> => {
    setConversations((current) => current.map((item) => (item.id === id ? { ...item, pinned } : item)));
    try {
      const response = await fetch(`${API}/conversations/${encodeURIComponent(id)}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ pinned }) });
      if (!response.ok) {
        setConversations((current) => current.map((item) => (item.id === id ? { ...item, pinned: !pinned } : item)));
        return await readError(response);
      }
    } catch {
      setConversations((current) => current.map((item) => (item.id === id ? { ...item, pinned: !pinned } : item)));
      return t("list.pinFailed");
    }
    void refreshList();
    return null;
  };

  const openMeetingSetup = () => {
    writeChatUrl(MEETING_SETUP_URL, "push");
    setRelayPrefill(null);
    setListOpen(false);
    setSendError(null);
    setMeetingStartError(null);
  };

  const toggleTarget = (id: ChatTargetId) => {
    setSelected((current) => (current.includes(id) ? current.filter((value) => value !== id) : [...current, id]));
  };

  const changePref = (id: ChatTargetId, pref: TargetPreference) => {
    setPrefs((current) => ({ ...current, [id]: pref }));
    // 모델을 고르면 그 대상도 고른 것으로 본다.
    setSelected((current) => (current.includes(id) || !availableIds.has(id) ? current : [...current, id]));
  };

  /* ---------- 첨부 ---------- */
  /** 한 입력칸의 자료 목록을 바꾼다. 비면 그 칸의 항목을 지운다. */
  const updateAttachments = (scope: string, change: (items: ComposerAttachment[]) => ComposerAttachment[]) => {
    setAttachmentMap((current) => {
      const before = current[scope] ?? NO_ATTACHMENTS;
      const after = change(before);
      if (after === before) return current;
      const next = { ...current };
      if (after.length) next[scope] = after;
      else delete next[scope];
      return next;
    });
  };
  /** 올리는 동안 다른 대화로 옮겼을 수 있어, 어느 칸에 있든 localId 로 찾아 고친다. */
  const patchAttachment = (localId: string, change: (item: ComposerAttachment) => ComposerAttachment) => {
    setAttachmentMap((current) => {
      const scope = Object.keys(current).find((key) => current[key].some((item) => item.localId === localId));
      if (!scope) return current;
      return { ...current, [scope]: current[scope].map((item) => (item.localId === localId ? change(item) : item)) };
    });
  };
  const scopeAttachments = (scope: string) => attachmentMapRef.current[scope] ?? NO_ATTACHMENTS;
  /** 보낸 자료를 그 칸에서 뺀다(미리보기 주소도 놓는다). */
  const dropSentAttachments = (scope: string, sentIds: readonly string[]) => {
    const sent = new Set(sentIds);
    updateAttachments(scope, (current) => {
      const keep = current.filter((item) => !(item.attachment && sent.has(item.attachment.id)));
      if (keep.length === current.length) return current;
      revokePreviews(current.filter((item) => !keep.includes(item)));
      return keep;
    });
  };

  const uploadOne = async (localId: string, file: File) => {
    try {
      const form = new FormData();
      form.append("file", file, file.name);
      const response = await fetch(`${API}/uploads`, { method: "POST", body: form });
      if (!response.ok) throw new HttpError(response.status, await readError(response));
      const data = (await response.json()) as UploadResponse;
      patchAttachment(localId, (item) => ({ ...item, status: "ready", attachment: data.attachment, size: data.attachment.size }));
    } catch (error) {
      const message = error instanceof HttpError ? error.message : t("attach.error.upload");
      patchAttachment(localId, (item) => ({ ...item, status: "error", error: message }));
    }
  };

  const addFiles = async (files: File[]) => {
    const scope = attachScope;
    const problems: string[] = [];
    let room = CHAT_LIMITS.maxAttachments - scopeAttachments(scope).filter((item) => item.status !== "error").length;
    for (const original of files) {
      if (room <= 0) {
        problems.push(t("attach.error.tooMany", { max: CHAT_LIMITS.maxAttachments }));
        break;
      }
      const isImage = CHAT_IMAGE_MIMES.includes(original.type);
      if (!isImage && !CHAT_FILE_EXTENSIONS.includes(fileExtension(original.name))) {
        problems.push(t("attach.error.type", { name: original.name, images: CHAT_IMAGE_MIMES.map((mime) => mime.replace("image/", "")).join("·"), files: t("attach.fileHint") }));
        continue;
      }
      let file = original;
      if (isImage) {
        try { file = (await compressChatImageIfNeeded(original)).file; } catch (error) {
          problems.push(`${original.name}: ${error instanceof Error ? error.message : t("attach.error.shrink")}`);
          continue;
        }
      }
      const limit = isImage ? CHAT_LIMITS.maxImageBytes : CHAT_LIMITS.maxFileBytes;
      if (file.size > limit) {
        problems.push(t("attach.error.tooLarge", { name: original.name, mb: Math.round(limit / 1024 / 1024) }));
        continue;
      }
      room -= 1;
      const localId = newId();
      const item: ComposerAttachment = {
        localId,
        name: original.name,
        kind: isImage ? "image" : "file",
        size: file.size,
        status: "uploading",
        previewUrl: isImage ? URL.createObjectURL(file) : undefined,
      };
      updateAttachments(scope, (current) => [...current, item]);
      void uploadOne(localId, file);
    }
    setSendError(problems.length > 0 ? problems.join(" ") : null);
  };

  const revokePreviews = (items: ComposerAttachment[]) => {
    for (const item of items) if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
  };

  const removeAttachment = (localId: string) => {
    updateAttachments(attachScope, (current) => {
      revokePreviews(current.filter((item) => item.localId === localId));
      return current.filter((item) => item.localId !== localId);
    });
  };

  useEffect(() => () => revokePreviews(Object.values(attachmentMapRef.current).flat()), []);

  /* ---------- 보내기 ---------- */
  const send = async () => {
    const text = input.trim();
    const composing = scopeAttachments(CHAT_ATTACH_SCOPE);
    const attachmentIds = composing.flatMap((item) => (item.status === "ready" && item.attachment ? [item.attachment.id] : []));
    if ((!text && attachmentIds.length === 0) || sending || sendable.length === 0) return;
    if (composing.some((item) => item.status === "uploading")) return;
    const selections = sendable.flatMap((id) => toSelections(targetInfo[id], id, prefs[id]));
    const interrupt = sendable.some((id) => busyTargets.has(id));
    const sig = JSON.stringify([text, selections, attachmentIds, interrupt, cidRef.current]);
    let pending = pendingRef.current;
    if (!pending || pending.sig !== sig) pending = { sig, clientRequestId: newId(), conversationId: null, conversation: null };
    pendingRef.current = pending;
    setSending(true);
    setSendError(null);
    try {
      let convId = cidRef.current ?? pending.conversationId;
      let created: ChatConversationSummary | null = cidRef.current ? null : pending.conversation;
      if (!convId) {
        const title = (text || composing.find((item) => item.status === "ready")?.name || t("conversation.new")).slice(0, 40);
        const response = await fetch(`${API}/conversations`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ title }),
        });
        if (!response.ok) throw new HttpError(response.status, await readError(response));
        created = normalizeConversation(((await response.json()) as { conversation: ChatConversationSummary }).conversation);
        convId = created.id;
        pending.conversationId = convId;
        pending.conversation = created;
      }
      const body: SendTurnRequest = {
        text,
        targets: selections,
        clientRequestId: pending.clientRequestId,
        ...(attachmentIds.length > 0 ? { attachmentIds } : {}),
        ...(interrupt ? { interrupt: true } : {}),
      };
      const response = await fetch(`${API}/conversations/${encodeURIComponent(convId)}/turns`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!response.ok) throw new HttpError(response.status, await readError(response));
      const data = (await response.json()) as SendTurnResponse;
      pendingRef.current = null;
      setRetrying(false);
      setInput("");
      dropSentAttachments(CHAT_ATTACH_SCOPE, attachmentIds);
      stickRef.current = true;
      if (created) {
        // 새 대화: 상태를 먼저 채우고 주소를 바꾼다(읽기 루프는 주소가 바뀌면 시작한다). 방금 만든 대화라 기록을 쌓지 않는다.
        commit(applySendResponse({ ...EMPTY_CHAT_STATE, conversation: { ...created, running: true } }, data));
        goToConversation(convId, "replace");
      } else if (stateRef.current.conversation?.id === convId) {
        commit(applySendResponse(stateRef.current, data));
        kickRef.current?.();
      }
      void refreshList();
    } catch (error) {
      if (error instanceof HttpError && error.status >= 400 && error.status < 500) {
        // 서버가 접수하지 않았다. 문구를 그대로 보여주고 다음 시도는 새 요청으로 보낸다.
        pendingRef.current = pending ? { ...pending, clientRequestId: newId() } : null;
        setSendError(error.message);
        setRetrying(false);
      } else {
        // 응답을 못 받았다. 입력을 지우지 않고 같은 id 로 다시 보낸다(서버는 한 번만 접수한다).
        setSendError(t("error.sendUnknown"));
        setRetrying(true);
      }
      void refreshList();
    } finally {
      setSending(false);
    }
  };

  /* ---------- 회의실 ---------- */
  /* ---------- meeting → relay ---------- */
  const handOffToRelay = async () => {
    if (!cid || relayBusy) return;
    setRelayBusy(true);
    setSendError(null);
    try {
      const response = await fetch(`${API}/conversations/${encodeURIComponent(cid)}/relay-plan`, { method: "POST" });
      if (!response.ok) throw new HttpError(response.status, await readError(response));
      const plan = (await response.json()) as RelayPlanResponse;
      setRelayPrefill({ id: `${plan.sourceConversationId}:${Date.now()}`, steps: pipelineStepsFromParsed(plan.steps, targets, prefs), lead: plan.lead, note: plan.note, by: plan.by });
      setMeetingStartError(null);
      writeChatUrl(`${MEETING_SETUP_URL}&mode=pipeline`, "push");
    } catch (error) {
      setSendError(error instanceof HttpError ? error.message : t("relay.error.request"));
    } finally {
      setRelayBusy(false);
    }
  };

  const startMeeting = async (request: MeetingStartRequest, draftText?: string) => {
    if (meetingStarting) return;
    const sig = JSON.stringify(request);
    let pending = meetingStartRef.current;
    if (!pending || pending.sig !== sig) pending = { sig, clientRequestId: newId() };
    meetingStartRef.current = pending;
    setMeetingStarting(true);
    setMeetingStartError(null);
    try {
      const body: CreateMeetingRequest = { ...request, clientRequestId: pending.clientRequestId };
      const response = await fetch(`${API}/meetings`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      if (!response.ok) throw new HttpError(response.status, await readError(response));
      const data = (await response.json()) as CreateMeetingResponse;
      meetingStartRef.current = null;
      stickRef.current = true;
      // 새 대화와 같은 순서: 상태를 먼저 채우고 주소를 바꾼다(읽기 루프는 주소가 바뀌면 이 대화의 기록을 처음부터 읽는다).
      commit(stateFromMeetingCreated(data));
      // 주제를 기다리는 방이면 넘어온 초안을 입력창에 채워 둔다(보내지는 않는다).
      if (draftText && isMeetingReady(data.meeting)) setRemarkDraft(data.conversation.id, draftText);
      goToConversation(data.conversation.id, "replace");
      void refreshList();
    } catch (error) {
      if (error instanceof HttpError && error.status >= 400 && error.status < 500) {
        meetingStartRef.current = null;
        setMeetingStartError(error.message);
      } else {
        // 응답을 못 받았다. 같은 id 로 다시 열면 서버는 회의실을 하나만 만든다.
        setMeetingStartError(t("error.meetingOpenUnknown"));
      }
      void refreshList();
    } finally {
      setMeetingStarting(false);
    }
  };

  // 열린 회의의 "한 번 더"는 rounds 없이 보낸다(MeetingControlRequest).
  const postMeeting = async (convId: string, body: MeetingActionRequest | MeetingControlRequest) => {
    const response = await fetch(`${API}/conversations/${encodeURIComponent(convId)}/meeting`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!response.ok) throw new HttpError(response.status, await readError(response));
    const data = (await response.json()) as MeetingActionResponse;
    if (stateRef.current.conversation?.id === convId) {
      stickRef.current = true;
      // 응답으로 바로 그리고, 스냅샷으로 다시 맞춘다 — 응답이 이미 읽은 기록보다 늦게 도착했어도 옛 상태로 남지 않는다.
      commit(applyMeetingResponse(stateRef.current, data));
      kickRef.current?.(true);
    }
    void refreshList();
  };

  const meetingControl = async (request: MeetingControlRequest) => {
    const convId = cidRef.current;
    if (!convId || meetingBusy || remarkSending) return;
    setMeetingBusy(request.action);
    setSendError(null);
    try {
      await postMeeting(convId, request);
    } catch (error) {
      setSendError(error instanceof HttpError ? error.message : t(isPipelineMeeting(stateRef.current.meeting) ? "error.pipelineRequestUnknown" : "error.meetingRequestUnknown"));
      kickRef.current?.(true);
    } finally {
      setMeetingBusy(null);
    }
  };

  // 참석자 자리를 켜고 끈다. 아래 줄의 조작(meetingBusy)과 따로 돈다 — 발언 중에도, 글을 보내는 중에도 된다.
  // 에이전트 회의는 모두 쉴 수 있으며 한 자리 이상 켜야 보낼 수 있다.
  const toggleSeat = async (seatId: string, active: boolean) => {
    const convId = cidRef.current;
    if (!convId) return;
    // 자리 id("s1"…)는 회의마다 같으므로 대화 id 와 묶어 둔다 — 요청 중에 다른 회의로 옮겨도 그쪽 자리가 잠기지 않는다.
    const key = seatPendingKey(convId, seatId);
    if (seatPendingRef.current.has(key)) return;
    const mark = (on: boolean) => {
      const next = new Set(seatPendingRef.current);
      if (on) next.add(key);
      else next.delete(key);
      seatPendingRef.current = next;
      setSeatPending(next);
    };
    mark(true);
    setSendError(null);
    try {
      await postMeeting(convId, { action: "seat", seatId, active });
    } catch (error) {
      setSendError(error instanceof HttpError ? error.message : t("error.seatChangeUnknown"));
      kickRef.current?.(true);
    } finally {
      mark(false);
    }
  };

  // 참석자 순서와 자리의 모델을 바꾼다. 화면을 먼저 바꾸고 보낸다 — 서버가 거절하면 서버의 상태로 되돌리고 이유를 아래 줄 알림에 보인다.
  // 연달아 누른 요청은 누른 순서대로 하나씩 보낸다(순서 바꾸기는 매번 자리 전부의 순서를 싣는다).
  const seatEditQueueRef = useRef<Promise<void>>(Promise.resolve());
  const editSeats = (optimistic: (current: ChatMeeting) => ChatMeeting, body: MeetingActionRequest, failText: string) => {
    const convId = cidRef.current;
    const before = stateRef.current;
    if (!convId || before.conversation?.id !== convId || !before.meeting) return;
    commit({ ...before, meeting: optimistic(before.meeting) });
    setSendError(null);
    seatEditQueueRef.current = seatEditQueueRef.current.then(async () => {
      try {
        await postMeeting(convId, body);
      } catch (error) {
        setSendError(error instanceof HttpError ? error.message : failText);
        kickRef.current?.(true);
      }
    });
  };
  const reorderSeats = (seatIds: string[]) =>
    editSeats((current) => withSeatOrder(current, seatIds), { action: "reorder", seatIds }, t("error.seatOrderUnknown"));
  const changeSeatModel = (seatId: string, choice: { target: ChatTargetId; model?: string; effort?: string }) =>
    editSeats(
      (current) => withSeatSelection(current, seatId, { id: choice.target, ...(choice.model ? { model: choice.model } : {}), ...(choice.effort ? { effort: choice.effort } : {}) }, targets.find((target) => target.id === choice.target)?.label),
      { action: "seatModel", seatId, target: choice.target, ...(choice.model ? { model: choice.model } : {}), ...(choice.effort ? { effort: choice.effort } : {}) },
      t("error.seatModelUnknown"),
    );
  // 참석자를 더한다. 자리 이름·순서는 서버가 정하므로 미리 그리지 않고 응답을 기다린다.
  const addSeat = (choice: { target: ChatTargetId; model?: string; effort?: string }) =>
    editSeats((current) => current, { action: "addSeat", target: choice.target, ...(choice.model ? { model: choice.model } : {}), ...(choice.effort ? { effort: choice.effort } : {}) }, t("error.seatAddFailed"));
  const removeSeat = (seatId: string) =>
    editSeats((current) => current, { action: "removeSeat", seatId }, t("error.seatChangeUnknown"));
  const addStep = (choice: { target: ChatTargetId; model?: string; effort?: string; role: string; index: number }) =>
    editSeats((current) => current, { action: "addStep", ...choice }, t("error.seatAddFailed"));
  // 발언 방식(차례로 ↔ 동시에)을 바꾼다. 바꾼 값을 먼저 그리고 보낸다 — 다음에 시작하는 차례부터 적용된다.
  const setSpeak = (mode: MeetingSpeak) =>
    editSeats((current) => withMeetingSpeak(current, mode), { action: "speak", mode }, t("error.speakModeUnknown"));

  const sendRemark = async (rounds?: number, interrupt = false) => {
    const convId = cidRef.current;
    const text = remarkText.trim();
    const attached = convId ? scopeAttachments(convId) : NO_ATTACHMENTS;
    const attachmentIds = attached.flatMap((item) => (item.status === "ready" && item.attachment ? [item.attachment.id] : []));
    if (!convId || (!text && attachmentIds.length === 0) || remarkSending || meetingBusy) return;
    if (attached.some((item) => item.status === "uploading")) return;
    // 이 글로 시작하는 차례의 방식을 함께 싣는다 — 토글 요청이 늦거나 잃어도 화면에 보이는 방식으로 돈다.
    // 단계 진행에는 방식이 없고, 잠긴 동안에는 싣지 않는다.
    const meetingNow = stateRef.current.meeting;
    if (pendingSeats.size) return;
    const facilitatorOnly = directFor === convId && !!meetingNow?.auto;
    const speakNow = meetingNow ? meetingSpeakToggle(meetingNow) : null;
    const speak = speakNow && !speakNow.locked ? speakNow.mode : undefined;
    const sig = JSON.stringify([convId, text, rounds ?? null, attachmentIds, speak ?? null, facilitatorOnly]);
    let pending = remarkPendingRef.current;
    if (!pending || pending.sig !== sig) pending = { sig, clientRequestId: newId(), interrupt };
    remarkPendingRef.current = pending;
    setRemarkSending(true);
    setSendError(null);
    try {
      await postMeeting(convId, { action: "remark", interrupt: pending.interrupt, text, clientRequestId: pending.clientRequestId, ...(facilitatorOnly ? { facilitatorOnly } : {}), ...(rounds ? { rounds } : {}), ...(attachmentIds.length > 0 ? { attachmentIds } : {}), ...(speak ? { speak } : {}) });
      remarkPendingRef.current = null;
      setRemarkRetrying(false);
      setDirectFor((id) => id === convId ? null : id);
      setRemarkDraft(convId, "");
      dropSentAttachments(convId, attachmentIds);
    } catch (error) {
      if (error instanceof HttpError && error.status >= 400 && error.status < 500) {
        remarkPendingRef.current = null;
        setSendError(error.message);
        setRemarkRetrying(false);
      } else {
        // 응답을 못 받았다. 입력을 지우지 않고 같은 id 로 다시 보낸다(서버는 한 번만 접수한다).
        const current = stateRef.current.meeting;
        const what = isMeetingReady(current) ? (isPipelineMeeting(current) ? "task" : "topic") : isPipelineMeeting(current) ? "instruction" : isOpenMeeting(current) ? "message" : "remark";
        setSendError(t(`error.receivedUnknown.${what}`));
        setRemarkRetrying(true);
        kickRef.current?.(true);
      }
    } finally {
      setRemarkSending(false);
    }
  };

  const stopRun = async (runId: string) => {
    setStoppingIds((current) => new Set(current).add(runId));
    try {
      const response = await fetch(`${API}/runs/${encodeURIComponent(runId)}/stop`, { method: "POST" });
      if (!response.ok) throw new HttpError(response.status, await readError(response));
      const data = (await response.json()) as { run: ChatRun };
      if (stateRef.current.conversation?.id === data.run.conversationId) {
        commit(applyRunAccepted(stateRef.current, data.run));
        kickRef.current?.();
      }
    } catch (error) {
      setSendError(error instanceof Error ? error.message : t("error.stop"));
    } finally {
      setStoppingIds((current) => {
        const next = new Set(current);
        next.delete(runId);
        return next;
      });
    }
  };

  const stopAll = async () => {
    setStoppingAll(true);
    try {
      const running = Object.values(stateRef.current.runs).filter((run) => run.status === "running");
      await Promise.all(running.map((run) => stopRun(run.id)));
    } finally {
      setStoppingAll(false);
    }
  };

  const synthesize = async (turn: ChatTurn, target: ChatTargetId) => {
    if (synthesizing) return;
    setSynthesizing(true);
    setSendError(null);
    try {
      // 그 질문에 썼던 모델·강도를 우선, 없으면 지금 고른 값.
      const used = turn.targets.find((item) => item.id === target);
      const selection = used?.model || used?.effort
        ? toSelection(targetInfo[target], target, { model: used.model, effort: used.effort })
        : toSelection(targetInfo[target], target, prefs[target]);
      const body: SynthesizeRequest = { target: selection, clientRequestId: newId() };
      const response = await fetch(`${API}/conversations/${encodeURIComponent(turn.conversationId)}/turns/${encodeURIComponent(turn.id)}/synthesize`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!response.ok) throw new HttpError(response.status, await readError(response));
      const data = (await response.json()) as { run: ChatRun; lastEventId: number };
      if (stateRef.current.conversation?.id === turn.conversationId) {
        stickRef.current = true;
        commit(applyRunAccepted(stateRef.current, data.run));
        kickRef.current?.();
      }
    } catch (error) {
      setSendError(error instanceof Error ? error.message : t("error.synthesize"));
    } finally {
      setSynthesizing(false);
    }
  };

  const synthTargetsFor = (turn: ChatTurn): ChatTargetId[] =>
    turn.targets.map((item) => item.id).filter((id) => availableIds.has(id) && !busyTargets.has(id));

  const activeTitle = setupOpen ? t("meeting.room") : state.conversation?.title || (cid ? "" : t("conversation.new"));
  const runName = useCallback((run: ChatRun) => run.targetLabel ?? targetLabel(run.target, targetNames.names), [targetNames]);
  const notify = useRunNotify(state.runs, activeTitle, runName);
  // 제목 바꾸기: 연 대화가 있을 때만. 머리줄 제목 자리에서 바로 고친다.
  const [titleDraft, setTitleDraft] = useState<string | null>(null);
  const [titleError, setTitleError] = useState<string | null>(null);
  // 다른 대화로 옮기면 고치던 제목을 버린다(렌더 중에 맞춘다 — 효과에서 상태를 바꾸지 않게).
  const [titleFor, setTitleFor] = useState(cid);
  if (titleFor !== cid) {
    setTitleFor(cid);
    setTitleDraft(null);
    setTitleError(null);
  }
  const saveTitle = async () => {
    const next = titleDraft?.trim();
    if (!cid || !next || next === state.conversation?.title) { setTitleDraft(null); return; }
    try {
      const response = await fetch(`${API}/conversations/${encodeURIComponent(cid)}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ title: next }) });
      if (!response.ok) { setTitleError(await readError(response)); return; }
      const data = (await response.json()) as { conversation: ChatConversationSummary };
      setState((current) => (current.conversation?.id === cid ? { ...current, conversation: { ...current.conversation, title: data.conversation.title } } : current));
      setConversations((current) => current.map((item) => (item.id === cid ? { ...item, title: data.conversation.title } : item)));
      setTitleDraft(null);
      setTitleError(null);
    } catch {
      setTitleError(t("title.saveFailed"));
    }
  };
  const listProps = {
    conversations,
    activeId: cid,
    loadError: listError,
    now,
    onNew: startNewConversation,
    onMeeting: openMeetingSetup,
    onDelete: deleteConversation,
    onPin: pinConversation,
    mode: (isMeeting || setupOpen ? "meeting" : "chat") as "chat" | "meeting",
  };

  const shownPreview = preview && preview.conversationId === cid ? preview : null;
  const closePreview = () => {
    setPreview(null);
    requestAnimationFrame(() => {
      if (shownPreview?.trigger.isConnected) shownPreview.trigger.focus({ preventScroll: true });
    });
  };

  return (
    <TargetNamesProvider value={targetNames}>
    <FilePreviewProvider open={openPreview}>
    <div className="flex h-full min-h-0 min-w-0 max-w-full overflow-hidden" style={{ background: "var(--chat-bg)", color: "var(--chat-text)" }}>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        {/* relative: 회의 비용·자료 펼침이 이 줄 폭 안에 놓인다. group/head: 자료 단추가 있으면 좁은 화면에서 한도 표시가 자리를 내준다(MeetingView GAUGE_YIELDS). */}
        <header className="group/head relative flex min-h-12 min-w-0 items-center gap-2 border-b px-3 py-1 sm:min-h-14 sm:gap-3 sm:px-4" style={{ borderColor: "var(--chat-border)", background: "var(--chat-surface)" }}>
          <button
            type="button"
            onClick={() => setListOpen(true)}
            className={`${ICON_BUTTON} gap-1 text-xs font-semibold md:hidden`}
            style={{ color: "var(--chat-accent)" }}
            aria-label={t("list.open")}
            title={t("list.open")}
          >
            <List size={18} aria-hidden="true" />
            <span className="hidden sm:inline">{t("list.short")}</span>
          </button>
          <Mascot runs={appStatus.runs} conversationId={cid} justFinished={!!cid && appStatus.finishedConversations.includes(cid)} onOpenConversation={(id) => goToConversation(id)} />
          {/* 회의실에서는 대상별 로고 줄을 쓰지 않는다 — 같은 대상이 여러 자리에 앉으므로 아래 자리 줄(MeetingSeatStrip)이 대신한다. */}
          {!setupOpen && !isMeeting && <AgentStrip ids={stripIds} latest={latest} now={now} />}
          {/* 미리보기를 열어 머리줄이 좁아져도 제목은 조금 남긴다(비용 칸이 먼저 줄어든다). */}
          <div className="flex min-w-0 flex-1 flex-col sm:min-w-24">
            {titleDraft === null ? (
              <div className="group/title flex min-w-0 items-center gap-0.5">
                <h1 className="min-w-0 truncate text-xs font-semibold tracking-[-0.01em] sm:text-sm" title={activeTitle}>{activeTitle}</h1>
                {cid && state.conversation && (
                  <button type="button" onClick={() => setTitleDraft(state.conversation?.title ?? "")} className={`${ICON_BUTTON} opacity-60 hover:opacity-100`} style={{ color: "var(--chat-text-muted)" }} aria-label={t("title.rename")} title={t("title.rename")} data-role="rename">
                    <Pencil size={13} aria-hidden="true" />
                  </button>
                )}
              </div>
            ) : (
              <form className="flex min-w-0 items-center gap-0.5" onSubmit={(event) => { event.preventDefault(); void saveTitle(); }}>
                <input
                  autoFocus
                  value={titleDraft}
                  maxLength={200}
                  onChange={(event) => setTitleDraft(event.target.value)}
                  onKeyDown={(event) => { if (event.key === "Escape") { setTitleDraft(null); setTitleError(null); } }}
                  aria-label={t("title.rename")}
                  aria-invalid={titleError ? true : undefined}
                  className="min-h-8 min-w-0 flex-1 rounded-md border px-2 text-sm font-semibold outline-none focus-visible:border-[var(--chat-focus)]"
                  style={{ borderColor: titleError ? "var(--chat-warn)" : "var(--chat-border)", background: "var(--chat-bg)", color: "var(--chat-text)" }}
                />
                <button type="submit" className={ICON_BUTTON} style={{ color: "var(--chat-accent)" }} aria-label={t("common.save")} title={t("common.save")}><Check size={14} aria-hidden="true" /></button>
                <button type="button" onClick={() => { setTitleDraft(null); setTitleError(null); }} className={ICON_BUTTON} style={{ color: "var(--chat-text-muted)" }} aria-label={t("common.cancel")} title={t("common.cancel")}><X size={14} aria-hidden="true" /></button>
              </form>
            )}
            {titleError && <span role="alert" className="truncate text-[10px]" style={{ color: "var(--chat-warn)" }}>{titleError}</span>}
            {isMeeting && meeting && <MeetingStatusLine meeting={meeting} />}
          </div>
          {reconnecting && <span role="status" className="shrink-0 text-[10px]" style={{ color: "var(--chat-text-secondary)" }}>{t("status.reconnecting")}</span>}
          {isMeeting && cid && <WorkFilesButton key={`files:${cid}`} conversationId={cid} version={finishedRuns} />}
          {isMeeting && cost && <MeetingCostButton key={`cost:${cid}`} cost={cost} pipeline={isPipeline} now={costNow} />}
          {notify.supported && (
            <button
              type="button"
              onClick={() => void notify.toggle()}
              className={ICON_BUTTON}
              style={{ color: notify.on ? "var(--chat-accent)" : "var(--chat-text-secondary)" }}
              aria-pressed={notify.on}
              aria-label={notify.denied ? t("notify.blocked") : notify.on ? t("notify.off") : t("notify.on")}
              title={notify.denied ? t("notify.blocked") : notify.on ? t("notify.off") : t("notify.on")}
              data-role="notify"
            >
              {notify.on ? <Bell size={16} aria-hidden="true" /> : <BellOff size={16} aria-hidden="true" />}
            </button>
          )}
          {update?.latest && update.url && (
            <a
              href={update.url}
              target="_blank"
              rel="noopener noreferrer"
              className={ICON_BUTTON}
              style={{ color: "var(--chat-accent)" }}
              aria-label={t("update.available", { latest: update.latest, current: update.current })}
              title={t("update.available", { latest: update.latest, current: update.current })}
              data-role="update"
            >
              <CircleArrowUp size={16} aria-hidden="true" />
            </a>
          )}
          <button type="button" onClick={() => setSettingsOpen(true)} className={ICON_BUTTON} style={{ color: "var(--chat-text-secondary)" }} aria-label={t("settings.title")} title={t("settings.title")}>
            <Settings size={16} aria-hidden="true" />
          </button>
        </header>
        <main className="flex min-h-0 min-w-0 flex-1 flex-col">
          {team && (
            <div className="flex min-w-0 items-center gap-2 border-b px-3 py-1" style={{ borderColor: "var(--chat-border)" }}>
              {([false, true] as const).map(work => (
                <button key={String(work)} type="button" aria-pressed={showRelay === work}
                  className="min-h-11 rounded-lg px-3 text-xs font-semibold transition-colors hover:bg-[var(--chat-surface-muted)] active:opacity-70 focus-visible:outline-2"
                  style={showRelay === work ? { background: "var(--chat-surface-muted)", color: "var(--chat-accent)" } : { color: "var(--chat-text-secondary)" }}
                  onClick={() => setViewDecision(work ? null : cid)}>
                  {t(work ? "team.relayStage" : "team.chair")}{work && team.steps.length ? " · " + team.index + "/" + team.steps.length : ""}
                </button>
              ))}
            </div>
          )}
          {isMeeting && meeting && (!team || (meeting.state !== "running" && (!showRelay || meeting.state === "error"))) && (
            // 자리 줄과 아래 입력 줄은 같은 부모의 형제다. key 가 같으면 회의와 보통 대화를 오갈 때 옛 자리 줄이 화면에 남아 겹친다 — 이름을 나눈다.
            <MeetingSeatStrip
              key={`seats:${cid}`}
              meeting={meeting}
              latestBySeat={latestBySeat}
              usageBySeat={usageBySeat}
              onToggleSeat={(seatId, active) => void toggleSeat(seatId, active)}
              pendingSeats={pendingSeats}
              seatEdit={{ targets, prefs, onOpenModels, onReorder: reorderSeats, onSeatModel: changeSeatModel, onAddSeat: addSeat, onRemoveSeat: removeSeat, onAddStep: addStep }}
              onSpeak={setSpeak}
            />
          )}
          <div
            ref={scrollRef}
            onScroll={onScroll}
            role={setupOpen ? undefined : "log"}
            aria-live={setupOpen ? undefined : "polite"}
            aria-label={setupOpen ? t("setup.title") : t("main.label")}
            className="min-h-0 min-w-0 flex-1 overflow-y-auto overflow-x-hidden px-3 py-3 md:px-5"
          >
            <div className="mx-auto flex w-full min-w-0 max-w-[1200px] flex-col gap-4">
              {loadError && <p className="text-sm" style={{ color: "var(--chat-text)" }}>{loadError}</p>}
              {setupOpen && (targets.length > 0 ? (
                <MeetingSetup
                  key={relayPrefill?.id ?? setupMode ?? "stored"}
                  initialMode={setupMode}
                  prefill={relayPrefill ?? undefined}
                  targets={targets}
                  selected={selected}
                  prefs={prefs}
                  onOpenModels={onOpenModels}
                  starting={meetingStarting}
                  errorText={meetingStartError}
                  onStart={(request, draftText) => void startMeeting(request, draftText)}
                />
              ) : (
                <p role="status" className="text-xs" style={{ color: "var(--chat-text-secondary)" }}>{targetsError ?? t("status.modelsLoading")}</p>
              ))}
              {isMeeting && <MeetingBody key={autoResult?.run.id ?? "transcript"} items={visibleTranscript} result={showRelay ? null : autoResult} cost={team ? meetingCost(Object.values(state.runs).filter(r => !!r.meta?.phase === showRelay)) : cost} targetInfo={targetInfo} now={now} pipeline={isPipeline || showRelay} />}
              {!setupOpen && !isMeeting && state.turns.map((turn) => (
                <TurnView
                  key={turn.id}
                  turn={turn}
                  runs={runsOfTurn(state, turn.id)}
                  targetInfo={targetInfo}
                  now={now}
                  stoppingIds={stoppingIds}
                  onStop={(runId) => void stopRun(runId)}
                  synthTargets={synthTargetsFor(turn)}
                  synthTarget={synthChoice[turn.id] ?? null}
                  onSynthTargetChange={(turnId, target) => setSynthChoice((current) => ({ ...current, [turnId]: target }))}
                  onSynthesize={(item, target) => void synthesize(item, target)}
                  synthesizing={synthesizing}
                />
              ))}
            </div>
          </div>
          {isMeeting && meeting && cid && (
            <MeetingBar
              conversationId={cid}
              key={`bar:${cid}`}
              meeting={meeting}
              text={remarkText}
              onTextChange={(value) => { if (cid) setRemarkDraft(cid, value); }}
              onRemark={(rounds, interrupt) => void sendRemark(rounds, interrupt)}
              facilitatorOnly={directFor === cid}
              onFacilitatorOnly={(checked) => setDirectFor(checked ? cid : null)}
              changingSeats={pendingSeats.size > 0}
              sending={remarkSending}
              retrying={remarkRetrying}
              busy={meetingBusy}
              onAction={(request) => void meetingControl(request)}
              errorText={sendError}
              onDismissError={() => setSendError(null)}
              attachments={attachments}
              onAddFiles={(files) => void addFiles(files)}
              onRemoveAttachment={removeAttachment}
              textareaRef={remarkRef}
              writerPicker={{ targets, prefs, onOpenModels }}
              onRelay={isPipeline ? undefined : () => void handOffToRelay()}
              relayBusy={relayBusy}
            />
          )}
          {!setupOpen && !isMeeting && (
            <Composer
              targets={targets}
              selected={selectedSet}
              onToggle={toggleTarget}
              prefs={prefs}
              onPrefChange={changePref}
              onOpenModels={onOpenModels}
              busyTargets={busyTargets}
              interruptTargets={interruptTargets}
              text={input}
              onTextChange={setInput}
              onSend={() => void send()}
              sending={sending}
              canSend={canSend}
              errorText={sendError}
              onDismissError={() => setSendError(null)}
              retrying={retrying}
              targetsError={targetsError}
              attachments={attachments}
              onAddFiles={(files) => void addFiles(files)}
              onRemoveAttachment={removeAttachment}
              anyRunning={anyRunning}
              onStopAll={() => void stopAll()}
              stoppingAll={stoppingAll}
              textareaRef={textareaRef}
            />
          )}
        </main>
      </div>

      {shownPreview && <FilePreviewPanel key={shownPreview.id} target={shownPreview} onClose={closePreview} />}

      {asideCollapsed || shownPreview ? (
        <aside className="session-sidebar hidden w-10 shrink-0 flex-col items-center gap-1 border-l pt-2 md:flex" style={{ borderColor: "var(--chat-border)", background: "var(--chat-surface)" }} aria-label={t("list.collapsed")}>
          <button type="button" onClick={() => { setPreview(null); setCollapsed(false); }} className={ICON_BUTTON} style={{ color: "var(--chat-text-secondary)" }} aria-label={t("list.expand")} title={t("list.expand")}>
            <ChevronsLeft aria-hidden="true" className="session-chevron h-4 w-4" />
          </button>
          <button type="button" onClick={startNewConversation} className={ICON_BUTTON} style={{ color: "var(--chat-accent)" }} aria-label={t("conversation.new")} title={t("conversation.new")}>
            <Plus aria-hidden="true" className="h-4 w-4" />
          </button>
          <button type="button" onClick={() => { const latest = latestOf(conversations, "meeting"); if (latest) goToConversation(latest.id, "push"); else openMeetingSetup(); }} className={ICON_BUTTON} style={{ color: "var(--chat-accent)" }} aria-label={t("meeting.room")} title={t("meeting.room")}>
            <Users aria-hidden="true" className="h-4 w-4" />
          </button>
          <span className="mt-1 text-[9px] tabular-nums" style={{ color: "var(--chat-text-muted)" }}>{conversations.length}</span>
        </aside>
      ) : (
        <aside className="session-sidebar hidden w-60 shrink-0 border-l md:block lg:w-72" style={{ borderColor: "var(--chat-border)", background: "var(--chat-surface)" }}>
          <ConversationList {...listProps} onSelect={(id) => goToConversation(id, "push")} onCollapse={() => setCollapsed(true)} />
        </aside>
      )}

      {settingsOpen && <SettingsPanel lang={lang} firstRun={firstRun} onLanguage={onLanguage} onClose={() => { setSettingsOpen(false); if (firstRun) onStarted(); }} onChanged={() => void loadTargets()} />}

      {listOpen && (
        <div
          className="app-safe-frame session-overlay fixed inset-0 z-50 flex pb-[env(safe-area-inset-bottom)] md:hidden"
          role="dialog"
          aria-modal="true"
          aria-label={t("list.title")}
          onClick={(event) => { if (event.target === event.currentTarget) setListOpen(false); }}
          onKeyDown={(event) => { if (event.key === "Escape") setListOpen(false); }}
        >
          <ConversationList
            {...listProps}
            onSelect={(id) => { goToConversation(id, "push"); setListOpen(false); }}
            onClose={() => setListOpen(false)}
          />
        </div>
      )}
    </div>
    </FilePreviewProvider>
    </TargetNamesProvider>
  );
}
