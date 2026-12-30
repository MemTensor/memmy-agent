import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LockScreenRemoteController, type PowerSaveBlocker } from "../src/main/lock-screen-remote.js";
import type { SystemSleepBlock } from "../src/main/system-sleep-block.js";

const temporary: string[] = [];
afterEach(() => {
  for (const directory of temporary.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function temp(): string {
  const directory = mkdtempSync(path.join(tmpdir(), "memmy-lock-screen-"));
  temporary.push(directory);
  return directory;
}

function blocker(): PowerSaveBlocker & { starts: string[]; stops: number[] } {
  let nextId = 1;
  const started = new Set<number>();
  const fake = {
    starts: [] as string[],
    stops: [] as number[],
    start(type: "prevent-app-suspension" | "prevent-display-sleep") {
      fake.starts.push(type);
      const id = nextId++;
      started.add(id);
      return id;
    },
    stop(id: number) {
      fake.stops.push(id);
      started.delete(id);
    },
    isStarted(id: number) {
      return started.has(id);
    }
  };
  return fake;
}

function systemSleep(): SystemSleepBlock & { acquires: number; releases: number } {
  const calls = { acquires: 0, releases: 0, acquire() { calls.acquires += 1; }, release() { calls.releases += 1; } };
  return calls;
}

describe("LockScreenRemoteController", () => {
  it("defaults to off without holding any sleep block", () => {
    const root = temp();
    const power = blocker();
    const sleep = systemSleep();
    const controller = new LockScreenRemoteController(root, power, sleep);

    expect(controller.apply()).toBe(false);
    expect(controller.apply()).toBe(false);
    expect(power.starts).toEqual([]);
    expect(power.stops).toEqual([]);
    expect(sleep.acquires).toBe(0);
    expect(sleep.releases).toBe(0);
  });

  it.each([true, false])("restores an explicitly saved %s choice on startup", (enabled) => {
    const root = temp();
    new LockScreenRemoteController(root).set(enabled);
    const power = blocker();
    const sleep = systemSleep();
    const controller = new LockScreenRemoteController(root, power, sleep);

    expect(controller.apply()).toBe(enabled);
    expect(controller.apply()).toBe(enabled);
    expect(power.starts).toEqual(enabled ? ["prevent-app-suspension"] : []);
    expect(power.stops).toEqual([]);
    expect(sleep.acquires).toBe(enabled ? 1 : 0);
    expect(sleep.releases).toBe(0);
  });

  it("persists the switch and releases the sleep block only while it is off", () => {
    const root = temp();
    const power = blocker();
    const controller = new LockScreenRemoteController(root, power);
    controller.set(true);

    expect(controller.set(false)).toBe(false);
    expect(power.stops).toEqual([1]);
    expect(JSON.parse(readFileSync(path.join(root, "memmy-state", "lock-screen-remote.json"), "utf8"))).toEqual({ enabled: false });
    expect(new LockScreenRemoteController(root).read()).toBe(false);

    expect(controller.set(true)).toBe(true);
    expect(controller.set(true)).toBe(true);
    expect(power.starts).toEqual(["prevent-app-suspension", "prevent-app-suspension"]);
    expect(new LockScreenRemoteController(root).read()).toBe(true);

    expect(controller.set(false)).toBe(false);
    expect(power.stops).toEqual([1, 2]);
  });

  it("keeps the previous choice when Electron cannot start a blocker", () => {
    const root = temp();
    const power = blocker();
    const controller = new LockScreenRemoteController(root, power);
    controller.set(false);
    power.start = () => { throw new Error("power unavailable"); };
    expect(() => controller.set(true)).toThrow("power unavailable");
    expect(controller.read()).toBe(false);
  });

  it("releases both requests on quit without disabling the next startup", () => {
    const root = temp();
    const power = blocker();
    const sleep = systemSleep();
    const controller = new LockScreenRemoteController(root, power, sleep);
    controller.set(true);
    controller.dispose();
    controller.dispose();
    expect(power.stops).toEqual([1]);
    expect(sleep.releases).toBe(1);
    expect(new LockScreenRemoteController(root, power).apply()).toBe(true);
    expect(power.starts).toHaveLength(2);
  });

  it("keeps the saved choice when the power API is unavailable", () => {
    const root = temp();
    expect(new LockScreenRemoteController(root, null).set(false)).toBe(false);
    expect(new LockScreenRemoteController(root).apply()).toBe(false);
  });

  it("holds and releases the platform system-sleep block with the switch", () => {
    const root = temp();
    const power = blocker();
    const sleep = systemSleep();
    const controller = new LockScreenRemoteController(root, power, sleep);

    expect(controller.set(true)).toBe(true);
    expect(controller.apply()).toBe(true);
    expect(sleep.acquires).toBe(1);
    expect(sleep.releases).toBe(0);
    expect(power.starts).toEqual(["prevent-app-suspension"]);

    expect(controller.set(false)).toBe(false);
    expect(controller.set(false)).toBe(false);
    expect(sleep.releases).toBe(1);
    expect(power.stops).toEqual([1]);

    expect(controller.set(true)).toBe(true);
    expect(sleep.acquires).toBe(2);
    expect(power.starts).toEqual(["prevent-app-suspension", "prevent-app-suspension"]);
  });

  it("still blocks system sleep when the Electron power API is unavailable", () => {
    const root = temp();
    const sleep = systemSleep();
    const controller = new LockScreenRemoteController(root, null, sleep);
    expect(controller.set(true)).toBe(true);
    expect(sleep.acquires).toBe(1);
    expect(controller.set(false)).toBe(false);
    expect(sleep.releases).toBe(1);
  });

  it.each(["{", "{}", '{"enabled":"true"}', "null"])("leaves the switch off for invalid saved preferences: %s", (contents) => {
    const root = temp();
    const file = path.join(root, "memmy-state", "lock-screen-remote.json");
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, contents);
    const power = blocker();
    const sleep = systemSleep();
    expect(new LockScreenRemoteController(root, power, sleep).apply()).toBe(false);
    expect(power.starts).toEqual([]);
    expect(sleep.acquires).toBe(0);
  });
});
