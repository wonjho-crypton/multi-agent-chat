import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parseClaudeReset, parseClaudeUsage, parseCodexRateLimits } from "../src/lib/chat/toolQuota.ts";

/**
 * Claude Code `claude -p /usage` 의 글과 Codex app-server `account/rateLimits/read` 의 답 읽기.
 * 모양은 2026-12-12 실제 출력과 같고, 숫자·시각은 지어낸 값이다. 실제 도구는 부르지 않는다.
 */
const NOW = Date.parse("2026-12-11T23:00:00Z"); // 서울 12월 12일 08:00

describe("남은 한도 — Claude Code /usage 글", () => {
  const text = [
    "You are currently using your subscription to power your Claude Code usage",
    "",
    "Current session: 18% used · resets Dec 12 at 9:09am (Asia/Seoul)",
    "Current week (all models): 75% used · resets Dec 14 at 5pm (Asia/Seoul)",
    "Current week (Fable): 94% used · resets Dec 14 at 4:59pm (Asia/Seoul)",
    "",
    "What's contributing to your usage?",
    "  82%  Start fresh when you switch tasks · run /clear",
  ].join("\n");
  it("세션은 5시간 창, 주간은 7일 창, 모델별 주간은 그 모델 이름의 묶음. 아래 설명 줄의 %는 읽지 않는다", () => {
    assert.deepEqual(parseClaudeUsage(text, NOW), [
      { window: "5h", usedPct: 18, resetsAt: "2026-12-12T00:09:00.000Z" },
      { window: "7d", usedPct: 75, resetsAt: "2026-12-14T08:00:00.000Z" },
      { group: "Fable", window: "7d", usedPct: 94, resetsAt: "2026-12-14T07:59:00.000Z" },
    ]);
  });
  it("시각만 적힌 초기화는 다음에 오는 그 시각, 지난 날짜는 다음 해. 읽지 못하면 시각 없이", () => {
    assert.equal(parseClaudeReset("7am (Asia/Seoul)", NOW), "2026-12-12T22:00:00.000Z");
    assert.equal(parseClaudeReset("Jan 2 at 1am (UTC)", NOW), "2027-01-02T01:00:00.000Z");
    assert.equal(parseClaudeReset("soon", NOW), undefined);
    assert.deepEqual(parseClaudeUsage("Current session: 3% used", NOW), [{ window: "5h", usedPct: 3 }]);
    assert.deepEqual(parseClaudeUsage("로그인이 필요합니다", NOW), []);
  });
});

describe("남은 한도 — Codex app-server 한도 읽기", () => {
  it("primary·secondary 창을 읽고 초기화 시각(초)을 ISO 로 바꾼다. 없는 창은 넣지 않는다", () => {
    const raw = JSON.stringify({ rateLimits: { primary: { usedPercent: 5, windowDurationMins: 10080, resetsAt: 1797503669 }, secondary: null, planType: "plus" } });
    assert.deepEqual(parseCodexRateLimits(raw), [{ window: "7d", usedPct: 5, resetsAt: new Date(1797503669 * 1000).toISOString() }]);
    const both = JSON.stringify({ rateLimits: { primary: { usedPercent: 40, windowDurationMins: 300 }, secondary: { usedPercent: 10, windowDurationMins: 10080 } } });
    assert.deepEqual(parseCodexRateLimits(both).map((l) => l.window), ["5h", "7d"]);
    assert.deepEqual(parseCodexRateLimits("null"), []);
    assert.deepEqual(parseCodexRateLimits("not json"), []);
  });
});
