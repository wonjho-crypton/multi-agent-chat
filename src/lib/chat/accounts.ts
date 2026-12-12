import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CliTarget } from "./cliStream.ts";
import { t } from "./i18n/index.ts";
import { mmcHome } from "./paths.ts";
import { ACCOUNT_LIMITS, accountNameValue, readSettings, validAccountId, writeSettings, type Settings, type ToolAccount } from "./settings.ts";

/**
 * 구독 도구의 계정. 계정 하나는 그 도구의 설정 폴더 하나다.
 *
 * - "이 컴퓨터의 로그인"(id ""): 도구가 원래 쓰는 폴더. 터미널에서 쓰는 그 로그인이다. 이 앱은 그 폴더를 만들지도 지우지도 않는다.
 * - 추가한 계정: <MMC_HOME>/accounts/<도구>/<id>(0700). 도구를 실행할 때 그 폴더를 가리키는 환경변수를 넣는다 —
 *   Claude Code 는 CLAUDE_CONFIG_DIR, Codex 는 CODEX_HOME(각 도구가 공식으로 받는 값). Agy 는 그런 값이 없어
 *   (2026-12-11 `agy --help` 확인) 계정을 추가할 수 없다.
 * 앱은 폴더 안의 인증 파일을 읽지 않는다. 로그인·로그아웃은 그 폴더로 도구의 명령을 실행해서 한다.
 */

/** 도구가 설정 폴더를 받는 환경변수. 없으면 계정을 추가할 수 없다. */
export const ACCOUNT_ENV: Record<CliTarget, string | null> = { claude: "CLAUDE_CONFIG_DIR", codex: "CODEX_HOME", agy: null, grok: null, copilot: null, hermes: null, openclaw: null };

export class AccountError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function supportsAccounts(tool: CliTarget): boolean {
  return ACCOUNT_ENV[tool] !== null;
}

/** 그 도구의 계정 폴더들이 놓이는 곳. */
export function accountsRoot(tool: CliTarget): string {
  return path.join(mmcHome(), "accounts", tool);
}

/** 추가한 계정의 설정 폴더. id 가 계정 id 모양이 아니면 던진다("" 는 이 컴퓨터의 로그인이라 폴더가 없다). */
export function accountDir(tool: CliTarget, id: string): string {
  if (!supportsAccounts(tool) || !validAccountId(id)) throw new AccountError(400, t("account.error.unknown"));
  return path.join(accountsRoot(tool), id);
}

function toolAccounts(tool: CliTarget, settings: Settings = readSettings()): ToolAccount[] {
  return supportsAccounts(tool) ? settings.tools[tool].accounts ?? [] : [];
}

export function listAccounts(tool: CliTarget): ToolAccount[] {
  try {
    return toolAccounts(tool);
  } catch {
    return [];
  }
}

/** 지금 쓰는 계정의 id. 이 컴퓨터의 로그인이면 "". 설정을 읽지 못하면 "" 로 두지 않고 던진다 — 다른 계정으로 조용히 보내지 않는다. */
export function selectedAccount(tool: CliTarget): string {
  const settings = readSettings();
  const id = settings.tools[tool].account;
  return id && toolAccounts(tool, settings).some((item) => item.id === id) ? id : "";
}

export function accountName(tool: CliTarget, id: string): string | undefined {
  return id ? listAccounts(tool).find((item) => item.id === id)?.name : undefined;
}

/** 목록에 있는 계정인지 확인하고 돌려준다. "" 는 이 컴퓨터의 로그인. */
export function knownAccount(tool: CliTarget, id: unknown): string {
  if (id === undefined || id === null || id === "") return "";
  if (typeof id !== "string" || !toolAccounts(tool).some((item) => item.id === id)) throw new AccountError(400, t("account.error.unknown"));
  return id;
}

/** 도구에 넘길 환경에 그 계정의 설정 폴더를 넣는다. 이 컴퓨터의 로그인이면 그대로 둔다. */
export function withAccountEnv(env: NodeJS.ProcessEnv, tool: CliTarget, id: string): NodeJS.ProcessEnv {
  const key = ACCOUNT_ENV[tool];
  if (!id || !key) return env;
  const dir = accountDir(tool, id);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return { ...env, [key]: dir };
}

function save(tool: CliTarget, change: (accounts: ToolAccount[], current: string | undefined) => { accounts: ToolAccount[]; account?: string }) {
  const settings = readSettings();
  const cur = settings.tools[tool];
  const next = change(cur.accounts ?? [], cur.account);
  const { accounts: _a, account: _b, ...rest } = cur;
  void _a; void _b;
  writeSettings({ ...settings, tools: { ...settings.tools, [tool]: { ...rest, ...(next.accounts.length ? { accounts: next.accounts } : {}), ...(next.account ? { account: next.account } : {}) } } });
}

