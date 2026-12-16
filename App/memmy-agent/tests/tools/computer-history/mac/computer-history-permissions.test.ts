import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ComputerHistoryDemoService } from "../../../../src/tools/computer-history/mac/computer-history-api.js";
import type { HistoryPermissions } from "../../../../src/tools/computer-history/mac/permissions.js";

const roots: string[] = [];
const instances: ComputerHistoryDemoService[] = [];
const granted = { supported: true, accessibility: true, inputMonitoring: true };
const startupTimeout = "Timed out waiting for Memmy Computer Use.app agent to start.";
function service(permissionReader: () => Promise<HistoryPermissions>,
  root = fs.mkdtempSync(path.join(os.tmpdir(), "memmy-permission-test-"))) {
  roots.push(root);
  const instance = new ComputerHistoryDemoService({ permissionReader,
    historyDirectory: path.join(root, "histories"), recordingDirectory: path.join(root, "recordings"),
    workflowDirectory: path.join(root, "workflows"), observationSettingsFile: path.join(root, "settings.json"),
  });
  instances.push(instance);
  return { instance, root };
}
afterEach(async () => {
  await Promise.all(instances.splice(0).map((instance) => instance.shutdown()));
  roots.splice(0).forEach((root) => fs.rmSync(root, { recursive: true, force: true }));
  vi.useRealTimers();
  vi.restoreAllMocks();
});
describe("Computer History permission preflight", () => {
  it.each([[false, false], [false, true]])("blocks recording before file writes with Accessibility=%s Input Monitoring=%s", async (accessibility, inputMonitoring) => {
    const status = { supported: true, accessibility, inputMonitoring };
    const { instance, root } = service(async () => status);
    const start = vi.spyOn(instance, "startObservation");
    const before = fs.readdirSync(root, { recursive: true });
    const result = await instance.startObservationWithPermissions();
    expect(result.observation).toMatchObject({ state: "stopped", error: null, segmentId: null, permissions: status });
    expect(start).not.toHaveBeenCalled();
    expect(fs.readdirSync(root, { recursive: true })).toEqual(before);
  });
  it.each([true, false])("checks Accessibility on start and resume with Input Monitoring=%s", async (inputMonitoring) => {
    const read = vi.fn().mockResolvedValue({ ...granted, inputMonitoring });
    const { instance } = service(read);
    const start = vi.spyOn(instance, "startObservation").mockImplementation(() => instance.snapshot());
    const resume = vi.spyOn(instance, "resumeObservation").mockImplementation(() => instance.snapshot());
    await instance.startObservationWithPermissions();
    expect(start).toHaveBeenCalledOnce();
    await instance.startObservationWithPermissions(true);
    expect(resume).toHaveBeenCalledOnce();
    read.mockResolvedValue({ ...granted, accessibility: false });
    await instance.startObservationWithPermissions();
    expect(start).toHaveBeenCalledOnce();
    expect(read).toHaveBeenCalledTimes(3);
  });
  it.each([
    startupTimeout,
    "human history recording failed: Timed out waiting for the Memmy-owned native agent.",
  ])("rechecks permissions after 500 ms for %s", async (message) => {
    vi.useFakeTimers();
    const read = vi.fn().mockRejectedValueOnce(new Error(`Command failed: helper --permissions\n${message}\n`))
      .mockResolvedValue(granted);
    const { instance } = service(read);
    const start = vi.spyOn(instance, "startObservation").mockImplementation(() => instance.snapshot());
    const pending = expect(instance.startObservationWithPermissions()).resolves
      .toMatchObject({ observation: { permissions: granted } });
    await expect(instance.pauseObservation()).rejects.toThrow("not running");
    await vi.advanceTimersByTimeAsync(499);
    expect(read).toHaveBeenCalledOnce();
    expect(start).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(read).toHaveBeenCalledTimes(2);
    expect(start).toHaveBeenCalledOnce();
  });

  it("returns the second timeout after exhausting the single startup retry", async () => {
    vi.useFakeTimers();
    const read = vi.fn().mockRejectedValueOnce(new Error(startupTimeout))
      .mockRejectedValue(new Error(`Second probe\n${startupTimeout}`));
    const { instance } = service(read);
    const pending = expect(instance.startObservationWithPermissions()).rejects.toThrow("Second probe");
    await vi.advanceTimersByTimeAsync(10_000);
    await pending;
    expect(read).toHaveBeenCalledTimes(2);
    expect(instance.snapshot().observation).toMatchObject({ state: "stopped", segmentId: null });
  });

  it("uses the fresh denial when permissions were withheld after a startup timeout", async () => {
    vi.useFakeTimers();
    const denied = { ...granted, accessibility: false };
    const read = vi.fn().mockRejectedValueOnce(new Error(startupTimeout)).mockResolvedValue(denied);
    const { instance } = service(read);
    const start = vi.spyOn(instance, "startObservation");
    const pending = expect(instance.startObservationWithPermissions()).resolves
      .toMatchObject({ observation: { state: "stopped", permissions: denied, error: null } });
    await vi.advanceTimersByTimeAsync(500);
    await pending;
    expect(read).toHaveBeenCalledTimes(2);
    expect(start).not.toHaveBeenCalled();
  });

  it.each(["stop", "shutdown", "new start"])("cancels the waiting retry on %s", async (action) => {
    vi.useFakeTimers();
    const read = vi.fn().mockRejectedValueOnce(new Error(startupTimeout)).mockResolvedValue(granted);
    const { instance } = service(read);
    const start = vi.spyOn(instance, "startObservation").mockImplementation(() => instance.snapshot());
    const pending = expect(instance.startObservationWithPermissions()).resolves.toBeDefined();
    await vi.advanceTimersByTimeAsync(100);
    expect(read).toHaveBeenCalledOnce();
    if (action === "stop") await instance.stopObservation();
    else if (action === "shutdown") await instance.shutdown();
    else await instance.startObservationWithPermissions();
    // The superseded request settles without advancing the 500 ms timer.
    await pending;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(read).toHaveBeenCalledTimes(action === "new start" ? 2 : 1);
    expect(start).toHaveBeenCalledTimes(action === "new start" ? 1 : 0);
  });

  it.each([
    ["stop", "success"], ["stop", "failure"],
    ["shutdown", "success"], ["shutdown", "failure"],
    ["new start", "success"], ["new start", "failure"],
  ])("ignores a late restore preflight after %s (%s)", async (action, outcome) => {
    const denied = { ...granted, accessibility: false };
    let finish!: () => void;
    const read = vi.fn<() => Promise<HistoryPermissions>>()
      .mockResolvedValueOnce(denied)
      .mockImplementationOnce(() => new Promise((resolve, reject) => {
        finish = outcome === "success"
          ? () => resolve(granted)
          : () => reject(new Error("late helper unavailable"));
      }))
      .mockResolvedValue(denied);
    const { instance, root } = service(read);
    const intent = path.join(root, "histories", "recording-intent.json");
    fs.mkdirSync(path.dirname(intent), { recursive: true });
    fs.writeFileSync(intent, JSON.stringify({ state: "running" }));
    await instance.checkPermissions();
    const start = vi.spyOn(instance, "startObservation").mockImplementation(() => instance.snapshot());
    const restoring = instance.restoreObservationOnLaunch();
    if (action === "stop") {
      await expect(instance.stopObservation()).resolves.toMatchObject({ observation: { state: "stopped" } });
    } else if (action === "shutdown") await instance.shutdown();
    else await instance.startObservationWithPermissions();

    finish();
    await restoring;
    expect(instance.snapshot().observation).toMatchObject({ state: "stopped", permissions: denied, error: null });
    expect(start).not.toHaveBeenCalled();
    expect(JSON.parse(fs.readFileSync(intent, "utf8"))).toEqual({ state: action === "stop" ? "stopped" : "running" });
    if (action === "stop") {
      const reopenedRead = vi.fn(async () => granted);
      const { instance: reopened } = service(reopenedRead, root);
      await reopened.restoreObservationOnLaunch();
      expect(reopenedRead).not.toHaveBeenCalled();
      expect(reopened.snapshot().observation.state).toBe("stopped");
    }
  });

  it.each([
    "helper unavailable",
    `Window title: ${startupTimeout}`,
    `${startupTimeout}\nhuman history recording failed: missing macOS permission: Accessibility.`,
  ])("reports a non-retryable preflight failure without retrying: %s", async (message) => {
    const read = vi.fn().mockRejectedValue(new Error(message));
    const { instance } = service(read);
    await expect(instance.startObservationWithPermissions()).rejects.toThrow(message);
    expect(read).toHaveBeenCalledOnce();
    expect(instance.snapshot().observation.segmentId).toBeNull();
  });
});
