import { MESSAGES, currentLanguage, tIn, type Lang } from "./i18n/index.ts";
import { CHAT_LIMITS, targetLabel, type ChatCarryInfo, type ChatRunKind, type ChatRunStatus, type ChatTargetId } from "./types.ts";

/**
 * 앞 대화 붙이기.
 * 순수 함수 + 요약기 주입. 파일·DB 접근 없음.
 *
 * 대상 T 가 "본 것" = T 의 run 이 있는 turn 의 질문 + T 자신의 run + T 의 run 들에 기록된 carried ids.
 * 못 본 것(이번 turn 이전 질문, 다른 대상의 done 답)을 순서대로 모아 현재 질문 앞에 붙인다.
 */

export interface CarryTurn {
  id: string;
  seq: number;
  text: string;
}

export interface CarryRun {
  id: string;
  turnId: string;
  target: ChatTargetId;
  kind: ChatRunKind;
  status: ChatRunStatus;
  text: string;
  startedAt: string;
  carriedTurnIds: string[];
  carriedRunIds: string[];
  /**
   * 도구에 실제로 보냈는지(프로세스를 시작했는지). false 면 그 질문과 붙여 보낸 것을 본 것으로 치지 않는다.
   * 생략하면 보낸 것으로 본다(1차 기록과 호환).
   */
  delivered?: boolean;
  /** 대상의 화면 이름. 서비스로 보낸 실행에는 기록에 남은 서비스 이름을 넣는다. 비면 대상 id 로 정한다. */
  label?: string;
  /** 그 실행을 보낸 구독 계정의 id(이 컴퓨터의 로그인이면 비어 있다). 도구의 세션은 계정마다 따로다. */
  account?: string;
  /** 서비스로 보낸 실행의 모델. 서비스는 모델마다 따로 주고받는다(같은 질문에 두 모델이 답할 수 있다). */
  model?: string;
}

export type CarryItem =
  | { kind: "turn"; id: string; seq: number; text: string }
  | { kind: "run"; id: string; seq: number; target: ChatTargetId; runKind: ChatRunKind; text: string; interrupted?: boolean; label?: string };

/** 요약기: 넘치는 앞부분을 maxChars 안으로 요약한다. 실패하면 null 또는 throw. */
export type CarrySummarizer = (input: { text: string; maxChars: number }) => Promise<string | null>;

/** 앞부분을 붙일 때의 머리말(한국어). 요청문은 지금 언어의 것을 쓴다(prompt.carry.header). */
export const CARRY_HEADER = MESSAGES.ko["prompt.carry.header"];
/**
 * 종합 요청. 어느 질문을 종합하는지 번호로 못 박는다 — 번호 없이 "위 질문"이라고만 보내자
 * 이어가던 세션의 가장 최근 질문을 종합하려 든 적이 있다.
 */
export function synthesisRequest(seq: number, lang: Lang = currentLanguage()): string {
  return tIn(lang, "prompt.carry.synthesisRequest", { seq });
}
const TRUNCATE_ANSWER_CHARS = 800;

/**
 * 세션을 이어가지 않는 도구(한 번 실행마다 새로 시작). 자기 앞 답도 본 적이 없는 것으로 치고 요청문 앞에 붙인다.
 * OpenClaw `agent exec` 는 세션을 잇는 인자가 문서에 없다.
 */
const STATELESS_TARGETS: ReadonlySet<string> = new Set(["openclaw"]);

