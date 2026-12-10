import { t } from "./i18n/index.ts";

/**
 * 구독 한도를 글로 적는 곳들이 함께 쓰는 이름과 시간. 화면에는 언제나 "남은 양"으로 적는다.
 */

/** "7d" → 주간, "5h" → 5시간, 그 밖("<분>m")은 길이 그대로. */
export function limitWindowLabel(windowId: string): string {
  if (windowId === "7d") return t("limit.window.weekly");
  if (windowId === "5h") return t("limit.window.5h");
  const minutes = /^(\d+)m$/.exec(windowId);
  if (!minutes) return windowId;
  const length = Number(minutes[1]);
  if (length > 0 && length % 1440 === 0) return t("time.days", { d: length / 1440 });
  if (length > 0 && length % 60 === 0) return t("time.hours", { h: length / 60 });
  return t("time.minutes", { m: length });
}

/** 한도 칸의 이름: "주간", 묶음이 있으면 "Gemini 주간". */
export function limitName(limit: { group?: string; window: string }): string {
  return [limit.group, limitWindowLabel(limit.window)].filter(Boolean).join(" ");
}

/** 남은 시간: "2일 5시간", "3시간 12분", "12분". 1분보다 짧아도 "1분". */
export function formatTimeSpan(ms: number): string {
  const total = Math.max(1, Math.ceil(ms / 60_000));
  const d = Math.floor(total / 1440);
  const h = Math.floor((total % 1440) / 60);
  const m = total % 60;
  if (d > 0) return h > 0 ? t("time.daysHours", { d, h }) : t("time.days", { d });
  if (h > 0) return m > 0 ? t("time.hoursMinutes", { h, m }) : t("time.hours", { h });
  return t("time.minutes", { m });
}

/** "3시간 12분 뒤 초기화". 시각을 모르거나 이미 지났으면 null. */
export function resetInText(resetsAt: string | undefined, now: number): string | null {
  const at = resetsAt ? Date.parse(resetsAt) : NaN;
  if (!Number.isFinite(at) || at <= now) return null;
  return t("limit.resetIn", { time: formatTimeSpan(at - now) });
}
