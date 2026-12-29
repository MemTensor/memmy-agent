import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { inputStatus } from "../src/main/side-dive/input-boundary.js";
import { WindowWatch } from "../src/main/side-dive/watch.js";
import * as application from "../src/main/side-dive/display-application.js";

const spawn = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({ spawn }));

const idle = { inputRevision: 0, keysDown: false, buttonsDown: false };
const down = { ...idle, kind: "key", edge: "down", inputRevision: 1, keyAt: 10, inputAt: 10, keysDown: true };
const up = { ...idle, kind: "key", edge: "up", inputRevision: 2, keyAt: 12, inputAt: 12 };
const move = { ...idle, kind: "motion", edge: "move", inputRevision: 8, motionAt: 14, keyAt: 12, inputAt: 14 };
const legacy = { pid: 7, window: 23, generation: 2, revision: 10, capturedAt: 15 };
const geometry = { rect: [10, 10, 400, 300], time: 16 };
const frame = {
  ...legacy, ...idle, inputRevision: 9, keyAt: 12, motionAt: 14, pointerInputAt: 14.5, inputAt: 14.5,
  displayTime: 15.01, captureTime: 4_000_000_000_000, retiredCaptureTime: 3_999_999_990_000,
};

const watches: WindowWatch[] = [];
afterEach(() => {
  for (const watch of watches.splice(0)) watch.dispose();
});

function harness(video?: EventEmitter, hostWindow?: () => string | undefined, canvases?: () => number[]) {
  const requests: { id: number; op: string }[] = [];
  const stdout = Object.assign(new EventEmitter(), { setEncoding: vi.fn() });
  const stdin = Object.assign(new EventEmitter(), {
    write(line: string, done: () => void) {
      requests.push(JSON.parse(line));
      done();
    },
  });
  const child = Object.assign(new EventEmitter(), { stdout, stdin, stdio: [stdin, stdout, null, video], stderr: { resume: vi.fn() }, kill: vi.fn() });
  spawn.mockReturnValueOnce(child);
  const events = vi.fn();
  const watch = new WindowWatch("mock-helper", events, hostWindow, !!canvases, canvases);
  watches.push(watch);
  watch.start();
  const write = (data: string) => stdout.emit("data", data);
  const send = (data: object) => write(JSON.stringify(data) + "\n");
  function reply(op: string, data: object) {
    const request = requests.shift();
    expect(request?.op).toBe(op);
    send({ id: request!.id, ...data });
    return request;
  }
  return { watch, events, write, send, reply, child, requests };
}

