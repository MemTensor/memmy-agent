import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

class RecorderChild extends EventEmitter {
  pid: number | undefined = 123456;
  stdout = new PassThrough();
  stderr = new PassThrough();
  stdin = new PassThrough();
  exitCode: number | null = null;
  signalCode: string | null = null;
  signals: string[] = [];
  kill(signal: string) { this.signals.push(signal); return true; }
  exit(code = 0) { this.exitCode = code; this.emit("exit", code); }
}
const state = vi.hoisted(() => ({ children: [] as RecorderChild[] }));
vi.mock("node:child_process", async (original) => ({
  ...await original<typeof import("node:child_process")>(),
  spawn: () => { const child = new RecorderChild(); state.children.push(child); return child; },
}));
import { ComputerHistoryDemoService } from "../../../../src/tools/computer-history/mac/computer-history-api.js";

let root: string;
let service: ComputerHistoryDemoService;
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-09-13T00:01:00Z"));
  state.children.length = 0;
  root = fs.mkdtempSync(path.join(os.tmpdir(), "history-transitions-"));
  const recorderScript = path.join(root, "unused.js");
  fs.writeFileSync(recorderScript, "// spawn is replaced by an inert child");
  service = new ComputerHistoryDemoService({ recorderScript,
    historyDirectory: path.join(root, "histories"), recordingDirectory: path.join(root, "recordings"),
    workflowDirectory: path.join(root, "workflows"), observationSettingsFile: path.join(root, "settings.json"),
  });
});
afterEach(async () => {
  const shutdown = service.shutdown();
  for (const child of state.children) child.exit();
  await shutdown;
  vi.useRealTimers();
  fs.rmSync(root, { recursive: true, force: true });
});

