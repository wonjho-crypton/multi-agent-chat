import type { Metadata, Viewport } from "next";
import { APP_NAME } from "@/lib/chat/appInfo";
import "./globals.css";

export const metadata: Metadata = {
  title: APP_NAME,
  description: "여러 모델에 같은 글을 보내고 답을 나란히 보는 채팅",
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
  interactiveWidget: "resizes-content",
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="ko">
      <body className="h-dvh overflow-hidden overscroll-none pt-[env(safe-area-inset-top)] font-sans antialiased">{children}</body>
    </html>
  );
}
