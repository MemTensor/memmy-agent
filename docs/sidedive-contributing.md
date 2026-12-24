# Contributing to SideDive

[Overview](../README.md) · [简体中文](sidedive-contributing.zh-CN.md) · [Run on a Mac](sidedive-mac.en.md) · [Experimental branch](https://github.com/MemTensor/memmy-agent/tree/sidedive-experimental)

To suggest a model or workflow, tell us in [Discussions](https://github.com/MemTensor/memmy-agent/discussions) which model and app you use and what you want to accomplish. For a reproducible problem, [search existing reports](https://github.com/MemTensor/memmy-agent/issues?q=is%3Aissue%20SideDive) first. Add `[SideDive]` to the title so people can find it in the shared Memmy repository.

## Pick a first task

| Area | Try this | What to share |
| --- | --- | --- |
| First run | Build in a clean folder using the [guide](sidedive-mac.en.md). Note the first step you had to guess. | The step, environment, shortest fix or a bilingual documentation patch. |
| Accuracy | Open two blank windows with similar targets. Repeat a text entry after moving one window. | An anonymized layout and where the input landed in both runs. Start with the [action observation tests](../App/shell/desktop/tests/side-dive-action-observation.test.ts). |
| Continuity | Ask for two lines in a blank document. Change the second line after the first appears. | When you interrupted, whether the first line was duplicated and whether you had to take over. See the [task lifecycle tests](../App/shell/desktop/tests/side-dive-task-lifecycle.test.ts). |
| Model support | Check existing protocols first. Test input, actions and cancellation with a sanitized request and response pair. | Service requirements, a replayable test, what you verified and what remains untested. Omit authorization headers and private recordings. |

## Report a problem

Copy this example into a [new issue](https://github.com/MemTensor/memmy-agent/issues/new) and replace the example with your observations.

```text
[SideDive] Text goes to the wrong window after a move
Build or source commit (git rev-parse --short HEAD)
macOS, chip, number of displays and window positions
Model, connection type and app version
Steps     Open two blank documents, select the second, move it and continue typing
Expected  Text appears only in the second document
Actual    Text appears in the first
Frequency, any manual intervention and recovery
```

Remove accounts, email addresses, keys, personal paths and private screen content. Keep full logs, development profiles and raw audio off public threads. For a security concern, contact the [Memmy project mailbox](mailto:memmy@memtensor.cn) privately with the affected version and scope. Agree on a way to exchange details before sharing sensitive material.

## Connect a model

1. **Check compatibility.** If your model accepts images and streams Chat Completions, start with **Use my own model** and configure real-time speech recognition separately. A working configuration note may be all you need to contribute.
2. **Trace a connection.** [settings.ts](../App/shell/desktop/src/main/side-dive-memmy/settings.ts) validates endpoints. [service.ts](../App/shell/desktop/src/main/side-dive-memmy/service.ts) selects the service. In [models.ts](../App/shell/desktop/src/main/side-dive-memmy/models.ts), compare `chatConnection` for streaming requests with `omniConnection` for direct real-time input. See [speech.ts](../App/shell/desktop/src/main/side-dive-memmy/speech.ts) for transcription.
3. **Start with a local test.** The command below exercises provider requests, account isolation, stale requests and real-time connections with local responses. Adapt the closest case to the protocol difference you need to support.
4. **Reuse the Mac tools.** Keep capture, actions and interruption in the [session and execution code](../App/shell/desktop/src/main/side-dive/). Check that cancellation stops new actions and that a connection failure cannot switch providers silently. With an eligible account, test the first action, a correction and a stop.

```bash
npm exec -w @memmy/desktop -- vitest run tests/side-dive-memmy/models.test.ts
```

## Verify a change

Use the same Mac, model and window layout before and after the change. Report the observations that matter for your patch.

- **Responsiveness** — Measure from the end of speech to the first visible action. Record pauses, separating a cold start from a connected session.
- **Accuracy** — Record which app, window and control received the action. Include successes and total attempts.
- **Continuity** — Check for skipped or repeated steps after a correction, app switch or reconnect. Watch for actions after you take over.

Distinguish local fixtures from live service runs. Include failures and verify the actual app state, even if the model says it succeeded. More commands are in [Development and checks](sidedive-mac.en.md#development-and-checks).

## Submit a change

Create a working branch from `sidedive-experimental` and push to your fork. Open a pull request against `MemTensor/memmy-agent` with **`sidedive-experimental` as the base**. Check that the comparison contains only your changes.

Describe the problem, reproduction steps, affected connections, test results and known limits. For docs and UI changes, include the languages checked. This gives maintainers enough information to reproduce and review your work. Follow the linked issue or pull request for updates.
