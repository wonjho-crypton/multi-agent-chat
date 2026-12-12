import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * 데이터 위치. 모두 MMC_HOME(기본 ~/.multi-agent-chat) 아래에 둔다.
 * 항목별 환경변수(MMC_DB, MMC_UPLOAD_DIR, MMC_WORK_DIR, MMC_RUN_DIR)가 있으면 그 값을 쓴다.
 * 앱 이름이 multi-model-chat 이던 때의 폴더(~/.multi-model-chat)만 있으면 그 폴더를 그대로 쓴다 — 옮기거나 지우지 않는다.
 */
export function defaultHome(home: string = os.homedir(), exists: (dir: string) => boolean = fs.existsSync): string {
  const current = path.join(home, ".multi-agent-chat");
  const legacy = path.join(home, ".multi-model-chat");
  return !exists(current) && exists(legacy) ? legacy : current;
}

export function mmcHome(): string {
  return process.env.MMC_HOME || defaultHome();
}

export function chatDbPath(): string {
  return process.env.MMC_DB || path.join(mmcHome(), "chat.sqlite3");
}

export function uploadDir(): string {
  return process.env.MMC_UPLOAD_DIR || path.join(mmcHome(), "uploads");
}

/** 단계 진행의 작업 폴더가 생기는 곳. */
export function workRoot(): string {
  return process.env.MMC_WORK_DIR || path.join(mmcHome(), "work");
}

/** 명령줄 도구의 출력·종료 코드 파일을 두는 곳. */
export function runDir(): string {
  return process.env.MMC_RUN_DIR || path.join(mmcHome(), "runs");
}
