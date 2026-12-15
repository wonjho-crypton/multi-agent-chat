import fs from "node:fs";
import path from "node:path";
import type { ChatRun, ChatWorkFile, TeamRelay } from "./types.ts";

/**
 * 회의·단계 진행의 작업 폴더에 있는 자료: 목록, 발언 하나가 만들거나 바꾼 것 가려내기, 내려받기 경로 확인.
 * DB 는 모른다(부르는 쪽이 작업 폴더와 실행 기록을 준다).
 *
 * 숨기는 것: 점으로 시작하는 이름, ~$*(오피스 잠금 파일), *.inspect.ndjson, __pycache__, node_modules — 목록에도 내려받기에도 없다.
 * 스크립트(.py 등): 숨기지 않고 목록 끝에 둔다 — 자료를 어떻게 만들었는지 확인하거나 다시 돌릴 때 필요하다.
 * 심볼릭 링크는 따라가지 않는다(작업 폴더 밖을 가리킬 수 있다).
 */

/** 한 번에 보는 한도. 도구가 큰 묶음을 풀어 놓아도 발언 끝마다 폴더 전체를 훑느라 멈추지 않게 한다. */
const MAX_FILES = 500;
const MAX_VISITS = 5000;
const MAX_DEPTH = 8;
/** 실행 기록 하나에 적는 파일 수. 넘는 것은 전체 목록에서 본다. */
export const MAX_RUN_FILES = 50;

const SCRIPT_EXT = new Set([".py", ".js", ".mjs", ".cjs", ".ts", ".sh", ".rb", ".pl", ".applescript", ".scpt", ".ipynb"]);

/** macOS 는 한글 이름을 풀어 적은 글자(NFD)로 돌려줄 수 있다 — 답에 적힌 이름과 견줄 때는 모아 적은 글자(NFC)로 맞춘다. */
const nfc = (text: string) => text.normalize("NFC");

export function isHiddenName(name: string): boolean {
  return name.startsWith(".") || name.startsWith("~$") || name === "__pycache__" || name === "node_modules" || /\.inspect\.ndjson$/i.test(name);
}

export function isScriptName(name: string): boolean {
  return SCRIPT_EXT.has(path.extname(name).toLowerCase());
}

/** 작업 폴더의 자료. 최근에 바뀐 것부터, 스크립트는 끝에. 폴더가 없으면 빈 목록. more: 한도를 넘어 다 싣지 못했다. */
export function listWorkFiles(dir: string, limit = MAX_FILES): { files: ChatWorkFile[]; more: boolean } {
  const files: ChatWorkFile[] = [];
  let visits = 0;
  let more = false;
  // Shallow files from every output folder precede deep build and cache trees.
  const pending = [{ relative: "", depth: 0 }];
  const walk = (relative: string, depth: number) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(path.join(dir, relative), { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => Number(a.isDirectory()) - Number(b.isDirectory()) || (a.name < b.name ? -1 : 1));
    for (const entry of entries) {
      if (isHiddenName(entry.name)) continue;
      visits += 1;
      if (visits > MAX_VISITS) {
        more = true;
        return;
      }
      const at = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (depth < MAX_DEPTH) pending.push({ relative: at, depth: depth + 1 });
        else more = true;
      } else if (entry.isFile()) {
        try {
          const stat = fs.lstatSync(path.join(dir, at));
          if (stat.isFile()) files.push({ path: at, name: nfc(entry.name), size: stat.size, mtime: Math.round(stat.mtimeMs) });
        } catch {
          /* 훑는 사이에 지워졌다 */
        }
      }
    }
  };
  for (const { relative, depth } of pending) {
    walk(relative, depth);
    if (visits > MAX_VISITS) break;
  }
  return { files: sortWorkFiles(files).slice(0, limit), more: more || files.length > limit };
}

function sortWorkFiles(files: ChatWorkFile[]): ChatWorkFile[] {
  return [...files].sort((a, b) => Number(isScriptName(a.name)) - Number(isScriptName(b.name)) || b.mtime - a.mtime || (a.path < b.path ? -1 : 1));
}

// ── 발언이 만든 자료 ──────────────────────────────────────────────────

/** 발언을 시작할 때의 작업 폴더 모습: 경로 → "크기:바뀐 때". 실행 기록(서버 전용)에 적어 두고 끝날 때 견준다. */
export type WorkFileBaseline = Record<string, string>;

const signature = (file: Pick<ChatWorkFile, "size" | "mtime">) => `${file.size}:${file.mtime}`;

