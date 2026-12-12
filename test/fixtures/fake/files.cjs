const D = process.env.FAKE_FILES_DIR;
const prompt = args.filter((a) => a.includes("작업 폴더: ")).pop() ?? "";
const last = lastArgAfter("-o");
const work = (prompt.split("\n").find((l) => l.startsWith("작업 폴더: ")) ?? "").slice("작업 폴더: ".length);
const who = (prompt.split("\n").map((l) => /^당신은.* "([^"]*)"입니다/.exec(l)?.[1]).find(Boolean)) ?? "";
let text = "의견입니다";
let code = 0;
// 사람마다 시험이 정한 행동(작업 폴더에서 돈다): w(이름, 글)로 파일을 쓰고, text·code 를 바꾼다.
const own = path.join(D, `${who}.js`);
if (who && exists(own)) {
  process.chdir(work);
  const w = (name, content) => { fs.mkdirSync(path.dirname(path.resolve(name)), { recursive: true }); write(name, content); };
  const set = new Function("w", "sleep", "dir", "state", read(own));
  const state = { text, code };
  set(w, sleep, work, state);
  text = state.text;
  code = state.code;
}
out(`{"type":"thread.started","thread_id":"t"}\n{"type":"item.completed","item":{"id":"i","type":"agent_message","text":${JSON.stringify(text)}}}\n{"type":"turn.completed","usage":{"input_tokens":1,"output_tokens":1}}\n`);
if (last) write(last, text);
process.exit(code);
