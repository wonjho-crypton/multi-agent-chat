# Multi Model Chat

[English](README.md) · 한국어

내 컴퓨터에서 도는 웹 채팅입니다. 이미 쓰고 있는 AI 명령줄 도구(Claude Code, Codex, Antigravity, Grok Build, GitHub Copilot, Hermes Agent, OpenClaw)와 OpenAI 호환 모델 서비스(oMLX, Ollama, OpenRouter, Gemini, Perplexity 등)에 같은 글을 보내고 답을 나란히 봅니다.

![같은 질문에 세 도구가 나란히 답한 화면](docs/images/chat.png)

## 할 수 있는 것

- **채팅**: 입력칸 위에서 도구와 모델을 여러 개 골라 답을 비교합니다. 답마다 실제로 답한 모델, 토큰, 걸린 시간이 나옵니다.
- **회의**: 도구 여럿이 한 주제로 차례로 말합니다. 중간에 끼어들거나, 자리를 끄거나, 참석자를 더하거나, 한 명에게 회의록·Word·Excel·PowerPoint 작성을 맡길 수 있습니다.

![Claude Code, Codex, 로컬 모델이 회의하고 Codex 가 회의록을 쓴 화면](docs/images/meeting.png)

- **미리보기**: 도구가 만든 마크다운·텍스트·PDF·이미지 파일은 오른쪽 창에서 바로 봅니다.

![회의록을 오른쪽 미리보기 창에서 연 화면](docs/images/preview.png)

- **단계 진행**: 일의 단계(초안 → 검토 → 정리)마다 다른 도구에 맡깁니다.
- **비용**: 구독 한도와 달러 추정 금액을 보여 줍니다. OpenRouter 는 실제 청구액을 알려 주면 그 값을 씁니다. 금액을 어떻게 추정하는지는 [사용 안내](docs/USAGE.ko.md#금액의-가정)에 있습니다.

## 바로 시작

Node.js 22.6 이상과, 위 도구 중 하나 이상이 설치·로그인되어 있어야 합니다.

```sh
git clone <이 저장소 주소>   # GitHub 의 초록색 "Code" 단추에서 복사
cd multi-model-chat
npm install
npm run build
npm start
```

브라우저에서 http://127.0.0.1:3210 을 엽니다. 처음에는 설정 화면이 열리고, 여기서 도구를 켜고 끄고, 로그인하고, 모델 서비스를 추가합니다.

## 운영체제

macOS 에서 확인했습니다. Linux 는 될 것으로 보지만 확인하지 않았습니다. Windows 는 아직 지원하지 않습니다(WSL2 는 될 수도 있으나 미확인).

## 안전 요약

서버는 `127.0.0.1` 에서만 열리고 자체 로그인이 없으니 다른 기기에 열지 마세요. 도구는 내 컴퓨터에서 내 계정으로 돌고, 작업 폴더에 파일을 만들고 고칩니다. 대화와 설정(입력한 API 키 포함)은 `~/.multi-model-chat/` 에 남습니다. 자세한 내용은 [사용 안내](docs/USAGE.ko.md#안전)에 있습니다.

## 더 보기

- [사용 안내](docs/USAGE.ko.md): 설정, 채팅, 회의, 단계 진행, 비용, 데이터, 안전, 환경변수, 개발
- [서비스 주소와 근거](docs/SERVICES.md)
- [로고 출처](public/brands/SOURCES.md)

라이선스: 아직 정하지 않았습니다.