describe("trusted launch window and receiver refusals", () => {
  const view = { ok: true, activeDisplayID: 1, generation: 1, revision: 1, captureTime: 127,
    displays: [{ displayID: 1, bounds: [0, 0, 800, 600], size: [800, 600] }] };
  it("always launches the same helper directly with its private video pipe", () => {
    const { watch, child } = harness(new EventEmitter());
    expect(spawn).toHaveBeenLastCalledWith("mock-helper", ["side-dive-watch"], {
      stdio: ["pipe", "pipe", "pipe", "pipe"],
      env: expect.objectContaining({ MEMMATE_SIDE_DIVE_VIDEO: "1" }),
    });
    watch.dispose();
    expect(child.kill).toHaveBeenCalledOnce();
  });

  it("checks the running observer without reading a desktop or changing permission scope", async () => {
    const { watch, reply } = harness();
    const active = watch.permissions();
    const limited = { accessibility: true, screenRecording: false, allApplications: false, postEventAccess: true };
    reply("permissions", limited);
    expect(await active).toEqual(limited);
    const incomplete = watch.permissions();
    reply("permissions", { screenRecording: true });
    expect(await incomplete).toBeUndefined();
    const lost = watch.permissions();
    watch.dispose();
    expect(await lost).toBeUndefined();
  });

  it("only attributes an explicit current capture refusal to Screen Recording", async () => {
    let source: string | undefined = "window:512:0";
    const { watch, reply } = harness(undefined, () => source);
    const denied = { ok: false, reason: "screen_recording_denied" };
    const request = async (response: object) => {
      const pending = watch.desktopFrame();
      reply("desktopFrame", response);
      return pending;
    };
    for (const next of [view, { ok: false, reason: "capture_stream_pending" }, { ok: true, reason: denied.reason }]) {
      expect(await request(denied)).toBeUndefined();
      expect(watch.screenRecordingDenied).toBe(true);
      expect(watch.captureUnavailable).toBe(true);
      await request(next);
      expect(watch.screenRecordingDenied).toBe(false);
      if (!("reason" in next) || next.reason === "capture_stream_pending") expect(watch.captureUnavailable).toBe(false);
    }
    const stale = watch.desktopFrame();
    source = undefined;
    reply("desktopFrame", denied);
    await stale;
    expect(watch.screenRecordingDenied).toBe(false);
    await request(denied);
    watch.desktopStop();
    expect(watch.screenRecordingDenied).toBe(false);
  });
  it("keeps just the observed keyboard receiver and rejects unexpected text from a helper", async () => {
    const { watch, reply } = harness();
    const focus = { kind: "editor", bounds: [400, 32, 100, 20] };
    const valid = watch.desktopFrame();
    reply("desktopFrame", { ...view, keyboardFocus: focus });
    expect((await valid)?.keyboardFocus).toEqual(focus);
    const extra = watch.desktopFrame();
    reply("desktopFrame", { ...view, keyboardFocus: { ...focus, value: "not observation data" } });
    expect((await extra)?.keyboardFocus).toBeUndefined();
  });

  it("preserves one Unicode request and waits for a real receipt beyond the fixed input timeout", async () => {
    vi.useFakeTimers();
    try {
      const { watch, reply, requests, send } = harness();
      const text = "界".repeat(19) + "🙂" + "中文校对🙂".repeat(2663) + "终";
      expect(text.length).toBe(16000);
      expect(Buffer.byteLength(text)).toBeGreaterThan(32768);
      const sent = watch.desktopInput({ action: "type", text, displayID: 1, generation: 1, revision: 1, inputRevision: 4 },
        { ok: true, name: "Editor", app: "com.example.editor", pid: 45, launch: 22, executable: "/Applications/Editor" },
        new AbortController().signal, "test");
      for (let units = 2000; units <= 14000; units += 2000) {
        await vi.advanceTimersByTimeAsync(9400);
        send({ kind: "desktopProgress", ref: requests[0].id, units });
      }
      expect(reply("desktopInput", { ok: true, dispatch: "sent", afterMs: 24510, textEffect: "matched" }))
        .toMatchObject({ action: "type", text });
      await expect(sent).resolves.toMatchObject({ dispatch: "sent", textEffect: "matched" });
    } finally { vi.useRealTimers(); }
  });

  it("does not accept progress for another command, a repeated batch or units beyond this input", async () => {
    vi.useFakeTimers();
    try {
      const { watch, requests, send } = harness();
      const pending = watch.desktopInput({
        action: "type", text: "字".repeat(500), displayID: 1, generation: 1, revision: 1, inputRevision: 4,
      }, { ok: true, name: "Editor", app: "com.example.editor", pid: 45, launch: 22, executable: "/Applications/Editor" },
      new AbortController().signal, "test");
      const ref = requests[0].id;
      send({ kind: "desktopProgress", ref, units: 200 });
      await vi.advanceTimersByTimeAsync(9000);
      for (const units of [200, 199, 501, 300.5, "400"]) send({ kind: "desktopProgress", ref, units });
      send({ kind: "desktopProgress", ref: ref + 1, units: 400 });
      await vi.advanceTimersByTimeAsync(3100);
      await expect(pending).resolves.toEqual({ dispatch: "uncertain", reason: "no_receipt" });
      expect(requests[1]).toMatchObject({ op: "desktopCancel", ref });
    } finally { vi.useRealTimers(); }
  });

  it("passes only the trusted ordinary window on both lanes and discards a filter change in flight", async () => {
    let source: string | undefined = "window:512:0";
    const { watch, reply, requests } = harness(undefined, () => source);
    for (const inspect of [false, true]) {
      const reading = watch.desktopFrame(undefined, undefined, "test", inspect);
      expect(reply("desktopFrame", { ...view, inspection: inspect })).toMatchObject({hostWindow: 512});
      await expect(reading).resolves.toMatchObject({hostWindowIncluded: true, inspection: inspect});
    }
    const stale = watch.desktopFrame();
    source = undefined;
    reply("desktopFrame", view);
    await expect(stale).resolves.toBeUndefined();
    const hidden = watch.desktopFrame();
    expect(reply("desktopFrame", view)).not.toHaveProperty("hostWindow");
    await expect(hidden).resolves.toMatchObject(view);
    source = "screen:512:0";
    await expect(watch.desktopFrame()).resolves.toBeUndefined();
    expect(requests).toEqual([]);
  });

  it("refreshes the native canvas filter when a visible window opens or closes", async () => {
    let ids = [137, 151];
    const { watch, reply } = harness(undefined, () => "window:512:0", () => ids);
    const stale = watch.desktopFrame();
    ids = [151];
    expect(reply("desktopFrame", view)).toMatchObject({ hostWindow: 512, canvasWindows: [137, 151] });
    await expect(stale).resolves.toBeUndefined();
    const fresh = watch.desktopFrame();
    expect(reply("desktopFrame", view)).toMatchObject({ hostWindow: 512, canvasWindows: [151] });
    await expect(fresh).resolves.toMatchObject(view);
    ids = [];
    const empty = watch.desktopFrame();
    expect(reply("desktopFrame", view)).toMatchObject({ canvasWindows: [] });
    await expect(empty).resolves.toMatchObject(view);
  });

  it("sends a target label only on a requested inspection and bounds the returned normalized points", async () => {
    const { watch, reply } = harness();
    const inspect = watch.desktopFrame(1, undefined, "inspection", true, "Plan");
    expect(reply("desktopFrame", { ...view, inspection: true, titleCenters: [[.1,.5],[.7,.5]] }))
      .toMatchObject({ inspect: true, expectedTitle: "Plan" });
    await expect(inspect).resolves.toMatchObject({ titleCenters: [[.1,.5],[.7,.5]] });
    const regular = watch.desktopFrame(1, undefined, "voice", false, "Plan");
    expect(reply("desktopFrame", { ...view, titleCenters: [[1,.9]] })).not.toHaveProperty("expectedTitle");
    expect((await regular)?.titleCenters).toBeUndefined();
  });

  it.each(["self_input", "user_input_changed", "secure_input"])("passes through a native %s", async reason => {
    const { watch, reply } = harness();
    const target = watch.desktopTarget({ action: "click", x: 4, y: 5, displayID: 1, revision: 1,
      generation: 1, inputRevision: 3 }, new AbortController().signal, "test");
    reply("desktopTarget", { ok: false, reason });
    await expect(target).resolves.toEqual({ ok: false, reason });
  });
});

