import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { removeTemp } from "./fakeCli.ts";
import { after, before, beforeEach, describe, it } from "node:test";

import { LANGS, MESSAGES, currentLanguage, languageFromHeader, noteBrowserLanguage, setLanguageSource, t, tIn, translator, withLanguage, type MessageKey } from "../src/lib/chat/i18n/index.ts";
import { en } from "../src/lib/chat/i18n/en.ts";
import { ko } from "../src/lib/chat/i18n/ko.ts";
import { buildCarryPrompt, CARRY_HEADER, type CarryItem } from "../src/lib/chat/carryOver.ts";
import { meetingStatusText, pipelineStatusText } from "../src/lib/chat/clientState.ts";
import { DECISION_MARK, DECISION_MARK_EN, asksDecision, buildMeetingPrompt, buildPipelinePrompt, decisionLine, parseFacilitatorDecision } from "../src/lib/chat/meetingPlan.ts";
import { parsePipelineText } from "../src/lib/chat/pipelineParse.ts";
import type { ChatMeeting } from "../src/lib/chat/types.ts";

const slots = (text: string) => [...new Set(text.match(/\{\w+\}/g) ?? [])].sort();

describe("언어 — 사전", () => {
  it("두 사전의 키가 같다: 한쪽에만 있는 키가 없다", () => {
    const koKeys = Object.keys(ko).sort();
    const enKeys = Object.keys(en).sort();
    assert.deepEqual(enKeys.filter((key) => !(key in ko)), [], "en 에만 있는 키");
    assert.deepEqual(koKeys.filter((key) => !(key in en)), [], "ko 에만 있는 키");
    assert.ok(koKeys.length > 0);
  });

  it("같은 키의 글은 같은 {자리}를 쓰고, 빈 글이 없다", () => {
    for (const key of Object.keys(ko) as MessageKey[]) {
      assert.deepEqual(slots(en[key]), slots(ko[key]), `${key} 의 자리`);
      for (const lang of LANGS) assert.ok(MESSAGES[lang][key].trim().length > 0, `${lang}:${key} 가 비었다`);
    }
  });

  it("영어 사전에 한글이 없다", () => {
    const mixed = (Object.keys(en) as MessageKey[]).filter((key) => /[가-힣]/.test(en[key]));
    assert.deepEqual(mixed, []);
  });

  it("글 읽기: 정한 곳이 없으면 한국어, 자리는 준 값으로 채우고 주지 않은 자리는 그대로 둔다", () => {
    setLanguageSource(undefined);
    assert.equal(currentLanguage(), "ko");
    assert.equal(t("settings.language"), "언어");
    assert.equal(tIn("en", "settings.language"), "Language");
    assert.equal(withLanguage("en", () => t("settings.language")), "Language");
    assert.equal(currentLanguage(), "ko", "withLanguage 뒤에는 되돌아온다");
    // 한 번 읽어 둔 번역기는 도중에 언어가 바뀌어도 같은 언어로 쓴다.
    const fixed = withLanguage("en", () => translator());
    assert.equal(fixed.lang, "en");
    assert.equal(fixed.t("settings.language"), "Language");
    // 알려 주는 곳이 틀린 값을 주거나 던져도 한국어로 읽는다.
    setLanguageSource(() => "fr" as never);
    assert.equal(currentLanguage(), "ko");
    setLanguageSource(() => { throw new Error("x"); });
    assert.equal(currentLanguage(), "ko");
    setLanguageSource(undefined);
  });

  it("브라우저의 언어: 첫 언어가 ko 로 시작하면 한국어, 아니면 English, 머리가 없으면 모른다", () => {
    assert.equal(languageFromHeader("ko-KR,ko;q=0.9,en-US;q=0.8"), "ko");
    assert.equal(languageFromHeader("ko"), "ko");
    assert.equal(languageFromHeader("KO-kr"), "ko");
    assert.equal(languageFromHeader("en-US,en;q=0.9,ko;q=0.8"), "en");
    assert.equal(languageFromHeader("ja,ko;q=0.9"), "en");
    assert.equal(languageFromHeader("kok-IN"), "en", "ko 로 시작하는 다른 언어 이름은 한국어가 아니다");
    for (const none of [null, undefined, "", "  ", "*"]) assert.equal(languageFromHeader(none), null);
  });
});

