import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { ImageResponse } from "next/og";

export const size = { width: 192, height: 192 };
export const contentType = "image/png";

// Match the light theme’s chat bubble and border on the system launcher.
const bubble = "#dcecff";
const border = "#8ab5e5";

// Keep the same waving mascot as the header. The Home Screen supplies the corner mask.
export default async function AppleIcon() {
  const mascot = await readFile(join(process.cwd(), "public/mascot/rest.png"));
  return new ImageResponse(
    <div style={{ display: "flex", width: "100%", height: "100%", backgroundImage: `linear-gradient(150deg, ${bubble}, ${border})` }}>
      {/* ImageResponse renders an embedded image at build time. */}
      <img src={`data:image/png;base64,${mascot.toString("base64")}`} alt="" width={size.width} height={size.height} />
    </div>,
    size,
  );
}
