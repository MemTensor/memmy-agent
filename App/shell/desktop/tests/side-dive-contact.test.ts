import { describe, expect, it } from "vitest";
import { SpokenPrefix } from "../src/main/model-platform/spoken-prefix.js";
import { contactPoint } from "../src/main/side-dive/speech-contact.js";

describe("Live acoustic contact", () => {
  const pick = (value: unknown) => contactPoint(value, [1001, 501], [0, 0, 800, 501]);
  it("returns only a location without guessing the subsequent operation", () => {
    expect(pick({ action: "move", x: 123, y: 500 })).toEqual({ action: "move", x: 123, y: 250 });
  });
  it.each([{ action: "drag", x: 1, y: 2 }, { action: "click", x: 1, y: 2 }, { action: "move", x: 800, y: 20 },
    { action: "move", x: -1, y: 1 }, { action: "move", x: 10, y: 2, count: 2 }, { action: "move", x: 10 },
    { action: "wait", x: 1 }, { action: "ignore" }, { action: "move", x: 10, y: 1001 }, { action: "move", x: 0.5, y: 1 }])(
    "rejects invalid positions, other displays and unauthorized actions (%#)", v => expect(pick(v)).toBeUndefined());
  it("waits only on an explicit request for more speech", () => {
    expect(pick({ action: "wait" })).toBe("wait");
  });
  it("keeps the original sound across packet boundaries and declines a truncated opening", () => {
    const audio = new SpokenPrefix();
    const pcm = Buffer.alloc(1280, 10);
    audio.append(pcm);
    pcm.fill(9);
    audio.append(pcm);
    const read = audio.read(30)!;
    expect(read).toEqual(Buffer.concat([Buffer.alloc(320, 10), Buffer.alloc(1280, 9)]));
    read.fill(0);
    expect(audio.read(30)?.[0]).toBe(10);
    for (let i = 0; i < 150; i++) audio.append(pcm);
    expect(audio.read(30)).toBeUndefined();
    expect(audio.read(80)?.length).toBe(192000);
    audio.clear();
    audio.append(pcm);
    expect(audio.read(80)).toBeUndefined();
    expect(audio.read(6080)).toEqual(pcm);
    expect(pcm[0]).toBe(9);
  });
  it.each([NaN, Infinity, -1, 0.01, 41, 40])("rejects invalid or empty offsets (%#)", offset => {
    const audio = new SpokenPrefix();
    audio.append(Buffer.alloc(1280));
    expect(audio.read(offset)).toBeUndefined();
  });
});