describe("recorder transition ordering", () => {
  it.each([true, false])("restores running and paused intent across restarts with Input Monitoring=%s", async (inputMonitoring) => {
    service.startObservation();
    const intentFile = path.join(root, "histories", "recording-intent.json");
    expect(JSON.parse(fs.readFileSync(intentFile, "utf8"))).toEqual({ state: "running" });
    const firstShutdown = service.shutdown();
    state.children[0]!.exit();
    await firstShutdown;
    expect(JSON.parse(fs.readFileSync(intentFile, "utf8"))).toEqual({ state: "running" });

    const recorderScript = path.join(root, "unused.js");
    const reopen = () => new ComputerHistoryDemoService({ recorderScript,
      historyDirectory: path.join(root, "histories"), recordingDirectory: path.join(root, "recordings"),
      workflowDirectory: path.join(root, "workflows"), observationSettingsFile: path.join(root, "settings.json"),
      permissionReader: async () => ({ supported: true, accessibility: true, inputMonitoring }),
    });
    service = reopen();
    await service.restoreObservationOnLaunch();
    expect(service.snapshot().observation.state).toBe("running");
    const pause = service.pauseObservation();
    state.children.at(-1)!.exit();
    await pause;
    expect(JSON.parse(fs.readFileSync(intentFile, "utf8"))).toEqual({ state: "paused" });
    await service.shutdown();

    service = reopen();
    await service.restoreObservationOnLaunch();
    expect(service.snapshot().observation.state).toBe("paused");
    expect(state.children).toHaveLength(2);
    await service.stopObservation();
    expect(JSON.parse(fs.readFileSync(intentFile, "utf8"))).toEqual({ state: "stopped" });
  });

  it("retains finalized staging evidence when the same recording bucket opens again", () => {
    const dir = path.join(root, "histories");
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, "2026-09-13T00-00-00Z-10min-summary.md");
    fs.writeFileSync(file, "---\nsource_type: captured\nsummary_state: ready\n---\nOld readable body");
    const latest = "---\nsource_type: captured\nstatus: completed\n---\nNewer captured decision";
    fs.writeFileSync(file + ".staging", latest);
    service.startObservation();
    expect(fs.readFileSync(file + ".staging", "utf8")).toBe(latest);
    expect(service.snapshot().histories[0]).toMatchObject({ summaryStatus: "pending" });
  });

  it("does not restore recording when system permission was revoked", async () => {
    await service.shutdown();
    const histories = path.join(root, "histories");
    fs.mkdirSync(histories, { recursive: true });
    fs.writeFileSync(path.join(histories, "recording-intent.json"), JSON.stringify({ state: "running" }));
    service = new ComputerHistoryDemoService({ recorderScript: path.join(root, "unused.js"),
      historyDirectory: histories, recordingDirectory: path.join(root, "recordings"),
      workflowDirectory: path.join(root, "workflows"), observationSettingsFile: path.join(root, "settings.json"),
      permissionReader: async () => ({ supported: true, accessibility: false, inputMonitoring: true }),
    });
    await service.restoreObservationOnLaunch();
    expect(service.snapshot().observation.state).toBe("stopped");
    expect(state.children).toHaveLength(0);
  });

  function writeStop(reason: string) {
    const id = service.snapshot().observation.segmentId!;
    const file = path.join(root, "recordings", "segments", id, "events.jsonl");
    fs.appendFileSync(file, JSON.stringify({ recordType: "human_event", eventType: "recording_stopped", details: { reason } }) + "\n");
  }

  it.each(["stop_hotkey", "user_stop", "user_interrupt"])("finishes a user stop (%s) without an error", async (reason) => {
    service.startObservation();
    writeStop(reason);
    state.children[0].exit();
    await vi.advanceTimersByTimeAsync(0);
    expect(service.snapshot().observation).toMatchObject({ state: "stopped", segmentId: null, error: null });
    expect(state.children[0].signals).toEqual([]);
  });

  it("keeps one recorder through two checkpoints and reads a hotkey from its current segment", async () => {
    vi.setSystemTime(new Date("2026-09-13T00:09:59Z"));
    service.startObservation();
    const child = state.children[0];
    child.stdout.write('[recorder-capabilities] {"continuousOutput":true}\n');
    const outputs: string[] = [];
    child.stdin.on("data", chunk => {
      const request = JSON.parse(chunk.toString());
      outputs.push(request.eventsFile);
      // Unrelated and split acknowledgements may arrive on the same pipe.
      child.stdout.write('[recorder-rotation] {"id":"unrelated","complete":false}\n');
      child.stdout.write("[recorder-rota");
      child.stdout.write("tion] " + JSON.stringify({ id: request.id, complete: true }) + "\n");
    });
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(outputs.map(file => path.basename(path.dirname(file)))).toEqual([
      "2026-09-13T00-10-00Z", "2026-09-13T00-20-00Z",
    ]);
    expect(state.children).toHaveLength(1);
    expect(child.signals).toEqual([]);
    writeStop("stop_hotkey");
    child.exit();
    await vi.advanceTimersByTimeAsync(0);
    expect(service.snapshot().observation).toMatchObject({ state: "stopped", error: null });
  });

  it("keeps the same writer when the first subscription and Stop overlap a continuous rotation", async () => {
    vi.setSystemTime(new Date("2026-09-13T00:09:59Z"));
    service.startObservation();
    const child = state.children[0];
    child.stdout.write('[recorder-capabilities] {"continuousOutput":true}\n');
    let rotationId = "";
    child.stdin.once("data", chunk => { rotationId = JSON.parse(chunk.toString()).id; });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(rotationId).toBeTruthy();
    const acquiring = service.acquireEventCapture();
    const stopped = service.stopObservation();
    child.stdout.write("[recorder-rotation] " + JSON.stringify({ id: rotationId, complete: true }) + "\n");
    await vi.advanceTimersByTimeAsync(0);
    expect(child.signals).toEqual([]);
    const subscription = await acquiring;
    await stopped;
    expect(service.snapshot().observation).toMatchObject({ state: "stopped", segmentId: "2026-09-13T00-10-00Z" });
    const releasing = subscription.release();
    await vi.advanceTimersByTimeAsync(0);
    expect(child.signals).toEqual(["SIGTERM"]);
    child.exit();
    await releasing;
    expect(state.children).toHaveLength(1);
    expect(service.snapshot().observation.segmentId).toBeNull();
  });

  it("restores a shared pause when the last release overlaps a continuous rotation", async () => {
    vi.setSystemTime(new Date("2026-09-13T00:09:59Z"));
    service.startObservation();
    const child = state.children[0];
    const subscription = await service.acquireEventCapture();
    child.stdout.write('[recorder-capabilities] {"continuousOutput":true}\n');
    let rotationId = "";
    child.stdin.once("data", chunk => { rotationId = JSON.parse(chunk.toString()).id; });
    await vi.advanceTimersByTimeAsync(1_000);
    await service.pauseObservation();
    const released = subscription.release();
    expect(service.observationStatus().state).toBe("paused");
    child.stdout.write("[recorder-rotation] " + JSON.stringify({ id: rotationId, complete: true }) + "\n");
    await vi.advanceTimersByTimeAsync(0);
    expect(child.signals).toEqual(["SIGTERM"]);
    child.exit();
    await released;
    expect(service.snapshot().observation).toMatchObject({ state: "paused", segmentId: "2026-09-13T00-10-00Z" });
    expect(state.children).toHaveLength(1);
  });

  it("keeps the shared segment until the last release after a hotkey stop", async () => {
    const { segmentId } = service.startObservation().observation;
    const subscription = await service.acquireEventCapture();
    writeStop("stop_hotkey");
    state.children[0].exit();
    await vi.advanceTimersByTimeAsync(0);
    expect(service.snapshot().observation).toMatchObject({ state: "stopped", error: null, segmentId });
    expect((await subscription.checkpoint()).running).toBe(false);
    await subscription.release();
    expect(service.snapshot().observation.segmentId).toBeNull();
    expect(state.children).toHaveLength(1);
  });

  it.each([{}, { busy: true }])("retries a rejected checkpoint (%j) without stopping the active recorder", async refusal => {
    vi.setSystemTime(new Date("2026-09-13T00:09:59Z"));
    service.startObservation();
    const child = state.children[0];
    child.stdout.write('[recorder-capabilities] {"continuousOutput":true}\n');
    let attempts = 0;
    child.stdin.on("data", chunk => {
      const { id } = JSON.parse(chunk.toString());
      child.stdout.write("[recorder-rotation] " + JSON.stringify(++attempts === 1 ? { id, complete: false, ...refusal } : { id, complete: true }) + "\n");
    });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(service.snapshot().observation.segmentId).toBe("2026-09-13T00-00-00Z");
    await vi.advanceTimersByTimeAsync(2_000);
    expect(attempts).toBe(2);
    expect(child.signals).toEqual([]);
    expect(state.children).toHaveLength(1);
    expect(service.snapshot().observation).toMatchObject({ state: "running", segmentId: "2026-09-13T00-10-00Z", error: null });
  });

  it("persists authorized browser events once across a declined checkpoint and a delayed retry", async () => {
    vi.setSystemTime(new Date("2026-09-13T00:09:59Z"));
    const oldId = service.startObservation().observation.segmentId!;
    const generation = service.getBrowserCaptureIntent().generation;
    const child = state.children[0];
    child.stdout.write('[recorder-capabilities] {"continuousOutput":true}\n');
    const requests: { id: string; eventsFile: string }[] = [];
    child.stdin.on("data", chunk => requests.push(JSON.parse(chunk.toString())));
    const context = { connectionId: "c", browser: "chrome" as const, tabId: 3, windowId: 4,
      documentId: "doc", url: "https://example.test/form", privateBrowsing: false, protected: false };
    const send = (eventId: string, privateBrowsing = false) => service.ingestBrowserSemanticEvent({
      version: 1, eventId, generation, observedAt: Date.now(), documentId: "doc", action: "change",
      target: { role: "checkbox", checked: true },
    }, { ...context, privateBrowsing });
    const acknowledge = (index: number, complete: boolean) =>
      child.stdout.write("[recorder-rotation] " + JSON.stringify({ id: requests[index].id, complete }) + "\n");
    const eventIds = (file: string) => fs.readFileSync(file, "utf8").trim().split("\n")
      .map(line => JSON.parse(line)).filter(row => row.eventType === "browser_action").map(row => row.details.eventId);

    expect(send("before")).toBe(true);
    await vi.advanceTimersByTimeAsync(1000);
    expect(requests).toHaveLength(1);
    expect(service.getBrowserCaptureIntent().generation).toBe(generation);
    expect(send("during-decline")).toBe(true);
    acknowledge(0, false);
    await vi.advanceTimersByTimeAsync(2000);
    expect(requests).toHaveLength(2);
    expect(send("during-retry")).toBe(true);
    expect(send("private", true)).toBe(false);
    acknowledge(1, true);
    await vi.advanceTimersByTimeAsync(0);
    // A sensor configured before the ACK may still deliver after the file changes.
    expect(send("after")).toBe(true);
    expect(send("during-retry")).toBe(false);
    expect(eventIds(path.join(root, "recordings", "segments", oldId, "events.jsonl")))
      .toEqual(["before", "during-decline", "during-retry"]);
    expect(eventIds(requests[1].eventsFile)).toEqual(["after"]);
    expect(state.children).toHaveLength(1);
    const stop = service.stopObservation();
    expect(send("after-stop")).toBe(false);
    child.exit();
    await stop;
  });

  it("resends the same checkpoint while sync is pending and revokes browser capture immediately on Stop", async () => {
    vi.setSystemTime(new Date("2026-09-13T00:09:59Z"));
    service.startObservation();
    const child = state.children[0];
    child.stdout.write('[recorder-capabilities] {"continuousOutput":true}\n');
    const requests: { id: string; eventsFile: string }[] = [];
    child.stdin.on("data", chunk => requests.push(JSON.parse(chunk.toString())));
    await vi.advanceTimersByTimeAsync(1000);
    const pending = "[recorder-rotation] " + JSON.stringify({ id: requests[0].id, complete: false, retrySync: true }) + "\n";
    child.stdout.write(pending + pending);
    await vi.advanceTimersByTimeAsync(250);
    expect(requests).toEqual([requests[0], requests[0]]);
    child.stdout.write("[recorder-rotation] " + JSON.stringify({ id: requests[0].id, complete: false, busy: true }) + "\n");
    await vi.advanceTimersByTimeAsync(250);
    expect(requests).toEqual([requests[0], requests[0], requests[0]]);
    expect(child.signals).toEqual([]);
    expect(service.getBrowserCaptureIntent().enabled).toBe(true);
    const stop = service.stopObservation();
    expect(service.getBrowserCaptureIntent().enabled).toBe(false);
    child.stdout.write("[recorder-rotation] " + JSON.stringify({ id: requests[0].id, complete: true }) + "\n");
    await vi.advanceTimersByTimeAsync(0);
    child.exit();
    await stop;
    expect(child.signals).toEqual(["SIGTERM"]);
    expect(service.snapshot().observation.state).toBe("stopped");
  });

  it("honors a hotkey in the new file while its checkpoint is awaiting sync", async () => {
    vi.setSystemTime(new Date("2026-09-13T00:09:59Z"));
    service.startObservation();
    const child = state.children[0];
    child.stdout.write('[recorder-capabilities] {"continuousOutput":true}\n');
    child.stdin.on("data", chunk => {
      const { id, eventsFile } = JSON.parse(chunk.toString());
      child.stdout.write("[recorder-rotation] " + JSON.stringify({ id, complete: false, retrySync: true }) + "\n");
      fs.appendFileSync(eventsFile, JSON.stringify({ recordType: "human_event", eventType: "recording_stopped",
        details: { reason: "stop_hotkey" } }) + "\n");
    });
    await vi.advanceTimersByTimeAsync(1000);
    child.exit();
    await vi.advanceTimersByTimeAsync(500);
    expect(service.snapshot().observation).toMatchObject({ state: "stopped", error: null });
    expect(state.children).toHaveLength(1);
  });

  it("recognizes a native hotkey stop followed by a browser event", async () => {
    const segment = service.startObservation().observation.segmentId!;
    writeStop("stop_hotkey");
    const eventsFile = path.join(root, "recordings", "segments", segment, "events.jsonl");
    fs.appendFileSync(eventsFile, JSON.stringify({ recordType: "human_event", eventType: "browser_action" }) + "\n");
    state.children[0].exit();
    await vi.advanceTimersByTimeAsync(0);
    expect(service.snapshot().observation.state).toBe("stopped");
  });

  it.each(["silent", "busy during sync"])("drains an unconfirmed handoff (%s) at the original deadline", async mode => {
    vi.setSystemTime(new Date("2026-09-13T00:09:59Z"));
    service.startObservation();
    const child = state.children[0];
    child.stdout.write('[recorder-capabilities] {"continuousOutput":true}\n');
    if (mode === "busy during sync") {
      let first = true;
      child.stdin.on("data", chunk => {
        const { id } = JSON.parse(chunk.toString());
        const status = first ? { retrySync: true } : { busy: true };
        first = false;
        child.stdout.write("[recorder-rotation] " + JSON.stringify({ id, complete: false, ...status }) + "\n");
      });
    }
    await vi.advanceTimersByTimeAsync(13_000);
    expect(child.signals).toEqual(["SIGTERM"]);
    expect(state.children).toHaveLength(1);
    child.exit();
    await vi.advanceTimersByTimeAsync(1);
    expect(state.children).toHaveLength(2);
    expect(service.snapshot().observation).toMatchObject({ state: "running", segmentId: "2026-09-13T00-10-00Z", error: null });
  });

  it("coalesces a stop hotkey with a simultaneous API Stop", async () => {
    service.startObservation();
    writeStop("stop_hotkey");
    state.children[0].exit();
    const stop = await service.stopObservation();
    expect(stop.observation).toMatchObject({ state: "stopped", segmentId: null, error: null });
    expect(state.children[0].signals).toEqual([]);
  });

  it.each(["stop_hotkey", "user_stop"])("honors %s when rotation has already detached the recorder", async (reason) => {
    vi.setSystemTime(new Date("2026-09-13T00:09:59Z"));
    service.startObservation();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(state.children[0].signals).toEqual(["SIGTERM"]);
    writeStop(reason);
    state.children[0].exit();
    await vi.advanceTimersByTimeAsync(0);
    expect(service.snapshot().observation).toMatchObject({ state: "stopped", segmentId: null, error: null });
    expect(state.children).toHaveLength(1);
  });

  it("honors a hotkey when Pause has already detached the recorder", async () => {
    service.startObservation();
    const pause = service.pauseObservation();
    writeStop("stop_hotkey");
    state.children[0].exit();
    await pause;
    expect(service.snapshot().observation).toMatchObject({ state: "stopped", segmentId: null, error: null });
    expect(() => service.resumeObservation()).toThrow(/not paused/);
  });

  it("coalesces API Stop behind a hotkey that finishes during rotation", async () => {
    vi.setSystemTime(new Date("2026-09-13T00:09:59Z"));
    service.startObservation();
    await vi.advanceTimersByTimeAsync(1_000);
    const stop = service.stopObservation();
    writeStop("stop_hotkey");
    state.children[0].exit();
    await stop;
    expect(service.snapshot().observation.state).toBe("stopped");
    expect(state.children).toHaveLength(1);
  });

  it.each(["pause", "rotate"])("preserves normal %s when API SIGTERM produces user_interrupt", async (action) => {
    vi.setSystemTime(new Date("2026-09-13T00:09:59Z"));
    service.startObservation();
    const pause = action === "pause" ? service.pauseObservation() : null;
    if (action === "rotate") await vi.advanceTimersByTimeAsync(1_000);
    writeStop("user_interrupt");
    state.children[0].exit();
    await pause;
    await vi.advanceTimersByTimeAsync(0);
    expect(service.snapshot().observation.state).toBe(action === "pause" ? "paused" : "running");
    if (action === "pause") service.resumeObservation();
    expect(state.children).toHaveLength(2);
  });

  it("does not treat a previous run's stop marker as a successful fresh exit", async () => {
    service.startObservation();
    writeStop("stop_hotkey");
    state.children[0].exit();
    await vi.advanceTimersByTimeAsync(0);
    service.startObservation();
    state.children[1].exit();
    state.children[1].emit("close", 0);
    expect(service.snapshot().observation.state).toBe("failed");
  });

  it.each([0, 1])("keeps helper failure distinct from a user stop (exit %i)", (code) => {
    service.startObservation();
    writeStop("helper_exit:1");
    state.children[0].exit(code);
    state.children[0].emit("close", code);
    expect(service.snapshot().observation.state).toBe("failed");
  });

  it("does not accept a stop marker with a nonzero process exit", () => {
    service.startObservation();
    writeStop("stop_hotkey");
    state.children[0].exit(1);
    state.children[0].emit("close", 1);
    expect(service.snapshot().observation.state).toBe("failed");
  });

  it("does not signal a failed spawn with no pid or wait for an exit it cannot emit", async () => {
    service.startObservation();
    const child = state.children[0];
    child.pid = undefined;
    await service.stopObservation();
    child.emit("error", new Error("synthetic spawn failure"));
    child.emit("close", -2);
    expect(child.signals).toEqual([]);
    expect(service.snapshot().observation.state).toBe("stopped");
  });
  it("rejects Start until Stop has actually reaped its child", async () => {
    service.startObservation();
    const stopped = service.stopObservation();
    expect(service.snapshot().observation.state).toBe("stopping");
    expect(() => service.startObservation()).toThrow(/transition/);
    expect(state.children).toHaveLength(1);
    state.children[0].exit();
    await stopped;
    expect(service.snapshot().observation.state).toBe("stopped");
    service.startObservation();
    expect(state.children).toHaveLength(2);
  });

  it("serializes Stop behind an in-flight Pause", async () => {
    service.startObservation();
    const paused = service.pauseObservation();
    const stopped = service.stopObservation();
    expect(() => service.startObservation()).toThrow(/transition/);
    state.children[0].exit();
    await Promise.all([paused, stopped]);
    expect(service.snapshot().observation).toMatchObject({ state: "stopped", segmentId: null });
    expect(state.children[0].signals).toEqual(["SIGTERM"]);
  });

  it("coalesces concurrent Stops without losing ownership of the child", async () => {
    service.startObservation();
    const one = service.stopObservation();
    const two = service.stopObservation();
    state.children[0].exit();
    await Promise.all([one, two]);
    expect(service.snapshot().observation.state).toBe("stopped");
    expect(state.children[0].signals).toEqual(["SIGTERM"]);
  });

  it("waits for exit after SIGKILL instead of reporting stopped on dispatch", async () => {
    service.startObservation();
    const stop = service.stopObservation();
    await vi.advanceTimersByTimeAsync(8_000);
    expect(state.children[0].signals).toEqual(["SIGTERM", "SIGKILL"]);
    expect(service.snapshot().observation.state).toBe("stopping");
    state.children[0].exit();
    await stop;
    expect(service.snapshot().observation.state).toBe("stopped");
  });

  it("does not spawn a replacement when Stop overlaps rotation", async () => {
    vi.setSystemTime(new Date("2026-09-13T00:09:59Z"));
    service.startObservation();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(state.children[0].signals).toEqual(["SIGTERM"]);
    const stop = service.stopObservation();
    state.children[0].exit();
    await stop;
    expect(state.children).toHaveLength(1);
    expect(service.snapshot().observation.state).toBe("stopped");
  });
});

