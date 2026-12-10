import { Suspense } from "react";
import { ChatApp } from "@/components/chat/ChatApp";
import { pageLanguage } from "@/lib/chat/pageLanguage";

/** 채팅이 화면 전체다. 주소의 ?c=<대화>, ?meeting=new 를 읽으므로 Suspense 안에서 그린다. */
export default async function Page() {
  const lang = await pageLanguage();
  return (
    <Suspense fallback={<div className="h-full" style={{ background: "var(--chat-bg)" }} aria-busy="true" />}>
      <ChatApp initialLang={lang} />
    </Suspense>
  );
}
