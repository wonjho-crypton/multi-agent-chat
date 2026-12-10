# 모델 서비스 출발점

설정 화면의 "서비스 추가"에서 고르는 출발점과 그 주소의 근거입니다.
출발점은 서버 주소만 채웁니다. 이름은 고칠 수 있고, API 키와 단가는 채우지 않습니다.
주소는 각 서비스의 공식 문서에서 직접 읽은 것만 넣었습니다. 확인한 날은 모두 2026-12-10 입니다.
실제 서비스에 요청을 보내 확인한 것은 아닙니다(문서만 읽었습니다).

이 앱이 서비스에 보내는 요청은 둘입니다: `GET <주소>/models`, `POST <주소>/chat/completions`(스트리밍).
API 키는 `Authorization: Bearer` 머리로만 보냅니다.

## 로컬 서버

| 출발점 | 주소 | 확인한 문서 | 문서에 적힌 것 |
|---|---|---|---|
| Ollama | `http://localhost:11434/v1` | https://docs.ollama.com/api/openai-compatibility | OpenAI API 의 일부를 지원한다고 적혀 있고 `/v1/models` 가 목록에 있음 |
| LM Studio | `http://localhost:1234/v1` | https://lmstudio.ai/docs/developer/openai-compat | OpenAI 호환 엔드포인트 목록에 `GET /v1/models`, `POST /v1/chat/completions` |
| llama.cpp | `http://localhost:9931/v1` | https://github.com/ggml-org/llama.cpp/blob/master/tools/server/README.md | 기본으로 `127.0.0.1:9931` 에서 듣는다고 적혀 있고(`--port` 기본값 9931), `POST /v1/chat/completions` 를 OpenAI 호환 API 로 소개하며 예제의 `base_url` 이 이 주소 |
| vLLM | `http://localhost:8000/v1` | https://docs.vllm.ai/en/latest/getting_started/quickstart/ | OpenAI API 규약을 구현한 서버로 띄울 수 있고 기본 주소가 `http://localhost:8000` 이라고 적혀 있음. `/v1/models` 는 https://docs.vllm.ai/en/latest/serving/online_serving/ 에 있음 |

포트는 서버를 띄울 때 바꿀 수 있습니다. 바꿨다면 주소를 고쳐 적습니다.

## 클라우드 서비스

| 출발점 | 주소 | 확인한 문서 | 문서에 적힌 것 |
|---|---|---|---|
| OpenRouter | `https://openrouter.ai/api/v1` | https://openrouter.ai/docs/quickstart | OpenAI SDK 의 주소만 바꿔 쓸 수 있다고 적혀 있음 |
| OpenAI | `https://api.openai.com/v1` | https://developers.openai.com/api/reference/resources/chat | `POST https://api.openai.com/v1/chat/completions` |
| Anthropic | `https://api.anthropic.com/v1` | https://platform.claude.com/docs/en/api/openai-sdk | OpenAI SDK 호환 계층의 주소. 모델을 시험·비교하는 용도가 주목적이라고 적혀 있음. `/models` 가 이 계층에서 되는지는 이 문서에 없음 |
| Google Gemini | `https://generativelanguage.googleapis.com/v1beta/openai` | https://aistudio.google.com/docs/openai | OpenAI 호환 주소. 모델 목록은 `<주소>/models` |
| xAI | `https://api.x.ai/v1` | https://docs.grok.com/docs/guides/chat-completions | 공식 예제가 OpenAI SDK 의 `base_url` 로 이 주소를 쓰고 `https://api.x.ai/v1/chat/completions` 를 부름. "OpenAI 호환"이라는 문장은 읽은 문서에 없음. 모델 목록 경로는 확인하지 못함 |
| DeepSeek | `https://api.deepseek.com` | https://api-docs.deepseek.com/ | OpenAI 와 호환되는 형식이라고 적혀 있음. `GET /models`, `POST /chat/completions` |
| Groq | `https://api.groq.com/openai/v1` | https://console.groq.com/docs/openai | OpenAI 클라이언트 라이브러리와 대부분 호환되게 만들었다고 적혀 있음 |
| Together AI | `https://api.together.ai/v1` | https://docs.together.ai/docs/openai-api-compatibility | OpenAI REST API·SDK 와 호환된다고 적혀 있음 |
| Fireworks AI | `https://api.fireworks.ai/inference/v1` | https://docs.fireworks.ai/tools-sdks/openai-compatibility | OpenAI Python 클라이언트를 쓸 수 있다고 적혀 있음 |

모델 목록이 확인되지 않은 서비스(Anthropic, xAI)는 "연결 확인"에서 목록을 주지 않는다고 나올 수 있습니다. 그때는 모델 ID 를 직접 넣어 씁니다.

## 넣지 않은 것

| 서비스 | 이유 |
|---|---|
| Mistral | 공식 문서(https://docs.mistral.ai/api/ 와 chat·models 엔드포인트 쪽, 시작 안내 쪽)에 `https://api.mistral.ai/v1/chat/completions` 경로는 있지만 OpenAI 호환이라고 적힌 곳을 찾지 못함 |

목록에 없는 서비스는 "직접 입력"으로 주소를 적어 추가할 수 있습니다.

## 출발점을 더하거나 고칠 때

1. 그 서비스의 공식 문서에서 OpenAI 호환 주소를 직접 읽습니다. 기억이나 다른 글의 인용으로 적지 않습니다.
2. `src/lib/chat/types.ts` 의 `SERVICE_PRESETS` 와 이 표를 함께 고치고, 문서 주소와 확인한 날을 적습니다.
3. `npm test` 가 두 곳의 주소가 같은지 확인합니다.
