import fs from "node:fs";
import os from "node:os";
import vm from "node:vm";
import path from "node:path";
import { WebSocket } from "ws";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ExternalBrowserBridge, MEMMY_BROWSER_EXTENSION_ID } from "../../../../src/core/agent-runtime/tools/external-browser-bridge.js";
import { ComputerHistoryDemoService } from "../../../../src/tools/computer-history/mac/computer-history-api.js";
import { connectBrowserHistoryBridge } from "../../../../src/tools/computer-history/browser-history-bridge.js";
import { browserHistorySensorScript } from "../../../../src/tools/computer-history/browser-history-sensor.js";
import type { BrowserSemanticHistoryEvent } from "../../../../src/tools/computer-history/browser-semantic-history.js";
import { getPlaywrightBrowsersPath } from "../../../../src/core/agent-runtime/tools/browser-setup.js";
import { reusableHumanActions } from "../../../../src/tools/computer-history/mac/summarize-history.js";
import { PluginEventSessions } from "../../../../src/tools/plugin-host/event-sessions.js";
import { createTeachingBrowserEnhancement } from "../../../../src/tools/plugin-host/teaching-browser-enhancement.js";

const resources: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => { for (const close of resources.splice(0).reverse()) await close(); });

interface HistoryIntegrationInternals {
  clearRotationTimer(): void;
  rotateSegment(): void;
  segment: { child: object } | null;
  continuousRecorderChildren: WeakSet<object>;
}
interface HarnessOptions { continuousRecorder?: boolean; startBeforeBoundaryMs?: number; browserCheckpoint?: boolean; }

async function syntheticPage() {
  const { chromium } = await import("playwright");
  // CI prepares the version pinned by Playwright in an isolated cache. Local
  // runs can still use the browser already prepared by Memmy below.
  if (process.env.PLAYWRIGHT_BROWSERS_PATH) {
    const browser = await chromium.launch({ headless: true });
    resources.push(() => browser.close());
    return browser.newPage();
  }
  const browserDirectory = getPlaywrightBrowsersPath();
  const shellFolder = fs.readdirSync(browserDirectory).find(name => name.startsWith("chromium_headless_shell-"));
  if (!shellFolder) throw new Error("Synthetic History fixture requires the prepared Chromium headless shell");
  const directory = path.join(browserDirectory, shellFolder);
  const platformFolder = fs.readdirSync(directory).find(name => name.startsWith("chrome-headless-shell-"))!;
  const executablePath = path.join(directory, platformFolder, process.platform === "win32" ? "chrome-headless-shell.exe" : "chrome-headless-shell");
  const browser = await chromium.launch({ headless: true, executablePath }); resources.push(() => browser.close());
  return browser.newPage();
}

async function harness(browser: "chrome" | "edge" = "chrome", options: HarnessOptions = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "memmy-history-integration-"));
  resources.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const recorder = path.join(root, "stub-recorder.mjs"), settingsFile = path.join(root, "settings.json");
  fs.writeFileSync(recorder, `
    import fs from "node:fs";
    import readline from "node:readline";
    const report = file => fs.appendFileSync(file, JSON.stringify({ fixtureRecorderPid: process.pid }) + "\\n");
    if (${options.continuousRecorder !== undefined}) report(process.argv[process.argv.indexOf("--out") + 1]);
    if (${options.continuousRecorder === true}) {
      console.log('[recorder-capabilities] {"continuousOutput":true}');
      readline.createInterface({ input: process.stdin }).on("line", line => {
        const command = JSON.parse(line);
        if (command.kind !== "rotate") return;
        report(command.eventsFile);
        console.log("[recorder-rotation] " + JSON.stringify({ id: command.id, complete: true }));
      });
    }
    process.on("SIGTERM", () => process.exit(0));
    setInterval(() => {}, 1000);
  `);
  const service = new ComputerHistoryDemoService({ recorderScript: recorder, observationSettingsFile: settingsFile,
    historyDirectory: path.join(root, "histories"), recordingDirectory: path.join(root, "recordings"), workflowDirectory: path.join(root, "workflows") });
  resources.push(() => service.shutdown());
  const bridge = new ExternalBrowserBridge(); resources.push(() => bridge.close());
  const connection = connectBrowserHistoryBridge(service, bridge); resources.push(() => connection.close());
  const { port } = await bridge.start(0);
  const socket = new WebSocket(`ws://127.0.0.1:${port}/extension`, { origin: `chrome-extension://${MEMMY_BROWSER_EXTENSION_ID}` });
  resources.push(() => socket.terminate());
  await new Promise<void>((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); });
  const messages: any[] = []; socket.on("message", value => messages.push(JSON.parse(String(value))));
  socket.send(JSON.stringify({ type: "hello", browser, capabilities: ["browserHistory", "playwright", ...(options.browserCheckpoint ? ["browserHistoryCheckpoint"] : [])] }));
  await vi.waitFor(() => expect(messages.some(message => message.type === "ready")).toBe(true));
  const connectionId = messages.find(message => message.type === "ready").connectionId;
  const internals = service as unknown as HistoryIntegrationInternals;
  const clearRotationTimer = () => internals.clearRotationTimer();
  const startObservation = () => {
    let started: ReturnType<typeof service.startObservation>;
    if (options.startBeforeBoundaryMs !== undefined) {
      const nearBoundary = new Date(Math.floor(Date.now() / 600_000) * 600_000 - options.startBeforeBoundaryMs);
      // Only the synchronous start sees this clock. Browser timestamps and all timers remain real.
      vi.useFakeTimers({ toFake: ["Date"] });
      try { vi.setSystemTime(nearBoundary); started = service.startObservation(); }
      finally { vi.useRealTimers(); }
    } else started = service.startObservation();
    // Sensor semantics must not race an unrelated wall-clock segment boundary. Rotation has
    // explicit coverage below and in computer-history-transitions.test.ts / computer-history-child-process.test.ts.
    clearRotationTimer();
    return started;
  };
  const resumeObservation = () => {
    const resumed = service.resumeObservation();
    clearRotationTimer();
    return resumed;
  };
  const started = startObservation(); connection.refresh();
  if (options.continuousRecorder) await vi.waitFor(() =>
    expect(internals.continuousRecorderChildren.has(internals.segment!.child)).toBe(true));
  const initialSegmentId = started.observation.segmentId!;
  const segmentsDirectory = path.join(root, "recordings", "segments");
  const context = { browser, tabId: 7, windowId: 8, frameId: 0, documentId: "fixture-document",
    topUrl: "https://history-fixture.test/form", frameUrl: "https://history-fixture.test/form", privateBrowsing: false, protected: false };
  const send = (message: Record<string, unknown>) => socket.send(JSON.stringify(message));
  const recordsInSegment = (segmentId: string) => {
    const eventsFile = path.join(segmentsDirectory, segmentId, "events.jsonl");
    return fs.existsSync(eventsFile) ? fs.readFileSync(eventsFile, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
  };
  const records = () => fs.readdirSync(segmentsDirectory, { withFileTypes: true }).filter(entry => entry.isDirectory())
    .map(entry => entry.name).sort().flatMap(recordsInSegment);
  const payload = (id: string) => ({ version: 1, eventId: id, firstObservedAt: Date.now(), observedAt: Date.now(), generation: service.getBrowserCaptureIntent().generation,
    documentId: context.documentId, action: "change", target: { role: "checkbox", name: "Selected row", checked: true },
    before: { target: { checked: false } }, after: { target: { checked: true }, text: ["One row selected"] } });
  const emit = (event: any, extra: Record<string, unknown> = {}) => send({ type: "browser_history", ...context,
    generation: event.generation, actor: "human", payload: event, ...extra });
  const settle = () => new Promise<void>(resolve => setTimeout(resolve, 20));
  return { service, bridge, socket, connection, connectionId, messages, context, payload, emit, records, recordsInSegment,
    rotateSegment: () => internals.rotateSegment(), initialSegmentId, startObservation, resumeObservation, clearRotationTimer, send, settle, settingsFile };
}