// Inventory and verification must not be truncated by the display limit.
export function inventory(dir: string): ChatWorkFile[] {
  return listWorkFiles(dir, MAX_VISITS).files;
}

export function workFileBaseline(dir: string): WorkFileBaseline {
  return Object.fromEntries(inventory(dir).map((file) => [nfc(file.path), signature(file)]));
}

/** 답 본문에 이 파일의 이름이 적혀 있는지. 더 긴 이름의 뒷부분("요약.xlsx" 안의 "약.xlsx")은 세지 않는다. 링크의 %EC… 표기도 풀어서 본다. */
export function mentionsFile(text: string, name: string): boolean {
  const plain = nfc(text);
  const decoded = plain.replace(/(?:%[0-9a-f]{2})+/gi, (run) => {
    try { return nfc(decodeURIComponent(run)); } catch { return run; }
  });
  const wanted = nfc(name);
  for (const source of decoded === plain ? [plain] : [plain, decoded]) {
    for (let at = source.indexOf(wanted); at >= 0; at = source.indexOf(wanted, at + 1)) {
      if (at === 0 || !/[\p{L}\p{N}_-]/u.test(source[at - 1])) return true;
    }
  }
  return false;
}

type FileRun = Pick<ChatRun, "id" | "text" | "status" | "startedAt" | "meta"> & { runtime: { workFiles?: WorkFileBaseline } };

/**
 * 방금 끝난 발언(run)에 붙일 자료.
 *
 * 모델 서비스의 발언(canMake false): 서비스는 파일을 만들지 못한다 — 혼자 돈 발언에는 아무것도 붙이지 않고,
 *   동시 차례에서 마지막으로 끝났을 때 남은 파일만 "이 차례에서 나온 파일"로 맡는다.
 * 혼자 돈 발언: 시작할 때와 견주어 새로 생기거나 바뀐 파일 전부.
 * 동시 차례의 발언: 여럿이 같은 폴더에 함께 쓰므로 누가 만들었는지 폴더만 봐서는 알 수 없다. 그래서
 *  - 답 본문에 이름이 적힌 파일은 그 답에 붙인다(두 답이 같은 파일을 적었으면 둘 다에 붙는다).
 *  - 어느 답에도 붙지 않은 파일은 그 차례에서 마지막으로 끝난 답에 붙인다. 그 답이 만들었다는 뜻이 아니다 —
 *    화면에는 "이 차례에서 나온 파일"로 따로 적는다(shared).
 * mates: 같은 동시 차례의 다른 실행(앞선 시도 포함).
 */
export function filesOfRun(run: FileRun, current: readonly ChatWorkFile[], mates: readonly FileRun[] = [], canMake = true): ChatWorkFile[] {
  const base = run.runtime.workFiles;
  if (!base) return [];
  const changedSince = (from: WorkFileBaseline) => current.filter((file) => from[nfc(file.path)] !== signature(file));
  if (!run.meta?.parallel) {
    if (!canMake) return [];
    const changed = changedSince(base);
    if (run.meta?.phase && changed.length > MAX_RUN_FILES) {
      const named = new Set(changed.filter(f => mentionsFile(run.text, f.name)));
      changed.sort((a, b) => Number(named.has(b)) - Number(named.has(a)));
    }
    return changed.slice(0, MAX_RUN_FILES);
  }
  const mine = canMake ? changedSince(base).filter((file) => mentionsFile(run.text, file.name)) : [];
  if (mates.some((mate) => mate.status === "running")) return mine.slice(0, MAX_RUN_FILES);
  // 마지막으로 끝났다: 차례가 시작된 때(가장 먼저 시작한 실행의 기준)부터 바뀐 것 가운데 남은 파일을 맡는다.
  // 늦게 시작한 자리보다 먼저 나온 파일도 빠지지 않게 자기 기준이 아니라 차례의 기준으로 본다.
  const first = [run, ...mates].filter((r) => r.runtime.workFiles).sort((a, b) => (a.startedAt < b.startedAt ? -1 : 1))[0];
  const taken = new Set([...mine, ...mates.flatMap((mate) => mate.meta?.files ?? [])].map((file) => `${nfc(file.path)}|${signature(file)}`));
  const rest = changedSince(first.runtime.workFiles!)
    .filter((file) => !taken.has(`${nfc(file.path)}|${signature(file)}`))
    .map((file) => ({ ...file, shared: true }));
  return [...mine, ...rest].slice(0, MAX_RUN_FILES);
}