describe("aligned recording windows", () => {
  it("rotates at the next ten-minute boundary even when started just before it", async () => {
    vi.setSystemTime(new Date("2026-09-12T21:59:00Z"));
    service.startObservation();
    await vi.advanceTimersByTimeAsync(60_000);
    state.children[0].exit();
    await vi.advanceTimersByTimeAsync(0);
    expect(service.snapshot().observation.segmentId).toBe("2026-09-12T22-00-00Z");
    expect(state.children).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(state.children[1].signals).toEqual(["SIGTERM"]);
  });

  it("opens a new window when resuming the following day", async () => {
    const started = service.startObservation();
    const pause = service.pauseObservation();
    state.children[0].exit();
    await pause;
    vi.setSystemTime(new Date("2026-09-14T00:11:00Z"));
    const resumed = service.resumeObservation();
    expect(resumed.observation.segmentId).not.toBe(started.observation.segmentId);
    expect(resumed.observation.segmentId).toBe("2026-09-14T00-10-00Z");
    expect(resumed.observation.segmentStartedAt).toBe("2026-09-14T00:11:00.000Z");
  });
});

describe("clearing the active recording", () => {
  function seedActive() {
    const snapshot = service.startObservation();
    const id = snapshot.observation.segmentId!;
    const events = path.join(root, "recordings", "segments", id, "events.jsonl");
    const history = path.join(root, "histories", `${id}-10min-summary.md`);
    const markdown = "---\ntitle: Old activity\nsource_type: captured\nsummary_state: ready\nstatus: incomplete\n---\n\n## Recording summary\n\nOld evidence.\n";
    fs.writeFileSync(events, "old raw evidence\n");
    fs.writeFileSync(history, markdown);
    return { events, history, markdown };
  }

  it.each(["today", "all"] as const)("clears %s including the visible active entry, after its writer exits", async (scope) => {
    const { events, history } = seedActive();
    expect(service.snapshot().histories).toHaveLength(1);
    const clear = service.clearHistories(scope);
    expect(state.children[0].signals).toEqual(["SIGTERM"]);
    expect(state.children).toHaveLength(1);
    expect(fs.existsSync(history)).toBe(true);
    fs.appendFileSync(events, "last buffered write\n");
    state.children[0].exit();
    const cleared = await clear;
    expect(cleared.histories).toEqual([]);
    expect(cleared.observation.state).toBe("running");
    expect(state.children).toHaveLength(2);
    expect(fs.existsSync(history)).toBe(false);
    expect(fs.existsSync(events)).toBe(false);
    fs.writeFileSync(events, "only new activity\n");
    expect(fs.readFileSync(events, "utf8")).not.toContain("old raw evidence");
    expect(service.snapshot().histories).toEqual([]);
  });

  it("keeps observation paused after clearing a paused segment", async () => {
    const { history, events } = seedActive();
    const pause = service.pauseObservation();
    state.children[0].exit();
    await pause;
    const cleared = await service.clearHistories("all");
    expect(cleared.observation.state).toBe("paused");
    expect(cleared.histories).toEqual([]);
    expect(fs.existsSync(events)).toBe(false);
    expect(fs.existsSync(history)).toBe(false);
    expect(state.children).toHaveLength(1);
    service.resumeObservation();
    expect(state.children).toHaveLength(2);
  });

  it.each(["stop", "shutdown"] as const)("does not resume capture when %s overlaps a clear", async (action) => {
    seedActive();
    const clear = service.clearHistories("all");
    const stop = action === "stop" ? service.stopObservation() : service.shutdown();
    state.children[0].exit();
    await Promise.all([clear, stop]);
    expect(service.snapshot().observation.state).toBe("stopped");
    expect(service.snapshot().histories).toEqual([]);
    expect(state.children).toHaveLength(1);
  });

  it("keeps a fresh recording in a cleared bucket pending", async () => {
    const { history, markdown } = seedActive();
    const clear = service.clearHistories("all");
    state.children[0].exit();
    await clear;
    fs.writeFileSync(history, markdown);
    expect(service.snapshot().histories[0]).toMatchObject({ summaryStatus: "pending", description: null });
  });

  it("clears today's active record while keeping yesterday's history", async () => {
    const { history, markdown } = seedActive();
    const yesterday = path.join(root, "histories", "2026-09-11T12-00-00Z-10min-summary.md");
    fs.writeFileSync(yesterday, markdown);
    const clear = service.clearHistories("today");
    state.children[0].exit();
    const result = await clear;
    expect(result.histories.map((entry) => entry.filePath)).toEqual([yesterday]);
    expect(fs.existsSync(history)).toBe(false);
  });

  it("waits for an in-flight rotation before clearing both windows", async () => {
    vi.setSystemTime(new Date("2026-09-13T00:09:59Z"));
    const { history } = seedActive();
    await vi.advanceTimersByTimeAsync(1000);
    const clear = service.clearHistories("all");
    state.children[0].exit();
    await vi.advanceTimersByTimeAsync(0);
    expect(state.children).toHaveLength(2);
    expect(state.children[1].signals).toEqual(["SIGTERM"]);
    state.children[1].exit();
    const result = await clear;
    expect(result.histories).toEqual([]);
    expect(fs.existsSync(history)).toBe(false);
    expect(result.observation.state).toBe("running");
    expect(state.children).toHaveLength(3);
  });
});
