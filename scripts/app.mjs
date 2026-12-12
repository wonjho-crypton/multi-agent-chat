// 앱 창으로 열기: 서버를 켜고, Edge·Chrome 의 앱 창(주소창 없는 창)으로 연 뒤, 창을 닫으면 서버를 끈다.
//
//   npm run app            (터미널에서)
//   바탕화면·시작 메뉴 아이콘   (Windows, npm run shortcut 으로 만든다)
//
// - 서버가 이미 떠 있으면(npm start 등) 그 서버에 창만 열고, 창을 닫아도 그 서버는 끄지 않는다.
// - 창을 닫을 때 답하는 중인 도구가 있으면 그 답이 끝날 때까지 서버를 둔 뒤 끈다.
// - 데이터 폴더(~/.multi-agent-chat, 옛 이름의 ~/.multi-model-chat 만 있으면 그 폴더)는 브라우저로 쓸 때와 같다. 앱 창은 그 안의 app-window 폴더를 브라우저 프로필로 쓴다.
// - 이 파일은 빌드 없이 node 로 바로 돈다(TypeScript 를 쓰지 않는다).
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const PORT = Number(process.env.MMC_PORT ?? 3210);
const ADDRESS = `http://127.0.0.1:${PORT}`;
// src/lib/chat/paths.ts 의 defaultHome 과 같은 규칙.
const NEW_HOME = path.join(os.homedir(), ".multi-agent-chat");
const OLD_HOME = path.join(os.homedir(), ".multi-model-chat");
const HOME = process.env.MMC_HOME || (!fs.existsSync(NEW_HOME) && fs.existsSync(OLD_HOME) ? OLD_HOME : NEW_HOME);
const LOG = path.join(HOME, "app-window.log");
const LOCK = path.join(HOME, "app-window.lock");
const PROFILE = path.join(HOME, "app-window");
const isWin = process.platform === "win32";
/** Windows 아이콘으로 열면 보이지 않는 사본이 일을 맡고, 처음 뜬 콘솔은 바로 닫힌다. */
const HIDDEN_FLAG = "--hidden";
/** 아이콘(바로가기)이 붙이는 표시. */
const SHORTCUT_FLAG = "--shortcut";

fs.mkdirSync(HOME, { recursive: true, mode: 0o700 });

function log(line) {
  fs.appendFileSync(LOG, `${new Date().toISOString()} ${line}\n`);
}

/** 사람에게 알린다. 터미널이 없으면(Windows 아이콘) 알림 창으로. */
function tell(message) {
  log(message);
  if (isWin && process.argv.includes(HIDDEN_FLAG)) {
    const text = message.replace(/'/g, "''");
    try {
      execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `Add-Type -AssemblyName PresentationFramework; [System.Windows.MessageBox]::Show('${text}', 'Multi Agent Chat') | Out-Null`], { windowsHide: true });
    } catch { /* 알림 창을 못 띄우면 기록만 남는다 */ }
  } else {
    console.error(message);
  }
}

