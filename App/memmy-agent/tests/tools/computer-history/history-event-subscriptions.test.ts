import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ComputerHistoryDemoService } from "../../../src/tools/computer-history/mac/computer-history-api.js";
import { WeChatHistoryConsentStore } from "../../../src/tools/computer-history/mac/wechat-consent.js";

const roots: string[] = [], services: ComputerHistoryDemoService[] = [];
afterEach(async () => { await Promise.all(services.splice(0).map(service => service.shutdown())); roots.splice(0).forEach(root => fs.rmSync(root, { recursive: true, force: true })); });
function fixture(authorized = true, health = ["observer_ready", "heartbeat"], intervalAware = true) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "shared-history-capture-")); roots.push(root);
  const recorderScript = path.join(root, "recorder.cjs");
  fs.writeFileSync(recorderScript, `
const fs = require('node:fs'), readline = require('node:readline');
const file = process.argv[process.argv.indexOf('--out') + 1];
fs.appendFileSync(file, JSON.stringify({ recordType:'human_event', eventType:'recording_started', timestamp:new Date().toISOString() })+'\\n');
const mark = code => console.log('[recorder-health] '+JSON.stringify({code,timestamp:new Date().toISOString()}));
${JSON.stringify(health)}.forEach(mark);
readline.createInterface({input:process.stdin}).on('line', line => {
 const input=JSON.parse(line); if(input.kind !== 'checkpoint') return;
 setTimeout(() => {
  fs.appendFileSync(file, JSON.stringify({recordType:'human_event', eventType:'text_input', timestamp:new Date().toISOString(), details:{text:'controlled fixture'}})+'\\n');
  const fd=fs.openSync(file,'r+'); fs.fsyncSync(fd); fs.closeSync(fd);
  console.log('[recorder-checkpoint] '+JSON.stringify({id:input.id,complete:true,rangeEvaluated:${intervalAware} && !!input.from}));
 },10);
});
process.on('SIGTERM',()=>process.exit(0));
`);
  const service = new ComputerHistoryDemoService({ recorderScript, permissionReader: async () => ({ supported: true, accessibility: authorized, inputMonitoring: authorized }),
    historyDirectory: path.join(root, "histories"), recordingDirectory: path.join(root, "recordings"),
    workflowDirectory: path.join(root, "workflows"), observationSettingsFile: path.join(root, "settings.json"), weChatConsentFile: path.join(root, "consent.json") });
  // Windows has no TCC prompt; simulate a denied Host preflight result directly.
  if (!authorized) vi.spyOn(service, "checkPermissions").mockResolvedValue({ supported: true, accessibility: false, inputMonitoring: false });
  services.push(service);
  const child = () => (service as unknown as { segment: { child: { pid: number } } }).segment?.child;
  return { service, root, pid: () => child()?.pid };
}
function deferredPermissions() {
  type Permissions = Awaited<ReturnType<ComputerHistoryDemoService["checkPermissions"]>>;
  let grant!: (permissions: Permissions) => void;
  let reject!: (error: Error) => void;
  const pending = new Promise<Permissions>((resolve, fail) => { grant = resolve; reject = fail; });
  return { pending, grant, reject };
}

const granted = { supported: true, accessibility: true, inputMonitoring: true };
function intent(root: string) {
  return JSON.parse(fs.readFileSync(path.join(root, "histories/recording-intent.json"), "utf8")).state;
}

