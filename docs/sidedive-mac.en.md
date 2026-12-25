# Running Memmy SideDive on macOS

[Overview](../README.md) · [中文使用说明](sidedive-mac.md) · [Experimental branch](https://github.com/MemTensor/memmy-agent/tree/sidedive-experimental)

[Contribute](sidedive-contributing.md) · [Updates](#updates) · [SideDive FAQ](sidedive-faq.md)

## First launch

**Install the app.** [Download Memmy 2.0.0](https://memos-file.oss-cn-shanghai.aliyuncs.com/memmy/sidedive-experimental/Memmy-SideDive-2.0.0-Experimental.dmg) for Apple silicon running macOS 14 or later. If you already use Memmy, quit and back up the app and local data first. This build replaces the app and uses its existing data. Open the DMG, drag Memmy into Applications and launch it there. To go back, quit the app and restore both the earlier app and its matching data backup.

Sign in or configure your own model during Memmy setup. Open **SideDive** in the sidebar to choose a model for computer control. Later, use the same page to change the shortcut, speed and panel position. Keep your Mac unlocked, close private windows and start with a blank test document.

**Run from source.** Follow the [build instructions](../README.md#run-from-source). The next three notes apply only to source builds.

- `node scripts/internal/mac/side-dive-local.mjs --build` compiles the workspaces, agent and Swift helper. Leave the terminal open while Memmy runs. Quit Memmy to return to the prompt.
- For later runs, double-click **启动 Memmy SideDive.command**. You can close the terminal once it reports that Memmy has started. Quit the development app and rerun the command with `--build` after changing code, branch or edition.
- Source builds default to the international edition (email sign-in). The launcher reads `MEMMY_APP_EDITION` from the shell first, then the root `.env`, and uses `intl` if neither sets it. To use the China edition (phone sign-in), set `MEMMY_APP_EDITION=cn`. Both editions share a development profile. Sign out and quit the app before switching, then rebuild with `--build`.

### Try a first task

Open a blank document and ask, “Type Weekly plan here and stay on this line.” Check that the words appear once. Try adding an instruction or pressing Esc twice to stop, then check the document again. Sign-in and model selection are separate. You can skip importing existing conversations during setup.

## Models and speech

[Models and costs](../README.md#models-and-costs) lists the four ways to connect. Clicking the third card selects Memmy Cloud. To connect a compatible model, use **Use my own model** below the card.

- **Local Codex**. Install and sign in to Codex separately. SideDive uses the local Codex sign-in and quota to connect to OpenAI’s sd-fast service. SideDive performs mouse and keyboard actions on your Mac. The connection check uses a blank image. The check does not read the desktop or microphone. Signing in alone does not guarantee access to `sd-fast`. Compatibility depends on your installed client and service access. This repository does not redistribute Codex.
- **Qwen Omni**. Click the Qwen Omni card or choose **Use my own model** → **Qwen Omni Realtime**. Supply a realtime model ID such as `qwen3.8-omni-flash-realtime`, the WebSocket endpoint and a key for the same region. This model handles speech directly.
- **Memmy Cloud**. Sign in to use the configured task model and speech service. The model version and credit usage depend on the service configuration.
- **OpenAI-compatible model**. Use a Chat Completions endpoint that accepts images and streams responses. Reuse compatible realtime transcription settings or configure them separately. One example for mainland China is `qwen3-asr-flash-realtime` at `wss://dashscope.aliyuncs.com/api-ws/v1/realtime`. Match the endpoint and key to your region. A file-only transcription API cannot accept this live stream.

The Omni form starts with a generic endpoint or shows your saved configuration. Check the endpoint for your model and region in the [Model Studio real-time guide](https://help.aliyun.com/zh/model-studio/realtime). Enter the model ID separately.

<details>
<summary>See the protocol options for your own model</summary>

![Choose between an OpenAI-compatible endpoint and Qwen Omni Realtime](media/sidedive/protocols-en.png)

</details>

## Permissions and stopping

![SideDive asks for Screen Recording, device control and microphone access on first use](media/sidedive/permissions-en.png)

*Check the status on your own Mac. System labels and permission scopes vary by version.*

**Screen Recording** lets SideDive see the current screen. **Device control** lets it use the keyboard and mouse. **Microphone** access enables spoken instructions. You can leave Computer History off.

1. Follow the prompt into System Settings and select the copy of **Memmy** you are using. The installed app is `/Applications/Memmy.app`. For a source build, press **⌘ ⇧ G** in Finder and open `~/Library/Application Support/Memmy Development/`. You may need to grant permissions separately for each copy.
2. Review the scope shown by macOS. You may need to enable a switch or add the running app. On macOS 27.3.x, this implementation requires control across the Mac and all apps, including keyboard and mouse input. The system may ask you to confirm broad capabilities, including data access and keystroke recording. Stop setup if that scope is unsuitable.
3. Restart Memmy if requested. Return to SideDive. If permissions are still missing, select **Check again**. When you open the panel, the app checks locally that it can read a frame. If the screen is unavailable, verify the running app, screen lock and permissions before retrying.

Press **⌘ D** to switch between speech and typing. Press **Esc twice** to stop a task. Close the panel to end the session. Check the target window for actions already sent to the system. Stopping cannot undo an edit or retract a sent message. To revoke access, quit the app and disable its permissions in System Settings.

## Data and cleanup

| Data | What happens |
| --- | --- |
| Screen and instructions | The selected service receives relevant screen images and instructions. Other displays may be visible. |
| Speech | OpenAI sd-fast and Qwen Omni can receive raw audio. With separate transcription, the speech provider receives audio and the task model sees text and screen images. |
| Conversation and preferences | The development app keeps local text records by account. Memmy memory receives text, summaries or preferences. SideDive recordings, screen images and mouse paths are excluded from this memory input. Processing and retrieval can use remote models. Relevant excerpts can be included in the current task. |
| Custom keys | The source launcher encrypts settings with a key in the development profile. Treat the entire profile as sensitive. Packaged builds use Electron's OS-backed storage. |

Opening a configured SideDive page or panel can start a preference lookup. Spoken task summaries can miss a number or name, and a lookup can finish after a task starts. Changing models leaves the account's saved memories in place.

- In Memmy's memory sources, review the **Clear memory database** dialog before confirming. This affects the local memory database, import deduplication cache and sync progress for more than the current task. It does not remove account, model or key settings.
- A new source build stores its profile in `~/Library/Application Support/Memmy SideDive Local/`. If only the previous `Memmy Sky Dive Local/` folder exists, the launcher keeps using it in place. If both exist, the new folder takes priority. The launcher never merges them.
- To start fresh, quit the source app and move each existing profile folder to a separate secure backup location. Keep these backups private. They can contain login data, keys, text records and developer recordings.
- Stopping a task or clearing local records cannot recall data already sent to a service. Revoke any keys you no longer need with the provider.

## Verify the download

The email sign-in build comes from [`ab90ac34d`](https://github.com/MemTensor/memmy-agent/tree/ab90ac34da442e577845cb81843667f6af359321). In Terminal, open your download directory and run `shasum -a 256 Memmy-SideDive-2.0.0-Experimental.dmg`. If the result differs from the SHA-256 below, do not install the file.

```text
fbcca81f8d9722a649de8a5c77ac0b4659dbcd6ce811866b4ee4118143436eee
```

## Updates

If you installed Memmy from a disk image, use **Settings → About** to check for updates. The SideDive experimental build uses the same update service as Memmy. A newer release must be offered to your Mac before an update is available. Review the release notes to check whether the features you need are included. Source commits on GitHub do not trigger app updates.

For a source checkout, quit the development app and save your work. Confirm you are on `sidedive-experimental` with a clean working tree, then run the commands below. If the branch has diverged, keep your local commits and reconcile them or start a fresh checkout.

```bash
git pull --ff-only origin sidedive-experimental
npm ci
npm ci --prefix App/memmy-agent
node scripts/internal/mac/side-dive-local.mjs --build
```

## Development and checks

| Code | Responsibilities |
| --- | --- |
| [Desktop page](../App/frontend/desktop/src/pages/side-dive-page.tsx) | Onboarding, model choice, permissions and settings |
| [Main process](../App/shell/desktop/src/main/side-dive/) | Panel, speech, screen capture, annotations, actions and interruption |
| [Provider adapters](../App/shell/desktop/src/main/side-dive-memmy/) | Codex, Omni, cloud, custom models and transcription |
| [Memory service](../App/backend/src/services/side-dive-memory.ts) | Look up preferences and save task summaries |
| [Native helper](../App/native-computer-use/) | Capture, input, permission checks and focus handling |
| [Distribution checks](../App/shell/desktop/side-dive-distribution.cjs) | Verify required files and remove development recording and diagnostic writers |

Source paths use `side-dive` and type names use `SideDive`. After upgrading from an older checkout, run the launcher with `--build` to keep the desktop app and native helper in sync.

Keep wire protocol fields, billing identifiers, memory source IDs and the cross-process input lock stable. Changing them can break connections, double-count retries, hide existing preferences or allow two versions to send input at once. Profile readers and packaging checks also recognize earlier names.

After building, run these checks from the repository root. Swift unit tests require the full Xcode installation with XCTest.

```bash
npm exec -w @memmy/desktop -- vitest run side-dive
npm exec -w @memmy/frontend-desktop -- vitest run side-dive
npm exec -w @memmy/backend -- vitest run side-dive-memory
npm run test:packaging-guards
node scripts/internal/mac/check-side-dive.mjs
swift test --package-path App/native-computer-use
```

After launching the source build once, run `node scripts/internal/mac/check-memmy-permissions.mjs --local --agent --frames` to display three test colors per monitor. Keep the desktop unlocked. `verified` means the capture and device control checks passed. Check for `microphone` set to `granted` separately. This test makes no model calls. Confirm actual input in a test app too.

If Xcode is installed but Swift reports a missing `XCTest` module, select Xcode for this command alone.

```bash
DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer xcrun swift test --package-path App/native-computer-use
```

### Run the repository test suite

The SideDive checks above run independently. For `npm test` in a fresh checkout, first build the local Office plugin files used by the backend tests. These commands do not publish the plugin.

```bash
npm ci --prefix plugins/office
npm run package:mpp --prefix plugins/office
npm test
```

On Node.js 25 with experimental Web Storage enabled, use `NODE_OPTIONS=--no-experimental-webstorage npm test` for the last command.

### Optional diagnostics

Diagnostics and developer recording are off by default. Quit the development app, then run one of the following commands. Enable recording only in a test environment where everyone involved has consented and no private material is visible or audible.

```bash
MEMMY_SIDE_DIVE_DIAGNOSTICS=1 node scripts/internal/mac/side-dive-local.mjs
MEMMY_SIDE_DIVE_RECORDING_TOOLS=1 node scripts/internal/mac/side-dive-local.mjs
```

The diagnostic log is `logs/side-dive-diagnostics.jsonl` under the development profile. With recording enabled, showing the panel records all displays and the pointer. While listening, it also saves microphone audio. Close the panel to stop recording. Files are under `developer-recordings/`. If you previously opted in through `developer-recording.enabled`, set its contents to `0` and restart. Set `MEMMY_SIDE_DIVE_RECORDING_TOOLS=0` to disable recording for one launch.

### Troubleshooting

- **SideDive is missing**　If you installed the DMG, open Memmy 2.0.0 Experimental from Applications and finish setup. For a source build, check `git branch --show-current` and run the launcher with `--build` if build files are missing.
- **Connection failure.** Verify sign-in, quota, model ID, endpoint and speech settings. A task stays with its selected provider.
- **Input goes to another window.** Stop the task and try the same step in a blank document on one display. Then repeat on the second display. Check where the text went and whether the app received it more than once.
- **Frontend tests report unavailable localStorage.** On Node.js 25 with experimental Web Storage enabled, set `NODE_OPTIONS=--no-experimental-webstorage` for the test command.

When [reporting a problem](https://github.com/MemTensor/memmy-agent/issues), include the macOS version, model, steps and observed result. For an installed app, include the DMG filename and app version. For a source build, include the branch and `git rev-parse --short HEAD`. Remove personal details, keys, sign-in data, paths and private screen content.

[Reporting, adapters and pull requests](sidedive-contributing.md)
