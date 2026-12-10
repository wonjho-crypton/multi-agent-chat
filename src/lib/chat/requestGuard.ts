import { noteBrowserLanguage, t } from "./i18n/index.ts";

/**
 * 이 서버는 로그인이 없다. 다른 웹 페이지가 사용자의 브라우저를 통해 API 를 부르지 못하게 요청을 가린다.
 *
 * 1. Host 는 이 컴퓨터를 가리키는 이름(localhost, 127.0.0.1, [::1])이어야 한다 — 남의 도메인이 127.0.0.1 을
 *    가리키게 해 놓고 부르는 것을 막는다. 다른 이름으로 열어야 하면 MMC_ALLOWED_HOSTS 에 쉼표로 적는다.
 * 2. Sec-Fetch-Site 가 cross-site 면 거절한다(다른 사이트의 fetch·<img>).
 * 3. Origin 이 있으면 Host 와 같아야 한다. 쓰기(POST·PATCH·PUT·DELETE)는 Origin 이 꼭 있어야 한다.
 */
export interface GuardRequest {
  method?: string;
  headers: { get(name: string): string | null };
}

const LOCAL_NAMES = new Set(["localhost", "127.0.0.1", "[::1]"]);
const refusedText = () => t("error.refused");

function hostName(host: string): string {
  const value = host.trim().toLowerCase();
  if (value.startsWith("[")) return value.slice(0, value.indexOf("]") + 1);
  const colon = value.lastIndexOf(":");
  return colon >= 0 ? value.slice(0, colon) : value;
}

function allowedHost(host: string): boolean {
  const name = hostName(host);
  if (!name) return false;
  if (LOCAL_NAMES.has(name)) return true;
  const extra = (process.env.MMC_ALLOWED_HOSTS ?? "").split(",").map((item) => item.trim().toLowerCase()).filter(Boolean);
  return extra.includes(name);
}

function originHost(origin: string): string | null {
  try {
    return new URL(origin).host.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * 이 컴퓨터에서 연 화면의 요청인지(Host 가 localhost·127.0.0.1·[::1]). MMC_ALLOWED_HOSTS 로 받게 한 다른 이름은 아니다.
 * 로그인 명령은 이 컴퓨터의 브라우저를 열기 때문에, 다른 이름으로 연 화면에서는 시작하지 않는다.
 */
export function isLocalRequest(req: GuardRequest): boolean {
  return LOCAL_NAMES.has(hostName(req.headers.get("host") ?? ""));
}

/** 받을 수 없는 요청이면 이유(화면에 보일 글)를, 받아도 되면 null 을 돌려준다. */
export function requestGuard(req: GuardRequest): string | null {
  const refused = checkRequest(req);
  // 받은 요청이면 그 브라우저의 언어를 기억한다 — 설정에 언어를 정하지 않았을 때 서버가 만드는 글이 화면의 언어를 따른다.
  if (!refused) noteBrowserLanguage(req.headers.get("accept-language"));
  return refused;
}

function checkRequest(req: GuardRequest): string | null {
  const method = (req.method ?? "GET").toUpperCase();
  const read = method === "GET" || method === "HEAD";
  const host = (req.headers.get("host") ?? "").toLowerCase();
  if (!allowedHost(host)) return refusedText();
  if ((req.headers.get("sec-fetch-site") ?? "").toLowerCase() === "cross-site") return refusedText();
  const origin = req.headers.get("origin");
  if (origin) return originHost(origin) === host ? null : refusedText();
  // Origin 이 없는 쓰기 요청은 받지 않는다. 읽기는 주소창·같은 출처 요청에서 Origin 이 없을 수 있다.
  return read ? null : refusedText();
}
