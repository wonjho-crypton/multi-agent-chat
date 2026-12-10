import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * 시험은 쓰는 사람의 앱 폴더(~/.multi-model-chat)를 읽지도 쓰지도 않는다.
 * 폴더를 따로 정하지 않은 시험도 빈 임시 폴더를 보게 한다 — 그 사람이 설정에서 고른 언어 같은 값에 결과가 달라지지 않게.
 */
if (!process.env.MMC_HOME) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "mmc-test-home-"));
  process.env.MMC_HOME = home;
  process.on("exit", () => fs.rmSync(home, { recursive: true, force: true }));
}
