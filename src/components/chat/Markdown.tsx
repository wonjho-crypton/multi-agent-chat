"use client";

import { Fragment, useState, type ReactNode } from "react";
import { parseMarkdownBlocks, type MdList } from "@/lib/chat/markdownBlocks";
import { t } from "@/lib/chat/i18n";

/**
 * 답 본문을 그리는 작은 마크다운: 제목(#~###), 목록(-, *, +, 번호 — 들여쓴 하위 목록 포함), 표, 코드 블록(```), 굵게(**), 링크.
 * 줄을 덩어리로 나누는 일은 lib/chat/markdownBlocks.ts 가 한다. HTML 은 해석하지 않는다(글자로 보인다). 링크는 http/https 만 건다.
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
        <div className="mb-2 flex flex-wrap items-center gap-2 md:hidden" role="group" aria-label={t("table.pager")}>
          <button type="button" className={TABLE_CONTROL} style={{ borderColor: "var(--chat-border)", color: "var(--chat-text)" }} disabled={page === 0} onClick={() => setPage((p) => p - 1)}>{t("table.prev")}</button>
          <span className="text-xs" style={{ color: "var(--chat-text-secondary)" }}>{page + 1}/{pages}</span>
          <button type="button" className={TABLE_CONTROL} style={{ borderColor: "var(--chat-border)", color: "var(--chat-text)" }} disabled={page === pages - 1} onClick={() => setPage((p) => p + 1)}>{t("table.next")}</button>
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

/** 목록 하나. 하위 목록은 항목 안에 그린다(번호 목록은 원문의 첫 번호부터 센다). */
function MarkdownList({ list, nested = false }: { list: MdList; nested?: boolean }) {
  const items = list.items.map((item, i) => (
    <li key={i} className="[overflow-wrap:anywhere]">
      {parseInline(item.text)}
      {item.children.map((child, c) => <MarkdownList key={c} list={child} nested />)}
    </li>
  ));
  const className = `${nested ? "mt-1" : "my-1"} grid gap-1 pl-5 text-[15px] leading-[1.45]`;
  const style = { color: "var(--chat-text)" };
  return list.ordered
    ? <ol start={list.start} className={`${className} list-decimal`} style={style}>{items}</ol>
    : <ul className={`${className} ${nested ? "list-[circle]" : "list-disc"}`} style={style}>{items}</ul>;
}

export function renderMarkdown(md: string): ReactNode {
  return parseMarkdownBlocks(md).map((block, index) => {
    if (block.type === "heading") {
      const { level } = block;
      const className = level === 1 ? "mt-3 mb-1 text-base font-bold leading-6 first:mt-0" : level === 2 ? "mt-3 mb-1 text-[15px] font-bold leading-6 first:mt-0" : "mt-2 mb-1 text-sm font-semibold leading-5 first:mt-0";
      const content = parseInline(block.text);
      const style = { color: "var(--chat-text)" };
      return level === 1 ? <h2 key={index} className={className} style={style}>{content}</h2> : level === 2 ? <h3 key={index} className={className} style={style}>{content}</h3> : <h4 key={index} className={className} style={style}>{content}</h4>;
    }
    if (block.type === "hr") return <hr key={index} className="my-3" style={{ borderColor: "var(--chat-border)" }} />;
    if (block.type === "list") return <MarkdownList key={index} list={block.list} />;
    if (block.type === "table") {
      const [head, ...body] = block.rows;
      return <MarkdownTable key={index} headers={head.map((cell) => parseInline(cell))} rows={body.map((row) => row.map((cell) => parseInline(cell)))} />;
    }
    if (block.type === "code") {
      return (
        <pre key={index} className="my-2 min-w-0 max-w-full whitespace-pre-wrap break-words rounded-md p-3 text-xs leading-5 [overflow-wrap:anywhere]" style={{ background: "var(--chat-surface-muted)", color: "var(--chat-text-secondary)" }}>
          <code>{block.text}</code>
        </pre>
      );
    }
    if (block.type === "blank") return <div key={index} className="h-2" />;
    return <p key={index} className="text-[15px] leading-[1.45] [overflow-wrap:anywhere]" style={{ color: "var(--chat-text)" }}>{parseInline(block.text)}</p>;
  });
}