function nextSocketMessage(socket: WebSocket, matches: (message: any) => boolean): Promise<any> {
  return new Promise(resolve => {
    const cleanup = () => {
      socket.off("message", listener);
      const index = resources.indexOf(cleanup);
      if (index >= 0) resources.splice(index, 1);
    };
    const listener = (value: unknown) => {
      const message = JSON.parse(String(value));
      if (matches(message)) { cleanup(); resolve(message); }
    };
    socket.on("message", listener);
    resources.push(cleanup);
  });
}

async function awaitObservedBrowserEvent(bridge: ExternalBrowserBridge,
  matches: (event: BrowserSemanticHistoryEvent) => boolean, interact: () => Promise<void>) {
  let received!: (event: BrowserSemanticHistoryEvent) => void;
  const observed = new Promise<BrowserSemanticHistoryEvent>(resolve => { received = resolve; });
  // The service subscribes first and appends synchronously before this completion signal.
  const unsubscribe = bridge.subscribeBrowserHistory(payload => {
    const event = payload as BrowserSemanticHistoryEvent;
    if (event?.phase === "observed" && matches(event)) received(event);
  });
  const cleanup = () => {
    unsubscribe();
    const index = resources.indexOf(cleanup);
    if (index >= 0) resources.splice(index, 1);
  };
  resources.push(cleanup);
  try {
    await interact();
    return await observed;
  } finally {
    cleanup();
  }
}

async function awaitObservedBrowserInput(bridge: ExternalBrowserBridge, targetName: string, interact: () => Promise<void>) {
  return awaitObservedBrowserEvent(bridge, event => event.action === "input" && event.target?.name === targetName, interact);
}