describe("cancelling desktop input", () => {
  const input = { action: "type", text: "abcd", displayID: 1, generation: 1, revision: 1, inputRevision: 4 } as const;
  const target = { ok: true, name: "Editor", app: "com.example.editor", pid: 45, launch: 22,
    executable: "/Applications/Editor" } as const;
  const missing = { dispatch: "uncertain", reason: "no_receipt" };
  afterEach(() => { vi.useRealTimers(); });

  it("keeps hit testing, capture and delivery available behind 12 slow reading requests", async () => {
    const { watch, requests, send } = harness();
    const readers = Array.from({ length: 12 }, (_, i) => watch.desktopRead(1, i + 1));
    const waiting = requests.slice();
    expect(waiting).toHaveLength(12);
    await expect(watch.desktopRead(1, 13)).resolves.toBeUndefined();
    const signal = new AbortController().signal;
    const hit = watch.desktopTarget(input, signal, "voice");
    const screen = watch.desktopFrame();
    expect(requests.slice(12).map(r => r.op)).toEqual(["desktopTarget", "desktopFrame"]);
    send({ id: requests[12].id, ...target });
    send({ id: requests[13].id, ok: true, activeDisplayID: 1, generation: 1, revision: 2, captureTime: 127,
      displays: [{ displayID: 1, bounds: [0, 0, 800, 600], size: [800, 600] }] });
    expect(await hit).toEqual(target);
    expect(await screen).toMatchObject({ revision: 2 });
    const delivered = watch.desktopInput(input, target, signal, "voice");
    expect(requests[14].op).toBe("desktopInput");
    send({ id: requests[14].id, ok: true, dispatch: "sent", afterMs: 100 });
    await expect(delivered).resolves.toMatchObject({ dispatch: "sent" });
    for (const r of waiting.reverse()) send({ id: r.id, ok: true, lines: [] });
    await Promise.all(readers);
    const next = watch.desktopRead(1, 14);
    expect(requests[15].op).toBe("desktopRead");
    send({ id: requests[15].id, ok: true, lines: [] });
    await next;
  });

  it.each([
    { ok: true, dispatch: "sent", afterMs: 45 },
    { ok: false, dispatch: "not_sent", reason: "input_cancelled" },
    { ok: false, dispatch: "uncertain", reason: "input_cancelled", afterMs: 49 },
  ])("keeps the original $dispatch receipt even if cancel is acknowledged first at capacity", async receipt => {
    vi.useFakeTimers();
    const { watch, requests, send } = harness();
    const controller = new AbortController();
    const settled = vi.fn();
    const result = watch.desktopInput(input, target, controller.signal, "old");
    void result.then(settled);
    const ref = requests[0].id;
    const pointer = watch.modelPointer = vi.fn();
    const sample = { kind: "modelPointer", displayID: 1, ref, phase: "move", x: 1, y: 2 };
    send(sample);
    for (let i = 0; i < 12; i++) void watch.desktopFrame();
    expect(requests).toHaveLength(12);
    controller.abort();
    expect(requests).toHaveLength(13);
    expect(requests[12]).toMatchObject({ op: "desktopCancel", ref });
    send({ id: requests[12].id, ok: true });
    send({ ...sample, phase: "up" });
    await vi.advanceTimersByTimeAsync(50);
    expect(pointer).toHaveBeenCalledOnce();
    expect(settled).not.toHaveBeenCalled();
    send({ id: ref, ...receipt });
    await expect(result).resolves.toEqual(receipt);
    await vi.advanceTimersByTimeAsync(600);
    expect(settled).toHaveBeenCalledOnce();
  });

  it("accepts a release before the cancel acknowledgement without cancelling a successor", async () => {
    vi.useFakeTimers();
    const { watch, requests, send } = harness();
    const controller = new AbortController();
    const result = watch.desktopInput(input, target, controller.signal, "old");
    controller.abort();
    send({ id: requests[0].id, ok: false, dispatch: "not_sent", reason: "input_cancelled" });
    await expect(result).resolves.toMatchObject({ dispatch: "not_sent", reason: "input_cancelled" });
    const fresh = watch.desktopInput(input, target, new AbortController().signal, "new");
    send({ id: requests[1].id, ok: true });
    await vi.advanceTimersByTimeAsync(600);
    expect(requests).toHaveLength(3);
    send({ id: requests[2].id, ok: true, dispatch: "sent", afterMs: 96 });
    await expect(fresh).resolves.toMatchObject({ dispatch: "sent", afterMs: 96 });
  });

  it("bounds cleanup despite late progress and ignores both late replies during the next input", async () => {
    vi.useFakeTimers();
    const { watch, requests, send } = harness();
    const controller = new AbortController();
    const old = watch.desktopInput(input, target, controller.signal, "old");
    const ref = requests[0].id;
    await vi.advanceTimersByTimeAsync(11990);
    controller.abort();
    await vi.advanceTimersByTimeAsync(400);
    send({ kind: "desktopProgress", ref, units: 2 });
    await vi.advanceTimersByTimeAsync(100);
    await expect(old).resolves.toEqual(missing);
    expect(requests).toHaveLength(2);
    const fresh = watch.desktopInput(input, target, new AbortController().signal, "new");
    send({ id: ref, ok: true, dispatch: "sent", afterMs: 46 });
    send({ id: requests[1].id, ok: true });
    send({ id: requests[2].id, ok: true, dispatch: "sent", afterMs: 87 });
    await expect(fresh).resolves.toMatchObject({ dispatch: "sent", afterMs: 87 });
  });

  it("settles immediately on helper loss while awaiting the original input receipt", async () => {
    vi.useFakeTimers();
    const { watch, child, requests, send } = harness();
    const controller = new AbortController();
    const result = watch.desktopInput(input, target, controller.signal, "old");
    controller.abort();
    child.emit("exit", 1);
    await expect(result).resolves.toEqual(missing);
    send({ id: requests[0].id, ok: true, dispatch: "sent" });
    await vi.advanceTimersByTimeAsync(12000);
    expect(requests).toHaveLength(2);
  });
});

