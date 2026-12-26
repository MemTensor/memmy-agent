# Memmy SideDive FAQ

[Overview](../README.md) · [简体中文](sidedive-faq.zh-CN.md) · [Developer guide](sidedive-mac.en.md)

<a name="sidedive"></a>

## How is SideDive related to ChatGPT’s Skydive?

SideDive is an experimental, open-source feature of Memmy inspired by the way you can interrupt and redirect ChatGPT’s Skydive. You speak or type a request, the model you choose interprets the screen, and Memmy performs the clicks, drags and keystrokes on your Mac.

[How SideDive works](../README.md#how-it-works)

<a name="download"></a>

## Where can I download SideDive, and which Macs can run it?

SideDive ships in the experimental build of Memmy 2.0.0. The public download uses email sign-in and requires Apple silicon and macOS 14 or later. It replaces any existing Memmy app and reuses local data. Quit Memmy and back up the app and its data before installing.

[Download and installation](sidedive-mac.en.md#first-launch) · [Verify the download](sidedive-mac.en.md#verify-the-download) · [Run from source](../README.md#run-from-source)

<a name="models"></a>

## Can I use SideDive without a Codex account?

Yes. Only the OpenAI sd-fast option uses your Codex sign-in. You can choose Qwen Omni, use Memmy Cloud or pair a streaming vision model with real-time speech recognition. “OpenAI compatible” describes an API format. You can use another provider that implements it.

[Model setup](sidedive-mac.en.md#models-and-speech)

<a name="cost"></a>

## Does the open-source license cover model usage?

The MIT license covers SideDive’s source code. OpenAI sd-fast uses your Codex quota, even for some connection checks. Your provider bills for Qwen Omni, and Memmy Cloud uses credits. If you bring your own services, vision and speech usage are billed separately.

[Service costs](../README.md#models-and-costs)

<a name="privacy"></a>

## Does Local Codex work offline? Who receives my voice and screen images?

An internet connection is required. SideDive uses your local Codex sign-in and quota to connect to OpenAI’s sd-fast service. Both sd-fast and Qwen Omni can receive audio and screen images. SideDive executes actions on your Mac. With separate speech recognition, the speech service receives audio and the vision model receives a transcript and screen images. Other displays may be visible.

[Data handling and cleanup](sidedive-mac.en.md#data-and-cleanup)

<a name="guide"></a>

## Can SideDive show me where to click without clicking for me?

Yes. In an unfamiliar design app, try “Where is Export? Just point it out for now.” Once you see the control, you can use it yourself or say “Open the export dialog, but don’t save yet.” Press Esc twice to stop a task.

[Using SideDive](../README.md#first-use)

<a name="stop"></a>

## Which permissions does SideDive need, and how do I stop it?

SideDive needs Screen Recording, device control and microphone access. Computer History can stay off. Press Esc twice to stop the current task or close the panel to end the session. Check the target window afterwards. Stopping does not undo edits or retract sent messages.

[Permissions and stopping](sidedive-mac.en.md#permissions-and-stopping)

<a name="memory"></a>

## Can SideDive remember a preference after I switch models?

A new session under the same account can use saved preferences such as a spreadsheet date format. SideDive can pass text instructions or a summary of a voice task to Memmy memory. This memory is stored locally and may use remote models for processing and retrieval. It excludes recordings, screen images and mouse paths.

[Memory and data handling](sidedive-mac.en.md#data-and-cleanup)