describe("browser History bridge to canonical event stream", () => {
  it.each(["reconnect", "before first event", "idle second browser", "only idle browser closes"])("retains a contributing connection's gap across %s", async scenario => {
    const h = await harness();
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "memmy-teach-gap-"));
    resources.push(() => fs.rmSync(directory, { recursive: true, force: true }));
    const teaching = await createTeachingBrowserEnhancement(h.bridge).acquire("teach-session", directory, Date.now() - 1000);
    resources.push(() => teaching.release());
    if (scenario !== "before first event") {
      h.emit(h.payload("before-disconnect"));
      await vi.waitFor(async () => expect((await teaching.checkpoint()).streams[0]?.size).toBeGreaterThan(0));
    }

    async function connect(browser: "edge" | "chrome") {
      const socket = new WebSocket(h.socket.url, { origin: `chrome-extension://${MEMMY_BROWSER_EXTENSION_ID}` });
      resources.push(() => socket.terminate());
      await new Promise<void>((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); });
      const ready = nextSocketMessage(socket, message => message.type === "ready");
      socket.send(JSON.stringify({ type: "hello", browser, capabilities: ["browserHistory"] }));
      await ready;
      return socket;
    }
    if (scenario === "only idle browser closes") {
      const idle = await connect("edge");
      const closed = new Promise<void>(resolve => idle.once("close", () => resolve()));
      idle.close();
      await closed;
      expect(await teaching.checkpoint()).toMatchObject({ complete: true, limitations: [] });
      return;
    }
    if (scenario === "idle second browser") await connect("edge");
    const closed = new Promise<void>(resolve => h.socket.once("close", () => resolve()));
    h.socket.close();
    await closed;
    if (scenario !== "idle second browser") {
      const next = await connect("chrome");
      const event = h.payload("after-reconnect");
      next.send(JSON.stringify({ type: "browser_history", ...h.context, actor: "human", generation: event.generation, payload: event }));
      await vi.waitFor(() => expect(fs.readFileSync(path.join(directory, "browser-enhancement.jsonl"), "utf8").trim().split("\n")).toHaveLength(scenario === "reconnect" ? 2 : 1));
    }
    expect(h.bridge.hasBrowserHistoryConnection()).toBe(true);
    await vi.waitFor(async () => expect(await teaching.checkpoint()).toMatchObject({ complete: false,
      limitations: [expect.stringContaining("disconnected during teaching")] }));
  });

  it("routes delayed input through the shipped worker, bridge and Teach file only during a continuous grant", async () => {
    const h = await harness("chrome", { browserCheckpoint: true });
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "memmy-teach-late-"));
    resources.push(() => fs.rmSync(directory, { recursive: true, force: true }));
    let now = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    resources.push(() => { clock.mockRestore(); });
    let dispatch!: (message: any, sender: any, respond: (reply: any) => void) => void;
    const listener = { addListener() {} };
    const tab = { id: 7, windowId: 8, active: true, incognito: false, status: "complete", url: h.context.topUrl };
    const window = { id: 8, focused: true, incognito: false, type: "normal" };
    const chrome = { runtime: { id: "fixture", onMessage: { addListener(fn: typeof dispatch) { dispatch = fn; } } },
      windows: { get: async () => window, getLastFocused: async () => window, onFocusChanged: listener },
      tabs: { get: async () => tab, query: async () => [tab], sendMessage: async (_tab: number, message: any) => message.type === "memmy_history_checkpoint" ? { complete: true } : { active: true },
        onActivated: listener, onUpdated: listener, onRemoved: listener } };
    const sandbox = vm.createContext({ chrome, URL, Date, setTimeout, clearTimeout });
    const script = new URL("../../../../../shell/desktop/extensions/memmy-browser/browser-history-background.js", import.meta.url);
    vm.runInContext(fs.readFileSync(script, "utf8"), sandbox);
    const worker = sandbox.installMemmyBrowserHistoryBackground({ chrome, isConnected: () => true,
      browserName: () => "chrome", isProtected: async () => false, send: h.send });
    const receive = (wire: unknown) => worker.receive(JSON.parse(String(wire)));
    h.socket.on("message", receive);
    resources.push(() => { h.socket.off("message", receive); worker.close(); });
    const sender = { id: "fixture", tab, frameId: 0, documentId: h.context.documentId,
      documentLifecycle: "active", url: tab.url };
    const invoke = (message: any) => new Promise<any>(resolve => dispatch(message, sender, resolve));
    async function renew() {
      const broadcast = nextSocketMessage(h.socket, message => message.type === "browser_history_intent");
      h.connection.refresh(); await broadcast;
      const config = await invoke({ type: "memmy_history_config", ancestorOrigins: [] });
      expect(config.enabled).toBe(true);
      return config.leaseId as string;
    }
    const emit = (leaseId: string, id: string, at: number, capturedAt = at) => invoke({ type: "memmy_history_event", leaseId,
      payload: { ...h.payload(id), action: "input", firstObservedAt: at, observedAt: at, capturedAt } });
    const barrier = async () => {
      const pong = nextSocketMessage(h.socket, message => message.type === "pong");
      h.send({ type: "ping" }); await pong;
    };

    const lease = await renew(), before = now;
    now += 1;
    let finishDesktop!: () => void;
    const desktopFence = new Promise<void>(resolve => { finishDesktop = resolve; });
    const sessions = new PluginEventSessions({ dataRoot: directory, now: () => now,
      permissions: async () => ({ supported: true, accessibility: true, inputMonitoring: true }),
      browserEnhancement: createTeachingBrowserEnhancement(h.bridge),
      source: { acquireEventCapture: async () => ({
        async checkpoint(range) {
          if (range?.through) await desktopFence;
          return { running: true, complete: true, streams: [], limitations: [] };
        }, async release() {},
      }) },
    });
    resources.push(async () => { finishDesktop(); await sessions.close(); });
    const session = await sessions.start("teach-mode", "chat", "Delayed input", true);
    const file = path.join(directory, "teach-mode", "event-sessions", session.id, "browser-enhancement.jsonl");
    const ids = () => fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line).details.eventId);
    const after = ++now;
    async function advanceContinuously(ms: number) {
      for (let left = ms; left > 0; left -= 600) {
        now += Math.min(left, 600);
        expect(await renew()).toBe(lease);
      }
    }
    await advanceContinuously(1800);
    expect(await emit(lease, "before", before)).toEqual({ accepted: true });
    expect(await emit(lease, "after", after)).toEqual({ accepted: true });
    await barrier();
    expect(ids()).toEqual(["after"]);
    expect(h.records()).toHaveLength(0);

    await advanceContinuously(14_400);
    expect(await emit(lease, "over-15s", after)).toEqual({ accepted: true });
    expect(await emit(lease, "fresh", now)).toEqual({ accepted: true });
    await barrier();
    expect(ids()).toEqual(["after", "over-15s", "fresh"]);
    expect(h.records().map(row => row.details.eventId)).toEqual(["fresh"]);

    const beforeBreak = now;
    now += 1800;
    const replacement = await renew();
    expect(replacement).not.toBe(lease);
    expect(await emit(lease, "expired", beforeBreak)).toEqual({ accepted: false });
    expect(await emit(replacement, "regranted", beforeBreak)).toEqual({ accepted: false });
    const beforeStop = ++now;
    const cutoff = ++now;
    const stopped = sessions.stop("teach-mode", "chat", session.id);
    for (let i = 0; i < 3; i++) { now += 600; expect(await renew()).toBe(replacement); }
    expect(await emit(replacement, "stopped", beforeStop)).toEqual({ accepted: true });
    expect(await emit(replacement, "at-cutoff", cutoff, now)).toEqual({ accepted: true });
    expect(await emit(replacement, "outside", cutoff + 1)).toEqual({ accepted: true });
    await barrier();
    const expected = ["after", "over-15s", "fresh", "stopped", "at-cutoff"];
    expect(ids()).toEqual(expected);
    expect(h.records()).toHaveLength(1);
    finishDesktop();
    expect(await stopped).toMatchObject({ state: "ready", eventCount: 5, availability: "available" });
    const final = fs.readFileSync(path.join(path.dirname(file), "events.jsonl"), "utf8").trim()
      .split("\n").map(line => JSON.parse(line).event.details);
    expect(final.map(details => details.eventId)).toEqual(expected);
    expect(final[3].after.text).toEqual(["One row selected"]);
    expect(final[4]).not.toHaveProperty("after");
    expect(final[4].url).toBe(new URL(h.context.topUrl).origin);
  });

  it("uses DOM input times even when callbacks run after consent", async () => {
    const h = await harness();
    const page = await syntheticPage();
    await page.route("**/*", route => route.fulfill({ contentType: "text/html", body: '<input aria-label="Note"><input aria-label="Password" type="password">' }));
    await page.goto(h.context.topUrl);
    const consent = Date.now() - 100;
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "memmy-teach-timing-"));
    resources.push(() => fs.rmSync(directory, { recursive: true, force: true }));
    const teaching = await createTeachingBrowserEnhancement(h.bridge).acquire("timing", directory, consent);
    resources.push(() => teaching.release());
    // Drive both ends of the bridge with the same event timeline, even on a slow runner.
    const hostClock = vi.spyOn(Date, "now");
    resources.push(() => { hostClock.mockRestore(); });
    const fixedTime = async (at: number) => {
      hostClock.mockReturnValue(at);
      await page.evaluate(value => { Date.now = () => value; }, at);
    };
    await fixedTime(consent - 10);
    await page.exposeFunction("__memmyFixturePublish", (encoded: string) => h.emit(JSON.parse(encoded)));
    await page.evaluate(browserHistorySensorScript({ generation: h.bridge.teachingBrowserCaptureIntent().generation!,
      documentId: h.context.documentId, captureText: true, bindingName: "__memmyFixturePublish" }));
    const input = (value: string) => page.getByLabel("Note").fill(value);
    const rows = () => fs.readFileSync(path.join(directory, "browser-enhancement.jsonl"), "utf8")
      .split("\n").filter(Boolean).map(line => JSON.parse(line));
    const before = await awaitObservedBrowserInput(h.bridge, "Note", async () => {
      await input("one"); await fixedTime(consent + 5);
    });
    expect(before.observedAt).toBe(consent - 10);
    expect(rows()).toHaveLength(0);
    await awaitObservedBrowserInput(h.bridge, "Note", async () => {
      await fixedTime(consent); await input("alpha");
      await fixedTime(consent + 10); await input("alpha beta");
      await fixedTime(consent + 50);
    });
    expect(rows()).toHaveLength(1);
    expect(rows()[0].details.action).toBe("input");
    expect(rows()[0].details).toMatchObject({ target: { name: "Note", value: "alpha beta" },
      after: { target: { name: "Note", value: "alpha beta" } } });
    expect(rows()[0].details).not.toHaveProperty("before");
    await awaitObservedBrowserInput(h.bridge, "Note", () => input("four"));
    expect(rows()).toHaveLength(2);
    expect(rows()[1].details.target).toBeDefined();
    await awaitObservedBrowserInput(h.bridge, "Password", async () => {
      await fixedTime(consent - 2); await page.getByLabel("Password").fill("secret-prefix");
      await fixedTime(consent + 5); await page.getByLabel("Password").fill("secret-prefix-and-suffix");
    });
    const password = rows().filter(row => row.details.action === "input" && row.details.target?.name === "Password");
    expect(password).toHaveLength(1);
    expect(password[0].details.target.value).toBe("[REDACTED]");
    expect(JSON.stringify(rows())).not.toContain("secret-prefix");

    const scroll = { ...h.payload("crossing-scroll"), firstObservedAt: consent - 2, observedAt: consent + 1,
      action: "scroll", after: { text: ["visible result"] } };
    h.emit({ ...scroll, eventId: "ends-at-consent", observedAt: consent });
    h.emit(scroll);
    await vi.waitFor(() => expect(rows().at(-1)?.details.eventId).toBe("crossing-scroll"));
    expect(rows().at(-1)?.details.after.text).toEqual(["visible result"]);
    expect(rows().some(row => row.details.eventId === "ends-at-consent")).toBe(false);
    expect((await teaching.checkpoint()).complete).toBe(true);
  });

  it("drains a pending field edit without reading a later value into Teach evidence", async () => {
    const h = await harness("chrome", { browserCheckpoint: true });
    const page = await syntheticPage();
    await page.route("**/*", route => route.fulfill({ contentType: "text/html", body: '<main><input aria-label="Search"></main>' }));
    await page.goto(h.context.topUrl);
    const consent = Date.now(), inputAt = consent + 10;
    let cutoff = Infinity;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "teach-stop-input-"));
    resources.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const intent = nextSocketMessage(h.socket, message => !!message.teachingGeneration);
    const teaching = await createTeachingBrowserEnhancement(h.bridge).acquire("edit", dir, consent, () => cutoff);
    resources.push(() => teaching.release());
    const { generation, teachingGeneration } = await intent;
    await page.clock.install({ time: consent - 10_000 });
    await page.clock.pauseAt(inputAt);
    await page.exposeFunction("__sendHistory", async (message: any) => {
      if (message.type === "memmy_history_config") return { enabled: true, leaseId: "lease", documentId: h.context.documentId,
        generation, captureText: true, expiresAt: inputAt + 1500 };
      const received = nextSocketMessage(h.socket, reply => reply.type === "pong");
      h.emit(message.payload, { teachingGeneration, leaseStartedAt: consent });
      h.send({ type: "ping" }); await received;
      return { accepted: true };
    });
    await page.evaluate(() => {
      const frame = globalThis as any;
      frame.chrome ??= {};
      frame.chrome.runtime = { id: "fixture", sendMessage: frame.__sendHistory,
        onMessage: { addListener(listener: any) { frame.__onHistory = listener; } } };
    });
    for (const file of ["history-sensor.js", "history-content.js"]) {
      const script = new URL("../../../../../shell/desktop/extensions/memmy-browser/" + file, import.meta.url);
      await page.addScriptTag({ content: fs.readFileSync(script, "utf8") });
    }
    await vi.waitFor(async () => expect(await page.evaluate(() => !!(globalThis as any).__memmyBrowserHistorySensor)).toBe(true));
    await page.fill("input", "notebook");
    cutoff = inputAt;
    const request = nextSocketMessage(h.socket, message => message.type === "browser_history_checkpoint");
    const point = teaching.checkpoint({ from: new Date(consent).toISOString(), through: new Date(cutoff).toISOString() });
    const { id } = await request;
    await page.evaluate(() => {
      const frame = globalThis as any;
      frame.document.querySelector("input").value = "post-stop";
      frame.__onHistory({ type: "memmy_history_checkpoint", leaseId: "lease" }, { id: "fixture" },
        (result: any) => { frame.__checkpoint = result; });
    });
    await page.clock.runFor(450);
    await vi.waitFor(async () => expect(await page.evaluate(() => !!(globalThis as any).__checkpoint)).toBe(true));
    h.send({ type: "response", id, ok: true, result: await page.evaluate(() => (globalThis as any).__checkpoint.complete) });
    expect((await point).complete).toBe(true);
    const contents = fs.readFileSync(path.join(dir, "browser-enhancement.jsonl"), "utf8");
    const inputs = contents.trim().split("\n").map(line => JSON.parse(line).details).filter(details => details.action === "input");
    expect(inputs).toHaveLength(1);
    expect(inputs[0].target).toMatchObject({ name: "Search", value: "notebook" });
    expect(inputs[0]).not.toHaveProperty("after");
    expect(contents).not.toContain("post-stop");
    expect(h.records().find(row => row.details.action === "input")?.details.target.value).toBe("post-stop");
  });

  it.each(["missing operation time", "delayed without lease evidence"])("reports %s from an older sensor and keeps its History event", async scenario => {
    const h = await harness();
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "memmy-teach-legacy-"));
    resources.push(() => fs.rmSync(directory, { recursive: true, force: true }));
    const teaching = await createTeachingBrowserEnhancement(h.bridge).acquire("legacy", directory, Date.now() - 5000);
    resources.push(() => teaching.release());
    const observedAt = Date.now() - 1800;
    h.emit(scenario === "missing operation time" ? { ...h.payload("legacy"), firstObservedAt: undefined }
      : { ...h.payload("legacy"), firstObservedAt: observedAt, observedAt });
    await vi.waitFor(() => expect(h.records()).toHaveLength(1));
    expect(await teaching.checkpoint()).toMatchObject({ complete: false, streams: [{ size: 0 }],
      limitations: [expect.stringContaining("timing could not be verified")] });
  });

  it("sends an excluded page only to the optional Teach stream while History remains filtered", async () => {
    const h = await harness();
    const settings = JSON.parse(fs.readFileSync(h.settingsFile, "utf8"));
    settings.observation.rules.push({ scope: "url", urlDomain: "history-fixture.test", behavior: "do_not_observe" });
    fs.writeFileSync(h.settingsFile, JSON.stringify(settings));
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "memmy-teach-browser-"));
    resources.push(() => fs.rmSync(directory, { recursive: true, force: true }));
    const teaching = await createTeachingBrowserEnhancement(h.bridge).acquire("teach-session", directory, Date.now() - 1000);
    resources.push(() => teaching.release());
    const generation = h.bridge.teachingBrowserCaptureIntent().generation;
    h.send({ type: "browser_history_config_request", id: "teaching-page", ...h.context });
    await vi.waitFor(() => expect(h.messages.find(message => message.id === "teaching-page")?.enabled).toBe(true));
    h.emit({ ...h.payload("before-consent"), observedAt: Date.now() - 5000, generation });
    h.emit({ ...h.payload("teaching-only"), generation });
    await vi.waitFor(async () => expect((await teaching.checkpoint()).streams[0]?.size).toBeGreaterThan(0));
    expect(h.records()).toHaveLength(0);
    const event = JSON.parse(fs.readFileSync(path.join(directory, "browser-enhancement.jsonl"), "utf8").trim());
    expect(event).toMatchObject({ recordType: "human_event", eventType: "browser_action", details: { source: "browser_history" } });
  });
  it("keeps Teach browser enrichment available when History is paused", async () => {
    const h = await harness();
    await h.service.pauseObservation();
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "memmy-teach-browser-paused-"));
    resources.push(() => fs.rmSync(directory, { recursive: true, force: true }));
    const teaching = await createTeachingBrowserEnhancement(h.bridge).acquire("teach-paused", directory, Date.now() - 1000);
    resources.push(() => teaching.release());
    const generation = h.bridge.teachingBrowserCaptureIntent().generation;
    expect(generation).toMatch(/^teach:/);
    h.send({ type: "browser_history_config_request", id: "teaching-paused", ...h.context });
    await vi.waitFor(() => expect(h.messages.find(message => message.id === "teaching-paused")?.enabled).toBe(true));
    h.emit({ ...h.payload("teaching-while-paused"), generation });
    await vi.waitFor(async () => expect((await teaching.checkpoint()).streams[0]?.size).toBeGreaterThan(0));
    expect(h.records()).toHaveLength(0);
  });
  it.each(["chrome", "edge"] as const)("records %s semantics without an Agent claim and rejects revoked/private/protected capture", async browser => {
    const h = await harness(browser);
    expect(h.bridge.listClaims()).toEqual([]);
    h.send({ type: "browser_history_config_request", id: "request-1", ...h.context });
    await vi.waitFor(() => expect(h.messages.find(message => message.id === "request-1")?.enabled).toBe(true));
    const event = h.payload("event-1"); h.emit(event);
    await vi.waitFor(() => expect(h.records()).toHaveLength(1));
    expect(h.records()[0].details).toMatchObject({ source: "browser_history", actor: "unknown", before: { target: { checked: false } },
      after: { target: { checked: true } } });
    h.emit(event); await h.settle(); expect(h.records()).toHaveLength(1);
    for (const extra of [{ privateBrowsing: true }, { privateBrowsing: null }, { protected: true }, { browser: browser === "chrome" ? "edge" : "chrome" }]) {
      h.emit(h.payload("forbidden-" + Math.random()), extra);
    }
    await h.settle(); expect(h.records()).toHaveLength(1);
    await h.service.pauseObservation(); h.emit(event); await h.settle(); expect(h.records()).toHaveLength(1);
    h.resumeObservation(); h.emit({ ...event, eventId: "late-event" }); await h.settle(); expect(h.records()).toHaveLength(1);
    const settings = JSON.parse(fs.readFileSync(h.settingsFile, "utf8"));
    settings.observation.rules.push({ scope: "url", urlDomain: "history-fixture.test", behavior: "do_not_observe" });
    fs.writeFileSync(h.settingsFile, JSON.stringify(settings));
    h.emit(h.payload("excluded-event")); await h.settle(); expect(h.records()).toHaveLength(1);
  });

  it("keeps frames nested inside an excluded site's iframe, and subframes without ancestry, out of History", async () => {
    const h = await harness();
    const settings = JSON.parse(fs.readFileSync(h.settingsFile, "utf8"));
    settings.observation.rules.push({ scope: "url", urlDomain: "bank.test", behavior: "do_not_observe" });
    fs.writeFileSync(h.settingsFile, JSON.stringify(settings));
    const top = new URL(h.context.topUrl).origin;
    const frame = (documentId: string, extra: Record<string, unknown> = {}) => ({ frameId: 4, documentId, frameUrl: "https://widget.test/embed", ...extra });
    const refused = [frame("inside-excluded", { ancestorOrigins: ["https://bank.test", top] }), frame("old-extension"),
      frame("unrooted", { ancestorOrigins: ["https://shop.test"] }), frame("opaque", { ancestorOrigins: ["null", top] }),
      { documentId: "top-with-ancestors", ancestorOrigins: [top] }];
    const allowed = frame("allowed-nested", { ancestorOrigins: ["https://shop.test", top] });
    for (const [index, fields] of [...refused, allowed].entries()) {
      h.send({ type: "browser_history_config_request", id: `nested-${index}`, ...h.context, ...fields });
      h.emit({ ...h.payload(`nested-event-${index}`), documentId: fields.documentId }, fields);
    }
    const replies = () => h.messages.filter(message => message.type === "browser_history_config").map(message => message.enabled);
    await vi.waitFor(() => expect(replies()).toHaveLength(refused.length + 1));
    expect(replies()).toEqual([...refused.map(() => false), true]);
    await vi.waitFor(() => expect(h.records()).toHaveLength(1));
    await h.settle(); expect(h.records()).toHaveLength(1);
    expect(h.records()[0].details).toMatchObject({ eventId: `nested-event-${refused.length}`, documentId: "allowed-nested",
      frameUrl: "https://widget.test/embed" });
  });

  it("accepts actor=agent only for the same connection/tab's dispatched input command", async () => {
    const h = await harness();
    h.emit(h.payload("forged-actor"), { actorEvidence: { kind: "memmy_command", commandId: "nonexistent" } });
    await vi.waitFor(() => expect(h.records()).toHaveLength(1));
    expect(h.records()[0].details.actor).toBe("unknown");
    h.send({ type: "claim", browser: "chrome", tabId: 7, title: "Fixture", url: h.context.topUrl });
    await vi.waitFor(() => expect(h.bridge.listClaims()).toHaveLength(1));
    const work = h.bridge.command({ connectionId: h.connectionId, tabId: 7 }, "playwrightCdp", { method: "Input.dispatchMouseEvent" });
    await vi.waitFor(() => expect(h.messages.some(message => message.type === "command")).toBe(true));
    const command = h.messages.find(message => message.type === "command");
    h.emit(h.payload("agent-input"), { actorEvidence: { kind: "memmy_command", commandId: command.id } });
    h.send({ type: "response", id: command.id, ok: true, result: {} }); await work;
    await vi.waitFor(() => expect(h.records()).toHaveLength(2));
    expect(h.records()[1].details).toMatchObject({ actor: "agent", commandId: command.id });
    h.emit(h.payload("wrong-tab"), { tabId: 9, actorEvidence: { kind: "memmy_command", commandId: command.id } });
    await vi.waitFor(() => expect(h.records()).toHaveLength(3));
    expect(h.records()[2].details.actor).toBe("unknown");
  });

  it.each(["failed", "cancelled"] as const)("does not attribute a subsequent manual event to a %s input command", async outcome => {
    const h = await harness();
    h.send({ type: "claim", browser: "chrome", tabId: 7, title: "Fixture", url: h.context.topUrl });
    await vi.waitFor(() => expect(h.bridge.listClaims()).toHaveLength(1));
    const controller = new AbortController();
    const work = h.bridge.command({ connectionId: h.connectionId, tabId: 7 }, "playwrightCdp",
      { method: "Input.dispatchMouseEvent" }, controller.signal);
    const rejected = expect(work).rejects.toThrow(outcome === "failed" ? /input failed/ : /cancelled/);
    await vi.waitFor(() => expect(h.messages.some(message => message.type === "command")).toBe(true));
    const command = h.messages.find(message => message.type === "command");
    if (outcome === "failed") h.send({ type: "response", id: command.id, ok: false, error: "input failed" });
    else controller.abort();
    await rejected;
    h.emit(h.payload("manual-after-rejected-input"), { actorEvidence: { kind: "memmy_command", commandId: command.id } });
    await vi.waitFor(() => expect(h.records()).toHaveLength(1));
    expect(h.records()[0].details.actor).toBe("unknown");
  });

  it("records a held key once, ignores pages scrolling themselves, bounds text and masks card numbers", async () => {
    const h = await harness("chrome", { startBeforeBoundaryMs: 3_000 });
    const initialGeneration = h.service.getBrowserCaptureIntent().generation;
    const page = await syntheticPage();
    await page.route("**/*", route => route.fulfill({ contentType: "text/html", body: `<main id="feed" style="height:120px;overflow:auto">
      <div style="height:4000px">Live feed</div></main><section id="article">${"Long article text. ".repeat(50_000)}</section>
      <input id="note" aria-label="Note"><label>Card number<input name="cardNumber"></label>
      <p role="status">Paid with 4111 1111 1111 1111</p>` }));
    await page.goto(h.context.topUrl);
    let completeArticleClick!: () => void;
    const articleClickCompleted = new Promise<void>(resolve => { completeArticleClick = resolve; });
    let publicationActive = true;
    resources.push(() => { publicationActive = false; completeArticleClick(); });
    await page.exposeFunction("__memmyFixturePublish", async (encoded: string) => {
      const event = JSON.parse(encoded);
      if (event.action === "click" && event.phase === "observed") {
        // Start the transport delay after click completion, so late click resolution
        // cannot let the old one-second polling wait accidentally pass.
        await articleClickCompleted;
        await new Promise(resolve => setTimeout(resolve, 1_100));
      }
      if (publicationActive) h.emit(event);
    });
    await page.evaluate(browserHistorySensorScript({ generation: h.service.getBrowserCaptureIntent().generation!,
      documentId: h.context.documentId, captureText: true, bindingName: "__memmyFixturePublish" }));
    await page.evaluate("document.querySelector('#feed').scrollTop = 600");
    await new Promise(resolve => setTimeout(resolve, 800));
    expect(h.records().filter(event => event.details.action === "scroll")).toHaveLength(0);
    await page.focus("#note");
    for (let index = 0; index < 8; index++) await page.keyboard.down("ArrowDown");
    await page.keyboard.up("ArrowDown");
    await vi.waitFor(() => expect(h.records().some(event => event.details.key === "ArrowDown")).toBe(true));
    await new Promise(resolve => setTimeout(resolve, 400));
    expect(h.records().filter(event => event.details.key === "ArrowDown")).toHaveLength(1);
    const observedArticle = await awaitObservedBrowserEvent(h.bridge, event => event.action === "click"
      && event.target?.tag === "section" && event.documentId === h.context.documentId,
      () => page.click("#article", { position: { x: 4, y: 4 } }).finally(completeArticleClick));
    const article = h.records().find(event => event.details.eventId === observedArticle.eventId);
    expect(article?.details).toMatchObject({ action: "click", phase: "observed", documentId: h.context.documentId,
      target: { tag: "section" } });
    expect(article.details.target.name.length).toBeLessThanOrEqual(200);
    await awaitObservedBrowserInput(h.bridge, "Card number", () => page.fill("input[name=cardNumber]", "4111 1111 1111 1111"));
    expect(h.records().some(event => event.details.action === "input")).toBe(true);
    expect(JSON.stringify(h.records())).not.toContain("4111 1111 1111 1111");
    expect(h.service.getBrowserCaptureIntent().generation).toBe(initialGeneration);
  }, 20_000);

  it("keeps the authorized sensor across a real segment rotation and writes each event once", async () => {
    let h!: Awaited<ReturnType<typeof harness>>;
    let releaseOldEvent!: () => void, oldPublished!: () => void;
    let receiveOldEvent!: (capture: { event: BrowserSemanticHistoryEvent; enabled: boolean; generation: string | null }) => void;
    const release = new Promise<void>(resolve => { releaseOldEvent = resolve; });
    const published = new Promise<void>(resolve => { oldPublished = resolve; });
    const observedOldEvent = new Promise<{ event: BrowserSemanticHistoryEvent; enabled: boolean; generation: string | null }>(resolve => { receiveOldEvent = resolve; });
    let publicationActive = true;
    const closePublication = () => { publicationActive = false; releaseOldEvent(); };
    resources.push(closePublication);
    const browserResourceIndex = resources.length;
    const page = await syntheticPage();
    const closeBrowser = resources[browserResourceIndex];
    const orderBrowserCleanup = () => {
      // These also remain registered when cold setup or harness creation throws.
      for (const cleanup of [closeBrowser, closePublication]) {
        const index = resources.indexOf(cleanup);
        if (index >= 0) resources.splice(index, 1);
        resources.push(cleanup);
      }
    };
    orderBrowserCleanup();
    await page.route("**/*", route => route.fulfill({ contentType: "text/html", body: '<button id="rotate">Rotate fixture</button>' }));
    await page.goto("https://history-fixture.test/form");
    await page.exposeFunction("__memmyFixturePublish", async (encoded: string) => {
      const event = JSON.parse(encoded) as BrowserSemanticHistoryEvent;
      if (event.generation === initialGeneration && event.action === "click" && event.phase === "observed") {
        const current = h.service.getBrowserCaptureIntent();
        receiveOldEvent({ event, enabled: current.enabled, generation: current.generation });
        await release;
        if (publicationActive) h.emit(event);
        oldPublished();
      } else if (publicationActive) h.emit(event);
    });
    // Set up the browser before starting capture. Trigger rotation after the first attempt reaches disk.
    try { h = await harness("chrome", { continuousRecorder: true, startBeforeBoundaryMs: 3_000 }); }
    finally { orderBrowserCleanup(); }
    const initialGeneration = h.service.getBrowserCaptureIntent().generation!;
    await page.evaluate(browserHistorySensorScript({ generation: initialGeneration,
      documentId: h.context.documentId, captureText: true, bindingName: "__memmyFixturePublish" }));
    await page.click("#rotate");
    const captured = await observedOldEvent;
    expect(captured.enabled).toBe(true);
    expect(captured.generation).toBe(initialGeneration);
    const delayed = captured.event;
    expect(delayed.interactionId).toEqual(expect.any(String));
    const interactionIn = (segment: string) => h.recordsInSegment(segment)
      .filter(row => row.details?.interactionId === delayed.interactionId).map(row => row.details);
    const [attempt] = await vi.waitFor(() => {
      const rows = interactionIn(h.initialSegmentId);
      expect(rows.map(row => row.phase)).toEqual(["attempt"]);
      return rows;
    });
    expect(attempt.eventId).not.toBe(delayed.eventId);
    const pidsIn = (segment: string) => h.recordsInSegment(segment).flatMap(row => row.fixtureRecorderPid ?? []);
    await vi.waitFor(() => expect(pidsIn(h.initialSegmentId)).toEqual([expect.any(Number)]));
    h.rotateSegment();
    const nextSegmentId = await vi.waitFor(() => {
      const id = h.service.snapshot().observation.segmentId;
      expect(id).toBeTruthy();
      expect(id).not.toBe(h.initialSegmentId);
      expect(h.service.getBrowserCaptureIntent().enabled).toBe(true);
      return id!;
    }, { timeout: 8_000 });
    h.clearRotationTimer();
    const currentIntent = h.service.getBrowserCaptureIntent();
    expect(currentIntent.enabled).toBe(true);
    expect(currentIntent.generation).toBe(initialGeneration);
    expect(delayed).toMatchObject({ generation: initialGeneration, documentId: h.context.documentId,
      action: "click", phase: "observed", target: { tag: "button" } });
    expect(Date.now() - delayed.observedAt).toBeLessThan(15_000);
    expect(delayed.observedAt).toBeLessThanOrEqual(Date.now() + 1_000);
    const checkedAfterOldEvent = nextSocketMessage(h.socket, message => message.type === "browser_history_config" && message.id === "after-rotated-event");
    releaseOldEvent();
    await published;
    // WebSocket ordering makes this reply a barrier after the unchanged old payload was processed.
    h.send({ type: "browser_history_config_request", id: "after-rotated-event", ...h.context });
    expect(await checkedAfterOldEvent).toMatchObject({ enabled: true, generation: currentIntent.generation });
    expect(pidsIn(nextSegmentId)).toEqual(pidsIn(h.initialSegmentId));
    expect(interactionIn(h.initialSegmentId)).toEqual([attempt]);
    expect(interactionIn(nextSegmentId)).toEqual([expect.objectContaining({ eventId: delayed.eventId, phase: "observed" })]);
    const fresh = await awaitObservedBrowserEvent(h.bridge, event => event.action === "click" && event.target?.tag === "button"
      && event.generation === initialGeneration && event.documentId === h.context.documentId, () => page.click("#rotate"));
    expect(h.recordsInSegment(h.initialSegmentId).some(event => event.details?.eventId === fresh.eventId)).toBe(false);
    const freshRecords = h.recordsInSegment(nextSegmentId).filter(event => event.details?.eventId === fresh.eventId);
    expect(freshRecords).toHaveLength(1);
    expect(freshRecords[0].details)
      .toMatchObject({ eventId: fresh.eventId, documentId: h.context.documentId, action: "click", phase: "observed", target: { tag: "button" } });
  }, 20_000);

  it("restarts a legacy recorder at the segment boundary", async () => {
    const h = await harness("chrome", { continuousRecorder: false, startBeforeBoundaryMs: 3_000 });
    const pidIn = (segment: string) => h.recordsInSegment(segment).find(row => row.fixtureRecorderPid)?.fixtureRecorderPid;
    const original = await vi.waitFor(() => {
      const pid = pidIn(h.initialSegmentId);
      expect(pid).toEqual(expect.any(Number));
      return pid;
    });
    h.rotateSegment();
    await vi.waitFor(() => {
      const id = h.service.snapshot().observation.segmentId!;
      expect(id).not.toBe(h.initialSegmentId);
      const replacement = pidIn(id);
      expect(replacement).toEqual(expect.any(Number));
      expect(replacement).not.toBe(original);
    });
  });

  it("captures actual checkbox/input transitions from a synthetic headless Chromium page without an Agent session", async () => {
    const h = await harness();
    const page = await syntheticPage();
    await page.route("**/*", route => route.fulfill({ contentType: "text/html", body: `<form><label>Selected row<input type="checkbox"></label>
      <label>Company<input placeholder="Company"></label><p role="status">No rows selected</p>
      <p hidden>hidden-business-secret</p><script type="application/json">{"token":"script-only-secret"}</script>
      <style>.secret-example {content:'style-only-secret'}</style>
      <input type="password" value="never-raw-password"><input autocomplete="one-time-code" value="123456"></form>
      <script>document.querySelector('input[type=checkbox]').addEventListener('change',e=>document.querySelector('[role=status]').textContent=e.target.checked?'One row selected':'No rows selected')</script>` }));
    await page.goto(h.context.topUrl);
    await page.exposeFunction("__memmyFixturePublish", (encoded: string) => h.emit(JSON.parse(encoded)));
    await page.evaluate(browserHistorySensorScript({ generation: h.service.getBrowserCaptureIntent().generation!,
      documentId: h.context.documentId, captureText: true, bindingName: "__memmyFixturePublish" }));
    await page.getByRole("checkbox").check();
    await vi.waitFor(() => expect(h.records().some(event => event.details.target?.checked === true)).toBe(true));
    const checked = h.records().find(event => event.details.target?.checked === true);
    expect(h.records().filter(event => event.details.target?.role === "checkbox" && event.details.phase === "observed")).toHaveLength(1);
    expect(checked.details.action).toBe("change");
    expect(checked.details.before.target.checked).toBe(false);
    expect(checked.details.after.target.checked).toBe(true);
    expect(checked.details.after.text).toContain("One row selected");
    const checkboxAttempt = h.records().find(event => event.details.phase === "attempt" && event.details.target?.role === "checkbox");
    expect(checkboxAttempt.details.interactionId).toBe(checked.details.interactionId);
    expect(reusableHumanActions(h.records()).filter(step => step.includes("checkbox"))).toHaveLength(1);
    await awaitObservedBrowserInput(h.bridge, "Company", () => page.getByPlaceholder("Company").fill("Fixture Company"));
    expect(h.records().some(event => event.details.action === "input")).toBe(true);
    expect(h.records().find(event => event.details.action === "input").details.after.target.value).toBe("Fixture Company");
    const evidence = JSON.stringify(h.records());
    for (const secret of ["hidden-business-secret", "script-only-secret", "style-only-secret", "never-raw-password", "123456"]) expect(evidence).not.toContain(secret);
    expect(h.bridge.listClaims()).toEqual([]);
    await h.service.pauseObservation();
    const count = h.records().length; await page.getByRole("checkbox").uncheck();
    await new Promise(resolve => setTimeout(resolve, 250)); expect(h.records()).toHaveLength(count);
  }, 15_000);

  it("retains pre-navigation attempts and new document context for real link and form navigation", async () => {
    const h = await harness(), page = await syntheticPage();
    await page.route("**/*", route => {
      const pathname = new URL(route.request().url()).pathname;
      return route.fulfill({ contentType: "text/html", body: pathname === "/form"
        ? '<title>Start</title><main><a href="/next?token=do-not-retain">Next page</a></main>'
        : pathname === "/next" ? '<title>Form</title><form action="/submitted" method="get"><input name="query" value="fixture"><button type="submit">Submit form</button></form>'
          : '<title>Result</title><main>Submitted fixture</main>' });
    });
    await page.exposeFunction("__memmyFixturePublish", (encoded: string) => h.emit(JSON.parse(encoded)));
    await page.goto(h.context.topUrl);
    const authorizeCurrentDocument = async (documentId: string) => {
      h.context.documentId = documentId; h.context.topUrl = page.url(); h.context.frameUrl = page.url();
      await page.evaluate(browserHistorySensorScript({ generation: h.service.getBrowserCaptureIntent().generation ?? "disabled-recording",
        documentId, captureText: true, bindingName: "__memmyFixturePublish" }));
    };
    const pointerActivate = async (role: "link" | "button", name: string) => {
      const bounds = await page.getByRole(role, { name }).boundingBox();
      if (!bounds) throw new Error("Fixture target is not visible");
      await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
      await page.mouse.down();
      // A normal short pointer hold, without changing or delaying the fixture's navigation handlers.
      await new Promise(resolve => setTimeout(resolve, 80));
      await page.mouse.up();
    };
    await authorizeCurrentDocument("link-document");
    await pointerActivate("link", "Next page"); await page.waitForURL("**/next?token=do-not-retain");
    await authorizeCurrentDocument("form-document");
    await pointerActivate("button", "Submit form"); await page.waitForURL("**/submitted?query=fixture");
    await authorizeCurrentDocument("result-document");
    await vi.waitFor(() => expect(h.records().filter(event => event.details.phase === "context")).toHaveLength(3));
    const attempts = h.records().filter(event => event.details.phase === "attempt");
    expect(attempts).toHaveLength(2);
    expect(attempts.map(event => event.details)).toEqual(expect.arrayContaining([
      expect.objectContaining({ action: "click", documentId: "link-document", before: expect.objectContaining({ url: "https://history-fixture.test/form" }), target: expect.objectContaining({ role: "link", name: "Next page" }) }),
      expect.objectContaining({ action: "click", documentId: "form-document", before: expect.objectContaining({ url: "https://history-fixture.test/next" }), target: expect.objectContaining({ role: "button", name: "Submit form" }) }),
    ]));
    for (const attempt of attempts) expect(attempt.details).not.toHaveProperty("after");
    expect(h.records().filter(event => event.details.phase === "context").map(event => event.details.after.url))
      .toEqual(["https://history-fixture.test/form", "https://history-fixture.test/next", "https://history-fixture.test/submitted"]);
    expect(h.records().every(event => event.details.actor === "unknown")).toBe(true);
    expect(h.records().filter(event => event.details.phase === "observed")).toHaveLength(0);
    expect(reusableHumanActions(h.records())).toHaveLength(2);
    expect(reusableHumanActions(h.records()).every(step => step.includes("attempt, outcome unconfirmed"))).toBe(true);
    expect(JSON.stringify(h.records())).not.toContain("do-not-retain");
    expect(h.bridge.listClaims()).toEqual([]);
    await h.service.pauseObservation();
    const count = h.records().length;
    await authorizeCurrentDocument("paused-document"); await h.settle();
    expect(h.records()).toHaveLength(count);
    h.resumeObservation();
    const settings = JSON.parse(fs.readFileSync(h.settingsFile, "utf8"));
    settings.observation.rules.push({ scope: "url", urlDomain: "history-fixture.test", behavior: "do_not_observe" });
    fs.writeFileSync(h.settingsFile, JSON.stringify(settings));
    await authorizeCurrentDocument("excluded-document"); await h.settle();
    expect(h.records()).toHaveLength(count);
  }, 15_000);
});
