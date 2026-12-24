import { randomUUID } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import type { VoiceItem } from "../model-platform/qwen-live.js";
import { DevMicrophone } from "./dev-microphone.js";
import { sideDiveDiagnostic, sideDiveErrorFields } from "./diagnostics.js";

export function devSideDiveRecordingRoot(): string | undefined {
  const profile = process.env.MEMMATE_TEST_PROFILE_ROOT;
  const requested = process.env.MEMMATE_DEV_SIDE_DIVE_RECORDINGS;
  if (process.platform !== "darwin" || !profile || !requested || !isAbsolute(profile) || !isAbsolute(requested))
    return;
  try {
    const output = realpathSync(requested);
    const location = relative(realpathSync(profile), output);
    const directory = lstatSync(requested);
    if (!location || location === ".." || location.startsWith(".." + sep) || isAbsolute(location) ||
        !directory.isDirectory() || directory.uid !== process.getuid?.() || (directory.mode & 0o077) !== 0) return;
    return output;
  } catch {
    return;
  }
}

type Failure = { ok: false; reason: string };
export type DevRecordingStart = { ok: true; displayCount: number } | Failure;
export type DevRecordingStop = { ok: true; displayCount: number; clipCount: number } | Failure;

export interface DevRecordingPort {
  readonly devRecordingEnabled: boolean;
  startDevRecording(sessionID: string): Promise<DevRecordingStart>;
  stopDevRecording(sessionID: string): Promise<DevRecordingStop>;
}

export class DevSideDiveRecording {
  readonly sessionID = randomUUID();
  private startRequested = false;
  private opening?: Promise<DevRecordingStart>;
  private closing?: Promise<DevRecordingStop | undefined>;

  private microphone?: DevMicrophone;
  private speechQueue: VoiceItem[] = [];
  private queued: { pcm: Buffer; at: number }[] = [];
  private active = false;

  constructor(private readonly feed: DevRecordingPort, private readonly root = devSideDiveRecordingRoot()) {}

  speech(item: Readonly<VoiceItem>) {
    if (!this.root || !this.startRequested || this.closing) return;
    if (this.active) this.microphone?.speech(item);
    else this.speechQueue.push({ ...item });
  }

  audio(pcm: Buffer, at: number) {
    if (!this.root || !this.startRequested || this.closing) return;
    if (this.active) this.microphone?.push(pcm, at);
    else this.queued.push({ pcm: Buffer.from(pcm), at });
  }

  start(): Promise<DevRecordingStart> {
    if (this.opening) return this.opening;
    if (this.closing) return Promise.resolve({ ok: false, reason: "panel_closed" });
    this.startRequested = true;
    return this.opening = this.open();
  }

  private async open(): Promise<DevRecordingStart> {
    sideDiveDiagnostic("dev_recording.start_requested", {}, this.sessionID);
    try {
      const result = await this.feed.startDevRecording(this.sessionID);
      if (result.ok) {
        if (this.root) {
          this.microphone = new DevMicrophone(join(this.root, this.sessionID), this.sessionID);
          for (const item of this.queued) this.microphone.push(item.pcm, item.at);
          for (const item of this.speechQueue) this.microphone.speech(item);
        }
        sideDiveDiagnostic("dev_recording.started", { displayCount: result.displayCount }, this.sessionID);
      } else {
        sideDiveDiagnostic("dev_recording.start_failed", { reason: result.reason }, this.sessionID);
        // If a reply is missing or invalid, the helper may have started recording.
        if (result.reason === "helper_no_reply" || result.reason === "invalid_reply") void this.stop();
      }
      return result;
    } catch (error) {
      sideDiveDiagnostic("dev_recording.start_failed", sideDiveErrorFields(error), this.sessionID);
      void this.stop();
      return { ok: false, reason: "bridge_failure" };
    } finally {
      this.active = true;
      for (const item of this.queued) item.pcm.fill(0);
      this.queued.length = 0;
      this.speechQueue = [];
    }
  }

  stop(): Promise<DevRecordingStop | undefined> {
    return this.closing ??= this.startRequested ? this.close() : Promise.resolve(undefined);
  }

  private async close(): Promise<DevRecordingStop> {
    sideDiveDiagnostic("dev_recording.stop_requested", {}, this.sessionID);
    try {
      // If capture is still being configured, send stop immediately.
      // Otherwise make the local track available to the native manifest.
      if (this.active) await this.microphone?.close();
      const result = await this.feed.stopDevRecording(this.sessionID);
      if (result.ok) {
        const stage = result.clipCount === result.displayCount ? "dev_recording.saved" :
          result.clipCount > 0 ? "dev_recording.partially_saved" : "dev_recording.empty";
        sideDiveDiagnostic(stage, {
          displayCount: result.displayCount, clipCount: result.clipCount,
        }, this.sessionID);
      } else {
        sideDiveDiagnostic("dev_recording.stop_failed", { reason: result.reason }, this.sessionID);
      }
      return result;
    } catch (error) {
      sideDiveDiagnostic("dev_recording.stop_failed", sideDiveErrorFields(error), this.sessionID);
      return { ok: false, reason: "bridge_failure" };
    } finally {
      await this.opening;
      await this.microphone?.close();
    }
  }
}

export function createDevSideDiveRecording(feed: DevRecordingPort): DevSideDiveRecording | undefined {
  if (feed.devRecordingEnabled) return new DevSideDiveRecording(feed);
}
