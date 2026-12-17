# Multi Agent Chat

[변경 기록](CHANGELOG.md) · [기여 및 릴리스 절차](CONTRIBUTING.md)


[English](README.md) · 한국어

로컬 모델과 프론티어 모델을 한 창에 불러 같이 대화하는 앱입니다. 같은 질문을 여러 AI에게 보내 답을 나란히 보고, 한 주제로 회의를 열어 서로 의견을 주고받게 할 수 있습니다. 함께 고민하고 아이디어를 모으는 브레인스토밍에도 쓰고, 정리된 결과는 문서로 받습니다.

[![간사 지정부터 에이전트 회의, 결과 보고서 확인, 릴레이 검토자 설정까지](docs/demo/preview-ko.webp)](docs/demo/multi-agent-chat-ko.mp4?raw=1)

[**한국어 시연 · 1분 4초 · MP4, 9.55 MB**](docs/demo/multi-agent-chat-ko.mp4?raw=1)

회의록 작성 옵션을 고르고, 에이전트 회의에서 간사가 역할을 나눠 의견을 조율하는 과정을 볼 수 있습니다. 회의가 끝나면 결과 보고서를 열고 릴레이 작업의 검토자를 지정합니다.

내 컴퓨터에 이미 설치하고 로그인해 둔 AI 도구를 그 로그인 그대로 불러 씁니다. 브라우저로 열어 쓰고 내 컴퓨터 안에서만 돕니다.

지원하는 도구는 Claude Code, Codex, Antigravity, Grok Build, GitHub Copilot, Hermes Agent, OpenClaw이고, oMLX, Ollama, LM Studio, OpenRouter, Gemini API, Perplexity 같은 OpenAI 호환 모델 서비스도 붙일 수 있습니다.

![같은 질문에 세 도구가 나란히 답한 화면](docs/images/chat.png)

## 할 수 있는 것

- **채팅**: 입력칸 위에서 도구와 모델을 여러 개 골라 답을 비교합니다. 답마다 실제로 답한 모델, 토큰 수, 걸린 시간이 나옵니다.
- **회의**: 도구 여럿이 한 주제를 두고 돌아가며 말합니다. 중간에 끼어들 수도 있고 자리를 끄거나 참석자를 더할 수도 있습니다. 한 명에게 회의록이나 Word, Excel, PowerPoint 파일을 맡길 수 있습니다.
- **회의 후 릴레이 작업까지 실행**을 선택하면 간사가 회의 결론에 따라 작업을 나누고 결과 파일을 검토합니다. 담당자와 역할을 직접 정하거나 간사에게 맡길 수 있습니다.

![Claude Code, Codex, 로컬 모델이 회의하고 Codex가 회의록을 쓴 화면](docs/images/meeting.png)

- **미리보기**: 도구가 만든 마크다운, 텍스트, PDF, 이미지 파일을 오른쪽 창에서 바로 봅니다.

![회의록을 오른쪽 미리보기 창에서 연 화면](docs/images/preview.png)

- **단계 진행**: 초안, 검토, 정리처럼 일을 단계로 나눠 단계마다 다른 도구에 맡깁니다.
- **비용**: 구독 한도와 달러로 어림한 금액을 보여 줍니다. OpenRouter는 실제 청구액을 알려 주면 그 값을 씁니다. 금액을 어떻게 어림하는지는 [사용 안내](docs/USAGE.ko.md#금액의-가정)에 적어 두었습니다.

## AI 에이전트에게 설치 맡기기

Claude Code, Codex 같은 에이전트를 쓰고 있다면 아래 글을 그대로 붙여 넣어 설치를 맡길 수 있습니다.

```text
https://github.com/wonjho-crypton/multi-agent-chat 을 내 컴퓨터에 설치해 줘.
README의 "바로 시작" 순서대로 받고 빌드한 다음, 앱 창으로 열어 줘.
```

## 바로 시작

Node.js 22.6 이상이 필요하고 위 도구 가운데 하나 이상은 설치하고 로그인해 두어야 합니다.

```sh
git clone <이 저장소 주소>   # GitHub의 초록색 "Code" 버튼에서 복사
cd multi-agent-chat
npm install
npm run build
npm start
```

브라우저에서 http://127.0.0.1:3210 을 엽니다. 처음 열면 설정 화면이 나오는데, 여기서 쓸 도구를 켜고 끄거나 로그인하고 모델 서비스를 추가합니다.

### 앱 창으로 쓰기

`npm start` 대신 `npm run app` 을 실행하면 주소창 없는 앱 창(Edge 또는 Chrome)으로 열립니다. 창을 닫으면 서버도 꺼집니다. 답하는 중인 도구가 있으면 그 답이 끝난 뒤에 꺼집니다. 이미 `npm start` 로 서버를 켜 두었다면 그 서버에 창만 열고, 창을 닫아도 서버는 그대로 둡니다.

Windows에서는 `npm run shortcut` 을 한 번 실행하면 바탕화면과 시작 메뉴에 아이콘이 생깁니다. 그다음부터는 아이콘만 누르면 됩니다. 이 아이콘은 그 PC에서 직접 만든 것이라 "알 수 없는 게시자" 경고가 뜨지 않습니다. 저장소 폴더를 옮겼으면 `npm run shortcut` 을 다시 실행합니다.

macOS에서는 앱 창을 닫아도 Chrome이 바로 끝나지 않으므로 Cmd+Q로 앱 창을 끝내야 서버가 꺼집니다.

## 업데이트

새 버전이 나오면 채팅 화면 위쪽에 파란 화살표 아이콘이 생깁니다. 누르면 그 버전에서 바뀐 점이 열립니다. 앱은 하루에 한 번 GitHub에 최신 릴리스 번호만 묻고, 설정의 "새 버전 확인"을 끄면 묻지 않습니다.

업데이트는 서버를 끈 뒤 저장소 폴더에서 아래 명령을 실행하면 됩니다. 대화와 설정은 그대로 남습니다.

```sh
git pull
npm install
npm run build
```

## 운영체제

- macOS: 확인했습니다.
- Windows: 이전 버전은 Windows 11 PC에서 전체 테스트를 통과했고 실제 Codex 답변도 확인했습니다. v0.4.0의 새 회의 기능은 Windows 실기기에서 아직 검증하지 않았습니다. Microsoft Store로 설치한 Codex 앱도 찾아 씁니다. npm으로 설치한 도구(`.cmd` 파일)는 셸을 거치지 않고 띄우고, Windows 명령줄에 다 들어가지 않는 긴 질문은 Claude Code와 Codex에 표준 입력으로 넘깁니다.
- Linux: 될 것으로 보지만 확인하지 않았습니다.

## 안전

서버는 `127.0.0.1`에서만 열리고 따로 로그인 절차가 없습니다. 그러니 다른 기기에서 접속할 수 있게 열어 두면 안 됩니다. 도구는 내 컴퓨터에서 내 계정으로 돌고 작업 폴더에 파일을 만들거나 고칩니다. 대화와 설정은 입력한 API 키까지 `~/.multi-agent-chat/`에 저장됩니다(예전 이름의 `~/.multi-model-chat/` 폴더가 있으면 그 폴더를 그대로 씁니다). 자세한 내용은 [사용 안내](docs/USAGE.ko.md#안전)에 있습니다.

## 더 보기

- [사용 안내](docs/USAGE.ko.md): 설정, 채팅, 회의, 단계 진행, 비용, 데이터, 안전, 환경변수, 개발
- [서비스 주소와 근거](docs/SERVICES.md)
- [로고 출처](public/brands/SOURCES.md)

라이선스: [MIT](LICENSE)
