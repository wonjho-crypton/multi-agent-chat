import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NO_SYMLINK, removeTemp, writeFakeCli } from "./fakeCli.ts";
import type { ChatSnapshot, ChatWorkFile } from "../src/lib/chat/types.ts";
import { inventory, recoveredOutputs, filesOfRun, isHiddenName, listWorkFiles, mentionsFile, openWorkFile, workFileBaseline, workFileMime } from "../src/lib/chat/workFiles.ts";
import { requestGuard } from "../src/lib/chat/requestGuard.ts";

/** 회의에서 만든 자료: 목록·가려내기, 내려받기 보호, 가짜 도구로 도는 기록. 실제 모델은 부르지 않는다. */

const root = fs.mkdtempSync(path.join(os.tmpdir(), "mmc-files-"));
after(() => removeTemp(root));

let dirNo = 0;
function makeDir(files: Record<string, string> = {}): string {
  const dir = path.join(root, `dir-${++dirNo}`);
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  }
  return dir;
}
const read = (found: { fd: number; size: number } | null) => {
  assert.ok(found);
  try { return fs.readFileSync(found.fd, "utf8"); } finally { fs.closeSync(found.fd); }
};

describe("회의 자료 — 목록과 가려내기", () => {
  it("도구가 남긴 부스러기는 숨기고, 스크립트는 끝에 두고, 링크는 따라가지 않는다", { skip: NO_SYMLINK }, () => {
    const dir = makeDir({
      "비교표.xlsx": "x", "하위/발표.pptx": "pp", "만들기.py": "print()", ".DS_Store": "", ".cache/a.txt": "", "~$비교표.xlsx": "",
      "비교표.xlsx.inspect.ndjson": "", "__pycache__/a.pyc": "", "node_modules/a/index.js": "",
    });
    const outside = makeDir({ "비밀.txt": "secret" });
    fs.symlinkSync(path.join(outside, "비밀.txt"), path.join(dir, "링크.txt"));
    fs.symlinkSync(outside, path.join(dir, "링크폴더"));
    fs.utimesSync(path.join(dir, "만들기.py"), new Date(), new Date(Date.now() + 60_000));
    const { files, more } = listWorkFiles(dir);
    assert.deepEqual(files.map((f) => f.path.normalize("NFC")).sort(), ["만들기.py", "비교표.xlsx", "하위/발표.pptx"].sort());
    assert.equal(files[files.length - 1].name, "만들기.py", "가장 최근에 바뀌었어도 스크립트는 끝");
    assert.equal(more, false);
    assert.equal(files.find((f) => f.name === "발표.pptx")?.size, 2);
    assert.deepEqual(listWorkFiles(path.join(root, "없는-폴더")), { files: [], more: false });
    assert.equal(isHiddenName("보고서.xlsx"), false);
  });

  it("파일이 아주 많으면 한도까지만 싣고 더 있다고 알린다", () => {
    const dir = makeDir(Object.fromEntries(Array.from({ length: 510 }, (_, i) => [`f${i}.txt`, "a"])));
    const found = listWorkFiles(dir);
    assert.equal(found.files.length, 500);
    assert.equal(found.more, true);
    const before = workFileBaseline(dir);
    assert.equal(Object.keys(before).length, 510);
    fs.mkdirSync(path.join(dir, "zz-final"));
    fs.writeFileSync(path.join(dir, "zz-final", "short.mp4"), "new");
    const produced = filesOfRun({ id: "file", text: "", status: "done", startedAt: "1", runtime: { workFiles: before } }, inventory(dir));
    assert.deepEqual(produced.map(f => f.path), ["zz-final/short.mp4"]);
    const old = { id: "record", text: "[영상](./zz-final/short.mp4)", status: "done" as const,
      startedAt: new Date(produced[0].mtime - 500).toISOString(), finishedAt: new Date(produced[0].mtime + 500).toISOString(),
      meta: { phase: "work" as const, seatName: "작업", seatId: "s1", part: "speak" as const, round: 3, stepNumber: 2 },
      runtime: { workFiles: before } };
    assert.deepEqual(recoveredOutputs(old, inventory(dir)), produced);
    assert.deepEqual(recoveredOutputs({ ...old, status: "error" }, inventory(dir)), []);
    assert.deepEqual(recoveredOutputs({ ...old, text: "다른 파일" }, inventory(dir)), []);
    assert.deepEqual(recoveredOutputs({ ...old, finishedAt: old.startedAt }, inventory(dir)), []);
  });

  it("답에 적힌 파일 이름: 절대 경로·링크 표기·풀어 쓴 한글도 알아보고, 다른 이름의 뒷부분은 세지 않는다", () => {
    assert.equal(mentionsFile("만든 파일: /w/room/여행 비교표.xlsx 입니다", "여행 비교표.xlsx"), true);
    assert.equal(mentionsFile(`[표](/w/${encodeURIComponent("비교표.xlsx")})`, "비교표.xlsx"), true);
    assert.equal(mentionsFile("비교표.xlsx", "비교표.xlsx".normalize("NFD")), true);
    assert.equal(mentionsFile("가격비교표.xlsx", "비교표.xlsx"), false);
    assert.equal(mentionsFile("100% 완료", "비교표.xlsx"), false);
  });

  type FileRun = Parameters<typeof filesOfRun>[0];
  const run = (id: string, patch: Partial<FileRun> & { parallel?: boolean; files?: ChatWorkFile[] }): FileRun => {
    const { parallel, files, ...rest } = patch;
    return { id, text: "", status: "done", startedAt: "2026-12-11T00:00:00.000Z", runtime: {}, meta: { seatId: id, seatName: id, round: 1, part: "speak", ...(parallel ? { parallel: true } : {}), ...(files ? { files } : {}) }, ...rest };
  };
  const names = (files: ChatWorkFile[]) => files.map((f) => `${f.name}${f.shared ? "*" : ""}`).sort();

  it("혼자 돈 발언: 새로 생기거나 바뀐 파일만. 기준이 없으면(옛 실행) 아무것도 붙이지 않는다", () => {
    const dir = makeDir({ "그대로.xlsx": "1", "고침.xlsx": "1" });
    const base = workFileBaseline(dir);
    fs.writeFileSync(path.join(dir, "고침.xlsx"), "22");
    fs.writeFileSync(path.join(dir, "새것.docx"), "3");
    const now = listWorkFiles(dir).files;
    assert.deepEqual(names(filesOfRun(run("a", { runtime: { workFiles: base } }), now)), ["고침.xlsx", "새것.docx"]);
    assert.deepEqual(filesOfRun(run("a", {}), now), []);
    // 모델 서비스는 파일을 만들지 못한다 — 그 사이에 폴더가 바뀌었어도(사용자가 넣은 파일 등) 그 답에 붙이지 않는다.
    assert.deepEqual(filesOfRun(run("a", { runtime: { workFiles: base } }), now, [], false), []);
  });

  it("동시 차례: 이름을 적은 답에 붙이고, 남은 파일은 마지막에 끝난 답에 따로 표시해 붙인다", () => {
    const dir = makeDir();
    const base = workFileBaseline(dir);
    for (const name of ["가_표.xlsx", "나_발표.pptx", "임자없음.csv"]) fs.writeFileSync(path.join(dir, name), name);
    const now = listWorkFiles(dir).files;
    const a = run("a", { parallel: true, text: "가_표.xlsx 를 만들었습니다", runtime: { workFiles: base } });
    const b = run("b", { parallel: true, text: "나_발표.pptx", status: "running", startedAt: "2026-12-11T00:00:01.000Z", runtime: { workFiles: base } });
    const first = filesOfRun(a, now, [b]);
    assert.deepEqual(names(first), ["가_표.xlsx"], "다른 답이 도는 동안에는 이름을 적은 것만");
    const last = filesOfRun({ ...b, status: "done" }, now, [{ ...a, meta: { ...a.meta!, files: first } }]);
    assert.deepEqual(names(last), ["나_발표.pptx", "임자없음.csv*"]);
    // 늦게 시작한 자리의 기준에는 이미 있던 파일이라도, 차례가 시작된 뒤에 생겼고 아무도 적지 않았으면 빠지지 않는다.
    const late = run("c", { parallel: true, text: "의견만", startedAt: "2026-12-11T00:00:09.000Z", runtime: { workFiles: workFileBaseline(dir) } });
    assert.deepEqual(names(filesOfRun(late, now, [{ ...a, meta: { ...a.meta!, files: first } }])), ["나_발표.pptx*", "임자없음.csv*"]);
    // 마지막에 끝난 답이 모델 서비스면: 이름을 적었어도 만든 것으로 치지 않고, 남은 파일 전부를 "이 차례에서 나온 파일"로 맡는다.
    const service = filesOfRun({ ...b, status: "done" }, now, [{ ...a, meta: { ...a.meta!, files: first } }], false);
    assert.deepEqual(names(service), ["나_발표.pptx*", "임자없음.csv*"]);
  });
});

