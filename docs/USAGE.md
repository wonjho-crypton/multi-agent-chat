# Usage guide

English · [한국어](USAGE.ko.md) · [Back to README](../README.md)

## Requirements

- Node.js 22.6 or later
- Install the tools you want to use yourself: `claude`, `codex`, `agy`, and if you have them `grok` (Grok Build), `copilot` (GitHub Copilot CLI), `hermes` (Hermes Agent), `openclaw` (OpenClaw). This app does not install tools.
- GitHub Copilot is logged in with `copilot login` (a GitHub account login). This app does not borrow the `gh` token. Hermes Agent has no login command; it can be used when `hermes status` shows a model. OpenClaw is set up with its own commands (model and provider); this app runs `openclaw agent exec` and reads the model list from `openclaw models list --json`. The current OpenClaw (2026.12.x) needs Node.js 24.16 or later; with Node 22, npm installs an older version that has no `agent exec`. Checked on a second Mac with OpenClaw 2026.12.9 and local models (oMLX, LM Studio). If OpenClaw runs under a different Node.js than the one on your PATH, point `MMC_OPENCLAW_BIN` at a launcher that starts it.
- Log in to each tool (your subscription) in a terminal beforehand, or with "Log in" on the settings screen. That button only runs the tool's own login command (`claude auth login`, `codex login`, `agy login`), and the login is completed on that company's own page. This app does not read, store or relay tokens or auth files.
- A tool that is not found on PATH is shown as "Not installed" and cannot be selected. One tool is enough.
- Model services are optional. On the settings screen you can add several servers that have an OpenAI-compatible address (`/chat/completions`), such as Ollama, LM Studio, OpenRouter, OpenAI, Anthropic or Google Gemini. Added services can be selected next to the tools.

## Run

```sh
npm install
npm run build
npm start
```

Open http://127.0.0.1:3210 in a browser. Use `npm run dev` while changing the code.

Tools and models are chosen on the settings screen. The gear button in the header opens it. On the first run, when there are no saved settings and no chats, the settings screen opens first and "Start" enters the chat.

1. Choose the screen language (한국어 / English) at the top. At first it follows the browser language.
2. Each tool is one row. The login state (Logged in / Login needed / Not installed / Could not check) is under the name, and the model chip and the on/off switch are on the right. With "Login needed" a "Log in" button appears. Pressing it shows "Waiting for login", and if the tool prints an address, that address appears under the row. The state changes when you finish logging in in the browser. The login command is ended after 5 minutes or when you cancel.
3. Press the model chip to see the model list and the thinking levels. When nothing is set, the chip shows the model that will actually be used, or "Default" when the tool does not say.
4. Turn off the switch of a tool you do not use. A tool that is off, or not installed on this computer, does not appear above the input box or on the meeting setup screen (it stays in settings).
5. To use a model service, press + next to "API services" and choose a starting point. Starting points are grouped into local servers (oMLX, Ollama, LM Studio, llama.cpp, vLLM), cloud services (OpenRouter, OpenAI, Anthropic, Gemini, xAI, DeepSeek, Groq, Together AI, Fireworks AI, Perplexity) and a custom address; they only fill in the server address. The sources of the addresses are in [docs/SERVICES.md](SERVICES.md). Check the name and address, enter an API key if the server requires one, and add it.
6. Press the chevron at the end of a row to expand it. There you choose whether it is selected in new chats and which models the picker shows (hide models, add a model ID, enter a context length). For a service, this is also where you edit the name, address, API key and prices and press "Check connection". It shows the number of models read, or the reason it failed.

One service can also be given through environment variables. It appears first in the service list with the name "Local". Values saved on the settings screen take priority.

```sh
MMC_OPENAI_BASE_URL=http://localhost:11434/v1 MMC_OPENAI_MODEL=<model name> npm start
```

## Usage

The picture at the top left is this app's mascot. It looks at the running answers in the whole app and shows resting, thinking, working, compacting a chat, busy (three or more answers running at once) and very busy (five or more). Pressing it opens the list of running answers. "Compacting" appears only when Claude Code reports that it is shortening a long chat. Replace the pictures in `public/mascot/` (`rest`, `thinking`, `working`, `compress`, `busy`, `tired`, `done`.png) to use different ones.

