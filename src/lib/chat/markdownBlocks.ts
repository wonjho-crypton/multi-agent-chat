/**
 * 답 본문의 마크다운을 줄 단위로 읽어 덩어리(제목·목록·표·코드·문단)로 나눈다. 그리는 일은 화면 쪽(Markdown.tsx)이 한다.
 * 받는 것: 제목(#~###), 가로줄, 목록(-, *, + 와 번호 `1.` `1)` — 들여쓴 하위 목록 포함), 표, 코드 블록(```), 문단.
 * 목록은 앞에 빈 줄이 없어도 시작한다(문단 바로 다음 줄의 `1. …`, 항목 바로 다음 줄의 들여쓴 `- …`).
 */

export interface MdListItem {
  text: string;
  /** 이 항목 아래에 들여쓴 목록. */
  children: MdList[];
}

export interface MdList {
  ordered: boolean;
  /** 번호 목록의 첫 번호(원문의 숫자 그대로). */
  start?: number;
  items: MdListItem[];
}

export type MdBlock =
  | { type: "heading"; level: 1 | 2 | 3; text: string }
  | { type: "hr" }
  | { type: "list"; list: MdList }
  /** 첫 줄이 머리 줄이다. 구분 줄(|---|)은 들어 있지 않다. */
  | { type: "table"; rows: string[][] }
  | { type: "code"; text: string }
  | { type: "blank" }
  | { type: "paragraph"; text: string };

export function isCodeFence(line: string): boolean {
  return /^\s*```[A-Za-z0-9_+-]*\s*$/.test(line);
}

/** 표 한 줄을 칸으로 나눈다. `\|` 는 글자로 두고, 끝의 | 가 없어도 받는다. */
export function markdownTableCells(line: string): string[] {
  let body = line.trim();
  if (body.startsWith("|")) body = body.slice(1);
  if (body.endsWith("|") && !body.endsWith("\\|")) body = body.slice(0, -1);
  const cells: string[] = [];
  let current = "";
  for (let i = 0; i < body.length; i++) {
    if (body[i] === "\\" && body[i + 1] === "|") { current += "|"; i++; }
    else if (body[i] === "|") { cells.push(current.trim()); current = ""; }
    else current += body[i];
  }
  cells.push(current.trim());
  return cells;
}

/** 줄 앞의 들여쓰기 너비(탭은 4칸). */
function indentOf(line: string): number {
  let width = 0;
  for (const char of line) {
    if (char === " ") width += 1;
    else if (char === "\t") width += 4;
    else break;
  }
  return width;
}

export interface MdListMarker {
  indent: number;
  ordered: boolean;
  /** 번호 목록이면 그 줄의 숫자. */
  number?: number;
  text: string;
}

/**
 * 목록 항목 줄이면 그 표시를 읽는다. 글머리표는 `-`·`*`·`+` 뒤에 공백, 번호는 숫자(세 자리까지) 뒤에 `.` 이나 `)` 와 공백.
 * `**굵게**` 로 시작하는 줄, `2026. 12.` 같은 날짜는 항목이 아니다.
 */
export function listMarker(line: string): MdListMarker | null {
  const bullet = /^([ \t]*)[-*+][ \t]+(.*)$/.exec(line);
  if (bullet) return { indent: indentOf(bullet[1]), ordered: false, text: bullet[2].trim() };
  const numbered = /^([ \t]*)(\d{1,3})[.)][ \t]+(\S.*)$/.exec(line);
  if (numbered) return { indent: indentOf(numbered[1]), ordered: true, number: Number(numbered[2]), text: numbered[3].trim() };
  return null;
}

interface OpenList {
  indent: number;
  list: MdList;
}

export function parseMarkdownBlocks(md: string): MdBlock[] {
  const blocks: MdBlock[] = [];
  /** 열려 있는 목록. 0번이 맨 바깥이고 뒤로 갈수록 깊다. */
  let lists: OpenList[] = [];
  let table: string[][] = [];
  let code: string[] = [];
  let inCode = false;

  const closeLists = () => {
    lists = [];
  };
  const flushTable = () => {
    if (table.length === 0) return;
    blocks.push({ type: "table", rows: table });
    table = [];
  };
  const flushCode = () => {
    if (code.length > 0) blocks.push({ type: "code", text: code.join("\n") });
    code = [];
    inCode = false;
  };
  const newList = (marker: MdListMarker): OpenList => ({
    indent: marker.indent,
    list: { ordered: marker.ordered, ...(marker.ordered ? { start: marker.number } : {}), items: [] },
  });
  const addItem = (marker: MdListMarker) => {
    // 이 줄보다 깊이 들여쓴 목록은 끝났다.
    while (lists.length > 0 && lists[lists.length - 1].indent > marker.indent) lists.pop();
    let top: OpenList | undefined = lists[lists.length - 1];
    if (top && top.indent === marker.indent && top.list.ordered !== marker.ordered) {
      // 같은 깊이에서 글머리표와 번호가 바뀌면 새 목록이다.
      lists.pop();
      top = undefined;
    }
    if (!top) {
      const parent = lists[lists.length - 1];
      const parentItem = parent?.list.items[parent.list.items.length - 1];
      const open = newList(marker);
      if (parentItem) parentItem.children.push(open.list);
      else blocks.push({ type: "list", list: open.list });
      lists.push(open);
      top = open;
    } else if (top.indent < marker.indent) {
      // 앞 항목보다 들여썼다 — 그 항목의 하위 목록.
      const open = newList(marker);
      top.list.items[top.list.items.length - 1].children.push(open.list);
      lists.push(open);
      top = open;
    }
    top.list.items.push({ text: marker.text, children: [] });
  };

  for (const line of md.split("\n")) {
    if (inCode) {
      if (isCodeFence(line)) flushCode();
      else code.push(line);
      continue;
    }
    if (isCodeFence(line)) {
      closeLists();
      flushTable();
      inCode = true;
      continue;
    }
    const heading = /^(#{1,3}) (.*)$/.exec(line);
    if (heading) {
      closeLists();
      flushTable();
      blocks.push({ type: "heading", level: heading[1].length as 1 | 2 | 3, text: heading[2] });
      continue;
    }
    if (/^(?:-{3,}|\*{3,}|_{3,})$/.test(line.trim())) {
      closeLists();
      flushTable();
      blocks.push({ type: "hr" });
      continue;
    }
    const marker = listMarker(line);
    if (marker) {
      flushTable();
      addItem(marker);
      continue;
    }
    if (line.trimStart().startsWith("|")) {
      closeLists();
      if (!/^\|[-:|\s]+\|$/.test(line.trim())) table.push(markdownTableCells(line));
      continue;
    }
    if (line.trim() === "") {
      closeLists();
      flushTable();
      blocks.push({ type: "blank" });
      continue;
    }
    // 항목 아래에 들여써 이어 쓴 줄은 그 항목의 글에 붙인다.
    const indent = indentOf(line);
    if (lists.length > 0 && indent > lists[0].indent) {
      while (lists.length > 1 && lists[lists.length - 1].indent >= indent) lists.pop();
      const items = lists[lists.length - 1].list.items;
      const last = items[items.length - 1];
      last.text = last.text ? `${last.text} ${line.trim()}` : line.trim();
      continue;
    }
    closeLists();
    flushTable();
    blocks.push({ type: "paragraph", text: line });
  }
  flushTable();
  flushCode();
  return blocks;
}