describe("회의 자료 — 내려받기 경로 확인", () => {
  it("작업 폴더 안의 보통 파일만 연다", { skip: NO_SYMLINK }, () => {
    const dir = makeDir({ "표 1.xlsx": "내용", "하위/글.md": "글", ".숨김": "x", "__pycache__/a.pyc": "x", "~$표.xlsx": "x" });
    const outside = makeDir({ "비밀.txt": "secret", "하위/글.md": "secret" });
    fs.symlinkSync(path.join(outside, "비밀.txt"), path.join(dir, "링크.txt"));
    fs.symlinkSync(path.join(dir, "표 1.xlsx"), path.join(dir, "안쪽링크.xlsx"));
    fs.symlinkSync(path.join(outside, "하위"), path.join(dir, "링크폴더"));
    // 이름 있는 관(fifo)은 macOS·Linux 에만 있다.
    if (process.platform !== "win32") execFileSync("mkfifo", [path.join(dir, "관.txt")]);
    assert.equal(read(openWorkFile(dir, "표 1.xlsx")), "내용");
    assert.equal(read(openWorkFile(dir, "하위/글.md")), "글");
    const inside = path.relative(root, outside);
    for (const bad of [
      "", ".", "..", "/", "없는.txt", `../${inside}/비밀.txt`, `하위/../../${inside}/비밀.txt`, "하위/../표 1.xlsx", "./표 1.xlsx", "하위//글.md", "하위",
      path.join(outside, "비밀.txt"), path.join(dir, "표 1.xlsx"), "링크.txt", "안쪽링크.xlsx", "링크폴더/글.md", "관.txt", ".숨김", "__pycache__/a.pyc", "~$표.xlsx", "표 1.xlsx\0.txt", "표 1.xlsx/글.md", "가".repeat(400),
    ]) {
      assert.equal(openWorkFile(dir, bad), null, JSON.stringify(bad));
    }
    assert.equal(openWorkFile(path.join(root, "없는-폴더"), "a.txt"), null);
    // 작업 폴더 자체가 다른 곳을 가리키는 링크여도, 그 안의 링크는 따라가지 않는다.
    const linked = path.join(root, "링크된-작업폴더");
    fs.symlinkSync(dir, linked);
    assert.equal(read(openWorkFile(linked, "표 1.xlsx")), "내용");
    assert.equal(openWorkFile(linked, "링크.txt"), null);
  });

  it("브라우저가 실행할 수 있는 형식은 알리지 않는다", () => {
    for (const name of ["a.html", "a.svg", "a.js", "a"]) assert.equal(workFileMime(name), "application/octet-stream");
    assert.match(workFileMime("발표.PPTX"), /presentationml/);
  });
});

