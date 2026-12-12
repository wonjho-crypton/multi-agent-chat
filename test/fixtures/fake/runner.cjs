const D = process.env.FAKE_CLI_DIR;
// 남은 한도 묻기(agy usage --json): usage-agy.json 이 있으면 그 내용을, 없으면 실패를 돌려준다. 실행 기록에는 적지 않는다.
if (args[0] === "usage") {
  append(path.join(D, "usage-calls"), "usage\n");
  if (exists(path.join(D, "usage-agy.json"))) { out(read(path.join(D, "usage-agy.json"))); process.exit(0); }
  process.exit(64);
}
const C = process.env.FAKE_CLI_CASE;
// 동작(mode)은 기록을 남기기 전에 읽는다 — 시험은 기록이 생긴 것을 보고 다음 동작으로 바꾼다.
const mode = read(path.join(D, "mode")).trim();
append(path.join(D, `conf-${C}.log`), `${tool}|${process.env.CLAUDE_CONFIG_DIR ?? ""}|${process.env.CODEX_HOME ?? ""}\n`);
append(path.join(D, `args-${tool}-${C}.log`), tool + args.map((a) => "\x1f" + a).join("") + "\x1e");
const resume = args.some((a) => a === "--resume" || a === "--conversation" || a === "resume");
const last = lastArgAfter("-o");
let delay = parseFloat(read(path.join(D, "sleep")));
if (Number.isNaN(delay)) delay = 0.01;
if (mode === "fail") { err("boom: 실패했습니다\n"); process.exit(3); }
if (mode === "silent") { sleep(30000); process.exit(0); }
let f = path.join(D, "fixtures", resume ? `${tool}-turn2-resume.jsonl` : `${tool}-turn1.jsonl`);
if (exists(path.join(D, `override-${tool}.jsonl`))) f = path.join(D, `override-${tool}.jsonl`);
const text = read(f);
const lines = text === "" ? [] : (text.endsWith("\n") ? text.slice(0, -1) : text).split("\n");
for (const line of lines) { out(line + "\n"); sleep(delay * 1000); }
if (last) write(last, resume ? "6" : "5");
process.exit(0);
