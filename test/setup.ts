import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * 시험은 쓰는 사람의 앱 폴더(~/.multi-agent-chat)를 읽지도 쓰지도 않는다.
 * 폴더를 따로 정하지 않은 시험도 빈 임시 폴더를 보게 한다 — 그 사람이 설정에서 고른 언어 같은 값에 결과가 달라지지 않게.
 */
if (!process.env.MMC_HOME) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "mmc-test-home-"));
  process.env.MMC_HOME = home;
  process.on("exit", () => {
    // Windows 는 아직 열려 있는 파일을 지우지 못한다 — 임시 폴더라 남겨 둬도 된다.
    try { fs.rmSync(home, { recursive: true, force: true }); } catch { /* 남겨 둔다 */ }
  });
}

/**
 * 시험은 이 컴퓨터에 깔린 실제 Grok·Copilot 을 부르지 않는다. 시험이 따로 정하지 않으면 없는 경로를 가리키게 해 "설치 안 됨"으로 본다.
 */
for (const name of ["GROK", "COPILOT", "HERMES", "OPENCLAW"]) {
  const key = `MMC_${name}_BIN`;
  if (!process.env[key]) process.env[key] = path.join(os.tmpdir(), `mmc-test-no-${name.toLowerCase()}`, "missing");
}

