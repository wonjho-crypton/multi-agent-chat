import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { meetingCost } from "../src/lib/chat/clientState.ts";
import { setLanguageSource } from "../src/lib/chat/i18n/index.ts";
import { formatTimeSpan, limitName, resetInText } from "../src/lib/chat/limitText.ts";
import type { ChatRun } from "../src/lib/chat/types.ts";
import { agyGroupLabel, agyLimitsForModel, mergeLimits, parseAgyUsage, quotaStillValid, windowMs } from "../src/lib/chat/usageLimits.ts";

/**
 * 남은 구독 한도. 실제 도구는 부르지 않는다. 아래 출력은 2026-12-11 실제 `agy usage --json` 과 같은 모양에 지어낸 숫자를 넣은 것이고,
 * 계정 정보처럼 보이는 글을 일부러 섞었다(응답에 새지 않는지 보려고).
 */
const usageJson = (overrides: { buckets?: unknown[] } = {}) => JSON.stringify({
  status: "SUCCESS",
  response: "Usage for someone@example.invalid\tGemini Models\t42%",
  command: {
    name: "usage",
    data: {
      description: "Usage for someone@example.invalid",
      groups: [
        {
          name: "Gemini Models",
          description: "Models within this group: Gemini 4 Neon, Gemini 4 Carbon",
          buckets: overrides.buckets ?? [
            { id: "gemini-weekly", name: "Weekly", window: "weekly", remaining_fraction: 0.42, reset_time: "2026-12-13T01:54:13Z" },
            { id: "gemini-5h", name: "5h", window: "5h", remaining_fraction: 0.875, reset_time: "2026-12-11T05:00:00Z" },
          ],
        },
        {
          name: "Claude and GPT models",
          description: "Models within this group: Claude Opus 5.5, Claude Sonnet 5.5",
          buckets: [
            { id: "3p-weekly", window: "weekly", remaining_fraction: 1 },
            { id: "3p-5h", window: "5h", remaining_fraction: 0.15, reset_time: "2026-12-11T03:00:00Z" },
          ],
        },
      ],
    },
  },
});

