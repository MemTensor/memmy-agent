# Memmy SideDive 2.0 Experimental

**English** · [简体中文](https://github.com/MemTensor/memmy-agent/blob/sidedive-experimental/README.zh-CN.md)　|　[Run from source](#run-from-source) · [Models and costs](#models-and-costs) · [Mac developer guide](docs/sidedive-mac.en.md)

Tell Memmy what you want to do on your Mac. SideDive can point out a field, click it and type for you. Speak or type while it works to add a detail, change your mind or take over.

![SideDive highlights the meeting time, moves it to 2:30, changes it to 3 and stops before sending the invitation](docs/media/sidedive/voice-en.gif)

*Scripted example with a sample calendar and the SideDive panel. No live model was used.*

> **Experimental branch · macOS 14 or later · Apple silicon recommended**
>
> [`sidedive-experimental`](https://github.com/MemTensor/memmy-agent/tree/sidedive-experimental) is available as source code. The internal build number is `2.0.0`. There is no installer for this branch. For the regular Memmy app, see [main](https://github.com/MemTensor/memmy-agent/tree/main).

## Run from source

Install Node.js 22 or later, npm and the Xcode Command Line Tools with Swift 6.1 or later. The first run downloads dependencies and compiles the native Mac helper.

```bash
git clone --single-branch --branch sidedive-experimental https://github.com/MemTensor/memmy-agent.git memmy-sidedive
cd memmy-sidedive
cp .env.example .env
npm ci
npm ci --prefix App/memmy-agent
node scripts/internal/mac/side-dive-local.mjs --build
```

Source builds default to the **international edition**. Sign in with an email address or configure your own model. On subsequent runs, double-click **启动 Memmy SideDive.command** in the checkout. The development app uses a separate data directory.

If your checkout is set to the China edition, sign out and quit the development app before switching. Set `MEMMY_APP_EDITION=intl` in the root `.env` and rerun the last command. See the [development guide](docs/sidedive-mac.en.md) for other options.

### Try it in a blank document

1. Complete Memmy setup by signing in or configuring your own model. Open **SideDive** in the sidebar and choose a model for SideDive. You still need to enter the main app if you already use Codex.
2. Review the requests for Screen Recording, device control and microphone access. You can leave Computer History off. Select **Open SideDive**.
3. In a blank document, say “Type ‘Meet on Friday at two’ and leave the cursor there.” Then say “Actually, change it to three.” Check the text in the document. Use sample data for your first task.

![SideDive in the Memmy sidebar and the settings for keyboard shortcut, speed and model](docs/media/sidedive/settings-en.png)

Press **⌥ Space** to open the panel, **⌘ D** to switch between speech and text, and **Esc twice** to stop a task. Stopping does not undo clicks or edits the app has already received. Close the panel or quit Memmy when you finish.

## Models and costs

![SideDive model chooser with Local Codex, Qwen Omni, and Memmy Cloud or your own model](docs/media/sidedive/models-en.png)

| Option | What you need | Processing and usage |
| --- | --- | --- |
| Local Codex | A signed-in Codex installation with access to `sd-fast` realtime sessions | Memmy uses your local sign-in to connect to OpenAI. Your account quota applies, including possible usage during connection checks. |
| Qwen Omni | A realtime model ID, endpoint and API key under **Use my own model** | The same provider handles screen images and speech. Its rates apply. |
| Memmy Cloud | A signed-in Memmy account with credits | Memmy provides the task model and speech service. Usage consumes Memmy credits. |
| Your own compatible model | A model supporting images and streaming Chat Completions, plus a compatible realtime transcription service | The speech service receives the audio. The model receives text and relevant screen images. Each provider may charge separately. |

Speed, speech recognition and control accuracy vary. If the connection fails, SideDive asks you to check the selected service. It will not switch providers during a task. Codex is installed separately. Access depends on your account and client version.

## Screens, speech and memory

Actions run on your Mac. The selected services can receive screen images, instructions, audio or transcripts for the task. Close windows containing passwords, customer information or private messages, including those on other displays.

Memmy can save task text, summaries and preferences locally. Memory processing and retrieval can use configured remote services. Relevant excerpts may reach the selected model. Closing the panel leaves saved memories in place. See [data and cleanup](docs/sidedive-mac.en.md#data-and-cleanup).

## Development and feedback

With several displays, check which window received the input. After a connection loss, you may have to repeat part of an instruction. A model can miss details or click the wrong control. Review recipients and content before sending or submitting anything.

- The [Mac developer guide](docs/sidedive-mac.en.md) covers permissions, source files, checks and troubleshooting.
- To [report an issue](https://github.com/MemTensor/memmy-agent/issues), include `SideDive`, the commit, macOS version, model, steps and observed result. Omit keys, sign-in files, raw recordings and logs with private data.
- [MIT license](LICENSE) · [Native helper attribution and license](App/native-computer-use/LICENSE.upstream). Thanks to [open-codex-computer-use](https://github.com/iFurySt/open-codex-computer-use), [OpenClaw](https://github.com/openclaw/openclaw), [hermes-agent](https://github.com/NousResearch/hermes-agent), [nanobot](https://github.com/HKUDS/nanobot) and [all contributors](https://github.com/MemTensor/memmy-agent/graphs/contributors).
