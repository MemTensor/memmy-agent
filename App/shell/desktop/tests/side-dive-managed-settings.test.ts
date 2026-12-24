import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SIDE_DIVE_IPC, type SideDiveSettings } from "@memmy/desktop-interface";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SideDiveHost as Host } from "../src/main/side-dive/host.js";

import { employeeLocalOwnerKey } from "../src/main/employee-local-owner.js";
import { SideDivePreferencesStore } from "../src/main/side-dive/preferences.js";
import { defaults } from "../src/main/side-dive/contract.js";

const employee = { employeeId: "a", enterpriseId: "test", serverUrl: "https://example.test" };
const primary = {}, pet = {};
const handlers = new Map<string, (sender: object, input?: unknown) => unknown>();
const key = "private-provider-credential";
const assigned = {
  id: "assigned-id", name: "Vision", apiModelId: "internal-deployment",
  apiKey: key, apiEndpoint: "https://vendor.invalid", realtimeProtocol: "qwen-omni-realtime",
};
let dir: string;
let host: Host;
let account: typeof employee | null;
let model: typeof assigned | null | undefined;
let memmyTransport: boolean;
let store: SideDivePreferencesStore;
const sockets = vi.fn();
const call = (name: keyof typeof SIDE_DIVE_IPC, input?: unknown, sender = primary) =>
  handlers.get(SIDE_DIVE_IPC[name])!(sender, input) as SideDiveSettings;
beforeEach(async () => {
  vi.doMock("ws", () => ({ default: sockets }));
  vi.doMock("electron", () => ({
    ipcMain: Object.assign(new EventEmitter(), {
      handle: (name: string, fn: (sender: object, input?: unknown) => unknown) => handlers.set(name, fn),
      removeHandler: (name: string) => handlers.delete(name),
    }),
    powerMonitor: new EventEmitter(),
    globalShortcut: { register: () => true, unregister: () => {}, isRegistered: () => false },
  }));
  const { SideDiveHost } = await import("../src/main/side-dive/host.js");
  dir = mkdtempSync(join(tmpdir(), "side-dive-settings-"));
  account = employee;
  store = new SideDivePreferencesStore(dir, employeeLocalOwnerKey(employee));
  model = assigned;
  memmyTransport = false;
  host = new SideDiveHost({
    userData: dir, owner: () => account,
    config: () => ({
      agents: [{ id: "assistant" }],
      modelProxy: { baseUrl: "https://proxy.invalid", chatPathTemplate: "/v1/a/{agentId}/" },
      systemModels: model === undefined ? {} : { sky_dive_model_id: model },
      ...(memmyTransport && { transport: { chat: vi.fn(), realtime: vi.fn() } }),
    }),
    speech: { getTicket: () => "employee-ticket", refreshTicket: async () => false },
    trusted: (e: object) => e === primary || e === pet,
    revision: () => 0,
  } as unknown as ConstructorParameters<typeof SideDiveHost>[0]);
});
afterEach(() => {
  host.dispose();
  handlers.clear();
  rmSync(dir, { recursive: true, force: true });
  vi.clearAllMocks();
  vi.doUnmock("electron");
  vi.doUnmock("ws");
});

