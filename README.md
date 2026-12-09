# Multi Model Chat

내 컴퓨터에 설치된 명령줄 도구(Claude Code, Codex, Antigravity)와 OpenAI 호환 서버 하나(Local)에 같은 글을 보내고 답을 나란히 보는 웹 채팅입니다.
도구 여럿이 차례로 말하는 회의와, 단계마다 다른 도구에 일을 맡기는 단계 진행도 할 수 있습니다.
서버는 내 컴퓨터에서만 열리고, 대화는 내 컴퓨터의 SQLite 파일에 저장됩니다.

## 필요한 것

- Node.js 22.6 이상
- 쓰려는 도구를 각자 설치하고 로그인해 둡니다: `claude`, `codex`, `agy`. 이 앱은 도구를 설치하거나 로그인해 주지 않습니다.
- PATH 에서 찾지 못한 도구는 화면에 "설치 안 됨"으로 나오고 고를 수 없습니다. 하나만 있어도 쓸 수 있습니다.
- Local 은 선택입니다. Ollama, LM Studio 처럼 `/v1/chat/completions` 를 받는 서버의 주소를 주면 쓸 수 있고, 주지 않으면 "설정 안 됨"으로 나옵니다.

## 실행

```sh
npm install
npm run build
npm start
```

브라우저에서 http://127.0.0.1:3210 을 엽니다. 고치면서 볼 때는 `npm run dev` 를 씁니다.

Local 을 쓰려면 서버 주소를 환경변수로 줍니다.

```sh
MMC_OPENAI_BASE_URL=http://localhost:11434/v1 MMC_OPENAI_MODEL=<모델 이름> npm start
```

## 쓰임

### 일반 채팅

- 입력칸 위에서 답할 도구를 하나 또는 여럿 고르고 글을 보냅니다. 답은 도구별 칸에 나란히 나옵니다.
- 도구 이름 옆의 꺾쇠에서 모델과 생각 수준을 고릅니다.
- 같은 대화에서 다시 보내면 도구마다 자기 세션을 이어 갑니다. 그 도구가 보지 못한 다른 도구의 앞 답은 질문 앞에 붙여 넘겨줍니다(답 머리의 "앞 대화 N건").
- 답이 둘 이상이면 한 도구를 골라 종합을 시킬 수 있습니다.
- 사진과 파일을 붙일 수 있습니다.

### 회의

- 오른쪽 목록의 "회의실"에서 참석자만 고르고 방을 엽니다. 주제는 방에 들어가 첫 글로 보냅니다.
- 참석자가 앉은 순서대로 한 번씩 말하고 내 차례가 됩니다. 글을 보내면 한 바퀴 더 돕니다.
- 참석자 줄에서 자리를 눌러 끄고 켤 수 있습니다. 꺼 둔 자리는 그 바퀴에 말하지 않습니다.
- "한 번 더"는 글 없이 한 바퀴를 더 돌리고, "정리"는 한 참석자에게 결론을 쓰게 합니다.
- 예: 여러 모델과 여행 계획을 의논하기.

### 단계 진행

- 회의 준비 화면에서 방식을 "단계 진행"으로 바꾸고, 단계마다 도구와 맡을 일을 정합니다.
- "클로드는 기획, 코덱스는 대본 작성, Agy는 검토"처럼 글로 적고 "단계로 나누기"를 누르면 규칙으로 나눠 줍니다(모델을 부르지 않습니다). 나눈 결과는 고칠 수 있습니다.
- 앞 단계의 결과가 다음 단계로 넘어갑니다. 모든 단계는 그 진행 전용의 작업 폴더 하나를 같이 씁니다.
- 예: 영상 제작을 기획, 대본, 검토 단계로 나눠 맡기기.

### Local (OpenAI 호환 서버)

- `MMC_OPENAI_BASE_URL` 의 `/chat/completions` 로 스트리밍 요청을 보냅니다. 모델 목록은 `/models` 에서 읽고, 읽지 못하면 `MMC_OPENAI_MODEL` 하나만 보입니다.
- 이 서버는 대화를 기억하지 않으므로, 같은 대화에서 다시 보낼 때마다 이 도구와 주고받은 앞 글과 답을 모두 다시 보냅니다. 회의와 단계 진행에서는 그 차례의 요청문 한 건만 보냅니다.
- 글만 보냅니다. 파일을 읽거나 고치지 못하고, 사진·파일을 붙인 글은 Local 로 보낼 수 없습니다. 단계 진행에서 Local 이 맡은 단계는 작업 폴더에 파일을 만들지 못하고 답 글만 다음 단계로 넘어갑니다.
- 서버가 꺼져 있거나 오류를 주면 그 실행은 오류로 끝나고 서버가 준 이유가 답 칸에 나옵니다. 다른 모델로 바꿔 보내지 않습니다.
- 고른 모델 이름과 서버가 답했다고 알려 준 이름이 다르면 둘 다 보여 줍니다.

## 비용 표시

