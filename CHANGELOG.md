# Multi Agent Chat release history

## Unreleased

## 0.4.0 — 2026-12-17

- Turn on **Run a relay after the meeting**. Choose separate workers and roles, or let the facilitator assign them. The decision and the work appear in separate tabs. Production and review use no discussion rounds.
- **Recovery.** If a model fails, it rests and the facilitator can reassign unfinished work. Another model can take over as facilitator. Completed steps stay intact. The meeting pauses if no eligible model remains or a decision or permission is missing.
- **Review.** The facilitator can return a file to its producer for one revision. The app checks named deliverables against the original work records even when a file falls outside the attachment preview.
- **Mid-answer instructions.** Interrupt an unfinished response and restart it with your correction. In open meetings, you can also queue questions in order. The queue survives a stop and resume.
- The Home Screen icon uses the waving mascot. Touch layouts put the conversation list on the left and leave room for the status bar.
- Hermes Agent uses the gateway’s supported `tool` source.

Existing chats and settings need no migration. If an old shortcut keeps the previous icon, add it to the Home Screen again.

### 한국어

- 에이전트 회의에서 **회의 후 릴레이 작업까지 실행**을 켜면 간사가 회의 결론을 바탕으로 작업을 배정합니다. 릴레이 담당자와 역할을 따로 지정할 수 있습니다. 같은 방에서 회의 결론과 작업 내역을 탭으로 구분하며, 제작과 검수는 회의 바퀴에 포함되지 않습니다.
- **실패 복구** 기능이 추가됐습니다. 모델이 실패하면 해당 모델은 쉬고 간사가 미완료 작업을 재배정합니다. 간사도 다른 모델이 대행할 수 있습니다. 완료한 단계는 유지합니다. 대체할 모델이 없거나 사용자 결정 또는 승인이 필요하면 이유를 표시하고 멈춥니다.
- **결과물 검토** 중 간사가 파일을 지정하면 원래 제작자가 한 번 보완할 수 있습니다. 첨부 목록에서 빠진 파일도 해당 단계의 제작 기록과 대조합니다.
- **지금 개입**으로 진행 중인 답변을 멈추고 같은 참석자에게 새 지시를 반영해 다시 답하도록 할 수 있습니다. 열린 회의에서는 질문을 차례로 대기시킬 수도 있습니다. 중단 후 재개해도 순서가 유지됩니다.
- 홈 화면 아이콘에 손을 흔드는 캐릭터를 적용했습니다. 터치 화면에서는 대화 목록을 왼쪽에 배치하고 상태 표시줄 공간을 확보했습니다.
- Hermes Agent는 게이트웨이가 지원하는 `tool` 출처로 연결합니다.

기존 대화와 설정은 그대로 유지됩니다. 홈 화면에 이전 아이콘이 남아 있으면 다시 추가하세요.

## 0.3.0 — 2026-12-14

- In an existing agent meeting, send a request to the facilitator alone or let any seat rest. A new request after a meeting ends starts a fresh round of assignments with the original round limit. Existing rooms keep their history. No migration is required.

- Updated both README previews and videos. The 64-second demos show how agents run a meeting, write a report and plan follow-up work. No app update or data migration is required.

- Open attachments and generated files in a panel with a visible Close button. On iPhone, supported files can be opened or saved through the share sheet without leaving the chat. Existing files and settings need no migration.

- Expand or collapse each discussion above the meeting conclusion. Each round shows its entry count. Live responses stay visible. Existing chats and settings are unchanged. No migration is required.

### 한국어

- 이미 열린 에이전트 회의에서 이번 지시만 간사에게 보낼 수 있습니다. 간사도 다른 참석자처럼 쉴 수 있습니다. 회의 종료 후 새 지시를 보내면 간사가 역할을 다시 나누고 설정한 최대 바퀴를 처음부터 셉니다. 기존 회의 기록은 그대로 유지되며 별도 이전은 필요 없습니다.

- 한국어와 영어 README의 미리보기와 영상을 교체했습니다. 1분 4초 동안 에이전트가 회의를 진행하고 보고서를 작성한 뒤 후속 작업을 나누는 과정을 보여 줍니다. 앱 업데이트나 데이터 이전은 필요 없습니다.

- 첨부파일과 생성 자료를 닫기 버튼이 있는 창에서 엽니다. 아이폰에서 공유를 지원하는 파일은 대화를 유지한 채 다른 앱에서 열거나 저장할 수 있습니다. 기존 파일과 설정은 그대로 사용합니다.

- 결론 위에서 차례별 논의와 발언 수를 확인하고 각각 펼치거나 접을 수 있습니다. 작성 중인 답변은 계속 표시됩니다. 기존 대화와 설정은 그대로 유지되며 별도 작업이 필요 없습니다.

## 0.2.1 — 2026-12-13

- Hermes Agent badges now show the original portrait from Hermes Desktop. OpenClaw badges show the red lobster from its web app. Both icons are bundled for offline use. Chats and settings are unchanged. No migration is required.

### 한국어

- 헤르메스 에이전트에는 공식 데스크톱 앱의 여성 초상을, 오픈클로에는 공식 웹앱의 빨간 바닷가재를 표시합니다. 두 로고 모두 앱에 포함해 오프라인에서도 보입니다. 기존 대화와 설정은 그대로 유지되며 별도 작업이 필요 없습니다.

## 0.2.0 — 2026-12-13

- Meetings now support up to ten participants. Add, switch or remove a participant during a meeting. Past remarks keep the speaker's original name.
- Insert a model with a specific role into a pending relay step. Earlier rounds keep their original step numbers.
- Review discussion excerpts below an automatic meeting's conclusion, open the corresponding remarks and download the full transcript as Markdown.
- The mascot follows the open conversation. A badge indicates activity elsewhere.
- The light theme is now called White. Dark uses slate blue accents and charcoal surfaces. Existing theme selections are preserved.

### 한국어

- 회의에 최대 10명이 참여할 수 있습니다. 도중에 참석자를 추가하거나 교체하고 빼도 이전 발언과 이름이 남습니다.
- 릴레이에서 아직 시작하지 않은 위치에 역할을 지정한 모델을 넣을 수 있습니다. 이전 회차의 단계 번호도 유지됩니다.
- 자동 회의의 결론 아래에서 논의 경과를 읽고 원문으로 이동하거나 전체 회의록을 마크다운 파일로 받을 수 있습니다.
- 마스코트는 현재 대화를 따라 움직입니다. 다른 대화의 진행 상황은 숫자로 표시합니다.
- 밝은 테마 이름이 White로 바뀌었습니다. Dark에는 차콜 배경과 슬레이트 블루 강조색을 적용했습니다. 기존 선택은 그대로 유지됩니다.