describe("남은 한도 — Agy 의 출력 읽기(순수 함수)", () => {
  it("묶음과 창을 나누어 읽고, 남은 비율을 쓴 양(%)으로 바꾼다. 초기화 시각이 없는 칸은 시각 없이 둔다", () => {
    const parsed = parseAgyUsage(usageJson())!;
    assert.deepEqual(parsed.limits, [
      { group: "Gemini", window: "7d", usedPct: 58, resetsAt: "2026-12-13T01:54:13.000Z" },
      { group: "Gemini", window: "5h", usedPct: 12.5, resetsAt: "2026-12-11T05:00:00.000Z" },
      { group: "Claude · GPT", window: "7d", usedPct: 0 },
      { group: "Claude · GPT", window: "5h", usedPct: 85, resetsAt: "2026-12-11T03:00:00.000Z" },
    ]);
    assert.deepEqual(parsed.groups, [
      { group: "Gemini", models: ["Gemini 4 Neon", "Gemini 4 Carbon"] },
      { group: "Claude · GPT", models: ["Claude Opus 5.5", "Claude Sonnet 5.5"] },
    ]);
    // 읽는 것은 묶음 이름·모델 이름·창·남은 비율·초기화 시각뿐이다.
    assert.equal(/@|someone|example/.test(JSON.stringify(parsed)), false);
    assert.equal(agyGroupLabel("Gemini Models"), "Gemini");
    assert.equal(agyGroupLabel("Claude and GPT models"), "Claude · GPT");
  });

  it("값이 없거나 범위를 벗어난 칸은 넣지 않는다. 모양이 다르면 null(지어내지 않는다)", () => {
    const some = parseAgyUsage(usageJson({ buckets: [
      { id: "a", window: "weekly" },
      { id: "b", window: "5h", remaining_fraction: 1.5 },
      { id: "c", window: "5h", remaining_fraction: -0.1 },
      { id: "d", window: "5h", remaining_fraction: "0.5" },
      { id: "e", remaining_fraction: 0.5 },
      { id: "f", window: "5h", remaining_fraction: 0.5, reset_time: "soon" },
    ] }))!;
    assert.deepEqual(some.limits.filter((limit) => limit.group === "Gemini"), [{ group: "Gemini", window: "5h", usedPct: 50 }]);
    for (const bad of ["", "not json", "{}", '{"command":{"data":{}}}', '{"command":{"data":{"groups":[]}}}', '{"command":{"data":{"groups":[{"name":"x","buckets":[]}]}}}']) assert.equal(parseAgyUsage(bad), null, bad);
    // 계정 정보처럼 보이는 묶음 이름은 쓰지 않는다.
    assert.equal(parseAgyUsage(JSON.stringify({ command: { data: { groups: [{ name: "someone@example.invalid", buckets: [{ window: "5h", remaining_fraction: 0.5 }] }] } } })), null);
  });

  it("실행한 모델이 드는 묶음만 고른다. 모델을 모르거나 어느 묶음에도 없으면 전부", () => {
    const { limits, groups } = parseAgyUsage(usageJson())!;
    const of = (model: string | undefined) => agyLimitsForModel(limits, groups, model).map((limit) => `${limit.group}/${limit.window}`);
    assert.deepEqual(of("gemini-4-neon-high"), ["Gemini/7d", "Gemini/5h"]);
    assert.deepEqual(of("claude-opus-5-5"), ["Claude · GPT/7d", "Claude · GPT/5h"]);
    assert.equal(of(undefined).length, 4);
    assert.equal(of("something-else").length, 4);
  });

  it("같은 창이라도 묶음이 다르면 따로 센다", () => {
    const first = mergeLimits(undefined, [{ group: "Gemini", window: "5h", usedPct: 10 }, { group: "Claude · GPT", window: "5h", usedPct: 80 }]);
    const second = mergeLimits(first, [{ group: "Gemini", window: "5h", usedPct: 12 }]);
    assert.deepEqual(second, [{ group: "Gemini", window: "5h", usedPct: 12, startPct: 10 }, { group: "Claude · GPT", window: "5h", usedPct: 80 }]);
  });

  it("초기화 시각이 지난 값은 남은 양이 아니다. 시각을 모르는 값은 그 창의 길이만큼만 믿는다", () => {
    const now = Date.parse("2026-12-11T02:00:00Z");
    assert.equal(quotaStillValid({ window: "5h", resetsAt: "2026-12-11T03:00:00Z", at: "2026-12-10T00:00:00Z" }, now), true);
    assert.equal(quotaStillValid({ window: "5h", resetsAt: "2026-12-11T02:00:00Z", at: "2026-12-11T01:59:00Z" }, now), false);
    assert.equal(quotaStillValid({ window: "7d", resetsAt: "2026-12-10T00:00:00Z", at: "2026-12-09T00:00:00Z" }, now), false);
    assert.equal(quotaStillValid({ window: "5h", at: "2026-12-10T22:00:00Z" }, now), true);
    assert.equal(quotaStillValid({ window: "5h", at: "2026-12-10T20:59:00Z" }, now), false);
    assert.equal(quotaStillValid({ window: "7d", at: "2026-12-05T00:00:00Z" }, now), true);
    assert.equal(quotaStillValid({ window: "뭔지 모름", at: "2026-12-09T00:00:00Z" }, now), false);
    assert.equal(quotaStillValid({ window: "5h", at: "언제" }, now), false);
    assert.deepEqual(["5h", "7d", "90m", "x"].map(windowMs), [18_000_000, 604_800_000, 5_400_000, null]);
  });
});