describe("Computer History capture subscriptions", () => {
  it("retains the live collector if History stops in the same turn as the first acquisition", async () => {
    const f = fixture();
    await f.service.startObservationWithPermissions();
    const pid = f.pid();
    const acquiring = f.service.acquireEventCapture();
    const stopped = await f.service.stopObservation();
    const subscription = await acquiring;
    expect(stopped.observation.state).toBe("stopped");
    expect(intent(f.root)).toBe("stopped");
    expect(f.pid()).toBe(pid);
    expect(await subscription.checkpoint()).toMatchObject({ running: true, complete: true });
    await subscription.release();
    expect(f.pid()).toBeUndefined();
    expect(intent(f.root)).toBe("stopped");
  });

  it.each(["stopped", "paused"])("keeps the first subscription alive if History stops during a %s bootstrap", async state => {
    const f = fixture();
    if (state === "paused") {
      f.service.startObservation();
      await f.service.pauseObservation();
    }
    const probe = deferredPermissions();
    const read = vi.spyOn(f.service, "checkPermissions").mockReturnValueOnce(probe.pending);
    const acquiring = f.service.acquireEventCapture();
    await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
    const stopped = f.service.stopObservation();
    probe.grant(granted);
    const [snapshot, subscription] = await Promise.all([stopped, acquiring]);
    expect(snapshot.observation.state).toBe("stopped");
    expect(f.service.observationStatus().state).toBe("stopped");
    expect(f.service.getBrowserCaptureIntent().enabled).toBe(false);
    expect(intent(f.root)).toBe("stopped");
    expect(await subscription.checkpoint()).toMatchObject({ running: true, complete: true });
    await subscription.release();
    expect(f.pid()).toBeUndefined();
    expect(intent(f.root)).toBe("stopped");
  });

  it.each(["stop", "pause"])("ignores a late History start after shared %s through the last release", async action => {
    const f = fixture();
    await f.service.startObservationWithPermissions();
    const first = await f.service.acquireEventCapture();
    const last = await f.service.acquireEventCapture();
    const pid = f.pid();
    const probe = deferredPermissions();
    vi.spyOn(f.service, "checkPermissions").mockReturnValueOnce(probe.pending);
    const pending = f.service.startObservationWithPermissions();
    const expected = action === "stop" ? "stopped" : "paused";
    if (action === "stop") await f.service.stopObservation();
    else await f.service.pauseObservation();
    probe.grant(granted);
    await pending;
    await first.release();
    expect(intent(f.root)).toBe(expected);
    expect(f.service.observationStatus().state).toBe(expected);
    expect(f.pid()).toBe(pid);
    expect(await last.checkpoint()).toMatchObject({ running: true, complete: true });
    await last.release();
    expect(f.pid()).toBeUndefined();
    expect(f.service.observationStatus().state).toBe(expected);
    expect(intent(f.root)).toBe(expected);
  });

  it.each(["success", "failure"])("isolates obsolete History %s from a newer start on a subscribed collector", async outcome => {
    const f = fixture();
    const subscription = await f.service.acquireEventCapture();
    const pid = f.pid();
    const probe = deferredPermissions();
    vi.spyOn(f.service, "checkPermissions").mockReturnValueOnce(probe.pending);
    const older = f.service.startObservationWithPermissions();
    await f.service.startObservationWithPermissions();
    if (outcome === "success") probe.grant({ ...granted, accessibility: false });
    else probe.reject(new Error("late probe failure"));
    await older;
    expect(f.service.snapshot().observation).toMatchObject({ state: "running", permissions: granted, error: null });
    await subscription.release();
    expect(f.pid()).toBe(pid);
    expect(intent(f.root)).toBe("running");
  });

  it.each(["success", "failure"])("isolates a late launch restore %s from the first authorized subscription", async outcome => {
    const f = fixture();
    const histories = path.join(f.root, "histories");
    fs.mkdirSync(histories, { recursive: true });
    fs.writeFileSync(path.join(histories, "recording-intent.json"), JSON.stringify({ state: "running" }));
    const probe = deferredPermissions();
    vi.spyOn(f.service, "checkPermissions").mockReturnValueOnce(probe.pending);
    const restoring = f.service.restoreObservationOnLaunch();
    const subscription = await f.service.acquireEventCapture();
    const pid = f.pid();
    if (outcome === "success") probe.grant(granted);
    else probe.reject(new Error("late restore failure"));
    await restoring;
    expect(f.service.snapshot().observation).toMatchObject({ state: "stopped", error: null });
    expect(f.pid()).toBe(pid);
    expect(await subscription.checkpoint()).toMatchObject({ running: true, complete: true });
    await subscription.release();
    expect(f.pid()).toBeUndefined();
    expect(intent(f.root)).toBe("stopped");
  });

  it("shares a newer History start with a pending first acquisition without publishing stale permissions", async () => {
    const f = fixture();
    const probe = deferredPermissions();
    const read = vi.spyOn(f.service, "checkPermissions").mockReturnValueOnce(probe.pending);
    const acquiring = f.service.acquireEventCapture();
    await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
    await f.service.startObservationWithPermissions();
    const pid = f.pid();
    probe.grant({ ...granted, inputMonitoring: false });
    const subscription = await acquiring;
    expect(f.service.snapshot().observation).toMatchObject({ state: "running", permissions: granted });
    expect(await subscription.checkpoint()).toMatchObject({ running: true, complete: true });
    await subscription.release();
    expect(f.pid()).toBe(pid);
    expect(intent(f.root)).toBe("running");
  });

  it("does not leave an intent override when first acquisition fails after a History stop", async () => {
    const f = fixture();
    const probe = deferredPermissions();
    const read = vi.spyOn(f.service, "checkPermissions").mockReturnValueOnce(probe.pending);
    const acquiring = f.service.acquireEventCapture();
    await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
    const stopped = f.service.stopObservation();
    probe.grant({ ...granted, accessibility: false });
    await expect(acquiring).rejects.toThrow("capture_permission_required");
    expect((await stopped).observation.state).toBe("stopped");
    expect(f.service.eventCaptureActive).toBe(false);
    expect(f.pid()).toBeUndefined();
    await f.service.startObservationWithPermissions();
    expect(f.service.observationStatus().state).toBe("running");
    expect(intent(f.root)).toBe("running");
  });

  it("cancels a shared History retry without interrupting subscription checkpoints", async () => {
    const f = fixture();
    const subscription = await f.service.acquireEventCapture();
    const pid = f.pid();
    const read = vi.spyOn(f.service, "checkPermissions")
      .mockRejectedValueOnce(new Error("Timed out waiting for Memmy Computer Use.app agent to start."));
    vi.useFakeTimers();
    try {
      const pending = f.service.startObservationWithPermissions();
      await vi.advanceTimersByTimeAsync(100);
      await f.service.stopObservation();
      await pending;
      await vi.advanceTimersByTimeAsync(1_000);
      expect(read).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
    expect(f.pid()).toBe(pid);
    expect(await subscription.checkpoint()).toMatchObject({ running: true, complete: true });
    await subscription.release();
    expect(f.pid()).toBeUndefined();
  });

  it("cancels a first subscription retry on shutdown without reporting a permission denial", async () => {
    const f = fixture();
    const read = vi.spyOn(f.service, "checkPermissions")
      .mockRejectedValueOnce(new Error("Timed out waiting for Memmy Computer Use.app agent to start."));
    vi.useFakeTimers();
    try {
      const acquiring = expect(f.service.acquireEventCapture()).rejects.toThrow("capture_shutting_down");
      await vi.advanceTimersByTimeAsync(100);
      await f.service.shutdown();
      await acquiring;
      await vi.advanceTimersByTimeAsync(1_000);
      expect(read).toHaveBeenCalledOnce();
      expect(f.service.eventCaptureActive).toBe(false);
      expect(f.pid()).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("retains an earlier gap after recovery when a Mac boundary does not certify the interval", async () => {
    const f = fixture(true, ["observer_unavailable", "observer_ready", "heartbeat"], false);
    const subscription = await f.service.acquireEventCapture();
    await subscription.checkpoint();
    const damaged = await subscription.checkpoint({ from: "2020-01-01T00:00:00.000Z" });
    expect(damaged).toMatchObject({ running: true, complete: false, rangeEvaluated: false });
    expect(damaged.limitations.some(value => value.includes("observer_unavailable"))).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 5));
    expect(await subscription.checkpoint({ from: new Date().toISOString() })).toMatchObject({ running: true, complete: true, rangeEvaluated: false });
    await subscription.release();
  });
  it("judges historical health gaps by the requested interval and merges identical native checkpoints", async () => {
    const f = fixture(true, ["observer_ready", "heartbeat", "ax_snapshot_budget_exceeded"]);
    const subscription = await f.service.acquireEventCapture();
    await subscription.checkpoint(); // Wait for startup diagnostics to arrive.
    const damaged = await subscription.checkpoint({ from: "2020-01-01T00:00:00.000Z" });
    expect(damaged).toMatchObject({ complete: false, rangeEvaluated: true });
    await new Promise(resolve => setTimeout(resolve, 5));
    const range = { from: new Date().toISOString() };
    const child = (f.service as any).segment.child;
    const write = vi.spyOn(child.stdin, "write");
    const [first, second] = await Promise.all([subscription.checkpoint(range), subscription.checkpoint(range)]);
    expect(first).toMatchObject({ complete: true, rangeEvaluated: true, running: true });
    expect(second.complete).toBe(true);
    expect(write.mock.calls.filter((args: unknown[]) => String(args[0]).includes('"kind":"checkpoint"'))).toHaveLength(1);
    expect((await subscription.checkpoint({ from: "2020-01-01T00:00:00.000Z" })).complete).toBe(false);
    await subscription.release();
  });
  it.each([{ health: ['heartbeat'] }, { health: ['heartbeat', 'observer_unavailable'] }])("keeps an alive collector with incomplete coverage running ($health)", async ({ health }) => {
    const f = fixture(true, health), subscription = await f.service.acquireEventCapture();
    const point = await subscription.checkpoint();
    expect(point.running).toBe(true);
    expect(point.complete).toBe(false);
    expect(f.pid()).toBeDefined();
    await subscription.release();
    expect(f.pid()).toBeUndefined();
  });
  it("shares one actual collector and waits for its persisted checkpoint without stopping background History", async () => {
    const f = fixture(); await f.service.startObservationWithPermissions();
    const firstPid = f.pid(), a = await f.service.acquireEventCapture(), b = await f.service.acquireEventCapture();
    const point = await a.checkpoint(); expect(point).toMatchObject({ running: true, complete: true });
    expect(fs.readFileSync(point.streams.at(-1)!.file, "utf8")).toContain("controlled fixture");
    expect(f.pid()).toBe(firstPid);
    await a.release(); await b.release();
    expect(f.service.snapshot().observation.state).toBe("running"); expect(f.pid()).toBe(firstPid);
    await f.service.stopObservation();
  });
  it("stops History and WeChat polling but keeps consent while another subscriber is active", async () => {
    const f = fixture();
    await f.service.startObservationWithPermissions();
    const subscription = await f.service.acquireEventCapture();
    const consent = new WeChatHistoryConsentStore(path.join(f.root, "consent.json"));
    const saved = consent.grant();
    expect(consent.read().enabled).toBe(true);
    const captured = f.service.getBrowserCaptureIntent();
    expect(captured.enabled).toBe(true);
    await f.service.stopObservation();
    expect(f.service.getBrowserCaptureIntent().enabled).toBe(false);
    expect(consent.read()).toEqual(saved);
    expect(Reflect.get(f.service, "weChatPollTimer")).toBeNull();
    expect(await subscription.checkpoint()).toMatchObject({ running: true, complete: true });
    f.service.startObservation();
    const resumed = f.service.getBrowserCaptureIntent();
    expect(resumed.enabled).toBe(true);
    expect(resumed.generation).not.toBe(captured.generation);
    expect(consent.read()).toEqual(saved);
    await subscription.release();
  });
  it("temporarily starts an off History and restores the persisted background intent after its last subscriber", async () => {
    const f = fixture(), a = await f.service.acquireEventCapture(), b = await f.service.acquireEventCapture();
    expect(f.service.snapshot().observation.state).toBe("stopped");
    expect(f.service.getBrowserCaptureIntent().enabled).toBe(false);
    expect(JSON.parse(fs.readFileSync(path.join(f.root, "histories/recording-intent.json"), "utf8")).state).toBe("stopped");
    await a.release(); expect((await a.checkpoint()).running).toBe(false); expect((await b.checkpoint()).running).toBe(true);
    await b.release(); expect(f.pid()).toBeUndefined();
    await b.release();
  });
  it("preserves later History start/pause/stop choices while subscriptions retain the same collector", async () => {
    const f = fixture(), a = await f.service.acquireEventCapture();
    const pid = f.pid(); f.service.startObservation(); await a.release();
    expect(f.service.snapshot().observation.state).toBe("running");
    const b = await f.service.acquireEventCapture(); await f.service.pauseObservation();
    expect(f.service.snapshot().observation.state).toBe("paused"); expect((await b.checkpoint()).running).toBe(true);
    expect(f.pid()).toBe(pid); await b.release();
    const c = await f.service.acquireEventCapture(); await f.service.stopObservation(); await c.release();
    expect(f.service.snapshot().observation.state).toBe("stopped");
  });
  it("does not launch or acquire resources when permission is denied", async () => {
    const f = fixture(false); await expect(f.service.acquireEventCapture()).rejects.toThrow("permission_required");
    expect(f.pid()).toBeUndefined();
  });
});
