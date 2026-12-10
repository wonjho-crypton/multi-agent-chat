import assert from "node:assert/strict";
import test from "node:test";

import { listMarker, markdownTableCells, parseMarkdownBlocks, type MdBlock, type MdList } from "../src/lib/chat/markdownBlocks.ts";

/** 목록을 "글 [하위…]" 모양으로 줄여 비교하기 쉽게 한다. */
function shape(list: MdList): unknown {
  return {
    kind: list.ordered ? `ol${list.start ?? ""}` : "ul",
    items: list.items.map((item) => (item.children.length ? [item.text, ...item.children.map(shape)] : item.text)),
  };
}

function lists(blocks: MdBlock[]): unknown[] {
  return blocks.flatMap((block) => (block.type === "list" ? [shape(block.list)] : []));
}

test("목록 표시: 글머리표·번호만 항목으로 읽는다", () => {
  assert.deepEqual(listMarker("- 가"), { indent: 0, ordered: false, text: "가" });
  assert.deepEqual(listMarker("  * 나"), { indent: 2, ordered: false, text: "나" });
  assert.deepEqual(listMarker("\t+ 다"), { indent: 4, ordered: false, text: "다" });
  assert.deepEqual(listMarker("1. 라"), { indent: 0, ordered: true, number: 1, text: "라" });
  assert.deepEqual(listMarker("   12) 마"), { indent: 3, ordered: true, number: 12, text: "마" });
  assert.equal(listMarker("**굵게** 로 시작하는 줄"), null);
  assert.equal(listMarker("-붙여 쓴 줄"), null);
  assert.equal(listMarker("2026. 12. 10. 회의"), null, "네 자리 숫자는 번호가 아니다");
  assert.equal(listMarker("1.5배 빨라졌다"), null);
  assert.equal(listMarker("3."), null);
});

test("항목 바로 다음 줄의 들여쓴 목록은 하위 목록이 된다(빈 줄 없이)", () => {
  const md = [
    "### 남은 이견",
    "- 대안 메뉴는 하나로 모이지 않았습니다.",
    "  - Claude Code: 중식. 큰 테이블이 흔합니다.",
    "  - Codex: 비빔밥. 재료를 뺄 수 있는지 확인해야 합니다.",
    "  - Agy: 일식 덮밥.",
    "- 백반집의 메뉴 선택 폭도 다르게 봤습니다.",
  ].join("\n");
  const blocks = parseMarkdownBlocks(md);
  assert.deepEqual(blocks.map((b) => b.type), ["heading", "list"]);
  assert.deepEqual(lists(blocks), [
    {
      kind: "ul",
      items: [
        ["대안 메뉴는 하나로 모이지 않았습니다.", { kind: "ul", items: ["Claude Code: 중식. 큰 테이블이 흔합니다.", "Codex: 비빔밥. 재료를 뺄 수 있는지 확인해야 합니다.", "Agy: 일식 덮밥."] }],
        "백반집의 메뉴 선택 폭도 다르게 봤습니다.",
      ],
    },
  ]);
  // 글자 그대로("- Claude Code: …") 남는 문단이 없다.
  assert.equal(blocks.some((b) => b.type === "paragraph"), false);
});

test("문단 바로 다음 줄의 번호 줄은 번호 목록이 된다(빈 줄 없이)", () => {
  const md = ["### 다음에 할 일", "담당자는 회의에서 정하지 않았습니다.", "1. 팀원에게 알레르기를 묻습니다.", "2. 백반집에 전화합니다.", "3. 11시 30분쯤 출발합니다.", "4. 안 되면 대안으로 바꿉니다."].join("\n");
  const blocks = parseMarkdownBlocks(md);
  assert.deepEqual(blocks.map((b) => b.type), ["heading", "paragraph", "list"]);
  assert.deepEqual(lists(blocks), [{ kind: "ol1", items: ["팀원에게 알레르기를 묻습니다.", "백반집에 전화합니다.", "11시 30분쯤 출발합니다.", "안 되면 대안으로 바꿉니다."] }]);
});

