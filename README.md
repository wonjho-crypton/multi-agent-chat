# Multi Model Chat

English · [한국어](README.ko.md)

A web chat that runs on your own computer. It sends one message to the AI command-line tools you already use (Claude Code, Codex, Antigravity, Grok Build, GitHub Copilot, Hermes Agent, OpenClaw) and to OpenAI-compatible model services (oMLX, Ollama, OpenRouter, Gemini, Perplexity and others), and shows the answers side by side.

![Three tools answering the same question side by side](docs/images/chat.png)

## What it does

- **Chat**: pick several tools and models above the input box and compare their answers. Each answer shows the model that actually answered, tokens and time.
- **Meeting**: several tools speak in turn on one topic. You can join, turn seats off, add a participant midway, and ask one of them to write minutes or a Word, Excel or PowerPoint file.

![A meeting with Claude Code, Codex and a local model, ending in minutes written by Codex](docs/images/meeting.png)

- **Preview**: Markdown, text, PDF and image files the tools make open in a panel on the right.

![The meeting minutes opened in the preview panel](docs/images/preview.png)

- **Steps**: give each step of a task (draft → review → tidy up) to a different tool.
- **Cost**: subscription limits and an estimated amount in dollars. OpenRouter's real charge is shown when it reports one. How amounts are estimated is in the [usage guide](docs/USAGE.md#cost-assumptions).

## Quick start

You need Node.js 22.6 or later and at least one of the tools above installed and logged in.

```sh
git clone <this repository's URL>   # from the green "Code" button on GitHub
cd multi-model-chat
npm install
npm run build
npm start
```

Open http://127.0.0.1:3210. On the first run the settings screen opens, where you turn tools on or off, log in, and add model services.

## Operating systems

Checked on macOS. Linux should work but has not been tested. Windows is not supported yet (WSL2 may work, untested).

## Safety in one paragraph

The server listens only on `127.0.0.1` and has no login of its own, so do not expose it to other devices. The tools run on your computer under your account and can create and edit files in their work folder. Chats and settings (including any API keys you enter) stay in `~/.multi-model-chat/`. Details are in the [usage guide](docs/USAGE.md#safety).

## More

- [Usage guide](docs/USAGE.md): settings, chat, meetings, steps, cost, data, safety, environment variables, development
- [Service addresses and sources](docs/SERVICES.md) (Korean)
- [Logo sources](public/brands/SOURCES.md) (Korean)

License: not decided yet.