describe("남은 한도 — 글과 머리줄 합계", () => {
  after(() => setLanguageSource(undefined));

  it("남은 시간과 칸 이름: 한국어·영어", () => {
    const now = Date.parse("2026-12-11T00:00:00Z");
    const texts = () => [
      formatTimeSpan(30_000), formatTimeSpan(12 * 60_000), formatTimeSpan(3 * 3_600_000 + 12 * 60_000), formatTimeSpan(5 * 3_600_000),
      formatTimeSpan(2 * 86_400_000 + 5 * 3_600_000 + 60_000), formatTimeSpan(7 * 86_400_000),
      limitName({ window: "7d" }), limitName({ group: "Gemini", window: "5h" }),
      resetInText("2026-12-11T03:12:00Z", now), resetInText("2026-12-10T23:00:00Z", now), resetInText(undefined, now), resetInText("soon", now),
    ];
    setLanguageSource(() => "ko");
    assert.deepEqual(texts(), ["1분", "12분", "3시간 12분", "5시간", "2일 5시간", "7일", "주간", "Gemini 5시간", "3시간 12분 뒤 초기화", null, null, null]);
    setLanguageSource(() => "en");
    assert.deepEqual(texts(), ["1m", "12m", "3h 12m", "5h", "2d 5h", "7d", "Weekly", "Gemini 5-hour", "resets in 3h 12m", null, null, null]);
  });

  it("머리줄: 도구의 계정이 바뀌면 앞 계정의 값과 잇지 않는다", () => {
    const at = (n: number) => new Date(Date.parse("2026-12-11T00:00:00Z") + n * 60_000).toISOString();
    const run = (id: string, n: number, usedPct: number, accountName?: string): ChatRun => ({ id, conversationId: "c", turnId: "t", target: "claude", kind: "answer", status: "done", text: "", steps: [], carry: { mode: "none", turns: 0, chars: 0 }, startedAt: at(n), usage: { limits: [{ window: "7d", usedPct }] }, ...(accountName ? { accountName } : {}) });
    const pair = (runs: ChatRun[]) => meetingCost(runs).targets[0].limits.map((limit) => `${limit.fromPct}→${limit.toPct}`);
    assert.deepEqual(pair([run("a", 1, 40), run("b", 2, 42)]), ["40→42"]);
    // 이 컴퓨터의 로그인(40 → 42) 뒤에 "개인" 계정(5 → 7)으로 바꿨다: 42 → 5 로 잇지 않고 그 계정의 값만 보인다.
    assert.deepEqual(pair([run("a", 1, 40), run("b", 2, 42), run("c", 3, 5, "개인"), run("d", 4, 7, "개인")]), ["5→7"]);
    // 다시 돌아오면 그때부터 새로 읽는다.
    assert.deepEqual(pair([run("a", 1, 40), run("c", 3, 5, "개인"), run("e", 5, 44)]), ["44→44"]);
  });

  it("머리줄: 묶음별로 따로 모으고, 초기화 시각이 지난 창은 남은 양을 따질 때 보지 않는다", () => {
    const at = (n: number) => new Date(Date.parse("2026-12-11T00:00:00Z") + n * 60_000).toISOString();
    const run = (id: string, startedAt: string, limits: NonNullable<ChatRun["usage"]>["limits"]): ChatRun => ({ id, conversationId: "c", turnId: "t", target: "agy", kind: "answer", status: "done", text: "", steps: [], carry: { mode: "none", turns: 0, chars: 0 }, startedAt, usage: { limits } });
    const runs = [
      run("a", at(1), [{ group: "Gemini", window: "7d", usedPct: 58, resetsAt: at(3000) }, { group: "Gemini", window: "5h", usedPct: 10, resetsAt: at(30) }]),
      run("b", at(5), [{ group: "Gemini", window: "7d", usedPct: 60, resetsAt: at(3000) }, { group: "Gemini", window: "5h", usedPct: 95, resetsAt: at(30) }, { group: "Claude · GPT", window: "5h", usedPct: 20 }]),
    ];
    const cost = meetingCost(runs, undefined, Date.parse(at(10)));
    assert.deepEqual(cost.targets[0].limits.map((limit) => `${limit.group}/${limit.window}:${limit.fromPct}→${limit.toPct}${limit.expired ? " 지남" : ""}`), ["Gemini/7d:58→60", "Gemini/5h:10→95", "Claude · GPT/5h:20→20"]);
    assert.deepEqual(cost.targets[0].tight, { group: "Gemini", window: "5h", remainingPct: 5, dropPct: 85, measured: true, turnsLeft: 0 });
    // 5시간 창의 초기화 시각이 지난 뒤: 그 값은 "지남"이고, 가장 빠듯한 창은 남은 창들에서 고른다.
    const later = meetingCost(runs, undefined, Date.parse(at(31)));
    assert.deepEqual(later.targets[0].limits.map((limit) => `${limit.group}/${limit.window}${limit.expired ? " 지남" : ""}`), ["Gemini/7d", "Gemini/5h 지남", "Claude · GPT/5h"]);
    assert.equal(later.targets[0].tight?.window, "7d");
    assert.equal(later.targets[0].tight?.remainingPct, 40);
    // 모두 지났으면 남은 양을 말하지 않는다.
    const all = meetingCost([run("a", at(1), [{ window: "5h", usedPct: 10, resetsAt: at(2) }])], undefined, Date.parse(at(10)));
    assert.equal(all.targets[0].tight, undefined);
    // 지금 시각을 주지 않으면 지난 것으로 치지 않는다(옛 동작).
    assert.equal(meetingCost(runs).targets[0].limits.some((limit) => limit.expired), false);
  });
});

