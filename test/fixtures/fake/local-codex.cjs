append(process.env.FAKE_CODEX_ARGS, args.map((a) => a + "\x1f").join("") + "\x1e");
const last = lastArgAfter("-o");
out('{"type":"thread.started","thread_id":"22222222-2222-7222-8222-222222222222"}\n');
out('{"type":"item.completed","item":{"id":"item_0","type":"agent_message","text":"코덱스의 답"}}\n');
out('{"type":"turn.completed","usage":{"input_tokens":10,"output_tokens":2}}\n');
if (last) write(last, "코덱스의 답");
// FAKE_CODEX_WRITE: 그 이름의 파일을 작업 폴더(-C)에 만든다. 내용은 받은 요청문이다.
if (process.env.FAKE_CODEX_WRITE) {
  const work = lastArgAfter("-C");
  if (work) write(path.join(work, process.env.FAKE_CODEX_WRITE), args[args.length - 1] ?? "");
}
process.exit(0);
