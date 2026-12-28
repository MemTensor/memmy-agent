import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SideDiveBackend } from "@memmy/backend";
import { SIDE_DIVE_SETUP_IPC } from "@memmy/desktop-interface";
import { MemmySideDive, waitForSession } from "../../src/main/side-dive-memmy/service.js";

const fixtures = vi.hoisted(() => ({
  handlers: new Map<string, (sender: unknown, value?: unknown) => any>(),
  run: vi.fn(),
  login: vi.fn(),
  connection: vi.fn(),
  trusted: {},
  hostSync: vi.fn(),
  hostOptions: vi.fn(),
  runtimePermissions: vi.fn(),
  captureStatus: undefined as "verified" | "unavailable" | undefined,
  packaged: false,
}));
vi.mock("electron", () => ({
  app: { get isPackaged() { return fixtures.packaged; } },
  safeStorage: {},
  ipcMain: {
    handle: (name: string, fn: (sender: unknown, value?: unknown) => unknown) =>
      fixtures.handlers.set(name, fn),
    removeHandler: (name: string) => fixtures.handlers.delete(name),
  },
}));
vi.mock("../../src/main/side-dive/host.js", () => ({
  SideDiveHost: class {
    constructor(options: unknown) { fixtures.hostOptions(options); }
    sync = fixtures.hostSync;
    runtimePermissions = fixtures.runtimePermissions;
    get captureStatus() { return fixtures.captureStatus; }
    dispose() {}
  },
}));
vi.mock("../../src/main/side-dive/native-peer.js", () => ({
  NativePeer: class {
    async offer() { return "offer"; }
    async answer() {}
    async poll() {
      return { failed: false, messages: [JSON.stringify({ type: "session.created", session: { id: "test" } })] };
    }
    close() {}
  },
}));
vi.mock("../../src/main/side-dive-memmy/codex.js", () => ({
  readCodex: fixtures.login,
  negotiate: fixtures.connection,
  codexConnection: vi.fn(),
}));
vi.mock("../../src/main/memmy-screen-permission.js", async (original) => ({
  ...(await original<typeof import("../../src/main/memmy-screen-permission.js")>()),
  runHelperCommand: fixtures.run,
}));

const account = {
  accountId: "qa",
  credential: "dummy-cloud",
  apiBase: "https://chat.invalid",
  asrUrl: "wss://asr.invalid",
  region: "cn",
};
const omni = { source: "omni", model: { key: "dummy-omni", model: "voice-test", url: "wss://omni.invalid" } };
const cloud = { source: "cloud" };
function send(name: keyof typeof SIDE_DIVE_SETUP_IPC, input?: unknown, sender = fixtures.trusted) {
  return fixtures.handlers.get(SIDE_DIVE_SETUP_IPC[name])!(sender, input);
}
function setGrants(screenRecording = true, accessibility = true) {
  fixtures.run.mockResolvedValue({
    stdout: JSON.stringify({ screenRecording, accessibility, allApplications: accessibility, postEventAccess: accessibility, inputMonitoring: false }),
  });
}