describe("desktop application selection on the watch transport", () => {
  const input = { action: "open_app" as const, name: "Example", displayID: 1, revision: 7, generation: 2, inputRevision: 4 };
  const selected = { ok: true as const, app: "org.example.app", executable: "/Applications/Example.app/Contents/MacOS/Example" };
  const target = { ...selected, name: "Example", unlaunched: true as const };
  afterEach(() => { vi.restoreAllMocks(); });

  it("takes the bundle and executable only from local resolution and omits a cold PID on the wire", async () => {
    const { watch, requests, reply } = harness();
    const resolver = vi.spyOn(application, "installedApplication").mockResolvedValueOnce(selected);
    const signal = new AbortController().signal;
    const forged = { ...input, app: "untrusted", executable: "/tmp/other" };
    const resolving = watch.desktopTarget(forged, signal, "test");
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    expect(resolver).toHaveBeenCalledWith(expect.any(Function), "Example", signal);
    const req = reply("desktopTarget", target);
    expect(req).toMatchObject({ ...input, app: selected.app, executable: selected.executable });
    await expect(resolving).resolves.toEqual(target);
    const sent = watch.desktopInput(input, target, signal, "test");
    const payload = reply("desktopInput", { ok: true, dispatch: "sent", foreground: true, afterMs: 16 });
    expect(payload).toMatchObject({ ...input, app: selected.app, executable: selected.executable });
    expect(payload).not.toHaveProperty("pid");
    expect(payload).not.toHaveProperty("launch");
    await expect(sent).resolves.toMatchObject({ dispatch: "sent", foreground: true });
  });

  it.each([{ app: "org.example.other" }, { executable: "/other" },
    { unlaunched: undefined, launcherKind: "application", pid: 42, launch: 4 }])(
    "rejects a mismatched receiver %j without issuing input", async mismatch => {
      const { watch, requests, reply } = harness();
      vi.spyOn(application, "installedApplication").mockResolvedValueOnce(selected);
      const resolving = watch.desktopTarget(input, new AbortController().signal, "test");
      await vi.waitFor(() => expect(requests).toHaveLength(1));
      reply("desktopTarget", { ...target, ...mismatch });
      await expect(resolving).resolves.toEqual({ ok: false, reason: "application_identity_changed" });
      expect(requests).toHaveLength(0);
    });

  it("times out only the foreground read and ignores late matches without launching", async () => {
    vi.useFakeTimers();
    try {
      const { watch, requests, send, reply } = harness();
      const trace = watch.appTrace = vi.fn();
      send({ kind: "appLaunch", metrics: { launchMs: 24, foregroundMs: 308, foreground: 1, name: "private", path: "/private" } });
      expect(trace).toHaveBeenCalledWith("app_launch", "confirmed", { launchMs: 24, foregroundMs: 308, foreground: 1 });
      const signal = new AbortController().signal;
      const cold = watch.desktopTarget(input, signal, "test");
      const read = requests.shift()!;
      expect(read).toMatchObject({ op: "resolveApplication", name: "Example" });
      await vi.advanceTimersByTimeAsync(500);
      await expect(cold).resolves.toMatchObject({ reason: "application_unavailable" });
      expect(trace).toHaveBeenCalledWith("app_lookup", "timeout", { lookupMs: 500 });
      const app = { appId: selected.app, executablePath: process.execPath, displayName: "Example" };
      const hit = { platform: "darwin", status: "resolved", app, metrics: { reused: 3, file: "/private" } };
      send({ id: read.id, ...hit });
      expect(requests).toEqual([]);
      const warm = watch.desktopTarget(input, signal, "test");
      reply("resolveApplication", hit);
      await vi.advanceTimersByTimeAsync(1);
      const executable = (await import("node:fs")).realpathSync(process.execPath);
      expect(reply("desktopTarget", { ...target, executable })).toMatchObject({ app: selected.app, executable });
      await expect(warm).resolves.toMatchObject({ app: selected.app, executable });
      expect(trace).toHaveBeenLastCalledWith("app_lookup", "resolved", { lookupMs: 0, reused: 3 });
      expect(requests).toEqual([]);
    } finally { vi.useRealTimers(); }
  });

  it("does not ask the helper for a receiver on ambiguous resolution or cancellation", async () => {
    const { watch, requests } = harness();
    const failure = { ok: false as const, reason: "application_ambiguous" };
    vi.spyOn(application, "installedApplication").mockResolvedValueOnce(failure).mockResolvedValueOnce(selected);
    const controller = new AbortController();
    await expect(watch.desktopTarget(input, controller.signal, "test")).resolves.toEqual(failure);
    const cancelled = watch.desktopTarget(input, controller.signal, "test");
    controller.abort();
    await expect(cancelled).resolves.toBeUndefined();
    expect(requests).toEqual([]);
  });
});

