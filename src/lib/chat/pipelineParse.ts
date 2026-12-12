import { LOCAL_SERVICE_ID, type ChatTargetId } from "./types.ts";

/**
 * "클로드는 자료 조사, 코덱스는 대본 작성, AGY는 연출, 클로드는 검수" 같은 글을 단계 목록으로 나눈다.
 * 규칙으로만 한다(모델을 부르지 않는다) — 결과는 화면에서 고칠 수 있는 목록으로 보여 주고, 사용자가 확인한 뒤에 시작한다.
 * 이름이 없는 토막은 앞 단계의 할 일에 이어 붙인다. 첫 이름 앞의 글은 과제로 돌려준다.
 * 브라우저와 서버 양쪽에서 쓰는 순수 함수다(node 모듈을 쓰지 않는다).
 *
 * 설정에 등록한 서비스는 그 이름을 그대로 적으면 단계가 된다(services 로 넘긴다).
 * "로컬", "올라마", "LM Studio" 같은 일반 이름은 이름이 맞는 서비스 → id 가 "local" 인 서비스 → 첫 서비스 순으로 찾는다.
 */

/** 글에서 이름으로 찾을 서비스. */
export interface PipelineService {
  id: ChatTargetId;
  name: string;
}

export interface ParsedPipelineStep {
  target: ChatTargetId;
  role: string;
}

export interface ParsedPipeline {
  steps: ParsedPipelineStep[];
  /** 첫 단계 앞에 적힌 글(과제로 볼 수 있는 부분). 없으면 빈 글. */
  lead: string;
}

/** 긴 이름을 먼저 둔다(클로드 코드 → 클로드). */
const TOOL_ALIASES: [RegExp, ChatTargetId][] = [
  [/클로드\s*코드|claude\s*code|클로드|claude|오퍼스|opus|소넷|sonnet/i, "claude"],
  [/코덱스|codex|챗\s*지피티|chat\s*gpt|지피티|gpt/i, "codex"],
  [/안티\s*그래비티|antigravity|에이지와이|agy|제미나이|gemini/i, "agy"],
  [/그록|grok/i, "grok"],
  [/코파일럿|copilot/i, "copilot"],
  [/헤르메스|hermes/i, "hermes"],
  [/오픈\s?클로|openclaw/i, "openclaw"],
];

/** 서비스를 가리키는 일반 이름. */
const SERVICE_ALIASES: RegExp[] = [/올라마|ollama/i, /엘엠\s*스튜디오|lm\s*studio/i, /로컬\s*모델|로컬|local/i];

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** 이름표: 서비스 이름(긴 것부터) → 도구 → 서비스의 일반 이름. 같은 자리에서 앞의 것이 먼저 맞는다. */
function aliasTable(services: readonly PipelineService[]): [RegExp, ChatTargetId][] {
  const named = [...services]
    .filter((service) => service.name.trim())
    .sort((a, b) => b.name.length - a.name.length)
    .map((service): [RegExp, ChatTargetId] => [new RegExp(escapeRegExp(service.name.trim()).replace(/\s+/g, "\\s*"), "i"), service.id]);
  const generic = SERVICE_ALIASES.map((re): [RegExp, ChatTargetId] => [
    re,
    services.find((service) => re.test(service.name))?.id ?? services.find((service) => service.id === LOCAL_SERVICE_ID)?.id ?? services[0]?.id ?? LOCAL_SERVICE_ID,
  ]);
  return [...named, ...TOOL_ALIASES, ...generic];
}

/** 이름 앞이 글의 처음이거나 구분 기호(쉼표·줄바꿈·화살표·마침표·목록 번호)로 끝난다. */
const CLAUSE_START = /(?:^|[,;，、\n→>·/.!?。])\s*(?:\d+\s*[.)]\s*)?$/;
/** 영어의 이음말 뒤("…, then Codex writes", "and finally Agy reviews")도 토막의 처음으로 본다. */
const CLAUSE_START_EN = /(?:^|[\s,;.])(?:and\s+)?(?:then|next|finally|after\s+that)[,\s]+$/i;
/** 이름 바로 뒤의 조사나 기호. 조사 뒤에는 공백이나 글의 끝이 온다. */
const NAME_FOLLOW = /^(?:\s*[:：\-–—=→>]|(?:에게는|한테는|에게|한테|으로는|로는|으로|이는|은|는|이|가|도|로)(?=\s|$)|\s+(?:will|should)\s)/i;