const FAKE_TOOL = `#!/bin/sh
dir=$(dirname "$0"); tool=$(basename "$0")
case "$tool $*" in
  "claude auth status") echo '{"loggedIn":true,"email":"someone@example.invalid"}'; exit 0;;
  "codex login status") echo "Logged in using ChatGPT" >&2; exit 0;;
  "agy login --status") [ "$(cat "$dir/state-agy" 2>/dev/null)" = out ] && exit 1; echo "Signed in as someone@example.invalid"; exit 0;;
  "agy usage --json")
    echo call >> "$dir/usage-calls"
    sleep "$(cat "$dir/usage-delay" 2>/dev/null || echo 0)"
    [ -f "$dir/usage.json" ] || { echo "no usage for someone@example.invalid" >&2; exit 2; }
    cat "$dir/usage.json"; exit 0;;
esac
exit 64
`;

describe("남은 한도 — 저장과 설정 화면의 값(가짜 도구)", () => {
  const saved = { ...process.env };
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mmc-quota-"));
  const bin = path.join(root, "bin");
  let caseNo = 0;
  let db: typeof import("../src/lib/chat/db.ts");
  let quota: typeof import("../src/lib/chat/toolQuota.ts");
  let login: typeof import("../src/lib/chat/toolLogin.ts");
  const calls = () => (fs.existsSync(path.join(bin, "usage-calls")) ? fs.readFileSync(path.join(bin, "usage-calls"), "utf8").trim().split("\n").length : 0);
  const far = new Date(Date.now() + 3 * 3_600_000).toISOString();
  const usageNow = (left: number) => JSON.stringify({ command: { data: { description: "someone@example.invalid", groups: [{ name: "Gemini Models", description: "Models within this group: Gemini 4 Neon", buckets: [{ window: "5h", remaining_fraction: left, reset_time: far }, { window: "weekly", remaining_fraction: 1 }] }] } } });

  before(async () => {
    fs.mkdirSync(bin, { recursive: true });
    for (const tool of ["claude", "codex", "agy"]) {
      fs.writeFileSync(path.join(bin, tool), FAKE_TOOL, { mode: 0o755 });
      process.env[`MMC_${tool.toUpperCase()}_BIN`] = path.join(bin, tool);
    }
    process.env.MMC_HOME = path.join(root, "home");
    db = await import("../src/lib/chat/db.ts");
    quota = await import("../src/lib/chat/toolQuota.ts");
    login = await import("../src/lib/chat/toolLogin.ts");
  });

  beforeEach(async () => {
    await login.resetLoginState();
    db.closeChatDb();
    caseNo += 1;
    process.env.MMC_DB = path.join(root, `case-${caseNo}.sqlite3`);
    for (const name of fs.readdirSync(bin)) if (!["claude", "codex", "agy"].includes(name)) fs.rmSync(path.join(bin, name));
  });

  after(async () => {
    await login.resetLoginState();
    db.closeChatDb();
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("창마다 마지막 값 하나와 그 시각을 남긴다. 초기화 시각이 지난 창은 돌려주지 않는다", () => {
    const now = Date.parse("2026-12-11T02:00:00Z");
    assert.equal(quota.quotaOf("claude", "", now), undefined, "근거가 없으면 비어 있다");
    db.tx((d) => db.saveToolQuota(d, "claude", "", [{ window: "5h", usedPct: 68, resetsAt: "2026-12-11T03:00:00.000Z" }, { window: "7d", usedPct: 39, resetsAt: "2026-12-14T00:00:00.000Z" }], "2026-12-11T01:00:00.000Z"));
    db.tx((d) => db.saveToolQuota(d, "claude", "", [{ window: "7d", usedPct: 41.26, resetsAt: "2026-12-14T00:00:00.000Z" }, { window: "5h", usedPct: Number.NaN }], "2026-12-11T01:30:00.000Z"));
    assert.deepEqual(quota.quotaOf("claude", "", now), { at: "2026-12-11T01:30:00.000Z", windows: [
      { window: "5h", remainingPct: 32, resetsAt: "2026-12-11T03:00:00.000Z" },
      { window: "7d", remainingPct: 58.7, resetsAt: "2026-12-14T00:00:00.000Z" },
    ] });
    // 5시간 창의 초기화 시각이 지나면 그 칸은 사라지고, 읽은 시각도 남은 칸의 것이 된다.
    assert.deepEqual(quota.quotaOf("claude", "", Date.parse("2026-12-11T03:00:01Z"))?.windows.map((item) => item.window), ["7d"]);
    assert.equal(quota.quotaOf("claude", "", Date.parse("2026-12-14T00:00:01Z")), undefined);
    // 도구·계정마다 따로다.
    assert.equal(quota.quotaOf("codex", "", now), undefined);
    assert.equal(quota.quotaOf("claude", "work", now), undefined);
    db.tx((d) => db.deleteToolQuota(d, "claude", ""));
    assert.equal(quota.quotaOf("claude", "", now), undefined);
  });

  it("Agy: 한 번 물은 값을 잠깐 다시 쓰고, 같은 때의 요청은 한 번만 실행한다. 읽지 못하면 옛 값을 그대로 둔다", async () => {
    let runs = 0;
    const run = async () => { runs += 1; await new Promise((resolve) => setTimeout(resolve, 20)); return usageNow(0.25); };
    const [a, b] = await Promise.all([quota.readAgyQuota(run), quota.readAgyQuota(run)]);
    assert.equal(runs, 1);
    assert.deepEqual(a, b);
    await quota.readAgyQuota(run);
    assert.equal(runs, 1, "조금 전에 읽은 값을 쓴다");
    await quota.readAgyQuota(run, { fresh: true });
    assert.equal(runs, 2);
    const stored = quota.quotaOf("agy")!;
    assert.deepEqual(stored.windows, [{ group: "Gemini", window: "5h", remainingPct: 25, resetsAt: far }, { group: "Gemini", window: "7d", remainingPct: 100 }]);
    // 실패: null 을 돌려주고 저장해 둔 값은 지우지 않는다.
    assert.equal(await quota.readAgyQuota(async () => { throw new Error("someone@example.invalid"); }, { fresh: true }), null);
    assert.equal(await quota.readAgyQuota(async () => "not json", { fresh: true }), null);
    assert.deepEqual(quota.quotaOf("agy")?.windows, stored.windows);
    // 새로 읽으면 옛 칸을 모두 바꾼다(없어진 묶음이 남지 않는다).
    await quota.readAgyQuota(async () => JSON.stringify({ command: { data: { groups: [{ name: "Other Models", buckets: [{ window: "5h", remaining_fraction: 0.5 }] }] } } }), { fresh: true });
    assert.deepEqual(quota.quotaOf("agy")?.windows, [{ group: "Other", window: "5h", remainingPct: 50 }]);
  });

  it("설정 화면의 값: 로그인된 Agy 에만 묻고, 응답에 계정 정보가 없다. 로그인이 안 됐으면 묻지도 보이지도 않는다", async () => {
    fs.writeFileSync(path.join(bin, "usage.json"), usageNow(0.87));
    db.tx((d) => db.saveToolQuota(d, "codex", "", [{ window: "7d", usedPct: 61, resetsAt: far }], new Date().toISOString()));
    const view = await login.loginView({ local: true, fresh: true });
    const of = (id: string) => view.tools.find((tool) => tool.id === id)!;
    assert.deepEqual(of("agy").quota?.windows, [{ group: "Gemini", window: "5h", remainingPct: 87, resetsAt: far }, { group: "Gemini", window: "7d", remainingPct: 100 }]);
    assert.deepEqual(of("codex").quota?.windows, [{ window: "7d", remainingPct: 39, resetsAt: far }]);
    assert.equal(of("claude").quota, undefined, "실행한 적이 없는 도구는 비어 있다");
    assert.equal(/@|someone|example|ChatGPT/.test(JSON.stringify(view)), false);
    assert.equal(calls(), 1);

    // 로그아웃 상태: 저장해 둔 값이 있어도 보이지 않고, 도구에 묻지 않는다.
    fs.writeFileSync(path.join(bin, "state-agy"), "out");
    const out = (await login.loginView({ local: true, fresh: true })).tools.find((tool) => tool.id === "agy")!;
    assert.deepEqual(out, { id: "agy", state: "out", accounts: [{ id: "", selected: true, state: "out" }], canAddAccount: false });
    assert.equal(calls(), 1);
  });

  it("도구가 늦게 답하면 기다리지 않고 '읽는 중'을 돌려준 뒤, 다음에 물을 때 값을 준다. 답하지 못하면 비워 둔다", async () => {
    fs.writeFileSync(path.join(bin, "usage.json"), usageNow(0.5));
    fs.writeFileSync(path.join(bin, "usage-delay"), "1");
    const agy = async (fresh = false) => (await login.loginView({ local: true, fresh })).tools.find((tool) => tool.id === "agy")!;
    const started = Date.now();
    assert.deepEqual(await agy(true), { id: "agy", state: "in", quotaPending: true, accounts: [{ id: "", selected: true, state: "in", quotaPending: true }], canAddAccount: false });
    assert.ok(Date.now() - started < 900, "한도 읽기를 끝까지 기다리지 않는다");
    for (let i = 0; i < 100 && (await agy()).quotaPending; i += 1) await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual((await agy()).quota?.windows[0], { group: "Gemini", window: "5h", remainingPct: 50, resetsAt: far });
    assert.equal(calls(), 1, "기다리는 동안 다시 실행하지 않는다");

    // 실패: 값이 없고 읽는 중도 아니다(지어내지 않는다).
    await login.resetLoginState();
    db.tx((d) => db.deleteToolQuota(d, "agy", ""));
    fs.rmSync(path.join(bin, "usage.json"));
    fs.writeFileSync(path.join(bin, "usage-delay"), "0");
    assert.deepEqual(await agy(true), { id: "agy", state: "in", accounts: [{ id: "", selected: true, state: "in" }], canAddAccount: false });
  });
});
