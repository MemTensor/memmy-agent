import { describe, expect, it } from "vitest";
import {
  hasInputBoundary,
  inputConflicts,
  inputCutoff,
  inputHeld,
  inputNoticeSchema,
  inputScope,
  inputStatus,
  type InputScope,
} from "../src/main/side-dive/input-boundary.js";

const idle = { inputRevision: 0, keysDown: false, buttonsDown: false };
const pressed = { ...idle, inputRevision: 1, keyAt: 10, inputAt: 10, keysDown: true };
const released = { ...idle, inputRevision: 2, keyAt: 12, inputAt: 12 };
const moved = { ...released, inputRevision: 3, motionAt: 13, inputAt: 13 };

describe("SideDive physical input boundaries", () => {
  it("keeps the reference action scopes separate", () => {
    const actions: Record<InputScope, string[]> = {
      pointer: ["move", "point", "pointerAngle", "scroll"],
      mouseButton: ["click", "confirm", "drag", "secondary"],
      keyboard: ["press", "hold", "symbolicHotKey", "text", "key", "hotkey", "type", "set"],
      drawing: ["ink", "clearAnnotations", "mark", "clear"],
      passive: ["task", "legacyTask", "sleep", "wait", "cancelConfirmation", "release", "legacyStop"],
    };
    for (const [scope, names] of Object.entries(actions)) {
      for (const op of names) expect(inputScope({ op })).toBe(scope);
    }
    expect(inputScope({ op: "move" }, true)).toBe("mouseButton");
    expect(inputScope({ op: "unknown" })).toBe("mouseButton");
  });

  it.each([
    ["pointer", false, true, true],
    ["mouseButton", true, true, true],
    ["keyboard", false, true, true],
    ["drawing", false, false, false],
    ["passive", false, false, true],
  ] as const)("matches the %s action against physical activity", (scope, motion, key, input) => {
    expect(inputConflicts(scope, "motion")).toBe(motion);
    expect(inputConflicts(scope, "key")).toBe(key);
    expect(inputConflicts(scope, "input")).toBe(input);
    expect(inputHeld(pressed, scope)).toBe(key);
    expect(inputHeld({ buttonsDown: true }, scope)).toBe(input);
  });

  it("uses the presentation timestamp and requires strictly newer pictures after release", () => {
    const picture = { ...released, capturedAt: 12, displayTime: 19, captureTime: 4_000_000_000_000, time: 22 };
    expect(inputStatus(picture)).toBe("stale");
    expect(inputStatus({ ...picture, capturedAt: 11.999 })).toBe("stale");
    expect(inputStatus({ ...picture, capturedAt: 12.001 })).toBe("ready");
    expect(inputStatus({ ...idle, capturedAt: 0 })).toBe("ready");
    expect(inputStatus({ ...idle })).toBe("stale");
    expect(inputStatus({ ...idle, capturedAt: Number.NaN })).toBe("stale");
  });

  it("keeps a held input blocked even when a long time has elapsed", () => {
    const held = { ...pressed, capturedAt: 3600 };
    expect(inputStatus(held)).toBe("held");
    expect(inputStatus(held, released)).toBe("stale");
    expect(inputStatus({ ...idle, capturedAt: 9 }, pressed)).toBe("held");
    expect(inputStatus({ ...released, capturedAt: 12.1 }, {
      ...moved, pointerInputAt: 12.5, buttonsDown: true,
    }, "keyboard")).toBe("held");
  });

  it("does not let subsequent movement hide a keyboard or mouse release", () => {
    const before = { ...idle, capturedAt: 9 };
    expect(inputCutoff(moved, "keyboard")).toBe(12);
    expect(inputCutoff(moved, "mouseButton")).toBe(13);
    expect(inputStatus(before, moved, "keyboard")).toBe("stale");
    const picture = { ...released, capturedAt: 12.1 };
    expect(inputStatus(picture, moved, "keyboard")).toBe("ready");
    expect(inputStatus(picture, moved, "pointer")).toBe("ready");
    expect(inputStatus(picture, moved, "mouseButton")).toBe("stale");
    const click = { ...moved, inputRevision: 6, pointerInputAt: 12.5 };
    expect(inputStatus(picture, click, "keyboard")).toBe("stale");
    expect(inputCutoff(click, "keyboard")).toBe(12.5);
    expect(inputCutoff(click, "passive")).toBe(12.5);
    expect(inputCutoff(click, "drawing")).toBeUndefined();
  });

  it("requires a new observation even when the event was delivered late", () => {
    const prior = { ...idle, capturedAt: 15 };
    expect(inputStatus(prior, released, "keyboard")).toBe("stale");
    expect(inputStatus({ ...released, capturedAt: 15 }, moved, "keyboard")).toBe("ready");
  });

  it("treats missing metadata as legacy only when absent on both sides", () => {
    const old = { capturedAt: 15 };
    expect(inputStatus(old)).toBe("legacy");
    expect(inputStatus(old, moved)).toBe("stale");
    expect(inputStatus({ ...moved, capturedAt: 15 }, {})).toBe("stale");
    expect(inputStatus({ capturedAt: 15, keyAt: 12 })).toBe("stale");
    expect(inputStatus(undefined)).toBe("stale");
    expect(hasInputBoundary(idle)).toBe(true);
    expect(hasInputBoundary({})).toBe(false);
  });

  it("rejects missing clocks, clock regression and revision regression", () => {
    const picture = { ...moved, capturedAt: 15 };
    for (const broken of [
      { ...moved, inputRevision: 4, keyAt: undefined },
      { ...moved, inputRevision: 4, keyAt: 11 },
      { ...moved, inputRevision: 2 },
      { ...moved, inputRevision: 4 },
      { ...moved, inputAt: 14, motionAt: 14 },
      { ...moved, inputRevision: 4, inputAt: 20 },
    ]) expect(inputStatus(picture, broken, "keyboard")).toBe("stale");
  });

  it("accepts a partial release and rejects inconsistent notices", () => {
    expect(inputNoticeSchema.safeParse({ ...pressed, kind: "key", edge: "up" }).success).toBe(true);
    for (const bad of [
      { kind: "input", edge: "up" },
      { ...pressed, kind: "key", edge: "scroll" },
      { ...released, kind: "key", edge: "repeat" },
      { ...released, kind: "input", edge: "up" },
      { ...idle, kind: "motion", edge: "move" },
      { ...pressed, kind: "key", edge: "down", inputRevision: Number.MAX_SAFE_INTEGER + 1 },
      { ...pressed, kind: "key", edge: "down", inputAt: Infinity },
    ]) expect(inputNoticeSchema.safeParse(bad).success).toBe(false);
  });
});