function targetOf(word: string, aliases: readonly [RegExp, ChatTargetId][]): ChatTargetId | null {
  for (const [re, target] of aliases) if (new RegExp(`^(?:${re.source})$`, "i").test(word)) return target;
  return null;
}

/** 이름 바로 뒤의 조사·기호("는", "가", "한테", ":" …)를 떼어 낸다. */
function stripLeading(text: string): string {
  return text
    .replace(/^\s*(?:에게는|한테는|에게|한테|으로는|로는|으로|이는|은|는|이|가|도|로)(?=\s|$)/, "")
    .replace(/^[\s:：\-–—=>→,.]+/, "")
    .replace(/^(?:will|should)\s+/i, "")
    .trim();
}

/** 할 일 끝의 군말("…하는 역할로 파이프라인을 구축해서", "담당", "하고", 다음 단계로 넘기는 말)을 떼어 낸다. */
function cleanRole(text: string): string {
  // 번호 목록("…\n2. 코덱스 …")에서 다음 줄의 번호가 끝에 딸려 온다.
  let role = text.replace(/\s*\n\s*\d+\s*[.)]?\s*$/, "").replace(/\s+/g, " ").trim();
  role = role.replace(/\s*(?:을|를)?\s*(?:하는|맡는|맡은)?\s*(?:역할|담당)(?:을|를|으로|로)?(?:\s.*)?$/, "");
  role = role.replace(/\s*(?:으로|로)?\s*(?:파이프라인|단계)(?:을|를)?\s*(?:구축|구성|진행).*$/, "");
  role = role.replace(/\s*(?:을|를)\s*(?:하고|하며|맡고|맡아|맡기고|맡겨|맡긴다|맡김|시키고|시켜|시킨다|한\s*뒤|한\s*다음|한\s*후)\s*$/, "");
  role = role.replace(/\s*(?:하고|하며|한\s*뒤|한\s*다음|한\s*후|그\s*다음|그리고|다음에|다음)\s*$/, "");
  // 영어의 이음말("…, then", "and finally", 끝의 "and").
  role = role.replace(/[\s,;]+(?:and\s+)?(?:then|next|finally|after\s+that)\s*$/i, "").replace(/[\s,;]+and\s*$/i, "");
  role = role.replace(/^[\s,.:;·\-–—=>→]+|[\s,.:;·\-–—=>→]+$/g, "");
  return role;
}

export function parsePipelineText(input: string, services: readonly PipelineService[] = []): ParsedPipeline {
  const text = input.replace(/\r/g, "");
  const aliases = aliasTable(services);
  const aliasAny = new RegExp(aliases.map(([re]) => `(?:${re.source})`).join("|"), "gi");
  const marks: { index: number; end: number; target: ChatTargetId }[] = [];
  for (const m of text.matchAll(aliasAny)) {
    const target = targetOf(m[0], aliases);
    if (!target || m.index === undefined) continue;
    const end = m.index + m[0].length;
    // 할 일 안에 나온 모델 이름("코덱스는 Claude 문서 조사")은 단계가 아니다.
    // 토막의 첫머리에 있거나, 바로 뒤에 조사·기호(는/가/한테/: /- …)가 붙은 이름만 단계로 본다.
    const before = text.slice(0, m.index);
    if (!CLAUSE_START.test(before) && !CLAUSE_START_EN.test(before) && !NAME_FOLLOW.test(text.slice(end))) continue;
    marks.push({ index: m.index, end, target });
  }
  if (!marks.length) return { steps: [], lead: text.trim() };
  const lead = text.slice(0, marks[0].index).replace(/[\s,.:;·\-–—=>→(]+$/, "").replace(/(?:^|\n)\s*\d+\s*[.)]?\s*$/, "").trim();
  const steps: ParsedPipelineStep[] = [];
  marks.forEach((mark, i) => {
    const raw = text.slice(mark.end, i + 1 < marks.length ? marks[i + 1].index : text.length);
    const role = cleanRole(stripLeading(raw));
    // 같은 대상이 바로 이어서 할 일 없이 다시 나오면(예: "클로드, 클로드 코드") 하나로 본다.
    if (!role && steps.length && steps[steps.length - 1].target === mark.target && !steps[steps.length - 1].role) return;
    steps.push({ target: mark.target, role });
  });
  return { steps, lead };
}
