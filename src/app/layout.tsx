import type { Metadata, Viewport } from "next";
import { APP_NAME } from "@/lib/chat/appInfo";
import { tIn } from "@/lib/chat/i18n";
import { pageLanguage } from "@/lib/chat/pageLanguage";
import { serverTheme } from "@/lib/chat/settings";
import "./globals.css";

export async function generateMetadata(): Promise<Metadata> {
  return {
    title: APP_NAME,
    description: tIn(await pageLanguage(), "app.description"),
    appleWebApp: { capable: true, title: APP_NAME, statusBarStyle: "default" },
  };
}

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
  interactiveWidget: "resizes-content",
};

export default async function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  // 언어를 바꾸면 화면이 lang 을 바로 고친다(ChatApp). 여기 값은 처음 그릴 때의 것이다.
  const lang = await pageLanguage();
  // 화면 색도 설정에서 정한다(기본 white). 바꾸면 ChatApp 이 data-theme 을 바로 고친다.
  const theme = serverTheme();
  return (
    <html lang={lang} data-theme={theme}>
      <body className="h-dvh overflow-hidden overscroll-none app-safe-frame font-sans antialiased">{children}</body>
    </html>
  );
}