// ── 진행 흐름: 자리 이름마다 정해 둔 일을 하는 가짜 도구 ────────────────

const fakeDir = path.join(root, "fake");
const FAKE = fs.readFileSync(path.join(import.meta.dirname, "fixtures/fake/files.cjs"), "utf8");

describe("회의 자료 — 발언 기록과 내려받기(가짜 도구)", () => {
  type Service = typeof import("../src/lib/chat/service.ts");
  type Meetings = typeof import("../src/lib/chat/meetingService.ts");
  type Runner = typeof import("../src/lib/chat/runner.ts");
  let service: Service;
  let meetings: Meetings;
  let runner: Runner;
  const saved = { ...process.env };
  let no = 0;
  const rid = () => `files-${Date.now()}-${++no}`;
  const script = (who: string, body: string) => fs.writeFileSync(path.join(fakeDir, `${who}.js`), body);

  before(async () => {
    fs.mkdirSync(fakeDir, { recursive: true });
    const bin = writeFakeCli(root, "codex", FAKE);
    const home = path.join(root, "home");
    fs.mkdirSync(path.join(home, ".codex"), { recursive: true });
    fs.writeFileSync(path.join(home, ".codex", "config.toml"), 'model = "m"\n');
    Object.assign(process.env, {
      FAKE_FILES_DIR: fakeDir, MMC_CODEX_BIN: bin, MMC_CLAUDE_BIN: bin, MMC_AGY_BIN: bin, MMC_CWD: root,
      MMC_HOME: path.join(root, "mmc-home"), MMC_TOOL_HOME: home,
      MMC_UPLOAD_DIR: path.join(root, "uploads"), MMC_WORK_DIR: path.join(root, "work"),
    });
    service = await import("../src/lib/chat/service.ts");
    meetings = await import("../src/lib/chat/meetingService.ts");
    runner = await import("../src/lib/chat/runner.ts");
  });
  after(() => {
    runner.resetChatRuntimeForTests();
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  });
  beforeEach(() => {
    no += 1;
    runner.resetChatRuntimeForTests();
    process.env.MMC_DB = path.join(root, `case-${no}.sqlite3`);
    process.env.MMC_RUN_DIR = path.join(root, `logs-${no}`);
    runner.configureChat({ summarizer: null });
    for (const f of fs.readdirSync(fakeDir)) fs.rmSync(path.join(fakeDir, f));
  });
  async function settled(id: string, runs: number): Promise<ChatSnapshot> {
    const start = Date.now();
    for (;;) {
      const snap = await service.getSnapshot(id);
      if (snap.runs.length >= runs && snap.meeting!.state !== "running" && snap.runs.every((r) => r.status !== "running")) return snap;
      if (Date.now() - start > 20_000) throw new Error(`timeout: ${JSON.stringify(snap.meeting)} ${snap.runs.map((r) => r.status)}`);
      await new Promise((r) => setTimeout(r, 40));
    }
  }
  const filesOf = (snap: ChatSnapshot) => snap.runs.map((r) => (r.meta?.files ?? []).map((f) => `${f.name}${f.shared ? "*" : ""}`).sort());
  const status = (code: number) => (error: unknown) => service.toHttpError(error).status === code;
  const body = async (id: string, file: string) => new Response(service.openConversationFile(id, file).body);

  it("차례로: 발언마다 만든 파일·고친 파일이 붙고, 실패한 발언이 남긴 파일도 붙는다. 목록과 내려받기", async () => {
    const opened = await meetings.createMeeting({ seats: [{ target: "codex", name: "가" }, { target: "codex", name: "나" }], clientRequestId: rid() });
    const id = opened.conversation.id;
    assert.deepEqual(service.listConversationFiles(id), { files: [], more: false, keptOnDelete: true });
    script("가", 'w("표.xlsx", "1"); w("~$표.xlsx", "x"); w(".DS_Store", "x"); state.text = "표를 만들었습니다";');
    script("나", 'w("표.xlsx", "22"); w("하위/발표.pptx", "333"); w("make.py", "p");');
    await meetings.meetingAction(id, { action: "remark", text: "정리해 줘", clientRequestId: rid() });
    let snap = await settled(id, 2);
    assert.deepEqual(filesOf(snap), [["표.xlsx"], ["make.py", "발표.pptx", "표.xlsx"]]);
    const listed = service.listConversationFiles(id);
    assert.equal(listed.files.length, 3);
    assert.equal(listed.files[2].name, "make.py");
    assert.equal(await (await body(id, "표.xlsx")).text(), "22");
    assert.equal(await (await body(id, "하위/발표.pptx")).text(), "333");
    for (const bad of ["../x", "/etc/hosts", "~$표.xlsx", ".DS_Store", ""]) assert.throws(() => service.openConversationFile(id, bad), status(404));
    // 작업 폴더 안에 놓인 링크: 목록에도 없고 열리지도 않는다.
    const dir = opened.meeting.workDir!;
    if (!NO_SYMLINK) {
      fs.symlinkSync(path.join(root, "바깥-없음.txt"), path.join(dir, "링크.txt"));
      fs.symlinkSync(path.join(dir, "표.xlsx"), path.join(dir, "안쪽링크.xlsx"));
      assert.equal(service.listConversationFiles(id).files.length, 3);
      for (const bad of ["링크.txt", "안쪽링크.xlsx"]) assert.throws(() => service.openConversationFile(id, bad), status(404));
    }
    assert.throws(() => service.listConversationFiles("없는-대화"), status(404));
    assert.throws(() => service.openConversationFile("없는-대화", "표.xlsx"), status(404));

    script("가", 'w("반쯤.docx", "half"); state.code = 3;');
    await meetings.meetingAction(id, { action: "remark", text: "한 번 더", clientRequestId: rid() });
    snap = await settled(id, 3);
    assert.equal(snap.runs[2].status, "error");
    assert.deepEqual(filesOf(snap)[2], ["반쯤.docx"]);

    // 보통 대화에는 작업 폴더가 없다.
    const chat = service.createConversation({ title: "보통 대화" });
    assert.deepEqual(service.listConversationFiles(chat.id), { files: [], more: false, keptOnDelete: false });
    assert.throws(() => service.openConversationFile(chat.id, "표.xlsx"), status(404));

    // 회의를 지워도 만든 자료는 남는다(목록의 keptOnDelete 가 알린 대로).
    await service.deleteConversation(id);
    assert.equal(fs.readFileSync(path.join(dir, "표.xlsx"), "utf8"), "22");
    assert.throws(() => service.listConversationFiles(id), status(404));
  });

  it("큰 파일도 그대로 흘려보내고, 중간에 끊으면 파일을 닫는다", async () => {
    const opened = await meetings.createMeeting({ seats: [{ target: "codex", name: "가" }, { target: "codex", name: "나" }], clientRequestId: rid() });
    const id = opened.conversation.id;
    const dir = opened.meeting.workDir!;
    fs.mkdirSync(dir, { recursive: true });
    const size = 70 * 1024 * 1024;
    fs.writeFileSync(path.join(dir, "큰자료.pptx"), Buffer.alloc(size, 7));
    fs.writeFileSync(path.join(dir, "빈.txt"), "");
    const found = service.openConversationFile(id, "큰자료.pptx");
    assert.equal(found.size, size);
    assert.match(found.mime, /presentationml/);
    let got = 0;
    for await (const chunk of found.body as unknown as AsyncIterable<Uint8Array>) got += chunk.byteLength;
    assert.equal(got, size);
    // 열린 파일 수 세기는 macOS·Linux 에서만 한다(Windows 에는 /dev/fd 가 없고, 열린 파일도 지울 수 있어 다른 방법으로도 확인할 수 없다).
    if (process.platform !== "win32") {
      const openFds = () => fs.readdirSync("/dev/fd").length;
      const before = openFds();
      const reader = service.openConversationFile(id, "큰자료.pptx").body.getReader();
      await reader.read();
      assert.equal(openFds(), before + 1);
      await reader.cancel();
      for (let i = 0; i < 50 && openFds() > before; i += 1) await new Promise((r) => setTimeout(r, 20));
      assert.equal(openFds(), before);
    }
    assert.equal(await (await body(id, "빈.txt")).text(), "");
  });

  it("동시에: 이름을 적은 답에 붙고, 아무도 적지 않은 파일은 마지막 답에 표시해 붙는다", async () => {
    const opened = await meetings.createMeeting({ seats: [{ target: "codex", name: "가" }, { target: "codex", name: "나" }], speak: "parallel", clientRequestId: rid() });
    const id = opened.conversation.id;
    script("가", 'w("가_표.xlsx", "1"); w("임자없음.csv", "z"); state.text = dir + "/가_표.xlsx";');
    script("나", 'sleep(1500); w("나_발표.pptx", "2"); state.text = "나_발표.pptx 를 만들었습니다";');
    await meetings.meetingAction(id, { action: "remark", text: "각자 만들어 줘", clientRequestId: rid() });
    const snap = await settled(id, 2);
    assert.deepEqual(filesOf(snap), [["가_표.xlsx"], ["나_발표.pptx", "임자없음.csv*"]]);
  });

  it("단계 진행: 단계마다 붙고, 지울 때 함께 지워진다고 알린다. 손댄 작업 폴더 경로는 쓰지 않는다", async () => {
    const opened = await meetings.createMeeting({ mode: "pipeline", seats: [{ target: "codex", name: "가", role: "조사" }, { target: "codex", name: "나", role: "정리" }], clientRequestId: rid() });
    const id = opened.conversation.id;
    const db = await import("../src/lib/chat/db.ts");
    script("가", 'w("자료.md", "1");');
    await meetings.meetingAction(id, { action: "remark", text: "과제", clientRequestId: rid() });
    const snap = await settled(id, 2);
    const dir = opened.meeting.workDir!;
    assert.ok(fs.existsSync(path.join(dir, "자료.md")));
    assert.deepEqual(filesOf(snap), [["자료.md"], []]);
    assert.equal(service.listConversationFiles(id).keptOnDelete, false);
    const outside = makeDir({ "비밀.txt": "secret" });
    db.tx((d) => db.saveMeetingPlan(d, id, { ...db.getMeetingPlan(d, id)!, workDir: outside }));
    assert.deepEqual(service.listConversationFiles(id).files, []);
    assert.throws(() => service.openConversationFile(id, "비밀.txt"), status(404));
    // 작업 폴더가 적히지 않은 옛 회의도 열린다.
    db.tx((d) => {
      const old = { ...db.getMeetingPlan(d, id)! };
      delete old.workDir;
      db.saveMeetingPlan(d, id, old);
    });
    assert.deepEqual(service.listConversationFiles(id).files, []);
    assert.equal((await service.getSnapshot(id)).runs.length, 2);
  });
});