describe("SideDive watch protocol", () => {
  it("pins the front window by process, application, launch and window without requesting pixels", async () => {
    const { watch, reply, requests } = harness();
    const pin = { ok: true, app: "org.example.viewer", pid: 9, window: 16, launch: 123 };
    const pending = watch.referenceWindow(pin.pid);
    expect(reply("referenceWindow", { ...pin, title: "unused", jpeg: "ignored" })).toEqual({
      id: expect.any(Number), op: "referenceWindow", pid: 9,
    });
    await expect(pending).resolves.toEqual(pin);
    for (const bad of [{ ok: false }, { pid: -1 }, { window: 0 }, { app: "" }, { launch: 0 }]) {
      const request = watch.referenceWindow(pin.pid);
      reply("referenceWindow", { ...pin, ...bad });
      await expect(request).resolves.toBeUndefined();
    }
    expect(requests).toEqual([]);
  });
  it("preserves the bounded first-picture fallback for a silent stream", async () => {
    vi.useFakeTimers();
    try {
      const { watch, reply, requests } = harness();
      const initial = { ...geometry, pid: frame.pid, window: frame.window, generation: frame.generation };
      const pending = watch.watch(frame.pid, frame.window);
      reply("watch", initial);
      for (let i = 0; i < 24; ++i) {
        await vi.advanceTimersByTimeAsync(i < 6 ? 14 : 39);
        expect(requests).toHaveLength(0);
        await vi.advanceTimersByTimeAsync(1);
        reply("sample", initial);
      }
      expect(await pending).toBeUndefined();
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });
  it.each(["invalidated", "wrong generation", "wrong geometry"] as const)(
    "never promotes a new frame notification over a failed control recheck (%s)", async mode => {
      vi.useFakeTimers();
      try {
        const { watch, reply, send } = harness();
        const pending = watch.watch(frame.pid, frame.window);
        reply("watch", { ...geometry, pid: frame.pid, window: frame.window, generation: frame.generation });
        send({ kind: "frame", ...frame });
        await vi.advanceTimersByTimeAsync(0);
        if (mode === "invalidated") send({ kind: "frame", ...frame, invalidated: true });
        reply("sample", { ...frame, ...geometry,
          ...(mode === "wrong generation" ? { generation: 6 } : {}),
          ...(mode === "wrong geometry" ? { rect: [50, 1, 20, 20] } : {}),
        });
        expect(await pending).toBeUndefined();
        expect(vi.getTimerCount()).toBe(0);
      } finally { vi.useRealTimers(); }
    }
  );
  it.each(["already arrived", "immediate", "during fallback", "late"] as const)(
    "wakes only for a notice on the approved surface and resamples before use (%s)", async timing => {
      vi.useFakeTimers();
      try {
        const { watch, send, reply, requests } = harness();
        const initial = { ...geometry, ...idle, pid: frame.pid, window: frame.window, generation: frame.generation };
        const event = { kind: "frame", ...frame };
        send(event);
        const pending = watch.watch(frame.pid, frame.window);
        reply("watch", initial);
        if (timing === "already arrived") send(event);
        await vi.advanceTimersByTimeAsync(0);
        if (timing !== "already arrived") {
          for (const field of ["pid", "window", "generation"] as const) send({ ...event, [field]: frame[field] + 1 });
          await vi.advanceTimersByTimeAsync(0);
          expect(requests).toHaveLength(0);
          if (timing === "during fallback" || timing === "late") {
            await vi.advanceTimersByTimeAsync(15);
            expect(requests[0]?.op).toBe("sample");
            if (timing === "during fallback") send(event);
            reply("sample", initial);
            await vi.advanceTimersByTimeAsync(0);
          }
          if (timing !== "during fallback") send(event);
          await vi.advanceTimersByTimeAsync(0);
        }
        expect(requests).toHaveLength(1);
        const newer = { ...frame, ...geometry, revision: frame.revision + 1 };
        reply("sample", newer);
        expect(await pending).toEqual(newer);
        expect(requests).toHaveLength(0);
        expect(vi.getTimerCount()).toBe(0);
      } finally { vi.useRealTimers(); }
    }
  );

  it.each(["clear", "stop", "locked", "invalidated", "switch", "lost", "dispose"] as const)(
    "drops the first-picture waiter on %s, including a racing notice", async kind => {
      vi.useFakeTimers();
      try {
        const { watch, child, send, reply, requests } = harness();
        const pending = watch.watch(frame.pid, frame.window);
        reply("watch", { ...geometry, pid: frame.pid, window: frame.window, generation: frame.generation });
        await vi.advanceTimersByTimeAsync(0);
        if (kind === "clear") { watch.clear(); reply("clear", { ok: true }); }
        if (kind === "locked") send({ kind });
        if (kind === "stop") { send({ kind }); watch.clear(); reply("clear", { ok: true }); }
        if (kind === "invalidated") send({ kind: "frame", ...frame, invalidated: true });
        if (kind === "switch") {
          const changed = watch.watch(frame.pid, frame.window + 1);
          reply("watch", { ...frame, ...geometry, window: frame.window + 1 });
          expect((await changed)?.window).toBe(frame.window + 1);
        }
        if (kind === "dispose") watch.dispose();
        if (kind === "lost") child.emit("exit");
        send({ kind: "frame", ...frame });
        await vi.advanceTimersByTimeAsync(0);
        expect(vi.getTimerCount()).toBe(0);
        expect(requests).toHaveLength(0);
        expect(await pending).toBeUndefined();
      } finally { vi.useRealTimers(); }
    }
  );
  it("accepts an optional display rate without treating stale or invalid rates as geometry", async () => {
    const { watch, reply } = harness();
    const owner = { pid: frame.pid, window: frame.window };
    const surface = { ...owner, rect: geometry.rect, visible: [geometry.rect], launch: 23 };
    for (const fps of [120, 60, "120", -1, 1.5, null, undefined]) {
      const request = watch.markSurfaces([owner], []);
      reply("markSurfaces", { ok: true, surfaces: [{ ...surface, maximumFramesPerSecond: fps }] });
      const result = await request;
      expect(result?.[0]).toMatchObject(surface);
      expect(result?.[0]?.maximumFramesPerSecond).toBe(fps === 120 || fps === 60 ? fps : undefined);
    }
    const stale = watch.markSurfaces([owner], []);
    reply("markSurfaces", { ok: true, surfaces: [{ ...surface, window: owner.window + 1, maximumFramesPerSecond: 120 }] });
    expect(await stale).toBeUndefined();
  });
  it("only requests geometry for approved owners, accepting partial and fully obscured windows", async () => {
    const { watch, reply } = harness();
    const request = watch.markSurfaces([{ ...frame, ...geometry, jpeg: "discard" } as typeof frame], [12]);
    const owner = { pid: frame.pid, window: frame.window };
    const surface = { ...owner, rect: geometry.rect, visible: [[10, 10, 80, 300]], launch: 23 };
    expect(reply("markSurfaces", { ok: true, surfaces: [{ ...surface, jpeg: "discard" }] })).toEqual({
      id: expect.any(Number), op: "markSurfaces", owners: [owner], overlays: [12],
    });
    expect(await request).toEqual([surface]);
    const hidden = watch.markSurfaces([owner], []);
    reply("markSurfaces", { ok: true, surfaces: [{ ...surface, visible: [] }] });
    expect(await hidden).toEqual([{ ...surface, visible: [] }]);
    for (const surfaces of [[{ ...surface, pid: 88 }], [surface, surface],
      [{ ...surface, visible: [[-1, 10, 80, 300]] }], [{ ...surface, launch: 0 }]]) {
      const bad = watch.markSurfaces([owner], []);
      reply("markSurfaces", { ok: true, surfaces });
      expect(await bad).toBeUndefined();
    }
  });
  it("keeps each input clock separate from frame clocks and forwards only the capture ID to review", async () => {
    const { watch, events, send, reply } = harness();
    const request = watch.watch(frame.pid, frame.window);
    reply("watch", { ...frame, ...geometry, keyCode: 1 });
    const first = await request;
    expect(first).toEqual({ ...frame, ...geometry });
    const sample = watch.sample(true);
    reply("sample", { ...frame, ...geometry, jpeg: "AQ==", characters: "discard" });
    expect(await sample).toEqual({ ...frame, ...geometry, jpeg: "AQ==" });
    send({ kind: "frame", ...frame, invalidated: true, keyCode: 1 });
    expect(events).toHaveBeenCalledWith("frame");
    expect(watch.change).toEqual({ ...frame, invalidated: true });
    const point = { x: 5, y: 7, ms: 1000, action: "click" };
    const review = watch.confirm(first!, point, new AbortController().signal);
    const { pid, window, generation, revision, captureTime } = frame;
    expect(reply("confirm", { phase: "elapsed" })).toEqual({
      id: expect.any(Number), op: "confirm", pid, window, generation, revision, captureTime, ...point,
    });
    expect(await review).toBe("elapsed");
  });

  it("retains a release across coalesced motion and never exposes characters or key codes", () => {
    const { watch, events, write } = harness();
    const first = JSON.stringify({ ...down, characters: "discard", keyCode: 1 });
    write(first.slice(0, 9));
    expect(events).not.toHaveBeenCalled();
    write(first.slice(9) + "\n" + JSON.stringify(up) + "\n" + JSON.stringify(move) + "\n");
    expect(events.mock.calls).toEqual([["key", down], ["key", up], ["motion", move]]);
    expect(watch.input).toEqual(move);
    expect(inputStatus({ ...idle, capturedAt: 9 }, watch.input, "keyboard")).toBe("stale");
    expect(inputStatus({ ...up, capturedAt: 12.1 }, watch.input, "keyboard")).toBe("ready");
  });

  it("keeps a physical hold across stream changes and clears input state on lock or helper loss", async () => {
    const { watch, events, send, reply, child } = harness();
    const drag = { ...idle, kind: "input", edge: "drag", inputRevision: 4, pointerInputAt: 10,
      inputAt: 10, buttonsDown: true };
    send(drag);
    send({ kind: "frame", ...legacy });
    watch.clear();
    reply("clear", { ok: true });
    expect(watch.input).toEqual(drag);
    expect(watch.change).toBeUndefined();
    send({ kind: "frame", ...frame });
    send({ kind: "locked" });
    expect(events).toHaveBeenLastCalledWith("locked");
    expect(watch.change).toBeUndefined();
    expect(watch.input).toBeUndefined();
    send(down);
    expect(watch.input).toEqual(down);
    const pending = watch.sample();
    child.emit("exit");
    expect(await pending).toBeUndefined();
    expect(watch.input).toBeUndefined();
    expect(events).toHaveBeenLastCalledWith("lost");
  });

  it("accepts legacy helpers without adding partial input state", async () => {
    const { watch, events, send, reply } = harness();
    for (const kind of ["key", "motion", "input"]) send({ kind });
    expect(events.mock.calls).toEqual([["key"], ["motion"], ["input"]]);
    send({ kind: "frame", ...legacy });
    expect(watch.change).toEqual({ ...legacy, invalidated: false });
    const sample = watch.sample();
    reply("sample", { ...legacy, ...geometry });
    const picture = await sample;
    expect(picture).toEqual({ ...legacy, ...geometry });
    expect(inputStatus(picture, watch.input)).toBe("legacy");
  });

  it.each([
    { ...move, keyAt: undefined },
    { ...move, keyAt: 11 },
    { ...move, inputRevision: 2 },
    { ...move, edge: "drag" },
    { ...move, keysDown: undefined },
    { kind: "key" },
    { ...frame, kind: "frame", inputAt: 0 },
  ])("rejects incomplete or regressing notices after release %#", (bad) => {
    const { watch, events, send, child } = harness();
    send(up);
    send(bad);
    expect(child.kill).toHaveBeenCalledOnce();
    expect(watch.input).toBeUndefined();
    expect(events).toHaveBeenLastCalledWith("lost");
  });

  it("cannot turn malformed replies into legacy frames", async () => {
    const { watch, reply } = harness();
    for (const broken of [
      { ...frame, keysDown: undefined },
      { ...frame, motionAt: -1 },
      { ...frame, inputRevision: 0.5 },
      { ...frame, retiredCaptureTime: 0 },
      { ...frame, captureTime: Number.MAX_SAFE_INTEGER + 1 },
    ]) {
      const request = watch.sample();
      reply("sample", { ...broken, ...geometry });
      expect(await request).toBeUndefined();
    }
  });
});
describe("on-demand pictures of an idle window", () => {
  const old = { ...frame, ...geometry, pictureSize: [400, 300] };
  const latest = { ...old, capturedAt: 16.015, time: 16.025, captureTime: frame.captureTime + 1015 };
  const pixels = Buffer.from([0xff, 0xd8, 4, 8, 0xff, 0xd9]);
  function publish(channel: EventEmitter, header: typeof old) {
    const json = Buffer.from(JSON.stringify(header));
    const prefix = Buffer.alloc(8);
    prefix.writeUInt32BE(json.length, 0);
    prefix.writeUInt32BE(pixels.length, 4);
    channel.emit("data", Buffer.concat([prefix, json, pixels]));
  }
  const nextTick = async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); };

  it("keeps video first and consumes a new frame from the original generation", async () => {
    const channel = new EventEmitter();
    const { watch, reply, requests } = harness(channel);
    const start = watch.watch(old.pid, old.window);
    reply("watch", old);
    await start;
    publish(channel, old);
    const pending = watch.sample(true, 15.96);
    expect(reply("sample", old)).toMatchObject({ image: false });
    await nextTick();
    expect(reply("sample", latest)).toEqual({
      op: "sample", id: expect.any(Number), image: false,
      generation: old.generation, pid: old.pid, window: old.window, freshAfter: 15.96,
    });
    publish(channel, latest);
    expect(await pending).toEqual({ ...latest, jpeg: pixels.toString("base64") });
    const live = watch.sample(true, 16);
    reply("sample", latest);
    expect(await live).toEqual({ ...latest, jpeg: pixels.toString("base64") });
    expect(requests).toEqual([]);
  });

  it("renews even a post-submission image that is too old to serve as live evidence", async () => {
    const { watch, reply } = harness();
    const task = watch.sample(true, 14);
    reply("sample", { ...old, jpeg: "AQ==" });
    await nextTick();
    expect(reply("sample", { ...latest, jpeg: "Ag==" })).toMatchObject({ freshAfter: 15.88, image: true });
    expect(await task).toEqual({ ...latest, jpeg: "Ag==" });
  });

  it("asks only for metadata when inspecting the current window or checking a lease", async () => {
    const { watch, reply, requests } = harness();
    const check = watch.sample(false, 15.9);
    expect(reply("sample", old)).toEqual({ id: expect.any(Number), op: "sample", image: false });
    expect(await check).toEqual(old);
    for (const skipped of [{ ...old, keysDown: true }, { ...old, buttonsDown: true }, { ...legacy, ...geometry }]) {
      const pending = watch.sample(true, 15.9);
      reply("sample", { ...skipped, jpeg: "AQ==" });
      expect(await pending).toEqual(skipped);
    }
    expect(requests).toEqual([]);
  });

  it("keeps an unchanged old helper response as metadata only", async () => {
    const { watch, reply } = harness();
    const pending = watch.sample(true, 16);
    reply("sample", { ...old, jpeg: "AQ==" });
    await nextTick();
    reply("sample", { ...old, jpeg: "AQ==" });
    expect(await pending).toEqual(old);
  });

  it.each([
    { generation: 3 }, { window: 24 }, { pid: 8 }, { rect: [22, 33, 400, 300] },
    { captureTime: old.captureTime }, { capturedAt: old.capturedAt },
    { inputRevision: old.inputRevision - 1 }, { revision: old.revision - 1 },
    { retiredCaptureTime: latest.captureTime }, { capturedAt: 17 },
  ])("drops mismatched or regressing refresh replies %#", async invalid => {
    const { watch, reply } = harness();
    const pending = watch.sample(true, 15.9);
    reply("sample", old);
    await nextTick();
    reply("sample", { ...latest, jpeg: "AQ==", ...invalid });
    expect(await pending).toBeUndefined();
  });

  it.each(["locked", "displays", "clear"])("rejects late pictures after %s", async kind => {
    const { watch, reply, send } = harness();
    const pending = watch.sample(true, 15.9);
    reply("sample", old);
    await nextTick();
    if (kind === "clear") watch.clear();
    else send({ kind });
    reply("sample", { ...latest, jpeg: "Ag==" });
    expect(await pending).toBeUndefined();
    if (kind === "clear") reply("clear", { ok: true });
  });

  describe("overlapping video with a required new capture", () => {
    const recent = { ...old, capturedAt: 15.95 };
    const threshold = 15.99;
    async function setup() {
      const channel = new EventEmitter();
      const h = harness(channel);
      const attached = h.watch.watch(recent.pid, recent.window);
      h.reply("watch", recent);
      await attached;
      return { ...h, channel };
    }
    afterEach(() => vi.useRealTimers());

    it.each([
      [24, 42], [1, 120], [30, 34], [50, 20], [60, 17], [0, 34], [61, 34], [120, 34], [1.1, 34], [undefined, 34],
    ] as const)("limits a wait to one local delivery period for %s Hz", async (rate, deadline) => {
      vi.useFakeTimers();
      const channel = new EventEmitter();
      const { watch, requests, reply } = harness(channel);
      const attached = watch.watch(recent.pid, recent.window);
      reply("watch", { ...recent, deliveryFPS: rate });
      expect(await attached).toEqual(recent);
      const pending = watch.sample(true);
      reply("sample", recent);
      await vi.advanceTimersByTimeAsync(deadline - 1);
      expect(requests).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(requests).toHaveLength(1);
      reply("sample", { ...recent, jpeg: pixels.toString("base64") });
      expect(await pending).toEqual({ ...recent, jpeg: pixels.toString("base64") });
    });

    it("accepts newer pixels during a slow display interval and resets the hint on rebind", async () => {
      vi.useFakeTimers();
      const channel = new EventEmitter();
      const { watch, requests, reply } = harness(channel);
      const attached = watch.watch(recent.pid, recent.window);
      reply("watch", { ...recent, deliveryFPS: 24 });
      await attached;
      const pending = watch.sample(true, threshold);
      reply("sample", { ...recent, capturedAt: 15.98 });
      await vi.advanceTimersByTimeAsync(20);
      expect(requests).toHaveLength(0);
      publish(channel, latest);
      expect(await pending).toEqual({ ...latest, jpeg: pixels.toString("base64") });
      const changed = { ...recent, generation: recent.generation + 1 };
      const rebound = watch.watch(changed.pid, changed.window);
      reply("watch", changed);
      await rebound;
      const next = watch.sample(true);
      reply("sample", changed);
      await vi.advanceTimersByTimeAsync(34);
      expect(requests).toHaveLength(1);
      reply("sample", { ...changed, jpeg: pixels.toString("base64") });
      expect(await next).toEqual({ ...changed, jpeg: pixels.toString("base64") });
    });

    it.each([recent.capturedAt, threshold, recent.time])("asks immediately for a genuinely later capture at %f", async after => {
      vi.useFakeTimers();
      const { channel, watch, reply, requests } = await setup();
      publish(channel, recent);
      const pending = watch.sample(true, after);
      reply("sample", recent);
      await nextTick();
      expect(requests).toHaveLength(1);
      expect(reply("sample", latest)).toMatchObject({ image: false, freshAfter: after });
      await nextTick();
      // Even the renewed metadata cannot stand in for a matching JPEG.
      publish(channel, { ...recent, capturedAt: 15.983, captureTime: recent.captureTime + 1 });
      expect(requests).toEqual([]);
      await vi.advanceTimersByTimeAsync(20);
      publish(channel, latest);
      expect(await pending).toEqual({ ...latest, jpeg: pixels.toString("base64") });
      expect(requests).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
    });

    it("allows an active stream to win in the remainder of its capture interval", async () => {
      vi.useFakeTimers();
      const { channel, watch, reply, requests } = await setup();
      const pending = watch.sample(true, threshold);
      reply("sample", { ...recent, capturedAt: 15.98 });
      await vi.advanceTimersByTimeAsync(13);
      expect(requests).toEqual([]);
      publish(channel, latest);
      expect(await pending).toEqual({ ...latest, jpeg: pixels.toString("base64") });
      expect(requests).toEqual([]);
    });

    it("does not start a second full interval for recent but ineligible pixels", async () => {
      vi.useFakeTimers();
      const { channel, watch, reply, requests } = await setup();
      const pending = watch.sample(true, threshold);
      reply("sample", { ...recent, capturedAt: 15.98 });
      await vi.advanceTimersByTimeAsync(14);
      expect(requests).toHaveLength(1);
      publish(channel, latest);
      reply("sample", latest);
      expect(await pending).toEqual({ ...latest, jpeg: pixels.toString("base64") });
      expect(requests).toEqual([]);
    });

    it("consumes an already buffered eligible frame without a still request", async () => {
      vi.useFakeTimers();
      const { channel, watch, reply, requests } = await setup();
      publish(channel, latest);
      const pending = watch.sample(true, threshold);
      reply("sample", recent);
      expect(await pending).toEqual({ ...latest, jpeg: pixels.toString("base64") });
      expect(requests).toEqual([]);
    });

    it("keeps the full encoder interval for an eligible sample", async () => {
      vi.useFakeTimers();
      const { channel, watch, reply, requests } = await setup();
      const pending = watch.sample(true, 15.94);
      reply("sample", recent);
      await vi.advanceTimersByTimeAsync(33);
      expect(requests).toEqual([]);
      publish(channel, recent);
      expect(await pending).toEqual({ ...recent, jpeg: pixels.toString("base64") });
    });

    it.each([{ keysDown: true }, { buttonsDown: true }])("never starts a still capture with an input held %#", async held => {
      vi.useFakeTimers();
      const { watch, reply, requests } = await setup();
      const pending = watch.sample(true, threshold);
      reply("sample", { ...recent, ...held });
      await vi.advanceTimersByTimeAsync(35);
      expect(requests).toEqual([]);
      expect(await pending).toEqual({ ...recent, ...held });
    });

    it.each(["clear", "locked", "displays", "generation", "revision", "retired", "input"])(
      "declines a later JPEG after %s", async cause => {
        vi.useFakeTimers();
        const { channel, watch, reply, requests, send } = await setup();
        const pending = watch.sample(true, threshold);
        reply("sample", recent);
        await nextTick();
        expect(requests).toHaveLength(1);
        if (cause === "clear") watch.clear();
        if (cause === "locked" || cause === "displays") send({ kind: cause });
        publish(channel, latest);
        reply("sample", { ...latest, ...(
          cause === "generation" ? { generation: 99 } :
          cause === "revision" ? { revision: recent.revision - 1 } :
          cause === "retired" ? { retiredCaptureTime: latest.captureTime } :
          cause === "input" ? { inputRevision: recent.inputRevision - 1 } : {}) });
        expect(await pending).toBeUndefined();
        if (cause === "clear") reply("clear", { ok: true });
        expect(requests).toEqual([]);
      },
    );
  });
});