describe("Mac SideDive setup and restoration", () => {
  let path: string;
  let host: MemmySideDive;
  let signedIn: ReturnType<SideDiveBackend["account"]>;
  let microphone: string;
  function start(binary: string | null = "/dev/null", memory?: SideDiveBackend["memory"]) {
    return new MemmySideDive({
      userData: path,
      binary,
      backend: { account: () => signedIn, byokSpeech: async () => null, memory },
      trusted: (sender) => sender === fixtures.trusted,
      language: () => "zh",
      microphone: () => microphone,
      hostWindow: () => undefined,
    });
  }
  beforeEach(() => {
    vi.clearAllMocks();
    path = mkdtempSync(join(tmpdir(), "memmy-setup-"));
    vi.stubEnv("MEMMY_DEV_PROFILE_DIR", path);
    vi.stubEnv("MEMMY_SIDE_DIVE_LOCAL", "1");
    microphone = "granted";
    signedIn = null;
    setGrants();
    host = start();
  });
  afterEach(() => {
    host.dispose();
    fixtures.packaged = false;
    fixtures.captureStatus = undefined;
    fixtures.runtimePermissions.mockReset();
    expect(fixtures.handlers.size).toBe(0);
    vi.unstubAllEnvs();
    rmSync(path, { recursive: true, force: true });
  });
  it.each(["package", "dev-start", "local"])("checks the direct screen reader on %s without a separate launcher", async mode => {
    const binary = join(path, mode === "local" ? "Memmy Computer Use (Dev).app" : "Memmy Computer Use.app", "Contents/MacOS/MemmyComputerUse");
    host.dispose();
    fixtures.packaged = mode === "package";
    vi.stubEnv("MEMMY_SIDE_DIVE_LOCAL", mode === "local" ? "1" : "0");
    host = start(binary);
    expect(fixtures.hostOptions.mock.lastCall?.[0]).toMatchObject({ binary });
    expect(fixtures.hostOptions.mock.lastCall?.[0]).not.toHaveProperty("watchLauncher");
    expect(await send("permissions")).toMatchObject({ screenRecording: "granted" });
    expect(fixtures.run).toHaveBeenCalledExactlyOnceWith(binary, ["side-dive-permissions"]);
  });
  it("never accepts a stale green status when the live reader refuses or does not reply", async () => {
    fixtures.runtimePermissions.mockResolvedValueOnce({ accessibility: true, screenRecording: false, postEventAccess: true })
      .mockResolvedValueOnce(undefined);
    expect(await send("permissions")).toMatchObject({ screenRecording: "required", accessibility: "granted" });
    expect(await send("permissions")).toMatchObject({ screenRecording: "unknown", helperAvailable: false });
    expect(fixtures.run).not.toHaveBeenCalled();
  });
  it("distinguishes a failed frame from a revoked grant, then clears it after recovery", async () => {
    expect(await send("permissions")).not.toHaveProperty("captureStatus");
    fixtures.captureStatus = "unavailable";
    expect(await send("permissions")).toMatchObject({ screenRecording: "granted", captureStatus: "unavailable" });
    setGrants(false);
    expect(await send("permissions")).not.toHaveProperty("captureStatus");
    setGrants();
    fixtures.captureStatus = "verified";
    expect(await send("permissions")).toMatchObject({ screenRecording: "granted", captureStatus: "verified" });
  });
  it("does not use a partial permissions reply or report a verified desktop from it", async () => {
    fixtures.captureStatus = "verified";
    fixtures.run.mockResolvedValue({ stdout: JSON.stringify({ screenRecording: true }) });
    const result = await send("permissions");
    expect(result).toMatchObject({ screenRecording: "unknown", accessibility: "unknown", helperAvailable: false });
    expect(result).not.toHaveProperty("captureStatus");
  });
  it.each([true, false])("never preloads general preferences on Codex restore or setup (local=%s)", async local => {
    host.dispose();
    vi.stubEnv("MEMMY_SIDE_DIVE_LOCAL", local ? "1" : "");
    mkdirSync(join(path, "side-dive"), { recursive: true });
    writeFileSync(join(path, "side-dive", "connection.json"),
      JSON.stringify({ source: "codex", profile: "a".repeat(64), ready: true }));
    const search = vi.fn(() => new Promise<string[]>(() => {}));
    const indexStatus = vi.fn(async () => ({ state: "building" as const, percent: 64 }));
    const lifetime = new AbortController().signal;
    const realtime = { lifetime, recall: vi.fn(), prepare: vi.fn() };
    const add = vi.fn();
    host = start("/dev/null", { lifetime, search, add, indexStatus, realtime });
    await host.restore();
    expect(() => send("indexStatus", undefined, {})).toThrow("unavailable");
    expect(await send("indexStatus")).toEqual({ state: "building", percent: 64 });
    expect(indexStatus).toHaveBeenCalledOnce();
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(search).not.toHaveBeenCalled();
    expect(await send("setup")).toMatchObject({ ready: true });
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(search).not.toHaveBeenCalled();
    const options = fixtures.hostOptions.mock.lastCall![0];
    expect(options.memory()).toBeUndefined();
    expect(options.realtimeMemory()).toBe(realtime);
    expect(realtime.prepare).not.toHaveBeenCalled();
    expect(add).not.toHaveBeenCalled();
    expect(fixtures.login).not.toHaveBeenCalled();
    // A saved preference normally starts a background search. Codex only writes it.
    add.mockResolvedValueOnce(true);
    options.nativeWriteback().complete("history:1", "以后使用中文");
    await new Promise<void>(resolve => setImmediate(resolve));
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(add).toHaveBeenCalledExactlyOnceWith("history:1", "以后使用中文", false, expect.any(AbortSignal));
    expect(search).not.toHaveBeenCalled();
    expect(realtime.recall).not.toHaveBeenCalled();
  });
  it("isolates the Codex port from general memory through activation and live model changes", async () => {
    host.dispose();
    signedIn = account;
    const lifetime = new AbortController().signal;
    const realtime = { lifetime, recall: vi.fn(), prepare: vi.fn() };
    const search = vi.fn(async () => ["preference"]);
    const add = vi.fn();
    host = start("/dev/null", { lifetime, search, add, realtime });
    const options = fixtures.hostOptions.mock.lastCall![0];
    const byok = { source: "openai", model: { model: "demo", url: "https://chat.invalid", key: "dummy" },
      speech: { model: "speech", url: "wss://asr.invalid", key: "dummy" } };
    const profile = "a".repeat(64);
    const chooseCodex = async () => {
      fixtures.login.mockResolvedValueOnce({ profile });
      fixtures.connection.mockResolvedValueOnce({ profile, answer: "ok" });
      expect(await send("select", { source: "codex" })).toEqual({ ok: true });
    };
    await chooseCodex();
    expect(options.realtimeMemory()).toBeUndefined();
    expect(options.nativeWriteback()).toBeUndefined();
    expect(await send("activate")).toEqual({ ok: true });
    expect(options.realtimeMemory()).toBe(realtime);
    expect(options.memory()).toBeUndefined();
    for (const selection of [omni, cloud, byok]) {
      const previous = options.nativeWriteback();
      expect(previous).toBeDefined();
      search.mockClear();
      expect(await send("select", selection)).toEqual({ ok: true });
      expect(await send("activate")).toEqual({ ok: true });
      expect(await send("setup")).toMatchObject({ ready: true, source: selection.source });
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(options.memory()).toBeDefined();
      expect(options.realtimeMemory()).toBeUndefined();
      expect(options.nativeWriteback()).toBeUndefined();
      previous.complete("old:1", "late completion");
      expect(search).toHaveBeenCalledExactlyOnceWith(undefined, expect.any(AbortSignal));
      expect(await send("indexStatus")).toBeUndefined();
      await chooseCodex();
      expect(await send("setup")).toMatchObject({ ready: true, source: "codex" });
      expect(options.memory()).toBeUndefined();
      expect(options.realtimeMemory()).toBe(realtime);
      expect(options.nativeWriteback()).not.toBe(previous);
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(search).toHaveBeenCalledOnce();
      expect(add).not.toHaveBeenCalled();
    }
    expect(realtime.prepare).not.toHaveBeenCalled();
  });
  it("keeps the Codex provider model ID separate from its display name", async () => {
    host.dispose();
    mkdirSync(join(path, "side-dive"), { recursive: true });
    writeFileSync(join(path, "side-dive", "connection.json"),
      JSON.stringify({ source: "codex", profile: "a".repeat(64), ready: true }));
    host = start();
    await host.restore();
    const config = fixtures.hostOptions.mock.lastCall![0].config();
    expect(config.systemModels.sky_dive_model_id).toMatchObject({
      name: "Codex", apiModelId: "sd-fast", realtimeProtocol: "skydive-native",
    });
  });
  it("does not probe a first installation, and ignores untrusted senders", async () => {
    await host.restore();
    expect(await send("setup")).toMatchObject({ signedIn: false, ready: false });
    expect(() => send("select", { source: "codex" }, {})).toThrow("unavailable");
    expect(await send("activate")).toEqual({ ok: false, error: "model" });
    expect(fixtures.run).not.toHaveBeenCalled();
    expect(fixtures.login).not.toHaveBeenCalled();
  });
  it("requires screen, device control, and microphone access to activate and restore", async () => {
    expect(await send("select", omni)).toEqual({ ok: true });
    expect(fixtures.run).not.toHaveBeenCalled();
    const disk = readFileSync(join(path, "side-dive", "connection.json"), "utf8");
    expect(disk).not.toContain(omni.model.key);
    for (const [screen, control] of [
      [false, true],
      [true, false],
    ]) {
      setGrants(screen, control);
      expect(await send("activate")).toEqual({ ok: false, error: "permissions" });
    }
    expect(await send("setup")).toMatchObject({ ready: false, source: "omni" });
    setGrants();
    for (const status of ["denied", "not-determined"]) {
      microphone = status;
      expect(await send("permissions")).toMatchObject({ microphone: "required" });
      expect(await send("activate")).toEqual({ ok: false, error: "permissions" });
    }
    microphone = "granted";
    expect(await send("activate")).toEqual({ ok: true });
    host.dispose();
    microphone = "denied";
    host = start();
    await host.restore();
    expect(await send("setup")).toMatchObject({ ready: false, source: "omni", issue: "permissions" });
    microphone = "granted";
    await host.restore();
    const restored = await send("setup");
    expect(restored).toMatchObject({
      ready: true,
      source: "omni",
      signedIn: false,
      saved: { model: { model: "voice-test" } },
    });
    expect(JSON.stringify(restored)).not.toContain(omni.model.key);
    expect(fixtures.login).not.toHaveBeenCalled();
    expect(fixtures.run).toHaveBeenCalledWith("/dev/null", ["side-dive-permissions"]);
  });
  it.each([
    [false, true, "reset"], [true, false, "inputBlocked"], [undefined, true, undefined],
  ])("requires full access on 27.3.1 when activating and restoring (all=%s, input=%s)", async (allApplications, postEventAccess, status) => {
    const original = Object.getOwnPropertyDescriptor(process, "getSystemVersion");
    try {
      Object.defineProperty(process, "getSystemVersion", { configurable: true, value: () => "27.3.1" });
      await send("select", omni);
      fixtures.run.mockResolvedValue({ stdout: JSON.stringify({ accessibility: true, screenRecording: true, allApplications, postEventAccess }) });
      const value = await send("permissions");
      expect(value.fullControlRequired).toBe(true);
      expect(value.screenRecording).toBe("granted");
      expect(value.controlStatus).toBe(status);
      expect(value.accessibility).not.toBe("granted");
      expect(await send("activate")).toEqual({ ok: false, error: "permissions" });
      host.dispose();
      host = start();
      await host.restore();
      expect(await send("setup")).toMatchObject({ ready: false, source: "omni" });
      setGrants();
      expect(await send("activate")).toEqual({ ok: true });
    } finally {
      if (original) Object.defineProperty(process, "getSystemVersion", original);
      else Reflect.deleteProperty(process, "getSystemVersion");
    }
  });
  it.each([
    [false, false, "limited"],
    [false, true, "limited"],
    [true, false, undefined],
    [undefined, undefined, undefined],
  ])("activates and restores with AX trust even if scope is limited or agent input is stale (all=%s, input=%s)", async (allApplications, postEventAccess, status) => {
    await send("select", omni);
    fixtures.run.mockResolvedValue({
      stdout: JSON.stringify({ accessibility: true, allApplications, postEventAccess, screenRecording: true }),
    });
    const state = await send("permissions");
    expect(state.controlStatus).toBe(status);
    expect(state.accessibility).toBe("granted");
    expect(state.screenRecording).toBe("granted");
    expect(await send("activate")).toEqual({ ok: true });
    host.dispose();
    host = start();
    await host.restore();
    expect(await send("setup")).toMatchObject({ ready: true, source: "omni" });
    expect(fixtures.run.mock.calls.every(([, args]) => !args.includes("--stop-agent"))).toBe(true);
  });
  it.each([false, undefined])("does not grant control from a scope or input flag without AX trust (%s)", async (accessibility) => {
    await send("select", omni);
    fixtures.run.mockResolvedValue({
      stdout: JSON.stringify({ accessibility, allApplications: true, postEventAccess: true, screenRecording: true }),
    });
    expect((await send("permissions")).accessibility).toBe(accessibility === false ? "required" : "unknown");
    expect(await send("activate")).toEqual({ ok: false, error: "permissions" });
  });
  it("waits for microphone access when switching models with selected-app access", async () => {
    signedIn = account;
    await send("select", cloud);
    await send("activate");
    microphone = "denied";
    fixtures.run.mockResolvedValue({
      stdout: JSON.stringify({ screenRecording: true, accessibility: true, allApplications: false }),
    });
    expect(await send("select", omni)).toEqual({ ok: true });
    expect(await send("setup")).toMatchObject({ ready: false, source: "omni" });
    expect(await send("activate")).toEqual({ ok: false, error: "permissions" });
    microphone = "granted";
    expect(await send("activate")).toEqual({ ok: true });
    expect(await send("setup")).toMatchObject({ ready: true, source: "omni" });
    host.dispose();
    host = start();
    await host.restore();
    expect(await send("setup")).toMatchObject({ ready: true, source: "omni" });
  });
  it.each([
    { screenRecording: false, accessibility: true },
    { screenRecording: true, accessibility: false },
    undefined,
  ])("leaves the switch pending when the live reader cannot confirm both grants (%j)", async (grants) => {
    signedIn = account;
    await send("select", omni);
    await send("activate");
    fixtures.runtimePermissions.mockClear().mockResolvedValueOnce(grants);
    expect(await send("select", cloud)).toEqual({ ok: true });
    expect(fixtures.runtimePermissions).toHaveBeenCalledOnce();
    expect(await send("setup")).toMatchObject({ ready: false, source: "cloud" });
    expect(await send("activate")).toEqual({ ok: true });
  });
  it("keeps the active model if the user cancels while checking permissions", async () => {
    signedIn = account;
    await send("select", omni);
    await send("activate");
    fixtures.runtimePermissions.mockImplementationOnce(async () => {
      send("cancelSelection");
      return { screenRecording: true, accessibility: true };
    });
    expect(await send("select", cloud)).toEqual({ ok: false, error: "cancelled" });
    expect(await send("setup")).toMatchObject({ ready: true, source: "omni" });
  });
  it("keeps an active route on a failed switch and rejects an unavailable helper on restore", async () => {
    await send("select", omni);
    await send("activate");
    expect(await send("select", cloud)).toEqual({ ok: false, error: "login" });
    expect(await send("setup")).toMatchObject({ ready: true, source: "omni" });
    host.dispose();
    host = start(null);
    await host.restore();
    expect(await send("setup")).toMatchObject({ ready: false, issue: "permissions" });
    expect(await send("permissions")).toMatchObject({ helperAvailable: false, screenRecording: "unknown" });
  });
  it.each(["cn", "intl"])("exposes thinking for the selected adapter after switching models (%s)", async region => {
    signedIn = { ...account, region };
    const custom = (model: string) => ({
      source: "openai", model: { model, url: "https://chat.invalid", key: "dummy" },
      speech: { model: "speech", url: "wss://asr.invalid", key: "dummy" },
    });
    for (const [selection, supportsThinking] of [
      [cloud, true], [custom("deepseek-chat"), true], [custom("other"), false], [cloud, true], [omni, false],
    ] as const) {
      expect(await send("select", selection)).toEqual({ ok: true });
      expect(await send("setup")).toMatchObject({ source: selection.source, supportsThinking });
    }
  });
  it("filters only the active Memmy Cloud microphone", async () => {
    signedIn = account;
    const { usesCloudSpeech } = fixtures.hostOptions.mock.lastCall![0];
    expect(usesCloudSpeech()).toBe(false);
    for (const selection of [cloud, omni, cloud]) {
      expect(await send("select", selection)).toEqual({ ok: true });
      expect(await send("activate")).toEqual({ ok: true });
      expect(usesCloudSpeech()).toBe(selection.source === "cloud");
    }
  });
  it("stops a cloud session on sign-out or account changes without switching providers", async () => {
    signedIn = account;
    expect(await send("select", cloud)).toEqual({ ok: true });
    expect(await send("activate")).toEqual({ ok: true });
    signedIn = { ...account, credential: "dummy-renewed" };
    expect(await send("setup")).toMatchObject({ ready: true });
    signedIn = { ...account, accountId: "other" };
    expect(await send("setup")).toMatchObject({ ready: false, source: "cloud", issue: "login" });
    expect(await send("activate")).toEqual({ ok: false, error: "login" });
    signedIn = null;
    expect(await send("setup")).toMatchObject({ signedIn: false, ready: false });
  });
  it("allows cancelling a pending Codex check without replacing a previous selection", async () => {
    await send("select", omni);
    fixtures.login.mockImplementationOnce(
      (signal: AbortSignal) =>
        new Promise((_, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        }),
    );
    const result = send("select", { source: "codex" });
    send("cancelSelection");
    expect(await result).toEqual({ ok: false, error: "cancelled" });
    expect(await send("setup")).toMatchObject({ source: "omni" });
    expect(fixtures.connection).not.toHaveBeenCalled();
  });
});