test("목록: 깊이·종류가 바뀌는 자리, 이어 쓴 줄, 빈 줄 뒤의 번호", () => {
  // 번호 항목 아래 글머리표, 다시 바깥 번호로.
  assert.deepEqual(lists(parseMarkdownBlocks("1. 가\n   - 가-1\n     - 가-1-1\n   - 가-2\n2. 나")), [
    { kind: "ol1", items: [["가", { kind: "ul", items: [["가-1", { kind: "ul", items: ["가-1-1"] }], "가-2"] }], "나"] },
  ]);
  // 같은 깊이에서 글머리표 → 번호는 새 목록.
  assert.deepEqual(lists(parseMarkdownBlocks("- 가\n- 나\n1. 하나\n2. 둘")), [{ kind: "ul", items: ["가", "나"] }, { kind: "ol1", items: ["하나", "둘"] }]);
  // 하위에서 종류가 바뀌면 같은 항목 아래에 목록이 둘.
  assert.deepEqual(lists(parseMarkdownBlocks("- 가\n  - 점\n  1. 번호")), [{ kind: "ul", items: [["가", { kind: "ul", items: ["점"] }, { kind: "ol1", items: ["번호"] }]] }]);
  // 들여써 이어 쓴 줄은 그 항목의 글에 붙는다. 들여쓰지 않은 줄은 문단이고 목록을 끝낸다.
  const cont = parseMarkdownBlocks("- 첫 줄\n  이어 쓴 줄\n- 둘째\n문단\n- 셋째");
  assert.deepEqual(cont.map((b) => b.type), ["list", "paragraph", "list"]);
  assert.deepEqual(lists(cont), [{ kind: "ul", items: ["첫 줄 이어 쓴 줄", "둘째"] }, { kind: "ul", items: ["셋째"] }]);
  // 빈 줄로 띄운 번호 항목은 따로 그려지지만 원문의 번호를 지킨다.
  assert.deepEqual(lists(parseMarkdownBlocks("1. 하나\n\n2. 둘\n\n3. 셋")), [{ kind: "ol1", items: ["하나"] }, { kind: "ol2", items: ["둘"] }, { kind: "ol3", items: ["셋"] }]);
  // 앞 항목 없이 들여쓴 항목은 바깥 목록으로 그린다(글자 그대로 남기지 않는다).
  assert.deepEqual(lists(parseMarkdownBlocks("문단\n  - 들여쓴 항목")), [{ kind: "ul", items: ["들여쓴 항목"] }]);
});

test("목록이 아닌 것: 굵게 시작하는 줄, 가로줄, 코드 블록 안의 줄", () => {
  assert.deepEqual(parseMarkdownBlocks("**결론** 한식 백반\n---\n```\n- 코드 안\n1. 그대로\n```"), [
    { type: "paragraph", text: "**결론** 한식 백반" },
    { type: "hr" },
    { type: "code", text: "- 코드 안\n1. 그대로" },
  ]);
});

test("제목·표·빈 줄·끝나지 않은 코드 블록은 전과 같이 나뉜다", () => {
  const md = ["# 제목", "", "| 이름 | 값 |", "|---|---|", "| 가 | 1 \\| 2 |", "- 항목", "| 다음 | 표 |", "끝 문단", "```ts", "const a = 1;"].join("\n");
  assert.deepEqual(parseMarkdownBlocks(md), [
    { type: "heading", level: 1, text: "제목" },
    { type: "blank" },
    { type: "table", rows: [["이름", "값"], ["가", "1 | 2"]] },
    { type: "list", list: { ordered: false, items: [{ text: "항목", children: [] }] } },
    { type: "table", rows: [["다음", "표"]] },
    { type: "paragraph", text: "끝 문단" },
    { type: "code", text: "const a = 1;" },
  ]);
  assert.deepEqual(markdownTableCells("| a | b \\| c |"), ["a", "b | c"]);
});