The picture next to a tool name is a logo that points to that tool (Claude Code, Codex, Antigravity). They are not this app's trademarks; trademarks belong to their owners. Sources are in [public/brands/SOURCES.md](../public/brands/SOURCES.md). A model service is shown with a badge made from the first letter of its name and a color derived from the name, not a logo.

### Chat

- Above the input box, select one or more tools to answer, and send a message. The answers appear side by side, one column per tool.
- Choose the model and thinking level from the chevron next to the tool name. If you do not choose, the default from the settings screen is sent; if there is none, no model is named and the tool's own default model is used.
- The picker and the answer header show the model, thinking level and context length on one line. The thinking level appears only when the model accepts one, and the context length only when it is known.
- When you send again in the same chat, each tool continues its own session. Earlier answers from other tools that a tool has not seen are put in front of the question ("N earlier" in the answer header).
- With two or more answers, you can pick one tool to synthesize them.
- You can attach images and files (PDF, office documents, text files). Tools receive the file path; model services receive only the contents of text files.

### Phones and touch screens

Use the list button at the top left of a narrow screen to open conversations and meetings. On a wide touch screen, the arrows collapse and expand the conversation list on the left. On iPhone, use Safari’s Share menu to add the site to your Home Screen with the waving mascot icon. If the old icon persists, add the same address again.

### Meeting

- In "Meeting room" in the conversation list, choose only the participants and open the room. The topic is the first message you send in the room.
- Participants speak once each in seat order, and then it is your turn. Sending a message runs one more round.
- Press a seat in the participant row to turn it off or on. A seat that is off does not speak in that round.
- The small button at the end of the participant row changes the speaking order and each seat's tool and model, also during a meeting. The order changes from the seats that have not spoken yet once the current remark ends, and the model from that seat's next remark. When a remark fails because a limit is used up and the meeting stops, change that seat to another model and press "Resume" to run that turn again.
- The speaking-order button at the end of the participant row switches between "one at a time" and "all at once". With "all at once", the seats that are on answer together and do not see each other's answers of that round. It changes from the next turn that starts; if only some seats fail, "Resume" reruns only those seats. On a narrow screen with five or more seats, this button is inside the "Participant order and models" panel.
- On the meeting setup screen, change the mode to "Agent meeting" to set a goal (required), rules (optional), the maximum rounds (1–12, default 5) and a facilitator (one tool or model service). When you send the topic in the room, the facilitator opens the meeting, decides after each round whether to continue and the next round's speaking order, seats and issue, and writes the conclusion. At the maximum number of rounds it goes to the conclusion without asking.
- Choose **Interrupt now** to stop unfinished responses and restart those seats with your correction and the conversation so far. Completed replies and actions already taken remain in place. In an open meeting, use **Queue after this answer** for a separate question. Questions marked **Waiting for answer** run in order even after stopping and resuming.
- Select **Run a relay after the meeting**. With an empty goal, the first message is the mission. Under **Relay team**, select models and roles separately from the meeting participants. Leave this empty for the facilitator to assign participants. The lead may add or omit roles within the configured team. Include a tool that can create files.
- Once the decision is made, the facilitator leads 2–8 steps. Switch between **Meeting decision** and **Relay work** in the same room. Work does not consume discussion rounds. The lead can request one revision. Expand **Files reviewed** to download results. Only the first topic runs the relay. Work uses the selected tools’ permissions. Publishing and deployment require separate approval.
- In an existing agent meeting, select **Send only to the facilitator this time** above the input to get a single response without changing the participants. The option clears after sending.
- Click any seat, including the facilitator, to let it rest. With the facilitator off, each active participant replies once. A single active seat handles a request alone. Turn on at least one seat to send. Resting a seat does not cancel work already in progress.
- After a meeting ends, the next request starts a fresh set of assignments if the facilitator and a participant are active. Even after round 5 of 5, the new request starts at 1 of 5. Previous remarks stay in the transcript. Use **Resume** to continue an interrupted round.
- Agent meetings continue on the server when the screen is closed. If a model fails, it rests. The lead can delegate unfinished work, and a participant can take over for a failed facilitator. Completed steps are retained. The app pauses if no eligible replacement remains or a decision or authorization is missing. Use **Resume** after a manual stop.
- After an auto meeting, expand any round above the latest conclusion to read the discussion. Select an excerpt to jump to the full entry. Its row in the list gets a flag mark. No separate notification is sent.
- The icon buttons on the right of the input row run the meeting (hover to see the names). "Once more" runs another round without a message, and "Assign writing" (the document-with-pen icon) opens a panel to choose the writer and what to make. "Stop" appears while it runs and "Resume" in the same place after it stops.
- The + on the left of the input row attaches images and files. They can be attached to the topic, later messages and the task of a steps run, and go to every seat that is on in that turn (path for tools, text file contents for model services).
- Meetings can create files. A seat held by a command-line tool runs in that meeting's work folder, so when you ask in a message it makes and edits files such as Excel, PowerPoint and Word itself. A seat held by a model service has no tools: it cannot create files and gives only opinions and text (it writes what should go into a file in its answer).
- In "Assign writing", choose one seat of the meeting (seats that are off and the facilitator included) or one model that is not in the meeting as the writer, choose what to make from minutes, Word, Excel and PowerPoint, and add an extra instruction if needed. The writer receives every remark made so far. Word, Excel and PowerPoint can be given only to a command-line tool; a model service can be given only the minutes (text). While an auto meeting is running, the same button sets who will write the conclusion.
- Files that appear or change in the work folder during a remark are listed under that answer, and the files button in the header shows the full list for download. Hidden and temporary files left by tools are not shown. Select a file or attachment to open a panel on the right or a full-screen view on a phone. Markdown, text, PDF and common images have previews. For Word, Excel and PowerPoint, use Save or Open in app when available. On an iPhone home screen, use the share sheet or open the conversation in Safari if sharing is unavailable. Close or Esc returns to the conversation. In an "all at once" turn, files that cannot be tied to one answer appear separately as "Files from this turn".
- There is one work folder per meeting, at `~/.multi-agent-chat/work/<first 8 characters of the chat ID>` (change the root with `MMC_WORK_DIR`). You can also open a file directly by the absolute path written in the answer.
- Example: discussing a travel plan with several models.

