import type { MetadataRoute } from "next";
import { APP_NAME } from "@/lib/chat/appInfo";

export default function manifest(): MetadataRoute.Manifest {
  return {
    name: APP_NAME,
    short_name: APP_NAME,
    start_url: "/",
    scope: "/",
    display: "standalone",
    icons: [{ src: "/apple-icon", sizes: "192x192", type: "image/png" }],
  };
}
