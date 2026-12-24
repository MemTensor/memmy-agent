import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CloudMicrophone } from "../src/main/side-dive/cloud-microphone.js";
import { defaults, settingsPatch } from "../src/main/side-dive/contract.js";
import { SideDivePreferencesStore } from "../src/main/side-dive/preferences.js";

const frames = (count: number, level: number) => Array.from({ length: count }, () => Buffer.alloc(1280, level));
function pass(mic: CloudMicrophone, packets: Buffer[]) {
  return Buffer.concat([...packets.flatMap(frame => mic.process(frame)), ...mic.flush()]);
}

describe("Memmy Cloud microphone", () => {
  it("preserves soft words, a hesitation and a later correction, without transmitting the distant burst", () => {
    const mic = new CloudMicrophone(() => "standard");
    const near = [...frames(3, 1), ...frames(30, 20), ...frames(10, 1), ...frames(3, 15)];
    const distant = frames(15, 3);
    const correction = [...frames(4, 1), ...frames(8, 6)];
    const raw = [...near, ...frames(30, 0), ...distant, ...frames(30, 0), ...correction];
    const snapshot = Buffer.concat(raw);
    const filtered = pass(mic, raw);
    expect(filtered.equals(Buffer.concat([...near, ...frames(75, 0), ...correction]))).toBe(true);
    expect(Buffer.concat(raw).equals(snapshot)).toBe(true);
  });

  it("suppresses a decaying impact and clears any retained onset on a capture gap", () => {
    const mic = new CloudMicrophone(() => "standard");
    const impact = Buffer.concat([Buffer.alloc(640, 15), Buffer.alloc(640)]);
    const ambient = pass(mic, [...frames(20, 1), ...frames(1, 30), impact, ...frames(20, 0)]);
    expect(ambient.some(Boolean)).toBe(false);
    mic.process(Buffer.alloc(1280, 8));
    expect(mic.pending).toBe(true);
    mic.reset();
    const next = frames(2, 6);
    expect(pass(mic, next).equals(Buffer.concat(next))).toBe(true);
  });

  it("applies sensitivity to the next onset and keeps the sensitive stream byte exact", () => {
    let mode: "standard" | "noise_resistant" | "sensitive" = "standard";
    const mic = new CloudMicrophone(() => mode);
    const loud = frames(30, 20);
    pass(mic, loud);
    const medium = frames(10, 6);
    mode = "noise_resistant";
    expect(pass(mic, medium).some(Boolean)).toBe(false);
    mode = "standard";
    expect(pass(mic, medium).equals(Buffer.concat(medium))).toBe(true);
    mode = "sensitive";
    const quiet = frames(1, 1)[0]!;
    expect(mic.process(quiet)).toEqual([quiet]);
  });

  it("keeps the optional setting per account and rejects unknown values", () => {
    const root = mkdtempSync(join(tmpdir(), "side-dive-cloud-mic-"));
    try {
      const store = new SideDivePreferencesStore(root, "a");
      expect(store.read().cloudMicSensitivity).toBeUndefined();
      store.save({ ...defaults, instructions: "Brief", cloudMicSensitivity: "noise_resistant" });
      expect(new SideDivePreferencesStore(root, "a").read()).toMatchObject({
        instructions: "Brief", cloudMicSensitivity: "noise_resistant",
      });
      expect(new SideDivePreferencesStore(root, "b").read()).toEqual(defaults);
      expect(settingsPatch.safeParse({ cloudMicSensitivity: "unknown" }).success).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
