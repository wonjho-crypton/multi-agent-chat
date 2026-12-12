"use client";

import { useEffect, useState } from "react";
import type { ChatUpdateInfo } from "@/lib/chat/types";

/**
 * 새 버전 알림. 화면을 열 때 한 번, 설정을 닫을 때(확인을 켜고 껐을 수 있다) 다시 묻는다.
 * GitHub 에 묻는 일은 서버가 하루 한 번만 한다 — 여기서는 서버가 기억한 값을 읽을 뿐이다.
 */
export function useUpdateInfo(settingsOpen: boolean): ChatUpdateInfo | null {
  const [info, setInfo] = useState<ChatUpdateInfo | null>(null);
  useEffect(() => {
    if (settingsOpen) return;
    let stopped = false;
    void fetch("/api/chat/update", { cache: "no-store" })
      .then((res) => (res.ok ? (res.json() as Promise<ChatUpdateInfo>) : null))
      .then((next) => { if (!stopped) setInfo(next); })
      .catch(() => undefined);
    return () => { stopped = true; };
  }, [settingsOpen]);
  return info;
}