### Steps

- On the meeting setup screen, change the mode to "Steps" and set a tool and a task for each step.
- Write it as text, such as "Claude plans, Codex writes the script, Agy reviews", and press "Split into steps"; it is split by rules (no model is called). You can edit the result. Korean sentences are split the same way.
- The small button at the end of the step row changes the tool and model of each step (the order of steps does not change).
- The result of a step is passed to the next step. All steps share one work folder made for that run.
- Example: splitting a video production into planning, script and review.

### Settings

- The screen language is Korean or English and is saved in `settings.json`. Text sent to models, such as the meeting, facilitator and step prompts, is also written in the selected language. Text in chats that are already saved stays in the language it was written in.
- The login state is read with the tool's status command (`claude auth status`, `codex login status`, `agy login --status`). Only whether it is logged in is used from that output; account details are not kept on the screen, in API responses or in logs.
- An expanded tool row has "Accounts". The first line, "This computer's login", is the login the tool uses in the terminal. For Claude Code and Codex, "Add account" adds more subscription accounts (up to 8 per tool). You type the name yourself (for example Personal, Work).
- An added account uses its own settings folder: `<MMC_HOME>/accounts/<tool>/<id>` (mode 0700). The app passes that folder to Claude Code as `CLAUDE_CONFIG_DIR` and to Codex as `CODEX_HOME`, and runs the tool's own login command. The tool creates its auth files in that folder; the app does not read them. Antigravity has no official way to take a separate settings folder, so it has no "Add account".
- The circle on an account line selects the one account in use. The login state, model list, default model and remaining limits come from the selected account. An answer shows an account name only when it was sent with an added account.
- A tool's session belongs to its settings folder. If you change the account during a chat, the message goes to a new session of that account, with the earlier questions and answers that account has not seen placed in front of it. When you switch back, the first account's session is resumed. An answer that is running finishes with the account it started with.
- The app does not switch to another account when a limit is reached. You choose the account.
- Log out with the button on a logged-in account line; it asks for confirmation. It runs `claude auth logout`, `codex logout` or `agy logout` with that account's folder. Logging out of "This computer's login" also logs out the terminal and other programs that use that login. It is refused while that tool is answering.
- Removing an added account logs it out and then deletes only that account's folder. If the logout fails, nothing is deleted. "This computer's login" cannot be removed, and the app never deletes that login's folder.
- Logging in, logging out, adding and removing accounts work only on a screen opened on the computer that runs this app (address localhost, 127.0.0.1 or [::1]). A screen opened under another name shows "Log in on the computer running this app" where the button would be.
- Saved values are used from the next message you send. An answer that is running finishes as it is. Seats of a meeting that is already open stay even if you turn the tool off.
- For a tool with a default model set, that model name is sent even if you do not choose a model. The default thinking level is used only when the model being sent accepts that value.
- The model list in an expanded row shows each model's context length and the range of thinking levels it accepts. The context length shown is only a value the tool reported after a run, a value in the model list, or a value you entered; it is empty when unknown. The pencil button on a model row lets you enter the token count yourself (`200K` or `1M` also work). A value you enter is used first and is marked "set by hand". Where the values are read from is in [docs/SERVICES.md](SERVICES.md).
- A model ID you enter must start with a letter or digit and may contain only letters, digits and `. _ : / @ + - [ ]` (up to 200 characters). The app does not check that the model exists. If it does not, that run ends with the tool's error.
- Up to 20 services. A name is required (up to 40 characters) and cannot be the same as a tool or another service. The server address must start with `http://` or `https://`.
- API keys are saved per service and are not shown again after saving (only "saved" is shown). "Clear key" removes one. Changing the server address removes the saved key of that service. A key is sent only to the address of its service. The key from the environment variable is sent only to the address from the environment variable.
- Turning a service off or deleting it removes it from the targets you can send to. Old chats that it answered still open, and the answers keep the service name from the time they were sent. A meeting seat held by a service that was turned off keeps running, as with a tool that was turned off. A seat of a deleted service leaves the error "This service was removed in Settings" on its turn and the meeting moves on to the next seat. A steps run stops at the step of a deleted service.
- The address of a service set by environment variable (`MMC_OPENAI_BASE_URL`) cannot be changed or deleted on the settings screen. You can turn it off or set its default model and prices.
- A `settings.json` from the previous version (the format with a single server) is read as it is. That server becomes the first service, named "Local", and the file changes to the new format the next time you save settings.
- If the settings file is broken and cannot be read, the app shows an error; it does not fall back to defaults. Fix or delete the file.

