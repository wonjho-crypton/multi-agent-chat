import fs from "node:fs";
import path from "node:path";
import { mmcHome } from "./paths.ts";
import { readSettings } from "./settings.ts";
import type { ChatUpdateInfo } from "./types.ts";

/**
 * 새 버전 알림. GitHub 의 "최신 릴리스" 하나만 묻고, 이 앱의 버전(package.json)보다 높으면 알린다.
 * - 릴리스 기준이다. 커밋이 올라가도 릴리스를 만들지 않으면 알리지 않는다.
 * - 하루에 한 번만 묻는다. 물은 시각과 답은 <앱 폴더>/update-check.json 에 둔다. 실패해도 그 시각을 적어 다시 조르지 않는다.
 * - 보내는 것은 이 저장소의 공개 주소로 가는 요청 하나다. 계정·대화·설정은 보내지 않는다.
 * - 설정에서 끄거나 MMC_UPDATE_CHECK=0 이면 묻지 않는다.
 */
export const UPDATE_LIMITS = {
  /** 다시 묻기까지. */
  intervalMs: 24 * 3_600_000,
  /** 한 번 기다리는 시간. */
  timeoutMs: 5_000,
} as const;

export const RELEASES_PAGE = "https://github.com/wonjho-crypton/multi-model-chat/releases";
const LATEST_URL = "https://api.github.com/repos/wonjho-crypton/multi-model-chat/releases/latest";

interface Stored {
  checkedAt: string;
  latest?: string;
  url?: string;
}

function storePath(): string {
  return path.join(mmcHome(), "update-check.json");
}

function readStored(): Stored | null {
  try {
    const raw = JSON.parse(fs.readFileSync(storePath(), "utf8")) as Partial<Stored>;
    if (typeof raw.checkedAt !== "string") return null;
    return {
      checkedAt: raw.checkedAt,
      ...(typeof raw.latest === "string" ? { latest: raw.latest } : {}),
      ...(typeof raw.url === "string" ? { url: raw.url } : {}),
    };
  } catch {
    return null;
  }
}

function writeStored(value: Stored): void {
  fs.mkdirSync(mmcHome(), { recursive: true, mode: 0o700 });
  const file = storePath();
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

let currentCache: string | null = null;

/** 이 앱의 버전. 서버는 저장소 폴더에서 돌므로 그 package.json 을 읽는다. */
export function currentVersion(): string {
  if (currentCache) return currentCache;
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(process.cwd(), "package.json"), "utf8")) as { version?: unknown };
    currentCache = typeof pkg.version === "string" ? pkg.version : "0.0.0";
  } catch {
    currentCache = "0.0.0";
  }
  return currentCache;
}

/** "v1.2.3", "1.2.3-beta" → [1,2,3]. 숫자 세 개를 읽지 못하면 null. */
export function parseVersion(text: string): [number, number, number] | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(text.trim());
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

/** a 가 b 보다 높은가. 읽지 못하는 값이면 false. */
export function isNewer(a: string, b: string): boolean {
  const x = parseVersion(a);
  const y = parseVersion(b);
  if (!x || !y) return false;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
}

/** GitHub 에 최신 릴리스를 묻는다. 못 읽으면 null. */
async function fetchLatest(): Promise<{ latest: string; url: string } | null> {
  try {
    const res = await fetch(process.env.MMC_UPDATE_URL || LATEST_URL, {
      headers: { Accept: "application/vnd.github+json", "User-Agent": "multi-model-chat" },
      signal: AbortSignal.timeout(UPDATE_LIMITS.timeoutMs),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as { tag_name?: unknown; html_url?: unknown; draft?: unknown; prerelease?: unknown };
    if (typeof body.tag_name !== "string" || body.draft === true || body.prerelease === true) return null;
    const url = typeof body.html_url === "string" && body.html_url.startsWith("https://github.com/") ? body.html_url : RELEASES_PAGE;
    return { latest: body.tag_name.replace(/^v/, ""), url };
  } catch {
    return null;
  }
}

export function updateCheckEnabled(): boolean {
  if (process.env.MMC_UPDATE_CHECK === "0") return false;
  try {
    return readSettings().updateCheck !== false;
  } catch {
    return true;
  }
}

declare global {
  var __mmcUpdateCheck: Promise<void> | undefined;
}

/**
 * 지금 알고 있는 새 버전. 하루가 지났으면 GitHub 에 다시 묻는다(동시에 여러 번 묻지 않는다).
 * now 는 시험에서만 바꾼다.
 */
export async function getUpdateInfo(now = Date.now()): Promise<ChatUpdateInfo> {
  const current = currentVersion();
  if (!updateCheckEnabled()) return { enabled: false, current };
  let stored = readStored();
  const due = !stored || !(now - Date.parse(stored.checkedAt) < UPDATE_LIMITS.intervalMs);
  if (due) {
    globalThis.__mmcUpdateCheck ??= (async () => {
      const found = await fetchLatest();
      const before = readStored();
      writeStored({ checkedAt: new Date(now).toISOString(), ...(found ?? (before?.latest ? { latest: before.latest, url: before.url } : {})) });
    })().finally(() => { globalThis.__mmcUpdateCheck = undefined; });
    await globalThis.__mmcUpdateCheck;
    stored = readStored();
  }
  const latest = stored?.latest;
  if (latest && isNewer(latest, current)) return { enabled: true, current, latest, url: stored?.url ?? RELEASES_PAGE };
  return { enabled: true, current };
}