export function computeUnseen(input: {
  turns: CarryTurn[];
  runs: CarryRun[];
  target: ChatTargetId;
  currentTurnId: string;
  synthesis: boolean;
  /** 지금 만드는 run(아직 본 것으로 치지 않는다). */
  excludeRunId?: string;
  /**
   * 이번에 보낼 구독 계정의 id. 같은 도구라도 다른 계정으로 주고받은 것은 이 계정의 세션이 본 적이 없으므로
   * 다른 대상의 답처럼 앞에 붙인다.
   */
  account?: string;
  /** 서비스로 보낼 때 그 모델. 주면 같은 서비스라도 다른 모델의 답은 다른 대상의 답처럼 앞에 붙인다. */
  model?: string;
}): CarryItem[] {
  const turnById = new Map(input.turns.map((t) => [t.id, t]));
  const current = turnById.get(input.currentTurnId);
  if (!current) return [];
  const runs = input.runs.filter((r) => r.id !== input.excludeRunId);
  const account = input.account ?? "";
  const stateless = STATELESS_TARGETS.has(input.target);
  const mine = (r: CarryRun) => !stateless && r.target === input.target && (r.account ?? "") === account && (input.model === undefined || (r.model ?? "") === input.model);
  const own = runs.filter(mine);
  const seenTurns = new Set<string>();
  const seenRuns = new Set<string>();
  // 중단된 자기 답: 도구가 죽은 실행의 출력을 기억한다는 보장이 없다(2026-12-09 실측: claude·codex·agy 모두
  // 중단 뒤 이어가기에서 중단된 답을 기억하지 못함). 다음 질문에 "(중단된 답)"으로 한 번 붙인다.
  const isOwnPartial = (r: CarryRun) => mine(r) && r.status === "interrupted" && r.text.trim().length > 0;
  for (const r of own) {
    if (r.delivered === false) continue;
    seenTurns.add(r.turnId);
    if (!isOwnPartial(r)) seenRuns.add(r.id);
    r.carriedTurnIds.forEach((id) => seenTurns.add(id));
    r.carriedRunIds.forEach((id) => seenRuns.add(id));
  }
  // 종합은 이번 질문과 그 답들까지, 일반 답은 이번 질문 앞까지만 붙인다.
  const maxSeq = input.synthesis ? current.seq : current.seq - 1;
  const items: CarryItem[] = [];
  const ordered = [...input.turns].sort((a, b) => a.seq - b.seq).filter((t) => t.seq <= maxSeq);
  for (const turn of ordered) {
    // 종합 대상 질문은 이미 본 것이어도 질문과 답 전부(자기 답 포함)를 다시 붙인다 — 요청이 그 자체로 읽혀야 한다.
    const synthTurn = input.synthesis && turn.id === current.id;
    if (synthTurn || !seenTurns.has(turn.id)) items.push({ kind: "turn", id: turn.id, seq: turn.seq, text: turn.text });
    const answers = runs
      .filter((r) => r.turnId === turn.id && r.text.trim())
      .filter((r) =>
        synthTurn
          ? r.status === "done" && r.kind === "answer"
          : !seenRuns.has(r.id) && ((r.status === "done" && !mine(r)) || isOwnPartial(r))
      )
      .sort((a, b) => a.startedAt.localeCompare(b.startedAt));
    for (const r of answers) {
      items.push({ kind: "run", id: r.id, seq: turn.seq, target: r.target, runKind: r.kind, text: r.text, ...(r.status === "interrupted" ? { interrupted: true } : {}), ...(r.label ? { label: r.label } : {}) });
    }
  }
  return items;
}

function itemLabel(item: CarryItem, lang: Lang): string {
  if (item.kind === "turn") return tIn(lang, "prompt.carry.question", { seq: item.seq });
  const name = item.label ?? targetLabel(item.target);
  const synthesis = item.runKind === "synthesis";
  if (item.interrupted) return tIn(lang, synthesis ? "prompt.carry.synthesisStopped" : "prompt.carry.answerStopped", { name });
  return tIn(lang, synthesis ? "prompt.carry.synthesis" : "prompt.carry.answer", { name });
}

export function renderItem(item: CarryItem, text = item.text, lang: Lang = currentLanguage()): string {
  return `${itemLabel(item, lang)} ${text}`;
}

function renderItems(items: CarryItem[], lang: Lang): string {
  return items.map((item) => renderItem(item, item.text, lang)).join("\n\n");
}

