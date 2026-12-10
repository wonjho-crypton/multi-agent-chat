import fs from "node:fs";
import path from "node:path";
import { CHAT_LIMITS, CHAT_TEXT_EXTENSIONS, type ChatAttachment, type ChatRunDelivery } from "./types.ts";
import { MESSAGES, t } from "./i18n/index.ts";

/**
 * 모델 서비스(글만 받는 서버)에 붙인 자료를 전하는 방법.
 * 글로 읽히는 파일은 내용을 요청문에 붙이고, 사진과 그 밖의 파일은 전하지 못했다고 적는다.
 * 한도를 넘는 내용은 앞부분만 싣고 그 자리에 잘랐다고 적는다 — 읽지 않은 것을 읽은 것처럼 답하게 두지 않는다.
 */

export interface ServiceMaterial {
  attachment: Pick<ChatAttachment, "id" | "name" | "kind">;
  /** 저장된 파일의 경로. 파일이 없으면 null. */
  path: string | null;
}

export interface ServiceMaterials {
  /** 요청문에 붙일 묶음. 붙인 자료가 없으면 빈 글. */
  block: string;
  /** 자료 하나를 가리키는 한 줄(질문 글 아래에 넣는다). */
  lineOf: (attachment: Pick<ChatAttachment, "id" | "name">) => string;
  /** 그대로 전하지 못한 것이 있을 때만. */
  delivery?: ChatRunDelivery;
}

/** 붙인 자료 묶음의 머리말(한국어). 요청문에는 지금 언어의 것(prompt.materials.header)을 쓴다. */
export const SERVICE_MATERIALS_HEADER = MESSAGES.ko["prompt.materials.header"];

type State = "full" | "cut" | "none";

/** 글 파일이면 내용을, 아니면 null. 확장자가 글 형식이어도 UTF-8 로 읽히지 않으면(또는 NUL 이 있으면) 글이 아니다. */
export function readTextFile(file: string, name: string): string | null {
  if (!CHAT_TEXT_EXTENSIONS.includes(path.extname(name).toLowerCase())) return null;
  let bytes: Buffer;
  try {
    bytes = fs.readFileSync(file);
  } catch {
    return null;
  }
  if (bytes.includes(0)) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes).replace(/^﻿/, "").replace(/\r\n/g, "\n");
  } catch {
    return null;
  }
}

/**
 * items 는 먼저 실을 순서(이번 질문의 자료가 앞)다. 합계 한도가 차면 뒤의 파일은 싣지 못한다.
 */
export function buildServiceMaterials(
  items: readonly ServiceMaterial[],
  limits: { fileChars: number; totalChars: number } = { fileChars: CHAT_LIMITS.serviceFileChars, totalChars: CHAT_LIMITS.serviceFilesTotalChars },
): ServiceMaterials {
  const states = new Map<string, State>();
  const parts: string[] = [];
  const undelivered: string[] = [];
  const truncated: string[] = [];
  let room = limits.totalChars;
  const count = (n: number) => n.toLocaleString("en-US");
  for (const item of items) {
    const { id, name, kind } = item.attachment;
    if (states.has(id)) continue;
    const text = kind === "file" && item.path ? readTextFile(item.path, name) : null;
    const take = text === null ? 0 : Math.min(text.length, limits.fileChars, room);
    if (text === null || (text.length > 0 && take <= 0)) {
      states.set(id, "none");
      undelivered.push(name);
      continue;
    }
    room -= take;
    if (take < text.length) {
      states.set(id, "cut");
      truncated.push(name);
      parts.push(t("prompt.materials.fileCut", { name, total: count(text.length), taken: count(take), text: text.slice(0, take) }));
    } else {
      states.set(id, "full");
      parts.push(t("prompt.materials.file", { name, text }));
    }
  }
  const blocks: string[] = [];
  if (parts.length) blocks.push(`${t("prompt.materials.intro")}\n\n${parts.join("\n\n")}`);
  if (undelivered.length) blocks.push(t("prompt.materials.undelivered", { names: undelivered.join(", ") }));
  const delivery: ChatRunDelivery = { ...(undelivered.length ? { undelivered } : {}), ...(truncated.length ? { truncated } : {}) };
  return {
    block: blocks.length ? `${t("prompt.materials.header")}\n${blocks.join("\n\n")}` : "",
    lineOf: (attachment) => {
      const state = states.get(attachment.id);
      if (state === "full") return t("prompt.attach.full", { name: attachment.name, header: t("prompt.materials.header") });
      if (state === "cut") return t("prompt.attach.cut", { name: attachment.name, header: t("prompt.materials.header") });
      return t("prompt.attach.undelivered", { name: attachment.name });
    },
    ...(undelivered.length || truncated.length ? { delivery } : {}),
  };
}