function fail(message) {
  tell(message);
  process.exit(1);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 이 앱의 서버가 그 주소에서 답하는가. 답하면 지금 답하는 중인 도구 수를 돌려준다. */
async function serverStatus() {
  try {
    const res = await fetch(`${ADDRESS}/api/chat/status`, { signal: AbortSignal.timeout(1500) });
    if (!res.ok) return null;
    const body = await res.json();
    return Array.isArray(body?.running) ? body.running.length : null;
  } catch {
    return null;
  }
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

function stopTree(pid) {
  try {
    if (isWin) execFileSync("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    else process.kill(-pid, "SIGTERM");
  } catch { /* 이미 끝났다 */ }
}

/** Edge 를 먼저, 없으면 Chrome. 못 찾으면 null. MMC_APP_BROWSER 로 직접 정할 수 있다. */
function findBrowser() {
  const own = process.env.MMC_APP_BROWSER;
  if (own) return fs.existsSync(own) ? own : null;
  const env = process.env;
  const candidates = isWin
    ? [
        path.join(env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)", "Microsoft", "Edge", "Application", "msedge.exe"),
        path.join(env.ProgramFiles ?? "C:\\Program Files", "Microsoft", "Edge", "Application", "msedge.exe"),
        path.join(env.ProgramFiles ?? "C:\\Program Files", "Google", "Chrome", "Application", "chrome.exe"),
        path.join(env.LOCALAPPDATA ?? "", "Google", "Chrome", "Application", "chrome.exe"),
      ]
    : process.platform === "darwin"
      ? [
          "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
          "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
          path.join(os.homedir(), "Applications/Google Chrome.app/Contents/MacOS/Google Chrome"),
        ]
      : ["/usr/bin/microsoft-edge", "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"];
  return candidates.find((file) => file && fs.existsSync(file)) ?? null;
}

function openWindow(browser) {
  return spawn(browser, [
    `--app=${ADDRESS}`,
    `--user-data-dir=${PROFILE}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--window-size=1280,860",
  ], { stdio: "ignore", windowsHide: false });
}

async function main() {
  // Windows 아이콘: 보이지 않는 사본에 맡기고 이 콘솔은 닫는다.
  if (isWin && process.argv.includes(SHORTCUT_FLAG)) {
    spawn(process.execPath, [import.meta.filename, HIDDEN_FLAG], { detached: true, windowsHide: true, stdio: "ignore" }).unref();
    return;
  }

  const browser = findBrowser();
  if (!browser) fail("Microsoft Edge 나 Google Chrome 을 찾지 못했습니다. 둘 중 하나를 설치하거나, 브라우저에서 " + ADDRESS + " 를 여세요.");

  // 이미 앱 창을 맡은 실행이 있으면 창만 하나 더 연다.
  const owner = Number(fs.existsSync(LOCK) ? fs.readFileSync(LOCK, "utf8") : 0);
  if (owner && owner !== process.pid && alive(owner)) {
    openWindow(browser).unref();
    return;
  }
  fs.writeFileSync(LOCK, String(process.pid));
  const releaseLock = () => {
    try { if (fs.readFileSync(LOCK, "utf8") === String(process.pid)) fs.rmSync(LOCK); } catch { /* 없다 */ }
  };
  process.on("exit", releaseLock);

  let server = null;
  if ((await serverStatus()) === null) {
    if (!fs.existsSync(path.join(ROOT, ".next", "BUILD_ID"))) fail(`아직 빌드하지 않았습니다. ${ROOT} 에서 npm run build 를 한 번 실행하세요.`);
    const next = path.join(ROOT, "node_modules", "next", "dist", "bin", "next");
    if (!fs.existsSync(next)) fail(`설치가 끝나지 않았습니다. ${ROOT} 에서 npm install 을 실행하세요.`);
    const out = fs.openSync(path.join(HOME, "app-server.log"), "a");
    server = spawn(process.execPath, [next, "start", "-H", "127.0.0.1", "-p", String(PORT)], { cwd: ROOT, detached: !isWin, windowsHide: true, stdio: ["ignore", out, out] });
    let exited = false;
    server.on("exit", () => { exited = true; });
    const until = Date.now() + 60_000;
    while ((await serverStatus()) === null) {
      if (exited) fail(`서버가 시작하지 못했습니다. ${PORT} 번 포트를 다른 프로그램이 쓰고 있을 수 있습니다. 기록: ${path.join(HOME, "app-server.log")}`);
      if (Date.now() > until) {
        stopTree(server.pid);
        fail(`서버가 1분 안에 준비되지 않았습니다. 기록: ${path.join(HOME, "app-server.log")}`);
      }
      await sleep(300);
    }
    log(`서버를 켰습니다(pid ${server.pid}).`);
  } else {
    log("이미 떠 있는 서버에 창을 엽니다. 창을 닫아도 그 서버는 끄지 않습니다.");
  }

  const stopServer = () => { if (server) stopTree(server.pid); };
  for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => { stopServer(); process.exit(0); });

  const opened = Date.now();
  const window = openWindow(browser);
  await new Promise((resolve) => { window.on("exit", resolve); window.on("error", resolve); });
  if (!server) return;
  if (Date.now() - opened < 3000) {
    // 창이 바로 닫혔다: 브라우저가 이 프로필로 이미 떠 있던 창에 넘긴 경우다. 언제 닫힐지 알 수 없으니 서버를 둔다.
    log("앱 창이 곧바로 넘겨져 서버를 끄지 않고 둡니다. 끄려면 다시 아이콘으로 열었다가 닫으세요.");
    server.unref();
    return;
  }
  // 답하는 중인 도구가 있으면 끝날 때까지 기다린다(최대 2시간).
  const waitUntil = Date.now() + 2 * 3_600_000;
  for (let running = await serverStatus(); running && Date.now() < waitUntil; running = await serverStatus()) {
    log(`창을 닫았지만 답하는 중인 도구가 ${running}개 있어 끝나기를 기다립니다.`);
    await sleep(5000);
  }
  stopServer();
  log("창을 닫아 서버를 껐습니다.");
}

main().catch((error) => fail(`앱 창을 열지 못했습니다: ${error?.message ?? error}`));
