# Multi Agent Chat

[Release history](CHANGELOG.md) · [Contributor and agent instructions](CONTRIBUTING.md)


English · [한국어](README.ko.md)

Talk with local and frontier AI models in one window. Send one question to several of them and read the answers side by side, or open a meeting on a topic and let them exchange views. Use it to think a problem through together, brainstorm and collect ideas, and get the result as a document.

[![Choosing a facilitator, running an agent meeting, opening the report and assigning a reviewer](docs/demo/preview-en.webp)](docs/demo/multi-agent-chat-en.mp4?raw=1)

[**English demo · 1 min 4 sec · MP4, 9.55 MB**](docs/demo/multi-agent-chat-en.mp4?raw=1)

Choose who takes the minutes and set a goal for an agent meeting. Watch the facilitator assign roles, ask an agent to revisit a proposal and write the report. Then review the proposed relay tasks and choose who handles each step.

It calls the AI tools you have already installed and logged in to on your computer, using those logins. You open it in your browser, and it runs only on your own computer.

Supported: Claude Code, Codex, Antigravity, Grok Build, GitHub Copilot, Hermes Agent and OpenClaw, plus OpenAI-compatible model services such as oMLX, Ollama, LM Studio, OpenRouter, the Gemini API and Perplexity.

![Three tools answering the same question side by side](docs/images/chat.png)

## What it does

- **Chat**: pick several tools and models above the input box and compare their answers. Each answer shows the model that actually answered, tokens and time.
- **Meeting**: several tools speak in turn on one topic. You can join, turn seats off, add a participant midway, and ask one of them to write minutes or a Word, Excel or PowerPoint file.
- **Run a relay after the meeting** to turn the decision into tasks. Assign roles yourself or let the facilitator choose workers, hand off unfinished steps and review the files.

![A meeting with Claude Code, Codex and a local model, ending in minutes written by Codex](docs/images/meeting.png)

- **Preview**: Markdown, text, PDF and image files the tools make open in a panel on the right.

![The meeting minutes opened in the preview panel](docs/images/preview.png)

- **Steps**: give each step of a task (draft → review → tidy up) to a different tool.
- **Cost**: subscription limits and an estimated amount in dollars. OpenRouter's real charge is shown when it reports one. How amounts are estimated is in the [usage guide](docs/USAGE.md#cost-assumptions).

## Let an AI agent install it

If you use an agent such as Claude Code or Codex, paste this and let it do the install:

```text
Install https://github.com/wonjho-crypton/multi-agent-chat on this computer.
Follow the README's "Quick start", build it, then open it in an app window.
```

## Quick start

You need Node.js 22.6 or later and at least one of the tools above installed and logged in.

```sh
git clone <this repository's URL>   # from the green "Code" button on GitHub
cd multi-agent-chat
npm install
npm run build
npm start
```

Open http://127.0.0.1:3210. On the first run the settings screen opens, where you turn tools on or off, log in, and add model services.

### Use it as an app window

Run `npm run app` instead of `npm start` to open the app in its own window (Edge or Chrome, no address bar). Closing the window stops the server; if a tool is still answering, the server stops after that answer finishes. If a server is already running from `npm start`, the window opens on it and closing the window leaves that server running.

On Windows, run `npm run shortcut` once to add an icon to the desktop and the Start menu. After that, click the icon. The icon is created on that PC, so Windows does not show an "unknown publisher" warning. If you move the repository folder, run `npm run shortcut` again.

On macOS, closing the window does not quit Chrome right away; press Cmd+Q in the app window to quit it and stop the server.

## Updating

When a new version is out, a blue arrow icon appears at the top of the chat screen; click it to see what changed. The app asks GitHub for the latest release number once a day. Turn off "Check for new versions" in settings to stop it.

To update, stop the server and run these in the repository folder. Chats and settings are kept.

```sh
git pull
npm install
npm run build
```

## Operating systems

- macOS: tested.
- Windows: an earlier version passed the full test suite and returned a real Codex response on Windows 11. The new meeting features in v0.4.0 have not yet been tested on a Windows PC. Codex installed as the Microsoft Store app is found too. Tools installed with npm (`.cmd` files) are started without going through a shell, and a question too long for the Windows command line is passed to Claude Code and Codex on standard input.
- Linux: should work, not tested.

## Safety in one paragraph

The server listens only on `127.0.0.1` and has no login of its own, so do not expose it to other devices. The tools run on your computer under your account and can create and edit files in their work folder. Chats and settings (including any API keys you enter) stay in `~/.multi-agent-chat/` (if a folder from the old name, `~/.multi-model-chat/`, exists, that folder is used as is). Details are in the [usage guide](docs/USAGE.md#safety).

## More

- [Usage guide](docs/USAGE.md): settings, chat, meetings, steps, cost, data, safety, environment variables, development
- [Service addresses and sources](docs/SERVICES.md) (Korean)
- [Logo sources](public/brands/SOURCES.md) (Korean)

License: [MIT](LICENSE).
