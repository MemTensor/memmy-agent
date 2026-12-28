<p align="center"><img src="docs/media/sidedive/sidedive-en.png" width="1120" alt="SideDive · Memmy 2.0 Experimental · macOS 14 or later"></p>

<p align="center"><strong>English</strong> · <a href="README.zh-CN.md">简体中文</a> · <a href="https://memmy.bot/sidedive/?utm_source=github&amp;utm_medium=referral&amp;utm_campaign=sidedive&amp;utm_content=experimental_en">SideDive website</a> · <a href="docs/sidedive-faq.md">FAQ</a> · <a href="#memory">Real-time memory</a> · <a href="#start">Quick start</a> · <a href="docs/sidedive-mac.en.md">Developer guide</a> · <a href="#how-to-contribute">Contribute</a> · <a href="https://x.com/MemTensor">X</a></p>

# Meet SideDive

SideDive is Memmy’s experimental open-source computer use agent for macOS. Speak or type a request. SideDive can point out the next step on your screen or take it for you.

What struck us when we first tried ChatGPT’s [Skydive](https://openai.com/index/meet-skydive/) was how naturally we could talk while it worked. You look at the screen, tell it what you want, and it gets started. If you change your mind halfway through, you can interrupt. It knows how far it got and can pick up from there.

We built SideDive so you can work that way with a model you already use. Choose [OpenAI sd-fast, Qwen Omni, Memmy Cloud or your own model](#models).

When you say “pick up where we left off,” you might mean something you worked on days ago with a different AI. With Local Codex, SideDive can use Memmy to [recall what you discussed and what you got done](#memory). When that gives it enough context, neither you nor SideDive has to hunt through old conversations across several apps.

<p align="center">
  <a href="https://memos-file.oss-cn-shanghai.aliyuncs.com/memmy/sidedive-experimental/Memmy-SideDive-2.0.0-Experimental.dmg"><img width="212" alt="Download for Mac" src="docs/media/sidedive/mac-en.png"></a><br>
  <strong>Memmy 2.0.0 Experimental</strong> · Apple silicon · macOS 14 or later · Email sign-in<br>
  <a href="docs/sidedive-mac.en.md#verify-the-download">Verify download</a> · <a href="https://raw.githubusercontent.com/MemTensor/memmy-agent/sidedive-experimental/docs/media/sidedive/Memmy-SideDive-2.0.0-Notices.zip">Software and third-party notices (ZIP)</a>
</p>

Already using Memmy? Quit and back up your app and data first. This build replaces Memmy and uses its existing local data.

<a name="demos"></a>

## <img src="docs/media/sidedive/chapter-demo.svg" width="30" align="absmiddle" alt=""> SideDive in action with three models

Watch SideDive work with OpenAI sd-fast, Qwen Omni and DeepSeek 1214. [Compare the recordings](docs/sidedive-demos.md) to see how each model locates controls, enters text and responds to changes on screen.

<table>
  <tr>
    <td width="33%" align="center"><a href="docs/sidedive-demos/codex.md"><img src="docs/media/sidedive/codex-en.png" alt="SideDive × OpenAI sd-fast" width="100%"><br>Adjust a layout</a></td>
    <td width="33%" align="center"><a href="docs/sidedive-demos/omni.md"><img src="docs/media/sidedive/omni-en.png" alt="SideDive × Qwen Omni" width="100%"><br>Fill text fields</a></td>
    <td width="33%" align="center"><a href="docs/sidedive-demos/memmy-cloud.md"><img src="docs/media/sidedive/memmy-cloud-en.png" alt="SideDive × DeepSeek 1214" width="100%"><br>Format text</a></td>
  </tr>
</table>

The recordings run at normal speed and include wait times. Each task is different, so the durations are not a speed comparison.

## <img src="docs/media/sidedive/chapter-why.svg" width="30" align="absmiddle" alt=""> Why we opened the source

Some people can’t use OpenAI services where they live. Others prefer a different provider because of cost or because they need to choose who can process audio and screen images from work.

**We believe that as models improve, other models will be able to match or surpass the experience Skydive offers today.**

During development we connected SideDive to OpenAI’s sd-fast real-time service. We used Skydive as a reference for three things we could observe on a Mac. How quickly does the first action happen? Does it hit the intended target? Can it keep a task on track across several steps?

We want to make it easier to connect more models. Developers can reuse the Mac tools for capturing screens, locating windows and controlling the keyboard and mouse. A fix to those tools can help every model that uses them. As models get better at understanding instructions and reading screens, the same tools can take on more complex tasks.

We also want you to be free to choose the right model for each task. That’s why we brought Memmy’s memory into SideDive. When you switch AI assistants, you can pick up where you left off without explaining past decisions and progress all over again.

<a name="models"></a>

## <img src="docs/media/sidedive/chapter-models.svg" width="30" align="absmiddle" alt=""> Choosing a model

**If your Codex account has access to OpenAI’s sd-fast real-time service, we suggest starting with Local Codex.**

There are four ways to connect and two ways to process voice and screen input.

### Real-time multimodal models

**OpenAI sd-fast** uses your existing Codex sign-in and quota. Choose **Local Codex** to connect SideDive to OpenAI’s real-time service. The model runs on OpenAI’s servers, where it processes audio and screen images. SideDive carries out the clicks, drags and keystrokes on your Mac.

With this setup, SideDive can search your memories in real time as it works. The other three options use Memmy’s standard memory search.

**Qwen Omni** is available through Alibaba Cloud Model Studio. We chose [Qwen3.8-Omni-Flash-Realtime](https://help.aliyun.com/zh/model-studio/qwen3-8-omni-flash-realtime) because it can receive audio and screen images throughout a session, handle interruptions and call tools. If you change your instructions, the model can use the new request and the latest screen to decide what to do next.

### Speech recognition and a vision model

**Memmy Cloud** comes with real-time speech recognition and a model that understands text and images. Sign in with a Memmy account that has credits available.

**Your own model** lets you choose speech recognition and vision services separately. The “OpenAI compatible” option describes the API format. Other providers can implement that format too.

The third demo uses DeepSeek 1214 through Memmy Cloud. The model available through the cloud service can change.

### Models and costs

| Option | What you need | Usage |
| --- | --- | --- |
| OpenAI sd-fast | Install Codex, sign in, then select **Use local Codex quota** to check for an `sd-fast` connection. | Counts against your Codex quota. The check itself may use quota. |
| Qwen Omni | Choose **Qwen Omni Realtime** under **Use my own model**. Enter the model ID, service URL and an API key for the same region. | Your provider bills you directly. |
| Memmy Cloud | Choose **Use Memmy Cloud** and sign in with credits available. | Uses Memmy credits. |
| Your own model | Choose **Use my own model** → **OpenAI compatible**. Configure a streaming model with image input and a real-time speech service. You can reuse compatible speech settings. | The two services are billed separately. |

[Model and speech setup](docs/sidedive-mac.en.md#models-and-speech) · [How screens, speech and memory are handled](docs/sidedive-mac.en.md#data-and-cleanup)

<a name="start"></a>

## <img src="docs/media/sidedive/chapter-start.svg" width="30" align="absmiddle" alt=""> Quick start

### First use

Open the [disk image](https://memos-file.oss-cn-shanghai.aliyuncs.com/memmy/sidedive-experimental/Memmy-SideDive-2.0.0-Experimental.dmg), drag **Memmy** into Applications, then open it from there. Developers can also [run from source](#run-from-source).

1. Sign in with email or configure your own model. After setup, open **SideDive** in the sidebar and [choose a service](#models) for computer control.
2. Follow the prompts for Screen Recording, device control and microphone access. Restart Memmy if macOS asks. Return to SideDive, recheck any outstanding permissions and open SideDive.

With Local Codex, you may see “Checking existing memories” or “Organizing memories in the background.” **No need to wait. You can use SideDive now.** The progress bar shows how much of your history Memmy has organized. This happens on your Mac without using your model quota.

<details>
<summary>Permissions and SideDive settings</summary>

![Permission checks before opening SideDive](docs/media/sidedive/permissions-en.png)

*Figure 1. Each row shows the current status and a way to open the corresponding system setting.*

![SideDive in Memmy and the settings page](docs/media/sidedive/settings-en.png)

*Figure 2. Adjust the shortcut, operating speed and panel position in SideDive settings.*

</details>

Press **⌥ Space** to open the floating panel. Speak or type your request. Ask SideDive to point out a target or act on it. **⌘ D** switches input methods. Press **Esc twice** to stop the current task. Closing the panel ends the session.

### Run from source

The [experimental branch](https://github.com/MemTensor/memmy-agent/tree/sidedive-experimental) contains the source. You need Node.js 22 or later, npm and Xcode Command Line Tools with Swift 6.1 or later.

```bash
git clone --single-branch --branch sidedive-experimental https://github.com/MemTensor/memmy-agent.git memmy-sidedive
cd memmy-sidedive
cp .env.example .env
npm ci
npm ci --prefix App/memmy-agent
node scripts/internal/mac/side-dive-local.mjs --build
```

Memmy opens when the build finishes. For subsequent runs, double-click **启动 Memmy SideDive.command** in the project root.

[First launch](docs/sidedive-mac.en.md#first-launch) · [Permissions and stopping](docs/sidedive-mac.en.md#permissions-and-stopping) · [Troubleshooting](docs/sidedive-mac.en.md#troubleshooting)

<a name="how-it-works"></a>

## <img src="docs/media/sidedive/chapter-architecture.svg" width="30" align="absmiddle" alt=""> How SideDive works

All models use the same set of Mac tools. The session manager tracks progress, calls native components and sends the results back to the model. To add a model, start at the adapter. It formats the instructions and screen images for the provider and turns responses into actions SideDive can perform.

![SideDive connects to OpenAI sd-fast through Local Codex. When the model requests a lookup, Memmy searches on your Mac and returns relevant excerpts and their sources.](docs/media/sidedive/memory-recall-en.svg)

*Figure 3. SideDive connects to OpenAI sd-fast through Local Codex. The model uses past work and the current screen to decide whether to look further, answer, or act on your Mac.*

### Matching speech to the screen

SideDive can capture screen images as you speak so that the model can identify what you mean. Scrolling or moving a window can shift the target, so the Mac client checks the window and coordinates before clicking.

### Changing instructions mid-task

You can add instructions while SideDive is working. It sends your latest request, the original task and recent action results to the model so it can decide what is done, what to change and when to stop.

<a name="memory"></a>

### Memmy memory

You can tell SideDive which date format you prefer in spreadsheets. Under the same account, a later session can use that preference even if you switch models. You can ask for a different format for a specific task.

After a task, SideDive can add text instructions or a summary of a spoken request to Memmy memory. At the start of a new task it looks up relevant preferences. Memories are stored locally. Memmy may use remote models to process the original records and run standard memory searches.

With Local Codex, SideDive can also recall past work as it goes. Conversations with assistants such as Codex and Claude Code, task summaries, and the results of earlier work can all provide clues. If Computer History was on at the time, SideDive can also find work you did in other apps. It only searches what Memmy has recorded and processed.

When the model needs context from past work, it can call `recall_memory`. Memmy searches on your Mac by keyword and meaning, then sends relevant excerpts and their sources to OpenAI’s real-time model. The model can follow new leads and tell you what it has found while it keeps looking. You can jump in at any time. SideDive uses what you say and what’s on the screen to decide what to do next.

## <img src="docs/media/sidedive/chapter-contribute.svg" width="30" align="absmiddle" alt=""> Improving SideDive together

Tell us in [Discussions](https://github.com/MemTensor/memmy-agent/discussions) which model you want to use, in which app, and what you want it to do.

If you have tried SideDive, tell us where it worked and where you had to take over. That helps us decide what to improve next.

| Area | What we want to improve |
| --- | --- |
| **Responsiveness** | Reduce the delay from the end of a spoken request to the first action and the pauses between steps. |
| **Accuracy** | Hit the right control when targets are close together, even after a window moves or changes displays. |
| **Continuity** | Continue without repeating work when instructions change, you switch apps or the connection drops. |
| **Real-time recall** | Find past work relevant to the task and adjust the search when you add a new clue. |

### How to contribute

[Find a first task](docs/sidedive-contributing.md) · [Report template and privacy](docs/sidedive-contributing.md#report-a-problem) · [Verify a change](docs/sidedive-contributing.md#verify-a-change)

- **Report a problem** in [Issues](https://github.com/MemTensor/memmy-agent/issues). Start the title with `[SideDive]` and include the macOS version, model, app, steps, expected and actual results. For multiple displays, tell us where the window was.
- **Connect a model** using the [existing adapters](App/shell/desktop/src/main/side-dive-memmy/). You can reuse screen capture, annotations, keyboard and mouse control.
- **Submit a pull request** against `sidedive-experimental`. Describe what changed and how you tested it. We welcome adapters, fixes, tests and documentation. The [developer guide](docs/sidedive-mac.en.md#development-and-checks) maps the code and tests.

## <img src="docs/media/sidedive/chapter-community.svg" width="30" align="absmiddle" alt=""> Community and acknowledgments

[Discussions](https://github.com/MemTensor/memmy-agent/discussions) · [Issues](https://github.com/MemTensor/memmy-agent/issues) · [Contribute](#how-to-contribute) · [X @MemTensor](https://x.com/MemTensor) · [Discord](https://discord.gg/zfhKKn52wP) · [Memmy WeChat group](https://github.com/MemTensor/memmy-agent/blob/sidedive-experimental/docs/assets/wechat-code.png)

Thank you to [MiniSkydive](https://github.com/MiG-NJU/MiniSkydive), [open-codex-computer-use](https://github.com/iFurySt/open-codex-computer-use), [OpenClaw](https://github.com/openclaw/openclaw), [hermes-agent](https://github.com/NousResearch/hermes-agent), [nanobot](https://github.com/HKUDS/nanobot) and [everyone who has contributed to Memmy](https://github.com/MemTensor/memmy-agent/graphs/contributors).

SideDive uses Memmy’s [MIT license](LICENSE). See the [upstream notice](App/native-computer-use/LICENSE.upstream) for the native Mac computer control component.

<img src="docs/media/sidedive/signoff.svg" width="1080" alt="">
