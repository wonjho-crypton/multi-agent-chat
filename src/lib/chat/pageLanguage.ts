import { headers } from "next/headers";
import { noteBrowserLanguage, type Lang } from "./i18n/index.ts";
import { serverLanguage } from "./settings.ts";

/**
 * 이 화면 요청의 언어: 설정에 정한 언어, 없으면 이 브라우저의 언어(Accept-Language 의 첫 언어가 ko 면 한국어, 아니면 English).
 * 화면(<html lang>, 첫 그림)과 서버가 만드는 글이 같은 값을 쓴다.
 */
export async function pageLanguage(): Promise<Lang> {
  noteBrowserLanguage((await headers()).get("accept-language"));
  return serverLanguage();
}