describe("managed settings and legacy personal configuration", () => {
  it.each(["skydive-native", "qwen-omni-realtime"])("ignores hidden Memmy options without erasing them for %s", protocol => {
    memmyTransport = true;
    model = { ...assigned, realtimeProtocol: protocol };
    const saved = { ...defaults, instructions: "keep formatting", realtimeAudio: false };
    store.save(saved);
    const native = protocol === "skydive-native";
    const expected = {
      connection: "realtime", realtimeAudio: true,
      instructions: native ? "" : saved.instructions,
    };
    expect(call("status").preferences).toMatchObject(expected);
    expect(call("status").preferences).not.toHaveProperty("systemShortcuts");
    expect(() => call("configure", { systemShortcuts: false })).toThrow("Invalid");
    expect(() => call("configure", { realtimeAudio: false })).toThrow("unavailable");
    expect(call("configure", { position: "right" }).preferences).toMatchObject({ ...expected, position: "right" });
    expect(store.read()).toEqual({ ...saved, position: "right" });
    const patch = { instructions: "updated" };
    if (native) {
      expect(() => call("configure", patch)).toThrow("unavailable");
    } else {
      expect(call("configure", patch).preferences).toMatchObject(patch);
      expect(store.read()).toMatchObject(patch);
    }
    expect(sockets).not.toHaveBeenCalled();
  });
  it.each([primary, pet])("never exposes a provider setup challenge or accepts personal credentials", sender => {
    expect(Object.keys(SIDE_DIVE_IPC).sort()).toEqual(["configure", "open", "status"]);
    const before = call("status", undefined, sender);
    expect(before.model).toEqual({ name: "Vision", realtime: true });
    expect(before.preferences.connection).toBe("realtime");
    expect(JSON.stringify(before)).not.toMatch(/credential|vendor|deployment|assigned-id|ticket|qwen|workspace/i);
    for (const patch of [
      { connection: "codex" }, { connection: "qwen" }, { model: "other" }, { apiKey: key },
      { workspace: "ws-test", key }, { systemModels: {} }, { endpoint: "https://other.invalid" },
    ]) expect(() => call("configure", patch, sender)).toThrow("Invalid");
    expect(call("status")).toEqual(before);
    expect(sockets).not.toHaveBeenCalled();
  });
  it.each(["memmate", "codex", "qwen"])("discards legacy %s microphone consent while preserving unrelated settings", connection => {
    mkdirSync(store.directory, { recursive: true });
    const file = join(store.directory, "preferences.json");
    writeFileSync(file, JSON.stringify({ ...defaults, position: "left", connection, realtimeAudio: true }));
    expect(call("status").preferences).toEqual({ ...defaults, connection: "realtime", position: "left" });
    call("configure", { instructions: "brief replies" });
    const saved = readFileSync(file, "utf8");
    expect(saved).not.toMatch(/connection|credential|deployment|assigned-id|ticket|qwen|workspace|realtimeAudio/);
    expect(JSON.parse(saved)).toMatchObject({ position: "left", instructions: "brief replies" });
  });
  it("requires separate managed microphone opt-in and keeps it isolated per employee", () => {
    expect(call("configure", { thinkingEnabled: true }).preferences.thinkingEnabled).toBe(false);
    expect(call("configure", { realtimeAudio: true }).preferences.realtimeAudio).toBe(true);
    account = { ...employee, employeeId: "other" };
    expect(call("status").preferences.realtimeAudio).toBeUndefined();
    account = null;
    expect(call("status")).toMatchObject({ accountUnavailable: true, shortcutAvailable: false });
    expect(() => call("configure", { realtimeAudio: true })).toThrow("Sign in");
    account = employee;
    expect(call("status").preferences.realtimeAudio).toBe(true);
    expect(sockets).not.toHaveBeenCalled();
  });
  it("distinguishes unavailable, removed and reassigned roles without changing the account", () => {
    expect(call("status").shortcutAvailable).toBe(true);
    model = null;
    expect(call("status")).toMatchObject({ model: null, shortcutAvailable: false });
    expect(() => call("configure", { speed: "fast" })).toThrow("unavailable");
    model = undefined;
    expect(call("status")).not.toHaveProperty("model");
    expect(call("status").preferences.connection).toBe("chat");
    expect(() => call("configure", { realtimeAudio: true })).toThrow("unavailable");
    model = { ...assigned, name: "Other", id: "new", realtimeProtocol: "openai-realtime" };
    expect(call("status")).toMatchObject({ model: { name: "Other", realtime: true }, preferences: { connection: "realtime" } });
    expect(sockets).not.toHaveBeenCalled();
  });
});
