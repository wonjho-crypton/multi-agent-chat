# Multi Model Chat

English · [한국어](README.ko.md)

Ask Claude Code, Codex, Gemini and other AI tools the same question at once and compare their answers side by side. You can also have them hold a meeting on one topic and write up the result.

It calls the AI tools you have already installed and logged in to on your computer, using those logins. You open it in your browser, and it runs only on your own computer.

Supported: Claude Code, Codex, Antigravity, Grok Build, GitHub Copilot, Hermes Agent and OpenClaw, plus OpenAI-compatible model services such as oMLX, Ollama, LM Studio, OpenRouter, the Gemini API and Perplexity.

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
- Windows: support is in the code but has not been tried on a real Windows PC yet. Tools installed with npm (`.cmd` files) are started without going through a shell, and a question too long for the Windows command line is passed to Claude Code and Codex on standard input.
- Linux: should work, not tested.

## Safety in one paragraph

The server listens only on `127.0.0.1` and has no login of its own, so do not expose it to other devices. The tools run on your computer under your account and can create and edit files in their work folder. Chats and settings (including any API keys you enter) stay in `~/.multi-model-chat/`. Details are in the [usage guide](docs/USAGE.md#safety).

## More

- [Usage guide](docs/USAGE.md): settings, chat, meetings, steps, cost, data, safety, environment variables, development
- [Service addresses and sources](docs/SERVICES.md) (Korean)
- [Logo sources](public/brands/SOURCES.md) (Korean)

License: [MIT](LICENSE).
