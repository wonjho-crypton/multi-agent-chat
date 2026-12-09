"use client";

import { Fragment, useState, type ReactNode } from "react";

/**
 * 답 본문을 그리는 작은 마크다운: 제목(#~###), 목록(-, *), 표, 코드 블록(```), 굵게(**), 링크.
 * HTML 은 해석하지 않는다(글자로 보인다). 링크는 http/https 만 건다.
 */

const LINK_CLASS =
  "break-words font-medium underline underline-offset-2 transition-opacity duration-150 [overflow-wrap:anywhere] hover:opacity-80 active:opacity-60 focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--chat-focus)]";

function safeHttpUrl(value: string): string | null {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
}

function isCodeFence(line: string): boolean {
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

function parseInline(text: string): ReactNode {
  if (/<br\s*\/?\s*>/i.test(text)) {
    return text.split(/<br\s*\/?\s*>/i).map((part, i) => <Fragment key={i}>{i > 0 && <br />}{parseInline(part)}</Fragment>);
  }
  const nodes: ReactNode[] = [];
  const pattern = /\*\*(.+?)\*\*|\[([^\]]+)\]\(([^)]+)\)|(https?:\/\/[^\s<>()\[\]]+)/gi;
  let last = 0;
  let k = 0;
  let m: RegExpExecArray | null;
  while ((m = pattern.exec(text)) !== null) {
    if (m.index > last) nodes.push(text.slice(last, m.index));
    if (m[1] !== undefined) {
      nodes.push(<strong key={`b${k++}`} className="font-semibold" style={{ color: "var(--chat-text)" }}>{m[1]}</strong>);
    } else if (m[2] !== undefined) {
      const href = safeHttpUrl(m[3]);
      nodes.push(href ? <a key={`a${k++}`} className={LINK_CLASS} style={{ color: "var(--chat-accent)" }} href={href} target="_blank" rel="noreferrer">{m[2]}</a> : m[2]);
    } else if (m[4] !== undefined) {
      const href = safeHttpUrl(m[4]);
      nodes.push(href ? <a key={`u${k++}`} className={LINK_CLASS} style={{ color: "var(--chat-accent)" }} href={href} target="_blank" rel="noreferrer">{m[4]}</a> : m[4]);
    }
    last = m.index + m[0].length;
  }
  if (last < text.length) nodes.push(text.slice(last));
  return nodes.length === 1 ? nodes[0] : nodes;
}

const TABLE_CONTROL =
  "min-h-11 rounded-lg border px-3 text-xs font-medium transition-opacity duration-150 hover:opacity-80 active:opacity-60 focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--chat-focus)] disabled:opacity-40";