### Model services (OpenAI-compatible servers)

- Streaming requests go to `/chat/completions` at the server address. The model list is read from `/models`; if it cannot be read, only the default model is shown.
- A server that gives no model list can still be used. When "Check connection" says so, enter the model ID yourself.
- These servers do not remember the chat, so every time you send again in the same chat, all earlier messages and answers exchanged with that service are sent again. In meetings and steps, only the one prompt of that turn is sent.
- Only text is sent. If you attach a text file (txt, md, csv, json, code and so on), its contents are added to the prompt. Up to 20,000 characters per file and 40,000 per request are included, and the prompt and the top of the answer say when something was cut. Images and other files (PDF, office documents) cannot be sent; their names appear above the answer as "Not sent to this service".
- They cannot read or change files. In meetings and steps runs, a seat given to a service cannot create files in the work folder and gives only its answer text (the request also tells it that it has no tools). In a steps run that answer text is passed to the next step.
- If the server is down or returns an error, that run ends with an error and the reason the server gave appears in the answer column. The app does not switch to another model or service.
- If a newly added service returns more than 30 models, only the default model is shown at first. Choose which to show in the model list in settings (up to 200). "Show all" turns them all on at once. With more than 12 models, a search box appears in the settings list and in the chat's model picker.
- If the model name you chose and the name the server says answered differ, both are shown.

## Cost display

