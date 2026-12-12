"use client";

import { useEffect, useRef, useSyncExternalStore } from "react";
import { t } from "@/lib/chat/i18n";
import type { ChatRun } from "@/lib/chat/types";

const KEY = "mmc.notify";
const CHANGED = "mmc-notify-changed";

function subscribe(onChange: () => void) {
  window.addEventListener("storage", onChange);
  window.addEventListener(CHANGED, onChange);
  return () => {
    window.removeEventListener("storage", onChange);
    window.removeEventListener(CHANGED, onChange);
  };
}

/** "허락 상태|켬 여부". 알림이 없는 브라우저와 서버에서는 "unsupported". */
function snapshot(): string {
  if (typeof window === "undefined" || !("Notification" in window)) return "unsupported";
  let saved = "";
  try { saved = window.localStorage.getItem(KEY) ?? ""; } catch { /* 저장소를 못 읽으면 꺼진 것으로 */ }
  return `${Notification.permission}|${saved}`;
}

/**
 * 답이 끝났을 때 브라우저 알림. 켜 둔 때만, 그리고 이 탭을 보고 있지 않을 때만 띄운다(보고 있으면 화면이 이미 알려 준다).
 * 켜는 것은 사용자가 단추를 누를 때 브라우저의 허락을 받는다. 켬/끔은 이 브라우저에만 남는다.
 */
export function useRunNotify(runs: Record<string, ChatRun>, title: string, nameOf: (run: ChatRun) => string) {
  const snap = useSyncExternalStore(subscribe, snapshot, () => "unsupported");
  const supported = snap !== "unsupported";
  const on = snap === "granted|1";
  const denied = snap.startsWith("denied|");
  const seen = useRef<Map<string, ChatRun["status"]>>(new Map());

  useEffect(() => {
    const before = seen.current;
    const next = new Map<string, ChatRun["status"]>();
    for (const run of Object.values(runs)) {
      next.set(run.id, run.status);
      const was = before.get(run.id);
      if (!on || was !== "running" || run.status === "running") continue;
      if (!document.hidden && document.hasFocus()) continue;
      const body = run.status === "done" ? t("notify.done", { name: nameOf(run) }) : t("notify.failed", { name: nameOf(run) });
      try {
        const note = new Notification(title || t("conversation.new"), { body, tag: run.id });
        note.onclick = () => { window.focus(); note.close(); };
      } catch {
        /* 알림을 띄우지 못하는 환경이면 넘긴다 — 화면 표시는 그대로다. */
      }
    }
    seen.current = next;
  }, [runs, on, title, nameOf]);

  const save = (value: "0" | "1") => {
    try { window.localStorage.setItem(KEY, value); } catch { /* 저장하지 못하면 이번 화면에서만 */ }
    window.dispatchEvent(new Event(CHANGED));
  };

  const toggle = async () => {
    if (!supported) return;
    if (on) {
      save("0");
      return;
    }
    const permission = Notification.permission === "default" ? await Notification.requestPermission() : Notification.permission;
    if (permission === "granted") save("1");
    else window.dispatchEvent(new Event(CHANGED));
  };

  return { on, denied, toggle, supported };
}