describe("회의 자료 — 내려받기 주소의 보호", () => {
  const source = fs.readFileSync(new URL("../src/app/api/chat/conversations/[id]/files/route.ts", import.meta.url), "utf8");

  it("다른 주소와 같은 확인(Host·출처)을 목록과 내려받기보다 먼저 한다", () => {
    const guard = source.indexOf("requestGuard(request)");
    assert.ok(guard > 0 && guard < source.indexOf("listConversationFiles(id)") && guard < source.indexOf("openConversationFile(id"));
    assert.match(source, /if \(guard\) return NextResponse\.json\(\{ error: guard \}, \{ status: 403/);
    const get = (headers: Record<string, string>) => requestGuard({ method: "GET", headers: { get: (name: string) => headers[name.toLowerCase()] ?? null } });
    assert.equal(get({ host: "localhost:3210" }), null);
    assert.equal(get({ host: "127.0.0.1:3210", origin: "http://127.0.0.1:3210" }), null);
    // 이 컴퓨터를 가리키지 않는 이름(Host), 다른 사이트의 요청, 다른 출처는 받지 않는다.
    assert.ok(get({ host: "files.example.com" }));
    assert.ok(get({ host: "192.168.0.10:3210" }));
    assert.ok(get({ host: "localhost:3210", "sec-fetch-site": "cross-site" }));
    assert.ok(get({ host: "localhost:3210", origin: "http://files.example.com" }));
  });

  it("PDF 미리 보기(inline=1)만 바로 열고, 나머지는 내려받기로만 보낸다. 형식 추측과 저장을 막는다", () => {
    assert.match(source, /"X-Content-Type-Options": "nosniff"/);
    assert.match(source, /: "default-src 'none'; img-src 'self'; sandbox"/);
    // inline 은 PDF 이고 inline=1 일 때만 — HTML·SVG 는 늘 attachment + sandbox.
    assert.match(source, /const inlinePdf = request\.nextUrl\.searchParams\.get\("inline"\) === "1" && file\.mime === "application\/pdf";/);
    assert.match(source, /`\$\{inlinePdf \? "inline" : "attachment"\}; filename/);
    assert.equal(source.match(/inline/g)?.length, 6, "inline 을 쓰는 곳이 늘지 않는다");
    assert.match(source, /const NO_STORE = \{ "Cache-Control": "no-store" \}/);
    assert.doesNotMatch(source, /max-age/);
  });
});
