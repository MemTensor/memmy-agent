import { describe, expect, it, vi } from "vitest";
import type { Input } from "electron";
import type { PanelState } from "../src/main/side-dive/contract.js";
import { StopShortcut } from "../src/main/side-dive/stop-shortcut.js";

const shortcut = "Command+Shift+.";
const key: Input = {
  code: "Period", key: ">", type: "keyDown", shift: true, meta: true, control: false,
  alt: false, location: 0, isComposing: false, isAutoRepeat: false, modifiers: ["shift", "meta"],
};
function rig() {
  const state: Pick<PanelState, "phase" | "busy"> = { phase: "thinking", busy: true };
  let current = true;
  const callbacks: Array<() => void> = [];
  const keys = {
    isRegistered: vi.fn(() => false),
    register: vi.fn((name: string, cb: () => void) => {
      callbacks.push(cb);
      return name === shortcut;
    }),
    unregister: vi.fn(),
  };
  const stop = vi.fn();
  const binding = new StopShortcut(keys, () => current ? state : undefined, stop);
  return { state, keys, callbacks, binding, stop, invalidate: () => { current = false; } };
}

describe("SideDive running stop shortcut", () => {
  it("registers once per executing interval and ignores callbacks from the previous task", () => {
    const {binding, keys, stop, callbacks, state} = rig();
    for (const phase of ["thinking", "looking", "acting", "waiting"] as const) {
      state.phase = phase;
      expect(binding.sync()).toBe(true);
    }
    expect(keys.register).toHaveBeenCalledOnce();
    expect(keys.register).toHaveBeenCalledWith(shortcut, expect.any(Function));
    state.busy = false;
    expect(binding.sync()).toBe(false);
    expect(keys.unregister).toHaveBeenCalledExactlyOnceWith(shortcut);
    state.busy = true;
    expect(binding.sync()).toBe(true);
    callbacks[0]();
    expect(stop).not.toHaveBeenCalled();
    stop.mockImplementation(() => { expect(binding.sync()).toBe(false); });
    callbacks[1]();
    callbacks[1]();
    expect(stop).toHaveBeenCalledOnce();
    expect(keys.unregister).toHaveBeenCalledTimes(2);
    binding.release();
    expect(keys.unregister).toHaveBeenCalledTimes(2);
  });
  it.each(["ready", "paused", "done", "error"] as const)(
    "returns the Finder combination in %s even before a final busy update", phase => {
      const {binding, keys, stop, callbacks, state} = rig();
      binding.sync();
      state.phase = phase;
      expect(binding.sync()).toBe(false);
      expect(keys.unregister).toHaveBeenCalledExactlyOnceWith(shortcut);
      expect(binding.local(key)).toBe(false);
      callbacks[0]();
      expect(stop).not.toHaveBeenCalled();
    },
  );
  it.each(["own", "external", "error"])("never overrides, claims or releases a conflicting %s key", mode => {
    const {binding, keys, stop, state} = rig();
    if (mode === "own") keys.isRegistered.mockReturnValue(true);
    if (mode === "external") keys.register.mockReturnValue(false);
    if (mode === "error") keys.register.mockImplementation(() => { throw Error("not available"); });
    for (let i = 0; i < 5; i++) expect(binding.sync()).toBe(false);
    expect(keys.register).toHaveBeenCalledTimes(mode === "own" ? 0 : 1);
    expect(binding.local(key)).toBe(false);
    expect(stop).not.toHaveBeenCalled();
    state.busy = false;
    binding.sync();
    binding.release();
    expect(keys.unregister).not.toHaveBeenCalled();
  });
  it("rejects stale permissions even when a callback was already queued", () => {
    const {binding, keys, stop, callbacks, invalidate} = rig();
    expect(binding.sync()).toBe(true);
    invalidate();
    callbacks[0]();
    expect(keys.unregister).toHaveBeenCalledExactlyOnceWith(shortcut);
    expect(stop).not.toHaveBeenCalled();
  });
  it("keeps the already held chord across a modifier-driven pause and releases on key up", () => {
    const {binding, callbacks, state, stop} = rig();
    expect(binding.sync()).toBe(true);
    binding.input({kind: "key", edge: "flags", keysDown: true});
    state.phase = "paused";
    expect(binding.sync()).toBe(true);
    binding.input({kind: "key", edge: "flags", keysDown: false});
    expect(binding.sync()).toBe(false);
    callbacks[0]();
    expect(stop).not.toHaveBeenCalled();
    binding.input({kind: "key", edge: "flags", keysDown: true});
    expect(binding.sync()).toBe(false);
    state.phase = "acting";
    binding.sync();
    binding.input({kind: "key", edge: "flags", keysDown: true});
    state.phase = "paused";
    expect(binding.sync()).toBe(true);
    callbacks[1]();
    expect(stop).toHaveBeenCalledOnce();
  });
  it.each([".", ">", "。"])("uses physical Period even when the generated text is %s", text => {
    const {binding, callbacks, stop} = rig();
    expect(binding.sync()).toBe(true);
    expect(binding.local({...key, key: text})).toBe(true);
    callbacks[0]();
    expect(stop).toHaveBeenCalledOnce();
  });
  it.each([
    {code: "NumpadDecimal", key: "."}, {code: "Slash", key: "."}, {code: "KeyK", key: "."},
    {type: "keyUp"}, {meta: false}, {shift: false}, {alt: true}, {control: true},
    {isAutoRepeat: true}, {isComposing: true},
  ])("leaves unrelated input untouched %#", changed => {
    const {binding, keys, stop} = rig();
    binding.sync();
    expect(binding.local({...key, ...changed})).toBe(false);
    expect(stop).not.toHaveBeenCalled();
    expect(keys.unregister).not.toHaveBeenCalled();
  });
});