- 회의실 머리줄에 환산 금액과 구독 한도 막대가 나옵니다. 누르면 도구별 토큰·금액·한도를 볼 수 있습니다.
- 토큰 수는 도구가 출력한 값입니다. 도구가 주지 않는 값은 0 으로 채우지 않고 비워 둡니다. Local 은 서버가 스트림 끝에 사용량을 줄 때만 토큰 수가 나옵니다.
- 금액은 `src/lib/chat/pricing.ts` 의 단가표에 있는 모델만 셈합니다. 도구가 금액을 직접 알려 주면 그 값을 씁니다. 구독으로 쓰는 경우 이 금액은 실제 청구액이 아니라 같은 토큰을 API 로 썼을 때의 환산값입니다. 합계 뒤의 `+` 는 금액을 모르는 실행이 섞여 있다는 뜻입니다.
- 한도 사용률은 Claude Code 가 출력하는 한도 정보와 Codex 세션 기록에서 읽습니다. 답이 끝날 때 갱신되므로 그 사이의 변화는 보이지 않습니다. Antigravity 는 한도 정보를 주지 않습니다.
- 단가표는 적힌 날짜에 확인한 값입니다. 가격이 바뀌면 표를 고쳐야 합니다.

## 데이터가 저장되는 곳

기본 위치는 `~/.multi-model-chat/` 입니다.

- `chat.sqlite3`: 대화, 질문, 답, 회의 기록
- `uploads/`: 붙인 사진과 파일
- `work/`: 도구가 일하는 폴더(일반 채팅은 `work/chat`, 단계 진행은 진행마다 하나)
- `runs/`: 실행 중인 도구의 출력 파일

지우려면 서버를 끄고 이 폴더를 지웁니다.

## 안전

- 로그인 기능이 없습니다. 서버는 `127.0.0.1` 에만 열립니다. 다른 기기나 인터넷에서 접속할 수 있게 열지 마십시오. 주소를 아는 사람은 누구나 내 계정의 도구를 실행할 수 있게 됩니다.
- 도구는 작업 폴더의 파일을 스스로 읽고 쓸 수 있는 권한으로 실행됩니다. 실행 인자는 다음과 같습니다(`src/lib/chat/cliStream.ts` 의 `buildCliCommand`).
  - Claude Code: `claude -p <글> --output-format stream-json --verbose --include-partial-messages --permission-mode auto`
  - Codex: `codex exec --json --skip-git-repo-check -c sandbox_mode="workspace-write" -C <작업 폴더> -- <글>`
  - Antigravity: `agy -p <글> --output-format stream-json --mode auto --add-dir <작업 폴더>`
- 일반 채팅의 작업 폴더는 기본이 `~/.multi-model-chat/work/chat` 입니다. `MMC_CWD` 로 다른 폴더를 주면 도구가 그 폴더의 파일을 고칠 수 있습니다.
- 도구에 보낸 글과 붙인 파일은 각 도구의 회사 서버로 갑니다. Local 에 보낸 글은 `MMC_OPENAI_BASE_URL` 의 서버로 갑니다 — 내 컴퓨터 밖의 주소를 주면 글이 그곳으로 나갑니다.
- `MMC_OPENAI_API_KEY` 는 요청 머리(Authorization)에만 싣습니다. DB, 화면, 오류 글에 남기지 않습니다.
- API 요청은 이 앱의 화면에서 보낸 것만 받습니다(Host 가 localhost·127.0.0.1 이고 같은 출처일 때).

## 환경변수

모두 선택입니다.

- `MMC_HOME`: 데이터 폴더. 기본 `~/.multi-model-chat`
- `MMC_DB`: SQLite 파일 경로. 기본 `<MMC_HOME>/chat.sqlite3`
- `MMC_UPLOAD_DIR`: 첨부 폴더. 기본 `<MMC_HOME>/uploads`
- `MMC_WORK_DIR`: 작업 폴더의 뿌리. 기본 `<MMC_HOME>/work`
- `MMC_RUN_DIR`: 실행 출력 폴더. 기본 `<MMC_HOME>/runs`
- `MMC_CWD`: 일반 채팅에서 도구가 일하는 폴더. 기본 `<MMC_WORK_DIR>/chat`
- `MMC_CLAUDE_BIN`, `MMC_CODEX_BIN`, `MMC_AGY_BIN`: 도구 실행 파일 경로. 기본은 PATH 에서 찾습니다.
- `MMC_CODEX_SESSIONS_DIR`: Codex 세션 기록 폴더(한도 사용률을 읽는 곳). 기본 `~/.codex/sessions`
- `MMC_TOOL_HOME`: 도구 설정(`.claude/settings.json`, `.codex/config.toml`)을 읽을 홈 폴더. 기본은 내 홈
- `MMC_ALLOWED_HOSTS`: localhost·127.0.0.1 외에 받을 Host 이름(쉼표로 구분)
- `MMC_OPENAI_BASE_URL`: Local 서버 주소. `http://` 또는 `https://` 로 시작하고 `/v1` 까지 적습니다. 예 `http://localhost:11434/v1`
- `MMC_OPENAI_API_KEY`: Local 서버가 키를 요구할 때만
- `MMC_OPENAI_MODEL`: Local 의 기본 모델. 비우면 서버 목록의 첫 모델

포트를 바꾸려면 `npx next start -H 127.0.0.1 -p <포트>` 로 실행합니다.

## 개발

```sh
npm run typecheck
npm run lint
npm test
```

시험은 가짜 도구와 가짜 HTTP 서버로 돌며 실제 모델을 부르지 않습니다.

## 라이선스

아직 정하지 않음.