/** 좁은 화면에서는 첫 열을 두고 나머지 열을 둘씩 넘겨 본다(표를 카드로 바꾸지 않는다). */
function MarkdownTable({ headers, rows }: { headers: ReactNode[]; rows: ReactNode[][] }) {
  const [page, setPage] = useState(0);
  const pages = Math.max(1, Math.ceil((headers.length - 1) / 2));
  const shown = [0, ...Array.from({ length: 2 }, (_, i) => 1 + page * 2 + i).filter((i) => i < headers.length)];
  const cellClass = (i: number) => `${shown.includes(i) ? "" : "hidden md:table-cell"} break-words border p-2 align-top [overflow-wrap:anywhere]`;
  return (
    <div className="my-3 min-w-0 max-w-full">
      {headers.length > 3 && (
        <div className="mb-2 flex flex-wrap items-center gap-2 md:hidden" role="group" aria-label="표 열 넘기기">
          <button type="button" className={TABLE_CONTROL} style={{ borderColor: "var(--chat-border)", color: "var(--chat-text)" }} disabled={page === 0} onClick={() => setPage((p) => p - 1)}>이전 열</button>
          <span className="text-xs" style={{ color: "var(--chat-text-secondary)" }}>{page + 1}/{pages}</span>
          <button type="button" className={TABLE_CONTROL} style={{ borderColor: "var(--chat-border)", color: "var(--chat-text)" }} disabled={page === pages - 1} onClick={() => setPage((p) => p + 1)}>다음 열</button>
        </div>
      )}
      <table className="w-full table-fixed border-collapse text-left text-xs leading-5">
        <thead>
          <tr>
            {headers.map((cell, i) => (
              <th key={i} scope="col" className={`${cellClass(i)} font-semibold`} style={{ borderColor: "var(--chat-border)", background: "var(--chat-surface-muted)", color: "var(--chat-text)" }}>{cell}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, r) => (
            <tr key={r}>
              {headers.map((_, i) => {
                const style = { borderColor: "var(--chat-border)", color: "var(--chat-text)", ...(i === 0 ? { background: "var(--chat-surface-muted)" } : {}) };
                return i === 0
                  ? <th key={i} scope="row" className={`${cellClass(i)} font-medium`} style={style}>{row[i] ?? "—"}</th>
                  : <td key={i} className={cellClass(i)} style={style}>{row[i] ?? "—"}</td>;
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function renderMarkdown(md: string): ReactNode {
  const lines = md.split("\n");
  const elements: ReactNode[] = [];
  let list: ReactNode[] = [];
  let table: string[][] = [];
  let code: string[] = [];
  let inCode = false;

  const flushList = () => {
    if (list.length === 0) return;
    elements.push(<ul key={`ul${elements.length}`} className="my-1 grid list-disc gap-1 pl-5 text-[15px] leading-[1.45]" style={{ color: "var(--chat-text)" }}>{list}</ul>);
    list = [];
  };
  const flushTable = () => {
    if (table.length === 0) return;
    const [head, ...body] = table;
    elements.push(<MarkdownTable key={`tb${elements.length}`} headers={head.map((cell) => parseInline(cell))} rows={body.map((row) => row.map((cell) => parseInline(cell)))} />);
    table = [];
  };
  const flushCode = () => {
    if (code.length > 0) {
      elements.push(
        <pre key={`pre${elements.length}`} className="my-2 min-w-0 max-w-full whitespace-pre-wrap break-words rounded-md p-3 text-xs leading-5 [overflow-wrap:anywhere]" style={{ background: "var(--chat-surface-muted)", color: "var(--chat-text-secondary)" }}>
          <code>{code.join("\n")}</code>
        </pre>,
      );
      code = [];
    }
    inCode = false;
  };

  lines.forEach((line, index) => {
    if (inCode) {
      if (isCodeFence(line)) flushCode();
      else code.push(line);
      return;
    }
    if (isCodeFence(line)) {
      flushList();
      flushTable();
      inCode = true;
      return;
    }
    const heading = /^(#{1,3}) (.*)$/.exec(line);
    if (heading) {
      flushList();
      flushTable();
      const level = heading[1].length;
      const className = level === 1 ? "mt-3 mb-1 text-base font-bold leading-6 first:mt-0" : level === 2 ? "mt-3 mb-1 text-[15px] font-bold leading-6 first:mt-0" : "mt-2 mb-1 text-sm font-semibold leading-5 first:mt-0";
      const content = parseInline(heading[2]);
      const style = { color: "var(--chat-text)" };
      elements.push(level === 1 ? <h2 key={index} className={className} style={style}>{content}</h2> : level === 2 ? <h3 key={index} className={className} style={style}>{content}</h3> : <h4 key={index} className={className} style={style}>{content}</h4>);
    } else if (/^(?:-{3,}|\*{3,}|_{3,})$/.test(line.trim())) {
      flushList();
      flushTable();
      elements.push(<hr key={index} className="my-3" style={{ borderColor: "var(--chat-border)" }} />);
    } else if (line.startsWith("- ") || line.startsWith("* ")) {
      flushTable();
      list.push(<li key={index}>{parseInline(line.slice(2))}</li>);
    } else if (line.trimStart().startsWith("|")) {
      flushList();
      if (!/^\|[-:|\s]+\|$/.test(line.trim())) table.push(markdownTableCells(line));
    } else if (line.trim() === "") {
      flushList();
      flushTable();
      elements.push(<div key={index} className="h-2" />);
    } else {
      flushList();
      flushTable();
      elements.push(<p key={index} className="text-[15px] leading-[1.45] [overflow-wrap:anywhere]" style={{ color: "var(--chat-text)" }}>{parseInline(line)}</p>);
    }
  });
  flushList();
  flushTable();
  flushCode();
  return elements;
}