- The header of a meeting room shows the cost total and, for each tool or service taking part, a limit bar (subscription tools) or its logo with cost or tokens (everything else). On narrow screens only the total and the tightest limit are shown. Press it to see tokens, cost and limits per target.
- "est." before the total means it includes amounts that are not real charges. It appears without "est." only when every amount is a real charge reported by the service.
- Token counts are the values the tool printed. Values a tool does not give are left empty, not filled with 0. For a model service, token counts appear only when the server sends usage at the end of the stream.
- The cost of a tool is calculated only for models in the price table in `src/lib/chat/pricing.ts`. If the tool reports a cost itself, that value is used. When you use a subscription, this amount is not what you are billed; it is what the same tokens would cost through the API. A `+` after the total means some runs with unknown cost are included.
- Subscription limits are always written as the amount left (%). They are read from the limit information Claude Code prints while answering, from Codex session records, and for Antigravity from `agy usage --json` (a command that calls no model) after an answer ends. They are updated when an answer ends, so changes in between are not visible.
- Antigravity has separate limits per model group (Gemini / Claude · GPT); the values of the group the answering model belongs to are shown.
- The tool rows in Settings also show, per window (5-hour, weekly), the amount left and the time until it resets. Antigravity is asked again when Settings opens. Claude Code and Codex have no official command to ask without running, so the values from their last answer are shown together with how old they are. A value whose reset time has passed is not shown, and a window with no evidence stays empty.
- The price table holds values checked on the date written in it. When prices change, the table must be edited.
- The cost of a model service does not use the price table. If the service reports the real charge in its response (OpenRouter's `usage.cost`), that value is used as "Cost". Otherwise it is calculated only when you enter that service's input and output prices (dollars per million tokens) in settings, and is marked "Estimate". With the prices empty, only tokens are shown. The prices you enter apply equally to every model of that service.

### Cost assumptions

- **Equivalent** (subscription tools: Claude Code, Codex, Antigravity, Copilot): what the same tokens would cost at the vendor's public API price. It has nothing to do with the subscription fee or what you are billed. Models not in the price table show tokens only.
- **Estimate** (model services with prices you entered): input tokens × input price + output tokens × output price. Cache discounts, separate prices for thinking tokens, per-request fees and free allowances are not taken into account. On a free tier (for example the Gemini free tier) the real charge is 0, but if you entered prices the estimate is still calculated with them.
- **Cost** (real charge): the amount the service says it charged for that request. Today only OpenRouter reports it.
- **Local models** (oMLX, Ollama, LM Studio, …) and Hermes Agent: no amount unless you enter prices (electricity and the like are not counted).
- Tools or servers that report no token counts cannot be priced either; the total then gets a `+`.

## Using it on another computer

Install the app on each computer. Clone the repository, run it on that computer, and log in to the tools there.

```sh
git clone <this repository's URL>
cd multi-agent-chat
npm install
npm run build
npm start
```

- Install the tools (`claude`, `codex`, `copilot`, …) on that computer and log in there. Logins do not move between computers.
- Settings (`settings.json`, including API keys) and chat history (SQLite) are kept per computer in `~/.multi-agent-chat/`. They are not in the repository. To move them, copy that folder yourself with the server stopped (it contains API keys, so copy it safely).
- Operating systems: checked on macOS. Linux should work the same way but has not been tested. On Windows, tools installed with npm (`.cmd` files) are started by reading the file npm made and running the program inside it directly, without a shell, so special characters and line breaks in a question are passed as they are. Windows limits a command line to about 32,000 characters; a longer question goes to Claude Code and Codex on standard input, and for other tools the run stops with an error instead of being cut. An earlier version passed the test suite on Windows 11 and returned a real Codex response. The new v0.4.0 meeting features still need a Windows PC test. In PowerShell, set environment variables like this: `$env:MMC_OPENAI_BASE_URL="http://localhost:11434/v1"; npm start`.
- Opening a server running on one computer from another computer's browser is not recommended (see "Safety"). The server listens only on `127.0.0.1`, so if you must, use a private network only you can reach, as in "Open it only inside Tailscale" below.

### Open it only inside Tailscale

> Not tried yet. Screenshots will be added after it has been tried.

Use this to open the app only from your own Tailscale devices (phone, laptop). The server still listens only on `127.0.0.1`; Tailscale forwards to it on this computer.

1. Start the app on the server computer (`npm start` or `npm run app`).
2. On the same computer, run `tailscale serve --bg 3210`. The first time, it asks you to turn on HTTPS in the Tailscale admin console. It then shows an address like `https://<computer>.<tailnet>.ts.net`.
3. Tell the app that name and restart the server, for example `MMC_ALLOWED_HOSTS=mypc.tail1234.ts.net npm start` (PowerShell: `$env:MMC_ALLOWED_HOSTS="mypc.tail1234.ts.net"; npm start`).
4. Open that address in a browser on another device. On a phone, "Add to Home Screen" opens it like an app.

- **Do not use Funnel (`tailscale funnel`).** It lets anyone on the internet in, and this app has no login, so they could run tools and create files on your computer.
- To stop, run `tailscale serve reset`.
- Tool logins and logouts work only on the server computer's own screen.

## Where data is stored

The default location is `~/.multi-agent-chat/` (if the old-name folder `~/.multi-model-chat/` exists, that folder is used as is).

- `chat.sqlite3`: chats, questions, answers, meeting records
- `uploads/`: attached images and files
- `work/`: folders the tools work in (`work/chat` for chat; one per chat for meetings and steps runs: `work/<first 8 characters of the chat ID>`). Files made in meetings are here.
- `runs/`: output files of running tools
- `settings.json`: values saved on the settings screen (file mode 0600). If you saved a service's API key, it is in this file as it is.

To delete one chat, press the trash icon at the end of its row in the conversation list. That chat's records, files attached only to that chat, run output files and the work folder of a steps run are deleted. A meeting's work folder and the files in it are kept (only an empty folder is removed). When asking whether to delete, the row says how many files were made and whether they are kept or deleted too. A chat that is answering or a meeting that is running can be deleted after it is stopped. Files also attached to other chats, and session records the command-line tools keep on their own side, are not deleted.

To delete everything, stop the server and delete this folder.

## Safety

- There is no login that controls who can open this app. The server listens only on `127.0.0.1`. Do not open it to other devices or the internet. Anyone who knows the address would be able to run the tools under your account.
- "Log in" on the settings screen is not a login to this app; it runs the login command each tool already has. You log in on that company's page, and the app does not read, store or relay tokens or auth files. The server starts a login command only for a request from a screen opened on this computer.
- A tool is a program that runs on this computer under your account, with permission to read and write files in the work folder on its own. When you ask for a file in a meeting, it really creates and edits files, and runs commands and installed skills on the way. The arguments are as follows (`buildCliCommand` in `src/lib/chat/cliStream.ts`).
  - Claude Code: `claude -p <text> --output-format stream-json --verbose --include-partial-messages --permission-mode auto`
  - Codex: `codex exec --json --skip-git-repo-check -c sandbox_mode="workspace-write" -C <work folder> -- <text>`
  - Antigravity: `agy -p <text> --output-format stream-json --mode auto --add-dir <work folder>`
  - Grok Build: `grok -p <text> --output-format stream-json --permission-mode auto --cwd <work folder>`
  - GitHub Copilot: `copilot -p <text> --output-format json --allow-all-tools --assisted-approval --no-ask-user --no-auto-update --add-dir <work folder>`
  - Hermes Agent: `hermes chat -q <text> --format stream-json --in <work folder> --source tool`
  - OpenClaw: `openclaw agent exec --cwd <work folder> --json [--model <model>] [--thinking <level>] -- <text>`
- The work folder for chat is `~/.multi-agent-chat/work/chat` by default. If you give another folder with `MMC_CWD`, the tools can change files in that folder.
- In meetings and steps runs, a tool runs with that chat's work folder (`work/<first 8 characters of the chat ID>`) as its current folder, and Codex also gets `-c sandbox_workspace_write.network_access=true`, so it can use the network.
- The app does not confine the tools beyond these arguments. Whether a tool can change files outside the work folder or run commands depends on its own permission mode (`workspace-write` for Codex, auto for Claude Code and Antigravity). Use it on the assumption that a tool can change other files on this computer too.
- Meeting requests say that sending things out (such as mail) and deleting are done only when the user asked for it directly. That is an instruction to the model, not a barrier.
- Text and attached files sent to a tool go to that tool's company servers. Text sent to a model service goes to that service's server address. If you give an address outside your computer (for example OpenRouter or OpenAI), the text goes there.
- A service's API key is put only in the request header (Authorization) going to that service. It is not left in the chat DB, on the screen, in API responses or in error text. A key saved on the settings screen is in `settings.json` without encryption.
- API requests are accepted only from this app's own screen (Host is localhost or 127.0.0.1, and same origin). Downloads of the files made go through the same check, and paths outside the work folder, symbolic links and hidden files are not served.

## Environment variables

All optional. For values such as whether a tool is on, default models and server addresses, what is saved on the settings screen takes priority over environment variables.

- `MMC_HOME`: data folder. Default `~/.multi-agent-chat` (if the old-name folder `~/.multi-model-chat/` exists, that folder is used as is)
- `MMC_DB`: SQLite file path. Default `<MMC_HOME>/chat.sqlite3`
- `MMC_UPLOAD_DIR`: attachment folder. Default `<MMC_HOME>/uploads`
- `MMC_WORK_DIR`: root of the work folders. Default `<MMC_HOME>/work`
- `MMC_RUN_DIR`: run output folder. Default `<MMC_HOME>/runs`
- `MMC_CWD`: folder the tools work in for chat. Default `<MMC_WORK_DIR>/chat`
- `MMC_CLAUDE_BIN`, `MMC_CODEX_BIN`, `MMC_AGY_BIN`, `MMC_GROK_BIN`, `MMC_COPILOT_BIN`, `MMC_HERMES_BIN`, `MMC_OPENCLAW_BIN`: paths of the tool executables. By default they are found on PATH.
- `MMC_CODEX_SESSIONS_DIR`: Codex session record folder (where limit usage is read). Default `~/.codex/sessions`
- `MMC_TOOL_HOME`: home folder from which tool settings (`.claude/settings.json`, `.codex/config.toml`) are read. Default is your home
- `MMC_ALLOWED_HOSTS`: Host names to accept besides localhost and 127.0.0.1 (comma separated). Login is still started only from localhost, 127.0.0.1 or [::1].
- `MMC_OPENAI_BASE_URL`: server address of the "Local" service. Starts with `http://` or `https://` and includes `/v1`. Example `http://localhost:11434/v1`
- `MMC_OPENAI_API_KEY`: only when that server requires a key. Sent only to the address in `MMC_OPENAI_BASE_URL`.
- `MMC_OPENAI_MODEL`: default model of Local. If empty, the first model in the server's list

To change the port, run `npx next start -H 127.0.0.1 -p <port>`.

## Walkthrough

After starting, doing the following in order goes through each main feature once.

1. Chat: select two tools and send a message → the answers appear side by side → send once more in the same chat.
2. Meeting: open a room in "Meeting room" → turn one seat off → send a topic → when it says "Your turn", send a message → "Once more" → expand the cost in the header → with the document-with-pen button ("Assign writing"), give Word to one tool → download the file under the answer.
3. Steps: change the mode to "Steps", set two steps and send a task.
4. Settings: gear button → turn off one tool's switch → close, and that tool is gone from above the input box → turn it on again → press the model chip and change the model.
5. Model service: in settings, add a server with + next to "API services" → expand the row and press "Check connection" → close, select that service and send a message.
6. Language: at the top of settings, change to 한국어 → the screen text changes to Korean → change back to English.

## Development

```sh
npm run typecheck
npm run lint
npm test
```

The tests run with fake tools and fake HTTP servers and do not call real models.

To build separately without touching the `.next` of a running server, change the build folder, as in `MMC_DIST_DIR=.next-check npx next build` (give the same value to `next start` and `next dev`).

Screen text is in `src/lib/chat/i18n/ko.ts` and `en.ts`. A test fails when a key exists in only one of them.

## License

[MIT](../LICENSE).