/** 계정을 추가한다: 이름을 적고 빈 설정 폴더(0700)를 만든다. 로그인은 따로 한다. */
export function addAccount(tool: CliTarget, rawName: unknown): ToolAccount {
  if (!supportsAccounts(tool)) throw new AccountError(400, t("account.error.unsupported"));
  const name = accountNameValue(rawName);
  const existing = toolAccounts(tool);
  if (existing.length >= ACCOUNT_LIMITS.perTool) throw new AccountError(400, t("account.error.tooMany", { max: ACCOUNT_LIMITS.perTool }));
  if (existing.some((item) => item.name.toLowerCase() === name.toLowerCase())) throw new AccountError(400, t("account.error.nameTaken", { name }));
  let id = randomBytes(6).toString("hex");
  while (existing.some((item) => item.id === id) || fs.existsSync(path.join(accountsRoot(tool), id))) id = randomBytes(6).toString("hex");
  const dir = accountDir(tool, id);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  const account = { id, name };
  save(tool, (accounts, current) => ({ accounts: [...accounts, account], account: current }));
  return account;
}

/** 쓰는 계정을 고른다. "" 는 이 컴퓨터의 로그인. */
export function selectAccount(tool: CliTarget, id: string): void {
  const known = knownAccount(tool, id);
  save(tool, (accounts) => ({ accounts, account: known || undefined }));
}

function real(target: string): string | null {
  try {
    return fs.realpathSync(target);
  } catch {
    return null;
  }
}

function both(items: (string | undefined)[]): string[] {
  return items.filter((item): item is string => !!item).flatMap((item) => [path.resolve(item), real(item)]).filter((item): item is string => !!item);
}

/** 도구가 원래 쓰는 설정 폴더(이 컴퓨터의 로그인)와 서버에 주어진 설정 폴더. 이 앱은 이 폴더와 그 안팎을 어떤 경우에도 지우지 않는다. */
function loginDirs(): string[] {
  const home = os.homedir();
  return both([path.join(home, ".claude"), path.join(home, ".codex"), path.join(home, ".gemini"), process.env.CLAUDE_CONFIG_DIR, process.env.CODEX_HOME]);
}

/** 계정 폴더가 그 안에 있을 수는 있어도, 그 자체이거나 그것을 품어서는 안 되는 폴더. */
function outerDirs(): string[] {
  return both([os.homedir(), mmcHome(), process.env.MMC_TOOL_HOME, path.join(mmcHome(), "accounts")]);
}

const inside = (child: string, parent: string) => child.startsWith(parent + path.sep);

/**
 * 추가한 계정의 설정 폴더를 지운다. 지우는 것은 실제 경로가 <MMC_HOME>/accounts/<도구>/<id> 인 폴더 하나뿐이다.
 * - id 가 계정 id 모양이 아니면(빈 값 = 이 컴퓨터의 로그인 포함) 거절한다.
 * - 그 자리나 그 위의 폴더가 다른 곳을 가리키는 링크이거나, 이 컴퓨터의 로그인 폴더와 같거나 겹치면 거절한다.
 * 폴더가 없으면 아무 일도 하지 않는다.
 */
export function removeAccountDir(tool: CliTarget, id: string): void {
  const refuse = () => new AccountError(400, t("account.error.folder"));
  if (!id || !validAccountId(id) || !supportsAccounts(tool)) throw refuse();
  const target = path.join(accountsRoot(tool), id);
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(target);
  } catch {
    return;
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw refuse();
  // 실제 경로가 바로 그 자리여야 한다: 앱 폴더의 실제 경로 아래 accounts/<도구>/<id>. 중간이 다른 곳을 가리키는 링크여도 거절한다.
  const home = real(mmcHome());
  const actual = real(target);
  if (!home || !actual || actual !== path.join(home, "accounts", tool, id)) throw refuse();
  for (const keep of loginDirs()) if (actual === keep || inside(keep, actual) || inside(actual, keep)) throw refuse();
  for (const keep of outerDirs()) if (actual === keep || inside(keep, actual)) throw refuse();
  fs.rmSync(actual, { recursive: true, force: true });
}

/** 추가한 계정을 목록에서 빼고 그 폴더를 지운다. 쓰던 계정이면 이 컴퓨터의 로그인으로 돌아간다. 로그아웃은 부르는 쪽이 먼저 한다. */
export function forgetAccount(tool: CliTarget, id: string): void {
  const known = knownAccount(tool, id);
  if (!known) throw new AccountError(400, t("account.error.folder"));
  removeAccountDir(tool, known);
  save(tool, (accounts, current) => ({ accounts: accounts.filter((item) => item.id !== known), account: current === known ? undefined : current }));
}