/** A run's attachment list is a preview. Recover named deliverables beyond that cap using
 * the producing step's own task, timestamps and initial file signatures, never the reviewer's claim alone. */
export function verifiedStepOutputs(run: FileRun & Pick<ChatRun, "finishedAt">, step: TeamRelay["steps"][number],
  stepNumber: number, files: ChatWorkFile[]) {
  if (run.id !== step.runId || run.meta?.seatId !== step.seatId || run.meta.stepNumber !== stepNumber) return [];
  const baseline = run.runtime.workFiles;
  if (!baseline || (run.meta?.files?.length ?? 0) < MAX_RUN_FILES || run.status !== "done" ||
      run.meta?.phase !== "work" || !run.finishedAt) return [];
  const start = Date.parse(run.startedAt), finish = Date.parse(run.finishedAt);
  const names = step.task + "\n" + run.text;
  return files.filter(f => f.size > 0 && f.mtime >= start && f.mtime <= finish &&
    baseline[nfc(f.path)] !== signature(f) && mentionsFile(names, f.path));
}

/** A legacy truncated snapshot cannot establish ownership by absence alone.
 * Only recover files named by the finished worker and written during that exact call. */
export function recoveredOutputs(run: FileRun & Pick<ChatRun, "finishedAt">, files: ChatWorkFile[]) {
  const baseline = run.runtime.workFiles;
  if (!baseline || Object.keys(baseline).length < MAX_FILES || run.meta?.files?.length ||
      run.status !== "done" || run.meta?.phase !== "work" || !run.finishedAt) return [];
  const start = Date.parse(run.startedAt), finish = Date.parse(run.finishedAt);
  return files.filter(f => f.size > 0 && f.mtime >= start && f.mtime <= finish &&
    baseline[nfc(f.path)] !== signature(f) && mentionsFile(run.text, f.path)).slice(0, MAX_RUN_FILES);
}

// ── 내려받기 ──────────────────────────────────────────────────────────

/**
 * 작업 폴더 안의 파일 하나를 연다. 밖을 가리키거나(.. · 절대 경로 · 심볼릭 링크) 숨기는 파일이거나 보통 파일이 아니면 null.
 * 확인한 파일과 실제로 연 파일이 같은지(장치·inode)까지 본다 — 확인과 열기 사이에 바꿔치기한 파일을 내보내지 않는다.
 * 돌려준 fd 는 부르는 쪽이 닫는다.
 */
export function openWorkFile(dir: string, relative: string): { fd: number; size: number; name: string } | null {
  if (!relative || relative.includes("\0") || path.isAbsolute(relative)) return null;
  const parts = relative.split("/");
  if (parts.some((part) => !part || part === "." || part === ".." || isHiddenName(part))) return null;
  // Windows 는 \ 와 : 도 경로를 나눈다(목록의 경로는 늘 / 로 잇는다).
  if (process.platform === "win32" && parts.some((part) => /[\\:]/.test(part))) return null;
  let fd: number | null = null;
  try {
    const root = fs.realpathSync(dir);
    let at = root;
    let stat: fs.Stats | null = null;
    for (const [index, part] of parts.entries()) {
      at = path.join(at, part);
      stat = fs.lstatSync(at);
      if (index < parts.length - 1 ? !stat.isDirectory() : !stat.isFile()) return null;
    }
    const real = fs.realpathSync(at);
    if (!real.startsWith(root + path.sep)) return null;
    fd = fs.openSync(real, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.ino !== stat!.ino || opened.dev !== stat!.dev) return null;
    const found = { fd, size: opened.size, name: nfc(parts[parts.length - 1]) };
    fd = null;
    return found;
  } catch (error) {
    if (["ENOENT", "ENOTDIR", "ELOOP", "EACCES", "EPERM", "ENAMETOOLONG"].includes((error as NodeJS.ErrnoException)?.code ?? "")) return null;
    throw error;
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

const MIME: Record<string, string> = {
  ".doc": "application/msword",
  ".xls": "application/vnd.ms-excel",
  ".ppt": "application/vnd.ms-powerpoint",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".pdf": "application/pdf",
  ".csv": "text/csv; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".zip": "application/zip",
};

/** 내려받을 때의 형식. 브라우저가 실행할 수 있는 것(html·svg·js)은 형식을 알리지 않는다. */
export function workFileMime(name: string): string {
  return MIME[path.extname(name).toLowerCase()] ?? "application/octet-stream";
}
