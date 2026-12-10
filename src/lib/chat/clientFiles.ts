import { t } from "./i18n/index.ts";
/**
 * 브라우저에서만 쓰는 첨부 도우미: 붙여넣은 그림 고르기, 큰 사진 줄이기.
 */

interface ClipboardItemLike<TFile> {
  kind: string;
  type: string;
  getAsFile(): TFile | null;
}

/** 붙여넣은 것 가운데 실제 그림 파일만 첨부로 삼는다. 글은 그대로 입력칸에 들어간다. */
export function pickPastedImage<TFile>(items: ArrayLike<ClipboardItemLike<TFile>>): TFile | null {
  for (const item of Array.from(items)) {
    if (item.kind !== "file" || !item.type.toLowerCase().startsWith("image/")) continue;
    const file = item.getAsFile();
    if (file) return file;
  }
  return null;
}

export const CHAT_IMAGE_MAX_BYTES = 8 * 1024 * 1024;
/**
 * 보내는 크기의 목표(한도가 아니다). 이보다 작은 사진은 그대로 보내고, 큰 사진은 긴 변을 줄여 다시 인코딩한다.
 */
export const CHAT_IMAGE_TARGET_BYTES = 1.5 * 1024 * 1024;
export const CHAT_IMAGE_MAX_EDGE = 2048;
const MAX_SOURCE_IMAGE_BYTES = 40 * 1024 * 1024;

function compressedName(name: string) {
  return `${name.replace(/\.[^.]+$/, "") || "image"}.jpg`;
}

function asJpeg(blob: Blob, source: File) {
  return new File([blob], compressedName(source.name), { type: "image/jpeg", lastModified: source.lastModified });
}

function loadImage(file: File) {
  return new Promise<HTMLImageElement>((resolve, reject) => {
    const source = URL.createObjectURL(file);
    const image = new Image();
    image.onload = () => {
      URL.revokeObjectURL(source);
      resolve(image);
    };
    image.onerror = () => {
      URL.revokeObjectURL(source);
      reject(new Error(t("image.error.read")));
    };
    image.src = source;
  });
}

function canvasBlob(canvas: HTMLCanvasElement, quality: number) {
  return new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", quality));
}

export async function compressChatImageIfNeeded(file: File) {
  if (!file.type.startsWith("image/")) return { file, compressed: false };
  if (file.size <= CHAT_IMAGE_TARGET_BYTES) return { file, compressed: false };
  if (file.size > MAX_SOURCE_IMAGE_BYTES) throw new Error(t("image.error.sourceTooLarge"));

  const image = await loadImage(file);
  const maxSide = Math.max(image.naturalWidth, image.naturalHeight);
  if (!maxSide) throw new Error(t("image.error.size"));

  // 목표 크기에 닿지 못했을 때 쓰는, 한도 안에 드는 가장 좋은 결과.
  let fallback: Blob | null = null;
  for (let scaleStep = 0; scaleStep < 6; scaleStep += 1) {
    const dimensionScale = Math.min(1, CHAT_IMAGE_MAX_EDGE / maxSide) * (0.8 ** scaleStep);
    const width = Math.max(1, Math.round(image.naturalWidth * dimensionScale));
    const height = Math.max(1, Math.round(image.naturalHeight * dimensionScale));
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d");
    if (!context) throw new Error(t("image.error.compress"));
    // JPEG 에는 투명이 없다. 밝은 바탕을 깔아 투명한 화면 사진이 읽히게 한다.
    context.fillStyle = "rgb(250 250 249)";
    context.fillRect(0, 0, width, height);
    context.drawImage(image, 0, 0, width, height);
    for (const quality of [0.88, 0.8, 0.72, 0.64]) {
      const blob = await canvasBlob(canvas, quality);
      if (!blob) continue;
      if (blob.size <= CHAT_IMAGE_TARGET_BYTES) return { file: asJpeg(blob, file), compressed: true };
      if (!fallback && blob.size <= CHAT_IMAGE_MAX_BYTES) fallback = blob;
    }
  }
  if (fallback) return { file: asJpeg(fallback, file), compressed: true };
  throw new Error(t("image.error.stillTooLarge"));
}
