const D = process.env.FAKE_CLI_DIR;
const PPID = process.ppid;
// 실행이 끝난 뒤의 남은 한도 묻기(agy usage)는 차례로 세지 않는다 — 이 가짜 도구는 한도를 알려 주지 않는다.
if (args[0] === "usage") process.exit(64);
// 동시에 뜨는 호출(동시 차례)이 기록과 순번을 섞지 않게 잠근다. 잠근 동안에는 중단 신호를 받지 않는다 —
// 잠근 채 죽으면 다음 호출이 영영 기다린다. Windows 는 강제 종료를 막을 수 없어, 주인이 죽은 잠금은 치운다.
const ignore = () => undefined;
process.on("SIGTERM", ignore);
const lock = path.join(D, "lock");
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; } };
for (;;) {
  try { fs.mkdirSync(lock); write(path.join(lock, "pid"), String(process.pid)); break; } catch {
    const owner = Number(read(path.join(lock, "pid"), "0"));
    if (owner && !alive(owner)) fs.rmSync(lock, { recursive: true, force: true });
    sleep(10);
  }
}
append(path.join(D, "args.log"), tool + args.map((a) => "\x1f" + a).join("") + "\x1e");
const n = (Number(read(path.join(D, "count"), "0")) || 0) + 1;
write(path.join(D, "count"), String(n));
// 자동 회의의 간사 결정 요청이면 몇 번째 결정인지 센다(간사는 혼자 돈다).
let k = "";
if (args.join(" ").includes("[간사 결정]")) { k = String((Number(read(path.join(D, "dcount"), "0")) || 0) + 1); write(path.join(D, "dcount"), k); }
fs.rmSync(lock, { recursive: true, force: true });
process.off("SIGTERM", ignore);
if (!alive(PPID)) process.exit(143);
const last = lastArgAfter("-o");
const mode = read(path.join(D, "mode")).trim();
const go = (name) => waitFile(path.join(D, name));
const fail = (msg) => { err(msg + "\n"); process.exit(3); };
if (mode === "team-reassign") {
  if ([5, 7, 10].includes(n)) k = String(n);
  if (n === 6) fail("token limit");
  if (n === 8) go("go");
}
if (mode === "team") {
  if (n === 5 || n === 8) k = String(n);
  if (n === 6) go("go");
}
switch (mode) {
  case "fail": fail("boom: 실패했습니다"); break;
  case "fail-claude": if (tool === "claude") fail("boom: 한도를 다 썼습니다"); break;
  case "slow": sleep(30000); process.exit(0); break;
  case "hold": go("go"); break;
  case "hold-codex": if (tool === "codex") go("go"); break;
  case "fail-codex": if (tool === "codex") fail("boom: 한도를 다 썼습니다"); break;
  case "fail-decide": if (k) fail("boom: 간사가 실패했습니다"); break;
  case "hold-decide": if (k) go(`go-${k}`); break;
  case "hold-speak": go(k ? `go-${k}` : "go"); break;
  case "status": {
    // 앱 상태 확인용: claude 는 대화를 정리하는 중이라고 알리고, codex 는 글에 "명령"이 있으면 명령을 실행하는 중에, 아니면 아무것도 내지 않고 기다린다.
    const p = args[args.length - 1] ?? "";
    if (tool === "claude") out(`{"type":"system","subtype":"init","session_id":"c-${n}"}\n{"type":"system","subtype":"status","session_id":"c-${n}","status":"compacting"}\n`);
    else if (p.includes("명령")) out(`{"type":"thread.started","thread_id":"t-${n}"}\n{"type":"turn.started"}\n{"type":"item.started","item":{"id":"c","type":"command_execution","command":"ls"}}\n`);
    go("go");
    if (tool === "claude") out(`{"type":"system","subtype":"compact_boundary","session_id":"c-${n}","compact_metadata":{"trigger":"auto","pre_tokens":1000}}\n`);
    break;
  }
}
// 시험이 준비해 둔 간사 답(결정 덩어리 포함)이 있으면 그것을 낸다.
if (k && exists(path.join(D, `decide-${k}.jsonl`))) {
  out(read(path.join(D, `decide-${k}.jsonl`)));
  if (last) write(last, read(path.join(D, `decide-${k}.txt`)));
  process.exit(0);
}
if (tool === "codex") {
  out(`{"type":"thread.started","thread_id":"t-${n}"}\n{"type":"turn.started"}\n{"type":"item.completed","item":{"id":"i","type":"agent_message","text":"발언-${n}"}}\n{"type":"turn.completed","usage":{"input_tokens":10,"output_tokens":2}}\n`);
  if (last) write(last, `발언-${n}`);
} else {
  out(read(path.join(D, "fixtures", `${tool}-turn1.jsonl`)));
}
process.exit(0);