describe("Codex one-click connection", () => {
  const ready = { type: "session.created", session: { id: "qa" } };
  function batch(...packets: unknown[]) {
    return { failed: false, messages: packets.map((packet) => JSON.stringify(packet)) };
  }
  it("waits for a created session with an id after media negotiation", async () => {
    const poll = vi
      .fn()
      .mockResolvedValueOnce(batch({ type: "session.created" }))
      .mockResolvedValueOnce(batch(ready));
    await waitForSession({ poll }, AbortSignal.timeout(1000));
    expect(poll).toHaveBeenCalledTimes(2);
  });
  it.each([
    ["insufficient_quota", "limit"],
    ["authorization_error", "codexPlan"],
    ["unexpected", "connection"],
  ])("prioritizes a %s error in the acceptance batch", async (code, error) => {
    const poll = async () => batch(ready, { type: "error", error: { code } });
    await expect(waitForSession({ poll }, AbortSignal.timeout(1000))).rejects.toMatchObject({ code: error });
  });
  it("rejects a failed connection and cancellation during polling", async () => {
    await expect(
      waitForSession({ poll: async () => ({ ...batch(ready), failed: true }) }, AbortSignal.timeout(1000)),
    ).rejects.toMatchObject({ code: "connection" });
    const controller = new AbortController();
    const poll = async () => {
      controller.abort();
      return batch(ready);
    };
    await expect(waitForSession({ poll }, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
  });
});
