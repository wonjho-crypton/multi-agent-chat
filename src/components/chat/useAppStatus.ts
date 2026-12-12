"use client";

import { useEffect, useRef, useState } from "react";
import { statusPollMs } from "@/lib/chat/appStatus";
import type { ChatAppStatus, ChatAppStatusRun } from "@/lib/chat/types";

/** 답이 모두 끝난 직후 "끝남" 그림을 보여 주는 시간. */
const DONE_FLASH_MS = 2500;

/**
 * 앱 전체에서 실행 중인 답(다른 대화·다른 탭에서 보낸 것 포함).
 * 실행 중인 답이 있을 때만 짧은 간격으로 묻고, 없으면 길게 쉰다. 탭이 가려져 있으면 묻지 않는다.
 * localRunning: 지금 열어 둔 대화에 실행 중인 답이 있는지 — 바뀌면 바로 다시 묻는다.
 */
export function useAppStatus(localRunning: boolean): { runs: ChatAppStatusRun[]; justFinished: boolean; finishedConversations: string[] } {
  const [runs, setRuns] = useState<ChatAppStatusRun[]>([]);
  const [justFinished, setJustFinished] = useState(false);
  const [finishedConversations, setFinishedConversations] = useState<string[]>([]);
  const localRef = useRef(localRunning);
  const kickRef = useRef<() => void>(() => {});

  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let flash: ReturnType<typeof setTimeout> | undefined;
    let loading = false;
    let again = false;
    let count = 0;
    let previous: ChatAppStatusRun[] = [];
    let seen = "[]";
    const show = (next: ChatAppStatusRun[]) => {
      const key = JSON.stringify(next.map((run) => [run.runId, run.phase, run.title, run.label]));
      if (key !== seen) {
        seen = key;
        setRuns(next);
      }
    };
    const load = async () => {
      if (loading) {
        again = true;
        return;
      }
      loading = true;
      clearTimeout(timer);
      try {
        const response = await fetch("/api/chat/status", { cache: "no-store" });
        if (!response.ok) throw new Error(String(response.status));
        const body = (await response.json()) as ChatAppStatus;
        if (stopped) return;
        const next = Array.isArray(body.running) ? body.running : [];
        show(next);
        const active = new Set(next.map((run) => run.conversationId));
        const finished = [...new Set(previous.map((run) => run.conversationId))].filter((id) => !active.has(id));
        previous = next;
        if (finished.length) {
          setFinishedConversations(finished);
          setTimeout(() => { if (!stopped) setFinishedConversations([]); }, DONE_FLASH_MS);
        }
        if (next.length > 0) {
          clearTimeout(flash);
          setJustFinished(false);
        } else if (count > 0) {
          setJustFinished(true);
          clearTimeout(flash);
          flash = setTimeout(() => setJustFinished(false), DONE_FLASH_MS);
        }
        count = next.length;
      } catch {
        // 서버에 닿지 못하면 모르는 상태다 — 일하는 것처럼 남겨 두지 않는다.
        if (stopped) return;
        count = 0;
        previous = [];
        show([]);
      } finally {
        loading = false;
      }
      if (stopped) return;
      if (again) {
        again = false;
        void load();
        return;
      }
      if (!document.hidden) timer = setTimeout(() => void load(), statusPollMs(count, localRef.current));
    };
    kickRef.current = () => void load();
    const onVisibility = () => {
      if (document.hidden) clearTimeout(timer);
      else void load();
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("focus", onVisibility);
    void load();
    return () => {
      stopped = true;
      clearTimeout(timer);
      clearTimeout(flash);
      kickRef.current = () => {};
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("focus", onVisibility);
    };
  }, []);

  useEffect(() => {
    localRef.current = localRunning;
    kickRef.current();
  }, [localRunning]);

  return { runs, justFinished, finishedConversations };
}
