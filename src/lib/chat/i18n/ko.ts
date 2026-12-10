/**
 * 한국어 글. 키는 en.ts 와 같아야 한다. {이름} 은 쓰는 곳에서 채우는 자리다.
 */
export const ko = {
  "app.description": "여러 모델에 같은 글을 보내고 답을 나란히 보는 채팅",

  "settings.error.language": "언어는 ko 또는 en 이어야 합니다.",
  "settings.language": "언어",
} as const;

export type MessageKey = keyof typeof ko;