describe("observations invalidated before the planner subscribes", () => {
  it("stores a later withdrawal from the very chunk that resolved the control sample", async () => {
    const { watch, requests, events, write } = harness();
    const order: string[] = [];
    events.mockImplementation((type) => { if (type === "frame") order.push("notice"); });
    const pending = watch.sample(false).then(value => { order.push("resumed"); return value; });
    const id = requests.shift()!.id;
    const withdrawn = { kind: "frame", ...frame, revision: frame.revision + 1,
      retiredCaptureTime: frame.captureTime, captureTime: frame.captureTime + 1, capturedAt: 16.01 };
    write(JSON.stringify({ id, ...frame, ...geometry }) + "\n" + JSON.stringify(withdrawn) + "\n");
    expect((await pending)?.captureTime).toBe(frame.captureTime);
    expect(watch.change?.retiredCaptureTime).toBe(frame.captureTime);
    expect(order).toEqual(["notice", "resumed"]);
    expect(requests).toEqual([]);
  });
});

describe("SideDive single-picture inspection", () => {
  const source = {
    ...geometry, ...frame, rect: [10, 10, 2400, 1600] as [number,number,number,number],
    pictureSize: [1280, 854] as [number,number],
  };
  const ack = {
    ...source, ok: true, inspection: true as const, capturedAt: 16.1, time: 16.14,
    captureTime: frame.captureTime + 1100, pictureSize: [1800, 1200] as [number,number],
    jpeg: Buffer.from([255,216,0,255,217]).toString("base64"),
  };
  it("binds only the observed window, issued clock and input generation", async () => {
    const { watch, reply, requests } = harness();
    const pending = watch.inspect(source, new AbortController().signal);
    expect(reply("inspect", ack)).toEqual({
      id: expect.any(Number), op: "inspect", pid: 7, window: 23, generation: 2, revision: 10, inputRevision: 9,
      captureTime: source.captureTime,
    });
    const { ok, ...next } = ack;
    expect(await pending).toEqual({ frame: next });
    expect(source.pictureSize).toEqual([1280, 854]);
    expect(requests).toHaveLength(0);
  });
  it.each(["no_more_detail", "inspection_pending", "stale_context", "capture_failed"])(
    "preserves the native refusal %s without relabelling the last image", async reason => {
      const { watch, reply, requests } = harness();
      const a = watch.inspect(source, new AbortController().signal);
      reply("inspect", { ok: false, reason, jpeg: ack.jpeg });
      expect(await a).toEqual({ reason });
      expect(requests).toHaveLength(0);
    },
  );
  it.each([
    { pid: 8 }, { window: 44 }, { generation: 3 }, { revision: 11 },
    { rect: [10, 10, 2399.99, 1600] }, { ok: false }, { ok: undefined },
    { capturedAt: 14.9 }, { capturedAt: 15.8 }, { capturedAt: 16.35 }, { time: 15.9 },
    { captureTime: source.captureTime }, { retiredCaptureTime: source.captureTime },
    { inputRevision: 10 }, { inputAt: 15, keyAt: 15 }, { buttonsDown: true },
    { inspection: undefined }, { jpeg: undefined }, { jpeg: "AAAA" },
    { pictureSize: [1280, 960] }, { pictureSize: [1920, 852] }, { pictureSize: undefined },
  ])("does not admit unrelated, stale or empty replies (%j)", async patch => {
    const { watch, reply } = harness();
    const a = watch.inspect(source, new AbortController().signal);
    reply("inspect", { ...ack, ...patch });
    expect(await a).toEqual({ reason: "stale_context" });
  });
  it("rejects another inspection of inspection pixels, legacy frames and held input locally", async () => {
    const { watch, requests } = harness();
    const signal = new AbortController().signal;
    expect(await watch.inspect(ack, signal)).toEqual({ reason: "no_more_detail" });
    for (const props of [
      { keysDown: true }, { buttonsDown: true }, { inputRevision: undefined },
      { captureTime: undefined }, { generation: undefined }, { revision: undefined },
      { captureTime: source.retiredCaptureTime }, { capturedAt: 13 }, { pictureSize: undefined },
    ]) expect(await watch.inspect({ ...source, ...props }, signal)).toEqual({ reason: "stale_context" });
    expect(requests).toEqual([]);
  });
  it("cancels only the matching still capture and ignores a late reply", async () => {
    const { watch, reply, requests } = harness();
    const c = new AbortController();
    const a = watch.inspect(source, c.signal);
    c.abort();
    const request = reply("inspect", ack);
    expect(reply("cancelInspection", { ok: true })).toMatchObject({ ref: request!.id });
    expect(await a).toEqual({ reason: "stale_context" });
    expect(requests).toHaveLength(0);
  });
  it("invalidates a capture on a stream reset or physical input", async () => {
    for (const clear of [true, false]) {
      const { watch, send, reply } = harness();
      const a = watch.inspect(source, new AbortController().signal);
      if (clear) watch.clear();
      else send({ ...move, inputRevision: 10, pointerInputAt: 14.5, motionAt: 16.08, inputAt: 16.08 });
      reply("inspect", ack);
      expect(await a).toEqual({ reason: "stale_context" });
    }
  });
});