function truncateItems(items: CarryItem[], lang: Lang): string[] {
  return items.map((item) => {
    if (item.kind === "run" && item.text.length > TRUNCATE_ANSWER_CHARS) {
      return renderItem(item, `${item.text.slice(0, TRUNCATE_ANSWER_CHARS)}\n${tIn(lang, "prompt.cutTotal", { n: item.text.length })}`, lang);
    }
    return renderItem(item, item.text, lang);
  });
}

function tail(userText: string, synthesis: boolean, synthesisSeq: number, lang: Lang): string {
  return synthesis ? synthesisRequest(synthesisSeq, lang) : `${tIn(lang, "prompt.carry.current")}\n${userText}`;
}

export interface CarryResult {
  prompt: string;
  carry: ChatCarryInfo;
  carriedTurnIds: string[];
  carriedRunIds: string[];
}

/** 종합 요청의 머리말(한국어). 요청문은 지금 언어의 것을 쓴다(prompt.carry.synthesisHeader). */
export const SYNTHESIS_HEADER = MESSAGES.ko["prompt.carry.synthesisHeader"];

function assemble(blocks: string[], userText: string, synthesis: boolean, synthesisSeq: number, lang: Lang): string {
  return `${tIn(lang, synthesis ? "prompt.carry.synthesisHeader" : "prompt.carry.header")}\n\n${blocks.join("\n\n")}\n\n${tail(userText, synthesis, synthesisSeq, lang)}`;
}

export async function buildCarryPrompt(input: {
  items: CarryItem[];
  userText: string;
  synthesis: boolean;
  /** 종합할 질문의 번호. synthesis 일 때 필요하다(없으면 items 의 마지막 질문 번호). */
  synthesisSeq?: number;
  summarizer?: CarrySummarizer | null;
  limits?: { carryVerbatimChars: number; maxPromptChars: number };
}): Promise<CarryResult> {
  // 요청문 하나는 한 언어로 쓴다 — 요약을 기다리는 동안 설정의 언어가 바뀌어도 처음 읽은 언어로 끝낸다.
  const lang = currentLanguage();
  const limits = input.limits ?? { carryVerbatimChars: CHAT_LIMITS.carryVerbatimChars, maxPromptChars: CHAT_LIMITS.maxPromptChars };
  const items = input.items;
  const synthesisSeq = input.synthesisSeq ?? items.reduce((max, item) => Math.max(max, item.seq), 0);
  if (!items.length) {
    return {
      prompt: input.synthesis ? synthesisRequest(synthesisSeq, lang) : input.userText,
      carry: { mode: "none", turns: 0, chars: 0 },
      carriedTurnIds: [],
      carriedRunIds: [],
    };
  }
  const ids = (list: CarryItem[]) => ({
    carriedTurnIds: list.filter((i) => i.kind === "turn").map((i) => i.id),
    carriedRunIds: list.filter((i) => i.kind === "run").map((i) => i.id),
  });
  const turnCount = (list: CarryItem[]) => new Set(list.map((i) => i.seq)).size;
  const verbatim = renderItems(items, lang);

  let mode: ChatCarryInfo["mode"];
  let blocks: string[];
  if (verbatim.length <= limits.carryVerbatimChars) {
    mode = "verbatim";
    blocks = [verbatim];
  } else {
    // 최근 쪽은 원문으로 두고(한도의 절반까지), 오래된 쪽을 요약한다.
    const keepBudget = Math.floor(limits.carryVerbatimChars / 2);
    let split = items.length;
    let used = 0;
    while (split > 0) {
      const size = renderItem(items[split - 1], undefined, lang).length + 2;
      if (used + size > keepBudget) break;
      used += size;
      split -= 1;
    }
    const older = items.slice(0, split);
    const recent = items.slice(split);
    let summary: string | null = null;
    if (input.summarizer && older.length) {
      try {
        const raw = await input.summarizer({ text: renderItems(older, lang), maxChars: keepBudget });
        summary = raw && raw.trim() ? raw.trim().slice(0, keepBudget) : null;
      } catch {
        summary = null;
      }
    }
    if (summary) {
      mode = "summarized";
      blocks = [`${tIn(lang, "prompt.carry.summaryHead", { n: older.length })}\n${summary}`];
      if (recent.length) blocks.push(renderItems(recent, lang));
    } else {
      mode = "truncated";
      blocks = truncateItems(items, lang);
    }
  }

  // 전체 상한을 넘으면 가장 오래된 항목부터 뺀다. truncated 는 항목마다 블록 하나,
  // summarized 는 [요약, 최근 원문 묶음] 두 블록이다.
  let dropped = 0;
  const withNote = (list: string[]) => (dropped ? [tIn(lang, "prompt.carry.dropped", { n: dropped }), ...list] : list);
  let finalBlocks = blocks;
  let prompt = assemble(finalBlocks, input.userText, input.synthesis, synthesisSeq, lang);
  if (mode === "verbatim" && prompt.length > limits.maxPromptChars) {
    // 원문 한 덩어리를 항목 단위로 나눠 오래된 것부터 뺄 수 있게 한다.
    blocks = items.map((item) => renderItem(item, item.text, lang));
  }
  while (prompt.length > limits.maxPromptChars && blocks.length > 1) {
    blocks = blocks.slice(1);
    dropped += 1;
    finalBlocks = withNote(blocks);
    prompt = assemble(finalBlocks, input.userText, input.synthesis, synthesisSeq, lang);
  }
  if (prompt.length > limits.maxPromptChars) {
    // 블록 하나만 남았는데도 넘친다 — 그 블록을 잘라 상한을 지킨다(사실대로 적는다).
    const only = blocks[0] ?? "";
    const room = Math.max(0, limits.maxPromptChars - assemble(withNote([""]), input.userText, input.synthesis, synthesisSeq, lang).length - 40);
    blocks = [`${only.slice(0, room)}\n${tIn(lang, "prompt.cutTotal", { n: only.length })}`];
    finalBlocks = withNote(blocks);
    prompt = assemble(finalBlocks, input.userText, input.synthesis, synthesisSeq, lang);
  }

  // 실제로 보낸 항목만 "본 것"으로 기록한다. 뺀 항목은 다음에 다시 붙을 수 있다.
  let sent = items;
  if (dropped) {
    if (mode === "summarized") {
      // 요약 블록이 빠지면 older 전부가, 그 뒤로는 recent 묶음이 빠진다.
      sent = dropped >= 2 ? [] : items.slice(countSummarized(blocks, items, lang));
    } else {
      sent = items.slice(dropped);
    }
  }
  return {
    prompt,
    carry: { mode, turns: turnCount(sent), chars: finalBlocks.join("\n\n").length },
    ...ids(sent),
  };
}

