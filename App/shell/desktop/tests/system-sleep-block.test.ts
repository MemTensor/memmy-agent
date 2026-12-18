import { describe, expect, it } from "vitest";
import {
  createAcPowerSource,
  createSystemSleepBlock,
  createWindowsSystemPowerRequest,
  WindowsSystemSleepBlock,
  type SystemPowerRequest,
  type SystemSleepPowerSource
} from "../src/main/system-sleep-block.js";

function powerSource(onBattery: boolean): SystemSleepPowerSource & { setOnBattery(next: boolean): void } {
  let battery = onBattery;
  const listeners = new Set<(next: boolean) => void>();
  return {
    isOnBatteryPower: () => battery,
    listen(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    setOnBattery(next) {
      battery = next;
      for (const listener of [...listeners]) listener(next);
    }
  };
}

function requests(): SystemPowerRequest & { events: string[] } {
  const events: string[] = [];
  return {
    events,
    hold() { events.push("hold"); },
    clear() { events.push("clear"); }
  };
}

describe("system sleep block", () => {
  it("leaves macOS and Linux on the shared Electron idle-sleep block", () => {
    expect(createSystemSleepBlock("darwin")).toBeNull();
    expect(createSystemSleepBlock("linux")).toBeNull();
    expect(createSystemSleepBlock("win32")).toEqual(expect.any(WindowsSystemSleepBlock));
  });

  it("holds one system power request while plugged in and releases it when the switch turns off", () => {
    const api = requests();
    let ready = 0;
    const block = createSystemSleepBlock("win32", {
      power: powerSource(false),
      requests: api,
      onReady: () => { ready += 1; }
    });
    if (!block) throw new Error("expected a Windows sleep block");
    block.acquire();
    block.acquire();
    expect(api.events).toEqual(["hold"]);
    expect(ready).toBe(1);
    block.release();
    block.release();
    expect(api.events).toEqual(["hold", "clear"]);
  });

  it("holds the request only while the computer is plugged in", () => {
    const power = powerSource(true);
    const api = requests();
    let ready = 0;
    let batteryNotices = 0;
    const block = createSystemSleepBlock("win32", {
      power,
      requests: api,
      onReady: () => { ready += 1; },
      onBattery: () => { batteryNotices += 1; }
    });
    if (!block) throw new Error("expected a Windows sleep block");

    block.acquire();
    expect(api.events).toEqual([]);
    expect(ready).toBe(0);
    expect(batteryNotices).toBe(1);

    power.setOnBattery(false);
    expect(api.events).toEqual(["hold"]);
    expect(ready).toBe(1);

    power.setOnBattery(true);
    expect(api.events).toEqual(["hold", "clear"]);
    expect(batteryNotices).toBe(2);

    block.release();
    power.setOnBattery(false);
    expect(api.events).toEqual(["hold", "clear"]);
    expect(batteryNotices).toBe(2);
  });

  it("reports a power-request failure and does not clear a request it never held", () => {
    const errors: unknown[] = [];
    let clears = 0;
    const block = createSystemSleepBlock("win32", {
      power: powerSource(false),
      requests: {
        hold() { throw new Error("nope"); },
        clear() { clears += 1; }
      },
      report: (error) => errors.push(error)
    });
    if (!block) throw new Error("expected a Windows sleep block");
    block.acquire();
    block.release();
    expect(errors).toEqual([expect.any(Error)]);
    expect(clears).toBe(0);
  });

  it("reports a missing power source instead of holding a request", () => {
    const errors: unknown[] = [];
    const api = requests();
    const block = createSystemSleepBlock("win32", {
      requests: api,
      report: (error) => errors.push(error)
    });
    if (!block) throw new Error("expected a Windows sleep block");
    block.acquire();
    block.release();
    expect(api.events).toEqual([]);
    expect(errors).toEqual([expect.objectContaining({ message: expect.stringMatching(/power source/) })]);
  });

  it("follows AC and battery transitions from the Electron power monitor", () => {
    let battery = false;
    const listeners: Record<"on-ac" | "on-battery", Array<() => void>> = { "on-ac": [], "on-battery": [] };
    const source = createAcPowerSource({
      isOnBatteryPower: () => battery,
      on(event, listener) { listeners[event].push(listener); },
      off(event, listener) {
        listeners[event] = listeners[event].filter((candidate) => candidate !== listener);
      }
    });
    const seen: boolean[] = [];
    const stop = source.listen((onBattery) => seen.push(onBattery));
    expect(source.isOnBatteryPower()).toBe(false);
    battery = true;
    listeners["on-battery"][0]?.();
    listeners["on-ac"][0]?.();
    stop();
    expect(listeners["on-ac"]).toEqual([]);
    expect(listeners["on-battery"]).toEqual([]);
    expect(seen).toEqual([true, false]);
  });

  it.skipIf(process.platform !== "win32")("creates and clears a system-required power request in this process", () => {
    const request = createWindowsSystemPowerRequest();
    try {
      request.hold();
      request.hold();
    } finally {
      request.clear();
    }
    request.clear();
  });
});