describe("언어 — 모델에게 보내는 글", () => {
  const HANGUL = /[가-힣]/;
  const seats = [
    { id: "s1", target: "codex" as const, name: "Planner", role: "cost" },
    { id: "s2", target: "claude" as const, name: "Builder" },
  ];
  const fac = { type: "seat" as const, seat: { id: "f", target: "claude" as const, name: "Chair" } };
  const autoPlan = { topic: "Ship in March?", seats, facilitator: fac, rounds: 4, auto: { goal: "Decide the release", rules: "Use numbers", maxRounds: 4, on: true, next: { mode: "parallel" as const, issue: "first-month cost" } } };
  const transcript = [
    { kind: "user" as const, text: "Add numbers" },
    { kind: "speech" as const, name: "Planner", seatId: "s1", round: 1, part: "speak" as const, text: "Start small." },
  ];

  it("회의 요청문: 영어로 고르면 표식·안내가 모두 영어이고 한글이 섞이지 않는다. 한국어는 그대로다", () => {
    const en = (input: Parameters<typeof buildMeetingPrompt>[0]) => withLanguage("en", () => buildMeetingPrompt(input).prompt);
    const open = en({ plan: autoPlan, seat: fac.seat, step: { seatId: "f", part: "open", round: 1 }, transcript: [] });
    assert.ok(open.startsWith("[Meeting]\n"));
    assert.match(open, /Topic: Ship in March\?\nGoal: Decide the release\nMeeting rules:\nUse numbers/);
    assert.match(open, /Participants:\n- Planner \(Codex\) — role: cost\n- Builder \(Claude Code\)\nFacilitator: Chair \(Claude Code\)\nProgress: round 1 of 4 \(auto run/);
    assert.match(open, /\[Your turn\]\nYou are the facilitator "Chair"\./);
    assert.ok(open.includes(`${DECISION_MARK_EN} Add the decision once`) && !open.includes(DECISION_MARK));
    assert.match(open, /- next: in the opening, use only "continue"\./);
    assert.match(open, /Names you can use: "Planner", "Builder"/);
    // 결정 덩어리의 형식은 언어와 무관하다.
    assert.match(open, /```json\n\{"next":"continue","mode":"parallel","speakers":\["Planner","Builder"\],"issue":"[^"]+"\}\n```/);
    assert.equal(HANGUL.test(open), false, open);

    const review = en({ plan: autoPlan, seat: fac.seat, step: { seatId: "f", part: "facilitate", round: 2 }, transcript });
    assert.match(review, /Rounds so far: 2\. Maximum: 4\./);
    assert.match(review, /\[Transcript so far\]\n\(User\) Add numbers\n\n\(Round 1 · Planner\) Start small\./);
    assert.ok(asksDecision(review));
    const speak = en({ plan: autoPlan, seat: seats[0], step: { seatId: "s1", part: "speak", round: 1, parallel: true }, transcript: [] });
    assert.match(speak, /You are the participant "Planner"\. Your role: cost\nGive your opinion on the topic\./);
    assert.match(speak, /Issue for this round: first-month cost/);
    assert.equal(asksDecision(speak), false);
    const conclude = en({ plan: autoPlan, seat: fac.seat, step: { seatId: "f", part: "conclude", round: 2 }, transcript });
    assert.match(conclude, /Summarize the whole meeting\./);
    for (const prompt of [review, speak, conclude]) assert.equal(HANGUL.test(prompt), false, prompt);

    // 한국어: 표식이 한국어이고 영어 표식은 없다. 둘 다 "결정을 요구하는 요청문"으로 알아본다.
    const koOpen = buildMeetingPrompt({ plan: autoPlan, seat: fac.seat, step: { seatId: "f", part: "open", round: 1 }, transcript: [] }).prompt;
    assert.ok(koOpen.startsWith("[회의]\n") && koOpen.includes(`${DECISION_MARK} 답의 맨 끝에`) && !koOpen.includes(DECISION_MARK_EN));
    assert.ok(asksDecision(koOpen) && asksDecision(open));
    assert.equal(/\[Meeting\]|Topic:|\[Your turn\]/.test(koOpen), false);
  });

  it("간사 결정: 답이 어느 언어든 같은 덩어리를 읽고, 한 줄 풀이는 고른 언어로 쓴다", () => {
    const answer = 'Round 1 review. The stop criteria remain.\n\n```json\n{"next":"continue","mode":"sequential","speakers":["Planner"],"issue":"stop criteria"}\n```';
    const parsed = parseFacilitatorDecision(answer);
    assert.deepEqual(parsed.decision, { next: "continue", mode: "sequential", speakers: ["Planner"], issue: "stop criteria" });
    assert.equal(parsed.body, "Round 1 review. The stop criteria remain.");
    assert.equal(decisionLine(parsed.decision), "다음: 차례로 · Planner · 쟁점 stop criteria");
    assert.equal(withLanguage("en", () => decisionLine(parsed.decision)), "Next: one at a time · Planner · issue: stop criteria");
    assert.equal(withLanguage("en", () => decisionLine({ next: "conclude", mode: "sequential", speakers: [], issue: "" })), "Next: conclusion");
    assert.equal(HANGUL.test(withLanguage("en", () => decisionLine(null))), false);
    assert.deepEqual(parseFacilitatorDecision('정리합니다.\n```json\n{"next":"conclude"}\n```').decision?.next, "conclude");
  });

  it("단계 요청문과 앞 대화 붙이기도 고른 언어로 쓴다", async () => {
    const plan = { topic: "Price table", seats: [{ ...seats[0], role: "research" }, { ...seats[1], role: "write" }], facilitator: { type: "none" as const }, rounds: 1, workDir: "/tmp/work" };
    const step = withLanguage("en", () => buildPipelinePrompt({ plan, seat: plan.seats[1], step: { seatId: "s2", part: "speak", round: 1 }, transcript: [{ kind: "speech", name: "Planner", seatId: "s1", round: 1, part: "speak", text: "Draft." }] }).prompt);
    assert.ok(step.startsWith("[Step work]\n"));
    assert.match(step, /Task: Price table\n\nSteps:\n1\. Planner \(Codex\) — research\n2\. Builder \(Claude Code\) — write/);
    assert.match(step, /Work folder: \/tmp\/work\n/);
    assert.match(step, /\[Results of earlier steps\]\n\(step 1 result · Planner · research\)\nDraft\./);
    assert.match(step, /\[Your step\]\nYou are "Builder", in charge of step 2 of 2\. Your task: write\n/);
    assert.equal(HANGUL.test(step), false, step);

    const items: CarryItem[] = [
      { kind: "turn", id: "t1", seq: 1, text: "First question" },
      { kind: "run", id: "r1", seq: 1, target: "claude", runKind: "answer", text: "A1", interrupted: false },
    ];
    const korean = await buildCarryPrompt({ items, userText: "Now", synthesis: false });
    assert.equal(korean.prompt, `${CARRY_HEADER}\n\n(질문 1) First question\n\n(Claude Code 답) A1\n\n[현재 질문]\nNow`);
    setLanguageSource(() => "en");
    try {
      const carried = await buildCarryPrompt({ items, userText: "Now", synthesis: false });
      assert.equal(carried.prompt, `${tIn("en", "prompt.carry.header")}\n\n(Question 1) First question\n\n(Claude Code answer) A1\n\n[Current question]\nNow`);
      // 요약을 기다리는 동안 언어가 바뀌어도 한 요청문은 처음 읽은 언어로 끝난다.
      const mixed = await buildCarryPrompt({
        items: [...items, { kind: "run", id: "r2", seq: 1, target: "codex", runKind: "answer", text: "B".repeat(300), interrupted: false }],
        userText: "Now",
        synthesis: true,
        synthesisSeq: 1,
        limits: { carryVerbatimChars: 100, maxPromptChars: 100_000 },
        summarizer: async () => { setLanguageSource(() => "ko"); return "short summary"; },
      });
      assert.equal(HANGUL.test(mixed.prompt), false, mixed.prompt);
      assert.match(mixed.prompt, /\[Request\]\nSynthesize the answers to \(Question 1\) above\./);
    } finally {
      setLanguageSource(undefined);
    }
  });

  it("단계 나누기: 영어로 적은 글도 나눈다", () => {
    const steps = (text: string) => parsePipelineText(text).steps;
    assert.deepEqual(steps("Claude plans, Codex writes the script, Agy reviews"), [{ target: "claude", role: "plans" }, { target: "codex", role: "writes the script" }, { target: "agy", role: "reviews" }]);
    assert.deepEqual(steps("Claude plans, then Codex writes the script, and finally Agy reviews"), [{ target: "claude", role: "plans" }, { target: "codex", role: "writes the script" }, { target: "agy", role: "reviews" }]);
    assert.deepEqual(steps("Claude will plan and Codex will write the script"), [{ target: "claude", role: "plan" }, { target: "codex", role: "write the script" }]);
    // 할 일 안에 나온 모델 이름은 단계가 아니다.
    assert.deepEqual(steps("Codex compares Claude and Gemini docs, then Agy reviews"), [{ target: "codex", role: "compares Claude and Gemini docs" }, { target: "agy", role: "reviews" }]);
  });

  it("머리줄 상태: 고른 언어로 쓴다", () => {
    const meeting = { mode: "meeting", state: "running", open: true, seats: [{ id: "s1", name: "Planner", target: "codex" }, { id: "s2", name: "Builder", target: "claude" }], facilitator: { type: "none" }, rounds: 1, round: 1, next: { seatId: "s2", part: "speak", round: 1 } } as unknown as ChatMeeting;
    assert.equal(meetingStatusText(meeting), "Builder 답하는 중 · 2/2");
    assert.equal(withLanguage("en", () => meetingStatusText(meeting)), "Builder answering · 2/2");
    assert.equal(withLanguage("en", () => meetingStatusText({ ...meeting, state: "waiting" })), "Your turn");
    const steps = { ...meeting, mode: "pipeline", open: false, state: "done", seats: meeting.seats.map((seat) => ({ ...seat, role: "write" })) } as unknown as ChatMeeting;
    assert.equal(withLanguage("en", () => pipelineStatusText(steps)), "2 steps done");
    assert.equal(pipelineStatusText(steps), "2단계 끝남");
  });
});

describe("언어 — 설정", () => {
  const saved = { ...process.env };
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "chat-i18n-test-"));
  let settings: typeof import("../src/lib/chat/settings.ts");
  let settingsService: typeof import("../src/lib/chat/settingsService.ts");
  let guard: typeof import("../src/lib/chat/requestGuard.ts");
  let caseNo = 0;

  before(async () => {
    const binDir = path.join(root, "bin");
    fs.mkdirSync(binDir, { recursive: true });
    for (const name of ["claude", "codex", "agy"]) process.env[`MMC_${name.toUpperCase()}_BIN`] = path.join(binDir, `없는-${name}`);
    process.env.PATH = "/usr/bin:/bin";
    process.env.MMC_TOOL_HOME = path.join(root, "home");
    delete process.env.MMC_OPENAI_BASE_URL;
    settings = await import("../src/lib/chat/settings.ts");
    settingsService = await import("../src/lib/chat/settingsService.ts");
    guard = await import("../src/lib/chat/requestGuard.ts");
  });

  beforeEach(() => {
    caseNo += 1;
    process.env.MMC_HOME = path.join(root, `home-${caseNo}`);
    process.env.MMC_DB = path.join(root, `case-${caseNo}.sqlite3`);
    settings.resetSettingsCache();
    globalThis.__mmcBrowserLanguage = undefined;
    setLanguageSource(settings.serverLanguage);
  });

  after(() => {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    removeTemp(root);
  });

  it("언어 값: ko·en 만 받고, null 은 정한 것을 지운다. 정하지 않았으면 파일에 항목이 없다", () => {
    const base = settings.emptySettings();
    assert.equal("language" in base, false);
    const english = settings.applySettingsPatch(base, { language: "en" });
    assert.equal(english.language, "en");
    assert.equal(settings.applySettingsPatch(english, { tools: { codex: { enabled: false } } }).language, "en", "다른 항목을 바꿔도 남는다");
    assert.equal("language" in settings.applySettingsPatch(english, { language: null }), false);
    for (const bad of ["fr", "", "EN", 1, true, [], {}]) {
      assert.throws(() => settings.applySettingsPatch(base, { language: bad }), (e: unknown) => e instanceof settings.SettingsError && e.status === 400, JSON.stringify(bad));
    }
    assert.equal(settings.parseSettingsFile({ version: 2, language: "en" }).language, "en");
    assert.equal(settings.parseSettingsFile({ version: 2 }).language, undefined);
    assert.throws(() => settings.parseSettingsFile({ version: 2, language: "jp" }));
  });

  it("저장: 설정 파일에 남고, 서버가 만드는 글이 그 언어로 바뀐다. 정하지 않았으면 마지막으로 본 브라우저의 언어, 그것도 없으면 한국어", async () => {
    assert.equal(settings.serverLanguage(), "ko");
    assert.equal((await settingsService.getSettingsView()).language, "ko");
    assert.equal(t("settings.language"), "언어");

    // 브라우저의 언어: 받은 요청의 Accept-Language 만 기억한다(거절한 요청의 것은 쓰지 않는다).
    const req = (headers: Record<string, string>) => ({ method: "GET", headers: { get: (name: string) => headers[name] ?? null } });
    assert.notEqual(guard.requestGuard(req({ host: "evil.example", "accept-language": "en-US" })), null);
    assert.equal(settings.serverLanguage(), "ko");
    assert.equal(guard.requestGuard(req({ host: "127.0.0.1:3000", "accept-language": "en-US,en;q=0.9" })), null);
    assert.equal(settings.serverLanguage(), "en");
    assert.equal((await settingsService.getSettingsView()).language, "en");
    assert.equal(t("settings.language"), "Language");
    // Accept-Language 가 없는 요청은 기억한 값을 바꾸지 않는다.
    assert.equal(guard.requestGuard(req({ host: "127.0.0.1:3000" })), null);
    assert.equal(settings.serverLanguage(), "en");

    // 설정에 정하면 브라우저의 언어보다 먼저다.
    const saved = await settingsService.updateSettings({ language: "ko" });
    assert.equal(saved.settings.language, "ko");
    assert.equal(JSON.parse(fs.readFileSync(settings.settingsPath(), "utf8")).language, "ko");
    assert.equal(settings.serverLanguage(), "ko");
    assert.equal(t("settings.language"), "언어");
    assert.equal((await settingsService.updateSettings({ language: "en" })).settings.language, "en");
    settings.resetSettingsCache();
    assert.equal(settings.readSettings().language, "en", "다시 읽어도 같다");
    assert.equal(t("settings.language"), "Language");
    await assert.rejects(settingsService.updateSettings({ language: "fr" }), /ko or en/);
    // 서버가 만드는 오류 글도 그 언어로 나온다.
    await assert.rejects(settingsService.updateSettings({ tools: { nope: {} } } as never), /Unknown tool \(nope\)\./);
    assert.equal(guard.requestGuard(req({ host: "evil.example" })), "Only requests from this app's own screen are accepted.");

    // 지우면 다시 브라우저의 언어를 따른다. 파일에서 항목이 빠진다.
    assert.equal((await settingsService.updateSettings({ language: null })).settings.language, "en");
    assert.equal("language" in JSON.parse(fs.readFileSync(settings.settingsPath(), "utf8")), false);
    globalThis.__mmcBrowserLanguage = "ko";
    assert.equal(settings.serverLanguage(), "ko");

    // 설정 파일이 깨져 있어도 언어를 묻는 것으로 멈추지 않는다.
    fs.writeFileSync(settings.settingsPath(), "{ 깨진 글");
    settings.resetSettingsCache();
    assert.equal(settings.serverLanguage(), "ko");
  });
});
