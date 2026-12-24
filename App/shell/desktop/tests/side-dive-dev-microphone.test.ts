import { afterEach, describe, expect, it, vi } from "vitest";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DevMicrophone } from "../src/main/side-dive/dev-microphone.js";
import { DevSideDiveRecording, createDevSideDiveRecording, type DevRecordingPort } from "../src/main/side-dive/dev-recording.js";
import { LiveVoice } from "../src/main/side-dive/voice.js";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
const directory = async () => {
  const dir = await mkdtemp(join(tmpdir(), "sidedive-audio-"));
  roots.push(dir);
  return dir;
};
const chunk = (value: number) => Buffer.alloc(1280, value);
const read = async (dir: string) => ({
  index: JSON.parse(await readFile(join(dir, "microphone.json"), "utf8")),
  wav: await readFile(join(dir, "microphone.wav")),
});
const feed = (root: string): DevRecordingPort => ({
  devRecordingEnabled: true,
  async startDevRecording(id) {
    await mkdir(join(root, id), { mode: 0o700 });
    return { ok: true, displayCount: 1 };
  },
  async stopDevRecording() { return { ok: true, displayCount: 1, clipCount: 1 }; },
});

describe("local test profile microphone", () => {
  it("matches late ASR to the original microphone utterance across reconnects and closes the index", async () => {
    const root = await directory();
    const recorder = new DevSideDiveRecording(feed(root), root);
    const item = { channel: "a", utterance: 1, observedAtMs: 1000 };
    recorder.speech({ ...item, channel: "outside" });
    const opening = recorder.start();
    recorder.audio(chunk(2), 1040);
    recorder.speech(item);
    await opening;
    const second = { ...item, channel: "b", transcript: "Second", outcome: "ignore" };
    recorder.speech(second);
    const final = { ...item, transcript: "First", stoppedAtMs: 1030, outcome: "delegate" };
    recorder.speech(final);
    const close = recorder.stop();
    recorder.speech({ ...second, transcript: "late after close" });
    await close;
    const dir = join(root, recorder.sessionID);
    expect((await read(dir)).index.utterances).toEqual([final, second]);
    expect((await stat(join(dir, "microphone.json"))).mode & 0o777).toBe(0o600);
  });

  it("preserves buffered samples and capture times, without compressing mute gaps in the index", async () => {
    const root = await directory();
    const recorder = new DevSideDiveRecording(feed(root), root);
    const dir = join(root, recorder.sessionID);
    recorder.audio(chunk(20), 100);
    const opening = recorder.start();
    const first = chunk(2);
    recorder.audio(first, 1040);
    first.fill(99);
    await opening;
    recorder.audio(chunk(3), 1081);
    recorder.audio(chunk(4), 9040);
    const closing = recorder.stop();
    recorder.audio(chunk(5), 9080);
    expect(recorder.stop()).toBe(closing);
    await closing;
    const { wav, index } = await read(dir);
    expect(wav.toString("ascii", 0, 4)).toBe("RIFF");
    expect(wav.readUInt32LE(4)).toBe(wav.length - 8);
    expect(wav.readUInt16LE(22)).toBe(1);
    expect(wav.readUInt32LE(24)).toBe(16000);
    expect(wav.readUInt16LE(34)).toBe(16);
    expect(wav.readUInt32LE(40)).toBe(3840);
    expect(wav.subarray(44)).toEqual(Buffer.concat([chunk(2), chunk(3), chunk(4)]));
    expect(index).toMatchObject({
      samples: 1920, incomplete: false, firstSampleAtMs: 1000, spans: [
        { utcMs: 1000, offsetSamples: 0, samples: 1280 },
        { utcMs: 9000, offsetSamples: 1280, samples: 640 },
      ],
    });
    for (const name of ["microphone.json", "microphone.wav"])
      expect((await stat(join(dir, name))).mode & 0o777).toBe(0o600);
  });

  it("never records before listening, during edits, after mute, or through a stale connection", async () => {
    const root = await directory();
    const recorder = new DevSideDiveRecording(feed(root), root);
    await recorder.start();
    const stream = { push: vi.fn(), discard: vi.fn() };
    const voice = new LiveVoice({ onSessionInvalidated: () => () => {} } as never, {
      prime() {}, listening() {}, partial() {}, voiceBegan() {}, stop() {}, submit: async () => {},
    }, () => {}, undefined, undefined, async () => stream, (data, at) => recorder.audio(data, at));
    voice.push(chunk(1));
    await voice.start("fixture");
    voice.push(new Uint8Array(3));
    voice.push(new Uint8Array(8300));
    voice.push(chunk(2), true, 1040);
    const stale = voice.captureHangup()!;
    voice.draft("editing");
    voice.push(chunk(3), false, 2000);
    voice.draft("");
    await Promise.resolve();
    stale();
    voice.push(chunk(4), false, 4040);
    voice.captureHangup()!();
    voice.push(chunk(5));
    voice.dispose();
    await recorder.stop();
    const { wav, index } = await read(join(root, recorder.sessionID));
    expect(wav.subarray(44)).toEqual(Buffer.concat([chunk(2), chunk(4)]));
    expect(index.spans.map((s: { utcMs: number }) => s.utcMs)).toEqual([1000, 4000]);
    expect(stream.push).toHaveBeenCalledTimes(2);
  });

  it("does not make an audio file on a regular profile, a failed screen start or a silent panel", async () => {
    const root = await directory();
    const port = feed(root);
    expect(createDevSideDiveRecording({ ...port, devRecordingEnabled: false })).toBeUndefined();
    const failed = new DevSideDiveRecording({ ...port, startDevRecording: async () => ({ ok: false, reason: "disabled" }) }, root);
    const opening = failed.start();
    failed.audio(chunk(6), 40);
    await opening;
    await failed.stop();
    expect(await readdir(root)).toEqual([]);
    const silent = new DevSideDiveRecording(port, root);
    await silent.start();
    await silent.stop();
    expect(await readdir(join(root, silent.sessionID))).toEqual([]);
  });

  it("rejects swapped, shared and pre-existing files without changing unrelated data", async () => {
    const root = await directory();
    const existing = join(root, "unrelated");
    await writeFile(existing, "keep");
    for (const dir of ["symlink", "shared", "existing"]) {
      const d = join(root, dir);
      if (dir === "symlink") await symlink(root, d);
      else {
        await mkdir(d, { mode: 0o700 });
        if (dir === "shared") await chmod(d, 0o755);
        else await symlink(existing, join(d, "microphone.wav"));
      }
      const mic = new DevMicrophone(d, "session");
      mic.push(chunk(1), 1040);
      await mic.close();
      await expect(stat(join(d, "microphone.json"))).rejects.toMatchObject({ code: "ENOENT" });
    }
    expect(await readFile(existing, "utf8")).toBe("keep");
  });
});
