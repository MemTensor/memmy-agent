// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PluginsClient } from "../../api/plugins-client.js";
import { PLUGIN_CHANGE_EVENT } from "../../lib/plugin-change-event.js";
import { startPluginAutoUpdates } from "../plugin-auto-updates.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
  cleanups.splice(0).forEach(stop => stop());
  vi.useRealTimers();
});

function fixture(version = "2.0.0", installedVersion: string | null = "1.0.0", canInstall = true, autoUpdateFromVersion?: string) {
  const catalog = vi.fn(async () => [{ manifest: { id: "review", version }, eligibility: { canInstall }, autoUpdateFromVersion }]);
  const list = vi.fn(async () => installedVersion ? [{ id: "review", version: installedVersion }] : []);
  const update = vi.fn(async () => undefined);
  const client = { catalog, list, update } as unknown as PluginsClient;
  cleanups.push(startPluginAutoUpdates(client, "account"));
  return { catalog, list, update, client };
}

describe("desktop plugin auto-updates", () => {
  it.each([
    ["2.0.0", "1.0.0", true, "1.0.0", true],
    ["1.0.0", "1.0.0", true, "1.0.0", false],
    ["1.0.0", "2.0.0", true, "2.0.0", false],
    ["2.0.0", null, true, undefined, false],
    ["2.0.0", "1.0.0", false, "1.0.0", false],
    ["2.0.0-beta.1", "2.0.0", true, "2.0.0", false],
    ["2.0.0", "2.0.0-beta.1", true, "2.0.0-beta.1", true],
    ["2.0.0", "1.0.0", true, undefined, false],
    ["3.0.0", "2.0.0", true, "1.0.0", false]
  ] as const)("checks catalog %s against installed %s, eligibility %s and authorized version %s", async (version, installed, eligible, pinned, expected) => {
    const f = fixture(version, installed, eligible, pinned);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(f.list).toHaveBeenCalledOnce();
    expect(f.catalog).toHaveBeenCalledOnce();
    if (expected) expect(f.update).toHaveBeenCalledExactlyOnceWith("review", version, pinned);
    else expect(f.update).not.toHaveBeenCalled();
  });

  it("retries on later checks and coalesces an in-flight update", async () => {
    vi.useFakeTimers();
    const f = fixture("2.0.0", "1.0.0", true, "1.0.0");
    let fail!: (error: Error) => void;
    f.update.mockReturnValueOnce(new Promise((_resolve, reject) => { fail = reject; }));
    await vi.advanceTimersByTimeAsync(0);
    expect(f.update).toHaveBeenCalledExactlyOnceWith("review", "2.0.0", "1.0.0");
    window.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(f.update).toHaveBeenCalledOnce();
    fail(new Error("registry temporarily offline"));
    await vi.advanceTimersByTimeAsync(0);
    window.dispatchEvent(new Event(PLUGIN_CHANGE_EVENT));
    await vi.advanceTimersByTimeAsync(0);
    expect(f.update).toHaveBeenCalledOnce();
    f.update.mockImplementationOnce(async () => {
      f.list.mockResolvedValue([{ id: "review", version: "2.0.0" }]);
      window.dispatchEvent(new Event(PLUGIN_CHANGE_EVENT));
    });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(f.update).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(f.update).toHaveBeenCalledTimes(2);
  });

  it("shares polling, retries catalog failures and stops after the last mount", async () => {
    vi.useFakeTimers();
    const f = fixture();
    const release = startPluginAutoUpdates(f.client, "account");
    await vi.advanceTimersByTimeAsync(0);
    expect(f.catalog).toHaveBeenCalledOnce();
    f.catalog.mockRejectedValueOnce(new Error("offline"));
    window.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(0);
    expect(f.catalog).toHaveBeenCalledTimes(2);
    release();
    window.dispatchEvent(new Event(PLUGIN_CHANGE_EVENT));
    await vi.advanceTimersByTimeAsync(0);
    expect(f.catalog).toHaveBeenCalledTimes(3);
    cleanups.pop()!();
    window.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(f.catalog).toHaveBeenCalledTimes(3);
  });

  it("ignores a completed catalog read after leaving the account", async () => {
    let finish!: (value: unknown[]) => void;
    const update = vi.fn();
    const client = {
      list: async () => [{ id: "review", version: "1.0.0" }],
      catalog: () => new Promise(resolve => { finish = resolve; }), update
    } as unknown as PluginsClient;
    const stop = startPluginAutoUpdates(client, "first");
    stop();
    finish([{ manifest: { id: "review", version: "2.0.0" }, eligibility: { canInstall: true }, autoUpdateFromVersion: "1.0.0" }]);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(update).not.toHaveBeenCalled();
  });
});