/** summarized 에서 요약 블록이 빠졌을 때 남은 recent 항목 수를 센다. */
function countSummarized(remainingBlocks: string[], items: CarryItem[], lang: Lang): number {
  if (!remainingBlocks.length) return items.length;
  // 남은 블록은 recent 묶음 하나다. 그 렌더와 일치하는 꼬리 항목 수를 찾는다.
  const block = remainingBlocks[remainingBlocks.length - 1];
  for (let n = 1; n <= items.length; n++) {
    if (renderItems(items.slice(items.length - n), lang) === block) return items.length - n;
  }
  return items.length;
}

/** 기존 대화 기록에서 바로 프롬프트를 만든다(computeUnseen + buildCarryPrompt). */
export async function prepareCarry(input: {
  turns: CarryTurn[];
  runs: CarryRun[];
  target: ChatTargetId;
  currentTurnId: string;
  synthesis: boolean;
  excludeRunId?: string;
  account?: string;
  model?: string;
  userText: string;
  summarizer?: CarrySummarizer | null;
}): Promise<CarryResult> {
  const items = computeUnseen(input);
  const synthesisSeq = input.turns.find((t) => t.id === input.currentTurnId)?.seq;
  return buildCarryPrompt({ items, userText: input.userText, synthesis: input.synthesis, synthesisSeq, summarizer: input.summarizer });
}

