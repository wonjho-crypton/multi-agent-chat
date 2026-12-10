import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // 빌드 결과 폴더. 돌고 있는 서버의 .next 를 건드리지 않고 따로 빌드·확인할 때 MMC_DIST_DIR 로 바꾼다.
  distDir: process.env.MMC_DIST_DIR || ".next",
  // 위쪽 폴더에 다른 lockfile 이 있어도 이 폴더를 루트로 본다.
  turbopack: { root: __dirname },
  // 개발 표시 배지가 왼쪽 아래 입력칸을 가린다.
  devIndicators: false,
};

export default nextConfig;
