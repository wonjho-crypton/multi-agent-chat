# 도구 표시 그림의 출처

이 폴더의 그림은 화면에서 해당 도구를 가리키기 위한 것입니다. 이 앱의 상표가 아니며, 이 앱이 그 회사들과 관계가 있다는 뜻도 아닙니다.
상표와 그림의 권리는 각 소유자에게 있습니다. 원래 색과 비율을 그대로 씁니다.

| 파일 | 가리키는 도구 | 출처 |
|---|---|---|
| `claude.png` | Claude Code | macOS 용 공식 Claude 앱의 앱 아이콘(`Contents/Resources/electron.icns`)을 `sips` 로 PNG 로 내보낸 것 |
| `chatgpt.png` | Codex | macOS 용 공식 ChatGPT 앱의 앱 아이콘(`Contents/Resources/icon-chatgpt.icns`)을 `sips` 로 PNG 로 내보낸 것. 브랜드 안내: https://openai.com/brand/ |
| `antigravity.svg` | Agy (Antigravity) | 공식 press 페이지 https://antigravity.google/press 의 `https://antigravity.google/assets/image/brand/antigravity-icon__full-color.svg` |
| `hermes.svg` | Hermes Agent | [Hermes Desktop 여성 초상 아이콘](https://github.com/NousResearch/hermes-agent/blob/07ff4c21706bff404d6de7fc4d7b8bdd932e4e21/apps/desktop/assets/appx/Square150x150Logo.png) (150×150 PNG) |
| `openclaw.svg` | OpenClaw | [OpenClaw 웹앱의 빨간 바닷가재 아이콘](https://github.com/openclaw/openclaw/blob/86edbaf8f640035615d09995032d00f85d49084e/ui/public/apple-touch-icon.png) (180×180 PNG) |

- 2026-12-13에 공식 저장소에서 받은 Hermes Agent와 OpenClaw PNG는 기존 배지 경로를 유지하기 위해 SVG 안에 원본 바이트를 Base64로 넣었습니다. 외부 서버에 연결하지 않습니다.
- Claude Code, Codex, Agy 그림을 얻은 날은 2026-10-05입니다.
- Claude Code와 Codex의 PNG 두 장은 화면에 쓰는 크기에 맞춰 128px 에서 96px 로 줄이고 파일 안의 부가 정보(EXIF 등)를 뺐습니다. 색과 비율은 바꾸지 않았습니다. Antigravity SVG는 받은 그대로입니다.
- 화면에서는 그림 둘레에 가는 테두리를 두르고, 바탕이 투명한 Antigravity 그림은 옅은 바탕판 위에 놓습니다. 그림 자체는 고치지 않습니다.
- 모델 서비스(OpenAI 호환 서버)에는 그림을 쓰지 않습니다. 서비스 이름의 첫 글자와 이름에서 정해지는 색으로 만든 배지를 씁니다.
- 다른 그림으로 바꾸려면 같은 이름의 파일을 바꿔 넣고 이 문서의 출처를 고칩니다.

- `grok.svg`, `copilot.svg`: 이 프로젝트에서 직접 그린 단순한 표시입니다. 공식 로고가 아닙니다.
